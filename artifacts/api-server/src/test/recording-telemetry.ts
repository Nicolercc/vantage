import { protectMessages, type Message } from "../lib/telemetry-privacy";
import {
  allowedTags,
  isAbort,
  llmMessages,
  spanContext,
  toSpan,
  toSpanOutput,
  type ExportedInput,
  type LlmCall,
  type LlmResult,
  type SpanInput,
  type SpanKind,
  type SpanRef,
  type Tags,
  type Telemetry,
  type TrustSignal,
} from "../lib/telemetry";

export type RecordedSpan = {
  id: string;
  name: string;
  kind: SpanKind;
  tags: Tags;
  input?: ExportedInput;
  output?: string;
  usage?: { inputTokens: number; outputTokens: number };
  /** What Datadog would be sent for this LLM span, after the seam and the privacy processor. */
  sent?: { input: Message[]; output: Message[] };
  /** Class name only: an SDK error's message can echo the request. */
  error?: { class: string };
  children: RecordedSpan[];
};
export type RecordedEvaluation = { target: SpanRef; signals: TrustSignal[] };

/** Keeps every span and evaluation in memory, nested as the async context nests them. */
/** Shared by every recorder: the async context is shared too, so ids must not repeat across instances. */
let nextId = 1;

/** Never lets reading an error replace it. */
function errorClass(err: unknown): string {
  try {
    return err instanceof Error ? err.constructor.name : typeof err;
  } catch {
    return "unknown";
  }
}

export class RecordingTelemetry implements Telemetry {
  /**
   * `privacy: "off"` sends every span's raw input and output, with no seam
   * and no processor. Only the leak test's control uses it, to prove the
   * leak check can see a leak.
   */
  constructor(private readonly options: { privacy?: "on" | "off" } = {}) {}

  roots: RecordedSpan[] = [];
  evaluations: RecordedEvaluation[] = [];
  flushed = 0;
  private byId = new Map<string, RecordedSpan>();
  /** As in Datadog, a finished span takes no more tags. */
  private openIds = new Set<string>();

  private async open<T>(kind: SpanKind, name: string, tags: Tags, run: (ref: SpanRef, span: RecordedSpan) => Promise<T>): Promise<T> {
    const store = spanContext.getStore();
    const ref: SpanRef = Object.freeze({ id: `span-${nextId++}`, kind, name });
    // input_kind comes from the async context only: a caller's tag must not stand in for it.
    const { input_kind: _ignored, ...rest } = tags;
    const inputKind = store?.inputKind;
    const span: RecordedSpan = { id: ref.id, name, kind, tags: allowedTags({ ...rest, ...(inputKind ? { input_kind: inputKind } : {}) }), children: [] };
    const parent = store?.parent ? this.byId.get(store.parent.id) : undefined;
    (parent ? parent.children : this.roots).push(span);
    this.byId.set(ref.id, span);
    this.openIds.add(ref.id);
    try {
      const value = await spanContext.run({ ...store, parent: ref }, () => run(ref, span));
      span.tags.outcome = "ok";
      return value;
    } catch (err) {
      // As the Datadog adapter records it.
      span.tags.outcome = isAbort(err) ? "cancelled" : "error";
      span.error = { class: errorClass(err) };
      throw err;
    } finally {
      this.openIds.delete(ref.id);
    }
  }

  workflow<T>(name: string, tags: Tags, fn: (span: SpanRef) => Promise<T>): Promise<T> {
    return this.open("workflow", name, tags, (ref) => fn(ref));
  }
  task<T>(name: string, tags: Tags, fn: () => Promise<T>): Promise<T> {
    return this.open("task", name, tags, () => fn());
  }
  tool<T>(name: string, tags: Tags, fn: () => Promise<T>): Promise<T> {
    return this.open("tool", name, tags, () => fn());
  }
  llm<T>(call: LlmCall, fn: () => Promise<LlmResult<T>>): Promise<T> {
    return this.open("llm", call.name, { ...call.tags, model: call.model }, async (_ref, span) => {
      // Recording must never stop the work: a bad input leaves the span without one, and fn still runs.
      try {
        span.input = toSpan(call.input);
      } catch {
        span.input = undefined;
      }
      const result = await fn();
      span.output = toSpanOutput(result.output);
      span.usage = result.usage;
      try {
        span.sent = this.send(call.input, result.output);
      } catch {
        span.sent = undefined;
      }
      return result.value;
    });
  }
  private send(input: SpanInput, output: string | undefined): { input: Message[]; output: Message[] } {
    if (this.options.privacy === "off") {
      return { input: [{ role: "user", content: JSON.stringify(input) }], output: output === undefined ? [] : [{ role: "assistant", content: output }] };
    }
    const kind = spanContext.getStore()?.inputKind;
    const built = llmMessages(input, output);
    return { input: protectMessages(kind, built.input), output: protectMessages(kind, built.output) };
  }

  tag(tags: Tags): void {
    const parent = spanContext.getStore()?.parent;
    const span = parent && this.openIds.has(parent.id) ? this.byId.get(parent.id) : undefined;
    if (!span) return;
    const { input_kind: _ignored, ...rest } = tags;
    Object.assign(span.tags, allowedTags(rest));
  }
  evaluate(target: SpanRef, signals: TrustSignal[]): void {
    this.evaluations.push({ target, signals });
  }
  async flush(): Promise<void> {
    this.flushed++;
  }

  /** Every span, depth first. */
  all(): RecordedSpan[] {
    const out: RecordedSpan[] = [];
    const walk = (s: RecordedSpan) => (out.push(s), s.children.forEach(walk));
    this.roots.forEach(walk);
    return out;
  }
  find(name: string): RecordedSpan | undefined {
    return this.all().find((s) => s.name === name);
  }
  reset(): void {
    this.roots = [];
    this.evaluations = [];
    this.flushed = 0;
    this.byId.clear();
    this.openIds.clear();
  }
}
