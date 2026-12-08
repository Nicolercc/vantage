import type { Config } from "./config";
import { logger } from "./logger";
import { Metrics, setMetrics } from "./metrics";
import { resetTelemetry, setTelemetry } from "./telemetry";
import { DatadogTelemetry, type LlmObs } from "./telemetry-datadog";
import { privacyProcessor } from "./telemetry-privacy";
import { createPool } from "./db";
import { MemoryBlockSource, PostgresBlockSource, SpanBudget, type BlockSource } from "./span-budget";

/** Where the monthly span count is kept: shared in Postgres, or this process's own without a database. */
function budgetSource(databaseUrl: string | null | undefined): BlockSource {
  if (!databaseUrl) {
    logger.warn("telemetry: no DATABASE_URL, so the span budget is counted in this process and resets on restart");
    return new MemoryBlockSource();
  }
  // One connection: the budget takes a block every few dozen briefs, and must not compete with requests.
  return new PostgresBlockSource(createPool(databaseUrl, { max: 1 }));
}

/** What this module needs from `dd-trace`'s default export. */
export type Tracer = {
  init(options: Record<string, unknown>): unknown;
  use?(...args: unknown[]): unknown;
  llmobs: LlmObs & { registerProcessor?: (processor: typeof privacyProcessor) => void };
};

const loadDdTrace = async (): Promise<Tracer> => (await import("dd-trace")).default as unknown as Tracer;

/**
 * Starts Datadog telemetry when it is configured, before the app is imported.
 * Telemetry is optional: if `dd-trace` cannot be loaded or lacks the processor
 * hook the privacy rules depend on, one error is logged and the no-op stays in
 * place. The server always starts. Returns whether telemetry is on.
 */
export async function startTelemetry(
  telemetry: Config["telemetry"],
  env: Record<string, string | undefined> = process.env,
  load: () => Promise<Tracer> = loadDdTrace,
  options: { databaseUrl?: string | null; source?: BlockSource } = {},
): Promise<boolean> {
  if (!telemetry.enabled || !telemetry.apiKeyPresent) return false;

  // dd-trace merges DD_TAGS into every span's tags, where the processor reads input_kind. A global one
  // would relabel spans nobody labelled, so telemetry does not start with it set.
  if (/(^|[\s,])input_kind:/.test(env["DD_TAGS"] ?? "")) {
    logger.error("telemetry: DD_TAGS sets input_kind, which only the code may set; telemetry stays off");
    return false;
  }

  // Counted per process, every instance and every restart would start a fresh month: the cap would not hold.
  if (!options.source && !options.databaseUrl && env["NODE_ENV"] === "production") {
    logger.error("telemetry: no DATABASE_URL in production, so the span cap cannot be shared; telemetry stays off");
    return false;
  }

  let tracer: Tracer;
  try {
    tracer = await load();
  } catch (err) {
    logger.error({ errorClass: err instanceof Error ? err.name : typeof err }, "telemetry: dd-trace could not be loaded; telemetry stays off");
    return false;
  }

  // Checked before init, so a tracer that cannot withhold pasted text is never started at all.
  let hasProcessorHook: boolean;
  try {
    hasProcessorHook = typeof tracer.llmobs?.registerProcessor === "function";
  } catch {
    hasProcessorHook = false;
  }
  if (!hasProcessorHook) {
    logger.error("telemetry: this dd-trace has no llmobs.registerProcessor; telemetry stays off");
    return false;
  }

  try {
    tracer.init({
      // Agentless: there is no Datadog Agent on the host.
      llmobs: { mlApp: telemetry.mlApp, agentlessEnabled: true },
      // No auto-instrumentation: a model-client integration would trace the full prompt, pasted text included.
      plugins: false,
      startupLogs: false,
      env: telemetry.env,
      site: telemetry.site,
      ...(telemetry.version ? { version: telemetry.version } : {}),
    });
  } catch (err) {
    logger.error({ errorClass: err instanceof Error ? err.name : typeof err }, "telemetry: dd-trace could not be started; telemetry stays off");
    return false;
  }

  // After init: before it, dd-trace's llmobs is a no-op that would drop the processor silently.
  try {
    tracer.llmobs.registerProcessor!(privacyProcessor);
  } catch (err) {
    logger.error({ errorClass: err instanceof Error ? err.name : typeof err }, "telemetry: the privacy processor could not be registered; telemetry stays off");
    return false;
  }

  try {
    const metrics = new Metrics({ apiKey: env["DD_API_KEY"]?.trim() || null, site: telemetry.site, env: telemetry.env });
    const budget = new SpanBudget(options.source ?? budgetSource(options.databaseUrl), telemetry.monthlySpans);
    setTelemetry(new DatadogTelemetry(tracer.llmobs, { mlApp: telemetry.mlApp, budget }));
    metrics.start();
    setMetrics(metrics);
  } catch (err) {
    resetTelemetry();
    logger.error({ errorClass: err instanceof Error ? err.name : typeof err }, "telemetry: could not be switched on; telemetry stays off");
    return false;
  }
  logger.info({ mlApp: telemetry.mlApp, site: telemetry.site, monthlySpans: telemetry.monthlySpans }, "telemetry: Datadog LLM Observability on");
  return true;
}

/** Runs `flush`, giving up after `ms`. Never rejects, and its timer never holds the process open. */
export async function flushWithin(ms: number, flush: () => Promise<void>): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const limit = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, ms);
    timer.unref();
  });
  try {
    await Promise.race([Promise.resolve().then(flush).catch(() => undefined), limit]);
  } finally {
    clearTimeout(timer);
  }
}
