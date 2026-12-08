import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { changes, ordered, readDefinitions, references, resolve, type Definition } from "./datadog-lib";

const root = join(import.meta.dirname, "../../ops/datadog");
const def = (kind: Definition["kind"], name: string, body: Record<string, unknown> = {}): Definition => ({ kind, file: `${name}.json`, name, body: { name, ...body } });

test("the definitions in ops/datadog read, and every reference is to something defined", () => {
  const defs = ordered(readDefinitions(root));
  assert.ok(defs.length > 5);
  const seen = new Set<string>();
  for (const d of defs) {
    for (const r of references(d)) assert.ok(seen.has(`${r.kind}:${r.name}`), `${d.file} comes before ${r.name}`);
    seen.add(`${d.kind}:${d.name}`);
  }
  assert.equal(defs.at(-1)!.kind, "dashboard");
});

test("orders a composite after the monitors it joins", () => {
  const composite = def("monitor", "both", { query: "{{monitor:a}} && {{monitor:b}}" });
  const names = ordered([composite, def("monitor", "a"), def("monitor", "b")]).map((d) => d.name);
  assert.deepEqual(names, ["a", "b", "both"]);
});

test("refuses a reference to nothing, a cycle and a repeated name", () => {
  assert.throws(() => ordered([def("monitor", "x", { query: "{{monitor:missing}}" })]), /not defined/);
  assert.throws(() => ordered([def("monitor", "a", { query: "{{monitor:b}}" }), def("monitor", "b", { query: "{{monitor:a}}" })]), /cycle/);
  assert.throws(() => ordered([def("monitor", "a"), def("monitor", "a")]), /share a name/);
});

test("puts ids in place of references, and refuses an unknown one", () => {
  const ids = new Map([["monitor:a", "101"], ["slo:s", "abc"]]);
  assert.deepEqual(resolve({ query: "{{monitor:a}} && burn_rate(\"{{slo:s}}\")" }, ids), { query: "101 && burn_rate(\"abc\")" });
  assert.throws(() => resolve({ query: "{{monitor:z}}" }, ids), /no id yet/);
});

test("compares only what the file sets, ignoring what Datadog adds", () => {
  const wanted = { name: "m", query: "q", options: { thresholds: { critical: 1 } }, widgets: [{ definition: { title: "t" } }] };
  const live = { id: 5, created: "x", name: "m", query: "q", options: { thresholds: { critical: 1 }, silenced: {} }, widgets: [{ id: 9, definition: { title: "t" } }] };
  assert.deepEqual(changes(wanted, live), []);
  assert.deepEqual(changes({ ...wanted, query: "q2" }, live), ['query: "q" -> "q2"']);
  assert.deepEqual(changes(wanted, null), ["(new)"]);
});
