import { generateMessages } from "@cucumber/gherkin";
import { IdGenerator, SourceMediaType } from "@cucumber/messages";
import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { artifactDigest, sourceRevision } from "../../scripts/paseo-build.mjs";
import { pulseMeshBinding } from "./pulse-mesh.mjs";
import { discoveryBinding } from "./discovery.mjs";

const directory = "docs/specs/bdd";
const environments = new Set(["core", "paseo", "desktop", "phone", "platform", "visual", "nat", "external", "pairing", "three-host"]);

export function scenarios() {
  const cases = [];
  for (const file of readdirSync(directory).filter(f => f.endsWith(".feature")).sort()) {
    const uri = directory + "/" + file;
    const messages = generateMessages(readFileSync(uri, "utf8"), uri, SourceMediaType.TEXT_X_CUCUMBER_GHERKIN_PLAIN,
      { newId: IdGenerator.incrementing(), includePickles: true, includeGherkinDocument: true });
    const rows = new Map();
    for (const { parseError, gherkinDocument, pickle } of messages) {
      if (parseError) throw new Error(uri + ": " + parseError.message);
      for (const child of gherkinDocument?.feature.children ?? []) {
        for (const { tableHeader, tableBody } of child.scenario?.examples ?? []) {
          for (const row of tableBody) {
            rows.set(row.id, Object.fromEntries(row.cells.map((cell, i) => [tableHeader.cells[i].value, cell.value])));
          }
        }
      }
      if (!pickle) continue;
      const tags = pickle.tags.map(tag => tag.name.slice(1));
      const criteria = tags.filter(tag => /^(PL|HF|TM|CT|OP|SD|RL|UI)-\d\d$/.test(tag));
      const targets = tags.filter(tag => environments.has(tag));
      if (!targets.length && tags.includes("deferred")) targets.push("deferred");
      if (!criteria.length || !targets.length) throw new Error("Missing criterion or environment: " + pickle.name);
      const example = rows.get(pickle.astNodeIds[1]) ?? {};
      const steps = pickle.steps.map(s => s.type + ": " + s.text + (s.argument ? JSON.stringify(s.argument) : ""));
      for (const criterion of criteria) for (const environment of targets) {
        cases.push({ criterion, scenario: pickle.name, example, environment, steps, source: uri + ":" + pickle.location.line });
      }
    }
  }
  return cases;
}

function identity() {
  const hash = createHash("sha256");
  for (const path of ["packages/mesh-core/dist", "packages/paseo-plugin", "test/acceptance", directory]) {
    hash.update(artifactDigest(path));
  }
  for (const file of ["scripts/acceptance.mjs", "test/paseo/host.mjs", "test/paseo/client-host.mjs", "package-lock.json"]) {
    hash.update(readFileSync(file));
  }
  return { revision: sourceRevision(), sha256: hash.digest("hex") };
}

export async function observe(t, scenario, bind = row => discoveryBinding(row) ?? pulseMeshBinding(row)) {
  const execute = bind(scenario);
  if (!execute) return { status: "untested", reason: "undefined binding" };
  try {
    const observation = await execute(t);
    return observation ? { status: "passed", observation } : { status: "untested", reason: "missing observation" };
  } catch (error) {
    if (["EACCES", "EADDRINUSE", "EPERM"].includes(error.code)) return { status: "blocked", reason: error.code };
    // Do not put fixture paths, payloads or assertion operands in shareable evidence.
    return { status: "failed", reason: error.code === "ERR_ASSERTION" ? "assertion failed" : "execution error" };
  }
}

export async function run(t) {
  const build = identity();
  const results = [];
  for (const { steps, ...row } of scenarios()) {
    const evidence = await observe(t, { ...row, steps });
    const mode = row.environment === "deferred" ? "deferred"
      : ["core", "paseo"].includes(row.environment) ? "simulated" : "live";
    results.push({ ...row, ...evidence, mode });
  }
  const current = identity();
  if (current.sha256 !== build.sha256 || current.revision !== build.revision) {
    for (const row of results) if (row.status === "passed") row.status = "stale";
  }
  return { build, date: new Date().toISOString(), platform: process.platform, node: process.version,
    sdk: JSON.parse(readFileSync("node_modules/@getpaseo/plugin/package.json")).version, results };
}

// A selector must match at least one result. No implicit exclusion of pending evidence.
export function gate(results, selectors) {
  const expected = scenarios();
  const key = row => JSON.stringify([row.source, row.criterion, row.scenario, row.example, row.environment]);
  const byCase = new Map(results.map(row => [key(row), row]));
  return byCase.size === results.length && selectors.length > 0 && selectors.every(selector => {
    const selected = expected.filter(row => selector === "all" || selector === row.criterion ||
      selector === row.criterion + ":" + row.environment);
    return selected.length > 0 && selected.every(row => {
      const result = byCase.get(key(row));
      return result?.status === "passed" && result.observation;
    });
  });
}
