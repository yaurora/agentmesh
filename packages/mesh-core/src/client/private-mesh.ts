import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, mkdir, mkdtemp, readdir, rm, rmdir, symlink, unlink } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { createServer } from "node:net";
import { isAbsolute, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { ensureOwnerDirectory, readOwnerBytes, readOwnerFile, writeOwnerBytes, writeOwnerFile } from "../anchor/storage.js";
import { nodeMeshInfoSchema } from "../config/node.js";
import { MeshError } from "./errors.js";
import { connect, request } from "./transport.js";

const yaml = Buffer.from("version: v1alpha1\nservices: []\n");
const roles = ["node", "router"].map(role => ({ name: "mesh:role:" + role, allowed_services: ["system://mesh.catalog"] }));
const policy = Buffer.from(JSON.stringify({ roles: roles.map(role => ({ ...role, allowed_publish: [] })) }));
const peer = z.string().regex(/^[A-Za-z0-9]{32,128}$/);
const hash = (data: Buffer) => createHash("sha256").update(data).digest("hex");
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const binding = z.strictObject({
  version: z.literal(1), port: z.int().min(1).max(65535), router: peer, peerId: peer,
  routerKey: digest, admin: digest, hubDb: z.string(), nodeDb: z.string(),
});
type Binding = z.infer<typeof binding>;
type Options = { root: string; onePath: string; nodePath: string; signal: AbortSignal };

function check(ok: unknown): asserts ok {
  if (!ok) throw new MeshError("FORBIDDEN", "Private mesh ownership or policy check failed.", 403);
}

async function database(file: string) {
  const s = await lstat(file, { bigint: true });
  check(s.isFile() && s.nlink === 1n && s.size > 0n && s.uid === BigInt(process.geteuid!()) && (s.mode & 0o777n) === 0o600n);
  return s.dev + ":" + s.ino;
}

// Only discard an interrupted first enrollment in the directory that created it.
// Validate the entire layout before unlinking anything. Never recursively erase
// unknown files, follow symlinks or apply this to a sealed profile.
async function discardSetup(root: string, marker: string) {
  const adminHash = marker.slice(-64);
  const files: string[] = [], dirs: string[] = [];
  const allowed = {
    hub: /^(?:admin-token|router\.key|agentmesh\.db(?:-shm|-wal|-journal)?)$/,
    node: /^(?:agent\.db|agentmesh\.sock|usage\.db(?:-shm|-wal|-journal)?)$/,
  };
  const partial = /\.[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
  const names = await readdir(root);
  check(names.includes(marker) && !names.includes("profile.json"));
  for (const name of names) {
    if (name === "run.lock") continue;
    const path = join(root, name);
    const info = await lstat(path);
    check(info.uid === process.geteuid!());
    if (name === marker || name === "hub" || name === "node") {
      check(info.isDirectory() && (info.mode & 0o777) === 0o700);
      if (name === marker) {
        check(!(await readdir(path)).length);
        continue;
      }
      check(name === "hub" || name === "node");
      for (const child of await readdir(path)) {
        const file = join(path, child);
        const stat = await lstat(file);
        check(allowed[name].test(child.replace(partial, "")) && stat.uid === info.uid &&
          (stat.isFile() || (child === "agentmesh.sock" && stat.isSocket())));
        if (child === "admin-token") {
          const secret = await readOwnerBytes(file, 256);
          check(secret && hash(secret) === adminHash);
        }
        files.push(file);
      }
      dirs.push(path);
    } else {
      check(info.isFile() && ["agentmesh-node.yaml", "policy.json", "bootstrap-token", "profile.json"]
        .includes(name.replace(partial, "")));
      files.push(path);
    }
  }
  // Keep the token fingerprint verifiable until all other files are gone.
  const admin = join(root, "hub", "admin-token");
  check(files.includes(admin) || files.every(path => path.startsWith(admin + ".")));
  for (const file of files) if (file !== admin) await unlink(file);
  if (files.includes(admin)) await unlink(admin);
  for (const dir of dirs) await rmdir(dir);
  await rmdir(join(root, marker));
}

// No proxy, redirects or inherited credentials. Only contact the port reported by our live child.
async function admin(port: number, token: string, signal: AbortSignal, action: "policy" | "enrollments" | "bootstrap-tokens" | "mint" | { revoke: string } = "policy"): Promise<unknown> {
  const revoke = typeof action === "object";
  const mint = action === "mint";
  const response = await new Promise<import("node:http").IncomingMessage>((resolve, reject) => {
    const req = httpRequest({
      host: "127.0.0.1", port, agent: false, signal, method: revoke ? "DELETE" : mint ? "POST" : "GET",
      path: revoke ? "/admin/bootstrap-tokens/" + action.revoke : mint ? "/admin/bootstrap-tokens" : "/admin/" + action,
      headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
    }, resolve);
    req.on("error", reject);
    req.end(mint ? JSON.stringify({ role: "mesh:role:node", ttl_hours: 1, max_usages: 1 }) : undefined);
  });
  let body = "";
  for await (const chunk of response) {
    body += chunk;
    check(body.length <= (action === "bootstrap-tokens" ? 4_194_304 : 16384));
  }
  if (revoke) {
    check(response.statusCode === 204);
    return;
  }
  check(response.statusCode === (mint ? 201 : 200));
  return JSON.parse(body);
}

export function launch(bin: string, args: string[], cwd: string, end: AbortController): {
  exited: AbortSignal;
  match(pattern: RegExp, signal: AbortSignal): Promise<RegExpExecArray>;
  stop(): Promise<void>;
} {
  const child = spawn(bin, args, { cwd, stdio: ["ignore", "pipe", "ignore"],
    env: { HOME: cwd, TMPDIR: cwd, PATH: "/usr/bin:/bin" } });
  const exited = new AbortController();
  let banner = "";
  child.stdout.on("data", data => { if (banner.length < 16384) banner += data; });
  const closed = new Promise<void>(resolve => {
    child.once("error", () => end.abort());
    child.once("exit", () => { exited.abort(); end.abort(); });
    child.once("close", () => { end.abort(); resolve(); });
  });
  return {
    exited: exited.signal,
    async match(pattern: RegExp, signal: AbortSignal) {
      while (true) {
        signal.throwIfAborted();
        const found = pattern.exec(banner);
        if (found) { banner = ""; child.stdout.removeAllListeners("data"); child.stdout.resume(); return found; }
        await sleep(50, undefined, { signal });
      }
    },
    async stop() {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
      const timer = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      }, 3000);
      try { await closed; } finally { clearTimeout(timer); }
    },
  };
}

export async function attached(dataDir: string, peerId: string, router: string, signal: AbortSignal) {
  while (true) {
    signal.throwIfAborted();
    const socket = await connect({ dataDir, transport: "unix" });
    try {
      await request(socket, "/readyz", signal);
      const mesh = nodeMeshInfoSchema.parse(await request(socket, "/debug/mesh-info", signal));
      check(mesh.peer_id === peerId);
      if (mesh.attached_routers.length) {
        check(mesh.attached_routers.length === 1 && mesh.attached_routers[0] === router);
        return;
      }
    } catch (error) {
      if (!(error instanceof MeshError && error.code === "UNREADY")) throw error;
    }
    await sleep(100, undefined, { signal });
  }
}

/** Own only a fresh, private v0.4.0 loopback profile. Binary verification belongs to the installing host. */
export async function startPrivateMesh({ root, onePath, nodePath, signal }: Options) {
  const cancel = new AbortController();
  const lifetime = AbortSignal.any([signal, cancel.signal]);
  const lock = join(root, "run.lock");
  const hub = join(root, "hub"), node = join(root, "node");
  const profile = join(root, "profile.json"), configPath = join(root, "agentmesh-node.yaml");
  const policyPath = join(root, "policy.json"), tokenPath = join(root, "bootstrap-token");
  let dataDir = node, alias: string | undefined;
  let lockDb: import("node:sqlite").DatabaseSync | undefined;
  let setup: string | undefined;
  let pin: Binding | undefined;

  // Bridge verifies the release on activation. Pin those exact bytes across restarts.
  const binaries = new Map<string, string>();
  async function verifyBinary(path: string, signal: AbortSignal) {
    check((await lstat(path)).isFile());
    const sha = createHash("sha256");
    for await (const chunk of createReadStream(path, { signal })) sha.update(chunk);
    const digest = sha.digest("hex");
    check(!binaries.has(path) || binaries.get(path) === digest);
    binaries.set(path, digest);
    signal.throwIfAborted();
  }

  async function credentials() {
    const adminToken = await readOwnerBytes(join(hub, "admin-token"), 256);
    const routerKey = await readOwnerBytes(join(hub, "router.key"), 4096);
    check(adminToken && routerKey && /^mesh_adm_[a-f0-9]{32}$/.test(adminToken.toString().trim()));
    return { token: adminToken.toString().trim(), admin: hash(adminToken), routerKey: hash(routerKey) };
  }

  async function session() {
    const end = new AbortController();
    const running = AbortSignal.any([lifetime, end.signal]);
    const startup = AbortSignal.any([running, AbortSignal.timeout(20_000)]);
    const children: ReturnType<typeof launch>[] = [];
    let revoke: (() => Promise<unknown>) | undefined;
    let tokenWritten = false;
    async function clearToken() {
      try {
        if (revoke) await revoke();
      } finally {
        // The next owned hub startup revokes outstanding node tokens by ID.
        revoke = undefined;
        if (tokenWritten) await rm(tokenPath, { force: true });
        tokenWritten = false;
      }
    }
    const close = async () => {
      try { await clearToken(); }
      finally {
        end.abort();
        await Promise.all(children.map(child => child.stop()));
      }
    };
    try {
      check((await readOwnerBytes(policyPath, 4096))?.equals(policy) && (await readOwnerBytes(configPath, 4096))?.equals(yaml));
      if (pin) {
        const keys = await credentials();
        check(keys.admin === pin.admin && keys.routerKey === pin.routerKey &&
          await database(join(hub, "agentmesh.db")) === pin.hubDb && await database(join(node, "agent.db")) === pin.nodeDb);
        // Don't start a second hub against a running profile. Only the child's
        // successful bind and matching banner below authorize admin requests.
        const port = pin.port;
        await new Promise<void>((resolve, reject) => {
          const probe = createServer();
          probe.once("error", reject);
          probe.listen(port, "127.0.0.1", () => probe.close(error => error ? reject(error) : resolve()));
        });
      }
      await verifyBinary(onePath, startup);
      const one = launch(onePath, ["--data-dir", hub, "--bind-address", "127.0.0.1", "--port", String(pin?.port ?? 0),
        ...(pin ? ["--control-plane-manual-enrollment"] : []),
        "--admin-token-path", join(hub, "admin-token"), "--policy-file", policyPath, "--no-join-token", "--enroll-qr=false"], hub, end);
      children.push(one);
      const banner = await one.match(/^API URL:\s+http:\/\/127\.0\.0\.1:(\d+)\s[\s\S]*?^Router Peer:\s+(\w+)\s/m, startup);
      const port = Number(banner[1]), router = peer.parse(banner[2]);
      check(!pin || (pin.port === port && pin.router === router));
      const { token, admin: adminDigest, routerKey } = await credentials();
      const active = z.strictObject({ roles: z.array(z.object({ name: z.string() }).passthrough()).length(2) })
        .parse(await admin(port, token, startup));
      check(isDeepStrictEqual(active.roles.sort((a, b) => a.name.localeCompare(b.name)), roles));

      if (pin) {
        // With auto-approval disabled stock will only re-mint after proof of possession
        // of an already-approved identity. Never approve a replacement node.
        const enrolled = z.object({ requests: z.array(z.object({ peer_id: peer,
          status: z.literal("ENROLLMENT_STATUS_APPROVED") })).min(1).max(2) })
          .parse(await admin(port, token, startup, "enrollments"));
        const ids = new Set(enrolled.requests.map(row => row.peer_id));
        check(ids.has(pin.peerId) && (ids.size === 1 || ids.has(pin.router)));
        // A crash can interrupt minting even before the token file exists.
        // Only node tokens belong to this launcher. Leave router credentials alone.
        const { tokens } = z.object({ tokens: z.array(z.object({
          id: digest, role: z.string(), usages_count: z.int().nonnegative().default(0), revoke_time: z.string().optional(),
        })).max(16384).default([]) }).parse(await admin(port, token, startup, "bootstrap-tokens"));
        for (const entry of tokens) {
          if (entry.role === "mesh:role:node" && !entry.usages_count && !entry.revoke_time) {
            await admin(port, token, startup, { revoke: entry.id });
          }
        }
        const orphan = await readOwnerBytes(tokenPath, 128);
        if (orphan) {
          check(/^mesh-bt-[a-f0-9]{32}$/.test(orphan.toString()));
          await unlink(tokenPath);
        }
      }
      {
        const minted = z.object({ id: digest, token: z.string().regex(/^mesh-bt-[a-f0-9]{32}$/), role: z.literal("mesh:role:node") })
          .parse(await admin(port, token, startup, "mint"));
        check(hash(Buffer.from(minted.token)) === minted.id);
        revoke = () => one.exited.aborted ? Promise.resolve() :
          admin(port, token, AbortSignal.any([one.exited, AbortSignal.timeout(2000)]), { revoke: minted.id });
        tokenWritten = await writeOwnerBytes(tokenPath, Buffer.from(minted.token), true);
        check(tokenWritten);
      }
      await verifyBinary(nodePath, startup);
      const agent = launch(nodePath, ["run", "--data-dir", node, "--config", configPath,
        "--control-plane", "http://127.0.0.1:" + port, "--bootstrap-token-path", tokenPath,
        "--bind-addr", "", "--operator-socket-path", "", "--socket-path", "agentmesh.sock",
        "--allow-loopback", "--listen", "/ip4/127.0.0.1/tcp/0", "--announce-private=false",
        "--monitor-interval", "15s"], node, end);
      children.push(agent);
      const peerId = peer.parse((await agent.match(/^PeerID:\s+(\w+)\s/m, startup))[1]);
      await clearToken();
      await attached(dataDir, peerId, router, startup);
      const actual = binding.parse({ version: 1, port, peerId, router, admin: adminDigest, routerKey,
        hubDb: await database(join(hub, "agentmesh.db")), nodeDb: await database(join(node, "agent.db")) });
      if (pin) check(isDeepStrictEqual(pin, actual));
      else {
        check(await writeOwnerFile(profile, actual, true));
        pin = actual;
        await rmdir(join(root, setup!));
        setup = undefined;
      }
      startup.throwIfAborted();
      return { peerId, close, running };
    } catch (error) {
      await close();
      throw error;
    }
  }

  async function release() {
    try {
      if (alias) await rm(alias, { recursive: true, force: true });
      if (setup && !pin) await discardSetup(root, setup);
    } finally { lockDb?.close(); }
  }

  try {
    lifetime.throwIfAborted();
    check(process.platform !== "win32" && [root, onePath, nodePath].every(isAbsolute));
    await ensureOwnerDirectory(root);
    const entries = await readdir(root);
    const directory = await lstat(root, { bigint: true });
    const prefix = `.initializing-${directory.dev}-${directory.ino}-`;
    const marker = entries.find(name => name.startsWith(prefix) && digest.safeParse(name.slice(prefix.length)).success);
    check(entries.includes("profile.json") || marker || entries.every(name => name === "run.lock"));
    // An exclusive SQLite transaction holds a kernel lock until close or process
    // death. Never infer liveness from the lock directory, a PID or its age.
    await ensureOwnerDirectory(lock);
    const owners = await readdir(lock);
    check(owners.every(name => name === "owner.sqlite" || name === "owner.sqlite-journal"));
    if (owners.includes("owner.sqlite-journal")) {
      check(owners.includes("owner.sqlite"));
      await readOwnerBytes(join(lock, "owner.sqlite-journal"), 65536);
    }
    const file = join(lock, "owner.sqlite");
    if (!owners.length) check(await writeOwnerBytes(file, Buffer.alloc(0), true));
    const stat = await lstat(file);
    check(stat.isFile() && stat.nlink === 1 && stat.uid === process.geteuid!() && (stat.mode & 0o777) === 0o600);
    const { DatabaseSync } = await import("node:sqlite");
    lockDb = new DatabaseSync(file);
    lockDb.exec("BEGIN EXCLUSIVE");
    pin = await readOwnerFile(profile, binding);
    if (!pin) {
      if (marker) await discardSetup(root, marker);
      check((await readdir(root)).length === 1);
      const secret = Buffer.from("mesh_adm_" + randomBytes(16).toString("hex"));
      const name = prefix + hash(secret);
      await mkdir(join(root, name), { mode: 0o700 });
      setup = name;
      await mkdir(hub, { mode: 0o700 });
      await mkdir(node, { mode: 0o700 });
      check(await writeOwnerBytes(join(hub, "admin-token"), secret, true));
      check(await writeOwnerBytes(join(hub, "agentmesh.db"), Buffer.alloc(0), true));
      check(await writeOwnerBytes(policyPath, policy, true));
      check(await writeOwnerBytes(configPath, yaml, true));
    }
    await ensureOwnerDirectory(hub);
    await ensureOwnerDirectory(node);
    // Darwin limits Unix socket paths to 103 bytes. Keep the database in the persistent profile.
    if (Buffer.byteLength(join(node, "agentmesh.sock")) > 103) {
      alias = await mkdtemp("/tmp/am-socket-");
      dataDir = join(alias, "node");
      await symlink(node, dataDir);
    }
    const current = await session();
    const peerId = current.peerId;
    const done = supervise(current, session, lifetime, release);
    return { dataDir, configPath, peerId, async stop() {
      cancel.abort();
      if (!await done) throw new MeshError("UNREADY", "Private network cleanup failed.", 503);
    } };
  } catch {
    await release().catch(() => {});
    throw new MeshError("UNREADY", "Private network could not start safely.", 503);
  }
}

interface Session {
  running: AbortSignal;
  close(): Promise<void>;
}

export function supervise(current: Session, session: () => Promise<Session>, lifetime: AbortSignal,
  release: () => Promise<void>, retryable?: (error: unknown) => boolean) {
  return (async () => {
    try {
      let retries = 0;
      while (true) {
        const started = Date.now();
        if (!current.running.aborted) {
          await new Promise<void>(resolve => current.running.addEventListener("abort", () => resolve(), { once: true }));
        }
        await current.close();
        if (Date.now() - started >= 60_000) retries = 0;
        while (true) {
          if (lifetime.aborted || (!retryable && retries >= 4)) return;
          try {
            await sleep(Math.min(60_000, 500 * 2 ** Math.min(retries++, 7)), undefined, { signal: lifetime });
            current = await session();
            break;
          } catch (error) {
            if (retryable && !retryable(error)) return;
          }
        }
      }
    } finally { await release(); }
  })().then(() => true, () => false);
}
