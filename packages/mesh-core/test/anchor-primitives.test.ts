import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { chmod, link, mkdtemp, readFile, rm, stat, symlink, unlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import {
  AgentMeshClient, AnchorWorkerRegistry, DurableDedupStore, InstallationIdentity, MAX_CLOCK_SKEW_MS,
  anchorRequestDigest, canonicalJson, MAX_DEDUP_ENTRIES, MAX_DEDUP_PER_SENDER, MAX_DEDUP_RESULT_BYTES,
  MeshError, signPayload, signAnchorEnvelope, signAnchorReply, signLeaseToken,
  verifyAnchorReply, verifyAnchorRequest, verifyLeaseToken,
} from "../src/index.js";
import { callMcp } from "../src/mcp/client.js";
import { writeOwnerFile } from "../src/anchor/storage.js";
import { TaskAccess } from "../src/client/credentials.js";

async function directory(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), "anchor-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test("stock v0.4 rejects peer binding without downgrade and revokes explicit stock MCP access", async t => {
  const dataDir = await directory(t);
  const socketPath = join(dataDir, "agentmesh.sock");
  const tokens: boolean[] = [];
  const revoked: string[] = [];
  const token = Buffer.from("stock-biscuit").toString("base64");
  let echo: string | undefined;
  let issued = token;
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const send = (status: number, value: unknown) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(value));
    };
    if (req.url === "/oauth/token") {
      const form = new URLSearchParams(body);
      const tar = JSON.parse(form.get("options")!);
      tokens.push("target_peer_id" in tar);
      if ("target_peer_id" in tar && issued === token) return send(400, {});
      assert.equal(form.get("seal"), "true");
      if (!("target_peer_id" in tar)) assert.deepEqual(Object.keys(tar).sort(), ["expire_time", "name", "rules"]);
      assert.deepEqual(tar.rules, [{ allowed_services: ["mcp://anchor"], operation: { allowed_tools: ["submit"] } }]);
      return send(200, { issued_token_type: "urn:agentmesh:params:oauth:token-type:biscuit",
        token_type: "Bearer", access_token: issued, target_peer_id: echo, expires_in: 300 });
    }
    if (req.url === "/oauth/revoke") {
      revoked.push(new URLSearchParams(body).get("token")!);
      return send(200, {});
    }
    if (req.url === "/mesh/b/mcp/anchor") {
      assert.equal(req.headers["x-mesh-authentication"], "Bearer " + token);
      const { id } = JSON.parse(body);
      if (!id) return send(202, {});
      return send(200, { jsonrpc: "2.0", id, result: id === 1 ?
        { protocolVersion: "2025-11-25" } : { structuredContent: { ok: true } } });
    }
    if (req.url === "/mesh/identity") return send(200, { peer_id: "a" });
    if (req.url?.startsWith("/mesh/service/discover")) return send(200, []);
    return send(200, {});
  });
  server.listen(socketPath);
  t.after(() => { server.close(); });
  await once(server, "listening");
  await chmod(socketPath, 0o600);
  const client = new AgentMeshClient({ dataDir });
  await client.refresh();
  await assert.rejects(client.callMcp("b", "anchor", "submit", { meshTaskId: "t" }),
    { code: "INVALID_TOKEN", status: 400 });
  assert.deepEqual(tokens, [true]);
  const stock = new TaskAccess("b", "mcp", "anchor", "submit", "stock-v04");
  await assert.rejects(stock.authorize({ socketPath }, "/mesh/c/mcp/anchor"), { code: "INVALID_RESPONSE" });
  const identity = await InstallationIdentity.open(dataDir);
  const envelope = signAnchorEnvelope(identity, { senderPeerId: "a", targetPeerId: "b", operation: "submit", payload: {} });
  assert.deepEqual(await client.callMcp("b", "anchor", "submit", envelope, undefined, "stock-v04"), { ok: true });
  assert.deepEqual(tokens, [true, false]);
  assert.deepEqual(revoked, [token]);
  const legacy = { meshTaskId: "legacy" };
  await assert.rejects(client.callMcp("b", "anchor", "submit", legacy, undefined, "stock-v04"), { code: "FORBIDDEN" });
  await assert.rejects(callMcp({ socketPath }, "b", "anchor", "submit", legacy, undefined, "stock-v04"), { code: "FORBIDDEN" });
  await assert.rejects(client.callMcp("b", "anchor", "submit", { ...envelope, operation: "fake" }, undefined, "stock-v04"),
    { code: "UNAUTHORIZED" });
  await assert.rejects(client.callMcp("b", "anchor", "submit", legacy, undefined, "bad" as never), { code: "INVALID_RESPONSE" });
  for (const tool of ["", " ", "bad/tool", "*"]) {
    assert.throws(() => new TaskAccess("b", "mcp", "anchor", tool), MeshError);
  }
  const root = "/mesh/b/mcp/anchor";
  for (const suffix of ["/../else", "/%2E", "/%2f", "/%5C", "/\\", "/#", "/\n"]) {
    await assert.rejects(stock.authorize({ socketPath }, root + suffix), { code: "INVALID_RESPONSE" });
  }
  assert.deepEqual(tokens, [true, false]);
  echo = "wrong";
  await assert.rejects(stock.authorize({ socketPath }, root), { code: "INVALID_TOKEN" });
  assert.deepEqual(revoked, [token, token]);
  echo = "b";
  issued = "AB==";
  for (const access of [stock, new TaskAccess("b", "mcp", "anchor", "submit")]) {
    await assert.rejects(access.authorize({ socketPath }, root), { code: "INVALID_RESPONSE" });
  }
});

test("Layer B binds verified caller, target, key, digest, time and reply correlation", async t => {
  const dir = await directory(t);
  const a = await InstallationIdentity.open(dir);
  const b = await InstallationIdentity.open(join(dir, "b"));
  assert.equal((await InstallationIdentity.open(dir)).publicKey, a.publicKey);
  const now = 100_000;
  const request = signAnchorEnvelope(a, {
    senderPeerId: "a", targetPeerId: "b", operation: "accept", payload: { count: 1 }, now,
  });
  const options = { verifiedXPeerId: "a", expectedTargetPeerId: "b", expectedSenderPublicKey: a.publicKey, now };
  assert.deepEqual(verifyAnchorRequest(request, options), request);
  for (const change of [{ expectedTargetPeerId: "c" }, { verifiedXPeerId: "c" }, { expectedSenderPublicKey: b.publicKey },
    { expectedSenderPublicKey: "" }, { now: request.expiresAt }, { now: now - MAX_CLOCK_SKEW_MS - 1 }]) {
    assert.throws(() => verifyAnchorRequest(request, { ...options, ...change }));
  }
  assert.throws(() => verifyAnchorRequest({ ...request, payload: {} }, options), { code: "FORBIDDEN" });
  assert.throws(() => verifyAnchorRequest({ ...request, operation: "delete" }, options), { code: "UNAUTHORIZED" });
  const reply = signAnchorReply(b, {
    requestId: request.requestId, senderPeerId: "b", targetPeerId: "a", ok: true, payload: null, now,
  });
  const checks = { expectedSenderPeerId: "b", expectedTargetPeerId: "a", expectedSenderPublicKey: b.publicKey,
    expectedRequestId: request.requestId, now };
  assert.deepEqual(verifyAnchorReply(reply, checks), reply);
  assert.throws(() => verifyAnchorReply(reply, { ...checks, expectedRequestId: randomUUID() }));
});

test("leases require a pinned anchor, current epoch, intended worker and signed scope", async t => {
  const anchor = await InstallationIdentity.open(await directory(t));
  const lease = signLeaseToken(anchor, {
    goalId: "goal", taskId: "task", attemptId: "attempt", workerPeerId: "worker", anchorPeerId: "anchor",
    epoch: 3, effectClass: "A", repoId: "example.org/team/app", writeScope: ["src"], now: 100,
  });
  const checks = { expectedAnchorPublicKey: anchor.publicKey, expectedWorkerPeerId: "worker", minEpoch: 3, now: 101 };
  assert.deepEqual(verifyLeaseToken(lease, { ...checks, expectedAnchorPeerId: "anchor" }), lease);
  assert.throws(() => verifyLeaseToken(lease, { ...checks, expectedAnchorPeerId: "other" }), { code: "FORBIDDEN" });
  for (const minEpoch of [NaN, 0, 1.5, Infinity]) {
    assert.throws(() => verifyLeaseToken(lease, { ...checks, minEpoch }), { code: "FORBIDDEN" });
  }
  for (const writeScope of [Array(257).fill("a"), ["a".repeat(513)]]) {
    assert.throws(() => verifyLeaseToken({ ...lease, writeScope }, checks), MeshError);
  }
  const { signature, ...unsigned } = lease;
  for (const tag of ["am.v1.req", "am.v1.res"]) {
    assert.throws(() => verifyLeaseToken({ ...unsigned, signature: signPayload(anchor, tag, unsigned) }, checks),
      { code: "UNAUTHORIZED" });
  }
  assert.throws(() => verifyLeaseToken(lease, { ...checks, minEpoch: 4 }), { code: "EPOCH_FENCED", status: 409 });
  assert.throws(() => verifyLeaseToken(lease, { ...checks, expectedWorkerPeerId: "other" }), { code: "FORBIDDEN" });
  assert.throws(() => verifyLeaseToken(lease, { ...checks, expectedAnchorPublicKey: "" }), { code: "KEY_MISMATCH" });
  assert.throws(() => verifyLeaseToken({ ...lease, writeScope: ["docs"] }, checks), { code: "UNAUTHORIZED" });
  assert.throws(() => verifyLeaseToken(lease, { ...checks, now: lease.expiresAt }), { code: "UNAUTHORIZED" });
});

test("dedup coalesces concurrent requests, persists results and rejects conflicting digests", async t => {
  const dir = await directory(t);
  const store = await DurableDedupStore.open(dir);
  const identity = await InstallationIdentity.open(dir);
  const request = signAnchorEnvelope(identity, {
    senderPeerId: "a", targetPeerId: "b", operation: "run", payload: "first", now: 100,
  });
  let runs = 0;
  const run = async () => ++runs;
  const first = store.execute(request, run, 101);
  const second = store.execute(request, run, 101);
  const conflict = { code: "CONFLICT", status: 409 };
  await assert.rejects(store.execute({ ...request, operation: "other" }, run, 101), conflict);
  assert.deepEqual(await Promise.all([first, second]), [1, 1]);
  assert.equal(await store.execute(request, run, 101), 1);
  await store.stop();
  if (process.platform !== "win32") assert.equal((await stat(join(dir, "request-dedup.json"))).mode & 0o777, 0o600);
  const reopened = await DurableDedupStore.open(dir);
  assert.equal(await reopened.execute(request, run, 101), 1);
  await assert.rejects(reopened.execute({ ...request, operation: "other" }, run, 101), conflict);
  await assert.rejects(reopened.execute({ ...request, requestId: "bad" }, run, 101));
  await assert.rejects(reopened.execute({ ...request, payloadDigest: "bad" }, run, 101));
  for (const field of [{ epoch: 1 }, { targetPeerId: "c" }, { anchorPeerId: "x" }, { leaseId: randomUUID() },
    { payloadDigest: "0".repeat(64) }]) {
    await assert.rejects(reopened.execute({ ...request, ...field }, run, 101), conflict);
  }
  await assert.rejects(reopened.execute(request, run, request.expiresAt), { code: "UNAUTHORIZED" });
  assert.equal(runs, 1);
  await reopened.stop();
});

test("worker removals dominate registration and heartbeat until explicit later readmission", async t => {
  const dir = await directory(t);
  const { publicKey } = await InstallationIdentity.open(dir);
  const other = await InstallationIdentity.open(join(dir, "other"));
  const manifest = { peerId: "w", os: "linux", arch: "arm64", providers: [], load: { active: 0, max: 1 }, updatedAt: 1 };
  const workers = await AnchorWorkerRegistry.open(dir);
  await workers.register("w", publicKey, manifest, 1);
  await assert.rejects(workers.register("w", other.publicKey, manifest, 2), { code: "KEY_MISMATCH", status: 403 });
  await workers.heartbeat("w", 2);
  assert.equal(workers.isFresh("w", 1, 3), true);
  assert.equal(workers.isFresh("w", 1, 4), false);
  const removal = await workers.remove("w", "owner", 5);
  assert.deepEqual(await workers.remove("w", "other", 4), removal);
  await assert.rejects(workers.mergeRemovals([removal, removal]));
  await assert.rejects(workers.mergeRemovals(Array.from({ length: 513 }, (_, i) => ({ ...removal, peerId: "w" + i }))));
  await workers.mergeRemovals([{ peerId: "w", by: "other", removedAt: 4 }]);
  await workers.stop();
  const restored = await AnchorWorkerRegistry.open(dir);
  assert.deepEqual(restored.listRemovals(), [{ peerId: "w", by: "owner", removedAt: 5 }]);
  const forbidden = { code: "FORBIDDEN", status: 403 };
  for (const now of [4, 5, 6]) {
    await assert.rejects(restored.register("w", publicKey, manifest, now), forbidden);
    await assert.rejects(restored.heartbeat("w", now), forbidden);
  }
  await assert.rejects(restored.readmit("w", other.publicKey, manifest, 5), forbidden);
  await restored.readmit("w", other.publicKey, manifest, 6);
  assert.equal(restored.get("w")?.publicKey, other.publicKey);
  assert.equal(restored.isFresh("w", 1, 7), true);
  await restored.stop();
  const readmitted = await AnchorWorkerRegistry.open(dir);
  await readmitted.register("w", other.publicKey, manifest, 7);
  await readmitted.mergeRemovals([{ ...removal, removedAt: 6 }]);
  assert.equal(readmitted.get("w")?.readmittedAt, 6);
  await readmitted.mergeRemovals([{ ...removal, removedAt: 8 }]);
  assert.equal(readmitted.get("w"), undefined);
  await readmitted.stop();
});

test("dedup caps preserve every live reservation and release only expired capacity", async t => {
  const dir = await directory(t);
  const identity = await InstallationIdentity.open(dir);
  const request = signAnchorEnvelope(identity, {
    senderPeerId: "a", targetPeerId: "b", operation: "run", payload: null, now: 100,
  });
  const file = join(dir, "request-dedup.json");
  const rows = Array.from({ length: MAX_DEDUP_ENTRIES }, (_, i) => ({
    senderPeerId: i < MAX_DEDUP_PER_SENDER ? "a" : "s" + Math.floor(i / MAX_DEDUP_PER_SENDER),
    requestId: i ? randomUUID() : request.requestId, requestDigest: anchorRequestDigest(request),
    expiresAt: i === 1 ? 102 : request.expiresAt, result: i,
  }));
  for (const size of [MAX_DEDUP_PER_SENDER, MAX_DEDUP_ENTRIES]) {
    await writeOwnerFile(file, rows.slice(0, size));
    const store = await DurableDedupStore.open(dir);
    let calls = 0;
    const run = async () => ++calls;
    const next = { ...request, requestId: randomUUID(), senderPeerId: size === MAX_DEDUP_ENTRIES ? "other" : "a" };
    await assert.rejects(store.execute(next, run, 101), { code: "UNREADY", status: 503 });
    assert.equal(await store.execute(request, run, 101), 0);
    assert.equal(calls, 0);
    assert.equal(await store.execute(next, run, 102), 1);
    await store.stop();
  }
  await writeOwnerFile(file, []);
  const store = await DurableDedupStore.open(dir);
  await assert.rejects(store.execute(request, async () => "x".repeat(MAX_DEDUP_RESULT_BYTES), 101), { status: 413 });
  await store.stop();
  const restored = await DurableDedupStore.open(dir);
  await assert.rejects(restored.execute(request, async () => assert.fail("replayed"), 102), { code: "UNREADY" });
  await restored.stop();
});

test("concurrent installation creation preserves one key and sanitizes private key failures", async t => {
  const dir = await directory(t);
  const [a, b] = await Promise.all([InstallationIdentity.open(dir), InstallationIdentity.open(dir)]);
  assert.equal(a.publicKey, b.publicKey);
  const reopened = await InstallationIdentity.open(dir);
  assert.equal(a.sign(Buffer.from("test")), reopened.sign(Buffer.from("test")));
  const file = join(dir, "installation-key.json");
  const record = JSON.parse(await readFile(file, "utf8"));
  await writeOwnerFile(file, { ...record, privateKeyPem: "x".repeat(128) });
  await assert.rejects(InstallationIdentity.open(dir), { code: "KEY_MISMATCH", status: 403 });
});

test("owner storage rejects unsafe paths, links, modes and oversized files without path disclosure",
  { skip: process.platform === "win32" }, async t => {
    const dir = await directory(t);
    const file = join(dir, "installation-key.json");
    const alias = join(dir, "alias");
    const denied = (error: unknown) => error instanceof MeshError && error.code === "PERMISSIONS" &&
      error.status === 403 && !error.message.includes(dir) && !error.message.includes("/");
    await InstallationIdentity.open(dir);
    await link(file, alias);
    await assert.rejects(InstallationIdentity.open(dir), denied);
    await unlink(alias);
    await chmod(file, 0o644);
    await assert.rejects(InstallationIdentity.open(dir), denied);
    await chmod(file, 0o600);
    await chmod(dir, 0o755);
    await assert.rejects(InstallationIdentity.open(dir), denied);
    await assert.rejects(writeOwnerFile(file, {}), denied);
    await chmod(dir, 0o700);
    await symlink(dir, alias);
    await assert.rejects(InstallationIdentity.open(alias), denied);
    await assert.rejects(writeOwnerFile(join(alias, "data"), {}), denied);
    await unlink(alias);
    await writeFile(file, "x".repeat(8193));
    await assert.rejects(InstallationIdentity.open(dir), denied);
    await unlink(file);
    await symlink(alias, file);
    await assert.rejects(InstallationIdentity.open(dir), denied);
    await assert.rejects(writeOwnerFile(join(file, "invalid"), {}), denied);
  });

test("signing, verification and canonical JSON reject ambiguous or deeply nested values with MeshError", async t => {
  const identity = await InstallationIdentity.open(await directory(t));
  const input = { senderPeerId: "a", targetPeerId: "b", operation: "run", payload: null };
  const request = signAnchorEnvelope(identity, input);
  const options = { verifiedXPeerId: "a", expectedTargetPeerId: "b", expectedSenderPublicKey: identity.publicKey };
  let deep: unknown = null;
  for (let i = 0; i < 5000; i++) deep = [deep];
  const cycle: unknown[] = [];
  cycle.push(cycle);
  for (const payload of [deep, cycle, JSON.parse('{"__proto__":{}}'), NaN, Infinity, -Infinity, new Date(), new Map(),
    new Set(), () => true, Symbol(), 1n, undefined, { x: undefined }, { get x() { throw new TypeError(); } }]) {
    assert.throws(() => canonicalJson(payload), MeshError);
    assert.throws(() => signAnchorEnvelope(identity, { ...input, payload }), MeshError);
    assert.throws(() => verifyAnchorRequest({ ...request, payload }, options), MeshError);
  }
  const { signature, ...unsigned } = request;
  for (const tag of ["am.v1.res", "am.v1.lease"]) {
    assert.throws(() => verifyAnchorRequest({ ...unsigned, signature: signPayload(identity, tag, unsigned) }, options),
      { code: "UNAUTHORIZED" });
  }
});

test("worker registry rejects duplicate, overlapping and oversized persisted membership", async t => {
  const dir = await directory(t);
  const { publicKey } = await InstallationIdentity.open(dir);
  const workers = Array.from({ length: 257 }, (_, i) => ({
    peerId: "w" + i, publicKey, registeredAt: 1, lastHeartbeatAt: 1,
    manifest: { peerId: "w" + i, os: "linux", arch: "arm64", providers: [], load: { active: 0, max: 1 }, updatedAt: 1 },
  }));
  const removals = Array.from({ length: 513 }, (_, i) => ({ peerId: "w" + i, by: "owner", removedAt: 2 }));
  for (const state of [
    { workers, removals: [] }, { workers: [], removals },
    { workers: [workers[0], workers[0]], removals: [] },
    { workers: [], removals: [removals[0], removals[0]] },
    { workers: [workers[0]], removals: [removals[0]] },
  ]) {
    await writeOwnerFile(join(dir, "anchor-workers.json"), state);
    await assert.rejects(AnchorWorkerRegistry.open(dir), { code: "INVALID_RESPONSE" });
  }
});
