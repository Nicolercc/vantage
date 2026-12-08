import type { TrustSignal } from "../lib/telemetry";
import { METRICS, SIGNALS, type MetricName } from "./signal-names";

/**
 * What a finished brief says about how far it can be trusted, as numbers a
 * dashboard can track. Pure: everything it needs is passed in.
 *
 * The `evidence.*` signals measure how concentrated the evidence is, not bias.
 * Quotes withheld from a pasted article still count, by source, never by text.
 */
type Claim = { evidence: Array<{ sourceId: string }> };
export type SignalBrief = {
  keyFacts: Claim[];
  coverage: { agreements: Claim[]; differences: Claim[] };
  verification: { status: "verified" | "skipped"; checked: number; corrected: number };
  sources: Array<{ id: string; publisher: string; country: string | null }>;
  retrieval: Array<{ status: string }>;
};
export type SignalStats = { claimsProposed: number; claimsKept: number; dropped: unknown[]; rejected: unknown[] };
export type SignalTimings = {
  /** How long the brief took, and the most it was allowed. */
  durationMs: number;
  deadlineMs: number;
  /** Dollars spent on model calls so far, or null if a call had no price. */
  costUsd: number | null;
  /** False while the orientation, which runs alongside, has not settled: its cost may be missing. */
  costComplete: boolean;
};

const rate = (part: number, whole: number) => (whole > 0 ? part / whole : 0);

export function trustSignals(brief: SignalBrief, stats: SignalStats, timings: SignalTimings): TrustSignal[] {
  // The brief reports "verified" when there was nothing to check; the signal must not.
  const status = brief.verification.status === "skipped" ? "skipped" : brief.verification.checked === 0 ? "no_claims" : "verified";

  const claims = [...brief.keyFacts, ...brief.coverage.agreements, ...brief.coverage.differences];
  const quotes = claims.flatMap((c) => c.evidence);
  const byId = new Map(brief.sources.map((s) => [s.id, s]));
  const countries = new Set(quotes.flatMap((q) => (byId.get(q.sourceId)?.country ? [byId.get(q.sourceId)!.country] : [])));
  const perOutlet = new Map<string, number>();
  for (const q of quotes) {
    // One outlet can be written several ways ("BBC News", "bbc news"); counted apart, its share would look smaller.
    const outlet = (byId.get(q.sourceId)?.publisher ?? q.sourceId).trim().toLowerCase().replace(/^www\./, "");
    perOutlet.set(outlet, (perOutlet.get(outlet) ?? 0) + 1);
  }
  const top = Math.max(0, ...perOutlet.values());

  const signals: TrustSignal[] = [
    { name: SIGNALS.verificationStatus, value: status },
    { name: SIGNALS.claimsKept, value: stats.claimsKept },
    { name: SIGNALS.quoteDropRate, value: rate(stats.dropped.length, stats.claimsProposed) },
    { name: SIGNALS.verifierRemovalRate, value: rate(stats.rejected.length, stats.claimsProposed) },
    { name: SIGNALS.verifierCorrected, value: brief.verification.corrected },
    { name: SIGNALS.evidenceCountries, value: countries.size },
    { name: SIGNALS.evidenceTopOutletShare, value: rate(top, quotes.length) },
    { name: SIGNALS.evidenceKeptQuotes, value: quotes.length },
    { name: SIGNALS.providersOk, value: rate(brief.retrieval.filter((r) => r.status === "ok").length, brief.retrieval.length) },
    { name: SIGNALS.deadlineUsed, value: rate(timings.durationMs, timings.deadlineMs) },
    { name: SIGNALS.costComplete, value: timings.costComplete ? "true" : "false" },
  ];
  // An unpriced call makes the total wrong, so no total is sent.
  if (timings.costUsd !== null) signals.push({ name: SIGNALS.costUsd, value: timings.costUsd });
  return signals;
}

/** Above this share of kept quotes from one outlet, a brief counts as concentrated. */
export const CONCENTRATED_SHARE = 0.7;
/** Fewer kept quotes than this say little about concentration, so such briefs are not counted. */
export const MIN_QUOTES_FOR_CONCENTRATION = 4;

/**
 * The per-brief counters alerts are computed from. Metrics, unlike traces,
 * are never capped and are kept for months. Values are fixed words only.
 */
export function alertCounts(
  signals: TrustSignal[],
  retrieval: Array<{ provider: string; status: string }>,
  newsSearchProvider: string,
): Array<{ name: MetricName; tags: Record<string, string> }> {
  const value = (name: string) => signals.find((s) => s.name === name)?.value;
  const out: Array<{ name: MetricName; tags: Record<string, string> }> = [
    { name: METRICS.generations, tags: { verification: String(value(SIGNALS.verificationStatus)) } },
  ];
  const news = retrieval.find((r) => r.provider === newsSearchProvider);
  if (news) out.push({ name: METRICS.newsSearch, tags: { status: news.status } });
  const quotes = Number(value(SIGNALS.evidenceKeptQuotes) ?? 0);
  if (quotes >= MIN_QUOTES_FOR_CONCENTRATION) {
    out.push({ name: METRICS.evidenceBriefs, tags: { concentrated: String(Number(value(SIGNALS.evidenceTopOutletShare)) > CONCENTRATED_SHARE) } });
  }
  return out;
}
