import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { parse } from "yaml";
import { generateNodeConfig, diagnoseNode } from "../src/index.js";
import { startNode } from "./seam.js";

test("static config matches both loopback services and Doctor identifies live drift safely", async t => {
  const { dataDir, client, faults, requests } = await startNode(t, "tcp");
  const path = join(dataDir, "agentmesh-node.yaml");
  const config = { bridgePort: 6880, tokenPath: join(dataDir, "bridge.token"), mcpServiceName: "dev", a2aServiceName: "dev-chat" };
  const yaml = generateNodeConfig(config);
  const parsed = parse(yaml);
  assert.equal(parsed.version, "v1alpha1");
  assert.deepEqual(parsed.services, [
    { type: "mcp", name: "dev", target_url: "http://127.0.0.1:6880/mcp", target_auth_path: config.tokenPath },
    { type: "a2a", name: "dev-chat", target_url: "http://127.0.0.1:6880/a2a", target_auth_path: config.tokenPath },
  ]);
  assert.throws(() => generateNodeConfig({ ...config, a2aServiceName: "dev" }));
  await writeFile(path, yaml);
  const report = await diagnoseNode(client, config, path);
  assert.ok(report.every(check => check.ok));
  assert.deepEqual(requests.slice(0, 3), ["/healthz", "/readyz", "/mesh/identity"]);
  await writeFile(path, yaml.replace("6880/mcp", "6980/mcp").replace(config.tokenPath, "/wrong/bridge.token")
    .replace("http://127.0.0.1:6880/a2a", "http://secret@example.org"));
  faults.set("/readyz", { status: 503, body: "secret" });
  const drift = JSON.stringify(await diagnoseNode(client, config, path));
  assert.match(drift, /6980\/mcp/);
  assert.match(drift, /6880\/mcp/);
  assert.match(drift, /target_auth_path/);
  assert.match(drift, /readyz/);
  assert.doesNotMatch(drift, /secret/);
});
