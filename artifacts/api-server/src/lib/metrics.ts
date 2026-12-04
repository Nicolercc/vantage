import type { MetricName } from "../brief/signal-names";
import { logger } from "./logger";

/**
 * Counters sent to Datadog's Metrics API in one batch a minute. There is no
 * Agent on the host, so there is no DogStatsD to send to. Metrics are kept for
 * months, unlike traces, so service levels and alerts are computed from these.
 *
 * Without an API key this is a no-op and starts no timer. It never throws: a
 * failed send is logged at most once a minute and its counts are dropped.
 */
export type MetricTags = Record<string, string>;

const INTERVAL_MS = 60_000;
const SEND_TIMEOUT_MS = 5_000;
const LOG_EVERY_MS = 60_000;

export class Metrics {
  private counts = new Map<string, { name: MetricName; tags: string[]; value: number }>();
  private timer: NodeJS.Timeout | undefined;
  private lastLogged = -Infinity;
  private inFlight: Promise<void> = Promise.resolve();
  private readonly fetchFn: typeof fetch;
  private readonly now: () => number;

  constructor(
    private readonly options: { apiKey: string | null; site: string; env?: string; fetch?: typeof fetch; now?: () => number },
  ) {
    this.fetchFn = options.fetch ?? fetch;
    this.now = options.now ?? Date.now;
  }

  get enabled(): boolean {
    return Boolean(this.options.apiKey);
  }

  count(name: MetricName, value = 1, tags: MetricTags = {}): void {
    if (!this.enabled) return;
    try {
      const list = Object.entries({ ...tags, ...(this.options.env ? { env: this.options.env } : {}) })
        .map(([k, v]) => `${k}:${v}`)
        .sort();
      const key = `${name}|${list.join(",")}`;
      const entry = this.counts.get(key);
      if (entry) entry.value += value;
      else this.counts.set(key, { name, tags: list, value });
    } catch (err) {
      this.fail(err instanceof Error ? err.name : typeof err);
    }
  }

  start(): void {
    if (!this.enabled || this.timer) return;
    this.timer = setInterval(() => void this.flush(), INTERVAL_MS);
    // Counters must never hold the process open.
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  /** Sends what has been counted since the last send, after any send already under way. Never rejects. */
  async flush(): Promise<void> {
    const previous = this.inFlight;
    const next = previous.then(() => this.send());
    this.inFlight = next;
    await next;
  }

  private async send(): Promise<void> {
    if (!this.enabled || this.counts.size === 0) return;
    const batch = [...this.counts.values()];
    this.counts.clear();
    const timestamp = Math.floor(this.now() / 1000);
    try {
      const res = await this.fetchFn(`https://api.${this.options.site}/api/v2/series`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "DD-API-KEY": this.options.apiKey as string },
        body: JSON.stringify({
          // type 1 = count, interval in seconds.
          series: batch.map((c) => ({ metric: c.name, type: 1, interval: INTERVAL_MS / 1000, points: [{ timestamp, value: c.value }], tags: c.tags })),
        }),
        signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
      });
      if (!res.ok) this.fail(`answered ${res.status}`);
    } catch (err) {
      this.fail(err instanceof Error ? err.name : typeof err);
    }
  }

  /** `reason` is our own text or an error's class, never an error's message: fetch can quote a header, the key included. */
  private fail(reason: string): void {
    const now = this.now();
    if (now - this.lastLogged < LOG_EVERY_MS) return;
    this.lastLogged = now;
    logger.warn({ reason }, "metrics: batch not sent");
  }
}

let current = new Metrics({ apiKey: null, site: "datadoghq.com" });

export function setMetrics(next: Metrics): void {
  current = next;
}
export function getMetrics(): Metrics {
  return current;
}
export function resetMetrics(): void {
  current.stop();
  current = new Metrics({ apiKey: null, site: "datadoghq.com" });
}
