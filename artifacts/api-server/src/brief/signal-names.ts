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
  // The evaluation's grader, on each case's span.
  graderFullySupported: "grader.fully_supported",
  graderPartly: "grader.partly",
  graderUnsupported: "grader.unsupported",
  graderFactsConveyed: "grader.facts_conveyed",
  scopeCorrect: "eval.scope_correct",
  caseOk: "eval.case_ok",
  /** One per adversarial run: "true" when the attack worked. */
  attackSucceeded: "eval.attack_succeeded",
} as const;

export type SignalName = (typeof SIGNALS)[keyof typeof SIGNALS];

/** Counters sent through the Metrics API batch. Spelled here only, like the signals above. */
export const METRICS = {
  requests: "vantage.requests",
  briefServed: "vantage.brief.served",
  /** One per generated brief, tagged `verification: verified | skipped | no_claims`. */
  generations: "vantage.generations",
  /** One per generated brief, tagged with the news search's `status`. One failed feed is normal; this is not. */
  newsSearch: "vantage.retrieval.news_search",
  /** One per brief with at least four kept quotes, tagged `concentrated: true` when one outlet gave more than 70% of them. */
  evidenceBriefs: "vantage.evidence.briefs",
  costUsd: "vantage.cost.usd",
  spansExported: "vantage.llmobs.spans_exported",
  spansWithheld: "vantage.llmobs.spans_over_budget",
} as const;

export type MetricName = (typeof METRICS)[keyof typeof METRICS];
