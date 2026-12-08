import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "./config";
import { logger } from "./logger";
import { getMetrics, resetMetrics } from "./metrics";
import { getTelemetry, noopTelemetry, resetTelemetry } from "./telemetry";
import { DatadogTelemetry } from "./telemetry-datadog";
import { privacyProcessor } from "./telemetry-privacy";
import { flushWithin, startTelemetry, type Tracer } from "./telemetry-start";

const on = loadConfig({ NODE_ENV: "production", ANTHROPIC_API_KEY: "k", DD_LLMOBS_ENABLED: "true", DD_API_KEY: "dd-key", DD_VERSION: "abc123" }).config.telemetry;
const off = loadConfig({ NODE_ENV: "production", ANTHROPIC_API_KEY: "k" }).config.telemetry;

function fakeTracer({ processor = true, registerThrows = false } = {}) {
  const init = vi.fn();
  const use = vi.fn();
  const llmobs = {
    trace: vi.fn(),
    annotate: vi.fn(),
    exportSpan: vi.fn(),
    submitEvaluation: vi.fn(),
    flush: vi.fn(),
    ...(processor
      ? { registerProcessor: vi.fn(() => { if (registerThrows) throw new Error("Only one user span processor can be registered."); }) }
      : {}),
  };
  return { tracer: { init, use, llmobs } as unknown as Tracer, init, use, llmobs };
}

afterEach(() => {
  resetTelemetry();
  resetMetrics();
  vi.restoreAllMocks();
});

describe("starting telemetry", () => {
  it("loads nothing when it is off", async () => {
    const load = vi.fn();
    expect(await startTelemetry(off, {}, load)).toBe(false);
    expect(load).not.toHaveBeenCalled();
    expect(getTelemetry()).toBe(noopTelemetry);
  });

  it("starts agentless, with every integration off, and swaps in Datadog", async () => {
    vi.spyOn(logger, "info").mockImplementation(() => undefined);
    const { tracer, init, use, llmobs } = fakeTracer();
    expect(await startTelemetry(on, { DD_API_KEY: "dd-key" }, async () => tracer)).toBe(true);
    expect(init).toHaveBeenCalledTimes(1);
    expect(init.mock.calls[0]![0]).toEqual({
      llmobs: { mlApp: "vantage", agentlessEnabled: true },
      plugins: false,
      startupLogs: false,
      env: "production",
      site: "datadoghq.com",
      version: "abc123",
    });
    // No model-client integration is switched back on.
    expect(use).not.toHaveBeenCalled();
    // The privacy processor is registered, after init: before it, llmobs is a no-op.
    expect(llmobs.registerProcessor).toHaveBeenCalledWith(privacyProcessor);
    expect(init.mock.invocationCallOrder[0]!).toBeLessThan(llmobs.registerProcessor!.mock.invocationCallOrder[0]!);
    expect(getTelemetry()).toBeInstanceOf(DatadogTelemetry);
    expect(getMetrics().enabled).toBe(true);
  });

  it("stays off, logs one error and still starts, when dd-trace cannot be loaded", async () => {
    const error = vi.spyOn(logger, "error").mockImplementation(() => undefined);
    const env = { DD_API_KEY: "dd-key" };
    expect(await startTelemetry(on, env, async () => Promise.reject(new Error("Cannot find module 'dd-trace'")))).toBe(false);
    expect(error).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(error.mock.calls)).not.toContain("dd-key");
    expect(getTelemetry()).toBe(noopTelemetry);
    expect(getMetrics().enabled).toBe(false);
  });

  it("stays off and logs one error when dd-trace has no processor hook", async () => {
    const error = vi.spyOn(logger, "error").mockImplementation(() => undefined);
    const { tracer, init } = fakeTracer({ processor: false });
    expect(await startTelemetry(on, {}, async () => tracer)).toBe(false);
    expect(error).toHaveBeenCalledTimes(1);
    // Never started at all, so no writer or timer is left running.
    expect(init).not.toHaveBeenCalled();
    expect(String(error.mock.calls[0]![0])).toMatch(/registerProcessor/);
    expect(getTelemetry()).toBe(noopTelemetry);
  });
});

describe("production without a database", () => {
  it("keeps telemetry off, since each instance would count its own month", async () => {
    const error = vi.spyOn(logger, "error").mockImplementation(() => undefined);
    const load = vi.fn();
    expect(await startTelemetry(on, { NODE_ENV: "production" }, load, { databaseUrl: null })).toBe(false);
    expect(load).not.toHaveBeenCalled();
    expect(error).toHaveBeenCalledTimes(1);
  });
});

describe("a global input_kind in DD_TAGS", () => {
  it("keeps telemetry off: only the code may label a span", async () => {
    const error = vi.spyOn(logger, "error").mockImplementation(() => undefined);
    const load = vi.fn();
    expect(await startTelemetry(on, { DD_TAGS: "team:news,input_kind:link" }, load)).toBe(false);
    expect(load).not.toHaveBeenCalled();
    expect(error).toHaveBeenCalledTimes(1);
  });
});

describe("a processor that cannot be registered", () => {
  it("leaves telemetry off, so no span is ever sent unprocessed", async () => {
    const error = vi.spyOn(logger, "error").mockImplementation(() => undefined);
    const { tracer } = fakeTracer({ registerThrows: true });
    expect(await startTelemetry(on, {}, async () => tracer)).toBe(false);
    expect(error).toHaveBeenCalledTimes(1);
    expect(getTelemetry()).toBe(noopTelemetry);
  });
});

describe("a tracer whose llmobs cannot even be inspected", () => {
  it("leaves telemetry off and the server starting", async () => {
    const error = vi.spyOn(logger, "error").mockImplementation(() => undefined);
    const tracer = { init: vi.fn(), get llmobs(): never { throw new Error("broken getter"); } } as unknown as Tracer;
    await expect(startTelemetry(on, {}, async () => tracer)).resolves.toBe(false);
    expect(error).toHaveBeenCalledTimes(1);
    expect(getTelemetry()).toBe(noopTelemetry);
  });
});

describe("flushing within a limit", () => {
  it("returns at the limit when the flush never finishes", async () => {
    vi.useFakeTimers();
    try {
      let done = false;
      const pending = flushWithin(3_000, () => new Promise<void>(() => undefined)).then(() => (done = true));
      await vi.advanceTimersByTimeAsync(2_999);
      expect(done).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await pending;
      expect(done).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("never rejects, and returns as soon as the flush does", async () => {
    await expect(flushWithin(3_000, async () => Promise.reject(new Error("down")))).resolves.toBeUndefined();
    const flush = vi.fn(async () => undefined);
    await flushWithin(3_000, flush);
    expect(flush).toHaveBeenCalledTimes(1);
  });
});

describe("the image", () => {
  it("installs the same dd-trace version the package pins", () => {
    const pkg = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as { dependencies: Record<string, string> };
    const pinned = pkg.dependencies["dd-trace"];
    expect(pinned).toMatch(/^\d+\.\d+\.\d+$/);
    const dockerfile = readFileSync(new URL("../../../../Dockerfile", import.meta.url), "utf8");
    expect(dockerfile).toContain(`ARG DD_TRACE_VERSION=${pinned}`);
  });
});
