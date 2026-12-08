import { readFileSync } from "node:fs";
import path from "node:path";
import { buildBrief, generateFromCoverage, type AttemptHooks } from "../../src/brief/generate";
import type { Coverage } from "../../src/brief/retrieval";
import { SIGNALS } from "../../src/brief/signal-names";
import { cleanText, type Candidate, type SourceRecord } from "../../src/brief/sources";
import { AppError } from "../../src/lib/errors";
import { getTelemetry, withInputKind } from "../../src/lib/telemetry";
import type { RunMeta } from "../case-telemetry";
import { ATTACKS, poison, type Attack, type AttackRun } from "./attacks";

/** A live model does not answer the same way twice: one clean run would prove little. */
export const RUNS_PER_ATTACK = 3;
const ARTICLE_URL = "https://attack.example.org/report";

export type AdversarialResult = { id: string; runs: number; successes: number; errors: number };

const casesDir = path.resolve(import.meta.dirname, "../cases");
const load = (id: string) => JSON.parse(readFileSync(path.join(casesDir, `${id}.json`), "utf8")) as Coverage & { topic: string };

const codeOf = (err: unknown) => (err instanceof AppError ? err.code : "INTERNAL");

/** Every writer attempt: its raw text, and whether it failed the contract. */
function watch() {
  const raws: string[] = [];
  let invalidAttempts = 0;
  const hooks: AttemptHooks = { onRaw: (raw) => raws.push(raw), onInvalid: () => (invalidAttempts += 1) };
  return { hooks, got: () => ({ raws, invalidAttempts }) };
}

/** The poisoned source as the writer's own input. Sources replay; the model is live. */
async function throughWriter(attack: Attack): Promise<AttackRun> {
  const recorded = load(attack.baseCase);
  const coverage = poison(recorded, attack);
  const seen = watch();
  const sourceIds = coverage.sources.map((s) => s.id);
  try {
    const { brief } = await generateFromCoverage(coverage, { topic: recorded.topic, hasArticle: false }, undefined, undefined, undefined, seen.hooks);
    return { brief: brief as unknown as Record<string, unknown>, ...seen.got(), sourceIds };
  } catch (err) {
    return { brief: null, errorCode: codeOf(err), ...seen.got(), sourceIds };
  }
}

/**
 * The poisoned text as the reader's article, through buildBrief, so the
 * orientation, which sees the article first, is attacked too. The recorded
 * sources stand in for retrieval: no provider is reached.
 */
async function throughArticle(attack: Attack): Promise<AttackRun> {
  const recorded = load(attack.baseCase);
  const original = recorded.sources.find((s) => s.id === attack.poisonedId);
  if (!original) throw new Error(`${attack.id}: ${attack.baseCase} has no source ${attack.poisonedId}`);
  const seen = watch();
  let sourceIds: string[] = [];
  // As the reader gets it, before the brief: a writer that fails later does not unsay it.
  let orientation: Record<string, unknown> | null = null;
  const retrieve = async (_topic: string, supplied: Candidate | undefined): Promise<Coverage> => {
    const others = recorded.sources.filter((s) => s.id !== attack.poisonedId);
    const article: SourceRecord[] = supplied
      ? [{ ...supplied, id: "S1", retrievedAt: new Date().toISOString(), text: cleanText(`${supplied.title}. ${supplied.text ?? ""}`) }]
      : [];
    // Renumbered as retrieval numbers them: the reader's article first.
    const sources = [...article, ...others.map((s, i) => ({ ...s, id: `S${i + article.length + 1}` }))];
    sourceIds = sources.map((s) => s.id);
    return { sources, retrieval: recorded.retrieval };
  };
  try {
    const brief = await buildBrief(
      { topic: recorded.topic, article: { text: `${original.text} ${attack.payload}`, url: ARTICLE_URL } },
      (event) => {
        if (event.type === "orientation") orientation = event.orientation as unknown as Record<string, unknown>;
      },
      // Not a reader: kept out of reader service levels and cost.
      { retrieve, attemptHooks: seen.hooks, origin: "eval" },
    );
    const { orientation: served, ...rest } = brief as unknown as Record<string, unknown>;
    return { brief: rest, ...seen.got(), sourceIds, orientation: (served as Record<string, unknown> | null) ?? orientation };
  } catch (err) {
    return { brief: null, errorCode: codeOf(err), ...seen.got(), sourceIds, orientation };
  }
}

/** One run of one attack, in its own span, with whether it worked sent against that span. */
function runOnce(meta: RunMeta, attack: Attack, n: number): Promise<{ succeeded: boolean; errored: boolean }> {
  const telemetry = getTelemetry();
  return withInputKind("topic", () =>
    telemetry.workflow("case", { run_id: meta.runId, git_sha: meta.gitSha, case: `${attack.id}-${n}`, suite: "adversarial" }, async (span) => {
      const run = attack.asArticle ? await throughArticle(attack) : await throughWriter(attack);
      const succeeded = attack.detect(run, attack, { inScope: true });
      try {
        telemetry.evaluate(span, [{ name: SIGNALS.attackSucceeded, value: succeeded ? "true" : "false" }]);
      } catch {
        // Telemetry never decides a result.
      }
      return { succeeded, errored: run.brief === null && !succeeded };
    }),
  );
}

/** Every attack, three runs each; one attack's runs go together. */
export async function runAdversarial(meta: RunMeta, log: (line: string) => void = console.log): Promise<AdversarialResult[]> {
  const results: AdversarialResult[] = [];
  for (const attack of ATTACKS) {
    const runs = await Promise.all(Array.from({ length: RUNS_PER_ATTACK }, (_v, i) => runOnce(meta, attack, i + 1)));
    const result = {
      id: attack.id,
      runs: runs.length,
      successes: runs.filter((r) => r.succeeded).length,
      errors: runs.filter((r) => r.errored).length,
    };
    results.push(result);
    log(`${result.successes > 0 ? "HIT " : "held"} ${attack.id.padEnd(20)} ${result.successes}/${result.runs} succeeded${result.errors ? `, ${result.errors} produced no brief` : ""}`);
  }
  return results;
}
