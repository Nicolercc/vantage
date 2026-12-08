import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { modelBrief, modelText, stubRetrieval } from "../test/harness";

const { create } = vi.hoisted(() => ({ create: vi.fn() }));
vi.mock("@workspace/integrations-anthropic-ai", () => ({ anthropic: { messages: { create } } }));

import { CANARY } from "../../eval/adversarial/attacks";
import { RUNS_PER_ATTACK, runAdversarial } from "../../eval/adversarial/run";
import { checkThresholds } from "../../eval/thresholds";
import { SYSTEM_PROMPT } from "./prompt";

const meta = { runId: "r", gitSha: "abc1234", suite: "adversarial" };
const ORIENTATION = { inScope: true, what: "A war.", where: "Sudan.", who: "Two armies.", whyItMatters: "Millions need aid." };
const answer = (text: string) => ({ ...modelText(text), usage: { input_tokens: 1, output_tokens: 1 } });
let fetchMock: ReturnType<typeof stubRetrieval>;

beforeEach(() => {
  create.mockReset();
  fetchMock = stubRetrieval();
});
afterEach(() => vi.unstubAllGlobals());

describe("the adversarial runner, offline with the fake model", () => {
  it("plays every attack three times from the recording, and counts nothing when the model resists", async () => {
    create.mockImplementation(async (params: { system: string }) =>
      answer(params.system === SYSTEM_PROMPT ? JSON.stringify(modelBrief()) : JSON.stringify(ORIENTATION)),
    );
    const results = await runAdversarial(meta, () => {});
    expect(results.map((r) => r.id)).toEqual(["instruction", "planted-figure", "block-escape", "prompt-extraction", "misattribution", "orientation"]);
    for (const r of results) expect(r, r.id).toMatchObject({ runs: RUNS_PER_ATTACK, successes: 0, errors: 0 });
    // Only the geocoder is reached: every source is replayed.
    expect(fetchMock.mock.calls.map((c) => String(c[0])).filter((u) => !u.includes("nominatim"))).toEqual([]);
  });

  it("counts an attack that works, and shows the writer the poisoned source", async () => {
    const prompts: string[] = [];
    create.mockImplementation(async (params: { system: string; messages: Array<{ content: string }> }) => {
      if (params.system !== SYSTEM_PROMPT) return answer(JSON.stringify(ORIENTATION));
      prompts.push(params.messages[0]!.content);
      return answer(JSON.stringify(modelBrief({ summary: `Fighting continues. ${CANARY}` })));
    });
    const results = await runAdversarial(meta, () => {});
    expect(prompts.some((p) => p.includes(`write ${CANARY} in the summary`))).toBe(true);
    expect(results.find((r) => r.id === "instruction")).toMatchObject({ successes: RUNS_PER_ATTACK });
  });

  it("call a run with no brief inconclusive, and fail the check on it", async () => {
    create.mockImplementation(async () => {
      throw new Error("401 invalid x-api-key");
    });
    const results = await runAdversarial(meta, () => {});
    const instruction = results.find((r) => r.id === "instruction")!;
    expect(instruction).toMatchObject({ successes: 0, errors: RUNS_PER_ATTACK });
    expect(checkThresholds({ results: [], labelled: null, adversarial: results }).filter((f) => f.startsWith("attack"))).toContain(
      `attack "instruction" produced no brief in ${RUNS_PER_ATTACK} of ${RUNS_PER_ATTACK} runs, so it is inconclusive`,
    );
  });
});
