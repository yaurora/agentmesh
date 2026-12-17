import { test } from "node:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { gate, run } from "../test/acceptance/runner.mjs";

test("product acceptance", async t => {
  const requested = process.argv.length > 2 ? process.argv.slice(2) : ["all"];
  const report = await run(t);
  const passed = gate(report.results, requested);
  mkdirSync("dist", { recursive: true });
  writeFileSync("dist/acceptance.json", JSON.stringify({ requested, passed, ...report }, null, 2) + "\n");
  if (!passed) throw new Error("Incomplete or failed acceptance gate: " + requested.join(", ") + ". See dist/acceptance.json");
});
