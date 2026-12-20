import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { ClassAHandoff } from "@agentmesh/core";
import { EtcdRaftRegister, RaftCheckpointRelay } from "@agentmesh/anchor";
import { handoffFixture } from "../../packages/mesh-core/dist/test/anchor-worker.test.js";
import { startCluster } from "./cluster.mjs";

const git = async (cwd, ...args) => (await promisify(execFile)("git", [
  "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgSign=false", ...args,
], { cwd, env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" } })).stdout.trim();

// Real etcd, signed Anchor RPC and Git. The Mesh routes, placement and executor are local fixtures.
test("MS08 live Raft survives loss of original data and admits exactly one private continuation", { timeout: 120_000 }, async t => {
  const cluster = await startCluster();
  t.after(() => cluster.close());
  const { clusterId, voters, tls } = cluster;
  const register = () => new EtcdRaftRegister({ clusterId, voters }, tls, "loopback-fixture");
  const { f, config: { voters: _, available: __, ...config } } =
    await handoffFixture(t, { leaseTtlMs: 30_000, leaseGraceMs: 1_000 });
  config.producer.domain = config.anchor.domain = "macbook";
  config.receiver.domain = config.successor.domain = "windows";
  const issuer = await ClassAHandoff.provisionRaft(config, register());
  await issuer.manage(f.anchor);
  const remote = { ...config, dataDir: join(f.root, "surviving-replica") };
  const survivor = await ClassAHandoff.openRaft(remote, register());
  const goal = { goalId: config.goalId };
  const state = () => f.op.rpc.getGoalState(goal);
  const sender = new RaftCheckpointRelay(config, register(), issuer);
  const receiver = new RaftCheckpointRelay(remote, register(), survivor);
  const credentials = { receiverIdentity: f.op.options.identity, operator: f.op.rpc };
  let published = 0;
  const replication = issuer.replication({
    identity: f.a.options.identity,
    context: async () => ({ taskSummary: "Class A", decisions: [], checks: [], nextStep: "Continue", artifacts: [] }),
    async deliver(offer) {
      assert.equal((await state()).recovery.checkpoint, "unconfirmed");
      if (published++) assert.equal(await receiver.receivePending(credentials), null);
      await sender.send(offer, t.signal);
    },
  });
  const { first, worker } = await f.worker(f.a, { replication, maxConcurrentAttempts: 1 });
  await mkdir(join(first.cwd, "src"), { recursive: true });
  await writeFile(join(first.cwd, "src/first"), "original");
  const [initial, receipt] = await Promise.all([
    worker.onTurnSettled(first.agentId),
    receiver.receiveNext(credentials, t.signal),
  ]);
  assert.equal(receipt.headSha, initial.headSha);
  assert.equal(await receiver.receivePending(credentials), null);
  await writeFile(join(first.cwd, "src/next"), "latest");
  const [milestone, next] = await Promise.all([
    worker.onTurnSettled(first.agentId),
    receiver.receiveNext(credentials, t.signal),
  ]);
  assert.equal(next.parent.revision, receipt.revision);
  assert.equal(next.headSha, milestone.headSha);
  assert.deepEqual((await state()).recovery, { taskId: config.taskId, authority: "raft-2-of-3", checkpoint: "recoverable" });
  const { graceUntil } = await survivor.deadline();
  await f.anchor.close();
  for (const path of [first.cwd, f.dataDir, config.dataDir, join(f.root, "source"), join(f.root, "a-repo")]) {
    await rm(path, { recursive: true });
  }
  await cluster.stop(0);
  f.advance(graceUntil - f.now());
  const calls = [];
  const poll = {
    workDir: join(f.root, "private"), identity: f.b.options.identity, signal: t.signal,
    maxAttempts: 60, intervalMs: 1000, timeoutMs: 80_000,
    ready: async () => ({ network: true, eligible: true, pendingEffects: false }),
    async run({ cwd, epoch }) {
      calls.push(epoch);
      assert.equal(await git(cwd, "rev-parse", "HEAD"), milestone.headSha);
      assert.equal(await readFile(join(cwd, "src/first"), "utf8"), "original");
      assert.equal(await readFile(join(cwd, "src/next"), "utf8"), "latest");
      await writeFile(join(cwd, "src/second"), "successor");
      await git(cwd, "add", "src/second");
      await git(cwd, "commit", "-m", "continue");
    },
  };
  const outcome = await survivor.pollSuccessor(poll);
  assert.equal(outcome.epoch, 2);
  assert.equal(await git(outcome.cwd, "rev-parse", "HEAD^"), milestone.headSha);
  await cluster.restart(0);
  const rejoined = await ClassAHandoff.openRaft(remote, register());
  await assert.rejects(rejoined.pollSuccessor(poll), { code: "EPOCH_FENCED" });
  assert.deepEqual(calls, [2]);
});
