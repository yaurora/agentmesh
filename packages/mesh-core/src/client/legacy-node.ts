import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdtemp, open, rm, writeFile } from "node:fs/promises";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { parseDocument } from "yaml";
import { z } from "zod";
import { requireExternalNodeBinding, type NodeConfig } from "../config/node.js";
import { MeshError } from "./errors.js";
import { inspectLegacyEnrollment, readProfileFile } from "./local-enrollment.js";
import { attached, launch, supervise } from "./private-mesh.js";

type Options = {
  dataDir: string;
  nodePath: string;
  config: NodeConfig;
  signal: AbortSignal;
  canStart: (signal: AbortSignal) => Promise<boolean>;
};

const legacyConfig = z.strictObject({
  version: z.literal("v1alpha1"),
  labels: z.record(z.string(), z.string()),
  services: z.tuple([z.strictObject({
    type: z.literal("mcp"), name: z.string(), target_url: z.string(), target_auth_path: z.string(),
  })]),
  attenuation: z.strictObject({
    policies: z.array(z.string()).min(1), checks: z.array(z.string()).optional(), rules: z.array(z.string()).optional(),
    require_task_scope: z.boolean().optional(), max_task_ttl: z.string().optional(),
  }),
});

function check(ok: unknown): asserts ok {
  if (!ok) throw new MeshError("FORBIDDEN", "Could not verify the existing node identity and restricted service binding.", 403);
}

async function executable(path: string, signal: AbortSignal) {
  check(isAbsolute(path));
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const s = await file.stat({ bigint: true });
    check(s.isFile() && s.uid === BigInt(process.geteuid!()) && !(s.mode & 0o022n) && s.nlink === 1n);
    const sha = createHash("sha256");
    for await (const chunk of file.createReadStream({ autoClose: false, signal })) sha.update(chunk);
    const verify = async () => {
      const now = await lstat(path, { bigint: true });
      check(now.dev === s.dev && now.ino === s.ino && now.ctimeNs === s.ctimeNs);
      signal.throwIfAborted();
    };
    await verify();
    return { digest: sha.digest("hex"), verify };
  } finally { await file.close(); }
}

async function exclusive(tokenPath: string) {
  const file = join(dirname(tokenPath), ".legacy-node.sqlite");
  await writeFile(file, "", { flag: "wx", mode: 0o600 }).catch(error => {
    if (error.code !== "EEXIST") throw error;
  });
  const s = await lstat(file);
  check(s.isFile() && s.nlink === 1 && s.uid === process.geteuid!() && (s.mode & 0o7777) === 0o600 && s.size === 0);
  const { DatabaseSync } = await import("node:sqlite");
  const lock = new DatabaseSync(file);
  try { lock.exec("BEGIN EXCLUSIVE"); }
  catch (error) { lock.close(); throw error; }
  return lock;
}

// Stock may replace a stale socket on bind. Never let it displace a live listener.
async function staleSocket(path: string, signal: AbortSignal) {
  const s = await lstat(path, { bigint: true }).catch(error => { if (error.code !== "ENOENT") throw error; });
  if (!s) return;
  check(s.isSocket() && s.uid === BigInt(process.geteuid!()) && (s.mode & 0o777n) === 0o600n);
  const stale = await new Promise<boolean>(resolve => {
    const socket = createConnection({ path, signal });
    socket.once("connect", () => { socket.destroy(); resolve(false); });
    socket.once("error", (e: NodeJS.ErrnoException) => resolve(e.code === "ECONNREFUSED"));
  });
  check(stale);
  return s;
}

/** Resume one pre-enrolled, dedicated Unix node. The host selects the profile and verifies the managed binary. */
export async function startLegacyNode({ dataDir, nodePath, config, signal, canStart }: Options) {
  const cancel = new AbortController();
  const lifetime = AbortSignal.any([signal, cancel.signal]);
  const db = join(dataDir, "agent.db"), yaml = join(dataDir, "agentmesh-node.yaml"), socket = join(dataDir, "agentmesh.sock");
  let lock: Awaited<ReturnType<typeof exclusive>> | undefined;
  let pin: string | undefined, binaryPin: string | undefined;

  async function session() {
    const end = new AbortController();
    const running = AbortSignal.any([lifetime, end.signal]);
    const startup = AbortSignal.any([running, AbortSignal.timeout(20_000)]);
    let child: ReturnType<typeof launch> | undefined;
    let folder: string | undefined;
    const close = async () => {
      end.abort();
      try { await child?.stop(); }
      finally { if (folder) await rm(folder, { recursive: true, force: true }); }
    };
    try {
      startup.throwIfAborted();
      await requireExternalNodeBinding(dataDir, config);
      const file = await readProfileFile(yaml, 1_048_576);
      const doc = parseDocument(file.data.toString(), { logLevel: "silent" });
      check(!doc.errors.length && !doc.warnings.length);
      const [service] = legacyConfig.parse(doc.toJS({ maxAliasCount: 0 })).services;
      check(service.name === config.mcpServiceName && service.target_auth_path === config.tokenPath &&
        service.target_url === "http://127.0.0.1:" + config.bridgePort + "/mcp");
      lock ??= await exclusive(config.tokenPath);
      const binary = await executable(nodePath, startup);
      binaryPin ??= binary.digest;
      check(binaryPin === binary.digest);
      const enrollment = await inspectLegacyEnrollment(dataDir, nodePath, startup, binary.verify);
      const { peerId, router, origin, ca, loopback } = enrollment;
      const actual = JSON.stringify([peerId, router, origin, ca.fingerprint256, file.version]);
      check(!pin || pin === actual);
      folder = await mkdtemp(join(tmpdir(), "mesh-session-"));
      const configPath = join(folder, "agentmesh-node.yaml"), crt = join(folder, "hub.crt");
      await writeFile(configPath, file.data, { mode: 0o600, flag: "wx" });
      await writeFile(crt, ca.toString(), { mode: 0o600, flag: "wx" });
      const old = await staleSocket(socket, startup);
      await requireExternalNodeBinding(dataDir, config);
      check(file.version === (await readProfileFile(yaml, 1_048_576)).version &&
        enrollment.version === (await readProfileFile(db, 64 * 1024 * 1024)).version);
      check(await canStart(startup) === true);
      await binary.verify();
      child = launch(nodePath, ["run", "--data-dir", dataDir, "--config", configPath, "--ca-cert", crt,
        "--bind-addr", "", "--operator-socket-path", "", "--socket-path", "agentmesh.sock",
        "--listen", "/ip4/127.0.0.1/tcp/0", "--announce-private=false", "--monitor-interval", "15s",
        ...(loopback ? ["--allow-loopback"] : [])], dataDir, end);
      await binary.verify();
      check((await child.match(/^PeerID:\s+(\w+)\s/m, startup))[1] === peerId);
      const current = await lstat(socket, { bigint: true });
      check(!old || current.ino !== old.ino || current.ctimeNs !== old.ctimeNs);
      await attached(dataDir, peerId, router, startup);
      startup.throwIfAborted();
      pin = actual;
      return { peerId, running, close };
    } catch (error) {
      await close();
      if (child && !(error instanceof MeshError && error.code === "FORBIDDEN")) {
        throw new MeshError("UNREACHABLE", "The enrolled node could not attach. Check the original hub, router and signing-key rotation.", 503);
      }
      check(false);
    }
  }

  try {
    const first = await session();
    const done = supervise(first, session, lifetime, async () => lock?.close(),
      error => error instanceof MeshError && error.code === "UNREACHABLE");
    return { peerId: first.peerId, done, async stop() {
      cancel.abort();
      if (!await done) throw new MeshError("UNREACHABLE", "Node shutdown failed.", 503);
    } };
  } catch (error) {
    lock?.close();
    throw error;
  }
}
