import { describe, expect, it } from "vitest";
import { loadConfig } from "./config";

const base = { NODE_ENV: "production", ANTHROPIC_API_KEY: "sk-test" };

describe("configuration", () => {
  it("accepts a minimal production environment and applies defaults", () => {
    const { config, problems } = loadConfig(base);
    expect(problems).toEqual([]);
    expect(config.limits).toMatchObject({ rateLimitMax: 20, rateLimitWindowMs: 600_000, maxConcurrent: 4, dailyBudget: 300 });
    expect(config.databaseUrl).toBeNull();
    expect(config.modelPrices["claude-haiku-4-5-20251001"]).toEqual({ input: 1, output: 5 });
  });

  it("warns, loudly but without stopping, when production has no database", () => {
    const { problems, warnings } = loadConfig(base);
    expect(problems).toEqual([]);
    expect(warnings.join(" ")).toMatch(/lost on every restart/);
  });

  it("stops when a database is required and missing", () => {
    expect(loadConfig({ ...base, REQUIRE_DATABASE: "true" }).problems).toEqual(["REQUIRE_DATABASE is on but DATABASE_URL is not set"]);
    expect(loadConfig({ ...base, REQUIRE_DATABASE: "true", DATABASE_URL: "postgres://u:p@host/db" }).problems).toEqual([]);
  });

  it("names every malformed value and never echoes a secret", () => {
    const { problems } = loadConfig({
      NODE_ENV: "production",
      RATE_LIMIT_MAX: "twenty",
      BRIEF_DAILY_BUDGET: "-5",
      BRIEF_MAX_CONCURRENT: "2.5",
      DATABASE_URL: "mysql://secret-user:secret-pass@host/db",
      OPS_TOKEN: "short-secret",
      REQUIRE_DATABASE: "maybe",
      MODEL_PRICES: "{not json",
    });
    const text = problems.join("\n");
    for (const name of ["RATE_LIMIT_MAX", "BRIEF_DAILY_BUDGET", "BRIEF_MAX_CONCURRENT", "DATABASE_URL", "OPS_TOKEN", "REQUIRE_DATABASE", "MODEL_PRICES", "ANTHROPIC_API_KEY"]) {
      expect(text).toContain(name);
    }
    expect(text).not.toMatch(/secret-pass|short-secret/);
  });

  it("accepts the older key name, and ignores a placeholder database url outside production", () => {
    const { config, problems, warnings } = loadConfig({ NODE_ENV: "development", AI_INTEGRATIONS_ANTHROPIC_API_KEY: "k", DATABASE_URL: "your-db-url-here" });
    expect(problems).toEqual([]);
    expect(config.modelKeyPresent).toBe(true);
    expect(config.databaseUrl).toBeNull();
    expect(warnings.join(" ")).toMatch(/ignoring it/);
  });

  it("stops on malformed generation, verifier and geocoder settings", () => {
    const { problems } = loadConfig({
      ...base,
      BRIEF_MODEL_TIMEOUT_MS: "banana",
      BRIEF_VERIFIER_TIMEOUT_MS: "-5",
      BRIEF_VERIFY: "false",
      GEOCODER_MIN_GAP_MS: "soon",
      GEOCODER_BUDGET_MS: "0",
      GEOCODER_URL: "not a url",
    });
    for (const name of ["BRIEF_MODEL_TIMEOUT_MS", "BRIEF_VERIFIER_TIMEOUT_MS", "BRIEF_VERIFY", "GEOCODER_MIN_GAP_MS", "GEOCODER_BUDGET_MS", "GEOCODER_URL"]) {
      expect(problems.join("\n")).toContain(name);
    }
  });

  it("accepts well-formed generation settings, including a zero geocoder gap", () => {
    const { problems } = loadConfig({
      ...base,
      BRIEF_MODEL_TIMEOUT_MS: "45000",
      BRIEF_VERIFIER_TIMEOUT_MS: "20000",
      BRIEF_VERIFY: "off",
      GEOCODER_MIN_GAP_MS: "0",
      GEOCODER_BUDGET_MS: "9000",
      GEOCODER_URL: "https://nominatim.example.org/search",
    });
    expect(problems).toEqual([]);
  });

  it("merges configured model prices over the defaults", () => {
    const { config } = loadConfig({ ...base, MODEL_PRICES: '{"claude-sonnet-5-5":{"input":3,"output":15}}' });
    expect(Object.keys(config.modelPrices).sort()).toEqual(["claude-haiku-4-5-20251001", "claude-haiku-5-5", "claude-sonnet-5-5"]);
  });

  describe("Today topics", () => {
    it("refreshes hourly and warms four briefs a refresh, at most 24 a day, in production", () => {
      const { config, problems } = loadConfig(base);
      expect(problems).toEqual([]);
      expect(config.trending).toEqual({ enabled: true, intervalMs: 3_600_000, pregenerate: 4, dailyMax: 24 });
    });

    it("warms nothing on a development server unless asked", () => {
      expect(loadConfig({ ...base, NODE_ENV: "development" }).config.trending.pregenerate).toBe(0);
      expect(loadConfig({ ...base, NODE_ENV: "development", TRENDING_PREGENERATE: "2" }).config.trending.pregenerate).toBe(2);
    });

    it("accepts zero to turn warming off, and can be switched off entirely", () => {
      const { config, problems } = loadConfig({ ...base, TRENDING_PREGENERATE: "0", TRENDING_ENABLED: "false", TRENDING_INTERVAL_MINUTES: "15" });
      expect(problems).toEqual([]);
      expect(config.trending).toMatchObject({ enabled: false, pregenerate: 0, intervalMs: 900_000 });
    });

    it("names each bad value", () => {
      const { problems } = loadConfig({
        ...base,
        TRENDING_ENABLED: "maybe",
        TRENDING_INTERVAL_MINUTES: "0.5",
        TRENDING_PREGENERATE: "9",
        TRENDING_DAILY_MAX: "-1",
      });
      expect([...problems].sort()).toEqual([
        'TRENDING_ENABLED must be true or false; got "maybe"',
        'TRENDING_INTERVAL_MINUTES must be at least 1; got "0.5"',
        'TRENDING_PREGENERATE must be a whole number from 0 to 8; got "9"',
        'TRENDING_DAILY_MAX must be a positive whole number; got "-1"',
      ].sort());
      expect(loadConfig({ ...base, TRENDING_PREGENERATE: "1.5" }).problems).toEqual(['TRENDING_PREGENERATE must be a whole number from 0 to 8; got "1.5"']);
    });
  });

  describe("Datadog telemetry", () => {
    it("is off by default, with the design doc's defaults", () => {
      const { config, problems } = loadConfig(base);
      expect(problems).toEqual([]);
      expect(config.telemetry).toEqual({
        enabled: false,
        apiKeyPresent: false,
        site: "datadoghq.com",
        mlApp: "vantage",
        env: "production",
        version: null,
        monthlySpans: 36_000,
      });
      expect(config.grading).toEqual({ sampleRate: 0, dailyMax: 0 });
    });

    it("starts without an API key, warning that telemetry stays off, and turns on with one", () => {
      // render.yaml turns telemetry on before the key is set in the dashboard; the server must still start.
      const keyless = loadConfig({ ...base, DD_LLMOBS_ENABLED: "true" });
      expect(keyless.problems).toEqual([]);
      expect(keyless.warnings).toContain("DD_LLMOBS_ENABLED is on but DD_API_KEY is not set; telemetry stays off");
      expect(keyless.config.telemetry).toMatchObject({ enabled: true, apiKeyPresent: false });
      const { config, problems } = loadConfig({ ...base, DD_LLMOBS_ENABLED: "true", DD_API_KEY: "dd-key" });
      expect(problems).toEqual([]);
      expect(config.telemetry).toMatchObject({ enabled: true, apiKeyPresent: true });
    });

    it("never keeps or echoes the API key", () => {
      const key = "dd-secret-key-value-0123456789";
      const runs = [
        loadConfig({ ...base, DD_LLMOBS_ENABLED: "true", DD_API_KEY: key }),
        loadConfig({ ...base, DD_LLMOBS_ENABLED: "maybe", DD_API_KEY: key, DD_SITE: "not a site" }),
      ];
      expect(runs[1]!.problems.length).toBeGreaterThan(0);
      for (const run of runs) expect(JSON.stringify(run)).not.toContain(key);
    });

    it("takes its own settings", () => {
      const { config, problems } = loadConfig({
        ...base,
        DD_SITE: "datadoghq.eu",
        DD_LLMOBS_ML_APP: "vantage-eval",
        DD_ENV: "staging",
        DD_VERSION: "abc123",
        DD_LLMOBS_MONTHLY_SPANS: "1000",
        GRADE_SAMPLE_RATE: "0.05",
        GRADE_DAILY_MAX: "20",
      });
      expect(problems).toEqual([]);
      expect(config.telemetry).toMatchObject({ site: "datadoghq.eu", mlApp: "vantage-eval", env: "staging", version: "abc123", monthlySpans: 1000 });
      expect(config.grading).toEqual({ sampleRate: 0.05, dailyMax: 20 });
    });

    it("names each bad value", () => {
      const { problems } = loadConfig({
        ...base,
        DD_LLMOBS_ENABLED: "maybe",
        DD_SITE: "not a site",
        DD_LLMOBS_ML_APP: "vantage app",
        DD_LLMOBS_MONTHLY_SPANS: "0",
        GRADE_SAMPLE_RATE: "1.5",
        GRADE_DAILY_MAX: "-1",
      });
      for (const name of ["DD_LLMOBS_ENABLED", "DD_SITE", "DD_LLMOBS_ML_APP", "DD_LLMOBS_MONTHLY_SPANS", "GRADE_SAMPLE_RATE", "GRADE_DAILY_MAX"]) {
        expect(problems.join("\n")).toContain(name);
      }
    });
  });
});
