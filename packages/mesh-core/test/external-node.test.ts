import assert from "node:assert/strict";
import { chmod, link, mkdir, mkdtemp, readFile, readdir, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { stringify } from "yaml";
import { diagnoseExternalNodeBinding, externalNodeBindingStatus, MeshError, requireExternalNodeBinding, restoreLegacyBridgeToken } from "../src/index.js";

const unix = { skip: process.platform === "win32" };

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "mesh-binding-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const dir = join(root, "node");
  await mkdir(dir, { mode: 0o700 });
  const config = { bridgePort: 7123, tokenPath: join(root, "bridge.token"), mcpServiceName: "paseo", a2aServiceName: "chat" };
  const mcp = { type: "mcp", name: "paseo", target_url: "http://127.0.0.1:7123/mcp", target_auth_path: config.tokenPath };
  const db = join(dir, "agent.db"), yaml = join(dir, "agentmesh-node.yaml");
  const save = (services: unknown[]) => writeFile(yaml, stringify({ version: "v1alpha1", services }), { mode: 0o600 });
  await save([mcp]);
  await writeFile(db, "unchanged", { mode: 0o600 });
  await writeFile(config.tokenPath, "d".repeat(64), { mode: 0o600 });
  const verify = () => requireExternalNodeBinding(dir, config);
  const deny = () => assert.rejects(verify(), error => error instanceof MeshError &&
    !error.message.includes(root) && !error.message.includes("canary") && !error.message.includes("127.0.0.1"));
  return { dir, config, mcp, db, yaml, save, verify, deny };
}

test("external binding verifies the exact static MCP route without creating a token or opening a socket", unix, async t => {
  const { dir, config, db, verify, deny } = await fixture(t);
  await verify();
  assert.deepEqual((await readdir(dir)).sort(), ["agent.db", "agentmesh-node.yaml"]);
  assert.equal(await readFile(db, "utf8"), "unchanged");
  for (const value of ["", "canary", "D".repeat(64), "a".repeat(64) + "\n"]) {
    await writeFile(config.tokenPath, value);
    await deny();
    assert.equal(await readFile(config.tokenPath, "utf8"), value);
  }
  await rm(config.tokenPath);
  await deny();
  await assert.rejects(readFile(config.tokenPath), { code: "ENOENT" });
});

test("only a missing local token on the restricted follower can be restored, never an existing file", unix, async t => {
  const { dir, config, yaml, mcp, deny, verify } = await fixture(t);
  const restore = () => restoreLegacyBridgeToken(dir, config, new AbortController().signal);
  await rm(config.tokenPath);
  await assert.rejects(restore(), MeshError);
  await writeFile(yaml, stringify({ version: "v1alpha1", services: [mcp], labels: {}, attenuation: { policies: ["fixture"] } }));
  assert.equal(await externalNodeBindingStatus(dir, config), "missing-token");
  await deny();
  await assert.rejects(readFile(config.tokenPath), { code: "ENOENT" });
  await restore();
  await verify();
  for (const content of ["", "canary", "a".repeat(64)]) {
    await writeFile(config.tokenPath, content);
    await assert.rejects(restore(), MeshError);
    assert.equal(await readFile(config.tokenPath, "utf8"), content);
  }
});

test("external binding rejects ambiguous YAML, conflicting services and mismatched routes", unix, async t => {
  const { yaml, mcp, save, deny } = await fixture(t);
  for (const rows of [[], [mcp, mcp], [mcp, { ...mcp, type: "a2a" }], [mcp, { ...mcp, name: "alias" }],
    [{ ...mcp, command: ["canary"] }], [{ ...mcp, name: "other" }], [{ ...mcp, type: "a2a" }],
    [{ ...mcp, target_url: "http://127.0.0.1:8000/mcp" }], [{ ...mcp, target_auth_path: "/canary" }]]) {
    await save(rows);
    await deny();
  }
  const valid = stringify({ version: "v1alpha1", services: [mcp] });
  for (const invalid of [valid.replace("v1alpha1", "v2"), stringify({ services: [mcp] }),
    "version: v1alpha1\n" + valid, "canary: [", valid + "#".repeat(1_048_576)]) {
    await writeFile(yaml, invalid);
    await deny();
  }
});

test("external binding rejects unsafe modes, symlinks and hard-linked files", unix, async t => {
  const { dir, config, db, yaml, deny, verify } = await fixture(t);
  for (const path of [dir, db, yaml, config.tokenPath]) {
    await chmod(path, path === dir ? 0o755 : 0o644);
    await deny();
    await chmod(path, path === dir ? 0o700 : 0o600);
    await rename(path, path + ".real");
    await symlink(path + ".real", path);
    await deny();
    await rm(path);
    await rename(path + ".real", path);
    if (path !== dir) {
      await link(path, path + ".alias");
      await deny();
      await rm(path + ".alias");
    }
  }
  await verify();
});

test("diagnoseExternalNodeBinding pinpoints each failing check without leaking private details", unix, async t => {
  const { dir, config, db, yaml, mcp, save } = await fixture(t);
  const root = config.tokenPath.slice(0, -"/bridge.token".length);
  const inspect = async () => {
    const result = await diagnoseExternalNodeBinding(dir, config);
    const wire = JSON.stringify(result);
    assert.ok(!wire.includes(root) && !/canary|127\.0\.0\.1|7123/i.test(wire), wire);
    return result;
  };
  const failed = (result: Awaited<ReturnType<typeof inspect>>, name: string, pattern: RegExp) => {
    assert.equal(result.status, "unverified");
    const row = result.checks.find(c => c.check === name);
    assert.equal(row?.ok, false);
    assert.match(row!.detail, pattern);
  };

  assert.equal((await inspect()).status, "verified");

  await chmod(dir, 0o755);
  failed(await inspect(), "Profile directory", /0700/);
  await chmod(dir, 0o700);

  await chmod(root, 0o775);
  failed(await inspect(), "Plugin directory", /group or world write/);
  await chmod(root, 0o700);

  await chmod(db, 0o644);
  failed(await inspect(), "Node identity database", /0600/);
  await chmod(db, 0o600);
  await rename(db, db + ".real");
  await symlink(db + ".real", db);
  failed(await inspect(), "Node identity database", /symlinks/);
  await rm(db);
  await rename(db + ".real", db);

  await writeFile(yaml, "canary: [", { mode: 0o600 });
  failed(await inspect(), "Node config binding", /valid v1alpha1 YAML/);
  await save([{ ...mcp, command: ["canary"] }]);
  failed(await inspect(), "Node config binding", /disallowed command, env, or ingress/);
  await save([{ ...mcp, target_url: "http://127.0.0.1:8000/mcp" }]);
  failed(await inspect(), "Node config binding", /does not match/);
  await save([{ ...mcp, name: "other" }]);
  failed(await inspect(), "Node config binding", /does not match/);
  await save([mcp, { ...mcp, type: "a2a", name: "other", target_auth_path: "/canary" }]);
  failed(await inspect(), "Node config binding", /same loopback bridge endpoint/);
  await save([mcp, { ...mcp }]);
  failed(await inspect(), "Node config binding", /duplicate service name/);
  await save([{ type: "mcp", name: "other", target_url: "http://127.0.0.1:9000/mcp", target_auth_path: "/canary" }]);
  failed(await inspect(), "Node config binding", /missing from agentmesh-node\.yaml/);
  await chmod(yaml, 0o644);
  failed(await inspect(), "Node config binding", /0600/);
  await chmod(yaml, 0o600);

  await save([mcp]);
  await rm(config.tokenPath);
  failed(await inspect(), "Bridge token", /does not match the recoverable/);
  await writeFile(yaml, stringify({ version: "v1alpha1", services: [mcp], labels: {}, attenuation: { policies: ["fixture"] } }), { mode: 0o600 });
  const missing = await inspect();
  assert.equal(missing.status, "missing-token");
  assert.equal(missing.checks.find(c => c.check === "Bridge token")?.ok, false);
  assert.match(missing.checks.find(c => c.check === "Bridge token")!.detail, /missing on this restricted/);
  await writeFile(config.tokenPath, "canary", { mode: 0o600 });
  failed(await inspect(), "Bridge token", /64 lowercase hexadecimal/);
  await chmod(config.tokenPath, 0o644);
  failed(await inspect(), "Bridge token", /0600/);
  await chmod(config.tokenPath, 0o600);
});
