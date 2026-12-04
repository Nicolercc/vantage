/** Trust signals sent with each brief. Spelled here only, so dashboards and code cannot drift apart. */
export const SIGNALS = {
  verificationStatus: "verification.status",
  claimsKept: "claims.kept",
  quoteDropRate: "quote_checks.drop_rate",
  verifierRemovalRate: "verifier.removal_rate",
  verifierCorrected: "verifier.corrected",
  evidenceCountries: "evidence.countries",
  evidenceTopOutletShare: "evidence.top_outlet_share",
  evidenceKeptQuotes: "evidence.kept_quotes",
  providersOk: "retrieval.providers_ok",
  deadlineUsed: "deadline.used",
  costUsd: "cost.usd",
  costComplete: "cost.complete",
} as const;

export type SignalName = (typeof SIGNALS)[keyof typeof SIGNALS];

/** Counters sent through the Metrics API batch. Spelled here only, like the signals above. */
export const METRICS = {
  requests: "vantage.requests",
  generations: "vantage.generations",
  briefServed: "vantage.brief.served",
  costUsd: "vantage.cost.usd",
  spansExported: "vantage.llmobs.spans_exported",
  spansWithheld: "vantage.llmobs.spans_over_budget",
} as const;

export type MetricName = (typeof METRICS)[keyof typeof METRICS];
