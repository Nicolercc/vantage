import { AsyncLocalStorage } from "node:async_hooks";
import type { SignalName } from "../brief/signal-names";

/**
 * The seam between the brief and any tracer. The brief calls these methods;
 * the default does nothing, tests record, and the Datadog adapter exports.
 *
 * Rules every implementation keeps:
 * - `fn` runs exactly once. Retrying it would call the model, and pay, twice.
 * - An error from `fn` comes out as the same object, so deadline code still recognises its own abort.
 * - Every span carries `input_kind`; the privacy processor withholds a span without one.
 * - Any timer an implementation starts is `unref()`'d, so telemetry never holds the process open.
 */

/** Every tag a span may carry. The privacy processor allows these keys and no others. */
export const TAG_KEYS = {
  inputKind: "input_kind",
  briefId: "brief_id",
  requestId: "request_id",
  attempt: "attempt",
  outcome: "outcome",
  origin: "origin",
  providers: "providers",
  providersOk: "providers_ok",
  status: "status",
  candidates: "candidates",
  kept: "kept",
  chars: "chars",
  sources: "sources",
  outlets: "outlets",
  countries: "countries",
  model: "model",
  tokens: "tokens",
  pass: "pass",
  proposed: "proposed",
  dropped: "dropped",
  reasons: "reasons",
  places: "places",
  pinned: "pinned",
  disagreed: "disagreed",
  skipped: "skipped",
} as const;

export type TagKey = (typeof TAG_KEYS)[keyof typeof TAG_KEYS];
export type Tags = Partial<Record<TagKey, string | number | boolean>>;
export const ALLOWED_TAG_KEYS: ReadonlySet<TagKey> = new Set(Object.values(TAG_KEYS));

export type InputKind = "topic" | "link" | "pasted";
export type SpanKind = "workflow" | "task" | "tool" | "llm";

/** An opaque handle to a span, so a grade can be attached after the work has finished. */
export type SpanRef = { readonly id: string; readonly kind: SpanKind; readonly name: string };

/**
 * What an LLM span may describe, in parts. There is no field for a whole
 * prompt: the prompt the model receives is never handed to a tracer.
 */
export type SpanInput = {
  promptVersion: string;
  topic: string | null;
  sources: { id: string; publisher: string; url: string; text: string }[];
};
/** A `SpanInput` after `toSpan()`: the same shape, with each article cut. */
export type ExportedInput = {
  promptVersion: string;
  topic: string | null;
  sources: { id: string; publisher: string; url: string; text: string }[];
};

/** An article's text is sent no further than this, for link briefs. Pasted text is withheld later, in the processor. */
export const ARTICLE_TEXT_LIMIT = 2_000;

/** Text may leave only for these kinds; pasted, missing or unknown withholds it here, before any processor. */
const canSendText = () => {
  const kind = spanContext.getStore()?.inputKind;
  return kind === "topic" || kind === "link";
};

const withoutQuery = (url: string) => url.split(/[?#]/, 1)[0] ?? "";

/** The one transform from a span's input to what is exported, shared by every implementation. */
export function toSpan(input: SpanInput): ExportedInput {
  const send = canSendText();
  return {
    promptVersion: input.promptVersion,
    // A topic typed alongside pasted text is the reader's too.
    topic: send ? input.topic : null,
    // Fields are picked, not spread: an extra field on a source (a raw prompt, say) must not ride along.
    sources: input.sources.map((s) => ({
      id: s.id,
      publisher: s.publisher,
      // A query string can carry a token or the reader's search; it never leaves.
      url: send ? withoutQuery(s.url) : "",
      text: send ? s.text.slice(0, ARTICLE_TEXT_LIMIT) : "",
    })),
  };
}

/** A model's answer can quote the article it was given, so it is withheld on the same terms as the input. */
export function toSpanOutput(output: string | undefined): string | undefined {
  return canSendText() ? output : undefined;
}

export type LlmResult<T> = { value: T; output?: string; usage?: { inputTokens: number; outputTokens: number } };
export type TrustSignal = { name: SignalName; value: number | string };

export interface Telemetry {
  workflow<T>(name: string, tags: Tags, fn: (span: SpanRef) => Promise<T>): Promise<T>;
  task<T>(name: string, tags: Tags, fn: () => Promise<T>): Promise<T>;
  tool<T>(name: string, tags: Tags, fn: () => Promise<T>): Promise<T>;
  llm<T>(call: { name: string; model: string; input: SpanInput }, fn: () => Promise<LlmResult<T>>): Promise<T>;
  /** Explicit target: grading can finish after the work. */
  evaluate(target: SpanRef, signals: TrustSignal[]): void;
  flush(): Promise<void>;
}

/** The async context every implementation nests in: what kind of input the work rests on, and the open span. */
type SpanContext = { inputKind?: InputKind; parent?: SpanRef };
export const spanContext = new AsyncLocalStorage<SpanContext>();

/** Run `fn` as work on one kind of input; every span it opens carries that kind. */
export function withInputKind<T>(kind: InputKind, fn: () => T): T {
  const store = spanContext.getStore();
  // Work nested inside a pasted brief still rests on pasted text: it never loosens to another kind.
  const inputKind = store?.inputKind === "pasted" ? "pasted" : kind;
  return spanContext.run({ ...store, inputKind }, fn);
}

export function currentInputKind(): InputKind | undefined {
  return spanContext.getStore()?.inputKind;
}

const NOOP_SPAN: SpanRef = Object.freeze({ id: "noop", kind: "workflow", name: "noop" });

/** The default: runs the work and records nothing. */
export class NoopTelemetry implements Telemetry {
  workflow<T>(_name: string, _tags: Tags, fn: (span: SpanRef) => Promise<T>): Promise<T> {
    return fn(NOOP_SPAN);
  }
  task<T>(_name: string, _tags: Tags, fn: () => Promise<T>): Promise<T> {
    return fn();
  }
  tool<T>(_name: string, _tags: Tags, fn: () => Promise<T>): Promise<T> {
    return fn();
  }
  async llm<T>(_call: { name: string; model: string; input: SpanInput }, fn: () => Promise<LlmResult<T>>): Promise<T> {
    return (await fn()).value;
  }
  evaluate(): void {}
  async flush(): Promise<void> {}
}

export const noopTelemetry: Telemetry = new NoopTelemetry();

let current: Telemetry = noopTelemetry;

export function setTelemetry(next: Telemetry): void {
  current = next;
}
export function getTelemetry(): Telemetry {
  return current;
}
export function resetTelemetry(): void {
  current = noopTelemetry;
}
