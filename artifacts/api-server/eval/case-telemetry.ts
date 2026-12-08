import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { SIGNALS } from "../src/brief/signal-names";
import { getTelemetry, withInputKind, type TrustSignal } from "../src/lib/telemetry";
import { trustSignals, type SignalBrief, type SignalStats } from "../src/brief/signals";

/**
 * The evaluation's runs in Datadog: one `case` span per case, open through
 * grading, with the grader's verdicts sent against that span. With telemetry
 * off every call here does nothing, so the run behaves exactly as before.
 */
export type RunMeta = { runId: string; gitSha: string; suite: string };

/** Short git sha, or "unknown" outside a checkout. */
export function runMeta(suite: string): RunMeta {
  let gitSha = "unknown";
  try {
    gitSha = execFileSync("git", ["rev-parse", "--short", "HEAD"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim() || "unknown";
  } catch {
    // Not a checkout, or no git: the run still goes ahead.
  }
  return { runId: randomUUID(), gitSha, suite };
}

/** What a finished case says, as signals. Counts only: claim text and the grader's reasons stay in the report. */
export type GradedCase = {
  ok: boolean;
  /** Whether the grader ran: it does not for out-of-scope cases or a brief that wrongly said out of scope. */
  graded: boolean;
  scope: { correct: boolean };
  judged: { supported: number; partly: number; unsupported: number };
  expected: { total: number; conveyed: number };
};

export function graderSignals(r: GradedCase): TrustSignal[] {
  const signals: TrustSignal[] = [
    { name: SIGNALS.caseOk, value: r.ok ? "true" : "false" },
    { name: SIGNALS.scopeCorrect, value: r.scope.correct ? "true" : "false" },
  ];
  // A case the grader never saw has no grade: zeros would read as one.
  if (!r.ok || !r.graded) return signals;
  signals.push(
    { name: SIGNALS.graderFullySupported, value: r.judged.supported },
    { name: SIGNALS.graderPartly, value: r.judged.partly },
    { name: SIGNALS.graderUnsupported, value: r.judged.unsupported },
  );
  if (r.expected.total > 0) signals.push({ name: SIGNALS.graderFactsConveyed, value: r.expected.conveyed / r.expected.total });
  return signals;
}

/** Not comparable offline: the replay has no deadline of its own and its cost is not metered. */
const ONLINE_ONLY = new Set<string>([SIGNALS.deadlineUsed, SIGNALS.costUsd, SIGNALS.costComplete]);

/** The production trust signals for a replayed brief, under the same names, so offline and online line up. */
export function replaySignals(brief: SignalBrief, stats: SignalStats): TrustSignal[] {
  const timings = { durationMs: 0, deadlineMs: 0, costUsd: null, costComplete: false };
  return trustSignals(brief, stats, timings).filter((s) => !ONLINE_ONLY.has(s.name));
}

/**
 * Runs one case inside its own span, grading included, then sends its
 * verdicts against that span, with the brief's own trust signals when there is one.
 */
export function traceCase<R extends GradedCase>(meta: RunMeta, caseId: string, fn: () => Promise<{ result: R; trust: TrustSignal[] }>): Promise<R> {
  const telemetry = getTelemetry();
  return withInputKind("topic", () =>
    telemetry.workflow("case", { run_id: meta.runId, git_sha: meta.gitSha, case: caseId, suite: meta.suite }, async (span) => {
      const { result, trust } = await fn();
      // Telemetry never decides a case: a failure to send is ignored.
      try {
        telemetry.evaluate(span, [...trust, ...graderSignals(result)]);
      } catch {
        // ignored
      }
      return result;
    }),
  );
}
