import { afterEach, describe, expect, it, vi } from "vitest";
import { SIGNALS } from "../brief/signal-names";
import { logger } from "./logger";
import { currentInputKind, withInputKind, type SpanInput, type SpanRef } from "./telemetry";
import { getMetrics } from "./metrics";
import { MemoryBlockSource, SpanBudget } from "./span-budget";
import { DatadogTelemetry, SPANS_PER_BRIEF, type LlmObs } from "./telemetry-datadog";

type FakeSpan = { kind: string; name: string; modelName?: string; annotations: Array<Record<string, unknown>> };

/** A stand-in for `tracer.llmobs` that keeps what it is given; `mode` makes it fail around the callback. */
type Mode = "ok" | "throw-before" | "throw-after" | "annotate-throws" | "export-throws" | "reject-after" | "double-callback";

function fakeLlmObs(mode: Mode = "ok") {
  const spans: FakeSpan[] = [];
  const evaluations: Array<{ ctx: unknown; options: unknown }> = [];
  const settled: Array<Promise<unknown>> = [];
  let flushed = 0;
  const llmobs: LlmObs = {
    trace<T>(options: Parameters<LlmObs["trace"]>[0], fn: (span: unknown) => T): T {
      if (mode === "throw-before") throw new Error("sdk broke before the callback");
      const span: FakeSpan = { ...options, annotations: [] };
      spans.push(span);
      const result = fn(span);
      settled.push(Promise.resolve(result));
      if (mode === "double-callback") settled.push(Promise.resolve(fn(span)));
      if (mode === "throw-after") throw new Error("sdk broke after the callback");
      // The SDK's own promise fails after the work, as if ending the span threw.
      if (mode === "reject-after") return Promise.resolve(result).then(() => Promise.reject(new Error("sdk broke ending the span"))) as T;
      return result;
    },
    annotate(span, options) {
      if (mode === "annotate-throws") throw new Error("annotate broke");
      (span as FakeSpan).annotations.push(options as Record<string, unknown>);
    },
    exportSpan(span) {
      if (mode === "export-throws") throw new Error("export broke");
      return { spanId: `s-${spans.indexOf(span as FakeSpan)}`, traceId: "t-1" };
    },
    submitEvaluation(ctx, options) {
      evaluations.push({ ctx, options });
    },
    flush() {
      flushed++;
    },
  };
  return { llmobs, spans, evaluations, settled, flushes: () => flushed };
}

const input = (text: string): SpanInput => ({
  promptVersion: "v3",
  topic: "Sudan",
  sources: [{ id: "S1", publisher: "Outlet", url: "https://example.org/a", text }],
});

/** Everything annotated on a span, merged in order. */
const merged = (span: FakeSpan) => Object.assign({}, ...span.annotations) as Record<string, unknown>;
const tagsOf = (span: FakeSpan) => Object.assign({}, ...span.annotations.map((a) => a["tags"] ?? {})) as Record<string, unknown>;

afterEach(() => vi.restoreAllMocks());

describe("Datadog telemetry", () => {
  for (const mode of ["ok", "throw-before", "throw-after", "annotate-throws", "export-throws", "reject-after", "double-callback"] as const) {
    describe(`when the SDK is ${mode}`, () => {
      for (const method of ["workflow", "task", "tool", "llm"] as const) {
        const call = (t: DatadogTelemetry, fn: () => Promise<number>) =>
          method === "llm"
            ? t.llm({ name: "writer", model: "m", input: input("x") }, async () => ({ value: await fn() }))
            : t[method]("work", {}, fn);

        it(`${method} runs fn once and returns its value`, async () => {
          vi.spyOn(logger, "error").mockImplementation(() => undefined);
          const fake = fakeLlmObs(mode);
          const fn = vi.fn(async () => 42);
          expect(await call(new DatadogTelemetry(fake.llmobs), fn)).toBe(42);
          expect(fn).toHaveBeenCalledTimes(1);
        });

        it(`${method} runs fn once when it throws synchronously, and lets that error out`, async () => {
          vi.spyOn(logger, "error").mockImplementation(() => undefined);
          const fake = fakeLlmObs(mode);
          const boom = new RangeError("sync");
          const fn = vi.fn((): Promise<number> => {
            throw boom;
          });
          await expect(call(new DatadogTelemetry(fake.llmobs), fn)).rejects.toBe(boom);
          expect(fn).toHaveBeenCalledTimes(1);
        });

        it(`${method} lets fn's error out as the same object, after one run`, async () => {
          vi.spyOn(logger, "error").mockImplementation(() => undefined);
          const fake = fakeLlmObs(mode);
          const boom = new TypeError("boom");
          const fn = vi.fn(async () => Promise.reject(boom));
          await expect(call(new DatadogTelemetry(fake.llmobs), fn)).rejects.toBe(boom);
          expect(fn).toHaveBeenCalledTimes(1);
          // The SDK is never handed a rejection, so it never records an error message.
          if (mode !== "throw-before" && mode !== "reject-after") {
            expect(fake.settled.length).toBeGreaterThan(0);
            for (const p of fake.settled) await expect(p).resolves.toBeUndefined();
          }
        });
      }
    });
  }

  it("never hands the SDK a rejection, so no error message reaches a span", async () => {
    const fake = fakeLlmObs();
    const t = new DatadogTelemetry(fake.llmobs);
    await expect(t.task("t", {}, async () => Promise.reject(new Error("echoes the reader's article")))).rejects.toThrow();
    expect(fake.settled).toHaveLength(1);
    await expect(fake.settled[0]).resolves.toBeUndefined();
    expect(fake.spans).toHaveLength(1);
    expect(tagsOf(fake.spans[0]!)).toMatchObject({ outcome: "error", error_class: "Error" });
    expect(JSON.stringify(fake.spans)).not.toContain("echoes");
  });

  for (const abort of [new DOMException("stopped", "AbortError"), new DOMException("too slow", "TimeoutError")]) {
    for (const method of ["workflow", "task", "tool", "llm"] as const) {
      it(`ends a ${method} span stopped by ${abort.name} as cancelled and rethrows the same object`, async () => {
        const fake = fakeLlmObs();
        const t = new DatadogTelemetry(fake.llmobs);
        const fn = async () => Promise.reject(abort);
        const run = method === "llm" ? t.llm({ name: "orientation", model: "m", input: input("x") }, fn) : t[method]("work", {}, fn);
        await expect(run).rejects.toBe(abort);
        expect(fake.spans).toHaveLength(1);
        expect(tagsOf(fake.spans[0]!).outcome).toBe("cancelled");
      });
    }
  }

  it("tags every span with input_kind from the context, not from the caller", async () => {
    const fake = fakeLlmObs();
    const t = new DatadogTelemetry(fake.llmobs);
    await withInputKind("pasted", () => t.workflow("brief", {}, () => t.task("retrieval", { input_kind: "topic" }, async () => null)));
    expect(fake.spans.map((s) => s.name)).toEqual(["brief", "retrieval"]);
    for (const span of fake.spans) expect(tagsOf(span).input_kind).toBe("pasted");
  });

  it("keeps the input kind for nested work when the SDK fails before calling back", async () => {
    vi.spyOn(logger, "error").mockImplementation(() => undefined);
    const fake = fakeLlmObs("throw-before");
    const t = new DatadogTelemetry(fake.llmobs);
    let seen: string | undefined;
    await withInputKind("pasted", () =>
      t.workflow("brief", {}, async () => {
        await Promise.resolve();
        seen = currentInputKind();
      }),
    );
    expect(fake.spans).toHaveLength(0);
    expect(seen).toBe("pasted");
  });

  it("sends a link brief's input cut to 2,000 characters, its answer and its tokens", async () => {
    const fake = fakeLlmObs();
    const long = Array.from({ length: 5_000 }, (_, i) => String.fromCharCode(97 + (i % 26))).join("");
    await withInputKind("link", () =>
      new DatadogTelemetry(fake.llmobs).llm({ name: "writer", model: "claude-haiku-5-5", input: input(long) }, async () => ({
        value: 1,
        output: "{\"keyFacts\":[]}",
        usage: { inputTokens: 900, outputTokens: 120 },
      })),
    );
    expect(fake.spans).toHaveLength(1);
    const span = fake.spans[0]!;
    expect(span).toMatchObject({ kind: "llm", name: "writer", modelName: "claude-haiku-5-5" });
    const sent = merged(span);
    const content = JSON.parse((sent["inputData"] as Array<{ content: string }>)[0]!.content) as { sources: Array<{ text: string }> };
    expect(content.sources[0]!.text).toBe(long.slice(0, 2_000));
    expect(sent["outputData"]).toEqual([{ role: "assistant", content: "{\"keyFacts\":[]}" }]);
    expect(sent["metrics"]).toEqual({ inputTokens: 900, outputTokens: 120 });
  });

  it("sends no pasted article text and no answer", async () => {
    const fake = fakeLlmObs();
    const article = "Residents said the water point near the clinic had been dry for nine days.";
    await withInputKind("pasted", () =>
      new DatadogTelemetry(fake.llmobs).llm({ name: "writer", model: "m", input: input(article) }, async () => ({ value: 1, output: `quotes: ${article}` })),
    );
    expect(fake.spans).toHaveLength(1);
    const sent = merged(fake.spans[0]!);
    const content = JSON.parse((sent["inputData"] as Array<{ content: string }>)[0]!.content) as unknown;
    expect(content).toEqual({ promptVersion: "v3", topic: null, sources: [{ id: "S1", publisher: "Outlet", url: "", text: "" }] });
    expect(sent).not.toHaveProperty("outputData");
    expect(JSON.stringify(fake.spans)).not.toContain("water point");
  });

  it("sends no pasted text when the work fails with an error that quotes it", async () => {
    const fake = fakeLlmObs();
    const t = new DatadogTelemetry(fake.llmobs);
    const article = "Residents said the water point near the clinic had been dry for nine days.";
    await expect(
      withInputKind("pasted", () => t.workflow("brief", {}, () => t.llm({ name: "writer", model: "m", input: input(article) }, async () => Promise.reject(new Error(article))))),
    ).rejects.toThrow();
    expect(fake.spans).toHaveLength(2);
    expect(tagsOf(fake.spans[1]!)).toMatchObject({ outcome: "error", error_class: "Error" });
    expect(JSON.stringify(fake.spans)).not.toContain("water point");
  });

  it("submits grades against the workflow's span, also after the workflow has finished", async () => {
    const fake = fakeLlmObs();
    const t = new DatadogTelemetry(fake.llmobs, { mlApp: "vantage" });
    let ref: SpanRef | undefined;
    await t.workflow("brief", {}, async (span) => {
      ref = span;
    });
    t.evaluate(ref!, [
      { name: SIGNALS.claimsKept, value: 4 },
      { name: SIGNALS.verificationStatus, value: "verified" },
    ]);
    expect(fake.evaluations).toEqual([
      { ctx: { spanId: "s-0", traceId: "t-1" }, options: { label: "claims.kept", metricType: "score", value: 4, mlApp: "vantage" } },
      { ctx: { spanId: "s-0", traceId: "t-1" }, options: { label: "verification.status", metricType: "categorical", value: "verified", mlApp: "vantage" } },
    ]);
  });

  it("logs SDK failures at most once a minute, by class only", async () => {
    const error = vi.spyOn(logger, "error").mockImplementation(() => undefined);
    let now = 0;
    const t = new DatadogTelemetry(fakeLlmObs("throw-before").llmobs, { now: () => now });
    await t.task("a", {}, async () => null);
    now = 30_000;
    await t.task("b", {}, async () => null);
    expect(error).toHaveBeenCalledTimes(1);
    now = 61_000;
    await t.task("c", {}, async () => null);
    expect(error).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(error.mock.calls)).not.toContain("sdk broke");
  });

  it("flushes, and swallows a flush that throws", async () => {
    vi.spyOn(logger, "error").mockImplementation(() => undefined);
    const fake = fakeLlmObs();
    await new DatadogTelemetry(fake.llmobs, { flushWaitMs: 0 }).flush();
    expect(fake.flushes()).toBe(1);
    const broken = { ...fake.llmobs, flush: () => { throw new Error("network down"); } };
    await expect(new DatadogTelemetry(broken, { flushWaitMs: 0 }).flush()).resolves.toBeUndefined();
  });

  it("waits a moment after flushing, so the SDK's send can leave before exit", async () => {
    vi.useFakeTimers();
    try {
      let done = false;
      const pending = new DatadogTelemetry(fakeLlmObs().llmobs).flush().then(() => (done = true));
      await vi.advanceTimersByTimeAsync(1_499);
      expect(done).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await pending;
      expect(done).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  describe("tagging the open span", () => {
    it("tags the innermost open span, keeps input_kind from the context and ignores a finished span", async () => {
      const fake = fakeLlmObs();
      const t = new DatadogTelemetry(fake.llmobs);
      await withInputKind("topic", () =>
        t.workflow("brief", {}, async () => {
          await t.tool("wikipedia", {}, async () => t.tag({ status: "ok", candidates: 3, input_kind: "link" }));
          t.tag({ attempt: 2 });
        }),
      );
      // Finished: no span is open, so nothing is annotated and nothing throws.
      t.tag({ attempt: 9 });
      expect(fake.spans.map((s) => s.name)).toEqual(["brief", "wikipedia"]);
      expect(tagsOf(fake.spans[1]!)).toMatchObject({ status: "ok", candidates: 3, input_kind: "topic" });
      expect(tagsOf(fake.spans[0]!)).toMatchObject({ attempt: 2, input_kind: "topic", outcome: "ok" });
      expect(fake.spans[0]!.annotations.filter((a) => (a["tags"] as Record<string, unknown> | undefined)?.["attempt"] === 9)).toEqual([]);
    });

    it("never throws when the SDK cannot annotate", async () => {
      vi.spyOn(logger, "error").mockImplementation(() => undefined);
      const fake = fakeLlmObs("annotate-throws");
      const t = new DatadogTelemetry(fake.llmobs);
      await expect(t.tool("x", {}, async () => (t.tag({ status: "ok" }), 1))).resolves.toBe(1);
    });

    it("puts an LLM call's own tags beside its model", async () => {
      const fake = fakeLlmObs();
      await withInputKind("topic", () =>
        new DatadogTelemetry(fake.llmobs).llm({ name: "verifier", model: "m", tags: { pass: "rewrites" }, input: input("a") }, async () => ({ value: 1 })),
      );
      expect(tagsOf(fake.spans[0]!)).toMatchObject({ pass: "rewrites", model: "m", input_kind: "topic" });
    });
  });

  it("sends only allowed tag keys with scalar values", async () => {
    const fake = fakeLlmObs();
    const t = new DatadogTelemetry(fake.llmobs);
    await withInputKind("topic", () =>
      t.task("x", { status: "ok", headline: "a reader's words", candidates: { nested: true } } as never, async () => {
        t.tag({ kept: 2, api_key: "secret" } as never);
      }),
    );
    const tags = tagsOf(fake.spans[0]!);
    expect(tags).toMatchObject({ status: "ok", kept: 2, input_kind: "topic", outcome: "ok" });
    for (const key of ["headline", "candidates", "api_key"]) expect(tags).not.toHaveProperty(key);
  });

  it("sends an error's class only when it is an identifier", async () => {
    const fake = fakeLlmObs();
    const t = new DatadogTelemetry(fake.llmobs);
    class Named extends Error {}
    Object.defineProperty(Named, "name", { value: "Residents said the water point" });
    await expect(withInputKind("pasted", () => t.task("x", {}, async () => Promise.reject(new Named("m"))))).rejects.toBeInstanceOf(Named);
    expect(tagsOf(fake.spans[0]!)).toMatchObject({ outcome: "error", error_class: "Error" });
    expect(JSON.stringify(fake.spans)).not.toContain("water point");
  });

  describe("within the span budget", () => {
    const NOV = () => Date.UTC(2026, 10, 15);
    /** A brief as the code opens it: the orientation, then `attempts` of writer and two verifier passes. */
    const brief = (t: DatadogTelemetry, attempts: number, work = vi.fn(async () => "brief")) =>
      withInputKind("topic", () =>
        t.workflow("brief", {}, async () => {
          await t.llm({ name: "orientation", model: "m", input: input("a") }, async () => ({ value: 1 }));
          for (let a = 1; a <= attempts; a++) {
            await t.llm({ name: "writer", model: "m", tags: { attempt: a }, input: input("a") }, async () => ({ value: 1 }));
            await t.llm({ name: "verifier", model: "m", tags: { pass: "claims" }, input: input("a") }, async () => ({ value: 1 }));
            await t.llm({ name: "verifier", model: "m", tags: { pass: "rewrites" }, input: input("a") }, async () => ({ value: 1 }));
          }
          await t.tool("geocode", {}, async () => undefined);
          return work();
        }),
      );

    it("traces a brief whole when it fits, all seven LLM spans of a two-attempt brief included", async () => {
      const fake = fakeLlmObs();
      const budget = new SpanBudget(new MemoryBlockSource(), SPANS_PER_BRIEF, NOV);
      const count = vi.spyOn(getMetrics(), "count");
      await brief(new DatadogTelemetry(fake.llmobs, { budget }), 2);
      expect(fake.spans.filter((s) => s.kind === "llm")).toHaveLength(7);
      expect(fake.spans.map((s) => s.name)).toContain("geocode");
      expect(count).toHaveBeenCalledWith("vantage.llmobs.spans_exported", 7);
    });

    it("traces nothing of a brief that does not fit, and still runs its work once", async () => {
      const fake = fakeLlmObs();
      const budget = new SpanBudget(new MemoryBlockSource(), SPANS_PER_BRIEF - 1, NOV);
      const count = vi.spyOn(getMetrics(), "count");
      const work = vi.fn(async () => "brief");
      await expect(brief(new DatadogTelemetry(fake.llmobs, { budget }), 2, work)).resolves.toBe("brief");
      expect(work).toHaveBeenCalledTimes(1);
      expect(fake.spans).toEqual([]);
      expect(count).toHaveBeenCalledWith("vantage.llmobs.spans_over_budget", SPANS_PER_BRIEF);
    });

    it("gives back what a one-attempt brief did not use, so the next one fits", async () => {
      const fake = fakeLlmObs();
      // Room for one full reservation: a brief using four of seven leaves three, plus four more makes seven.
      const budget = new SpanBudget(new MemoryBlockSource(), 11, NOV, 11);
      const t = new DatadogTelemetry(fake.llmobs, { budget });
      await brief(t, 1);
      await brief(t, 1);
      expect(fake.spans.filter((s) => s.name === "brief")).toHaveLength(2);
    });

    it("returns the same error from a refused brief, and from an admitted one", async () => {
      const boom = new Error("model down");
      const refused = new DatadogTelemetry(fakeLlmObs().llmobs, { budget: new SpanBudget(new MemoryBlockSource(), 0, NOV) });
      await expect(refused.workflow("brief", {}, async () => Promise.reject(boom))).rejects.toBe(boom);
      const admitted = new DatadogTelemetry(fakeLlmObs().llmobs, { budget: new SpanBudget(new MemoryBlockSource(), 7, NOV) });
      await expect(admitted.workflow("brief", {}, async () => Promise.reject(boom))).rejects.toBe(boom);
    });

    it("never sends an eighth LLM span for one brief", async () => {
      const fake = fakeLlmObs();
      const t = new DatadogTelemetry(fake.llmobs, { budget: new SpanBudget(new MemoryBlockSource(), 100, NOV) });
      await brief(t, 3);
      expect(fake.spans.filter((s) => s.kind === "llm")).toHaveLength(7);
    });
  
    it("sends no LLM span from work that outlives its brief, once the brief has given its spans back", async () => {
      const fake = fakeLlmObs();
      const t = new DatadogTelemetry(fake.llmobs, { budget: new SpanBudget(new MemoryBlockSource(), 100, NOV) });
      let go: () => void = () => undefined;
      const gate = new Promise<void>((r) => (go = r));
      let late: Promise<unknown> = Promise.resolve();
      await withInputKind("topic", () =>
        t.workflow("brief", {}, async () => {
          // Started inside the brief, opening its span only after the brief has ended.
          late = gate.then(() => t.llm({ name: "orientation", model: "m", input: input("a") }, async () => ({ value: 1 })));
        }),
      );
      go();
      await expect(late).resolves.toBe(1);
      expect(fake.spans.map((s) => s.name)).toEqual(["brief"]);
    });

    it("sends no child of a brief whose own span the SDK failed to open", async () => {
      vi.spyOn(logger, "error").mockImplementation(() => undefined);
      const fake = fakeLlmObs();
      let calls = 0;
      const flaky: LlmObs = {
        ...fake.llmobs,
        trace: (options, fn) => {
          if (calls++ === 0) throw new Error("sdk broke before the callback");
          return fake.llmobs.trace(options, fn);
        },
      };
      const t = new DatadogTelemetry(flaky, { budget: new SpanBudget(new MemoryBlockSource(), 100, NOV) });
      await expect(brief(t, 1)).resolves.toBe("brief");
      expect(fake.spans).toEqual([]);
    });
  });
});
