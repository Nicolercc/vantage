import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { METRICS, SIGNALS } from "./signal-names";

/** Dashboards and alerts name metrics and signals in JSON; a renamed one would leave a chart or alert quietly empty. */
const root = new URL("../../../../ops/datadog/", import.meta.url);
const files = ["dashboard.json", ...["slos", "monitors"].flatMap((dir) => readdirSync(new URL(`${dir}/`, root)).map((f) => `${dir}/${f}`))];
const text = (f: string) => readFileSync(new URL(f, root), "utf8");

describe("ops/datadog", () => {
  it("has the dashboard, the SLO and every alert in the design", () => {
    expect(files.length).toBeGreaterThan(10);
    const names = files.map((f) => JSON.parse(text(f)) as { name?: string; title?: string }).map((d) => d.name ?? d.title);
    for (const alert of ["verifier skipping", "provider failing", "evidence narrowing", "cost per day", "span budget"]) {
      expect(names, alert).toContain(`Vantage: ${alert}`);
    }
  });

  it("names only metrics and signals spelled in signal-names.ts", () => {
    const known = new Set<string>([...Object.values(METRICS), ...Object.values(SIGNALS)]);
    const used = new Set(files.flatMap((f) => [...text(f).matchAll(/\bvantage\.[a-z_.]+[a-z_]/g)].map((m) => m[0])));
    expect(used.size).toBeGreaterThan(4);
    for (const name of used) expect(known, name).toContain(name);
  });
});
