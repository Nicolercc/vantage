import { afterEach, describe, expect, it } from "vitest";
import { graderSignals, replaySignals, traceCase, type GradedCase } from "../../eval/case-telemetry";
import { resetTelemetry, setTelemetry } from "../lib/telemetry";
import { RecordingTelemetry } from "../test/recording-telemetry";
import { SIGNALS } from "./signal-names";

const meta = { runId: "run-1", gitSha: "abc1234", suite: "recorded" };
const graded = (supported: number, over: Partial<GradedCase> = {}): GradedCase => ({
  ok: true,
  graded: true,
  scope: { correct: true },
  judged: { supported, partly: 0, unsupported: 0 },
  expected: { total: 4, conveyed: 3 },
  ...over,
});
const asMap = (signals: ReturnType<typeof graderSignals>) => Object.fromEntries(signals.map((s) => [s.name, s.value]));

afterEach(() => resetTelemetry());

describe("evaluation cases in Datadog", () => {
  it("send each verdict against its own case, with cases running together", async () => {
    const telemetry = new RecordingTelemetry();
    setTelemetry(telemetry);
    const slow = (n: number, ms: number) => traceCase(meta, `case-${n}`, () => new Promise<{ result: GradedCase; trust: [] }>((r) => setTimeout(() => r({ result: graded(n), trust: [] }), ms)));
    await Promise.all([slow(1, 20), slow(2, 0), slow(3, 10)]);

    expect(telemetry.roots).toHaveLength(3);
    expect(telemetry.evaluations).toHaveLength(3);
    for (const root of telemetry.roots) {
      expect(root).toMatchObject({ name: "case", kind: "workflow", tags: { run_id: "run-1", git_sha: "abc1234", suite: "recorded", input_kind: "topic" } });
      const verdict = telemetry.evaluations.find((e) => e.target.id === root.id)!;
      // case-N was graded with N supported claims.
      expect(asMap(verdict.signals)[SIGNALS.graderFullySupported]).toBe(Number(String(root.tags.case).slice(5)));
    }
  });

  it("send no grade for a case that failed, and no claim text ever", () => {
    const failed = asMap(graderSignals(graded(0, { ok: false, scope: { correct: false } })));
    expect(failed).toEqual({ [SIGNALS.caseOk]: "false", [SIGNALS.scopeCorrect]: "false" });
    // Out of scope, so never graded: no zeros that read as a grade.
    expect(asMap(graderSignals(graded(0, { graded: false })))).not.toHaveProperty(SIGNALS.graderFullySupported);
    const ok = graderSignals({ ...graded(2), failures: [{ claim: "Exactly 48213 people fled." }] } as GradedCase);
    expect(asMap(ok)[SIGNALS.graderFactsConveyed]).toBe(0.75);
    expect(JSON.stringify(ok)).not.toContain("48213");
  });

  it("send the brief's own trust signals too, but none that only mean something online", async () => {
    const telemetry = new RecordingTelemetry();
    setTelemetry(telemetry);
    const brief = {
      keyFacts: [{ evidence: [{ sourceId: "S1" }] }],
      coverage: { agreements: [], differences: [] },
      verification: { status: "verified" as const, checked: 1, corrected: 0 },
      sources: [{ id: "S1", publisher: "BBC News", country: "United Kingdom" }],
      retrieval: [{ status: "ok" }],
    };
    const trust = replaySignals(brief, { claimsProposed: 1, claimsKept: 1, dropped: [], rejected: [] });
    await traceCase(meta, "c", async () => ({ result: graded(1), trust }));
    const sent = asMap(telemetry.evaluations[0]!.signals);
    expect(sent[SIGNALS.verificationStatus]).toBe("verified");
    expect(sent[SIGNALS.graderFullySupported]).toBe(1);
    for (const name of [SIGNALS.deadlineUsed, SIGNALS.costUsd, SIGNALS.costComplete]) expect(sent).not.toHaveProperty(name);
  });

  it("never let a failed send change the case", async () => {
    const telemetry = new RecordingTelemetry();
    telemetry.evaluate = () => {
      throw new Error("broken");
    };
    setTelemetry(telemetry);
    await expect(traceCase(meta, "c", async () => ({ result: graded(1), trust: [] }))).resolves.toMatchObject({ ok: true });
  });
});
