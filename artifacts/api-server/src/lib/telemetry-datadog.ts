import { METRICS } from "../brief/signal-names";
import { logger } from "./logger";
import { getMetrics } from "./metrics";
import {
  allowedTags,
  isAbort,
  llmMessages,
  spanContext,
  type LlmCall,
  type LlmResult,
  type SpanKind,
  type SpanRef,
  type Tags,
  type Telemetry,
  type TrustSignal,
} from "./telemetry";

/** The part of `tracer.llmobs` this adapter uses, so tests can pass a fake. */
export type LlmObs = {
  trace<T>(options: { kind: SpanKind; name: string; modelName?: string; modelProvider?: string }, fn: (span: unknown) => T): T;
  annotate(span: unknown, options: { inputData?: unknown; outputData?: unknown; metrics?: Record<string, number>; tags?: Record<string, unknown> }): void;
  exportSpan(span?: unknown): { spanId: string; traceId: string };
  submitEvaluation(
    spanContext: { spanId: string; traceId: string },
    options: { label: string; metricType: "score" | "categorical"; value: string | number; mlApp?: string },
  ): void;
  flush(): void;
};

/** Spans kept for a later grade. Grading finishes within seconds, so a small window is enough. */
const EXPORTED_MAX = 1_000;
/** LLM spans one brief can open: the orientation, and per attempt (two at most) the writer and two verifier passes. */
export const SPANS_PER_BRIEF = 7;

/** The span budget as the adapter uses it. */
export type Budget = { reserve(n: number): Promise<string | null>; release(n: number, month: string): void };
const LOG_EVERY_MS = 60_000;

let nextId = 1;

/** Never lets reading an error replace it. */
function errorClass(err: unknown): string {
  try {
    const name = err instanceof Error ? err.constructor.name : typeof err;
    // A class name can be set at run time; anything that is not an identifier is not sent.
    return /^[A-Za-z_$][\w$]{0,63}$/.test(name) ? name : "Error";
  } catch {
    return "unknown";
  }
}

/**
 * Telemetry exported through `dd-trace`'s LLM Observability SDK.
 *
 * The SDK is treated as unreliable: a failure in it is logged at most once a
 * minute and never reaches the brief. `fn` runs exactly once whatever the SDK
 * does, and its value or error comes back unchanged. The SDK never sees a
 * rejection: it would record the error's message, and an SDK error's message
 * can echo the request. Outcomes are recorded as a tag and a class name instead.
 */
export class DatadogTelemetry implements Telemetry {
  /** SDK spans still open, so `tag()` can reach the innermost one. */
  private open_ = new Map<string, unknown>();
  private exported = new Map<string, { spanId: string; traceId: string }>();
  private lastLogged = -Infinity;

  constructor(
    private readonly llmobs: LlmObs,
    private readonly options: { mlApp?: string; now?: () => number; flushWaitMs?: number; budget?: Budget } = {},
  ) {}

  /** Logs a failure in the SDK, at most once a minute. Class only: the message can echo span data. */
  private fail(where: string, err: unknown): void {
    const now = (this.options.now ?? Date.now)();
    if (now - this.lastLogged < LOG_EVERY_MS) return;
    this.lastLogged = now;
    logger.error({ where, errorClass: errorClass(err) }, "telemetry: Datadog SDK failed; the brief is unaffected");
  }

  private safe(where: string, fn: () => void): void {
    try {
      fn();
    } catch (err) {
      this.fail(where, err);
    }
  }

  /**
   * Admits a span to the budget, then traces it. A root span reserves the
   * most LLM spans its work can open; refused, the work runs untraced, all
   * of it. Unused spans go back when the root ends.
   */
  private async open<T>(
    kind: SpanKind,
    name: string,
    tags: Tags,
    body: (span: unknown, ref: SpanRef) => Promise<T>,
    model?: string,
  ): Promise<T> {
    const store = spanContext.getStore();
    const ref: SpanRef = Object.freeze({ id: `dd-${nextId++}`, kind, name });
    const untraced = () => spanContext.run({ ...store, parent: ref, untraced: true }, async () => body(undefined, ref));
    const budget = this.options.budget;
    if (store?.untraced) return untraced();
    if (!budget) return this.traced(kind, name, tags, body, ref, store, model);

    if (store?.trace) {
      // Within an admitted brief. More LLM spans than it reserved would pass the cap; the extra one is not sent.
      if (kind === "llm") {
        // Work that outlives its brief (a late orientation) must not spend spans the brief has given back.
        if (store.trace.closed || store.trace.used >= store.trace.reserved) return untraced();
        store.trace.used += 1;
      }
      return this.traced(kind, name, tags, body, ref, store, model);
    }

    const cost = kind === "workflow" ? SPANS_PER_BRIEF : kind === "llm" ? 1 : 0;
    // Retrieval and tool spans outside a brief are free.
    if (cost === 0) return this.traced(kind, name, tags, body, ref, store, model);
    let month: string | null = null;
    try {
      month = await budget.reserve(cost);
    } catch (err) {
      this.fail("budget", err);
    }
    if (month === null) {
      getMetrics().count(METRICS.spansWithheld, cost);
      return untraced();
    }
    const trace = { reserved: cost, used: kind === "llm" ? 1 : 0, closed: false };
    try {
      return await this.traced(kind, name, tags, body, ref, { ...store, trace }, model);
    } finally {
      // Closed first: from here on nothing under this brief may open an LLM span. An orientation still
      // running opened its span at the start, so it is already counted.
      trace.closed = true;
      const charged = month;
      this.safe("budget", () => budget.release(cost - trace.used, charged));
      getMetrics().count(METRICS.spansExported, trace.used);
    }
  }

  private async traced<T>(
    kind: SpanKind,
    name: string,
    tags: Tags,
    body: (span: unknown, ref: SpanRef) => Promise<T>,
    ref: SpanRef,
    store: ReturnType<typeof spanContext.getStore>,
    model?: string,
  ): Promise<T> {
    // input_kind comes from the async context only: a caller's tag must not stand in for it.
    const { input_kind: _ignored, ...rest } = tags;
    const spanTags = allowedTags({ ...rest, ...(store?.inputKind ? { input_kind: store.inputKind } : {}) });

    let outcome: Promise<T> | undefined;
    // Once only: an SDK that calls back twice must not run the work twice.
    const start = (span: unknown) => {
      // async: a synchronous throw from the work becomes this promise's rejection, so it can never
      // reach the SDK as a throw (which could call back again) or leave outcome unset.
      outcome ??= spanContext.run({ ...store, parent: ref }, async () => body(span, ref));
      return outcome;
    };

    try {
      const traced: unknown = this.llmobs.trace({ kind, name, ...(model ? { modelName: model, modelProvider: "anthropic" } : {}) }, (span) => {
        this.safe("annotate", () => this.llmobs.annotate(span, { tags: spanTags }));
        this.safe("export", () => this.remember(ref, this.llmobs.exportSpan(span)));
        this.open_.set(ref.id, span);
        // The SDK ends the span when this settles; it always resolves, so no error message reaches it.
        return start(span).then(
          () => {
            this.open_.delete(ref.id);
            this.safe("annotate", () => this.llmobs.annotate(span, { tags: { outcome: "ok" } }));
          },
          (err: unknown) => {
            this.open_.delete(ref.id);
            this.safe("annotate", () =>
              this.llmobs.annotate(span, { tags: allowedTags({ outcome: isAbort(err) ? "cancelled" : "error", error_class: errorClass(err) }) }),
            );
          },
        );
      });
      // The SDK's own promise ends the span; if that code fails, it must not become an unhandled rejection.
      if (traced && typeof (traced as Promise<unknown>).then === "function") {
        (traced as Promise<unknown>).then(undefined, (err: unknown) => this.fail("trace", err));
      }
    } catch (err) {
      this.fail("trace", err);
    }
    // The SDK failed before calling back: run the work untraced, all of it, so no child is sent without its parent.
    return outcome ?? (outcome = spanContext.run({ ...store, parent: ref, untraced: true }, async () => body(undefined, ref)));
  }

  private remember(ref: SpanRef, ctx: { spanId: string; traceId: string }): void {
    if (this.exported.size >= EXPORTED_MAX) this.exported.delete(this.exported.keys().next().value as string);
    this.exported.set(ref.id, ctx);
  }

  workflow<T>(name: string, tags: Tags, fn: (span: SpanRef) => Promise<T>): Promise<T> {
    return this.open("workflow", name, tags, (_span, ref) => fn(ref));
  }
  task<T>(name: string, tags: Tags, fn: () => Promise<T>): Promise<T> {
    return this.open("task", name, tags, () => fn());
  }
  tool<T>(name: string, tags: Tags, fn: () => Promise<T>): Promise<T> {
    return this.open("tool", name, tags, () => fn());
  }
  llm<T>(call: LlmCall, fn: () => Promise<LlmResult<T>>): Promise<T> {
    return this.open(
      "llm",
      call.name,
      { ...call.tags, model: call.model },
      async (span) => {
        const result = await fn();
        if (span !== undefined) {
          this.safe("annotate", () => {
            const sent = llmMessages(call.input, result.output);
            this.llmobs.annotate(span, {
              inputData: sent.input,
              ...(sent.output.length > 0 ? { outputData: sent.output } : {}),
              ...(result.usage ? { metrics: { inputTokens: result.usage.inputTokens, outputTokens: result.usage.outputTokens } } : {}),
            });
          });
        }
        return result.value;
      },
      call.model,
    );
  }
  tag(tags: Tags): void {
    this.safe("tag", () => {
      const parent = spanContext.getStore()?.parent;
      const span = parent ? this.open_.get(parent.id) : undefined;
      if (span === undefined) return;
      // input_kind is the context's alone; a caller cannot change it after the span opened.
      const { input_kind: _ignored, ...rest } = tags;
      this.llmobs.annotate(span, { tags: allowedTags(rest) });
    });
  }
  evaluate(target: SpanRef, signals: TrustSignal[]): void {
    const ctx = this.exported.get(target.id);
    if (!ctx) return;
    for (const signal of signals) {
      this.safe("evaluate", () =>
        this.llmobs.submitEvaluation(ctx, {
          label: signal.name,
          metricType: typeof signal.value === "number" ? "score" : "categorical",
          value: signal.value,
          ...(this.options.mlApp ? { mlApp: this.options.mlApp } : {}),
        }),
      );
    }
  }
  /**
   * The SDK's flush starts the send and returns at once. Waiting a moment
   * lets the last batch leave before the process exits; the caller caps it.
   */
  async flush(): Promise<void> {
    this.safe("flush", () => this.llmobs.flush());
    const wait = this.options.flushWaitMs ?? 1_500;
    if (wait > 0) await new Promise<void>((resolve) => setTimeout(resolve, wait).unref());
  }
}
