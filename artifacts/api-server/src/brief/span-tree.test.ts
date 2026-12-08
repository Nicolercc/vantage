import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import request from "supertest";
import { modelBrief, modelText, resetBriefState, stubRetrieval } from "../test/harness";
import { RecordingTelemetry, type RecordedSpan } from "../test/recording-telemetry";

const { create } = vi.hoisted(() => ({ create: vi.fn() }));
vi.mock("@workspace/integrations-anthropic-ai", () => ({ anthropic: { messages: { create } } }));

import app from "../app";
import { MemoryLedger, useLedger } from "../lib/ledger";
import { getMetrics, resetMetrics } from "../lib/metrics";
import { resetTelemetry, setTelemetry } from "../lib/telemetry";
import { buildBrief } from "./generate";
import { SYSTEM_PROMPT } from "./prompt";
import { METRICS, SIGNALS } from "./signal-names";

type Params = { system: string };
type Options = { signal?: AbortSignal };

const usage = { input_tokens: 120, output_tokens: 45 };
const answer = (text: string) => ({ ...modelText(text), usage, stop_reason: "end_turn" });
const ORIENTATION = { inScope: true, what: "A war.", where: "Sudan.", who: "Two armies.", whyItMatters: "Millions need aid." };

/** Writer, verifier and orientation, told apart by their system prompts. */
function model({ orientation }: { orientation?: (options: Options) => Promise<unknown> } = {}) {
  create.mockImplementation(async (params: Params, options: Options) => {
    if (params.system === SYSTEM_PROMPT) return answer(JSON.stringify(modelBrief()));
    if (params.system.startsWith("You check a news brief")) return answer(JSON.stringify({ claims: [{ n: 1, verdict: "supported", why: "Stated." }] }));
    return orientation ? orientation(options) : answer(JSON.stringify(ORIENTATION));
  });
}

let telemetry: RecordingTelemetry;
beforeEach(() => {
  process.env["BRIEF_VERIFY"] = "on";
  create.mockReset();
  resetBriefState(app);
  stubRetrieval();
  telemetry = new RecordingTelemetry();
  setTelemetry(telemetry);
});
afterEach(() => {
  process.env["BRIEF_VERIFY"] = "off";
  resetTelemetry();
  resetMetrics();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const names = (span: RecordedSpan) => span.children.map((c) => c.name);
const brief = () => {
  expect(telemetry.roots).toHaveLength(1);
  return telemetry.roots[0]!;
};

describe("one trace per brief", () => {
  it("has the shape in the design doc, with every span carrying input_kind", async () => {
    model();
    await buildBrief({ topic: "Sudan El Fasher aid" }, () => {}, { requestId: "req-1" });
    // The orientation runs alongside and may settle after the brief.
    await vi.waitFor(() => expect(telemetry.find("orientation")?.tags.outcome).toBeDefined());

    const root = brief();
    expect(root).toMatchObject({ name: "brief", kind: "workflow" });
    expect(root.tags).toMatchObject({ input_kind: "topic", request_id: "req-1", attempt: 1, outcome: "ok" });
    expect(root.tags.brief_id).toEqual(expect.any(String));
    expect(names(root)).toEqual(expect.arrayContaining(["orientation", "retrieval", "writer", "quote-checks", "verifier", "geocode"]));
    expect(names(root).filter((n) => n === "verifier")).toHaveLength(1);

    const all = telemetry.all();
    expect(all.length).toBeGreaterThan(8);
    for (const span of all) expect(span.tags.input_kind, span.name).toBe("topic");

    const retrieval = telemetry.find("retrieval")!;
    expect(retrieval.kind).toBe("task");
    expect(retrieval.tags).toMatchObject({ providers: expect.any(Number), providers_ok: expect.any(Number), kept: expect.any(Number) });
    const tools = retrieval.children.filter((c) => c.kind === "tool");
    expect(tools.map((t) => t.name)).toEqual(expect.arrayContaining(["news-search", "wikipedia"]));
    expect(tools.some((t) => t.name.startsWith("rss:"))).toBe(true);
    for (const tool of tools) expect(tool.tags).toMatchObject({ status: expect.stringMatching(/^(ok|empty|failed)$/), candidates: expect.any(Number) });
    expect(names(retrieval)).toContain("select-sources");
    expect(telemetry.find("select-sources")!.tags).toMatchObject({ sources: expect.any(Number), outlets: expect.any(Number), countries: expect.any(Number) });

    const writer = telemetry.find("writer")!;
    expect(writer).toMatchObject({ kind: "llm", tags: { attempt: 1, model: expect.any(String) }, usage: { inputTokens: 120, outputTokens: 45 } });
    expect(writer.input?.topic).toBe("Sudan El Fasher aid");
    expect(writer.input?.sources.length).toBeGreaterThan(0);
    expect(telemetry.find("verifier")).toMatchObject({ kind: "llm", tags: { pass: "claims" }, usage: { inputTokens: 120, outputTokens: 45 } });
    expect(telemetry.find("orientation")).toMatchObject({ kind: "llm", tags: { outcome: "ok" } });
    expect(telemetry.find("quote-checks")!.tags).toMatchObject({ proposed: 1, dropped: 0 });
    expect(telemetry.find("geocode")!.tags).toMatchObject({ places: expect.any(Number), pinned: expect.any(Number) });
  });

  it("sends no query string or fragment with any URL", async () => {
    model();
    const url = "https://news.example.org/sudan/report?token=s3cret&utm_source=x#para";
    await buildBrief({ topic: "Sudan El Fasher aid", article: { text: "Aid convoys were blocked outside El Fasher. ".repeat(5), url } });
    const writer = telemetry.find("writer")!;
    expect(writer.tags.input_kind).toBe("link");
    const urls = writer.input!.sources.map((s) => s.url);
    expect(urls).toContain("https://news.example.org/sudan/report");
    for (const u of urls) expect(u).not.toMatch(/[?#]/);
    expect(JSON.stringify(telemetry.roots)).not.toContain("s3cret");
  });

  it("names drop reasons by kind only, so a figure from the article never rides along", async () => {
    create.mockImplementation(async (params: Params) => {
      if (params.system === SYSTEM_PROMPT) {
        return answer(JSON.stringify(modelBrief({
          keyFacts: [{ text: "Exactly 48213 people fled El Fasher.", evidence: [{ sourceId: "S2", quote: "aid convoys blocked outside El Fasher as fighting continues" }] }],
        })));
      }
      return answer(JSON.stringify(ORIENTATION));
    });
    await buildBrief({ topic: "Sudan El Fasher aid" }).catch(() => undefined);
    const checks = telemetry.all().filter((s) => s.name === "quote-checks");
    expect(checks.length).toBeGreaterThan(0);
    expect(checks[0]!.tags).toMatchObject({ dropped: 1, reasons: "figure not in the quoted text" });
    expect(JSON.stringify(checks)).not.toContain("48213");
  });

  it("ends an orientation the brief no longer needs as cancelled", async () => {
    // An orientation that answers only when aborted, after the brief is done.
    model({
      orientation: (options) =>
        new Promise((_resolve, reject) => options.signal?.addEventListener("abort", () => reject(new Error("Request was aborted.")), { once: true })),
    });
    await buildBrief({ topic: "Sudan El Fasher aid" });
    await vi.waitFor(() => expect(telemetry.find("orientation")?.tags.outcome).toBe("cancelled"));
    expect(brief().tags.outcome).toBe("ok");
  });

  it("records a failed brief as an error, with its class and no message", async () => {
    create.mockImplementation(async (params: Params) => {
      if (params.system === SYSTEM_PROMPT) return answer("not json at all");
      return answer(JSON.stringify(ORIENTATION));
    });
    await expect(buildBrief({ topic: "Sudan El Fasher aid" })).rejects.toThrow();
    const root = brief();
    expect(root.tags.outcome).toBe("error");
    expect(root.error).toEqual({ class: expect.any(String) });
    // Both attempts are under the one trace.
    expect(root.children.filter((c) => c.name === "writer").map((w) => w.tags.attempt)).toEqual([1, 2]);
  });
});

describe("a served brief", () => {
  it("makes no trace and is counted by where it came from", async () => {
    model();
    const count = vi.spyOn(getMetrics(), "count");
    const first = await request(app).post("/api/intelligence/explore").send({ topic: "Sudan El Fasher aid" });
    expect(first.status).toBe(200);
    expect(brief().tags.request_id).toEqual(expect.any(String));
    expect(count).not.toHaveBeenCalledWith(METRICS.briefServed, 1, expect.anything());

    const again = await request(app).post("/api/intelligence/explore").send({ topic: "Sudan El Fasher aid" });
    expect(again.status).toBe(200);
    // Still the one trace from the first request.
    expect(telemetry.roots).toHaveLength(1);
    expect(count).toHaveBeenCalledWith(METRICS.briefServed, 1, { source: "cache" });
  });

  it("from the store is counted as a store hit", async () => {
    model();
    await request(app).post("/api/intelligence/explore").send({ topic: "Sudan El Fasher aid" });
    expect(telemetry.roots).toHaveLength(1);
    // A new process: the cache is empty, the store still has the brief.
    (app.locals["briefs"] as { cache: { clear?: () => void; entries?: Map<unknown, unknown> } }).cache.entries?.clear();
    const count = vi.spyOn(getMetrics(), "count");
    const res = await request(app).post("/api/intelligence/explore").send({ topic: "Sudan El Fasher aid" });
    expect(res.status).toBe(200);
    expect(telemetry.roots).toHaveLength(1);
    expect(count).toHaveBeenCalledWith(METRICS.briefServed, 1, { source: "store" });
  });
});

describe("trust signals on a generated brief", () => {
  // One dollar per token, so the cost is the token count.
  const PRICES = { "claude-haiku-4-5-20251001": { input: 1_000_000, output: 1_000_000 }, "claude-haiku-5-5": { input: 1_000_000, output: 1_000_000 } };
  beforeEach(() => useLedger(new MemoryLedger(), PRICES));
  afterEach(() => useLedger(new MemoryLedger(), {}));
  const signal = (name: string) => telemetry.evaluations[0]!.signals.find((s) => s.name === name)?.value;

  it("are submitted once, against the brief's own span", async () => {
    model();
    await buildBrief({ topic: "Sudan El Fasher aid" });
    expect(telemetry.evaluations).toHaveLength(1);
    expect(telemetry.evaluations[0]!.target).toMatchObject({ id: brief().id, name: "brief", kind: "workflow" });
    expect(signal(SIGNALS.verificationStatus)).toBe("verified");
    expect(signal(SIGNALS.claimsKept)).toBe(1);
  });

  it("count the cost of every attempt, from memory", async () => {
    let writes = 0;
    create.mockImplementation(async (params: Params) => {
      if (params.system === SYSTEM_PROMPT) return answer(++writes === 1 ? "not json" : JSON.stringify(modelBrief()));
      if (params.system.startsWith("You check a news brief")) return answer(JSON.stringify({ claims: [{ n: 1, verdict: "supported" }] }));
      return answer(JSON.stringify(ORIENTATION));
    });
    await buildBrief({ topic: "Sudan El Fasher aid" });
    expect(writes).toBe(2);
    // orientation, two writers and one verifier, 165 tokens each.
    expect(signal(SIGNALS.costUsd)).toBe(4 * 165);
    expect(signal(SIGNALS.costComplete)).toBe("true");
  });

  it("say the cost is incomplete when the orientation finishes after the brief", async () => {
    model({
      orientation: (options) =>
        new Promise((_resolve, reject) => options.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true })),
    });
    await buildBrief({ topic: "Sudan El Fasher aid" });
    expect(signal(SIGNALS.costComplete)).toBe("false");
    // The writer and the verifier only.
    expect(signal(SIGNALS.costUsd)).toBe(2 * 165);
  });

  it("never fail the brief when they cannot be sent", async () => {
    model();
    vi.spyOn(telemetry, "evaluate").mockImplementation(() => {
      throw new Error("broken");
    });
    await expect(buildBrief({ topic: "Sudan El Fasher aid" })).resolves.toMatchObject({ headline: expect.any(String) });
  });
});
