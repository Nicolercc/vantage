/**
 * What `dd-trace` really sends, captured by a localhost stand-in for the
 * Datadog Agent. The recorder in the unit tests cannot prove how dd-trace
 * serialises a span; this can. It runs in its own process (`pnpm
 * test:privacy-export`), because dd-trace patches globals when it starts.
 * No key and no network beyond 127.0.0.1.
 */
import assert from "node:assert/strict";
import { createServer, type IncomingMessage } from "node:http";
import { after, before, test } from "node:test";
import { gunzipSync } from "node:zlib";
import tracer from "dd-trace";
import { ALLOWED_TAG_KEYS, withInputKind, type SpanInput } from "../lib/telemetry";
import { DatadogTelemetry, type LlmObs } from "../lib/telemetry-datadog";
import { privacyProcessor } from "../lib/telemetry-privacy";

const PASTED =
  "Residents said the water point near the clinic behind Tawila market had been dry for nine days, " +
  "and families queued from before dawn with jerrycans they had carried down from the hills.";
// Past character 2,000 of a linked article sits a phrase that must never be sent.
const LINKED = `${"The ceasefire talks resumed in Jeddah. ".repeat(60).slice(0, 2_000)}BEYOND-THE-LIMIT marker text that stays home.`;
// What dd-trace adds to every span on its own; anything else must be one of ours.
const SDK_TAGS = new Set(["version", "env", "service", "source", "ml_app", "ddtrace.version", "error", "language", "error_type"]);

const captured: Array<{ path: string; body: Buffer }> = [];
const server = createServer((req: IncomingMessage, res) => {
  const chunks: Buffer[] = [];
  req.on("data", (c: Buffer) => chunks.push(c));
  req.on("end", () => {
    let body = Buffer.concat(chunks);
    if (req.headers["content-encoding"] === "gzip") body = gunzipSync(body);
    captured.push({ path: req.url ?? "", body });
    res.setHeader("Content-Type", "application/json");
    // /info tells dd-trace this agent proxies LLM Observability events.
    res.end(req.url === "/info" ? JSON.stringify({ endpoints: ["/v0.4/traces", "/evp_proxy/v2/"] }) : "{}");
  });
});

const input = (text: string, url: string): SpanInput => ({
  promptVersion: "test",
  topic: "Sudan water Tawila",
  sources: [{ id: "S1", publisher: "Reader", url, text }],
});

/** Enough msgpack to read the trace payload: dd-trace sends LLM events inside APM spans' meta_struct. */
function unpack(buf: Buffer): unknown {
  let at = 0;
  const str = (n: number) => buf.toString("utf8", at, (at += n));
  const bin = (n: number) => buf.subarray(at, (at += n));
  const arr = (n: number) => Array.from({ length: n }, () => read());
  const map = (n: number) => Object.fromEntries(Array.from({ length: n }, () => [read(), read()]));
  function read(): unknown {
    const b = buf[at++]!;
    if (b <= 0x7f) return b;
    if (b >= 0xe0) return b - 0x100;
    if ((b & 0xf0) === 0x80) return map(b & 0x0f);
    if ((b & 0xf0) === 0x90) return arr(b & 0x0f);
    if ((b & 0xe0) === 0xa0) return str(b & 0x1f);
    const u = (n: number) => { const v = buf.readUIntBE(at, n); at += n; return v; };
    switch (b) {
      case 0xc0: return null;
      case 0xc2: return false;
      case 0xc3: return true;
      case 0xc4: return bin(u(1));
      case 0xc5: return bin(u(2));
      case 0xc6: return bin(u(4));
      case 0xca: { const v = buf.readFloatBE(at); at += 4; return v; }
      case 0xcb: { const v = buf.readDoubleBE(at); at += 8; return v; }
      case 0xcc: return u(1);
      case 0xcd: return u(2);
      case 0xce: return u(4);
      case 0xcf: { const v = buf.readBigUInt64BE(at); at += 8; return Number(v); }
      case 0xd0: { const v = buf.readInt8(at); at += 1; return v; }
      case 0xd1: { const v = buf.readInt16BE(at); at += 2; return v; }
      case 0xd2: { const v = buf.readInt32BE(at); at += 4; return v; }
      case 0xd3: { const v = buf.readBigInt64BE(at); at += 8; return Number(v); }
      case 0xd9: return str(u(1));
      case 0xda: return str(u(2));
      case 0xdb: return str(u(4));
      case 0xdc: return arr(u(2));
      case 0xdd: return arr(u(4));
      case 0xde: return map(u(2));
      case 0xdf: return map(u(4));
      default: throw new Error(`msgpack type 0x${b.toString(16)} not handled`);
    }
  }
  return read();
}

const EXPECTED = ["brief", "brief", "raw-pasted", "raw-unlabelled", "verifier", "writer", "writer"];

type LlmEvent = { name: string; tags: Record<string, string>; meta: Record<string, unknown> };

let telemetry: DatadogTelemetry;

before(async () => {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as { port: number };
  tracer.init({
    url: `http://127.0.0.1:${port}`,
    llmobs: { mlApp: "vantage-export-test", agentlessEnabled: false },
    plugins: false,
    startupLogs: false,
    env: "test",
  });
  tracer.llmobs.registerProcessor(privacyProcessor as never);
  telemetry = new DatadogTelemetry(tracer.llmobs as unknown as LlmObs, { flushWaitMs: 0 });

  await withInputKind("pasted", () =>
    telemetry.workflow("brief", { brief_id: "b-pasted" }, async () => {
      await telemetry.llm({ name: "writer", model: "m", input: input(PASTED, "") }, async () => ({ value: 1, output: `Quote: ${PASTED}` }));
      // A failure whose message quotes the article: only its class may leave.
      await telemetry
        .llm({ name: "verifier", model: "m", tags: { pass: "claims" }, input: input(PASTED, "") }, async () => Promise.reject(new Error(PASTED)))
        .catch(() => undefined);
      telemetry.tag({ attempt: 1 });
    }),
  );
  await withInputKind("link", () =>
    telemetry.workflow("brief", { brief_id: "b-link" }, () =>
      telemetry.llm({ name: "writer", model: "m", input: input(LINKED, "https://news.example.org/a?token=s3cret#p") }, async () => ({ value: 1, output: "{}" })),
    ),
  );

  // Spans that skip the seam, as a call site added later might: only the processor stands between them and the wire.
  const raw = tracer.llmobs as unknown as LlmObs;
  for (const [name, tags] of [["raw-pasted", { input_kind: "pasted" }], ["raw-unlabelled", {}]] as const) {
    raw.trace({ kind: "llm", name }, (span) => raw.annotate(span, { inputData: [{ role: "user", content: PASTED }], outputData: [{ role: "assistant", content: PASTED }], tags }));
  }

  tracer.llmobs.flush();
  const deadline = Date.now() + 10_000;
  while (llmobsEvents().length < EXPECTED.length && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 100));
    tracer.llmobs.flush();
    (tracer as unknown as { _tracer?: { _exporter?: { flush?: () => void } } })._tracer?._exporter?.flush?.();
  }
});

after(() => {
  server.close();
  // dd-trace keeps timers alive; this process exists only for these tests.
  setTimeout(() => process.exit(process.exitCode ?? 0), 100).unref();
});

const everything = () => captured.map((c) => c.body.toString("latin1")).join("\n");
/** Every LLM Observability event sent, from either transport dd-trace may choose. */
function llmobsEvents(): LlmEvent[] {
  const events: LlmEvent[] = [];
  for (const c of captured) {
    if (c.path.includes("llmobs")) {
      const parsed = JSON.parse(c.body.toString("utf8")) as unknown;
      for (const batch of Array.isArray(parsed) ? parsed : [parsed]) {
        for (const span of (batch as { spans: Array<{ name: string; tags: string[]; meta: Record<string, unknown> }> }).spans) {
          events.push({ ...span, tags: Object.fromEntries(span.tags.map((t) => [t.slice(0, t.indexOf(":")), t.slice(t.indexOf(":") + 1)])) });
        }
      }
    } else if (c.path.startsWith("/v0.4/traces")) {
      for (const trace of unpack(c.body) as Array<Array<{ meta_struct?: Record<string, unknown> }>>) {
        for (const span of trace) {
          const raw = span.meta_struct?.["_llmobs"];
          if (raw) events.push((Buffer.isBuffer(raw) ? unpack(raw) : raw) as LlmEvent);
        }
      }
    }
  }
  return events;
}

/** Every check below first needs the spans it inspects to have been sent. */
function exported(): LlmEvent[] {
  const events = llmobsEvents();
  assert.deepEqual(events.map((s) => s.name).sort(), EXPECTED);
  return events;
}

test("spans were exported, so the checks below can see them", () => {
  exported();
});

test("no 20-character run of pasted text leaves, in any request to the agent", () => {
  exported();
  const sent = everything();
  const leaked = Array.from({ length: PASTED.length - 19 }, (_, i) => PASTED.slice(i, i + 20)).filter((run) => sent.includes(run));
  assert.deepEqual(leaked, []);
});

test("a linked article is cut at 2,000 characters and its URL loses its query", () => {
  exported();
  const sent = everything();
  assert.ok(sent.includes("The ceasefire talks resumed in Jeddah."), "the link brief's text should be sent");
  assert.ok(!sent.includes("BEYOND-THE-LIMIT"));
  assert.ok(sent.includes("https://news.example.org/a"));
  assert.ok(!sent.includes("s3cret"));
});

test("every tag is one of ours or one dd-trace adds itself", () => {
  for (const span of exported()) {
    for (const key of Object.keys(span.tags)) {
      assert.ok(ALLOWED_TAG_KEYS.has(key as never) || SDK_TAGS.has(key), `unlisted tag ${key} on ${span.name}`);
    }
    if (!span.name.startsWith("raw-")) assert.ok(span.tags["input_kind"], `${span.name} has no input_kind`);
  }
});

test("a span that skipped the seam is withheld by the processor alone", () => {
  for (const span of exported().filter((s) => s.name.startsWith("raw-"))) {
    assert.match(JSON.stringify(span.meta), /withheld: reader text, \d+ characters/, span.name);
  }
});

test("no SDK error message is sent", () => {
  const events = exported();
  assert.ok(events.some((s) => s.tags["outcome"] === "error"), "the failed verifier span should be among them");
  for (const span of events) {
    const meta = JSON.stringify(span.meta);
    assert.ok(!/error\.(message|stack)|"message"|"stack"/.test(meta), `${span.name} carries an error message`);
  }
});
