import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * The pure half of `pnpm ops:datadog`: reading the definitions in
 * ops/datadog, putting them in the order they depend on each other,
 * resolving references, and describing what would change.
 */
export type Kind = "slo" | "monitor" | "dashboard";
export type Definition = { kind: Kind; file: string; name: string; body: Record<string, unknown> };

const REF = /\{\{(slo|monitor):([^}]+)\}\}/g;

export function readDefinitions(root: string): Definition[] {
  const json = (dir: string) =>
    readdirSync(join(root, dir))
      .filter((f) => f.endsWith(".json"))
      .sort()
      .map((f) => ({ file: join(dir, f), body: JSON.parse(readFileSync(join(root, dir, f), "utf8")) as Record<string, unknown> }));
  const dashboard = JSON.parse(readFileSync(join(root, "dashboard.json"), "utf8")) as Record<string, unknown>;
  return [
    ...json("slos").map((d) => ({ kind: "slo" as const, ...d, name: String(d.body["name"]) })),
    ...json("monitors").map((d) => ({ kind: "monitor" as const, ...d, name: String(d.body["name"]) })),
    { kind: "dashboard", file: "dashboard.json", name: String(dashboard["title"]), body: dashboard },
  ];
}

/** The names a definition refers to, by kind. */
export function references(def: Definition): Array<{ kind: "slo" | "monitor"; name: string }> {
  const text = JSON.stringify(def.body);
  return [...text.matchAll(REF)].map((m) => ({ kind: m[1] as "slo" | "monitor", name: m[2]! }));
}

/** Every definition after the ones it refers to. Throws on a reference to nothing, or a cycle. */
export function ordered(defs: Definition[]): Definition[] {
  const byKey = new Map(defs.map((d) => [`${d.kind}:${d.name}`, d]));
  if (byKey.size !== defs.length) throw new Error("two definitions share a name");
  const done = new Set<string>();
  const visiting = new Set<string>();
  const out: Definition[] = [];
  const visit = (d: Definition) => {
    const key = `${d.kind}:${d.name}`;
    if (done.has(key)) return;
    if (visiting.has(key)) throw new Error(`${d.file} is part of a reference cycle`);
    visiting.add(key);
    for (const ref of references(d)) {
      const target = byKey.get(`${ref.kind}:${ref.name}`);
      if (!target) throw new Error(`${d.file} refers to ${ref.kind} "${ref.name}", which is not defined`);
      visit(target);
    }
    visiting.delete(key);
    done.add(key);
    out.push(d);
  };
  defs.forEach(visit);
  return out;
}

/** Replaces each reference with the id Datadog gave it. A composite monitor takes a bare id; an SLO query takes it as is. */
export function resolve(body: Record<string, unknown>, ids: Map<string, string>): Record<string, unknown> {
  const text = JSON.stringify(body).replace(REF, (_m, kind: string, name: string) => {
    const id = ids.get(`${kind}:${name}`);
    if (id === undefined) throw new Error(`no id yet for ${kind} "${name}"`);
    return id;
  });
  return JSON.parse(text) as Record<string, unknown>;
}

const stable = (v: unknown): unknown =>
  Array.isArray(v)
    ? v.map(stable)
    : v && typeof v === "object"
      ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, stable((v as Record<string, unknown>)[k])]))
      : v;

/** `live` cut down to the shape of `wanted`, at every level: Datadog adds ids, dates and defaults that are not ours to compare. */
function sameShape(live: unknown, wanted: unknown): unknown {
  if (Array.isArray(wanted)) return Array.isArray(live) ? live.map((v, i) => sameShape(v, wanted[i] ?? v)) : live;
  if (wanted && typeof wanted === "object") {
    if (!live || typeof live !== "object") return live;
    return Object.fromEntries(Object.keys(wanted).map((k) => [k, sameShape((live as Record<string, unknown>)[k], (wanted as Record<string, unknown>)[k])]));
  }
  return live;
}

/** What applying `wanted` over `live` would change, by top-level field, comparing only what the file sets. */
export function changes(wanted: Record<string, unknown>, live: Record<string, unknown> | null): string[] {
  if (!live) return ["(new)"];
  const theirs = sameShape(live, wanted) as Record<string, unknown>;
  return Object.keys(wanted)
    .sort()
    .filter((k) => JSON.stringify(stable(wanted[k])) !== JSON.stringify(stable(theirs[k])))
    .map((k) => `${k}: ${JSON.stringify(stable(theirs[k]))} -> ${JSON.stringify(stable(wanted[k]))}`);
}
