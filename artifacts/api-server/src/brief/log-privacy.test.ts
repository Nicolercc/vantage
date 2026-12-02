import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IncomingMessage } from "node:http";
import request from "supertest";
import { modelBrief, modelText, resetBriefState, stubRetrieval } from "../test/harness";

const { create } = vi.hoisted(() => ({ create: vi.fn() }));

vi.mock("@workspace/integrations-anthropic-ai", () => ({
  anthropic: { messages: { create } },
}));

import app from "../app";
import { logger } from "../lib/logger";
import { SYSTEM_PROMPT } from "./prompt";

// Pasted text is never stored or logged. These phrases appear only in the
// reader's article, so any 20-character run of them in a log line is a leak.
const PLACE = "the clinic behind Tawila market";
const ARTICLE =
  `Residents said the water point near ${PLACE} had been dry for nine days, ` +
  "and families queued from before dawn with jerrycans they had carried from the hills.";

/** Log arguments as one string: errors by message, stack and cause; cycles cut. */
function flat(value: unknown): string {
  const seen = new WeakSet<object>();
  return JSON.stringify(value, (_key, v: unknown) => {
    if (v instanceof Error) return { message: v.message, stack: v.stack, cause: (v as { cause?: unknown }).cause };
    // pino-http hands loggers the raw request; the app's serializer (app.ts) writes only id, method and path.
    if (v instanceof IncomingMessage) return { method: v.method, url: v.url?.split("?")[0] };
    if (typeof v === "object" && v !== null) {
      if (seen.has(v)) return undefined;
      seen.add(v);
    }
    return v;
  });
}
const logged = (...spies: Array<{ mock: { calls: unknown[][] } }>) => flat(spies.map((s) => s.mock.calls));
const runs = (text: string) => Array.from({ length: text.length - 19 }, (_, i) => text.slice(i, i + 20));

beforeEach(() => {
  process.env["BRIEF_VERIFY"] = "on";
  create.mockReset();
  resetBriefState(app);
  // The geocoder is down, so the place name reaches its warning path.
  stubRetrieval({ geocoder: { status: 503 } });
});
afterEach(() => {
  process.env["BRIEF_VERIFY"] = "off";
  vi.restoreAllMocks();
});

describe("logs for a brief written from pasted text", () => {
  it("carry no run of the reader's article: not from the verifier's error, nor the geocoder's place", async () => {
    const info = vi.spyOn(logger, "info");
    const warn = vi.spyOn(logger, "warn");
    const error = vi.spyOn(logger, "error");
    create.mockImplementation(async (params: { system: string }) => {
      if (params.system === SYSTEM_PROMPT) {
        return modelText(JSON.stringify(modelBrief({
            location: { city: PLACE, country: "Sudan", region: "Sub-Saharan Africa", lat: 13.63, lng: 25.35 },
            // The article's source id depends on retrieval order, so cite both; the quote checks keep the one that matches.
            keyFacts: ["S1", "S2"].map((sourceId) => ({
              text: "Residents said the water point had been dry for nine days.",
              evidence: [{ sourceId, quote: "the water point near the clinic behind Tawila market had been dry for nine days" }],
            })),
          })));
      }
      // Orientation and the verifier answer with broken JSON that echoes the article.
      return modelText(`{"claims": ${ARTICLE}`);
    });

    expect((await request(app).post("/api/intelligence/analyze").send({ article: ARTICLE })).status).toBe(200);

    // First prove the paths under test ran and were logged.
    const messages = [...warn.mock.calls, ...info.mock.calls].map(([, msg]) => msg);
    expect(messages).toContain("claim verifier did not run; claims kept as unverified");
    expect(messages).toContain("geocoder unavailable; place left off the map");

    const all = logged(info, warn, error);
    for (const run of runs(ARTICLE)) expect(all).not.toContain(run);
  });

  it("carry no run of it when the writer's answer breaks the contract, including request logs", async () => {
    // Request logs (req.log) are children of the app logger: record every call they make too.
    const calls: unknown[][] = [];
    const child = logger.child.bind(logger);
    vi.spyOn(logger, "child").mockImplementation((...args: Parameters<typeof logger.child>) => {
      const c = child(...args);
      for (const level of ["info", "warn", "error"] as const) {
        const original = c[level].bind(c);
        c[level] = ((...a: unknown[]) => {
          calls.push(a);
          return (original as (...x: unknown[]) => void)(...a);
        }) as typeof c.info;
      }
      return c;
    });
    const spies = [vi.spyOn(logger, "info"), vi.spyOn(logger, "warn"), vi.spyOn(logger, "error")];
    // zod quotes a rejected value in its message; here that value is the reader's own sentence.
    create.mockImplementation(async (params: { system: string }) =>
      params.system === SYSTEM_PROMPT
        ? modelText(JSON.stringify(modelBrief({ escalationRisk: ARTICLE.slice(0, 80) })))
        : modelText("{}"),
    );

    const res = await request(app).post("/api/intelligence/analyze").send({ article: ARTICLE });
    expect(res.status).toBeGreaterThanOrEqual(500);

    // First prove the failure was logged through a request logger.
    expect(calls.some(([, msg]) => typeof msg === "string" && msg.length > 0)).toBe(true);
    const all = flat([calls, ...spies.map((x) => x.mock.calls)]);
    for (const run of runs(ARTICLE)) expect(all).not.toContain(run);
  });
});

