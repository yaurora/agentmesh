import assert from "node:assert/strict";
import { test } from "node:test";
import { serverHost } from "./host.mjs";
import { startNode } from "../../packages/mesh-core/dist/test/seam.js";

test("raw MCP targets the plugin socket only on unwrapped interactive opens", { skip: process.platform === "win32" }, async t => {
  const node = await startNode(t, "unix");
  const settings = { nodeDataDir: node.dataDir, nodePath: process.execPath, exposeRawMeshMcp: true };
  const host = await serverHost(t, node.dataDir, { settings });
  await t.waitFor(async () => assert.equal((await host.rpc("mesh.status")).ready, true));
  assert.deepEqual((await host.open()).mcpServers.agentmesh, {
    type: "stdio", command: process.execPath, args: ["mcp-stdio", "--data-dir", node.dataDir, "--auto-start=false"],
  });
  for (const fields of [{ wrap: ["/other"] }, { purpose: "history" }]) {
    const opened = await host.open(fields);
    assert.deepEqual(opened.mcpServers, {});
    assert.deepEqual(opened.wrap, fields.wrap);
  }
  assert.deepEqual((await host.open({}, { mcpServers: false })).mcpServers, {});
  const mcpServers = { agentmesh: { type: "stdio", command: "other" } };
  assert.deepEqual((await host.open({ mcpServers })).mcpServers, mcpServers);
  await host.update({ ...settings, nodeDataDir: node.dataDir + "-absent" });
  assert.deepEqual((await host.open()).mcpServers, {});
});

test("ADR-0010 settings migration drops the retired gateway wrap toggle", async t => {
  const node = await startNode(t, "tcp");
  const host = await serverHost(t, node.dataDir, { settings: { nodeTransport: "tcp", nodePort: node.server.address().port } });
  const { schema, version, migrate } = host.definition;
  assert.equal(version, 3);
  for (const from of [1, 2]) {
    const fields = { exposeRawMeshMcp: true, allowedProjectIds: ["proj-1"] };
    const migrated = await migrate({ ...fields, enableGatewayWrap: true }, from);
    assert.deepEqual(migrated, fields);
    assert.deepEqual(schema.parse(migrated), schema.parse(fields));
  }
  assert.equal(schema.safeParse({ enableGatewayWrap: false }).success, false);
  assert.equal(schema.safeParse({ nodePath: "agentmesh-node" }).success, false);
});
