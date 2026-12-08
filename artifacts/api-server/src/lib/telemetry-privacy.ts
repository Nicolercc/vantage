/**
 * The last check on what an LLM span sends, registered with
 * `llmobs.registerProcessor` and applied by the test recorder too, so tests
 * see what Datadog would.
 *
 * A processor sees one span at a time, so it judges each span by its own
 * `input_kind` tag. Text may leave only for `topic` and `link`; for `pasted`,
 * a missing tag or anything else, every message is replaced by a note of its
 * length. A span nobody labelled is treated as private, so a call site added
 * later cannot leak by default.
 *
 * Text that may leave is still scrubbed: email addresses and phone numbers
 * are replaced, and every URL loses its query string and fragment, wherever
 * it appears in the text.
 */
export type Message = { content: unknown; role?: string };

const SENDABLE = new Set(["topic", "link"]);
const ROLES = new Set(["user", "assistant", "system", ""]);

export const withheldNote = (chars: number) => `[withheld: reader text, ${chars} characters]`;

const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
// International form only: a bare run of digits is as likely a date range or a figure in a public article.
const PHONE = /\+\d(?:[\s().-]*\d){6,}/g;
const URL_QUERY = /(https?:\/\/[^\s?#"'<>\\]+)[?#][^\s"'<>\\]*/gi;

/** Email addresses, phone numbers and URL queries out of text that may otherwise be sent. */
export function scrub(text: string): string {
  return text.replace(URL_QUERY, "$1").replace(EMAIL, "[email]").replace(PHONE, "[phone]");
}

const asText = (content: unknown) => (typeof content === "string" ? content : JSON.stringify(content) ?? "");

/** What one list of messages may send, for a span of `inputKind`. */
export function protectMessages(inputKind: unknown, messages: Message[]): Message[] {
  const send = typeof inputKind === "string" && SENDABLE.has(inputKind);
  return messages.map((m) => {
    const text = asText(m.content);
    // A role is sent only when it is one of the known ones: it is a string a caller could fill with anything.
    const role = typeof m.role === "string" && ROLES.has(m.role) ? { role: m.role } : {};
    return { ...role, content: send ? scrub(text) : withheldNote(text.length) };
  });
}

/** The part of dd-trace's `LLMObservabilitySpan` this uses. */
export type ProcessorSpan = { input: Message[]; output: Message[]; getTag(key: string): string | undefined };

/**
 * The processor itself. It never throws: dd-trace would log the error, and an
 * error here could carry span text. If anything goes wrong it sends nothing.
 */
export function privacyProcessor<S extends ProcessorSpan>(span: S): S | null {
  try {
    const kind = span.getTag("input_kind");
    span.input = protectMessages(kind, span.input ?? []);
    span.output = protectMessages(kind, span.output ?? []);
    return span;
  } catch {
    try {
      span.input = [];
      span.output = [];
      return span;
    } catch {
      // null drops the span: better no trace than one that may leak.
      return null;
    }
  }
}
