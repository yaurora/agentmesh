import { spawn, type ChildProcess } from "node:child_process";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { accessSync, constants, existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, rename, rm, stat, unlink, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { homedir } from "node:os";
import type { Duplex } from "node:stream";
import { delimiter, join } from "node:path";
import {
  MAX_TCP_FRAME_BYTES,
  TUNNEL_UUID_RE,
  sanitizeTransferErrorText,
  type TransferTunnelProtocol,
} from "@agentmesh/core";

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const ROOM_MAX_PENDING_FRAMES = 32;
const ROOM_MAX_PENDING_BYTES = 4 * 1024 * 1024;
const HEALTH_POLL_INTERVAL_MS = 300;
const HEALTH_REQUEST_TIMEOUT_MS = 3_000;
const HEALTH_FALLBACK_DELAY_MS = 1_200;
const KILL_GRACE_MS = 2_000;
const MIN_CLOUDFLARED_BYTES = 1_000_000;
const AUTH_TTL_MS = 5 * 60_000;
const AUTH_URL_WAIT_MS = 8_000;
const CLI_CMD_TIMEOUT_MS = 30_000;
const TRY_CLOUDFLARE_RE = /https:\/\/([a-z0-9-]+\.trycloudflare\.com)/i;
const DASH_AUTH_URL_RE = /https:\/\/dash\.cloudflare\.com\/[^\s"'<>]+/i;
const CLOUDFLARED_VERSION_RE = /version\s+([0-9][0-9A-Za-z._-]{0,40})/i;
const TUNNEL_UUID_IN_TEXT_RE = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i;

export class TunnelUnavailableError extends Error {
  constructor(message: string, extraRedact?: readonly string[]) {
    super(sanitizeTransferErrorText(message, extraRedact));
    this.name = "TunnelUnavailableError";
  }
}

export interface TunnelWsConnection {
  send(buf: Buffer): void;
  close(): void;
  onFrame: (buf: Buffer) => void;
  onClose: (err?: Error) => void;
}

export interface TunnelLaunchParams {
  localPort: number;
  healthToken: string;
  protocol: TransferTunnelProtocol;
  startupTimeoutMs: number;
  tunnelManaged?: boolean;
  tunnelId?: string;
  tunnelName?: string;
  tunnelHostname?: string;
  binDir?: string;
  cfHomeDir?: string;
  cloudflaredBinOverride?: string;
  signal: AbortSignal;
}

export interface BinaryInspectionResult {
  source: "system" | "plugin" | "none";
  path?: string;
  version?: string;
}

export interface CloudflaredAuthState {
  status: "idle" | "pending" | "authorized" | "failed" | "cancelled";
  authUrl?: string;
  authError?: string;
}

export interface CloudflaredSetupOps {
  inspectBinary(): Promise<BinaryInspectionResult>;
  installBinary(): Promise<BinaryInspectionResult>;
  removeBinary(): Promise<void>;
  hasExternalCert(): boolean;
  hasManagedCert(): boolean;
  hasManagedCredentials(tunnelId?: string): boolean;
  getAuthState(): CloudflaredAuthState;
  startAuth(): Promise<CloudflaredAuthState>;
  cancelAuth(): CloudflaredAuthState;
  provisionManagedTunnel(params: {
    tunnelHostname: string;
    tunnelName: string;
    overwriteDns: boolean;
    signal?: AbortSignal;
  }): Promise<{ tunnelId: string; tunnelName: string; tunnelHostname: string }>;
  disconnectManagedAuth(): Promise<void>;
  dispose(): void;
}

export interface TunnelHandle {
  baseWsUrl: string;
  close(): void;
}

export type TunnelLauncher = (params: TunnelLaunchParams) => Promise<TunnelHandle>;

export interface LocalTransferWsServer {
  port: number;
  healthToken: string;
  pathToken: string;
  close(): void;
}

export function encodeWsFrame(payload: Buffer, opcode = 0x02): Buffer {
  const len = payload.length;
  if (len < 126) {
    const hdr = Buffer.allocUnsafe(2);
    hdr[0] = 0x80 | opcode;
    hdr[1] = len;
    return Buffer.concat([hdr, payload]);
  }
  if (len < 65_536) {
    const hdr = Buffer.allocUnsafe(4);
    hdr[0] = 0x80 | opcode;
    hdr[1] = 126;
    hdr.writeUInt16BE(len, 2);
    return Buffer.concat([hdr, payload]);
  }
  const hdr = Buffer.allocUnsafe(10);
  hdr[0] = 0x80 | opcode;
  hdr[1] = 127;
  hdr.writeBigUInt64BE(BigInt(len), 2);
  return Buffer.concat([hdr, payload]);
}

function sendCloseAndEnd(socket: Duplex): void {
  try {
    if (!socket.destroyed) {
      socket.write(encodeWsFrame(Buffer.alloc(0), 0x08));
      socket.end();
    }
  } catch {
    try { socket.destroy(); } catch {}
  }
}

export function attachWsFrameDecoder(
  socket: Duplex,
  handlers: {
    onMessage(payload: Buffer, opcode: number): void;
    onError(err: Error): void;
  },
): void {
  let buf = Buffer.alloc(0);
  let fragOpcode: number | null = null;
  let fragParts: Buffer[] = [];
  let fragBytes = 0;

  const fail = (message: string) => {
    fragOpcode = null;
    fragParts = [];
    fragBytes = 0;
    handlers.onError(new Error(message));
    try { socket.destroy(); } catch {}
  };

  socket.on("data", chunk => {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    if (bytes.length === 0) return;
    buf = buf.length === 0 ? bytes : Buffer.concat([buf, bytes]);

    while (buf.length >= 2) {
      const b0 = buf[0]!;
      const b1 = buf[1]!;
      const fin = (b0 & 0x80) !== 0;
      const rsv = b0 & 0x70;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let len = b1 & 0x7f;
      let offset = 2;

      if (rsv !== 0) {
        fail("Unsupported WebSocket extension bits.");
        return;
      }
      if (len === 126) {
        if (buf.length < 4) break;
        len = buf.readUInt16BE(2);
        offset = 4;
      } else if (len === 127) {
        if (buf.length < 10) break;
        const bigLen = buf.readBigUInt64BE(2);
        if (bigLen > BigInt(MAX_TCP_FRAME_BYTES)) {
          fail("WebSocket frame exceeds maximum allowed size.");
          return;
        }
        len = Number(bigLen);
        offset = 10;
      }
      if (len > MAX_TCP_FRAME_BYTES) {
        fail("WebSocket frame exceeds maximum allowed size.");
        return;
      }

      const maskLen = masked ? 4 : 0;
      if (buf.length < offset + maskLen + len) break;

      const mask = masked ? buf.subarray(offset, offset + 4) : null;
      offset += maskLen;
      const payload = Buffer.from(buf.subarray(offset, offset + len));
      if (mask) {
        for (let i = 0; i < payload.length; i++) {
          payload[i] = payload[i]! ^ mask[i & 3]!;
        }
      }
      buf = buf.subarray(offset + len);

      // Control frames (may be interleaved inside fragmented messages)
      if (opcode >= 0x08) {
        if (!fin || len > 125) {
          fail("Invalid WebSocket control frame.");
          return;
        }
        if (opcode === 0x08) {
          sendCloseAndEnd(socket);
          return;
        }
        if (opcode === 0x09) {
          try {
            if (!socket.destroyed) socket.write(encodeWsFrame(payload, 0x0a));
          } catch {}
          continue;
        }
        if (opcode === 0x0a) continue;
        fail("Unsupported WebSocket control opcode.");
        return;
      }

      if (opcode === 0x00) {
        if (fragOpcode === null) {
          fail("Unexpected WebSocket continuation frame.");
          return;
        }
        fragBytes += payload.length;
        if (fragBytes > MAX_TCP_FRAME_BYTES) {
          fail("Fragmented WebSocket message exceeds maximum allowed size.");
          return;
        }
        fragParts.push(payload);
        if (fin) {
          const full = Buffer.concat(fragParts, fragBytes);
          const msgOpcode = fragOpcode;
          fragOpcode = null;
          fragParts = [];
          fragBytes = 0;
          handlers.onMessage(full, msgOpcode);
        }
        continue;
      }

      if (opcode !== 0x01 && opcode !== 0x02) {
        fail("Unsupported WebSocket data opcode.");
        return;
      }
      if (fragOpcode !== null) {
        fail("Interleaved WebSocket data frame during fragmentation.");
        return;
      }
      if (fin) {
        handlers.onMessage(payload, opcode);
      } else {
        fragOpcode = opcode;
        fragParts = [payload];
        fragBytes = payload.length;
      }
    }
  });
}

function tokenEquals(expected: string, actual: string | null): boolean {
  if (!actual) return false;
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(actual, "utf8");
  return a.length === b.length && timingSafeEqual(a, b);
}

function rejectUpgrade(socket: Duplex, statusLine: string): void {
  try {
    socket.write(`HTTP/1.1 ${statusLine}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  } catch {}
  try { socket.destroy(); } catch {}
}

function completeUpgrade(req: IncomingMessage, socket: Duplex): boolean {
  const key = req.headers["sec-websocket-key"];
  if (typeof key !== "string" || !key.trim()) {
    rejectUpgrade(socket, "400 Bad Request");
    return false;
  }
  const accept = createHash("sha1").update(key.trim() + WS_GUID).digest("base64");
  if ("setNoDelay" in socket && typeof socket.setNoDelay === "function") {
    socket.setNoDelay(true);
  }
  socket.write(
    "HTTP/1.1 101 Switching Protocols\r\n" +
    "Upgrade: websocket\r\n" +
    "Connection: Upgrade\r\n" +
    `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
  );
  return true;
}

export async function createLocalTransferWsServer(options:
  | {
      mode: "direct";
      onDirectConnection: (conn: TunnelWsConnection) => void;
    }
  | {
      mode: "room";
      sessionId: string;
      connectionId: string;
    },
): Promise<LocalTransferWsServer> {
  const healthToken = randomBytes(16).toString("hex");
  const pathToken = randomBytes(24).toString("hex");
  const activeSockets = new Set<Duplex>();

  const room = {
    server: new Set<Duplex>(),
    client: new Set<Duplex>(),
    pending: [] as Array<{ payload: Buffer; opcode: number }>,
    pendingBytes: 0,
  };

  const server: Server = createServer((req, res) => {
    let url: URL;
    try {
      url = new URL(req.url ?? "/", "http://127.0.0.1");
    } catch {
      res.writeHead(400);
      res.end();
      return;
    }
    if (req.method === "GET" && url.pathname === "/healthz") {
      res.writeHead(200, { "Content-Type": "text/plain", "Cache-Control": "no-store" });
      res.end(`ok:${healthToken}`);
      return;
    }
    res.writeHead(404);
    res.end();
  });

  server.on("upgrade", (req, socket) => {
    let url: URL;
    try {
      url = new URL(req.url ?? "/", "http://127.0.0.1");
    } catch {
      rejectUpgrade(socket, "400 Bad Request");
      return;
    }
    if (url.pathname !== "/ws" || !tokenEquals(pathToken, url.searchParams.get("token"))) {
      rejectUpgrade(socket, "403 Forbidden");
      return;
    }

    if (options.mode === "direct") {
      if (!completeUpgrade(req, socket)) return;
      activeSockets.add(socket);

      const conn: TunnelWsConnection = {
        send(buf) {
          if (socket.destroyed) throw new Error("Tunnel WebSocket closed.");
          socket.write(encodeWsFrame(buf, 0x02));
        },
        close() {
          sendCloseAndEnd(socket);
        },
        onFrame: () => {},
        onClose: () => {},
      };

      const cleanup = (err?: Error) => {
        activeSockets.delete(socket);
        conn.onClose(err);
      };
      attachWsFrameDecoder(socket, {
        onMessage(payload) {
          conn.onFrame(payload);
        },
        onError(err) {
          cleanup(err);
        },
      });
      socket.on("close", () => cleanup(new Error("Tunnel WebSocket closed.")));
      socket.on("error", err => cleanup(err));
      options.onDirectConnection(conn);
      return;
    }

    // Room forwarding mode for peer_to_peer (remoteA <-> remoteB in RAM, zero disk I/O).
    const v = url.searchParams.get("v");
    const role = url.searchParams.get("role");
    const sid = url.searchParams.get("serverId");
    const cid = url.searchParams.get("connectionId");
    if (
      v !== "2" ||
      (role !== "server" && role !== "client") ||
      sid !== options.sessionId ||
      cid !== options.connectionId
    ) {
      rejectUpgrade(socket, "403 Forbidden");
      return;
    }
    if (!completeUpgrade(req, socket)) return;
    activeSockets.add(socket);
    const group = room[role];
    group.add(socket);

    if (role === "server" && room.pending.length > 0) {
      const flushed = room.pending.splice(0, room.pending.length);
      room.pendingBytes = 0;
      for (const frame of flushed) {
        if (!socket.destroyed) socket.write(encodeWsFrame(frame.payload, frame.opcode));
      }
    }

    const cleanup = () => {
      activeSockets.delete(socket);
      group.delete(socket);
    };

    attachWsFrameDecoder(socket, {
      onMessage(payload, opcode) {
        const targetRole = role === "server" ? "client" : "server";
        const targets = room[targetRole];
        if (role === "client" && targets.size === 0) {
          if (
            room.pending.length >= ROOM_MAX_PENDING_FRAMES ||
            room.pendingBytes + payload.length > ROOM_MAX_PENDING_BYTES
          ) {
            try { socket.destroy(); } catch {}
            cleanup();
            return;
          }
          room.pending.push({ payload, opcode });
          room.pendingBytes += payload.length;
          return;
        }
        const encoded = encodeWsFrame(payload, opcode);
        for (const target of targets) {
          if (!target.destroyed) target.write(encoded);
        }
      },
      onError() {
        cleanup();
      },
    });
    socket.on("close", cleanup);
    socket.on("error", cleanup);
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  if (!port) {
    server.close();
    throw new TunnelUnavailableError("Failed to bind local tunnel WebSocket server.");
  }

  return {
    port,
    healthToken,
    pathToken,
    close() {
      room.pending.length = 0;
      room.pendingBytes = 0;
      for (const sock of activeSockets) {
        try { sock.destroy(); } catch {}
      }
      activeSockets.clear();
      try { server.close(); } catch {}
    },
  };
}

function isExecutable(filePath: string): boolean {
  try {
    accessSync(filePath, process.platform === "win32" ? constants.F_OK : constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export interface CloudflaredDownloadSpec {
  url: string;
  archive: "tgz" | "raw";
  exeName: string;
}

export function getCloudflaredDownloadSpec(
  platform: string = process.platform,
  arch: string = process.arch,
): CloudflaredDownloadSpec | null {
  const base = "https://github.com/cloudflare/cloudflared/releases/latest/download";
  if (platform === "darwin" && arch === "arm64") {
    return { url: `${base}/cloudflared-darwin-arm64.tgz`, archive: "tgz", exeName: "cloudflared" };
  }
  if (platform === "darwin" && arch === "x64") {
    return { url: `${base}/cloudflared-darwin-amd64.tgz`, archive: "tgz", exeName: "cloudflared" };
  }
  if (platform === "linux" && arch === "x64") {
    return { url: `${base}/cloudflared-linux-amd64`, archive: "raw", exeName: "cloudflared" };
  }
  if (platform === "linux" && arch === "arm64") {
    return { url: `${base}/cloudflared-linux-arm64`, archive: "raw", exeName: "cloudflared" };
  }
  if (platform === "win32" && arch === "x64") {
    return { url: `${base}/cloudflared-windows-amd64.exe`, archive: "raw", exeName: "cloudflared.exe" };
  }
  return null;
}

function cloudflaredExeName(): string {
  return process.platform === "win32" ? "cloudflared.exe" : "cloudflared";
}

function runCommandCollect(
  cmd: string,
  args: string[],
  options: { env?: NodeJS.ProcessEnv; timeoutMs: number; signal?: AbortSignal },
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { env: options.env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
      fn();
    };
    const onAbort = () => {
      killChild(child);
      finish(() => reject(new TunnelUnavailableError("Command cancelled.")));
    };
    const timer = setTimeout(() => {
      killChild(child);
      finish(() => reject(new TunnelUnavailableError("Command timed out.")));
    }, options.timeoutMs);
    timer.unref?.();
    options.signal?.addEventListener("abort", onAbort, { once: true });
    child.stdout?.on("data", chunk => { stdout += String(chunk); });
    child.stderr?.on("data", chunk => { stderr += String(chunk); });
    child.once("error", err => finish(() => reject(err)));
    child.once("exit", code => finish(() => resolve({ code, stdout, stderr })));
  });
}

export async function probeCloudflaredVersion(binPath: string): Promise<string | undefined> {
  try {
    const res = await runCommandCollect(binPath, ["--version"], { timeoutMs: 3_000 });
    const combined = `${res.stdout}\n${res.stderr}`;
    const m = CLOUDFLARED_VERSION_RE.exec(combined);
    return m?.[1];
  } catch {
    return undefined;
  }
}

export async function inspectCloudflaredBin(options: {
  override?: string;
  binDir?: string;
}): Promise<BinaryInspectionResult> {
  try {
    const resolved = resolveCloudflaredBin(options.override, options.binDir);
    const managedPath = options.binDir ? join(options.binDir, cloudflaredExeName()) : undefined;
    const source: "system" | "plugin" = managedPath && resolved === managedPath ? "plugin" : "system";
    const version = await probeCloudflaredVersion(resolved);
    return { source, path: resolved, ...(version ? { version } : {}) };
  } catch {
    return { source: "none" };
  }
}

export async function installManagedCloudflared(binDir: string): Promise<BinaryInspectionResult> {
  const spec = getCloudflaredDownloadSpec();
  if (!spec) {
    throw new TunnelUnavailableError(`Unsupported platform/architecture for automatic download (${process.platform}/${process.arch}).`);
  }
  await mkdir(binDir, { recursive: true, mode: 0o700 });
  const tmpDir = await mkdtemp(join(binDir, ".dl-"));
  const targetPath = join(binDir, spec.exeName);
  try {
    const controller = new AbortController();
    const dlTimer = setTimeout(() => controller.abort(), 90_000);
    dlTimer.unref?.();
    let res: Response;
    try {
      res = await fetch(spec.url, { redirect: "follow", signal: controller.signal });
    } finally {
      clearTimeout(dlTimer);
    }
    if (!res.ok) {
      throw new TunnelUnavailableError(`Failed to download cloudflared (HTTP ${res.status}).`);
    }
    const bytes = Buffer.from(await res.arrayBuffer());
    let candidateBin: string;
    if (spec.archive === "tgz") {
      const archivePath = join(tmpDir, "cloudflared.tgz");
      await writeFile(archivePath, bytes, { mode: 0o600 });
      const tarBin = existsSync("/usr/bin/tar") ? "/usr/bin/tar" : "tar";
      const extract = await runCommandCollect(tarBin, ["-xzf", archivePath, "-C", tmpDir], { timeoutMs: 20_000 });
      if (extract.code !== 0) {
        throw new TunnelUnavailableError("Failed to extract cloudflared archive.");
      }
      candidateBin = join(tmpDir, spec.exeName);
    } else {
      candidateBin = join(tmpDir, spec.exeName);
      await writeFile(candidateBin, bytes, { mode: 0o700 });
    }
    const st = await stat(candidateBin).catch(() => null);
    if (!st || !st.isFile() || st.size < MIN_CLOUDFLARED_BYTES) {
      throw new TunnelUnavailableError("Downloaded cloudflared binary failed size validation.");
    }
    if (process.platform !== "win32") {
      await chmod(candidateBin, 0o755);
    }
    const version = await probeCloudflaredVersion(candidateBin);
    if (!version) {
      throw new TunnelUnavailableError("Downloaded cloudflared binary failed --version verification.");
    }
    await rename(candidateBin, targetPath);
    return { source: "plugin", path: targetPath, version };
  } finally {
    await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
}

export async function removeManagedCloudflared(binDir: string): Promise<void> {
  await unlink(join(binDir, cloudflaredExeName())).catch((err: NodeJS.ErrnoException) => {
    if (err.code !== "ENOENT") throw err;
  });
}

export function resolveCloudflaredBin(override?: string, binDir?: string): string {
  if (override && override.trim()) {
    const candidate = override.trim();
    if (/[\x00-\x1f\x7f]/.test(candidate)) {
      throw new TunnelUnavailableError("Invalid cloudflared binary path.");
    }
    if (isExecutable(candidate)) return candidate;
    // Also allow bare executable name found on PATH.
    const pathEnv = process.env.PATH ?? "";
    for (const dir of pathEnv.split(delimiter)) {
      if (!dir) continue;
      const full = join(dir, candidate);
      if (isExecutable(full)) return full;
    }
    throw new TunnelUnavailableError("Configured cloudflared binary was not found.");
  }

  const exe = cloudflaredExeName();
  const pathEnv = process.env.PATH ?? "";
  for (const dir of pathEnv.split(delimiter)) {
    if (!dir) continue;
    const full = join(dir, exe);
    if (isExecutable(full)) return full;
  }
  if (process.platform !== "win32") {
    for (const fallback of ["/opt/homebrew/bin/cloudflared", "/usr/local/bin/cloudflared", "/usr/bin/cloudflared"]) {
      if (isExecutable(fallback)) return fallback;
    }
  }
  if (binDir) {
    const managed = join(binDir, exe);
    if (isExecutable(managed)) return managed;
  }
  throw new TunnelUnavailableError("cloudflared binary not found on this host.");
}

function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise(resolve => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    timer.unref?.();
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function killChild(child: ChildProcess): void {
  if (child.exitCode !== null || child.signalCode !== null) return;
  try {
    child.kill("SIGTERM");
  } catch {
    return;
  }
  const hard = setTimeout(() => {
    if (child.exitCode === null && child.signalCode === null) {
      try { child.kill("SIGKILL"); } catch {}
    }
  }, KILL_GRACE_MS);
  hard.unref?.();
  child.once("exit", () => clearTimeout(hard));
}

export async function spawnCloudflaredTunnel(params: TunnelLaunchParams): Promise<TunnelHandle> {
  if (params.signal.aborted) {
    throw new TunnelUnavailableError("Tunnel startup cancelled.");
  }
  const bin = resolveCloudflaredBin(params.cloudflaredBinOverride, params.binDir);
  const isManaged = Boolean(params.tunnelManaged && params.tunnelId && params.cfHomeDir);
  const isNamed = Boolean(isManaged || (params.tunnelName && params.tunnelHostname));
  const extraRedact = params.tunnelHostname ? [params.tunnelHostname] : undefined;

  let args: string[];
  let env: NodeJS.ProcessEnv = process.env;
  if (isManaged) {
    const credFile = join(params.cfHomeDir!, "tunnels", `${params.tunnelId!}.json`);
    if (!existsSync(credFile)) {
      throw new TunnelUnavailableError("Managed tunnel credentials are missing. Re-create the tunnel in Transport settings.", extraRedact);
    }
    env = { ...process.env, HOME: params.cfHomeDir!, USERPROFILE: params.cfHomeDir! };
    args = [
      "tunnel",
      "--no-autoupdate",
      "--protocol",
      params.protocol,
      "--metrics",
      "127.0.0.1:0",
      "--url",
      `http://127.0.0.1:${params.localPort}`,
      "run",
      "--credentials-file",
      credFile,
      params.tunnelId!,
    ];
  } else {
    args = [
      "tunnel",
      "--no-autoupdate",
      "--protocol",
      params.protocol,
      "--metrics",
      "127.0.0.1:0",
      "--url",
      `http://127.0.0.1:${params.localPort}`,
      ...(isNamed ? ["run", params.tunnelName!] : []),
    ];
  }

  const child = spawn(bin, args, { env, stdio: ["ignore", "pipe", "pipe"] });
  let closed = false;
  let hostname: string | null = isNamed ? params.tunnelHostname!.toLowerCase() : null;
  let hostnameFoundAt = hostname ? Date.now() : 0;
  let registered = false;
  let outputTail = "";
  let childExited = false;
  let childExitReason: string | null = null;
  let probeAbort: AbortController | null = null;

  const close = () => {
    if (closed) return;
    closed = true;
    probeAbort?.abort();
    params.signal.removeEventListener("abort", onAbort);
    killChild(child);
  };
  const onAbort = () => close();
  params.signal.addEventListener("abort", onAbort, { once: true });

  const ingest = (chunk: Buffer | string) => {
    const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
    outputTail = (outputTail + text).slice(-4096);
    if (!hostname) {
      const m = TRY_CLOUDFLARE_RE.exec(outputTail);
      if (m?.[1]) {
        hostname = m[1].toLowerCase();
        hostnameFoundAt = Date.now();
      }
    }
    if (!registered && /Registered tunnel connection/i.test(text)) {
      registered = true;
    }
  };
  child.stdout?.on("data", ingest);
  child.stderr?.on("data", ingest);

  const exitPromise = new Promise<void>(resolve => {
    child.once("error", err => {
      childExited = true;
      childExitReason = sanitizeTransferErrorText(err, extraRedact);
      resolve();
    });
    child.once("exit", code => {
      childExited = true;
      if (/\bstatus\s*429\b|\b429\b/i.test(outputTail)) {
        childExitReason = "Cloudflare quick tunnel rate-limited (429). Configure a named tunnel or use relay fallback.";
      } else {
        childExitReason = code !== null
          ? `cloudflared exited early with code ${code}.`
          : "cloudflared exited unexpectedly.";
      }
      resolve();
    });
  });

  const deadline = Date.now() + params.startupTimeoutMs;
  const expectedBody = `ok:${params.healthToken}`;

  try {
    while (Date.now() < deadline) {
      if (params.signal.aborted) {
        throw new TunnelUnavailableError("Tunnel startup cancelled.");
      }
      if (childExited) {
        throw new TunnelUnavailableError(childExitReason ?? "cloudflared exited unexpectedly.", extraRedact);
      }
      if (hostname && (registered || Date.now() - hostnameFoundAt >= HEALTH_FALLBACK_DELAY_MS)) {
        probeAbort = new AbortController();
        const reqTimer = setTimeout(() => probeAbort?.abort(), HEALTH_REQUEST_TIMEOUT_MS);
        reqTimer.unref?.();
        const onOuterAbort = () => probeAbort?.abort();
        params.signal.addEventListener("abort", onOuterAbort, { once: true });
        try {
          const res = await fetch(`https://${hostname}/healthz`, {
            signal: probeAbort.signal,
            redirect: "error",
          });
          if (res.status === 200) {
            const body = (await res.text()).trim();
            if (body === expectedBody) {
              return { baseWsUrl: `wss://${hostname}/ws`, close };
            }
          }
        } catch {
          // DNS / edge routing may still be propagating; retry until deadline.
        } finally {
          clearTimeout(reqTimer);
          params.signal.removeEventListener("abort", onOuterAbort);
          probeAbort = null;
        }
      }
      await Promise.race([
        sleepAbortable(HEALTH_POLL_INTERVAL_MS, params.signal),
        exitPromise,
      ]);
    }
    throw new TunnelUnavailableError("Timed out waiting for cloudflared tunnel readiness.", extraRedact);
  } catch (err) {
    close();
    if (err instanceof TunnelUnavailableError) throw err;
    throw new TunnelUnavailableError(
      err instanceof Error ? err.message : "Failed to start cloudflared tunnel.",
      extraRedact,
    );
  }
}

export function createCloudflaredSetupManager(options: {
  binDir: string;
  cfHomeDir: string;
  cloudflaredBinOverride?: string;
}): CloudflaredSetupOps {
  const cfConfigDir = join(options.cfHomeDir, ".cloudflared");
  const cfCertPath = join(cfConfigDir, "cert.pem");
  const tunnelsDir = join(options.cfHomeDir, "tunnels");
  const managedCredPath = (tunnelId: string) => join(tunnelsDir, `${tunnelId}.json`);
  const isolatedEnv = (): NodeJS.ProcessEnv => ({
    ...process.env,
    HOME: options.cfHomeDir,
    USERPROFILE: options.cfHomeDir,
  });

  let authChild: ChildProcess | null = null;
  let authTtlTimer: ReturnType<typeof setTimeout> | null = null;
  let authState: CloudflaredAuthState = { status: "idle" };

  const clearAuthChild = () => {
    if (authTtlTimer) {
      clearTimeout(authTtlTimer);
      authTtlTimer = null;
    }
    if (authChild) {
      killChild(authChild);
      authChild = null;
    }
  };

  const hasManagedCert = () => existsSync(cfCertPath);
  const hasExternalCert = () => existsSync(join(homedir(), ".cloudflared", "cert.pem"));
  const hasManagedCredentials = (tunnelId?: string) => {
    if (!tunnelId || !TUNNEL_UUID_RE.test(tunnelId)) return false;
    return existsSync(managedCredPath(tunnelId.toLowerCase()));
  };

  const getAuthState = (): CloudflaredAuthState => {
    if (authState.status === "pending") return { ...authState };
    if (hasManagedCert()) return { status: "authorized" };
    return { ...authState };
  };

  const startAuth = async (): Promise<CloudflaredAuthState> => {
    if (authChild && authState.status === "pending" && authState.authUrl) {
      return { ...authState };
    }
    clearAuthChild();
    const bin = resolveCloudflaredBin(options.cloudflaredBinOverride, options.binDir);
    await mkdir(cfConfigDir, { recursive: true, mode: 0o700 });
    await mkdir(tunnelsDir, { recursive: true, mode: 0o700 });

    const child = spawn(bin, ["tunnel", "login"], {
      env: isolatedEnv(),
      stdio: ["ignore", "pipe", "pipe"],
    });
    authChild = child;
    authState = { status: "pending" };
    let outputTail = "";
    let resolveEarly: (() => void) | null = null;

    const ingest = (chunk: Buffer | string) => {
      const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
      outputTail = (outputTail + text).slice(-4096);
      if (authState.status === "pending" && !authState.authUrl) {
        const m = DASH_AUTH_URL_RE.exec(outputTail);
        if (m?.[0] && m[0].startsWith("https://dash.cloudflare.com/")) {
          authState = { status: "pending", authUrl: m[0] };
          if (resolveEarly) {
            const done = resolveEarly;
            resolveEarly = null;
            done();
          }
        }
      }
    };
    child.stdout?.on("data", ingest);
    child.stderr?.on("data", ingest);

    authTtlTimer = setTimeout(() => {
      if (authChild === child) {
        clearAuthChild();
        authState = { status: "failed", authError: "Browser authorization timed out after 5 minutes." };
      }
    }, AUTH_TTL_MS);
    authTtlTimer.unref?.();

    child.once("error", err => {
      if (authChild !== child) return;
      clearAuthChild();
      authState = { status: "failed", authError: sanitizeTransferErrorText(err) };
      if (resolveEarly) {
        const done = resolveEarly;
        resolveEarly = null;
        done();
      }
    });
    child.once("exit", code => {
      if (authChild !== child) return;
      if (authTtlTimer) {
        clearTimeout(authTtlTimer);
        authTtlTimer = null;
      }
      authChild = null;
      if (authState.status === "cancelled") return;
      if (code === 0 && hasManagedCert()) {
        authState = { status: "authorized" };
      } else if (authState.status === "pending") {
        authState = {
          status: "failed",
          authError: code === 0
            ? "Authorization exited before cert.pem was created."
            : `Cloudflare authorization failed (exit ${code ?? "unknown"}).`,
        };
      }
      if (resolveEarly) {
        const done = resolveEarly;
        resolveEarly = null;
        done();
      }
    });

    await new Promise<void>(resolve => {
      if (authState.status !== "pending" || authState.authUrl) {
        resolve();
        return;
      }
      resolveEarly = resolve;
      const waitTimer = setTimeout(() => {
        if (resolveEarly === resolve) {
          resolveEarly = null;
          resolve();
        }
      }, AUTH_URL_WAIT_MS);
      waitTimer.unref?.();
    });
    return { ...authState };
  };

  const cancelAuth = (): CloudflaredAuthState => {
    authState = { status: "cancelled" };
    clearAuthChild();
    return { ...authState };
  };

  const provisionManagedTunnel: CloudflaredSetupOps["provisionManagedTunnel"] = async ({
    tunnelHostname,
    tunnelName,
    overwriteDns,
    signal,
  }) => {
    if (!hasManagedCert()) {
      throw new TunnelUnavailableError("Authorize Cloudflare in your browser before creating a managed tunnel.");
    }
    const bin = resolveCloudflaredBin(options.cloudflaredBinOverride, options.binDir);
    await mkdir(tunnelsDir, { recursive: true, mode: 0o700 });
    const tmpCred = join(tunnelsDir, `.tmp-${randomBytes(8).toString("hex")}.json`);
    const extraRedact = [tunnelHostname];
    let createdId: string | undefined;
    try {
      const createRes = await runCommandCollect(
        bin,
        [
          "tunnel",
          "--origincert",
          cfCertPath,
          "--no-autoupdate",
          "create",
          "--credentials-file",
          tmpCred,
          "--output",
          "json",
          tunnelName,
        ],
        { env: isolatedEnv(), timeoutMs: CLI_CMD_TIMEOUT_MS, signal },
      );
      if (createRes.code !== 0) {
        const detail = `${createRes.stderr} ${createRes.stdout}`;
        if (/already exists/i.test(detail)) {
          throw new TunnelUnavailableError("A tunnel with that name already exists in Cloudflare. Choose another tunnel name.", extraRedact);
        }
        throw new TunnelUnavailableError(detail || "Failed to create Cloudflare tunnel.", extraRedact);
      }
      try {
        const parsed = JSON.parse(createRes.stdout) as { id?: unknown };
        if (typeof parsed.id === "string" && TUNNEL_UUID_RE.test(parsed.id)) {
          createdId = parsed.id.toLowerCase();
        }
      } catch {
        // Fallback to UUID scan below.
      }
      if (!createdId) {
        const m = TUNNEL_UUID_IN_TEXT_RE.exec(`${createRes.stdout}\n${createRes.stderr}`);
        if (m?.[1]) createdId = m[1].toLowerCase();
      }
      if (!createdId || !existsSync(tmpCred)) {
        throw new TunnelUnavailableError("Tunnel created but credential output was missing or malformed.", extraRedact);
      }
      const finalCred = managedCredPath(createdId);
      await chmod(tmpCred, 0o600).catch(() => {});
      await rename(tmpCred, finalCred);

      const dnsArgs = [
        "tunnel",
        "--origincert",
        cfCertPath,
        "--no-autoupdate",
        "route",
        "dns",
        ...(overwriteDns ? ["--overwrite-dns"] : []),
        createdId,
        tunnelHostname,
      ];
      const dnsRes = await runCommandCollect(bin, dnsArgs, {
        env: isolatedEnv(),
        timeoutMs: CLI_CMD_TIMEOUT_MS,
        signal,
      });
      if (dnsRes.code !== 0) {
        await unlink(finalCred).catch(() => {});
        const detail = `${dnsRes.stderr} ${dnsRes.stdout}`;
        if (/already exists|CNAME|record/i.test(detail) && !overwriteDns) {
          throw new TunnelUnavailableError("A DNS record already exists for this hostname. Enable overwrite or pick another subdomain.", extraRedact);
        }
        if (/zone|authorized/i.test(detail)) {
          throw new TunnelUnavailableError("This hostname is not inside the authorized Cloudflare zone. Re-authorize the matching domain.", extraRedact);
        }
        throw new TunnelUnavailableError(detail || "Failed to create Cloudflare DNS route.", extraRedact);
      }
      return { tunnelId: createdId, tunnelName, tunnelHostname };
    } finally {
      await unlink(tmpCred).catch(() => {});
    }
  };

  const disconnectManagedAuth = async () => {
    clearAuthChild();
    authState = { status: "idle" };
    await rm(options.cfHomeDir, { recursive: true, force: true });
  };

  return {
    inspectBinary: () => inspectCloudflaredBin({ override: options.cloudflaredBinOverride, binDir: options.binDir }),
    installBinary: () => installManagedCloudflared(options.binDir),
    removeBinary: () => removeManagedCloudflared(options.binDir),
    hasExternalCert,
    hasManagedCert,
    hasManagedCredentials,
    getAuthState,
    startAuth,
    cancelAuth,
    provisionManagedTunnel,
    disconnectManagedAuth,
    dispose: () => clearAuthChild(),
  };
}
