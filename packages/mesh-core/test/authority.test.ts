import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { DecisionAuthority, receiveDecision } from "../src/tasks/authority.js";

async function harness(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), "mesh-witness-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const initial = { runId: randomUUID(), epoch: 1, owner: "original", revision: 1, digest: "a".repeat(64) };
  const witness = await DecisionAuthority.initialize(dir, initial);
  const offer = { ...initial, decision: "1".repeat(64) };
  const receive = (peerId: string, proof: unknown, authority = witness) =>
    receiveDecision({ peerId, receiver: "worker", runId: initial.runId }, proof, authority);
  return { dir, initial, offer, witness, receive };
}

test("one successor can authorize a new decision after a partition and the old owner stays fenced", async t => {
  const { dir, initial, offer, receive, witness } = await harness(t);
  // The independent service has acknowledged one complete run record. Both contenders saw it.
  const contenders = ["east", "west"];
  const outcomes = await Promise.all(contenders.map(owner => witness.transfer(initial, owner)));
  assert.equal(outcomes.filter(Boolean).length, 1);
  const decisions = await Promise.all(contenders.map(owner => receive(owner, { ...offer, owner, epoch: 2 })));
  assert.equal(decisions.filter(r => r.accepted).length, 1);
  assert.equal(decisions[outcomes.findIndex(Boolean)]?.accepted, true);
  const restarted = await DecisionAuthority.open(dir);
  assert.equal((await receive("original", offer, restarted)).accepted, false);
  assert.equal((await receive("original", { ...offer, epoch: 2, owner: contenders[outcomes.findIndex(Boolean)] }, restarted)).accepted, false);
});

test("a stale or isolated receiver cannot grant work, and a missing acknowledgement prevents transfer", async t => {
  const { initial, offer, receive, witness, dir } = await harness(t);
  const waiting = { accepted: false, reason: "Waiting for coordinator" };
  assert.deepEqual(await receive("original", undefined), waiting);
  assert.deepEqual(await receive("original", { ...offer, digest: "0".repeat(64) }), waiting);
  const context = { peerId: "original", receiver: "worker", runId: initial.runId };
  assert.deepEqual(await receiveDecision(context, offer, undefined), waiting);
  const first = await receive("original", offer);
  assert.ok(first.accepted);
  assert.deepEqual(await receiveDecision(context, offer, { commit: async () => first.receipt }), waiting);
  const restarted = await DecisionAuthority.open(dir);
  assert.equal(await restarted.transfer(initial, "east"), false);
  const next = { ...initial, revision: 2, digest: "b".repeat(64) };
  assert.equal(await restarted.acknowledge({ ...first.receipt, decision: "f".repeat(64) }, next), false);
  assert.equal(await restarted.acknowledge(first.receipt, next), true);
  assert.equal(await restarted.transfer(initial, "east"), false);
  assert.equal(await restarted.transfer(next, "east"), true);
  assert.deepEqual(await receive("original", { ...offer, ...next }, restarted), waiting);
  assert.ok((await receive("east", { ...offer, ...next, owner: "east", epoch: 2 }, restarted)).accepted);
});
