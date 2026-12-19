import { execFile, spawn } from "node:child_process";
import { createHash, createPrivateKey, createPublicKey, verify, X509Certificate } from "node:crypto";
import { constants } from "node:fs";
import { link, lstat, mkdir, mkdtemp, open, rm, writeFile } from "node:fs/promises";
import { request } from "node:https";
import { isIPv4 } from "node:net";
import { networkInterfaces, tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { promisify } from "node:util";
import { Worker } from "node:worker_threads";
import { z } from "zod";
import { MeshError } from "./errors.js";

type Repair = { dataDir: string; hubDir: string; nodePath: string; controlPlaneUrl: string; signal: AbortSignal };
const sha = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");
const key = z.string().regex(/^[A-Za-z0-9+/]{43}=$/);
const credential = z.looseObject({
  control_plane_url: z.string().max(512), biscuit: z.base64().min(1),
  trusted_keys: z.array(z.looseObject({ public_key: key })).min(1).max(64),
  issued_under_keys: z.array(key).min(1).max(64), oidc_session: z.never().optional(),
  router_addresses: z.array(z.string().max(1024)).max(128).optional(),
});
function requireMatch(ok: unknown): asserts ok {
  if (!ok) throw new Error();
}

async function owned(path: string, kind: "dir" | "secret" | "public" = "secret", links = 1n) {
  const s = await lstat(path, { bigint: true });
  requireMatch(s.uid === BigInt(process.geteuid!()));
  if (kind === "dir") requireMatch(s.isDirectory() && (s.mode & 0o7777n) === 0o700n);
  else {
    requireMatch(s.isFile() && s.nlink === links);
    requireMatch(kind === "public" ? !(s.mode & 0o7022n) : (s.mode & 0o7777n) === 0o600n);
  }
  return s;
}

export async function readProfileFile(path: string, limit: number, publicFile = false) {
  const before = await owned(path, publicFile ? "public" : "secret");
  const fd = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const s = await fd.stat({ bigint: true });
    requireMatch(s.dev === before.dev && s.ino === before.ino && s.ctimeNs === before.ctimeNs &&
      s.size > 0 && s.size <= limit);
    const data = await fd.readFile();
    requireMatch(BigInt(data.length) === s.size && (await fd.stat({ bigint: true })).ctimeNs === s.ctimeNs);
    return { data, dev: s.dev, ino: s.ino, version: [s.dev, s.ino, s.ctimeNs, sha(data)].join(":") };
  } finally { await fd.close(); }
}

async function certificate(dir: string) {
  const { data } = await readProfileFile(join(dir, "hub.crt"), 16384, true);
  const cert = new X509Certificate(data);
  requireMatch(data.toString().replace(/\s/g, "") === cert.toString().replace(/\s/g, "") &&
    cert.subject === cert.issuer && cert.verify(cert.publicKey));
  return cert;
}

async function localEndpoint(raw: string, cert: X509Certificate) {
  const url = new URL(raw);
  const name = url.hostname;
  requireMatch(url.protocol === "https:" && raw.toLowerCase() === url.origin);
  if (name === "127.0.0.1") requireMatch(cert.checkIP(name));
  else {
    requireMatch((name === "localhost" || /^[a-z0-9][a-z0-9-]{0,62}\.local$/i.test(name)) &&
      cert.checkHost(name, { subject: "never", wildcards: false }));
  }
  const addresses = await resolveHost(name, AbortSignal.timeout(2_000));
  const local = new Set(Object.values(networkInterfaces()).flatMap(rows => rows?.map(row => row.address) ?? []));
  requireMatch(addresses && addresses.length && addresses.every(address => local.has(address) &&
    (name !== "localhost" || address === "::1" || address === "127.0.0.1")));
  return { url, address: addresses[0]! };
}

function hubRequest(endpoint: Awaited<ReturnType<typeof localEndpoint>>, cert: X509Certificate, admin: string) {
  return async (path: string, signal: AbortSignal, method: "GET" | "POST" | "DELETE" = "GET") => {
    const response = await new Promise<import("node:http").IncomingMessage>((resolve, reject) => {
      const host = endpoint.url.hostname;
      const req = request({
        host: endpoint.address, port: endpoint.url.port || 443, path, agent: false, method, signal,
        ca: cert.toString(), servername: isIPv4(host) ? "" : host,
        checkServerIdentity: (_, remote) => remote.raw.equals(cert.raw) ? undefined : new Error(),
        headers: { Host: endpoint.url.host, "Content-Type": "application/json",
          ...(path.startsWith("/admin/") ? { Authorization: "Bearer " + admin } : {}) },
      }, resolve);
      req.on("error", reject);
      req.end(method === "POST" ? JSON.stringify({ role: "mesh:role:node", ttl_hours: 1, max_usages: 1 }) : undefined);
    });
    const parts: Buffer[] = [];
    let size = 0;
    for await (const chunk of response) {
      size += chunk.length;
      requireMatch(size <= 1_048_576);
      parts.push(chunk);
    }
    requireMatch(response.statusCode === (method === "DELETE" ? 204 : method === "POST" ? 201 : 200));
    return Buffer.concat(parts);
  };
}

// v0.4.0 api/trust.go signs the deterministic KeysResponse prefix (keys + timestamp).
function verifyKeys(body: Buffer, current: string, valid: Set<string>) {
  let i = 0;
  const keys: string[] = [];
  while (body[i] === 10 && body[i + 1] === 32) {
    keys.push(body.subarray(i + 2, i + 34).toString("base64"));
    i += 34;
  }
  const index = keys.indexOf(current);
  requireMatch(index >= 0 && keys.length === valid.size && new Set(keys).size === valid.size && keys.every(k => valid.has(k)));
  requireMatch(body[i++] === 18);
  const length = body[i++]!;
  const end = i + length;
  requireMatch(length <= 16 && body[i++] === 8);
  let seconds = 0, scale = 1;
  while (true) {
    requireMatch(i < end && scale <= 2 ** 42);
    const byte = body[i++]!;
    seconds += scale * (byte & 127);
    if (byte < 128) break;
    scale *= 128;
  }
  requireMatch(Math.abs(Date.now() - seconds * 1000) < 300_000 && body.length === end + keys.length * 66);
  const offset = end + index * 66;
  requireMatch(body[offset] === 26 && body[offset + 1] === 64);
  requireMatch(verify(null, body.subarray(0, end), publicKey(Buffer.from(current, "base64")),
    body.subarray(offset + 2, offset + 66)));
}

function publicKey(bytes: Buffer) {
  return createPublicKey({ format: "der", type: "spki",
    key: Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), bytes]) });
}

// Stock Ed25519 Biscuit v2 authority: block || little-endian algorithm || next key.
// Authenticate the original issuer even when /keys no longer lists its public key.
// The stock node remains responsible for interpreting and enforcing the Biscuit.
function signedBy(value: z.infer<typeof credential>, peerId: string, allowed: Set<string>) {
  const bytes = Buffer.from(value.biscuit, "base64");
  let pos = 0;
  function field(tag: number) {
    requireMatch(bytes[pos++] === tag);
    let size = 0, factor = 1;
    while (true) {
      requireMatch(pos < bytes.length && factor <= 16384);
      const n = bytes[pos++]!;
      size += (n & 127) * factor;
      if (n < 128) break;
      factor *= 128;
    }
    pos += size;
    requireMatch(pos <= bytes.length);
    return bytes.subarray(pos - size, pos);
  }
  const authority = field(18);
  const end = pos;
  pos -= authority.length;
  const block = field(10), next = field(18), signature = field(26);
  requireMatch(pos === end && next.length === 36 && next.readUInt32BE(0) === 0x08001220 &&
    signature.length === 64 && block.includes(peerId));
  const payload = Buffer.concat([block, Buffer.alloc(4), next.subarray(4)]);
  requireMatch(value.trusted_keys.some(({ public_key: k }) => allowed.has(k) &&
    value.issued_under_keys.includes(k) && verify(null, payload, publicKey(Buffer.from(k, "base64")), signature)));
}

function memberPublicKey(identity: Buffer) {
  // libp2p's Ed25519 private key holds a 32-byte seed followed by its public key.
  requireMatch(identity.length === 68 &&
    identity.subarray(0, 4).toString("hex") === "08011240");
  const priv = createPrivateKey({ type: "pkcs8", format: "der",
    key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), identity.subarray(4, 36)]) });
  const pub = createPublicKey(priv).export({ type: "spki", format: "der" }).subarray(-32);
  requireMatch(pub.equals(identity.subarray(36)));
  return Buffer.concat([Buffer.from("08011220", "hex"), pub]);
}

async function authority(hubDir: string, member: string, identity: Buffer) {
  const path = join(hubDir, "agentmesh.db");
  const before = await owned(path);
  for (const suffix of ["-wal", "-shm", "-journal"]) {
    await owned(path + suffix).catch(error => { if (error.code !== "ENOENT") throw error; });
  }
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    db.exec("PRAGMA trusted_schema=OFF; BEGIN");
    const row = db.prepare(`SELECT n.public_key FROM nodes n JOIN enrollment_requests e
      ON n.peer_id = e.peer_id AND n.public_key = e.public_key WHERE e.status = 2 AND n.peer_id = ?
      AND n.enrollment_type = 'BOOTSTRAP' AND n.role = 'mesh:role:node' AND n.banned = 0
      AND (n.expires_at = -62135596800000 OR n.expires_at > ?)`).get(member, Date.now());
    requireMatch(row?.public_key instanceof Uint8Array && Buffer.from(row.public_key).equals(memberPublicKey(identity)));
    const known = new Set<string>(), valid = new Set<string>();
    let current: string | undefined;
    for (const k of db.prepare("SELECT public_key, expiration FROM keyring LIMIT 65").all()) {
      requireMatch(k.public_key instanceof Uint8Array && k.public_key.length === 32 && known.size < 64);
      const encoded = Buffer.from(k.public_key).toString("base64");
      known.add(encoded);
      if (k.expiration === null) { requireMatch(!current); current = encoded; }
      if (k.expiration === null || Number(k.expiration) > Date.now()) valid.add(encoded);
    }
    const after = await owned(path);
    requireMatch(current && before.dev === after.dev && before.ino === after.ino);
    return { current, valid, known, file: before.dev + ":" + before.ino };
  } finally { db.close(); }
}

function stateFiles(nodePath: string, dir: string, stage: string, signal: AbortSignal) {
  async function state(action: "export" | "import", name: string, target = stage) {
    const { stdout } = await promisify(execFile)(nodePath, ["state", action, join(dir, name),
      "--data-dir", target, ...(action === "import" ? ["--yes"] : [])],
      { cwd: dir, env: { HOME: dir, TMPDIR: dir, PATH: "/usr/bin:/bin" }, signal, timeout: 8000, maxBuffer: 65536 });
    const peer = /^(?:Exported|Imported) (12D3KooW[1-9A-HJ-NP-Za-km-z]{44}) /.exec(stdout)?.[1];
    requireMatch(peer);
    return peer;
  }
  async function exported(name: string) {
    const folder = join(dir, name);
    await owned(folder, "dir");
    const identity = await readProfileFile(join(folder, "identity.key"), 128);
    const json = await readProfileFile(join(folder, "credential.json"), 1024 * 1024);
    const value = credential.parse(JSON.parse(json.data.toString()));
    return { identity: identity.data, value, stamp: identity.version + json.version };
  }
  return { state, exported };
}

async function repair(input: Repair, dir: string, signal: AbortSignal) {
  const { nodePath, hubDir, dataDir } = input;
  requireMatch(process.platform !== "win32" && [nodePath, hubDir, dataDir].every(isAbsolute));
  await owned(dataDir, "dir");
  await owned(hubDir, "dir");
  const binary = await lstat(nodePath);
  requireMatch(binary.isFile() && !(binary.mode & 0o022));
  const ca = await certificate(dataDir);
  requireMatch((await certificate(hubDir)).raw.equals(ca.raw));
  const endpoint = await localEndpoint(input.controlPlaneUrl, ca);
  // Stock compares saved URL spelling, including hostname case, on the next run.
  const controlPlaneUrl = input.controlPlaneUrl;
  const original = () => readProfileFile(join(dataDir, "agent.db"), 64 * 1024 * 1024);
  const snapshot = await original();
  const stage = join(dir, "stage");
  await mkdir(stage, { mode: 0o700 });
  await writeFile(join(stage, "agent.db"), snapshot.data, { mode: 0o600, flag: "wx" });
  const options = { cwd: dir, env: { HOME: dir, TMPDIR: dir, PATH: "/usr/bin:/bin" }, signal };
  const { state, exported } = stateFiles(nodePath, dir, stage, signal);
  const peerId = await state("export", "before");
  const old = await exported("before");
  const prior = new URL(old.value.control_plane_url);
  requireMatch(prior.protocol === "https:" && prior.origin === old.value.control_plane_url &&
    isIPv4(prior.hostname) && /^(?:10\.|172\.(?:1[6-9]|2\d|3[01])\.|192\.168\.)/.test(prior.hostname) &&
    ca.checkIP(prior.hostname));
  const hub = await authority(hubDir, peerId, old.identity);
  signedBy(old.value, peerId, hub.known);
  const admin = (await readProfileFile(join(hubDir, "admin-token"), 256)).data.toString().trim();
  requireMatch(/^mesh_adm_[a-f0-9]{32}$/.test(admin));
  const call = hubRequest(endpoint, ca, admin);
  verifyKeys(await call("/keys", signal), hub.current, hub.valid);
  const approvals = z.object({ requests: z.array(z.object({ peer_id: z.string(), status: z.string() })) })
    .parse(JSON.parse((await call("/admin/enrollments", signal)).toString()))
    .requests.filter(r => r.peer_id === peerId);
  requireMatch(approvals.length === 1 && approvals[0]?.status === "ENROLLMENT_STATUS_APPROVED");
  const crt = join(dir, "hub.crt"), tokenFile = join(dir, "bootstrap-token");
  await writeFile(crt, ca.toString(), { mode: 0o600, flag: "wx" });
  requireMatch(snapshot.version === (await original()).version);
  signal.throwIfAborted();
  const path = "/admin/bootstrap-tokens";
  // Finish the bounded issue/revoke pair even when the caller cancels during issuance.
  const minted = z.object({ id: z.string().regex(/^[a-f0-9]{64}$/), token: z.string().regex(/^mesh-bt-[a-f0-9]{32}$/) })
    .passthrough().parse(JSON.parse((await call(path, AbortSignal.timeout(5000), "POST")).toString()));
  try {
    requireMatch(minted.role === "mesh:role:node" && sha(minted.token) === minted.id);
    await writeFile(tokenFile, minted.token, { mode: 0o600, flag: "wx" });
    signal.throwIfAborted();
    // Stock join hardcodes wildcard listeners. The run bootstrap branch performs
    // the same EnrollBootstrap + SaveControlPlaneURL with a loopback-only host.
    const child = spawn(nodePath, ["run", "--data-dir", stage, "--control-plane", controlPlaneUrl,
      "--bootstrap-token-path", tokenFile, "--ca-cert", crt, "--bind-addr", "", "--operator-socket-path", "",
      "--socket-path", "agentmesh.sock", "--listen", "/ip4/127.0.0.1/tcp/0", "--allow-loopback", "--announce-private=false"],
      { ...options, stdio: ["ignore", "pipe", "ignore"] });
    await new Promise<void>((resolve, reject) => {
      let banner = "", ok = false;
      child.on("error", () => { ok = false; });
      child.stdout.on("data", chunk => {
        if (banner.length >= 16384 || ok) return;
        banner += chunk;
        if (/^PeerID:\s+(\w+)\s/m.exec(banner)?.[1] === peerId) {
          ok = true;
          child.kill("SIGTERM");
        }
      });
      const timeout = setTimeout(() => child.kill("SIGKILL"), 15000);
      child.once("close", code => {
        clearTimeout(timeout);
        if (ok && code === 0 && !signal.aborted) resolve();
        else reject(new Error());
      });
    });
  } finally {
    try { await call(path + "/" + minted.id, AbortSignal.timeout(5000), "DELETE"); }
    finally { await rm(tokenFile, { force: true }); }
  }
  requireMatch(await state("export", "after") === peerId);
  const next = await exported("after");
  const live = await authority(hubDir, peerId, old.identity);
  requireMatch(hub.file === live.file && next.identity.equals(old.identity) &&
    next.value.control_plane_url === controlPlaneUrl && next.value.biscuit !== old.value.biscuit &&
    next.value.trusted_keys.some(k => k.public_key === live.current) &&
    next.value.trusted_keys.every(k => live.known.has(k.public_key)) &&
    next.value.issued_under_keys.includes(live.current));
  signedBy(next.value, peerId, new Set([live.current]));
  verifyKeys(await call("/keys", signal), live.current, live.valid);
  requireMatch((await exported("after")).stamp === next.stamp && snapshot.version === (await original()).version);
  signal.throwIfAborted();
  // A rename at the selected path must never direct --yes at a different
  // identity. Pin the verified inode in the private workspace for stock's
  // bbolt-locked import. Never replace or write database bytes ourselves.
  const pinned = join(dir, "pinned");
  await mkdir(pinned, { mode: 0o700 });
  const file = join(pinned, "agent.db");
  await link(join(dataDir, "agent.db"), file);
  try {
    const target = await owned(file, "secret", 2n);
    requireMatch(target.dev === snapshot.dev && target.ino === snapshot.ino);
    const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      requireMatch(target.size === BigInt(snapshot.data.length) && snapshot.data.equals(await handle.readFile()));
    } finally { await handle.close(); }
    signal.throwIfAborted();
    requireMatch(await state("import", "after", pinned) === peerId);
  } finally { await rm(file, { force: true }); }
  const installed = await original();
  requireMatch(installed.dev === snapshot.dev && installed.ino === snapshot.ino);
  const check = join(dir, "check");
  await mkdir(check, { mode: 0o700 });
  await writeFile(join(check, "agent.db"), installed.data, { mode: 0o600, flag: "wx" });
  requireMatch(await state("export", "installed", check) === peerId);
  const confirmed = await exported("installed");
  requireMatch(confirmed.identity.equals(next.identity) && confirmed.value.control_plane_url === controlPlaneUrl &&
    confirmed.value.biscuit === next.value.biscuit && confirmed.value.trusted_keys.some(k => k.public_key === live.current));
  return { peerId };
}

export async function repairLocalEnrollment(input: Repair): Promise<{ peerId: string }> {
  try {
    const signal = AbortSignal.any([input.signal, AbortSignal.timeout(45_000)]);
    signal.throwIfAborted();
    const dir = await mkdtemp(join(tmpdir(), "am-repair-stage-"));
    try { return await repair(input, dir, signal); }
    finally { await rm(dir, { recursive: true, force: true }); }
  } catch {
    throw new MeshError("FORBIDDEN", "Local enrollment could not be verified or repaired safely.", 403);
  }
}

/** Verify a stopped follower's enrollment offline. Never open the original store with the CLI. */
export async function inspectLegacyEnrollment(dataDir: string, nodePath: string, signal: AbortSignal,
  verifyExecutable: () => Promise<void>) {
  const ca = await certificate(dataDir);
  const snapshot = await readProfileFile(join(dataDir, "agent.db"), 64 * 1024 * 1024);
  const dir = await mkdtemp(join(tmpdir(), "mesh-enrollment-"));
  try {
    await writeFile(join(dir, "agent.db"), snapshot.data, { mode: 0o600, flag: "wx" });
    const { state, exported } = stateFiles(nodePath, dir, dir, signal);
    await verifyExecutable();
    const peerId = await state("export", "member");
    const { value, identity } = await exported("member");
    memberPublicKey(identity);
    signedBy(value, peerId, new Set(value.issued_under_keys));
    const url = new URL(value.control_plane_url);
    const name = url.hostname;
    requireMatch(url.protocol === "https:" && value.control_plane_url.toLowerCase() === url.origin &&
      Date.now() >= Date.parse(ca.validFrom) && Date.now() < Date.parse(ca.validTo));
    if (isIPv4(name)) {
      requireMatch(/^(?:127\.0\.0\.1$|10\.|172\.(?:1[6-9]|2\d|3[01])\.|192\.168\.)/.test(name) && ca.checkIP(name));
    } else {
      requireMatch((name === "localhost" || /^[a-z0-9][a-z0-9-]{0,62}\.local$/.test(name)) &&
        ca.checkHost(name, { subject: "never", wildcards: false }));
    }
    const routers = new Set(value.router_addresses?.map(address => /\/p2p\/([A-Za-z0-9]{32,128})$/.exec(address)?.[1]));
    const [router] = routers;
    requireMatch(routers.size === 1 && router);
    return { peerId, router, ca, origin: value.control_plane_url, version: snapshot.version,
      upgradeDns: value.router_addresses?.length === 1 && value.router_addresses[0]!.startsWith("/dns4/" + name + "/tcp/"),
      loopback: name === "127.0.0.1" || name === "localhost" };
  } finally { await rm(dir, { recursive: true, force: true }); }
}

function sanHosts(cert: X509Certificate) {
  const raw = cert.subjectAltName ?? "";
  const dns = [...raw.matchAll(/DNS:([^,\s]+)/gi)].map(match => match[1]!.toLowerCase());
  const ips = [...raw.matchAll(/IP Address:([^,\s]+)/gi)].map(match => match[1]!);
  return [...new Set([...dns, ...ips])];
}

function coveredHost(cert: X509Certificate, host: string) {
  return isIPv4(host) ? !!cert.checkIP(host) : !!cert.checkHost(host, { subject: "never", wildcards: false });
}

const lookupWorker = `
const { parentPort, workerData } = require("node:worker_threads");
require("node:dns").lookup(workerData.host, { all: true, order: "ipv4first" }, (error, result) => {
  parentPort.postMessage(error ? null : result.map(row => row.address));
});
`;

async function resolveHost(host: string, signal: AbortSignal) {
  if (isIPv4(host)) return [host];
  const timeout = AbortSignal.any([signal, AbortSignal.timeout(2_000)]);
  if (timeout.aborted) return undefined;
  return await new Promise<string[] | undefined>(resolve => {
    let worker: Worker | undefined;
    const finish = (value?: string[] | null) => {
      timeout.removeEventListener("abort", onAbort);
      void worker?.terminate();
      resolve(value ?? undefined);
    };
    const onAbort = () => finish();
    try { worker = new Worker(lookupWorker, { eval: true, workerData: { host } }); }
    catch { finish(); return; }
    timeout.addEventListener("abort", onAbort, { once: true });
    worker.once("message", finish);
    worker.once("error", () => finish());
  });
}

// Keep the hostname dual-stack after a successful probe. A dns4 route would
// discard a working IPv6 answer on the next dial, even with the same hub URL.
export function relocatedCredential(raw: unknown, next: string, router: string) {
  const value = credential.parse(raw);
  const { hostname, port } = new URL(next);
  const kind = isIPv4(hostname) ? "ip4" : "dns";
  const [address] = value.router_addresses ?? [];
  requireMatch(value.router_addresses?.length === 1 && address?.endsWith("/p2p/" + router));
  const prefix = /^\/(?:ip4|dns4|dns)\/[^/]+\/tcp\/\d+/i;
  requireMatch(address && prefix.test(address));
  const route = next === value.control_plane_url
    ? address.replace(/^\/dns4\//, "/dns/")
    : address.replace(prefix, `/${kind}/${hostname}/tcp/${port}`);
  return { ...value, control_plane_url: next, router_addresses: [route] };
}

// Stock v0.4.0 ControlPlaneInfoResponse has length-delimited fields. Only
// router_addresses (4) advertises routes. IDs also occur in banned_peer_ids (5).
function advertisesRouter(body: Buffer, router: string) {
  let offset = 0;
  function varint() {
    let value = 0;
    for (let scale = 1; scale <= 16384; scale *= 128) {
      requireMatch(offset < body.length);
      const byte = body[offset++]!;
      value += (byte & 127) * scale;
      if (byte < 128) return value;
    }
    throw new Error();
  }
  let found = false;
  while (offset < body.length) {
    const tag = varint();
    requireMatch(tag >= 10 && tag % 8 === 2);
    const size = varint();
    const end = offset + size;
    requireMatch(end <= body.length);
    if (tag === 34 && body[offset] === 47 && body.toString("utf8", offset, end).endsWith("/p2p/" + router)) found = true;
    offset = end;
  }
  return found;
}

export async function legacyHubReachable(origin: string, cert: X509Certificate, router: string, signal: AbortSignal) {
  const url = new URL(origin);
  const host = url.hostname;
  if (url.protocol !== "https:" || origin.toLowerCase() !== url.origin || !coveredHost(cert, host)) return false;
  const addresses = await resolveHost(host, signal);
  if (!addresses?.length || signal.aborted) return false;
  const stop = new AbortController();
  const deadline = AbortSignal.any([signal, stop.signal, AbortSignal.timeout(2_000)]);
  try {
    await Promise.any([...new Set(addresses)].map(async address => {
      const info = await hubRequest({ url, address }, cert, "")("/info", deadline);
      requireMatch(advertisesRouter(info, router));
    }));
    return true;
  } catch { return false; }
  finally { stop.abort(); }
}

/** Keep the enrolled identity and rewrite a stale hub URL after the pinned certificate still identifies the same router. */
export async function refreshLegacyControlPlane(dataDir: string, nodePath: string, signal: AbortSignal,
  verifyExecutable: () => Promise<void>) {
  const current = await inspectLegacyEnrollment(dataDir, nodePath, signal, verifyExecutable);
  const port = new URL(current.origin).port;
  requireMatch(port);
  const currentHost = new URL(current.origin).hostname.toLowerCase();
  const names = sanHosts(current.ca).filter(host =>
    coveredHost(current.ca, host) && (isIPv4(host)
      ? /^(?:127\.0\.0\.1$|10\.|172\.(?:1[6-9]|2\d|3[01])\.|192\.168\.)/.test(host)
      : host === "localhost" || /^[a-z0-9][a-z0-9-]{0,62}\.local$/.test(host)));
  let next: string | undefined;
  for (const host of names.filter(host => !isIPv4(host))) {
    const origin = "https://" + host + ":" + port;
    if (await legacyHubReachable(origin, current.ca, current.router, signal)) { next = origin; break; }
  }
  if (!next && isIPv4(currentHost) && await legacyHubReachable(current.origin, current.ca, current.router, signal)) return false;
  if (!next) {
    for (const host of names.filter(host => host !== currentHost && isIPv4(host))) {
      const origin = "https://" + host + ":" + port;
      if (await legacyHubReachable(origin, current.ca, current.router, signal)) { next = origin; break; }
    }
  }
  if (!next || (next === current.origin && !current.upgradeDns)) return false;
  const snapshot = await readProfileFile(join(dataDir, "agent.db"), 64 * 1024 * 1024);
  const dir = await mkdtemp(join(tmpdir(), "mesh-relocate-"));
  try {
    await writeFile(join(dir, "agent.db"), snapshot.data, { mode: 0o600, flag: "wx" });
    const { state, exported } = stateFiles(nodePath, dir, dir, signal);
    await verifyExecutable();
    const peerId = await state("export", "before");
    requireMatch(peerId === current.peerId);
    const old = await exported("before");
    const updated = relocatedCredential(old.value, next, current.router);
    await writeFile(join(dir, "before", "credential.json"), JSON.stringify(updated), { mode: 0o600 });
    requireMatch(snapshot.version === (await readProfileFile(join(dataDir, "agent.db"), 64 * 1024 * 1024)).version);
    signal.throwIfAborted();
    requireMatch(await state("import", "before", dataDir) === peerId);
    const installed = await inspectLegacyEnrollment(dataDir, nodePath, signal, verifyExecutable);
    requireMatch(installed.peerId === current.peerId && installed.router === current.router &&
      installed.origin === next && installed.ca.fingerprint256 === current.ca.fingerprint256);
    return true;
  } finally { await rm(dir, { recursive: true, force: true }); }
}
