/**
 * Every setting the server reads from its environment, validated once at
 * start-up. A malformed value stops the process with a message naming the
 * variable, instead of silently falling back to a default and misbehaving
 * later. Secrets are never included in messages.
 */
/** Datadog's sites. https://docs.datadoghq.com/getting_started/site/ */
export const DATADOG_SITES: ReadonlySet<string> = new Set(["datadoghq.com", "us3.datadoghq.com", "us5.datadoghq.com", "datadoghq.eu", "ap1.datadoghq.com", "ap2.datadoghq.com", "ddog-gov.com"]);

export type Config = {
  nodeEnv: string;
  /** Postgres connection string, or null when briefs and limits are kept in memory. */
  databaseUrl: string | null;
  /** When true the server refuses to start, and reports not-ready, without a database. */
  requireDatabase: boolean;
  /** Bearer token for the operations endpoints; they answer 404 without it. */
  opsToken: string | null;
  /** Whether a model API key is present (the key itself is read by the client library). */
  modelKeyPresent: boolean;
  limits: {
    rateLimitMax: number;
    rateLimitWindowMs: number;
    maxConcurrent: number;
    dailyBudget: number;
    cacheTtlMs: number;
    cacheMaxEntries: number;
  };
  /** The home page's "Today" topics: what is most covered, and which briefs to have ready. */
  trending: {
    enabled: boolean;
    intervalMs: number;
    /** How many of the top topics to brief in advance on each refresh (0 to 8). */
    pregenerate: number;
    /** Most briefs warmed per UTC day, within the daily budget. Per process without a database. */
    dailyMax: number;
  };
  /** US dollars per million tokens, by model id. A model not listed has no cost recorded. */
  modelPrices: Record<string, { input: number; output: number }>;
  /** Datadog LLM Observability. Optional: off, or failing, leaves the brief exactly as it is. */
  telemetry: {
    enabled: boolean;
    /** Whether DD_API_KEY is present. The key itself is read by dd-trace and never kept here. */
    apiKeyPresent: boolean;
    site: string;
    mlApp: string;
    env: string;
    version: string | null;
    /** Export cap per UTC month, in LLM spans. */
    monthlySpans: number;
  };
  /** Shadow grading of served briefs (pasted ones never). Off unless both are set. */
  grading: { sampleRate: number; dailyMax: number };
};

type Env = Record<string, string | undefined>;

const DEFAULT_PRICES: Config["modelPrices"] = {
  "claude-haiku-5-5": { input: 0.1, output: 0.5 },
  "claude-haiku-4-5-20251001": { input: 1, output: 5 },
};

export function loadConfig(env: Env = process.env): { config: Config; problems: string[]; warnings: string[] } {
  const problems: string[] = [];
  const warnings: string[] = [];
  const nodeEnv = env["NODE_ENV"] ?? "development";
  const production = nodeEnv === "production";

  const positive = (name: string, fallback: number, { integer = true } = {}) => {
    const raw = env[name];
    if (raw === undefined || raw.trim() === "") return fallback;
    const n = Number(raw);
    if (!Number.isFinite(n) || n <= 0 || (integer && !Number.isInteger(n))) {
      problems.push(`${name} must be a positive ${integer ? "whole number" : "number"}; got "${raw}"`);
      return fallback;
    }
    return n;
  };
  const flag = (name: string) => {
    const raw = (env[name] ?? "").trim().toLowerCase();
    if (raw === "" || raw === "false" || raw === "0" || raw === "off") return false;
    if (raw === "true" || raw === "1" || raw === "on") return true;
    problems.push(`${name} must be true or false; got "${env[name]}"`);
    return false;
  };

  const wholeBetween = (name: string, min: number, max: number, fallback: number) => {
    const raw = env[name];
    if (raw === undefined || raw.trim() === "") return fallback;
    const n = Number(raw);
    if (!Number.isInteger(n) || n < min || n > max) {
      problems.push(`${name} must be a whole number from ${min} to ${max}; got "${raw}"`);
      return fallback;
    }
    return n;
  };
  const enabledUnlessOff = (name: string) => {
    const raw = (env[name] ?? "").trim().toLowerCase();
    if (raw === "" || raw === "true" || raw === "1" || raw === "on") return true;
    if (raw === "false" || raw === "0" || raw === "off") return false;
    problems.push(`${name} must be true or false; got "${env[name]}"`);
    return true;
  };

  const atLeastZero = (name: string) => {
    const raw = env[name];
    if (raw === undefined || raw.trim() === "") return;
    const n = Number(raw);
    if (!Number.isFinite(n) || n < 0) problems.push(`${name} must be zero or a positive number; got "${raw}"`);
  };

  // Settings the brief pipeline reads where it is used (generate, verify,
  // geocode). They are checked here, by the same rules those modules apply,
  // so a bad value stops start-up instead of failing every brief.
  positive("ORIENTATION_TIMEOUT_MS", 8000);
  const orientationModel = env["ORIENTATION_MODEL"]?.trim();
  if (orientationModel && !/^[a-zA-Z0-9._:-]+$/.test(orientationModel)) {
    problems.push("ORIENTATION_MODEL must be a model ID");
  }
  positive("BRIEF_MODEL_TIMEOUT_MS", 60_000);
  positive("BRIEF_VERIFIER_TIMEOUT_MS", 25_000);
  positive("GEOCODER_BUDGET_MS", 9_000);
  atLeastZero("GEOCODER_MIN_GAP_MS");
  // The verifier runs unless this is exactly "off" (verify.ts).
  if (env["BRIEF_VERIFY"] !== undefined && env["BRIEF_VERIFY"] !== "on" && env["BRIEF_VERIFY"] !== "off") {
    problems.push(`BRIEF_VERIFY must be on or off; got "${env["BRIEF_VERIFY"]}"`);
  }
  const geocoderUrl = env["GEOCODER_URL"];
  if (geocoderUrl !== undefined && !/^https?:$/.test(URL.parse(geocoderUrl)?.protocol ?? "")) {
    problems.push("GEOCODER_URL must be an http(s) URL");
  }

  let databaseUrl: string | null = null;
  const rawDb = env["DATABASE_URL"]?.trim();
  if (rawDb) {
    if (/^postgres(ql)?:\/\/\S+$/.test(rawDb)) databaseUrl = rawDb;
    else if (production) problems.push("DATABASE_URL must be a postgres:// connection string");
    // A placeholder left in a local .env is not worth stopping for.
    else warnings.push("DATABASE_URL is set but is not a postgres:// connection string; ignoring it");
  }
  const requireDatabase = flag("REQUIRE_DATABASE");
  if (requireDatabase && !databaseUrl) {
    problems.push("REQUIRE_DATABASE is on but DATABASE_URL is not set");
  }
  if (!databaseUrl && production) {
    warnings.push("no DATABASE_URL: briefs, rate limits and the cost ledger are kept in memory and are lost on every restart or deploy");
  }

  const opsToken = env["OPS_TOKEN"]?.trim() || null;
  if (opsToken && opsToken.length < 24) problems.push("OPS_TOKEN must be at least 24 characters");

  const modelKeyPresent = Boolean((env["ANTHROPIC_API_KEY"] ?? env["AI_INTEGRATIONS_ANTHROPIC_API_KEY"])?.trim());
  if (!modelKeyPresent) problems.push("ANTHROPIC_API_KEY is not set");

  const trendingIntervalMinutes = positive("TRENDING_INTERVAL_MINUTES", 60, { integer: false });
  if (trendingIntervalMinutes < 1) problems.push(`TRENDING_INTERVAL_MINUTES must be at least 1; got "${env["TRENDING_INTERVAL_MINUTES"]}"`);
  const trending = {
    enabled: enabledUnlessOff("TRENDING_ENABLED"),
    intervalMs: Math.max(1, trendingIntervalMinutes) * 60_000,
    // Warming spends real tokens; a local server does it only when asked to.
    pregenerate: wholeBetween("TRENDING_PREGENERATE", 0, 8, production ? 4 : 0),
    dailyMax: positive("TRENDING_DAILY_MAX", 24),
  };

  const telemetryEnabled = flag("DD_LLMOBS_ENABLED");
  const apiKeyPresent = Boolean(env["DD_API_KEY"]?.trim());
  // A warning, not a problem: telemetry is optional, so a missing key leaves it off and the server starts.
  if (telemetryEnabled && !apiKeyPresent) warnings.push("DD_LLMOBS_ENABLED is on but DD_API_KEY is not set; telemetry stays off");
  const site = env["DD_SITE"]?.trim() || "datadoghq.com";
  // A list, not a pattern: the API key is sent to this host, so a typo must not send it to someone else's.
  if (!DATADOG_SITES.has(site)) problems.push(`DD_SITE must be one of Datadog's sites: ${[...DATADOG_SITES].join(", ")}`);
  const mlApp = env["DD_LLMOBS_ML_APP"]?.trim() || "vantage";
  if (!/^[a-zA-Z0-9._-]+$/.test(mlApp)) problems.push("DD_LLMOBS_ML_APP may use only letters, digits, dots, dashes and underscores");
  const telemetry = {
    enabled: telemetryEnabled,
    apiKeyPresent,
    site,
    mlApp,
    env: env["DD_ENV"]?.trim() || nodeEnv,
    version: env["DD_VERSION"]?.trim() || null,
    monthlySpans: positive("DD_LLMOBS_MONTHLY_SPANS", 36_000),
  };

  let sampleRate = 0;
  const rawRate = env["GRADE_SAMPLE_RATE"];
  if (rawRate !== undefined && rawRate.trim() !== "") {
    const n = Number(rawRate);
    if (!Number.isFinite(n) || n < 0 || n > 1) problems.push(`GRADE_SAMPLE_RATE must be a number from 0 to 1; got "${rawRate}"`);
    else sampleRate = n;
  }
  const grading = { sampleRate, dailyMax: wholeBetween("GRADE_DAILY_MAX", 0, 10_000, 0) };

  let modelPrices = DEFAULT_PRICES;
  if (env["MODEL_PRICES"]?.trim()) {
    try {
      const parsed = JSON.parse(env["MODEL_PRICES"]) as Record<string, { input?: unknown; output?: unknown }>;
      const ok = Object.values(parsed).every((p) => typeof p?.input === "number" && typeof p?.output === "number" && p.input >= 0 && p.output >= 0);
      if (!ok) throw new Error("shape");
      modelPrices = { ...DEFAULT_PRICES, ...(parsed as Config["modelPrices"]) };
    } catch {
      problems.push('MODEL_PRICES must be JSON like {"model-id":{"input":1,"output":5}} (US dollars per million tokens)');
    }
  }

  return {
    config: {
      nodeEnv,
      databaseUrl,
      requireDatabase,
      opsToken,
      modelKeyPresent,
      limits: {
        rateLimitMax: positive("RATE_LIMIT_MAX", 20),
        rateLimitWindowMs: positive("RATE_LIMIT_WINDOW_MINUTES", 10, { integer: false }) * 60_000,
        maxConcurrent: positive("BRIEF_MAX_CONCURRENT", 4),
        dailyBudget: positive("BRIEF_DAILY_BUDGET", 300),
        cacheTtlMs: positive("BRIEF_CACHE_TTL_MINUTES", 360, { integer: false }) * 60_000,
        cacheMaxEntries: positive("BRIEF_CACHE_MAX_ENTRIES", 200),
      },
      trending,
      modelPrices,
      telemetry,
      grading,
    },
    problems,
    warnings,
  };
}
