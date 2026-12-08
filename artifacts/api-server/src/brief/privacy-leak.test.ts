import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { modelBrief, modelText, stubRetrieval } from "../test/harness";
import { RecordingTelemetry } from "../test/recording-telemetry";

const { create } = vi.hoisted(() => ({ create: vi.fn() }));
vi.mock("@workspace/integrations-anthropic-ai", () => ({ anthropic: { messages: { create } } }));

import { resetTelemetry, setTelemetry } from "../lib/telemetry";
import { buildBrief } from "./generate";
import { SYSTEM_PROMPT } from "./prompt";

/**
 * A brief written from pasted text sends none of that text to Datadog. These
 * phrases appear only in the reader's article, so any 20-character run of
 * them in anything recorded is a leak.
 */
const ARTICLE =
  "Residents said the water point near the clinic behind Tawila market had been dry for nine days, " +
  "and families queued from before dawn with jerrycans they had carried down from the hills.";
const QUOTE = "the water point near the clinic behind Tawila market had been dry for nine days";
const runs = (text: string) => Array.from({ length: text.length - 19 }, (_, i) => text.slice(i, i + 20));
const leaks = (recorded: unknown) => {
  const text = JSON.stringify(recorded);
  return runs(ARTICLE).filter((run) => text.includes(run));
};

const answer = (text: string) => ({ ...modelText(text), usage: { input_tokens: 10, output_tokens: 5 }, stop_reason: "end_turn" });

beforeEach(() => {
  process.env["BRIEF_VERIFY"] = "on";
  create.mockReset();
  stubRetrieval();
  let verifierCalls = 0;
  create.mockImplementation(async (params: { system: string }) => {
    if (params.system === SYSTEM_PROMPT) {
      return answer(JSON.stringify(modelBrief({
        // The article's source id depends on retrieval order, so cite both; the quote checks keep the one that matches.
        keyFacts: ["S1", "S2"].map((sourceId) => ({
          text: "Residents said the water point near the clinic behind Tawila market had been dry for nine days.",
          evidence: [{ sourceId, quote: QUOTE }],
        })),
      })));
    }
    if (params.system.startsWith("You check a news brief")) {
      verifierCalls += 1;
      // First pass cuts the claim back, quoting the article; the second pass reads the rewrite.
      return answer(JSON.stringify({
        claims: verifierCalls === 1
          ? [{ n: 1, verdict: "partly", why: `Quote says: ${QUOTE}`, fix: "Residents said the water point near the clinic behind Tawila market had been dry." }]
          : [{ n: 1, verdict: "supported", why: `Matches: ${QUOTE}` }],
      }));
    }
    // The orientation echoes the article back.
    return answer(JSON.stringify({ inScope: true, what: ARTICLE.slice(0, 60), where: "Sudan.", who: "Residents.", whyItMatters: ARTICLE.slice(60, 140) }));
  });
});
afterEach(() => {
  process.env["BRIEF_VERIFY"] = "off";
  resetTelemetry();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function pastedBrief(telemetry: RecordingTelemetry) {
  setTelemetry(telemetry);
  await buildBrief({ topic: "Sudan water Tawila", article: { text: ARTICLE, url: null } });
  await vi.waitFor(() => expect(telemetry.find("orientation")?.tags.outcome).toBeDefined());
  const llm = telemetry.all().filter((s) => s.kind === "llm");
  // The spans that would carry the article must exist, or the check below proves nothing.
  expect(llm.map((s) => [s.name, s.tags.pass ?? ""]).sort()).toEqual([
    ["orientation", ""],
    ["verifier", "claims"],
    ["verifier", "rewrites"],
    ["writer", ""],
  ]);
  for (const span of llm) expect(span.sent?.input.length, span.name).toBe(1);
  return telemetry;
}

describe("a pasted-text brief", () => {
  it("sends no run of the article in any input, output, tag or error", async () => {
    const telemetry = await pastedBrief(new RecordingTelemetry());
    for (const span of telemetry.all()) expect(span.tags.input_kind, span.name).toBe("pasted");
    expect(leaks(telemetry.roots)).toEqual([]);
    expect(telemetry.find("writer")!.sent!.input[0]!.content).toMatch(/^\[withheld: reader text, \d+ characters\]$/);
  });

  it("control: with the seam and processor off, the same check finds the leak", async () => {
    const telemetry = await pastedBrief(new RecordingTelemetry({ privacy: "off" }));
    expect(leaks(telemetry.roots).length).toBeGreaterThan(0);
  });
});
