import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { survivors } from "./survivors.js";

function checkout() {
  const plan = { id: randomUUID(), owner: "original", lead: "codex", workspaceId: null,
    title: "Protect checkout", revision: 2, members: [{ id: "dev", role: "Developer", peerId: "worker" }],
    tasks: [{ id: "fix", title: "Prevent duplicate orders", memberId: "dev", projectId: "shop", requires: [], writes: [], contracts: [], workReceipts: [] }] };
  return { plan, decisions: [{ key: "approval", actor: "operator", revision: 2 }],
    attempts: [{ meshTaskId: "attempt", taskId: "fix", peerId: "worker", executionId: "agent", state: "working" as const, seq: 1 }],
    claims: [{ key: "scope", meshTaskId: "attempt", peerId: "worker" }],
    reservations: [{ key: "slot", meshTaskId: "attempt", peerId: "worker" }],
    questions: ["Review receipts?"] };
}
const notify = { key: "notify-1", kind: "notify" as const, receiver: "worker", taskId: "fix" };

test("a survivor distinguishes a durable unsent intent from an uncertain send after coordinator loss", async t => {
  const input = checkout();
  const { run, restart } = await survivors(t, input);
  await run.prepare("original", notify);
  const survivor = await restart();
  const { record, pending, head } = await survivor.inspect("east");
  assert.equal(pending, undefined);
  assert.equal(record.operations[0]?.key, notify.key);
  assert.equal(record.operations[0]?.phase, "prepared");
  assert.deepEqual(record.plan, input.plan);
  assert.deepEqual(record.decisions, input.decisions);
  assert.deepEqual(record.claims, input.claims);
  assert.deepEqual(record.reservations, input.reservations);
  assert.equal(head.revision, 2);
  let sends = 0;
  await assert.rejects(survivor.execute("east", notify, async () => { sends++; return { receipt: "forged" }; }));
  await assert.rejects(survivor.execute("original", { ...notify, key: "notify-2" }, async () => {
    sends++;
    throw new Error("Reply lost");
  }), /Reply lost/);
  const next = await restart();
  assert.equal((await next.inspect("east")).pending?.key, "notify-2");
  await assert.rejects(next.execute("original", { ...notify, key: "notify-2" }, async () => {
    sends++;
    return { receipt: "duplicate" };
  }), /Waiting for coordinator/);
  assert.equal(sends, 1);
});

test("survivor status fails closed on revoked access, wrong residency, expiration or a damaged replica", async t => {
  const { run, host, policy, allowed } = await survivors(t, checkout());
  const { head } = await run.inspect("east");
  assert.equal((await run.status("east")).state, "verified");
  allowed.delete("east");
  await assert.rejects(run.inspect("east"), /Waiting for coordinator/);
  assert.deepEqual(await run.status("east"), { state: "waiting" });
  allowed.add("east");
  policy.residency = "different";
  await assert.rejects(run.inspect("east"), /Waiting for coordinator/);
  policy.residency = "eu";
  policy.expiresAt = 0;
  await assert.rejects(run.inspect("east"), /Waiting for coordinator/);
  policy.expiresAt = Date.now() + 60_000;
  const { writeFile } = await import("node:fs/promises");
  const { join } = await import("node:path");
  await writeFile(join(host.replicaDirectory, head.digest + ".run"), '{"plan":{}}');
  await assert.rejects(run.inspect("east"), /Waiting for coordinator/);
  const status = await run.status("east");
  assert.equal(status.state, "incomplete");
  assert.equal(status.acknowledged, 1);
});

test("one approved successor reconciles reservations and missed results before dispatch, even after restart", async t => {
  const input = checkout();
  const { run, restart, reports, holds, receipts, allowed } = await survivors(t, {
    ...input, effects: [{ key: "migration", taskId: "fix" }],
  });
  allowed.add("reader");
  const { head } = await run.inspect("east");
  await assert.rejects(run.transfer("reader", head), /Waiting for coordinator/);
  const contenders = ["east", "west"];
  const changes = await Promise.allSettled(contenders.map(peer => run.transfer(peer, head)));
  assert.equal(changes.filter(x => x.status === "fulfilled").length, 1);
  const owner = contenders[changes.findIndex(x => x.status === "fulfilled")]!;
  assert.equal((await run.status(owner)).state, "reconciling");
  let launches = 0;
  const send = async () => { launches++; return { receipt: "sent" }; };
  await assert.rejects(run.execute(owner, notify, send));
  await assert.rejects(run.reconcile(owner));
  receipts.set("migration", "success-1");
  reports.set("attempt", { ...input.attempts[0]!, seq: 2, state: "completed" });
  holds.delete("slot");
  await assert.rejects(run.reconcile(owner));
  holds.add("slot");
  await run.reconcile(owner);
  assert.equal(launches, 0);
  const result = await run.inspect(owner);
  assert.equal(result.record.attempts[0]?.state, "completed");
  assert.equal(result.record.effects[0]?.receipt, "success-1");
  assert.equal(result.transfers[0]?.from, "original");
  assert.equal(result.transfers[0]?.to, owner);
  await run.execute(owner, notify, send);
  const resumed = await restart();
  await assert.rejects(resumed.execute("original", { ...notify, key: "old" }, send));
  await assert.rejects(resumed.execute(owner, notify, send));
  await assert.rejects(resumed.transfer("original", head));
  assert.equal(launches, 1);
  assert.deepEqual((await resumed.inspect(owner)).record.notifications, ["notify-1"]);
});

test("an empty protected assignment still requires a verified reconciliation after transfer", async t => {
  const { run } = await survivors(t, { plan: checkout().plan });
  const { head } = await run.inspect("east");
  await run.transfer("east", head);
  await run.reconcile("east");
  assert.equal((await run.status("east")).state, "verified");
});

test("an attempted task never dispatches again and a replacement needs verified isolation plus the reviewed record", async t => {
  const data = checkout();
  const checkpointDigest = "d".repeat(64);
  const { run, reports } = await survivors(t, { ...data, attempts: [{ ...data.attempts[0]!, checkpointDigest }] });
  const op = { ...notify, kind: "worker" as const, key: "replacement", payloadDigest: checkpointDigest };
  let calls = 0;
  const replace = async () => { calls++; return { receipt: "done" }; };
  const { head } = await run.inspect("original");
  await assert.rejects(run.execute("original", { ...op, kind: "dispatch" }, replace, head));
  await assert.rejects(run.execute("original", op, replace, head), /Waiting for stop confirmation/);
  reports.set("attempt", { ...data.attempts[0]!, state: "isolated" });
  await run.reconcile("original");
  await assert.rejects(run.execute("original", op, replace, head));
  const { head: reviewed, record } = await run.inspect("original");
  await assert.rejects(run.execute("original", { ...op, payloadDigest: "f".repeat(64) }, replace, reviewed));
  assert.equal(calls, 0);
  await run.execute("original", op, async () => {
    record.attempts.push({ ...data.attempts[0]!, meshTaskId: "next", executionId: "replacement" });
    return { ...await replace(), record };
  }, reviewed);
  assert.equal(calls, 1);
});

test("a second management handle cannot also commit a transfer for the same head", async t => {
  const { run, restart } = await survivors(t, checkout());
  const { head } = await run.inspect("east");
  const other = await restart();
  const changes = await Promise.allSettled([run.transfer("east", head), other.transfer("west", head)]);
  assert.equal(changes.filter(c => c.status === "fulfilled").length, 1);
  const repaired = await restart();
  assert.equal((await repaired.inspect("east")).transfers.length, 1);
});

test("an incomplete outcome cannot erase held reservations or advance the acknowledged head", async t => {
  const { run, restart, receipts, reports } = await survivors(t, checkout());
  const { record } = await run.inspect("original");
  await assert.rejects(run.execute("original", notify, async () => ({
    receipt: "sent", record: { ...record, reservations: [] },
  })), /Waiting for coordinator/);
  const reopened = await restart();
  const interrupted = await reopened.inspect("east");
  assert.equal(interrupted.pending?.key, notify.key);
  assert.equal(interrupted.record.reservations[0]?.key, "slot");
  await assert.rejects(reopened.transfer("east", interrupted.head));
  reports.set("attempt", record.attempts[0]!);
  receipts.set(notify.key, "sent");
  await reopened.reconcile("east");
  const confirmed = await reopened.inspect("east");
  assert.equal(confirmed.pending, undefined);
  assert.deepEqual(confirmed.record.notifications, [notify.key]);
  assert.equal(confirmed.record.operations[0]?.receipt, "sent");
  await reopened.transfer("east", confirmed.head);
});
