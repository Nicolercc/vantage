import { buildBrief, type BriefInput } from "./generate";
import { upgradeStoredBrief } from "./upgrade";
import type { BriefState } from "../lib/brief-state";
import type { StoredBrief } from "../lib/brief-store";
import { invalidInput } from "../lib/errors";
import { getMetrics } from "../lib/metrics";
import { METRICS } from "./signal-names";

export type Resolved = { key: string; input: BriefInput };

/**
 * A reader's topic as the cache and store know it. Every path that asks for a
 * topic brief (the routes, the home page's warm-up, its "ready" check) goes
 * through here, so they all agree on the key.
 */
export function resolveTopic(raw: string): Resolved {
  const topic = raw.trim().replace(/\s+/g, " ");
  if (topic.length < 3) throw invalidInput("Topic must be at least 3 characters.");
  return { key: `topic:${topic.toLowerCase()}`, input: { topic } };
}

type Options = {
  /**
   * Generate as background work: only with a slot left for readers, charged
   * to `allowance` as well as the daily budget. Only the caller that actually
   * starts generation is charged; one that finds the brief, or joins work
   * already under way, spends nothing.
   */
  background?: { allowance: () => Promise<boolean> };
  /** The request asking, for the trace of a brief it starts. */
  requestId?: string;
};

/**
 * Serve a brief from this process's cache or the store; otherwise generate it
 * once, however many requests are waiting, and save it so its link keeps working.
 */
export function briefFor(state: BriefState, { key, input }: Resolved, options: Options = {}): Promise<StoredBrief> {
  const { cache, cacheTtlMs, gate, store, progress } = state;
  // A served brief makes no trace; it is counted, so hit rates sit beside generation rates.
  if (cache.peek(key) !== undefined) getMetrics().count(METRICS.briefServed, 1, { source: "cache" });
  return cache.getOrCreate(key, async () => {
    const saved = await store.latest(key, cacheTtlMs);
    if (saved) {
      getMetrics().count(METRICS.briefServed, 1, { source: "store" });
      return upgradeStoredBrief(saved);
    }
    const generate = async () => {
      progress.open(key);
      try {
        const brief = await buildBrief(input, (event) => progress.publish(key, event), { requestId: options.requestId, origin: options.background ? "warmup" : "reader" });
        await store.save(key, brief);
        return brief;
      } finally {
        progress.close(key);
      }
    };
    return options.background ? gate.runBackground(options.background.allowance, generate) : gate.run(generate);
  });
}

/** The brief a reader asking for this topic now would be served without waiting, if there is one. */
export async function readyBrief(state: BriefState, topic: string): Promise<StoredBrief | null> {
  const { key } = resolveTopic(topic);
  return state.cache.peek(key) ?? (await state.store.latest(key, state.cacheTtlMs));
}
