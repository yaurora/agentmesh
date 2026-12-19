import assert from "node:assert/strict";
import { test } from "node:test";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serverHost } from "./host.mjs";
import { startNode } from "../../packages/mesh-core/dist/test/seam.js";

test("Delivery resolves the bound workspace, shares confirmed sections and rejects stale or unauthorized draft requests", async t => {
  const node = await startNode(t, "tcp", "laptop");
  const root = await mkdtemp(join(tmpdir(), "delivery-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const git = (...args) => execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.org", ...args], { cwd: root });
  git("init", "-q");
  const file = join(root, "vision.md");
  await writeFile(file, "# Business requirements\n# Product requirements");
  git("add", ".");
  git("commit", "-qm", "First");
  const scope = { projectId: "repo", workspaceId: "ws" };
  const host = await serverHost(t, node.dataDir, { settings: {
    nodeTransport: "tcp", nodePort: node.server.address().port, allowedProjectIds: ["repo"],
  }, paseo: {
    projects: { list: async () => ({ projects: [{ projectId: "repo", projectDisplayName: "Checkout", projectRootPath: root }] }) },
    workspaces: { list: async () => ({ entries: ["ws","second"].map(id => ({ id, name: id, projectId: "repo", workspaceDirectory: root })), pageInfo: { hasMore: false } }) },
  } });
  await t.waitFor(async () => assert.equal((await host.rpc("mesh.status")).ready, true));
  const scan = await host.rpc("mesh.delivery", scope);
  assert.equal(scan.items[0].state, "review");
  await assert.rejects(host.rpc("mesh.delivery", { ...scope, projectId: "private" }), /access/i);
  await assert.rejects(host.rpc("mesh.delivery", { ...scope, workspaceId: "other" }), /workspace/i);
  const link = { ...scope, fingerprint: scan.fingerprint, id: "brd", path: "vision.md", lines: [1] };
  await assert.rejects(host.rpc("mesh.link-source", { ...link, path: "../vision.md" }), /source/i);
  await host.rpc("mesh.link-source", link);
  const second = await host.rpc("mesh.delivery", { ...scope, workspaceId: "second" });
  assert.equal(second.items[0].state, "linked");
  await writeFile(file, "# New evidence");
  await assert.rejects(host.rpc("mesh.draft-milestones", { ...scope, fingerprint: second.fingerprint,
    ids: ["hld"], teamId: "team", revision: "r1", lead: "lead" }), /changed/i);
  assert.equal(await readFile(file, "utf8"), "# New evidence");
});

import { clientHost, props, expectText, press, visible } from "./client-host.mjs";

for (const compact of [true, false]) test("Explorer shows unverified evidence and opens its source without dispatch · " + compact, async t => {
  const opened = [], requests = [];
  const host = clientHost(t, async (name, input) => {
    requests.push(name);
    assert.equal(name, "mesh.delivery");
    assert.deepEqual(input, { projectId: "repo", workspaceId: "ws" });
    return { project: "Checkout", scannedAt: Date.now(), revision: "a".repeat(40), fingerprint: "b".repeat(64),
      documents: [], history: [], items: [{ id: "tests", name: "Automated tests", destination: "tests/test.ts",
        sources: [{ path: "test/api.test.ts", lines: [] }], state: "present", verdict: "Results unknown" }] };
  }, { useWorkspace: (_, select) => select({ projectId: "repo", name: "Checkout" }),
    useWorkspaceLayout: () => ({ open: target => opened.push(target) }) });
  const view = await host.render([...host.panels][0].Component, { ...props(compact), workspaceId: "ws" });
  await expectText(t, view, /Automated tests/);
  await press(view, "Automated tests");
  assert.match(visible(view), /Results unknown/);
  await press(view, "test/api.test.ts");
  assert.deepEqual(opened, [{ panelId: "paseo/file", params: { path: "test/api.test.ts" } }]);
  assert.deepEqual(requests, ["mesh.delivery"]);
});

test("a selected draft requires approval and an unchanged repository before an isolated worker starts", async t => {
  const lead = await startNode(t, "tcp", "lead");
  const worker = await startNode(t, "tcp", "worker");
  const dir = await mkdtemp(join(tmpdir(), "delivery-pair-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const git = (...args) => execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.org", ...args], { cwd: dir });
  git("init", "-q");
  await writeFile(join(dir, "prd.md"), "# Product requirements");
  git("add", ".");
  git("commit", "-qm", "First");
  const base = git("rev-parse", "HEAD").toString().trim();
  const isolated = join(tmpdir(), "worker-" + crypto.randomUUID());
  t.after(() => rm(isolated, { recursive: true, force: true }));
  const settings = n => ({ nodeTransport: "tcp", nodePort: n.server.address().port, allowedProjectIds: ["repo"], defaultProvider: "codex", defaultModel: "unit" });
  const projects = { list: async () => ({ projects: [{ projectId: "repo", projectDisplayName: "Checkout", projectRootPath: dir }] }) };
  const created = [];
  const remote = await serverHost(t, worker.dataDir, { settings: settings(worker), projects,
    connections: [{ local: "worker", peerId: "lead", projects: ["repo"], phase: "accepted" }],
    execCommand: async (cmd, args, opts) => ({ stdout: execFileSync(cmd, args, { cwd: opts.cwd, encoding: "utf8" }) }),
    paseo: { projects, config: { get: async () => ({ config: {} }) },
      providers: { listAvailable: async () => ({ providers: [{ provider: "codex", available: true }] }) },
      workspaces: {
        create: async ({ source }) => {
          assert.equal(source.baseBranch, base);
          git("worktree", "add", "-q", "--detach", isolated, base);
          return { id: "isolated", projectId: "repo", directory: isolated };
        },
        list: async () => ({ entries: [{ id: "isolated", projectId: "repo", workspaceDirectory: isolated }], pageInfo: { hasMore: false } }),
        ref: id => ({ agents: { create: async options => { created.push({ id, ...options }); return { id: "nova" }; } } }),
      },
    },
  });
  await t.waitFor(async () => assert.ok((await remote.rpc("mesh.status")).ready));
  lead.catalog.mcp = [{ peer_id: "worker", srv_name: "paseo" }];
  lead.faults.set("/mesh/peer/worker/evidence", { status: 200, body: { peer_id: "worker", labels: {} } });
  lead.targets.set("/mesh/worker/mcp/paseo", { token: await readFile(remote.tokenFile, "utf8"), port: remote.bridgePort });
  const host = await serverHost(t, lead.dataDir, { settings: settings(lead), connections: [{ local: "lead", peerId: "worker", projects: ["repo"] }],
    paseo: { projects, agents: { ref: id => ({ refresh: async () => ({ agent: { id, workspaceId: "ws" } }) }) },
      workspaces: { list: async () => ({ entries: [{ id: "ws", projectId: "repo", workspaceDirectory: dir }], pageInfo: { hasMore: false } }) } },
  });
  await t.waitFor(async () => assert.ok((await host.rpc("mesh.status")).ready));
  const team = await host.rpc("mesh.teams.save", { slug: "api", name: "API", leadMemberId: "lead", members: [{ id: "lead", name: "Nova", role: "Analyst", instructions: "Document the business risks." }] });
  const scope = { projectId: "repo", workspaceId: "ws" };
  const { fingerprint } = await host.rpc("mesh.delivery", scope);
  const request = { ...scope, teamId: team.id, revision: team.revision, fingerprint, ids: ["brd"], lead: "captain" };
  const other = await host.rpc("mesh.teams.save", { slug: "other", name: "Other", leadMemberId: "lead",
    repositories: ["example.org/other/repo"], members: [{ id: "lead", name: "Nova" }] });
  await assert.rejects(host.rpc("mesh.draft-milestones", { ...request, teamId: other.id, revision: other.revision }), /repository/i);
  const { runId } = await host.rpc("mesh.draft-milestones", request);
  const act = (action, revision) => host.rpc("mesh.plan-action", { runId, revision, action });
  assert.equal((await act("release", 1)).ok, false);
  assert.equal((await act("approve", 1)).ok, true);
  await writeFile(join(dir, "brd.md"), "Contributor's work");
  assert.equal((await act("release", 2)).ok, false);
  assert.deepEqual(created, []);
  await rm(join(dir, "brd.md"));
  assert.equal((await act("release", 2)).ok, true);
  assert.equal(created.length, 1);
  assert.equal(created[0].id, "isolated");
  assert.match(created[0].prompt, /docs\/brd.md/);
  assert.match(created[0].prompt, /Nova · Analyst/);
  assert.match(created[0].prompt, /Document the business risks/);
  assert.doesNotMatch(created[0].prompt, /hld.md/);
  assert.equal(await readFile(join(dir, "prd.md"), "utf8"), "# Product requirements");
});
