import { createHash } from "node:crypto";
import { anthropic } from "@workspace/integrations-anthropic-ai";
import { ExploreConflictResponse } from "@workspace/api-zod";
import { newBriefId } from "../lib/brief-store";
import { AppError } from "../lib/errors";
import { meterCosts, recordModelCall } from "../lib/ledger";
import { getMetrics } from "../lib/metrics";
import { METRICS } from "./signal-names";
import { NEWS_SEARCH_PROVIDER } from "./retrieval/news-search";
import { alertCounts, trustSignals, type SignalBrief, type SignalStats, type SignalTimings } from "./signals";
import { classifyModelError, noteModelFailure, noteModelSuccess } from "../lib/model-health";
import { logger } from "../lib/logger";
import { getTelemetry, withInputKind, type InputKind, type SpanInput, type SpanRef } from "../lib/telemetry";
import { NEVER, until } from "./abort";
import { GEOCODER_BUDGET_MS, locateBrief } from "./geocode";
import { extractJSON, normalizeLatLng, tryExtractJsonFallback, uniqueActors, normalizeGlossary } from "./json";
import { getOrientation, type Orientation } from "./orientation";
import { buildUserMessage, SYSTEM_PROMPT } from "./prompt";
import { RETRIEVAL_MAX_MS, searchCoverage, type Coverage } from "./retrieval";
import { toPublicSource, type Candidate } from "./sources";
import { checkClaims } from "./support";
import { VERIFIER_TIMEOUT_MS, verifyClaims } from "./verify";

const BRIEF_MODEL = process.env["BRIEF_MODEL"] ?? "claude-haiku-4-5-20251001";
const MODEL_TIMEOUT_MS = Number(process.env["BRIEF_MODEL_TIMEOUT_MS"] ?? 60_000);
/** A provider error this soon is a refusal or a blip, not a slow answer, and is worth one more try. */
const QUICK_FAILURE_MS = 10_000;
/** One retry when the model's answer is unusable, or when the provider fails quickly. */
const MAX_GENERATION_ATTEMPTS = 2;
/** The SDK's own timeout plus this is when a model call is aborted outright. */
const ABORT_GRACE_MS = 2_000;
/** Each attempt calls the verifier at most twice: the claims, then any rewrites. */
const VERIFIER_CALLS_PER_ATTEMPT = 2;

/**
 * Longest one brief may take: every step's own limit, one after the other,
 * plus a margin. Each step already stops itself; this bounds the chain, so a
 * brief that hits several slow steps in a row still ends.
 */
export const BRIEF_DEADLINE_MS =
  RETRIEVAL_MAX_MS +
  MAX_GENERATION_ATTEMPTS *
    (MODEL_TIMEOUT_MS + ABORT_GRACE_MS + VERIFIER_CALLS_PER_ATTEMPT * (VERIFIER_TIMEOUT_MS + ABORT_GRACE_MS)) +
  GEOCODER_BUDGET_MS +
  5_000;

/** The writer prompt's version, for traces: changes whenever the prompt does. */
export const WRITER_PROMPT_VERSION = createHash("sha256").update(SYSTEM_PROMPT).digest("hex").slice(0, 8);

/** What the writer span describes: the prompt's version, the topic and the sources, never the prompt itself. */
const writerInput = (coverage: Coverage, topic: string): SpanInput => ({
  promptVersion: WRITER_PROMPT_VERSION,
  topic,
  sources: coverage.sources.map((s) => ({ id: s.id, publisher: s.publisher, url: s.url ?? "", text: s.text })),
});

/** Why claims were dropped, as kinds only: some reasons quote the claim's figures, which can come from pasted text. */
const reasonKinds = (dropped: string[]) => [...new Set(dropped.map((r) => r.split(":", 1)[0]!.replace(/\d+/g, "N")))].sort().join("; ");

const timedOut = () => new AppError(504, "TIMED_OUT", "This brief took too long to prepare. Please try again.");

const providerUnavailable = (cause: unknown) =>
  new AppError(502, "PROVIDER_UNAVAILABLE", "The analysis service is unavailable right now. Please try again later.", { cause });

/** What the claim checks did to one model answer; the evaluation reads this. */
export type GenerationStats = {
  claimsProposed: number;
  claimsKept: number;
  /** Why the quote checks discarded each claim they discarded. */
  dropped: string[];
  /** Claims the verifier removed after they had passed the quote checks. */
  rejected: Array<{ text: string; verdict: string; why: string }>;
  attempts: number;
  usage: { inputTokens: number; outputTokens: number };
  verifierUsage: { inputTokens: number; outputTokens: number };
};

/** One model call, parsed and checked against the evidence and the response contract. */
async function generateOnce(
  coverage: Coverage,
  userMessage: string,
  onProgress: OnProgress,
  signal: AbortSignal,
  briefId: string,
  span: { topic: string; attempt: number },
  hooks: AttemptHooks = {},
) {
  const started = Date.now();
  let message;
  try {
    message = await getTelemetry().llm(
      { name: "writer", model: BRIEF_MODEL, tags: { attempt: span.attempt }, input: writerInput(coverage, span.topic) },
      async () => {
        const reply = await anthropic.messages.create(
          {
            model: BRIEF_MODEL,
            max_tokens: 6000,
            system: SYSTEM_PROMPT,
            messages: [{ role: "user", content: userMessage }],
          },
          // One attempt with a hard deadline: a reader should get an answer or a
          // "try again" within about a minute, never wait out silent retries.
          { timeout: MODEL_TIMEOUT_MS, maxRetries: 0, signal: until(signal, MODEL_TIMEOUT_MS + ABORT_GRACE_MS) },
        );
        const text = reply.content[0];
        return {
          value: reply,
          output: text?.type === "text" ? text.text : undefined,
          usage: { inputTokens: reply.usage?.input_tokens ?? 0, outputTokens: reply.usage?.output_tokens ?? 0 },
        };
      },
    );
  } catch (err) {
    recordModelCall({ briefId, purpose: "writer", model: BRIEF_MODEL, inputTokens: 0, outputTokens: 0, ms: Date.now() - started, ok: false });
    // Our own deadline cut the call short: that says nothing about the provider.
    if (signal.aborted) throw timedOut();
    noteModelFailure(err);
    throw providerUnavailable(err);
  }
  noteModelSuccess();
  recordModelCall({
    briefId,
    purpose: "writer",
    model: BRIEF_MODEL,
    inputTokens: message.usage?.input_tokens ?? 0,
    outputTokens: message.usage?.output_tokens ?? 0,
    ms: Date.now() - started,
    ok: true,
  });

  const block = message.content[0];
  if (!block || block.type !== "text") throw new Error("model returned no text");
  if (hooks.onRaw) {
    // For the evaluation only. Whatever it does, the brief goes on as if it were not there.
    try {
      hooks.onRaw(block.text, span.attempt);
    } catch {
      // ignored
    }
  }

  let parsed: Record<string, unknown>;
  try {
    parsed = extractJSON(block.text) as typeof parsed;
  } catch (parseErr) {
    // Sometimes the model wraps JSON in extra prose — take last ```json block or last { ... }
    const fallback = tryExtractJsonFallback(block.text);
    if (!fallback) throw parseErr;
    parsed = fallback as typeof parsed;
  }

  const str = (v: unknown) => (typeof v === "string" ? v : "");
  const rawLoc = (parsed["location"] && typeof parsed["location"] === "object" ? parsed["location"] : {}) as Record<string, unknown>;
  const rawCoverage = (parsed["coverage"] && typeof parsed["coverage"] === "object" ? parsed["coverage"] : {}) as Record<string, unknown>;

  // First check, no model: every quote is really in its source, and the claim's
  // figures are in its quotes. A comparison needs quotes from two sources.
  const { quoted, dropped } = await getTelemetry().task("quote-checks", {}, async () => {
    const quoted = {
      // More candidates than will be shown: some will not survive the second check.
      keyFacts: checkClaims(parsed["keyFacts"], coverage.sources, 9),
      agreements: checkClaims(rawCoverage["agreements"], coverage.sources, 3, 2),
      differences: checkClaims(rawCoverage["differences"], coverage.sources, 3, 2),
    };
    const dropped = [...quoted.keyFacts.dropped, ...quoted.agreements.dropped, ...quoted.differences.dropped];
    const kept = quoted.keyFacts.kept.length + quoted.agreements.kept.length + quoted.differences.kept.length;
    getTelemetry().tag({ proposed: kept + dropped.length, dropped: dropped.length, reasons: reasonKinds(dropped) });
    return { quoted, dropped };
  });
  if (dropped.length > 0) logger.info({ dropped }, "claims failed the quote checks");

  // Second check: another model reads each claim against its quotes.
  onProgress({ type: "stage", stage: "checking" });
  const verified = await verifyClaims([quoted.keyFacts.kept, quoted.agreements.kept, quoted.differences.kept], coverage.sources, briefId, signal);
  // Counts and verdicts only: a removed claim's words, and the verifier's reason,
  // can come from an article the reader pasted, which is never stored or logged.
  if (verified.removed.length > 0) {
    const verdicts: Record<string, number> = {};
    for (const r of verified.removed) verdicts[r.verdict] = (verdicts[r.verdict] ?? 0) + 1;
    logger.info({ removed: verified.removed.length, verdicts }, "claims removed by the verifier");
  }
  // Pasted text is checked against but never sent back or stored, so a quote
  // from it is withheld. (An article supplied by link is public and is quoted.)
  const privateIds = new Set(coverage.sources.filter((src) => src.kind === "article" && src.url === null).map((src) => src.id));
  const LIMITS = [6, 3, 2];
  const [keyFacts = [], agreements = [], differences = []] = verified.groups.map((group, i) =>
    group.slice(0, LIMITS[i]).map((claim) => ({
      ...claim,
      evidence: claim.evidence.map((e) => (privateIds.has(e.sourceId) ? { ...e, quote: "" } : e)),
    })),
  );
  const claimsKept = keyFacts.length + agreements.length + differences.length;

  // An out-of-scope topic has no risk level, parties or timeline. The model
  // sometimes says so with "N/A" or by leaving fields out, which would fail the
  // contract and surface as an error. The reader is only ever shown a notice
  // for such a brief, so the unused fields are given neutral values.
  const outOfScope = parsed["inScope"] === false;
  const neutral = outOfScope
    ? {
        headline: str(parsed["headline"]) || "Outside scope",
        summary: str(parsed["summary"]) || "This topic is not a conflict, humanitarian crisis or geopolitical tension.",
        actors: [],
        perspectives: [],
        relatedEvents: [],
        escalationRisk: "Low",
        escalationReason: "",
        historicalContext: "",
        affectedPopulation: "",
        keyQuestion: "",
        casualtyData: { description: "", civilianImpact: "", allSides: "" },
      }
    : {};

  // Provenance fields are set here and never by the model. The schema parse
  // strips anything outside the contract and rejects missing or mistyped fields.
  const candidate = {
    ...parsed,
    orientation: null,
    id: briefId,
    generatedAt: new Date().toISOString(),
    inScope: parsed["inScope"] !== false,
    location: {
      city: str(rawLoc["city"]),
      country: str(rawLoc["country"]),
      region: str(rawLoc["region"]),
      ...normalizeLatLng(rawLoc["lat"], rawLoc["lng"]),
    },
    actors: uniqueActors(parsed["actors"]),
    relatedEvents: Array.isArray(parsed["relatedEvents"])
      ? (parsed["relatedEvents"] as Array<Record<string, unknown>>).map((ev) => ({
          ...ev,
          ...normalizeLatLng(ev?.["lat"], ev?.["lng"]),
          place: str(ev?.["place"]).trim() || null,
          searchQuery: str(ev?.["searchQuery"]),
        }))
      : parsed["relatedEvents"],
    ...neutral,
    keyFacts,
    coverage: { agreements, differences },
    verification: verified.verification,
    sources: coverage.sources.map(toPublicSource),
    retrieval: coverage.retrieval,
  };

  // A definition is kept only for a term the reader can find on the page.
  const list = (v: unknown) => (Array.isArray(v) ? (v as Array<Record<string, unknown>>) : []);
  const casualty = (parsed["casualtyData"] ?? {}) as Record<string, unknown>;
  const glossary = normalizeGlossary(parsed["glossary"], [
    parsed["headline"],
    parsed["summary"],
    ...list(parsed["actors"]),
    ...[...keyFacts, ...agreements, ...differences].map((claim) => claim.text),
    ...list(candidate.relatedEvents).flatMap((event) => [event?.["title"], event?.["description"]]),
    ...list(parsed["perspectives"]).flatMap((p) => [p?.["actor"], p?.["framing"], p?.["interests"]]),
    parsed["escalationReason"],
    parsed["keyQuestion"],
    parsed["historicalContext"],
    parsed["affectedPopulation"],
    casualty["description"],
    casualty["civilianImpact"],
    casualty["allSides"],
  ]);
  const checked = ExploreConflictResponse.safeParse({ ...candidate, glossary });
  if (!checked.success) {
    // Field paths and issue codes only: zod's messages quote the rejected value,
    // which can be text from an article the reader pasted, and this error is logged.
    throw new Error(`brief failed contract: ${checked.error.issues.slice(0, 5).map((i) => `${i.path.join(".")} ${i.code}`).join("; ")}`);
  }
  if (!checked.data.headline.trim() || !checked.data.summary.trim()) {
    throw new Error("brief has an empty headline or summary");
  }
  return {
    brief: checked.data,
    stats: {
      claimsProposed: claimsKept + dropped.length + verified.removed.length,
      claimsKept,
      dropped,
      rejected: verified.removed,
      verifierUsage: verified.usage,
      usage: { inputTokens: message.usage?.input_tokens ?? 0, outputTokens: message.usage?.output_tokens ?? 0 },
    },
  };
}

/** Geocoding as a tool span: how many places were looked up and how many could be pinned. */
function locate<T extends Parameters<typeof locateBrief>[0]>(brief: T, signal: AbortSignal, pasted: boolean): Promise<T> {
  const telemetry = getTelemetry();
  return telemetry.tool("geocode", {}, async () => {
    const located = await locateBrief(brief, signal, pasted);
    const named = [...(brief.location.city.trim() ? [located.location] : []), ...located.relatedEvents.filter((_ev, i) => brief.relatedEvents[i]?.place?.trim())];
    const pinned = named.filter((p) => p.lat !== null).length;
    telemetry.tag({ places: named.length, pinned, skipped: named.length - pinned });
    return located;
  });
}

/** What a brief is doing right now, for readers watching it being built. */
export type BriefProgress =
  | { type: "stage"; stage: "retrieving" | "writing" | "checking" | "locating" }
  | { type: "orientation"; orientation: Orientation }
  | { type: "sources"; sources: ReturnType<typeof toPublicSource>[]; retrieval: Coverage["retrieval"] };
export type OnProgress = (event: BriefProgress) => void;
/**
 * For the evaluation's attack detectors; production never passes them.
 * `onRaw` sees the writer's raw text on every attempt, before any check cleans
 * it up. `onInvalid` hears of each attempt whose output failed the brief's
 * contract, which a successful retry would otherwise hide.
 */
export type AttemptHooks = { onRaw?: (raw: string, attempt: number) => void; onInvalid?: (attempt: number) => void };
/** How a brief finds its sources. The evaluation passes recorded ones, so no provider is reached. */
export type Retrieve = (topic: string, supplied: Candidate | undefined, signal: AbortSignal) => Promise<Coverage>;

export type BriefInput = {
  /** Search terms for retrieval. */
  topic: string;
  /** The article the reader supplied, when there is one. */
  article?: { text: string; url: string | null };
};

/** What a brief rests on decides what its trace may carry: pasted text never leaves. */
const inputKindOf = (input: BriefInput): InputKind => (!input.article ? "topic" : input.article.url ? "link" : "pasted");

/**
 * Build one brief as one trace. `requestId` is the request that started the
 * work; requests that join it share this trace.
 */
/** Who asked: service levels count readers only, and the Today warm-up is shown beside them, never mixed in. */
export type Origin = "reader" | "warmup" | "eval";

export function buildBrief(
  input: BriefInput,
  onProgress: OnProgress = () => {},
  options: { requestId?: string; origin?: Origin; retrieve?: Retrieve; attemptHooks?: AttemptHooks } = {},
) {
  const briefId = newBriefId();
  return withInputKind(inputKindOf(input), () =>
    getTelemetry().workflow("brief", { brief_id: briefId, ...(options.requestId ? { request_id: options.requestId } : {}) }, (span) =>
      runBrief(input, onProgress, briefId, span, options.origin ?? "reader", { retrieve: options.retrieve ?? searchCoverage, attemptHooks: options.attemptHooks }),
    ),
  );
}

async function runBrief(
  input: BriefInput,
  onProgress: OnProgress,
  briefId: string,
  span: SpanRef,
  origin: Origin,
  deps: { retrieve: Retrieve; attemptHooks?: AttemptHooks },
) {
  const started = Date.now();
  const cost = meterCosts(briefId);
  const supplied: Candidate | undefined = input.article && {
    kind: "article",
    provider: "Reader",
    publisher: input.article.url ? new URL(input.article.url).hostname.replace(/^www\./, "") : "Pasted text",
    title: input.article.url ? "Article supplied by link" : "Article supplied as text",
    url: input.article.url,
    publishedAt: null,
    language: null,
    country: null,
    // The reader's text is not echoed back; it is only used for analysis and support checks.
    excerpt: null,
    text: input.article.text,
  };

  // One deadline for the whole brief. When it passes, everything still running
  // is aborted and the reader gets an error, never a partly built brief.
  const stop = new AbortController();
  const expired = new Promise<never>((_resolve, reject) => {
    stop.signal.addEventListener("abort", () => reject(timedOut()), { once: true });
  });
  const timer = setTimeout(() => stop.abort(), BRIEF_DEADLINE_MS);
  timer.unref?.();
  const orientationStop = new AbortController();
  const orientationSignal = AbortSignal.any([stop.signal, orientationStop.signal]);
  let orientation: Orientation | null = null;
  // getOrientation writes its cost before it settles, so once settled its cost is in the meter.
  let orientationSettled = false;
  const work = (async () => {
    onProgress({ type: "stage", stage: "retrieving" });
    void getOrientation(input.article?.text.slice(0, 2000) ?? input.topic, briefId, orientationSignal).then((result) => {
      orientationSettled = true;
      if (!result || orientationSignal.aborted) return;
      orientation = result;
      onProgress({ type: "orientation", orientation: result });
    });
    const coverage = await deps.retrieve(input.topic, supplied, stop.signal);
    onProgress({ type: "sources", sources: coverage.sources.map(toPublicSource), retrieval: coverage.retrieval });
    const { brief, stats } = await generateFromCoverage(coverage, { topic: input.topic, hasArticle: Boolean(supplied) }, onProgress, stop.signal, briefId, deps.attemptHooks);
    getTelemetry().tag({ attempt: stats.attempts });
    // Past the deadline the reader got an error: grading this brief as served would be wrong.
    if (!stop.signal.aborted) sendSignals(span, origin, brief, stats, {
      durationMs: Date.now() - started,
      deadlineMs: BRIEF_DEADLINE_MS,
      costUsd: cost.usd(),
      costComplete: orientationSettled,
    });
    return { ...brief, orientation };
  })();
  try {
    return await Promise.race([work, expired]);
  } finally {
    orientationStop.abort();
    clearTimeout(timer);
    // Every brief's spend, failed and timed-out ones included: a retry storm costs money without serving anyone.
    const spent = cost.usd();
    if (spent !== null && spent > 0) getMetrics().count(METRICS.costUsd, spent, { origin });
    cost.stop();
  }
}

/** Grades the brief on its own span, while that span is open. Telemetry is optional: this never throws into the brief. */
function sendSignals(span: SpanRef, origin: Origin, brief: SignalBrief & { retrieval: Array<{ provider: string; status: string }> }, stats: SignalStats, timings: SignalTimings): void {
  const retrieval = brief.retrieval;
  try {
    const signals = trustSignals(brief, stats, timings);
    getTelemetry().evaluate(span, signals);
    for (const c of alertCounts(signals, retrieval, NEWS_SEARCH_PROVIDER)) getMetrics().count(c.name, 1, { ...c.tags, origin });
  } catch {
    // No detail from the error: even reading its name could throw, and this must not.
    logger.warn("trust signals not sent");
  }
}

/**
 * Brief a fixed set of sources. Retrieval is the caller's business, so the
 * evaluation can replay stored sources through exactly the production path.
 */
export async function generateFromCoverage(
  coverage: Coverage,
  request: { topic: string; hasArticle: boolean },
  onProgress: OnProgress = () => {},
  signal: AbortSignal = NEVER,
  briefId = newBriefId(),
  hooks: AttemptHooks = {},
) {
  const userMessage = buildUserMessage(coverage.sources, request);

  let lastError: unknown;
  for (let attempt = 1; attempt <= MAX_GENERATION_ATTEMPTS; attempt++) {
    if (signal.aborted) throw timedOut();
    const attemptStarted = Date.now();
    try {
      onProgress({ type: "stage", stage: "writing" });
      const { brief, stats } = await generateOnce(coverage, userMessage, onProgress, signal, briefId, { topic: request.topic, attempt }, hooks);
      onProgress({ type: "stage", stage: "locating" });
      logger.info({ sources: coverage.sources.length, attempt, ...stats.usage, claimsKept: stats.claimsKept }, "brief generated");
      // The model's coordinates are a guess; the map shows only looked-up places.
      const pasted = coverage.sources.some((src) => src.kind === "article" && src.url === null);
      return { brief: await locate(brief, signal, pasted), stats: { ...stats, attempts: attempt } satisfies GenerationStats };
    } catch (err) {
      if (signal.aborted) throw timedOut();
      if (err instanceof AppError) {
        // A refusal (bad key, no credit) will be refused again; only a blip is worth a second try.
        const refused = classifyModelError(err.cause).kind === "refused";
        const quick = !refused && Date.now() - attemptStarted < QUICK_FAILURE_MS;
        if (!quick || attempt === MAX_GENERATION_ATTEMPTS) throw err;
      } else if (hooks.onInvalid) {
        try {
          hooks.onInvalid(attempt);
        } catch {
          // ignored, as for onRaw
        }
      }
      lastError = err;
    }
  }
  if (lastError instanceof AppError) throw lastError;
  throw new AppError(502, "MODEL_OUTPUT_INVALID", "The analysis came back incomplete. Please try again.", { cause: lastError });
}
