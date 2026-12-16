import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { MeshTaskStore, TaskCoordinator } from "../../packages/mesh-core/dist/src/index.js";
import { MemoryHost, startNode } from "../../packages/mesh-core/dist/test/seam.js";
import { serverHost } from "./host.mjs";

test("operator combines two reviewed commits and inspects both criteria on the same revision", async t => {
  const home = await mkdtemp(join(tmpdir(), "mesh-integration-"));
  const repo = join(home, "app");
  await mkdir(repo);
  const git = (...args) => execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.org",
    "-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", ...args], { cwd: repo, encoding: "utf8" }).trim();
  git("init", "-q", "-b", "main");
  // A literal Git pathspec for this deleted file also matches its new descendants.
  await writeFile(join(repo, "api"), "old file");
  git("add", "api");
  git("commit", "-qm", "base");
  const base = git("rev-parse", "HEAD");
  const node = await startNode(t, "tcp", "lead");
  await node.client.refresh();
  const store = await MeshTaskStore.open(join(home, "plugins", "agentmesh"));
  const tasks = new TaskCoordinator({ client: node.client, store, host: new MemoryHost(),
    allowedProjectIds: ["app"], serviceName: "paseo" });
  const members = ["api", "client"].map(id => ({ id, peerId: id, provider: "model", role: id }));
  const { id: runId } = await tasks.plan("owner", { title: "Checkout", members,
    schedule: { source: "Issue", digest: "e".repeat(64), maxParallel: 2,
      requirements: members.map(({ id }) => ({ id, text: id, criteria: [id] })) },
    tasks: members.map(({ id }) => ({ id, title: id, memberId: id, projectId: "app", baseCommit: base,
      writes: [id], criteria: [id] })) }, null);
  await tasks.reviewPlan(runId, 1, "approve");
  const revision = 2, now = new Date().toISOString();
  for (const { id } of members) {
    git("switch", "-qc", id, base);
    if (id === "api") await rm(join(repo, id));
    await mkdir(join(repo, id));
    await writeFile(join(repo, id, "change"), id + "\nAuthorization: Bearer redacted-example\n");
    await writeFile(join(repo, id, ".env"), "hidden-example");
    if (id === "client") await writeFile(join(repo, id, "notes"), "checkout\n".repeat(5000));
    git("add", id);
    git("commit", "-qm", id);
    const headSha = git("rev-parse", "HEAD");
    await store.put({ direction: "outbound", protocol: "mcp", projectId: "app", meshTaskId: id,
      callerPeerId: "lead", callerAgentId: "owner", calleePeerId: id, calleeServiceName: "paseo", remoteAgentId: "agent",
      assignment: { runId, taskId: id, revision }, git: { headSha, dirty: false }, state: "completed",
      lastSeq: 1, createdAt: now, updatedAt: now });
    await tasks.acceptOutput(runId, id, id, headSha);
  }
  const { digest } = tasks.teams()[0].combinations[0];
  const settings = { nodeTransport: "tcp", nodePort: node.server.address().port, allowedProjectIds: ["app"] };
  const server = await serverHost(t, node.dataDir, { home, settings,
    paseo: { projects: { async list() { return { projects: [{ projectId: "app", projectRootPath: repo }] }; } } },
    async execCommand(command, args, { cwd, env, shell, maxBuffer }) {
      assert.equal(command, "git");
      assert.equal(cwd, repo);
      if (args.includes("diff")) {
        assert.equal(shell, false);
        assert.equal(env.GIT_ALLOW_PROTOCOL, "");
        assert.ok(maxBuffer <= 1_048_576);
        assert.ok(args.includes("--no-ext-diff") && args.includes("--no-textconv"));
      }
      return { stdout: git(...args) };
    },
  });
  t.after(() => rm(home, { recursive: true, force: true }));
  await t.waitFor(async () => assert.equal((await server.rpc("mesh.status")).ready, true));
  const result = () => server.rpc("mesh.run-result", { runId, revision });
  assert.equal((await result()).verified, false);
  const original = git("rev-parse", "HEAD");
  await assert.rejects(server.rpc("mesh.combine", { runId, revision, digest: "0".repeat(64) }), /allowlist/i);
  const { head } = await server.rpc("mesh.combine", { runId, revision, digest });
  assert.equal(git("rev-parse", "HEAD"), original);
  let view = await server.rpc("mesh.quality", { runId, action: "inspect" });
  assert.equal(view.repositories[0].head, head);
  git("config", "diff.external", "false");
  await writeFile(join(repo, "client", "change"), "private working changes");
  const changes = overrides => server.rpc("mesh.review-changes", {
    runId, revision, candidateDigest: view.candidateDigest, projectId: "app", ...overrides,
  });
  const preview = await changes();
  assert.equal(preview.base, base);
  assert.equal(preview.head, head);
  assert.equal(preview.files, 3);
  assert.equal(preview.omitted, true);
  assert.equal(preview.truncated, true);
  assert.ok(Buffer.byteLength(preview.patch) <= 32768);
  assert.match(preview.patch, /\+api\n/);
  assert.match(preview.patch, /\+client\n/);
  assert.doesNotMatch(preview.patch, /hidden-example|\.env|Bearer|redacted-example|private working changes/);
  await assert.rejects(changes({ projectId: "other" }), /access/i);
  await assert.rejects(changes({ candidateDigest: "a".repeat(64) }), /access/i);
  await assert.rejects(changes({ path: "../secret" }));
  for (const criterion of view.criteria) {
    assert.equal(git("show", head + ":" + criterion.title + "/change").split("\n")[0], criterion.title);
    view = await server.rpc("mesh.quality", { runId, revision: view.revision, action: "passed",
      candidateDigest: view.candidateDigest, criterionId: criterion.id });
  }
  const checked = await result();
  assert.equal(checked.verified, true);
  assert.deepEqual(checked.criteria.map(c => c.head), [head, head]);
  assert.equal(checked.releaseAuthorized, false);
  await server.update({ ...settings, allowedProjectIds: [] });
  await assert.rejects(changes(), /access/i);
});
