import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import {
  TRANSFER_DIR,
  TRANSFER_FRAME_TYPE,
  TcpFrameDecoder,
  classifyDirectCandidateAddress,
  computeHandshakeProof,
  computeTransferDigest,
  decryptTransferFrame,
  deriveTransferSessionKey,
  encodeTcpLengthFrame,
  encryptTransferFrame,
  generateX25519KeyPair,
  normalizeTransferRelativePath,
  rankDirectCandidates,
  resolveTransferReceipt,
  sanitizeTransferErrorText,
  transferConfigStoreSchema,
  transferReceiptSchema,
  validateRelayUrl,
  validateTunnelHostname,
  validateTunnelId,
  validateTunnelName,
  verifyHandshakeProof,
} from "../src/index.js";

test("normalizeTransferRelativePath accepts clean POSIX/Windows-separator paths and rejects escapes", () => {
  assert.deepEqual(normalizeTransferRelativePath("dist/releases/app.dmg"), { ok: true, path: "dist/releases/app.dmg" });
  assert.deepEqual(normalizeTransferRelativePath("nested\\dir\\file.bin"), { ok: true, path: "nested/dir/file.bin" });

  for (const bad of [
    "",
    "/etc/passwd",
    "\\Windows\\System32\\cmd.exe",
    "C:\\secret.txt",
    "d:/file.txt",
    "../escape.txt",
    "a/../../escape.txt",
    "a/./b.txt",
    "a//b.txt",
    "dir/",
    ".git/config",
    ".GIT/HEAD",
    "sub/CON",
    "sub/nul.txt",
    "trail.",
    "trail ",
    "bad\x00name.bin",
  ]) {
    const res = normalizeTransferRelativePath(bad);
    assert.equal(res.ok, false, `expected reject for ${JSON.stringify(bad)}`);
    if (!res.ok) assert.equal(res.errorCode, "TRANSFER_PATH_INVALID");
  }
});

test("validateRelayUrl accepts wss and loopback ws only, rejecting credentials and query params", () => {
  assert.deepEqual(validateRelayUrl("wss://relay.paseo.sh/ws"), { ok: true, url: "wss://relay.paseo.sh/ws" });
  assert.deepEqual(validateRelayUrl("wss://relay.example.com:8443"), { ok: true, url: "wss://relay.example.com:8443/" });
  assert.deepEqual(validateRelayUrl("ws://127.0.0.1:19999/ws"), { ok: true, url: "ws://127.0.0.1:19999/ws" });
  assert.deepEqual(validateRelayUrl("ws://localhost:19999/ws"), { ok: true, url: "ws://localhost:19999/ws" });
  assert.deepEqual(validateRelayUrl("ws://[::1]:19999/ws"), { ok: true, url: "ws://[::1]:19999/ws" });

  for (const bad of [
    "",
    "ws://192.168.1.10:8080/ws",
    "http://relay.paseo.sh/ws",
    "wss://user:pass@relay.paseo.sh/ws",
    "wss://relay.paseo.sh/ws?token=secret",
    "wss://relay.paseo.sh/ws#frag",
    "not-a-url",
  ]) {
    assert.equal(validateRelayUrl(bad).ok, false, `expected reject for ${bad}`);
  }
});

test("rankDirectCandidates prioritizes tailscale over direct and excludes loopback/link-local by default", () => {
  assert.equal(classifyDirectCandidateAddress("100.64.0.1"), "tailscale");
  assert.equal(classifyDirectCandidateAddress("100.127.255.254"), "tailscale");
  assert.equal(classifyDirectCandidateAddress("192.168.1.122"), "direct");
  assert.equal(classifyDirectCandidateAddress("127.0.0.1"), null);
  assert.equal(classifyDirectCandidateAddress("127.0.0.1", { allowLoopback: true }), "direct");
  assert.equal(classifyDirectCandidateAddress("169.254.1.2"), null);
  assert.equal(classifyDirectCandidateAddress("224.0.0.1"), null);

  const ranked = rankDirectCandidates([
    { ip: "192.168.1.122", port: 5000 },
    { ip: "127.0.0.1", port: 5000 },
    { ip: "100.91.45.76", port: 5000 },
    { ip: "100.91.45.76", port: 5000 },
    { ip: "169.254.47.148", port: 5000 },
  ]);
  assert.deepEqual(ranked, [
    { ip: "100.91.45.76", port: 5000, kind: "tailscale" },
    { ip: "192.168.1.122", port: 5000, kind: "direct" },
  ]);
});

test("X25519 + HMAC + HKDF + AES-256-GCM frames encrypt, authenticate, and reject tamper/replay", () => {
  const secret = randomBytes(32);
  const wrongSecret = randomBytes(32);
  const sessionId = "xs_test_01";
  const c = generateX25519KeyPair();
  const s = generateX25519KeyPair();

  const cProof = computeHandshakeProof(secret, "client-hello", sessionId, c.publicKeyB64);
  assert.equal(verifyHandshakeProof(secret, "client-hello", sessionId, cProof, c.publicKeyB64), true);
  assert.equal(verifyHandshakeProof(wrongSecret, "client-hello", sessionId, cProof, c.publicKeyB64), false);

  const cKey = deriveTransferSessionKey(c.privateKey, s.publicKeyB64, secret, sessionId);
  const sKey = deriveTransferSessionKey(s.privateKey, c.publicKeyB64, secret, sessionId);
  assert.deepEqual(cKey, sKey);

  const payload = Buffer.from("hello encrypted mesh file transfer", "utf8");
  const encrypted = encryptTransferFrame(cKey, sessionId, TRANSFER_DIR.CLIENT_TO_SERVER, 1n, TRANSFER_FRAME_TYPE.DATA, payload);
  const decoded = decryptTransferFrame(sKey, sessionId, TRANSFER_DIR.CLIENT_TO_SERVER, 1n, encrypted);
  assert.equal(decoded.frameType, TRANSFER_FRAME_TYPE.DATA);
  assert.equal(decoded.seq, 1n);
  assert.deepEqual(decoded.plaintext, payload);

  // Wrong direction rejected (AAD + nonce separation).
  assert.throws(() => decryptTransferFrame(sKey, sessionId, TRANSFER_DIR.SERVER_TO_CLIENT, 1n, encrypted));
  // Replay rejected.
  assert.throws(() => decryptTransferFrame(sKey, sessionId, TRANSFER_DIR.CLIENT_TO_SERVER, 2n, encrypted));
  // Tampered ciphertext rejected.
  const tampered = Buffer.from(encrypted);
  tampered[tampered.length - 1] = (tampered[tampered.length - 1] ?? 0) ^ 0xff;
  assert.throws(() => decryptTransferFrame(sKey, sessionId, TRANSFER_DIR.CLIENT_TO_SERVER, 1n, tampered));
});

test("TcpFrameDecoder reassembles fragmented length-prefixed frames", () => {
  const f1 = encodeTcpLengthFrame(Buffer.from("alpha"));
  const f2 = encodeTcpLengthFrame(Buffer.from("beta-chunk"));
  const combined = Buffer.concat([f1, f2]);
  const decoder = new TcpFrameDecoder();
  assert.deepEqual(decoder.push(combined.subarray(0, 3)), []);
  assert.deepEqual(decoder.push(combined.subarray(3, 10)), [Buffer.from("alpha")]);
  assert.deepEqual(decoder.push(combined.subarray(10)), [Buffer.from("beta-chunk")]);
});

test("resolveTransferReceipt handles create, idempotent reuse, and conflict", () => {
  const intent = {
    idempotencyKey: "k1",
    source: { scope: "inbox" as const, serverId: "srv_a", relativePath: "a.bin" },
    destination: { scope: "inbox" as const, serverId: "srv_b", relativePath: "b.bin" },
    overwrite: false,
    transportMode: "auto" as const,
  };
  const first = resolveTransferReceipt(intent, undefined);
  assert.equal(first.action, "create");

  const receipt = transferReceiptSchema.parse({
    transferId: "xfer-1",
    idempotencyKey: "k1",
    normalizedConfigDigest: computeTransferDigest(intent),
    mode: "push",
    source: intent.source,
    destination: intent.destination,
    overwrite: false,
    state: "completed",
    transportMode: "auto",
    transportKind: "direct",
    bytesTransferred: 12,
    createdAt: 1,
    updatedAt: 2,
  });
  const reused = resolveTransferReceipt(intent, receipt);
  assert.equal(reused.action, "reuse");

  const conflict = resolveTransferReceipt({ ...intent, overwrite: true }, receipt);
  assert.equal(conflict.action, "reject");
  if (conflict.action === "reject") assert.equal(conflict.errorCode, "TRANSFER_CONFLICT");
});

test("sanitizeTransferErrorText strips URLs, IPs, secrets, trycloudflare hostnames, and custom hostnames", () => {
  const text = sanitizeTransferErrorText(
    "Failed wss://relay.paseo.sh/ws?token=abc123 ENOTFOUND abc-def-123.trycloudflare.com custom.example.net from 192.168.1.122:54200 secret=xyz",
    ["custom.example.net"],
  );
  assert.doesNotMatch(text, /192\.168\.1\.122/);
  assert.doesNotMatch(text, /abc123/);
  assert.doesNotMatch(text, /xyz/);
  assert.doesNotMatch(text, /trycloudflare\.com/i);
  assert.doesNotMatch(text, /custom\.example\.net/i);
  assert.match(text, /\[url\]/);
  assert.match(text, /\[tunnel\]/);
  assert.match(text, /\[ip\]/);
});

test("transferConfigStoreSchema preserves v1 defaults and validates named tunnel pairs", () => {
  const legacy = transferConfigStoreSchema.parse({ version: 1 });
  assert.equal(legacy.tunnelEnabled, true);
  assert.equal(legacy.tunnelProtocol, "http2");
  assert.equal(legacy.tunnelStartupTimeoutMs, 20_000);
  assert.equal(legacy.tunnelManaged, false);
  assert.equal(legacy.tunnelId, undefined);
  assert.equal(legacy.tunnelName, undefined);
  assert.equal(legacy.tunnelHostname, undefined);

  const named = transferConfigStoreSchema.parse({
    version: 1,
    transportMode: "tunnel-only",
    tunnelName: "my-mesh_tunnel.1",
    tunnelHostname: "XFER.Example.COM",
  });
  assert.equal(named.tunnelManaged, false);
  assert.equal(named.tunnelName, "my-mesh_tunnel.1");
  assert.equal(named.tunnelHostname, "xfer.example.com");

  const validUuid = "11111111-2222-3333-4444-555555555555";
  const managed = transferConfigStoreSchema.parse({
    version: 1,
    tunnelManaged: true,
    tunnelId: validUuid.toUpperCase(),
    tunnelName: "agentmesh-xfer",
    tunnelHostname: "xfer.example.com",
  });
  assert.equal(managed.tunnelManaged, true);
  assert.equal(managed.tunnelId, validUuid);

  assert.equal(
    transferConfigStoreSchema.safeParse({
      version: 1,
      tunnelManaged: true,
      tunnelName: "agentmesh-xfer",
      tunnelHostname: "xfer.example.com",
    }).success,
    false,
  );
  assert.equal(validateTunnelId("not-a-uuid").ok, false);
  assert.equal(validateTunnelId(validUuid).ok, true);

  assert.equal(transferConfigStoreSchema.safeParse({ version: 1, tunnelName: "only-name" }).success, false);
  assert.equal(transferConfigStoreSchema.safeParse({ version: 1, tunnelHostname: "only.example.com" }).success, false);

  for (const badHost of ["", "https://a.example.com", "a.example.com/ws", "a.example.com:443", "192.168.1.1", "localhost", "a b.com"]) {
    assert.equal(validateTunnelHostname(badHost).ok, false, `expected reject hostname ${badHost}`);
  }
  for (const badName of ["", "bad name", "bad/name", "a;rm -rf /"]) {
    assert.equal(validateTunnelName(badName).ok, false, `expected reject name ${badName}`);
  }
});
