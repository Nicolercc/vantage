import { afterEach, describe, expect, it, vi } from "vitest";
import { METRICS } from "../brief/signal-names";
import { logger } from "./logger";
import { Metrics } from "./metrics";

afterEach(() => vi.restoreAllMocks());

const okFetch = () => vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => new Response("{}", { status: 202 }));

describe("metrics", () => {
  it("does nothing and starts no timer without an API key", async () => {
    const fetchFn = okFetch();
    const setInterval = vi.spyOn(globalThis, "setInterval");
    const m = new Metrics({ apiKey: null, site: "datadoghq.com", fetch: fetchFn });
    m.start();
    m.count(METRICS.requests);
    await m.flush();
    expect(fetchFn).not.toHaveBeenCalled();
    expect(setInterval).not.toHaveBeenCalled();
  });

  it("sends one batch, summed by name and tags, to the account's site", async () => {
    const fetchFn = okFetch();
    const m = new Metrics({ apiKey: "dd-key", site: "datadoghq.eu", env: "production", fetch: fetchFn, now: () => 1_700_000_000_000 });
    m.count(METRICS.briefServed, 1, { source: "cache" });
    m.count(METRICS.briefServed, 2, { source: "cache" });
    m.count(METRICS.briefServed, 1, { source: "store" });
    await m.flush();

    expect(fetchFn).toHaveBeenCalledTimes(1);
    const [url, init] = fetchFn.mock.calls[0]!;
    expect(url).toBe("https://api.datadoghq.eu/api/v2/series");
    expect((init!.headers as Record<string, string>)["DD-API-KEY"]).toBe("dd-key");
    const body = JSON.parse(init!.body as string) as { series: Array<{ metric: string; type: number; points: Array<{ timestamp: number; value: number }>; tags: string[] }> };
    expect(body.series).toEqual([
      { metric: "vantage.brief.served", type: 1, interval: 60, points: [{ timestamp: 1_700_000_000, value: 3 }], tags: ["env:production", "source:cache"] },
      { metric: "vantage.brief.served", type: 1, interval: 60, points: [{ timestamp: 1_700_000_000, value: 1 }], tags: ["env:production", "source:store"] },
    ]);

    // A sent batch is not sent again.
    await m.flush();
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it("never throws when the send fails, and logs no key", async () => {
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => undefined);
    const m = new Metrics({ apiKey: "dd-secret-key", site: "datadoghq.com", fetch: vi.fn(async () => Promise.reject(new TypeError("fetch failed"))) });
    m.count(METRICS.requests);
    await expect(m.flush()).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(warn.mock.calls)).not.toContain("dd-secret-key");

    // fetch can quote a header in its message; only the class is logged.
    warn.mockClear();
    const quoting = new Metrics({ apiKey: "dd-secret-key", site: "datadoghq.com", fetch: vi.fn(async () => Promise.reject(new TypeError("Headers.append: \"dd-secret-key\" is an invalid header value."))) });
    quoting.count(METRICS.requests);
    await quoting.flush();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(warn.mock.calls)).not.toContain("dd-secret-key");

    const refused = new Metrics({ apiKey: "k", site: "datadoghq.com", fetch: vi.fn(async () => new Response("", { status: 403 })) });
    refused.count(METRICS.requests);
    await expect(refused.flush()).resolves.toBeUndefined();
  });

  it("waits for a send already under way before shutdown's flush returns", async () => {
    let release: (r: Response) => void = () => undefined;
    const fetchFn = vi.fn(() => new Promise<Response>((resolve) => (release = resolve)));
    const m = new Metrics({ apiKey: "k", site: "datadoghq.com", fetch: fetchFn });
    m.count(METRICS.requests);
    const timerSend = m.flush();
    let shutdownDone = false;
    const shutdown = m.flush().then(() => (shutdownDone = true));
    await Promise.resolve();
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(shutdownDone).toBe(false);
    release(new Response("{}", { status: 202 }));
    await Promise.all([timerSend, shutdown]);
    expect(shutdownDone).toBe(true);
  });

  it("sends once a minute on a timer that does not hold the process open", () => {
    const unref = vi.fn();
    const setInterval = vi.spyOn(globalThis, "setInterval").mockImplementation((() => ({ unref })) as unknown as typeof globalThis.setInterval);
    vi.spyOn(globalThis, "clearInterval").mockImplementation(() => undefined);
    const m = new Metrics({ apiKey: "k", site: "datadoghq.com", fetch: okFetch() });
    m.start();
    m.start();
    expect(setInterval).toHaveBeenCalledTimes(1);
    expect(setInterval.mock.calls[0]![1]).toBe(60_000);
    expect(unref).toHaveBeenCalledTimes(1);
    m.stop();
  });
});
