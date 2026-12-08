/**
 * Applies ops/datadog to a Datadog account: SLOs, then monitors, then the
 * dashboard, each matched to what is there by name.
 *
 *   pnpm ops:datadog            prints what would change; writes nothing
 *   pnpm ops:datadog --apply    validates, then writes
 *
 * Every monitor that refers to nothing is validated before anything is
 * written. A composite can only be validated once what it refers to exists,
 * so it is validated just before it is written.
 *
 * Reads DD_API_KEY, DD_APP_KEY and DD_SITE (default datadoghq.com) from the
 * environment. Keys are sent as headers and never printed.
 */
import { join } from "node:path";
import { changes, ordered, readDefinitions, resolve, type Definition } from "./datadog-lib";

const apply = process.argv.includes("--apply");
const apiKey = process.env["DD_API_KEY"]?.trim();
const appKey = process.env["DD_APP_KEY"]?.trim();
const site = process.env["DD_SITE"]?.trim() || "datadoghq.com";
if (!apiKey || !appKey) {
  console.error("Set DD_API_KEY and DD_APP_KEY. An application key is needed to read and write monitors and dashboards.");
  process.exit(1);
}
// A list, not a pattern: both keys are sent to this host. Kept in step with DATADOG_SITES in the API's config.
const SITES = ["datadoghq.com", "us3.datadoghq.com", "us5.datadoghq.com", "datadoghq.eu", "ap1.datadoghq.com", "ap2.datadoghq.com", "ddog-gov.com"];
if (!SITES.includes(site)) {
  console.error(`DD_SITE must be one of Datadog's sites: ${SITES.join(", ")}`);
  process.exit(1);
}
// A key with whitespace or a control character in it would be quoted back in the HTTP client's error.
if (![apiKey, appKey].every((k) => /^[A-Za-z0-9_-]+$/.test(k))) {
  console.error("DD_API_KEY and DD_APP_KEY may contain only letters, digits, '-' and '_'. Check for a stray space or line break.");
  process.exit(1);
}

async function api<T>(method: string, path: string, body?: unknown): Promise<T> {
  let res: Response;
  try {
    res = await fetch(`https://api.${site}${path}`, {
    method,
    headers: { "Content-Type": "application/json", "DD-API-KEY": apiKey!, "DD-APPLICATION-KEY": appKey! },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(15_000),
  });
  } catch (err) {
    // The class only: a network error's message can quote a header. No `cause` either, since Node prints it.
    // eslint-disable-next-line preserve-caught-error
    throw new Error(`${method} ${path} could not be sent (${err instanceof Error ? err.name : typeof err})`);
  }
  const text = await res.text();
  // Datadog's error bodies describe the request, never the keys; the status and body are what explain a refusal.
  if (!res.ok) throw new Error(`${method} ${path} answered ${res.status}: ${text.slice(0, 500)}`);
  return (text ? JSON.parse(text) : {}) as T;
}

type Live = { id: string; body: Record<string, unknown> } | null;

/** Matching is by name, so two live objects with one name leave it unclear which to change: stop rather than guess. */
function only<T>(matches: T[], what: string): T | undefined {
  if (matches.length > 1) throw new Error(`${matches.length} ${what} in Datadog share this name; remove the extra ones first`);
  return matches[0];
}

async function allDashboards(): Promise<Array<Record<string, unknown>>> {
  const out: Array<Record<string, unknown>> = [];
  for (let start = 0; ; start += 100) {
    const { dashboards } = await api<{ dashboards: Array<Record<string, unknown>> }>("GET", `/api/v1/dashboard?count=100&start=${start}`);
    out.push(...dashboards);
    if (dashboards.length < 100) return out;
  }
}

async function findLive(def: Definition): Promise<Live> {
  if (def.kind === "slo") {
    const { data } = await api<{ data: Array<Record<string, unknown>> | null }>("GET", `/api/v1/slo?query=${encodeURIComponent(def.name)}`);
    const hit = only((data ?? []).filter((s) => s["name"] === def.name), "SLOs");
    return hit ? { id: String(hit["id"]), body: hit } : null;
  }
  if (def.kind === "monitor") {
    const list = await api<Array<Record<string, unknown>>>("GET", `/api/v1/monitor?name=${encodeURIComponent(def.name)}`);
    const hit = only(list.filter((m) => m["name"] === def.name), "monitors");
    return hit ? { id: String(hit["id"]), body: hit } : null;
  }
  const hit = only((await allDashboards()).filter((d) => d["title"] === def.name), "dashboards");
  if (!hit) return null;
  return { id: String(hit["id"]), body: await api<Record<string, unknown>>("GET", `/api/v1/dashboard/${String(hit["id"])}`) };
}

async function write(def: Definition, body: Record<string, unknown>, live: Live): Promise<string> {
  const base = def.kind === "slo" ? "/api/v1/slo" : def.kind === "monitor" ? "/api/v1/monitor" : "/api/v1/dashboard";
  const res = await api<Record<string, unknown> & { data?: Array<{ id: string }> }>(live ? "PUT" : "POST", live ? `${base}/${live.id}` : base, body);
  // The SLO API wraps what it returns in a list.
  return String(res.data?.[0]?.id ?? res["id"]);
}

const defs = ordered(readDefinitions(join(import.meta.dirname, "../../ops/datadog")));
const ids = new Map<string, string>();
let changed = 0;

if (apply) {
  for (const def of defs.filter((d) => d.kind === "monitor" && !JSON.stringify(d.body).includes("{{"))) {
    await api("POST", "/api/v1/monitor/validate", def.body);
  }
}

for (const def of defs) {
  const live = await findLive(def);
  if (live) ids.set(`${def.kind}:${def.name}`, live.id);
  let body: Record<string, unknown>;
  try {
    body = resolve(def.body, ids);
  } catch {
    // Refers to something not created yet: only possible in a dry run of a first apply.
    console.log(`${def.kind} "${def.name}": (new, after what it refers to)`);
    changed += 1;
    continue;
  }
  const diff = changes(body, live?.body ?? null);
  if (diff.length === 0) {
    console.log(`${def.kind} "${def.name}": unchanged`);
    continue;
  }
  changed += 1;
  console.log(`${def.kind} "${def.name}":`);
  for (const line of diff) console.log(`  ${line}`);
  if (!apply) continue;
  if (def.kind === "monitor" && JSON.stringify(def.body).includes("{{")) await api("POST", "/api/v1/monitor/validate", body);
  ids.set(`${def.kind}:${def.name}`, await write(def, body, live));
  console.log("  written");
}

console.log(apply ? `\n${changed} definition(s) written.` : `\n${changed} definition(s) would change. Run with --apply to write them.`);
