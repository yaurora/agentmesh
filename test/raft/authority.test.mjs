import assert from "node:assert/strict";
import { test } from "node:test";
import { EtcdRaftRegister } from "@agentmesh/anchor";
import { startCluster } from "./cluster.mjs";

test("MS08 a real majority admits a single successor and rejects stale, minority and foreign writes", { timeout: 90_000 }, async t => {
  const cluster = await startCluster();
  t.after(() => cluster.close());
  const { clusterId, voters, tls } = cluster;
  const store = new EtcdRaftRegister({ clusterId, voters }, tls, "loopback-fixture");
  const key = "a".repeat(64);
  assert.equal(await store.read(key), null);
  const revision = await store.compareAndSet(key, null, "first");
  assert.deepEqual(await store.read(key), { revision, value: "first" });
  const fenced = { code: "EPOCH_FENCED", status: 409 };
  const unavailable = { code: "UNREADY", status: 503 };
  await assert.rejects(store.compareAndSet(key, null, "duplicate"), fenced);
  for (const change of [{ clusterId: "1" }, { voters: [{ ...voters[0], memberId: "1" }, ...voters.slice(1)] }]) {
    const foreign = new EtcdRaftRegister({ clusterId, voters, ...change }, tls, "loopback-fixture");
    await assert.rejects(foreign.compareAndSet(key, revision, "foreign"), unavailable);
  }
  await cluster.stop(0);
  const other = new EtcdRaftRegister({ clusterId, voters: [...voters].reverse() }, tls, "loopback-fixture");
  const pair = await Promise.allSettled([store.compareAndSet(key, revision, "next"),
    other.compareAndSet(key, revision, "rival")]);
  assert.equal(pair.filter(x => x.status === "fulfilled").length, 1);
  assert.equal(pair.find(x => x.status === "rejected").reason.code, "EPOCH_FENCED");
  const winner = await store.read(key);
  assert.equal(winner.value, pair[0].status === "fulfilled" ? "next" : "rival");
  await cluster.stop(1);
  await assert.rejects(store.read(key), unavailable);
  await assert.rejects(store.compareAndSet(key, winner.revision, "minority"), unavailable);
  await cluster.restart(0);
  assert.deepEqual(await other.read(key), winner);
  await assert.rejects(other.compareAndSet(key, revision, "old"), fenced);
  await cluster.restart(1);
  assert.deepEqual(await store.read(key), winner);
});

test("MS08 a fast successor clock cannot invalidate the quorum-side lease", { timeout: 45_000 }, async t => {
  const cluster = await startCluster();
  t.after(() => cluster.close());
  const { clusterId, voters, tls } = cluster;
  const store = new EtcdRaftRegister({ clusterId, voters }, tls, "loopback-fixture");
  const rev = await store.compareAndSet("lease", null, "issuer", { protectMs: 2000 });
  const take = () => store.compareAndSet("lease", rev, "successor", { requireExpired: true });
  await assert.rejects(take(), { code: "UNREADY", status: 425 });
  assert.equal((await store.read("lease")).value, "issuer");
  await t.waitFor(take, { interval: 300, timeout: 15000 });
  assert.equal((await store.read("lease")).value, "successor");
  await assert.rejects(take(), { code: "EPOCH_FENCED" });
});

test("MS08 renewed protection outlives the original lease on real voters", { timeout: 45_000 }, async t => {
  const cluster = await startCluster();
  t.after(() => cluster.close());
  const { clusterId, voters, tls } = cluster;
  const store = new EtcdRaftRegister({ clusterId, voters }, tls, "loopback-fixture");
  const initial = await store.compareAndSet("task", null, "first", { protectMs: 2000 });
  // The control starts after the first grant with the same TTL. Wait for actual cluster expiry.
  const control = await store.compareAndSet("control", null, "first", { protectMs: 2000 });
  const renewed = await store.compareAndSet("task", initial, "renewed", { protectMs: 12_000 });
  const takeover = () => store.compareAndSet("task", renewed, "next", { requireExpired: true });
  await t.waitFor(() => store.compareAndSet("control", control, "expired", { requireExpired: true }),
    { interval: 300, timeout: 15_000 });
  await assert.rejects(takeover(), { code: "UNREADY", status: 425 });
  assert.equal((await store.read("task")).value, "renewed");
  await t.waitFor(takeover, { interval: 300, timeout: 18_000 });
  assert.equal((await store.read("task")).value, "next");
});
