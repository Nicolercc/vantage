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
