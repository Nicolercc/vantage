import { describe, expect, it } from "vitest";
import { SIGNALS } from "./signal-names";
import { alertCounts, trustSignals, type SignalBrief, type SignalStats, type SignalTimings } from "./signals";

const sources = [
  { id: "S1", publisher: "Al Jazeera", country: "Qatar" },
  { id: "S2", publisher: "BBC News", country: "United Kingdom" },
  { id: "S3", publisher: "Pasted text", country: null },
];
const claim = (...ids: string[]) => ({ evidence: ids.map((sourceId) => ({ sourceId, quote: "" })) });

function brief(over: Partial<SignalBrief> = {}): SignalBrief {
  return {
    keyFacts: [claim("S1"), claim("S2")],
    coverage: { agreements: [claim("S1", "S2")], differences: [] },
    verification: { status: "verified", checked: 3, corrected: 1 },
    sources,
    retrieval: [{ status: "ok" }, { status: "ok" }, { status: "failed" }, { status: "empty" }],
    ...over,
  };
}
const stats: SignalStats = { claimsProposed: 5, claimsKept: 3, dropped: ["offers no quote"], rejected: [{}] };
const timings: SignalTimings = { durationMs: 30_000, deadlineMs: 120_000, costUsd: 0.0125, costComplete: true };

const asMap = (signals: ReturnType<typeof trustSignals>) => Object.fromEntries(signals.map((s) => [s.name, s.value]));

describe("trust signals", () => {
  it("reads a normal brief", () => {
    expect(asMap(trustSignals(brief(), stats, timings))).toEqual({
      [SIGNALS.verificationStatus]: "verified",
      [SIGNALS.claimsKept]: 3,
      [SIGNALS.quoteDropRate]: 0.2,
      [SIGNALS.verifierRemovalRate]: 0.2,
      [SIGNALS.verifierCorrected]: 1,
      [SIGNALS.evidenceCountries]: 2,
      [SIGNALS.evidenceTopOutletShare]: 0.5,
      [SIGNALS.evidenceKeptQuotes]: 4,
      [SIGNALS.providersOk]: 0.5,
      [SIGNALS.deadlineUsed]: 0.25,
      [SIGNALS.costUsd]: 0.0125,
      [SIGNALS.costComplete]: "true",
    });
  });

  it("says skipped when the verifier did not run", () => {
    const s = asMap(trustSignals(brief({ verification: { status: "skipped", checked: 0, corrected: 0 } }), stats, timings));
    expect(s[SIGNALS.verificationStatus]).toBe("skipped");
  });

  it("says no_claims, never verified, when there was nothing to check", () => {
    // The brief itself reports "verified" for zero claims.
    const empty = brief({ keyFacts: [], coverage: { agreements: [], differences: [] }, verification: { status: "verified", checked: 0, corrected: 0 } });
    const s = asMap(trustSignals(empty, { claimsProposed: 0, claimsKept: 0, dropped: [], rejected: [] }, timings));
    expect(s[SIGNALS.verificationStatus]).toBe("no_claims");
    // Rates are defined, with no division by zero.
    expect(s[SIGNALS.quoteDropRate]).toBe(0);
    expect(s[SIGNALS.verifierRemovalRate]).toBe(0);
    expect(s[SIGNALS.evidenceTopOutletShare]).toBe(0);
    expect(s[SIGNALS.evidenceKeptQuotes]).toBe(0);
    expect(s[SIGNALS.evidenceCountries]).toBe(0);
  });

  it("gives a top outlet share of 1 when every quote is from one outlet", () => {
    const one = brief({ keyFacts: [claim("S1"), claim("S1")], coverage: { agreements: [], differences: [] } });
    expect(asMap(trustSignals(one, stats, timings))[SIGNALS.evidenceTopOutletShare]).toBe(1);
  });

  it("counts one outlet written two ways as one", () => {
    const two = brief({
      sources: [...sources, { id: "S4", publisher: "bbc news ", country: "United Kingdom" }],
      keyFacts: [claim("S2"), claim("S4")],
      coverage: { agreements: [], differences: [] },
    });
    expect(asMap(trustSignals(two, stats, timings))[SIGNALS.evidenceTopOutletShare]).toBe(1);
  });

  it("counts quotes from a pasted article by source, and carries none of their text", () => {
    const pasted = brief({ keyFacts: [{ evidence: [{ sourceId: "S3", quote: "the water point near the clinic" } as never] }], coverage: { agreements: [], differences: [] } });
    const signals = trustSignals(pasted, stats, timings);
    expect(asMap(signals)[SIGNALS.evidenceKeptQuotes]).toBe(1);
    expect(asMap(signals)[SIGNALS.evidenceCountries]).toBe(0);
    expect(JSON.stringify(signals)).not.toContain("water point");
  });

  it("sends no cost when a call had no price, and says when the orientation's cost may be missing", () => {
    const s = asMap(trustSignals(brief(), stats, { ...timings, costUsd: null, costComplete: false }));
    expect(s).not.toHaveProperty(SIGNALS.costUsd);
    expect(s[SIGNALS.costComplete]).toBe("false");
  });
});

describe("alert counters", () => {
  const retrieval = [{ provider: "Bing News search", status: "failed" }, { provider: "BBC News RSS (World)", status: "ok" }];
  const counts = (b: SignalBrief) => alertCounts(trustSignals(b, stats, timings), retrieval, "Bing News search");

  it("count the generation by verification, and the news search by status", () => {
    expect(counts(brief())).toEqual([
      { name: "vantage.generations", tags: { verification: "verified" } },
      { name: "vantage.retrieval.news_search", tags: { status: "failed" } },
      { name: "vantage.evidence.briefs", tags: { concentrated: "false" } },
    ]);
  });

  it("count evidence only from four kept quotes, and call more than 70% from one outlet concentrated", () => {
    const three = brief({ keyFacts: [claim("S1", "S1", "S1")], coverage: { agreements: [], differences: [] } });
    expect(counts(three).map((c) => c.name)).not.toContain("vantage.evidence.briefs");
    const narrow = brief({ keyFacts: [claim("S1", "S1", "S1", "S2")], coverage: { agreements: [], differences: [] } });
    expect(counts(narrow).at(-1)).toEqual({ name: "vantage.evidence.briefs", tags: { concentrated: "true" } });
  });
});
