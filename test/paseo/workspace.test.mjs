import assert from "node:assert/strict";
import { test } from "node:test";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serverHost } from "./host.mjs";
import { startNode } from "../../packages/mesh-core/dist/test/seam.js";

async function workspace(t, ids = ["ws", "second"]) {
  const node = await startNode(t, "tcp", "laptop");
  const root = await mkdtemp(join(tmpdir(), "delivery-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const git = (...args) => execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.org", ...args], { cwd: root });
  git("init", "-q");
  const host = await serverHost(t, node.dataDir, { settings: {
    nodeTransport: "tcp", nodePort: node.server.address().port, allowedProjectIds: ["repo"],
  }, paseo: {
    projects: { list: async () => ({ projects: [{ projectId: "repo", projectDisplayName: "Checkout", projectRootPath: root }] }) },
    workspaces: { list: async () => ({ entries: ids.map(id => ({ id, name: id, projectId: "repo", workspaceDirectory: root })), pageInfo: { hasMore: false } }) },
  } });
  await t.waitFor(async () => assert.equal((await host.rpc("mesh.status")).ready, true));
  return { host };
}

test("Overview resolves only authorized, unambiguous project workspaces", async t => {
  const { host } = await workspace(t);
  for (const name of ["delivery", "delivery-workspace", "review-milestone", "draft-milestones", "link-source", "knowledge", "release-preview"]) {
    assert.equal(host.hasRpc("mesh." + name), false, name);
  }
  const resolve = (projectId, preferred) => host.rpc("mesh.workspace", { projectId, preferred });
  assert.deepEqual(await resolve("repo", "second"), { workspaceId: "second" });
  assert.deepEqual(await resolve("repo", "unknown-workspace"), {});
  assert.deepEqual(await resolve("repo"), {});
  const solo = await workspace(t, ["only"]);
  for (const preferred of [undefined, "other-project-workspace"]) {
    assert.deepEqual(await solo.host.rpc("mesh.workspace", { projectId: "repo", preferred }), { workspaceId: "only" });
  }
  await assert.rejects(resolve("private", "ws"), /access/i);
});
