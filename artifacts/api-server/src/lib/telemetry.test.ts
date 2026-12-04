import { afterEach, describe, expect, it, vi } from "vitest";
import { SIGNALS } from "../brief/signal-names";
import { RecordingTelemetry } from "../test/recording-telemetry";
import {
  ARTICLE_TEXT_LIMIT,
  NoopTelemetry,
  getTelemetry,
  noopTelemetry,
  resetTelemetry,
  setTelemetry,
  toSpan,
  withInputKind,
  type SpanInput,
  type SpanRef,
  type Tags,
  type Telemetry,
} from "./telemetry";

const input = (text = "short"): SpanInput => ({
  promptVersion: "v1",
  topic: "Sudan",
  sources: [{ id: "S1", publisher: "Outlet", url: "https://example.org/a", text }],
});

/** Every wrapping method, called on one implementation with the same `fn`. */
const wrappers = (t: Telemetry) => ({
  workflow: <T>(fn: () => Promise<T>) => t.workflow("w", {}, fn),
  task: <T>(fn: () => Promise<T>) => t.task("t", {}, fn),
  tool: <T>(fn: () => Promise<T>) => t.tool("x", {}, fn),
  llm: <T>(fn: () => Promise<T>) => t.llm({ name: "l", model: "m", input: input() }, async () => ({ value: await fn() })),
});

/** Text whose every 2,000-character window differs, so a cut from the wrong end fails. */
const varied = (n: number) => Array.from({ length: n }, (_, i) => String.fromCharCode(97 + (i % 26)) + (i % 7)).join("").slice(0, n);

afterEach(() => resetTelemetry());

describe.each([
  ["noop", () => new NoopTelemetry()],
  ["recording", () => new RecordingTelemetry()],
])("%s telemetry", (_label, make) => {
  for (const method of ["workflow", "task", "tool", "llm"] as const) {
    it(`${method} runs fn once and returns its value`, async () => {
      const fn = vi.fn(async () => 42);
      expect(await wrappers(make())[method](fn)).toBe(42);
      expect(fn).toHaveBeenCalledTimes(1);
    });

    it(`${method} lets fn's error out as the same object, after one run`, async () => {
      const boom = new DOMException("stopped", "AbortError");
      const fn = vi.fn(async () => {
        throw boom;
      });
      await expect(wrappers(make())[method](fn)).rejects.toBe(boom);
      expect(fn).toHaveBeenCalledTimes(1);
    });
  }
});

describe("the current telemetry", () => {
  it("is the noop by default and can be swapped and restored", () => {
    expect(getTelemetry()).toBe(noopTelemetry);
    const rec = new RecordingTelemetry();
    setTelemetry(rec);
    expect(getTelemetry()).toBe(rec);
    resetTelemetry();
    expect(getTelemetry()).toBe(noopTelemetry);
  });
});

describe("recording telemetry", () => {
  it("nests across await and keeps parallel children under their own parent", async () => {
    const t = new RecordingTelemetry();
    await t.workflow("brief", {}, async () => {
      await t.task("retrieval", {}, async () => {
        await Promise.resolve();
        await t.tool("news-search", {}, async () => "ok");
      });
      // Overlapping branches, each opening a child after its own await.
      await Promise.all(
        ["a", "b"].map((b, i) =>
          t.task(`branch-${b}`, {}, async () => {
            await new Promise((r) => setTimeout(r, i ? 1 : 5));
            await t.tool(`leaf-${b}`, {}, async () => null);
          }),
        ),
      );
    });

    expect(t.roots.map((s) => s.name)).toEqual(["brief"]);
    const brief = t.roots[0]!;
    expect(brief.children.map((s) => s.name)).toEqual(["retrieval", "branch-a", "branch-b"]);
    expect(brief.children[0]!.children.map((s) => s.name)).toEqual(["news-search"]);
    expect(brief.children[1]!.children.map((s) => s.name)).toEqual(["leaf-a"]);
    expect(brief.children[2]!.children.map((s) => s.name)).toEqual(["leaf-b"]);
  });

  it("takes input_kind from the context only, never from a caller's tag", async () => {
    const t = new RecordingTelemetry();
    await t.task("forged", { input_kind: "topic" }, async () => null);
    const forged = t.find("forged");
    expect(forged).toBeDefined();
    expect(forged!.tags).not.toHaveProperty("input_kind");
  });

  it("lets an error whose class cannot be read out unchanged", async () => {
    const t = new RecordingTelemetry();
    const odd = new Error("odd");
    Object.defineProperty(odd, "constructor", { value: null });
    await expect(t.task("t", {}, async () => Promise.reject(odd))).rejects.toBe(odd);
    expect(t.find("t")!.error).toEqual({ class: "unknown" });
  });

  it("runs fn once even when the llm input cannot be read", async () => {
    const t = new RecordingTelemetry();
    const bad = { promptVersion: "v1", topic: null, get sources(): SpanInput["sources"] { throw new Error("unreadable"); } };
    const fn = vi.fn(async () => ({ value: 7 }));
    expect(await t.llm({ name: "writer", model: "m", input: bad }, fn)).toBe(7);
    expect(fn).toHaveBeenCalledTimes(1);
    expect(t.find("writer")!.input).toBeUndefined();
  });

  it("copies input_kind onto every span opened inside withInputKind, and none outside", async () => {
    const t = new RecordingTelemetry();
    await withInputKind("pasted", () =>
      t.workflow("brief", {}, () =>
        t.task("retrieval", {}, async () => {
          await t.tool("article", {}, async () => null);
          await t.llm({ name: "writer", model: "m", input: input() }, async () => ({ value: 1 }));
        }),
      ),
    );
    await t.task("loose", {}, async () => null);

    const inside = t.all().filter((s) => s.name !== "loose");
    expect(inside.map((s) => s.name)).toEqual(["brief", "retrieval", "article", "writer"]);
    for (const span of inside) expect(span.tags.input_kind).toBe("pasted");
    const loose = t.find("loose");
    expect(loose).toBeDefined();
    expect(loose!.tags).not.toHaveProperty("input_kind");
  });

  it("keeps the context's input_kind over a caller's tag", async () => {
    const t = new RecordingTelemetry();
    await withInputKind("pasted", () => t.task("forged", { input_kind: "topic" }, async () => null));
    const forged = t.find("forged");
    expect(forged).toBeDefined();
    expect(forged!.tags.input_kind).toBe("pasted");
  });

  it("never loosens pasted to another kind in a nested context", async () => {
    const t = new RecordingTelemetry();
    await withInputKind("pasted", () => withInputKind("topic", () => t.task("nested", {}, async () => null)));
    const nested = t.find("nested");
    expect(nested).toBeDefined();
    expect(nested!.tags.input_kind).toBe("pasted");
  });

  it("keeps each parallel branch's own input_kind across a timer", async () => {
    const t = new RecordingTelemetry();
    const branch = (kind: "pasted" | "link", ms: number) =>
      withInputKind(kind, async () => {
        await new Promise((r) => setTimeout(r, ms));
        await t.tool(`leaf-${kind}`, {}, async () => null);
      });
    await Promise.all([branch("pasted", 5), branch("link", 1)]);
    expect(t.all()).toHaveLength(2);
    expect(t.find("leaf-pasted")!.tags.input_kind).toBe("pasted");
    expect(t.find("leaf-link")!.tags.input_kind).toBe("link");
  });

  it("records an error by class name only", async () => {
    const t = new RecordingTelemetry();
    await expect(t.task("t", {}, async () => Promise.reject(new TypeError("echoes the reader's article")))).rejects.toThrow();
    const span = t.find("t");
    expect(span).toBeDefined();
    expect(span!.error).toEqual({ class: "TypeError" });
    expect(JSON.stringify(t.roots)).not.toContain("echoes");
  });

  it("stores a link brief's llm input as toSpan cut it, with the answer's output", async () => {
    const t = new RecordingTelemetry();
    await withInputKind("link", () =>
      t.llm({ name: "writer", model: "m", input: input(varied(5_000)) }, async () => ({ value: 1, output: "{}" })),
    );
    const span = t.find("writer");
    expect(span).toBeDefined();
    expect(span!.input!.sources[0]!.text).toBe(varied(5_000).slice(0, ARTICLE_TEXT_LIMIT));
    expect(span!.output).toBe("{}");
    expect(span!.tags.model).toBe("m");
  });

  it("withholds a pasted brief's article text and answer", async () => {
    const t = new RecordingTelemetry();
    await withInputKind("pasted", () =>
      t.llm({ name: "writer", model: "m", input: input("the reader's own article") }, async () => ({ value: 1, output: "quotes it" })),
    );
    const span = t.find("writer");
    expect(span).toBeDefined();
    expect(span!.input!.sources).toHaveLength(1);
    expect(span!.input!.sources[0]!.text).toBe("");
    expect(span!.output).toBeUndefined();
  });

  it("lets fn's error out unchanged, after one run, even when the llm input cannot be read", async () => {
    const t = new RecordingTelemetry();
    const boom = new Error("boom");
    const bad = { promptVersion: "v1", topic: null, get sources(): SpanInput["sources"] { throw new Error("unreadable"); } };
    const fn = vi.fn(async () => Promise.reject(boom));
    await expect(t.llm({ name: "writer", model: "m", input: bad }, fn)).rejects.toBe(boom);
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it("evaluates the span handed to workflow, also after the workflow has finished", async () => {
    const t = new RecordingTelemetry();
    let ref: SpanRef | undefined;
    await t.workflow("brief", {}, async (span) => {
      ref = span;
    });
    t.evaluate(ref!, [{ name: SIGNALS.claimsKept, value: 3 }]);

    expect(t.evaluations).toHaveLength(1);
    expect(t.evaluations[0]!.target.id).toBe(t.find("brief")!.id);
    expect(t.evaluations[0]!.signals).toEqual([{ name: "claims.kept", value: 3 }]);
  });
});

describe("toSpan", () => {
  it("keeps the first 2,000 characters for a link brief and leaves everything else alone", () => {
    withInputKind("link", () => {
      const long = input(varied(5_000));
      const out = toSpan(long);
      expect(out.sources[0]!.text).toBe(varied(5_000).slice(0, ARTICLE_TEXT_LIMIT));
      expect(out.sources[0]).toMatchObject({ id: "S1", publisher: "Outlet", url: "https://example.org/a" });
      expect(out).toMatchObject({ promptVersion: "v1", topic: "Sudan" });
      expect(toSpan(input(varied(ARTICLE_TEXT_LIMIT))).sources[0]!.text).toHaveLength(ARTICLE_TEXT_LIMIT);
      expect(toSpan(input(varied(ARTICLE_TEXT_LIMIT + 1))).sources[0]!.text).toBe(varied(ARTICLE_TEXT_LIMIT));
      expect(toSpan(input()).sources[0]!.text).toBe("short");
      expect(long.sources[0]!.text).toHaveLength(5_000);
      const extra = { ...long, sources: [{ ...long.sources[0]!, rawPrompt: "the whole prompt" }] };
      expect(toSpan(extra).sources[0]).not.toHaveProperty("rawPrompt");
    });
  });

  it("withholds text, topic and source URLs when the input kind is pasted or missing", () => {
    for (const out of [withInputKind("pasted", () => toSpan(input())), toSpan(input())]) {
      expect(out.sources).toHaveLength(1);
      expect(out.sources[0]).toMatchObject({ id: "S1", publisher: "Outlet", url: "", text: "" });
      expect(out.topic).toBeNull();
    }
  });

  it("sends source URLs without their query string or fragment", () => {
    const out = withInputKind("topic", () => toSpan({ ...input(), sources: [{ ...input().sources[0]!, url: "https://example.org/a?token=abc&q=reader#top" }] }));
    expect(out.sources[0]!.url).toBe("https://example.org/a");
  });
});

describe("tags", () => {
  it("accept only the listed keys", () => {
    const ok: Tags = { outcome: "ok", input_kind: "topic" };
    // @ts-expect-error: an unlisted key is a type error, so it cannot reach a span unreviewed.
    const bad: Tags = { not_a_tag: 1 };
    expect([ok, bad]).toHaveLength(2);
  });
});

describe("telling a cancelled span from a failed one", () => {
  it("never throws while reading the error", async () => {
    const { isAbort } = await import("./telemetry");
    const hostile = new Error("x");
    Object.defineProperty(hostile, "name", { get() { throw new Error("replacement"); } });
    expect(isAbort(hostile)).toBe(false);
    expect(isAbort(new DOMException("stop", "AbortError"))).toBe(true);
  });
});
