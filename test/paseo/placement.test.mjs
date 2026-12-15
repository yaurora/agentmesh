import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { startNode } from "../../packages/mesh-core/dist/test/seam.js";
import { serverHost } from "./host.mjs";

test("recommendations inspect the remote host's permitted runtime without dispatching or bypassing tool policy", async t => {
  const lead = await startNode(t, "tcp", "lead");
  lead.catalog.mcp = [{ peer_id: "builder", srv_name: "paseo" }];
  const worker = await startNode(t, "tcp", "builder");
  const options = node => ({ nodeTransport: "tcp", nodePort: node.server.address().port, allowedProjectIds: ["repo"] });
  const provider = await serverHost(t, worker.dataDir, {
    settings: { ...options(worker), defaultProvider: "pi" },
    paseo: {
      providers: { async listAvailable() { return { providers: [
        { provider: "pi", available: true }, { provider: "codex", available: true },
      ] }; } },
      config: { async get() { return { config: {} }; } },
      projects: { async list() { return { projects: [{ projectId: "repo", projectRootPath: "/private", projectDisplayName: "Hidden name" }] }; } },
    },
  });
  const host = await serverHost(t, lead.dataDir, { settings: options(lead) });
  for (const server of [host, provider]) await t.waitFor(async () => assert.ok((await server.rpc("mesh.status")).ready));
  lead.targets.set("/mesh/builder/mcp/paseo", { token: await readFile(provider.tokenFile, "utf8"), port: provider.bridgePort });
  const name = "mesh_recommend_workers";
  assert.ok(!(await host.open({}, { disabledTools: [name] })).tools.some(t => t.name === name));
  const tool = (await host.open()).tools.find(t => t.name === name);
  assert.ok(tool);
  const result = await host.execute(tool, { projectId: "repo" });
  assert.equal(result.isError, false, result.text);
  assert.deepEqual(result.structuredContent.workers.map(w => [w.peerId, w.provider]), [["builder", "pi"]]);
  assert.doesNotMatch(result.text, /private|Hidden name/);
  assert.deepEqual((await host.execute(tool, { projectId: "repo", provider: "codex" })).structuredContent.workers, []);
  lead.faults.set("/readyz", { status: 503 });
  assert.equal((await host.execute(tool, { projectId: "repo" })).isError, true);
});
