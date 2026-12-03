import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import request from "supertest";
import { modelBrief, modelText, resetBriefState, stubRetrieval } from "../test/harness";

const { create } = vi.hoisted(() => ({ create: vi.fn() }));

vi.mock("@workspace/integrations-anthropic-ai", () => ({
  anthropic: { messages: { create } },
}));

import app from "../app";
import { logger } from "../lib/logger";
import { SYSTEM_PROMPT } from "./prompt";

const REFUSED = "12 trucks carrying food were refused access to El Fasher";
const BLOCKED = "aid convoys blocked outside El Fasher as fighting continues";
const brief = () =>
  modelBrief({
    keyFacts: [
      { text: "Agencies say 12 aid trucks were refused access to El Fasher.", evidence: [{ sourceId: "S1", quote: REFUSED }] },
      { text: "Aid convoys were blocked outside El Fasher by the army.", evidence: [{ sourceId: "S2", quote: BLOCKED }] },
    ],
  });

type Verdict = { n: number; verdict: string; why?: string };
/** The writer answers with the brief; the verifier answers with these verdicts (or misbehaves). */
function models(verifier: Verdict[] | (() => unknown)) {
  create.mockImplementation(async (params: { system: string }) => {
    if (params.system === SYSTEM_PROMPT) return modelText(JSON.stringify(brief()));
    if (typeof verifier === "function") return verifier();
    return modelText(JSON.stringify({ claims: verifier }));
  });
}
const explore = () => request(app).post("/api/intelligence/explore").send({ topic: "Sudan El Fasher aid" });
const verifierCall = () => create.mock.calls.find(([p]) => p.system !== SYSTEM_PROMPT)?.[0];

beforeEach(() => {
  process.env["BRIEF_VERIFY"] = "on";
  create.mockReset();
  resetBriefState(app);
  stubRetrieval();
});
afterEach(() => {
  process.env["BRIEF_VERIFY"] = "off";
});

describe("second-model check of claims", () => {
  it("marks claims the verifier finds fully supported as verified", async () => {
    models([{ n: 1, verdict: "supported" }, { n: 2, verdict: "supported" }]);
    const res = await explore();
    expect(res.status).toBe(200);
    expect(res.body.keyFacts.map((k: { support: string }) => k.support)).toEqual(["verified", "verified"]);
    expect(res.body.verification).toEqual({ status: "verified", checked: 2, removed: 0, corrected: 0 });
    expect(create).toHaveBeenCalledTimes(2);
  });

  it("logs removed claims as counts and verdicts, never their words or the verifier's reasons", async () => {
    // A claim from a pasted article is written from the reader's text, and the
    // verifier's reason often quotes it. Neither may reach the logs.
    const info = vi.spyOn(logger, "info");
    const why = "The source says trucks were refused access, not that convoys were blocked by the army.";
    models([{ n: 1, verdict: "supported" }, { n: 2, verdict: "unsupported", why }]);
    expect((await explore()).status).toBe(200);
    const call = info.mock.calls.find(([, msg]) => msg === "claims removed by the verifier");
    expect(call).toBeDefined();
    expect(call![0]).toEqual({ removed: 1, verdicts: { unsupported: 1 } });
    const logged = JSON.stringify(info.mock.calls);
    const words = "Aid convoys were blocked outside El Fasher by the army.";
    for (const text of [words, why]) {
      for (let i = 0; i + 20 <= text.length; i += 1) expect(logged).not.toContain(text.slice(i, i + 20));
    }
    info.mockRestore();
  });

  it("removes a claim that is only partly supported or unsupported", async () => {
    models([{ n: 1, verdict: "supported" }, { n: 2, verdict: "partly", why: "the quote does not say who blocked them" }]);
    const res = await explore();
    expect(res.body.keyFacts.map((k: { text: string }) => k.text)).toEqual(["Agencies say 12 aid trucks were refused access to El Fasher."]);
    expect(res.body.verification).toEqual({ status: "verified", checked: 2, removed: 1, corrected: 0 });

    resetBriefState(app);
    models([{ n: 1, verdict: "unsupported" }, { n: 2, verdict: "unsupported" }]);
    const none = await explore();
    expect(none.body.keyFacts).toEqual([]);
    expect(none.body.verification).toEqual({ status: "verified", checked: 2, removed: 2, corrected: 0 });
  });

  it("cuts an overreaching claim back to its quote, and re-checks the new wording", async () => {
    models([
      { n: 1, verdict: "supported" },
      { n: 2, verdict: "partly", why: "the quote does not say who blocked them", fix: "Aid convoys were blocked outside El Fasher as fighting continued." } as Verdict,
    ]);
    const res = await explore();
    expect(res.body.keyFacts[1]).toMatchObject({
      text: "Aid convoys were blocked outside El Fasher as fighting continued.",
      support: "verified",
      evidence: [{ sourceId: "S2", quote: BLOCKED }],
    });
    expect(res.body.verification).toEqual({ status: "verified", checked: 2, removed: 0, corrected: 1 });
  });

  it("re-verifies a rewrite and removes it unless it is judged fully supported", async () => {
    // First pass: claim 2 is partly supported and rewritten with a different,
    // equally unsupported actor. The rewrite passes the lexical quote checks.
    const fix = "Aid convoys were blocked outside El Fasher by rebels.";
    for (const recheck of [[{ n: 1, verdict: "unsupported" }], [{ n: 1, verdict: "partly", fix: "Aid convoys were blocked." }], []]) {
      resetBriefState(app);
      create.mockReset();
      let calls = 0;
      models(() => {
        calls += 1;
        const verdicts = calls === 1 ? [{ n: 1, verdict: "supported" }, { n: 2, verdict: "partly", fix }] : recheck;
        return modelText(JSON.stringify({ claims: verdicts }));
      });
      const res = await explore();
      expect(res.status).toBe(200);
      expect(res.body.keyFacts.map((k: { text: string }) => k.text)).toEqual(["Agencies say 12 aid trucks were refused access to El Fasher."]);
      expect(res.body.verification).toEqual({ status: "verified", checked: 2, removed: 1, corrected: 0 });
      // the second verifier call saw only the rewritten wording
      const second = create.mock.calls.filter(([p]) => p.system !== SYSTEM_PROMPT)[1]?.[0];
      expect(second.messages[0].content).toContain(`1. CLAIM: ${fix}`);
      expect(second.messages[0].content).not.toContain("2. CLAIM");
    }
  });

  it("removes a rewrite when its re-verification cannot run", async () => {
    let calls = 0;
    models(() => {
      calls += 1;
      if (calls > 1) throw new Error("529 overloaded");
      return modelText(JSON.stringify({ claims: [{ n: 1, verdict: "supported" }, { n: 2, verdict: "partly", fix: "Aid convoys were blocked outside El Fasher as fighting continued." }] }));
    });
    const res = await explore();
    expect(res.status).toBe(200);
    expect(res.body.keyFacts).toHaveLength(1);
    expect(res.body.verification).toEqual({ status: "verified", checked: 2, removed: 1, corrected: 0 });
  });

  it("removes the claim when the verifier's rewrite would not pass the quote checks itself", async () => {
    for (const fix of [
      "Aid convoys were blocked outside El Fasher for 40 days.", // a figure the quote does not contain
      "The central bank raised interest rates sharply.", // nothing to do with the quote
      "Aid convoys were blocked outside El Fasher by the army.", // unchanged
      "   ",
    ]) {
      resetBriefState(app);
      models([{ n: 1, verdict: "supported" }, { n: 2, verdict: "partly", fix } as Verdict]);
      const res = await explore();
      expect(res.body.keyFacts).toHaveLength(1);
      expect(res.body.verification).toEqual({ status: "verified", checked: 2, removed: 1, corrected: 0 });
    }
  });

  it("never applies a rewrite to a claim judged unsupported", async () => {
    models([{ n: 1, verdict: "supported" }, { n: 2, verdict: "unsupported", fix: "Aid convoys were blocked outside El Fasher." } as Verdict]);
    const res = await explore();
    expect(res.body.keyFacts).toHaveLength(1);
  });

  it("does not pass a claim the verifier gave no verdict on", async () => {
    models([{ n: 1, verdict: "supported" }]);
    const res = await explore();
    expect(res.body.keyFacts).toHaveLength(1);
    expect(res.body.verification.removed).toBe(1);
  });

  it("shows the verifier each claim with its quote, outlet and date, under a fixed instruction", async () => {
    models([{ n: 1, verdict: "supported" }, { n: 2, verdict: "supported" }]);
    await explore();
    const call = verifierCall();
    expect(call.system).toMatch(/^You check a news brief's claims/);
    const shown: string = call.messages[0].content;
    expect(shown).toContain(`1. CLAIM: Agencies say 12 aid trucks were refused access to El Fasher.`);
    expect(shown).toContain(`Al Jazeera, published 2026-09-11: "${REFUSED}"`);
    // only the quoted words are shown, not the rest of the source
    expect(shown).not.toMatch(/turned back near/);
  });

  it("keeps the brief, with claims marked unverified, when the verifier fails or answers nonsense", async () => {
    for (const misbehave of [
      () => { throw new Error("529 overloaded"); },
      () => modelText("I cannot help with that."),
      () => modelText(JSON.stringify({ verdicts: "all fine" })),
    ]) {
      resetBriefState(app);
      models(misbehave);
      const res = await explore();
      expect(res.status).toBe(200);
      expect(res.body.keyFacts.map((k: { support: string }) => k.support)).toEqual(["unverified", "unverified"]);
      expect(res.body.verification).toEqual({ status: "skipped", checked: 0, removed: 0, corrected: 0 });
    }
  });

  it("treats malformed verdict items as an unusable answer: brief kept, writer not rerun", async () => {
    for (const claims of [
      [null],
      [{ n: 1, verdict: "supported" }, "supported"],
      [{ n: "1", verdict: "supported" }, { n: 2, verdict: "supported" }],
      [{ n: 1, verdict: "probably" }, { n: 2, verdict: "supported" }],
      [{ n: 1, verdict: "partly", fix: 42 }, { n: 2, verdict: "supported" }],
    ]) {
      resetBriefState(app);
      create.mockReset();
      models(() => modelText(JSON.stringify({ claims })));
      const res = await explore();
      expect(res.status).toBe(200);
      expect(res.body.keyFacts.map((k: { support: string }) => k.support)).toEqual(["unverified", "unverified"]);
      expect(res.body.verification).toEqual({ status: "skipped", checked: 0, removed: 0, corrected: 0 });
      expect(create).toHaveBeenCalledTimes(2);
    }
  });

  it("makes no verifier call when there is nothing to check", async () => {
    create.mockImplementation(async () => modelText(JSON.stringify(modelBrief({ keyFacts: [] }))));
    const res = await explore();
    expect(res.body.verification).toEqual({ status: "verified", checked: 0, removed: 0, corrected: 0 });
    expect(create).toHaveBeenCalledTimes(1);
  });
});

// These cases isolate the writer and verifier. Orientation has its own stream coverage.
vi.mock("./orientation", () => ({ getOrientation: async () => null }));
