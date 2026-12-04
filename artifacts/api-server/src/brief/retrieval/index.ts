import { selectNews, toRecords, type Candidate, type ProviderResult, type SourceRecord } from "../sources";
import { NEVER } from "../abort";
import { getTelemetry } from "../../lib/telemetry";
import { NEWS_SEARCH_TIMEOUT_MS, searchNews } from "./news-search";
import { FEED_TIMEOUT_MS, FEEDS, searchFeed } from "./rss";
import { searchWikipedia, WIKIPEDIA_MAX_MS } from "./wikipedia";

/** Longest retrieval can take: providers run at once, each within its own deadline. */
export const RETRIEVAL_MAX_MS = Math.max(NEWS_SEARCH_TIMEOUT_MS, FEED_TIMEOUT_MS, WIKIPEDIA_MAX_MS);

export type Coverage = {
  sources: SourceRecord[];
  retrieval: Array<{ provider: string; status: ProviderResult["status"]; count: number }>;
};

/** One provider's search as a tool span. `kept` is tagged on the retrieval span: selection runs after every provider is done. */
function traced(name: string, search: () => Promise<ProviderResult>): Promise<ProviderResult> {
  const telemetry = getTelemetry();
  return telemetry.tool(name, {}, async () => {
    const result = await search();
    telemetry.tag({ status: result.status, candidates: result.candidates.length });
    return result;
  });
}

/**
 * Query every provider at once. A slow or failed provider never blocks or
 * hides the others; each one's outcome is reported.
 */
export async function searchCoverage(topic: string, supplied?: Candidate, signal: AbortSignal = NEVER): Promise<Coverage> {
  const telemetry = getTelemetry();
  return telemetry.task("retrieval", {}, async () => {
    const coverage = await gather(topic, supplied, signal);
    telemetry.tag({
      providers: coverage.retrieval.length,
      providers_ok: coverage.retrieval.filter((r) => r.status === "ok").length,
      kept: coverage.sources.length,
    });
    return coverage;
  });
}

async function gather(topic: string, supplied: Candidate | undefined, signal: AbortSignal): Promise<Coverage> {
  if (supplied) await getTelemetry().tool("article", { chars: supplied.text?.length ?? 0 }, async () => undefined);
  const [search, wiki, ...feeds] = await Promise.all([
    traced("news-search", () => searchNews(topic, signal)),
    traced("wikipedia", () => searchWikipedia(topic, signal)),
    ...FEEDS.map((feed) => traced(`rss:${feed.provider}`, () => searchFeed(feed, topic, signal))),
  ]);

  // Feeds first: their outlet and country are known, which the comparison relies on.
  const sources = await getTelemetry().task("select-sources", {}, async () => {
    const news = selectNews([...feeds.flatMap((f) => f.candidates), ...search.candidates]);
    const records = toRecords([...(supplied ? [supplied] : []), ...news, ...wiki.candidates]);
    getTelemetry().tag({
      sources: records.length,
      outlets: new Set(records.map((r) => r.publisher)).size,
      countries: new Set(records.flatMap((r) => (r.country ? [r.country] : []))).size,
    });
    return records;
  });

  const selectedByProvider = (provider: string) => sources.filter((s) => s.provider === provider).length;
  const retrieval = [search, ...feeds, wiki].map((r) => ({
    provider: r.provider,
    status: r.status,
    count: selectedByProvider(r.provider),
  }));

  return { sources, retrieval };
}
