import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { startNode } from "../../packages/mesh-core/dist/test/seam.js";
import { serverHost, share } from "./host.mjs";

test("recommendations inspect the remote host's permitted runtime without dispatching or bypassing tool policy", async t => {
  const lead = await startNode(t, "tcp", "lead");
  lead.catalog.mcp = [{ peer_id: "builder", srv_name: "paseo" }];
  const worker = await startNode(t, "tcp", "builder");
  worker.catalog.mcp = [{ peer_id: "lead", srv_name: "paseo" }];
  const options = node => ({ nodeTransport: "tcp", nodePort: node.server.address().port, allowedProjectIds: ["repo"] });
  const grant = peerId => ({ peerId, projectId: "repo", repositoryId: "shared", mode: "portable" });
  const provider = await serverHost(t, worker.dataDir, {
    connections: [{ local: "builder", peerId: "lead", projects: ["repo"], phase: "accepted" }],
    settings: { ...options(worker), defaultProvider: "pi", recovery: [grant("lead"), grant("other")] },
    paseo: {
      providers: { async listModes(id) { return { modes: [{ id: id === "pi" ? "auto" : "default" }] }; }, async listAvailable() { return { providers: [
        { provider: "pi", available: true }, { provider: "codex", available: true },
      ] }; } },
      config: { async get() { return { config: {} }; } },
      projects: { async list() { return { projects: [{ projectId: "repo", projectRootPath: "/private", projectDisplayName: "Hidden name" }] }; } },
    },
  });
  const host = await serverHost(t, lead.dataDir, { connections: [{ local: "lead", peerId: "builder" }], settings: { ...options(lead), projectBindings: [{ id: "repo", teamId: "reviewers" }], recovery: [grant("builder")] }, paseo: {
    agents: { ref: id => ({ refresh: async () => ({ agent: { id, workspaceId: "workspace" } }) }) },
  } });
  for (const server of [host, provider]) await t.waitFor(async () => assert.ok((await server.rpc("mesh.status")).ready));
  lead.targets.set("/mesh/builder/mcp/paseo", { token: await readFile(provider.tokenFile, "utf8"), port: provider.bridgePort });
  const name = "mesh_recommend_workers";
  assert.ok(!(await host.open({}, { disabledTools: [name] })).tools.some(t => t.name === name));
  const tool = (await host.open()).tools.find(t => t.name === name);
  assert.ok(tool);
  const before = await host.execute(tool, { projectId: "repo" });
  assert.deepEqual(before.structuredContent.workers, []);
  await host.rpc("mesh.project-access", { local: "lead", projectId: "repo",
    edits: [{ peerId: "builder", before: "none", after: "run" }] });
  const result = await host.execute(tool, { projectId: "repo" });
  assert.equal(result.isError, false, result.text);
  assert.equal(result.structuredContent.excluded.length, 0);
  assert.deepEqual(result.structuredContent.workers.map(w => [w.peerId, w.provider]), [["builder", "pi"]]);
  assert.doesNotMatch(result.text, /private|Hidden name/);
  assert.deepEqual((await host.execute(tool, { projectId: "repo", provider: "codex" })).structuredContent.workers, []);
  const target = { peerId: "builder", service: "paseo" };
  const info = await host.rpc("mesh.worker", target);
  assert.deepEqual(info.allowlistedProjects, [{ projectId: "repo", name: "Hidden name" }]);
  assert.deepEqual(info.placement.providers, [{ id: "pi", freeSlots: 1 }]);
  assert.deepEqual(info.handoffs, [{ projectId: "repo", remote: "portable", local: "portable", matched: true }]);
  assert.doesNotMatch(JSON.stringify(info), /other|shared|private/);
  await assert.rejects(host.rpc("mesh.worker", { ...target, service: "unknown" }));
  const assignment = { ...target, title: "Review", role: "Reviewer", projectId: "repo", provider: "pi", requires: [] };
  const create = row => host.rpc("mesh.create-run", { title: "Delivery", lead: "local-agent", assignments: [row] });
  await assert.rejects(create({ ...assignment, projectId: "private" }));
  await assert.rejects(create({ ...assignment, provider: "codex" }));
  const team = await host.rpc("mesh.teams.save", { id: "reviewers", slug: "reviewers", name: "Reviewers",
    leadMemberId: "nova", members: [{ id: "nova", name: "Nova", role: "Reviewer", providerChoices: [{ provider: "pi" }] }] });
  const roster = { teamId: team.id, revision: team.revision, memberId: "nova" };
  await assert.rejects(create({ ...assignment, roster: { ...roster, revision: "stale" } }));
  const pinned = await create({ ...assignment, provider: undefined, roster });
  const scope = { baseCommit: "a".repeat(40), writes: ["src/auth"], contracts: ["contract:auth"] };
  const { id } = await create({ ...assignment, ...scope });
  const status = (await host.open()).tools.find(t => t.name === "mesh_run_status");
  const run = (await host.execute(status, { runId: id })).structuredContent;
  const selected = (await host.execute(status, { runId: pinned.id })).structuredContent;
  assert.equal(selected.members[0].provider, "pi");
  assert.equal(selected.members[0].rosterId, "nova");
  assert.equal(selected.team.name, "Reviewers");
  assert.equal(run.tasks[0].state, "ready");
  for (const [key, value] of Object.entries(scope)) assert.deepEqual(run.tasks[0][key], value);
  assert.equal(run.tasks[0].attempts.length, 0);
  await assert.rejects(host.rpc("mesh.start-assignment", { runId: id, taskId: "task-0", revision: 2, prompt: "Review" }));
  const request = { serviceName: "paseo", projectId: "repo", provider: "pi" };
  const calls = lead.requests.length;
  assert.deepEqual((await host.rpc("mesh.match-workers", request)).workers, []);
  assert.ok(!lead.requests.slice(calls).includes("/mesh/builder/mcp/paseo"));
  worker.targets.set("/mesh/lead/mcp/paseo", { token: await readFile(host.tokenFile, "utf8"), port: host.bridgePort });
  const check = { local: "lead", ...target, action: "check" };
  assert.equal((await host.rpc("mesh.trust", check)).state, "trusted");
  const matches = await host.rpc("mesh.match-workers", request);
  assert.deepEqual(matches.workers, [{ peerId: "builder", provider: "pi", freeSlots: 1 }]);
  assert.deepEqual((await host.rpc("mesh.match-workers", { ...request, tools: ["swift"] })).workers, []);
  lead.faults.set("/mesh/builder/mcp/paseo", { status: 403 });
  assert.deepEqual(await host.rpc("mesh.worker", target), { denied: true });
  assert.deepEqual((await host.rpc("mesh.match-workers", request)).excluded, [{ peerId: "builder", reason: "FORBIDDEN" }]);
  await assert.rejects(create(assignment));
  for (const [status, reason] of [[403, "FORBIDDEN"], [401, "UNAUTHORIZED"]]) {
    lead.faults.set("/mesh/builder/mcp/paseo", { status });
    const inspection = await host.execute(tool, request);
    assert.deepEqual(inspection.structuredContent.workers, []);
    const [excluded] = inspection.structuredContent.excluded;
    assert.equal(excluded.peerId, "builder");
    assert.equal(excluded.reason, reason);
    assert.match(excluded.guidance, /inspection.*mcp:\/\/paseo/i);
    assert.match(excluded.guidance, status === 403 ? /policy/i : /credentials/i);
    assert.doesNotMatch(inspection.text, /offline|mode both|public mode|Hidden name|Bearer/i);
    assert.deepEqual(JSON.parse(inspection.text), inspection.structuredContent);
  }
  lead.faults.delete("/mesh/builder/mcp/paseo");
  await share(provider, "builder", "lead", []);
  await provider.update({ ...options(worker), recovery: [grant("lead")] });
  await t.waitFor(async () => assert.ok((await provider.rpc("mesh.status")).ready));
  const revoked = await host.rpc("mesh.worker", target);
  assert.deepEqual(revoked.allowlistedProjects, []);
  assert.deepEqual(revoked.handoffs, []);
  assert.doesNotMatch(JSON.stringify(revoked), /Hidden name|repo/);
  await assert.rejects(create(assignment));
  assert.deepEqual((await host.rpc("mesh.match-workers", request)).workers, []);
  lead.catalog.mcp = [];
  await assert.rejects(host.rpc("mesh.worker", target));
  lead.faults.set("/readyz", { status: 503 });
  assert.equal((await host.execute(tool, { projectId: "repo" })).isError, true);
});
