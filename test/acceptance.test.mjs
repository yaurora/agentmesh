import assert from "node:assert/strict";
import { test } from "node:test";
import { pulseMeshBinding } from "./acceptance/pulse-mesh.mjs";
import { gate, observe, run, scenarios } from "./acceptance/runner.mjs";

test("PL-02 binds every simulated discovery example, not live platform evidence", async t => {
  const { results, build } = await run(t);
  assert.match(build.sha256, /^[0-9a-f]{64}$/);
  assert.equal(new Set(results.map(row => row.criterion)).size, 58);
  const scope = ["PL-02:core", "PL-02:paseo"];
  const simulated = results.filter(row => row.criterion === "PL-02" && row.mode === "simulated");
  assert.equal(simulated.length, 15);
  assert.ok(gate(results, scope), JSON.stringify(simulated.filter(row => row.status !== "passed")));
  assert.equal(gate(results, ["PL-02"]), false);
  assert.equal(gate(results, ["all"]), false);
  assert.equal(gate(results, ["missing"]), false);
  assert.equal(gate(simulated.slice(1), scope), false);
  for (const status of ["stale", "blocked", "failed", "skipped", "untested"]) {
    assert.equal(gate([{ ...simulated[0], status }, ...simulated.slice(1)], scope), false);
  }
});

test("a changed step, missing observation, unmet prerequisite and failing assertion are distinct", async t => {
  const row = scenarios().find(row => row.criterion === "PL-02" && row.environment === "core");
  assert.deepEqual(await observe(t, { ...row, steps: [...row.steps, "Outcome: an extra requirement"] }),
    { status: "untested", reason: "undefined binding" });
  assert.equal((await observe(t, row, () => () => undefined)).status, "untested");
  assert.equal((await observe(t, row, () => () => { throw Object.assign(new Error(), { code: "EPERM" }); })).status, "blocked");
  const failure = await observe(t, row, () => () => assert.equal("unexpected secret", "expected"));
  assert.deepEqual(failure, { status: "failed", reason: "assertion failed" });
});

test("Pulse Mesh covers the active criteria and binds only exact SDK scenarios", () => {
  const ui = scenarios().filter(row => row.criterion.startsWith("UI-"));
  const ids = ["UI-01", "UI-02", "UI-05", "UI-06", "UI-07", "UI-08", "UI-09"];
  assert.deepEqual([...new Set(ui.map(row => row.criterion))].sort(), ids);
  assert.deepEqual([...new Set(ui.filter(row => row.environment === "visual").map(row => row.criterion))].sort(), ids);
  assert.equal(ui.filter(row => row.environment === "paseo").length, 9);
  for (const row of ui) {
    if (row.environment === "visual") assert.equal(pulseMeshBinding(row), undefined);
    else assert.equal(typeof pulseMeshBinding(row), "function", row.scenario);
    assert.equal(pulseMeshBinding({ ...row, steps: [...row.steps, "Outcome: additional behavior"] }), undefined);
  }
});
