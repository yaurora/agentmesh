import { createHash, randomBytes, randomUUID } from "node:crypto";
import { lstat, mkdir, open, realpath, rename, unlink } from "node:fs/promises";
import { createServer, type Server, type Socket } from "node:net";
import { networkInterfaces } from "node:os";
import { join, sep } from "node:path";
import {
  DEFAULT_TRANSFER_CONFIG,
  SERVER_ID_RE,
  TRANSFER_CONFIG_VERSION,
  TRANSFER_DIR,
  TRANSFER_FRAME_TYPE,
  TRANSFER_RECEIPT_STORE_VERSION,
  TcpFrameDecoder,
  checkTargetRoute,
  computeHandshakeProof,
  decryptTransferFrame,
  deriveTransferSessionKey,
  encodeTcpLengthFrame,
  encryptTransferFrame,
  generateX25519KeyPair,
  isTerminalTransferState,
  normalizeTransferRelativePath,
  rankDirectCandidates,
  resolveTargetProject,
  resolveTransferReceipt,
  sanitizeTransferErrorText,
  transferConfigStoreSchema,
  transferReceiptSchema,
  transferReceiptStoreSchema,
  validateRelayUrl,
  validateTunnelHostname,
  validateTunnelName,
  verifyHandshakeProof,
  type DirectCandidate,
  type TransferConfigStore,
  type TransferEndpoint,
  type TransferErrorCode,
  type TransferFallbackReason,
  type TransferMode,
  type TransferReceipt,
  type TransferState,
  type TransferTransportKind,
  type TransferTransportMode,
} from "@agentmesh/core";
import type { PaseoApi, PaseoTerminalHandle, PaseoWorkspaceHandle } from "@getpaseo/client";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import type { z } from "zod";
import {
  isActiveTransferState,
  transferCancelRpc,
  transferConfigRpc,
  transferListRpc,
  transferLiveSub,
  transferStartRpc,
  transferStatusRpc,
  transferTestTunnelRpc,
  transferTunnelSetupRpc,
  type TransferConfigView,
  type TransferReceiptView,
  type TunnelEffectiveMode,
  type TunnelSetupStatus,
} from "../shared/transfer";
import { agentMeshV2Dir, readJsonStore, writeJsonStore, type BlockStore } from "./blocks";
import { readCapabilities, readPaseoNodes } from "./paseo-nodes";
import { resolveRemoteWorkerWorkspace } from "./repo-provision-worker";
import {
  TunnelUnavailableError,
  createCloudflaredSetupManager,
  createLocalTransferWsServer,
  getCloudflaredDownloadSpec,
  spawnCloudflaredTunnel,
  type CloudflaredSetupOps,
  type TunnelLauncher,
  type TunnelWsConnection,
} from "./transfer-tunnel";
import {
  WORKER_CFG_END,
  WORKER_CFG_PREFIX,
  WORKER_FB_END,
  WORKER_FB_PREFIX,
  WORKER_NEED_FALLBACK_PREFIX,
  WORKER_READY_MARKER,
  WORKER_RESULT_PREFIX,
  buildRemoteWorkerSource,
} from "./transfer-worker";

const MAX_RECEIPTS = 200;
const WORKER_STARTUP_TIMEOUT_MS = 20_000;
const WORKER_POLL_INTERVAL_MS = 120;
const PROGRESS_EMIT_INTERVAL_MS = 250;
const CFG_CHUNK_SIZE = 240;
const MAX_IN_FLIGHT_FRAMES = 8n;

type TransferLiveEvent = z.input<typeof transferLiveSub.event>;

export interface TransferOptions {
  configPath?: string;
  receiptsPath?: string;
  inboxDir?: string;
  binDir?: string;
  cfHomeDir?: string;
  now?: () => number;
  directBindHost?: string;
  directCandidatesOverride?: (port: number) => DirectCandidate[];
  relayUrlOverride?: string;
  tunnelLauncherOverride?: TunnelLauncher | null;
  cloudflaredBinOverride?: string;
  setupOverrides?: Partial<CloudflaredSetupOps>;
  workerNodeCommand?: string;
  workerPollIntervalMs?: number;
}

export interface TransferService {
  start(rawInput: z.output<typeof transferStartRpc.input>, paseo: PaseoApi): Promise<z.output<typeof transferStartRpc.output>>;
  status(input: z.output<typeof transferStatusRpc.input>): Promise<z.output<typeof transferStatusRpc.output>>;
  cancel(input: z.output<typeof transferCancelRpc.input>): Promise<z.output<typeof transferCancelRpc.output>>;
  list(): Promise<z.output<typeof transferListRpc.output>>;
  getConfig(): Promise<TransferConfigView>;
  dispose(): void;
}

interface ActiveTransferHandle {
  cancelled: boolean;
  abortController: AbortController;
  done: Promise<TransferReceipt>;
  cancel(): void;
}

interface FrameChannel {
  sendRaw(buf: Buffer): void;
  close(): void;
  nextFrame(timeoutMs: number): Promise<Buffer>;
  onFrame(buf: Buffer): void;
  onClose(err?: Error): void;
}

interface WorkerResult {
  ok: boolean;
  code?: string;
  reason?: string;
  transportKind?: TransferTransportKind;
  fallbackReason?: TransferFallbackReason;
  bytesTransferred?: number;
  sha256?: string;
}

class TransferError extends Error {
  constructor(
    public readonly errorCode: TransferErrorCode,
    message: string,
    public readonly fallbackReason?: TransferFallbackReason,
    extraRedact?: readonly string[],
  ) {
    super(sanitizeTransferErrorText(message, extraRedact));
  }
}

function makeFrameChannel(sendRaw: (buf: Buffer) => void, closeFn: () => void): FrameChannel {
  const queue: Buffer[] = [];
  const waiters: Array<{ resolve(b: Buffer): void; reject(e: Error): void }> = [];
  let closedErr: Error | null = null;
  return {
    sendRaw,
    close: closeFn,
    onFrame(buf) {
      if (waiters.length > 0) waiters.shift()!.resolve(buf);
      else queue.push(buf);
    },
    onClose(err) {
      if (closedErr) return;
      closedErr = err ?? new Error("Connection closed.");
      while (waiters.length > 0) waiters.shift()!.reject(closedErr);
    },
    nextFrame(timeoutMs) {
      if (queue.length > 0) return Promise.resolve(queue.shift()!);
      if (closedErr) return Promise.reject(closedErr);
      return new Promise<Buffer>((resolve, reject) => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const entry = {
          resolve: (buf: Buffer) => {
            if (timer) clearTimeout(timer);
            resolve(buf);
          },
          reject: (err: Error) => {
            if (timer) clearTimeout(timer);
            reject(err);
          },
        };
        if (timeoutMs > 0) {
          timer = setTimeout(() => {
            const idx = waiters.indexOf(entry);
            if (idx >= 0) waiters.splice(idx, 1);
            reject(new TransferError("TRANSFER_TIMEOUT", "Timed out waiting for transfer frame."));
          }, timeoutMs);
          timer.unref?.();
        }
        waiters.push(entry);
      });
    },
  };
}

function toBuffer(data: unknown): Buffer {
  if (Buffer.isBuffer(data)) return data;
  if (data instanceof ArrayBuffer) return Buffer.from(data);
  if (ArrayBuffer.isView(data)) return Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  return Buffer.from(String(data), "utf8");
}

function isInsideRoot(rootReal: string, candidate: string): boolean {
  if (candidate === rootReal) return true;
  const prefix = rootReal.endsWith(sep) ? rootReal : rootReal + sep;
  return candidate.startsWith(prefix);
}

function toConfigView(store: TransferConfigStore): TransferConfigView {
  return {
    transportMode: store.transportMode,
    relayUrl: store.relayUrl,
    directTimeoutMs: store.directTimeoutMs,
    maxFileBytes: store.maxFileBytes,
    chunkSize: store.chunkSize,
    tunnelEnabled: store.tunnelEnabled,
    tunnelProtocol: store.tunnelProtocol,
    tunnelStartupTimeoutMs: store.tunnelStartupTimeoutMs,
    tunnelManaged: store.tunnelManaged,
    ...(store.tunnelId ? { tunnelId: store.tunnelId } : {}),
    ...(store.tunnelName ? { tunnelName: store.tunnelName } : {}),
    ...(store.tunnelHostname ? { tunnelHostname: store.tunnelHostname } : {}),
  };
}

function effectiveTunnelMode(config: TransferConfigStore): TunnelEffectiveMode {
  if (config.tunnelManaged && config.tunnelId) return "managed-named";
  if (config.tunnelName && config.tunnelHostname) return "external-named";
  return "quick";
}

function toReceiptView(receipt: TransferReceipt): TransferReceiptView {
  return receipt;
}

function buildRelayRoleUrl(baseRelayUrl: string, sessionId: string, role: "server" | "client", connectionId: string): string {
  const url = new URL(baseRelayUrl);
  url.searchParams.set("v", "2");
  url.searchParams.set("serverId", sessionId);
  url.searchParams.set("role", role);
  url.searchParams.set("connectionId", connectionId);
  return url.toString();
}

function buildTunnelDirectWsUrl(baseWsUrl: string, pathToken: string): string {
  const url = new URL(baseWsUrl);
  url.searchParams.set("token", pathToken);
  return url.toString();
}

function buildTunnelRoomWsUrl(
  baseWsUrl: string,
  pathToken: string,
  sessionId: string,
  role: "server" | "client",
  connectionId: string,
): string {
  const url = new URL(baseWsUrl);
  url.searchParams.set("token", pathToken);
  url.searchParams.set("v", "2");
  url.searchParams.set("serverId", sessionId);
  url.searchParams.set("role", role);
  url.searchParams.set("connectionId", connectionId);
  return url.toString();
}

function discoverDirectCandidates(port: number): DirectCandidate[] {
  const ifaces = networkInterfaces();
  const candidates: Array<{ ip: string; port: number }> = [];
  for (const entries of Object.values(ifaces)) {
    if (!entries) continue;
    for (const entry of entries) {
      if (entry.family === "IPv4" && !entry.internal) {
        candidates.push({ ip: entry.address, port });
      }
    }
  }
  return rankDirectCandidates(candidates);
}

function normalizeEndpointPath(ep: TransferEndpoint): { ok: true; endpoint: TransferEndpoint } | { ok: false; errorCode: TransferErrorCode; reason: string } {
  const norm = normalizeTransferRelativePath(ep.relativePath);
  if (!norm.ok) return norm;
  return { ok: true, endpoint: { ...ep, relativePath: norm.path } };
}

function parseWorkerResult(output: string): WorkerResult | undefined {
  const idx = output.indexOf(WORKER_RESULT_PREFIX);
  if (idx < 0) return undefined;
  const rest = output.slice(idx + WORKER_RESULT_PREFIX.length);
  const end = rest.search(/[\r\n]/);
  const raw = (end >= 0 ? rest.slice(0, end) : rest).trim();
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw) as WorkerResult;
    if (parsed && typeof parsed === "object" && typeof parsed.ok === "boolean") return parsed;
  } catch {
    return undefined;
  }
  return undefined;
}

function asTransferErrorCode(raw: string | undefined): TransferErrorCode {
  switch (raw) {
    case "TRANSFER_PATH_INVALID":
    case "SOURCE_NOT_FOUND":
    case "SOURCE_TOO_LARGE":
    case "DEST_EXISTS":
    case "REMOTE_RUNTIME_UNAVAILABLE":
    case "TRANSFER_CONFIG_INVALID":
    case "TRANSFER_AUTH_FAILED":
    case "TRANSFER_INTEGRITY_MISMATCH":
    case "TRANSFER_TIMEOUT":
    case "TRANSFER_CANCELLED":
    case "TRANSFER_TRANSPORT_FAILED":
      return raw;
    default:
      return "TRANSFER_TRANSPORT_FAILED";
  }
}

async function prepareLocalSendFile(
  rootReal: string,
  segs: readonly string[],
  maxFileBytes: number,
): Promise<{ rootReal: string; targetPath: string; size: number; fileName: string }> {
  const candidate = join(rootReal, ...segs);
  let targetReal: string;
  let st;
  try {
    targetReal = await realpath(candidate);
    st = await lstat(targetReal);
  } catch {
    throw new TransferError("SOURCE_NOT_FOUND", "Local source file not found.");
  }
  if (!isInsideRoot(rootReal, targetReal) || targetReal === rootReal) {
    throw new TransferError("TRANSFER_PATH_INVALID", "Source path escapes the allowed root.");
  }
  if (!st.isFile()) {
    throw new TransferError("TRANSFER_PATH_INVALID", "Source path must be a regular file.");
  }
  if (st.size > maxFileBytes) {
    throw new TransferError("SOURCE_TOO_LARGE", "Source file exceeds maxFileBytes.");
  }
  return { rootReal, targetPath: targetReal, size: st.size, fileName: segs[segs.length - 1]! };
}

async function inspectLstatAllowMissing(pathToCheck: string, errMsg: string) {
  try {
    return await lstat(pathToCheck);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new TransferError("TRANSFER_PATH_INVALID", errMsg);
  }
}

async function ensureLocalParentDirs(rootReal: string, dirSegs: readonly string[]): Promise<string> {
  let cur = rootReal;
  for (const seg of dirSegs) {
    cur = join(cur, seg);
    const st = await inspectLstatAllowMissing(cur, "Cannot inspect local parent directory.");
    if (!st) {
      await mkdir(cur, { mode: 0o700 });
      continue;
    }
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new TransferError("TRANSFER_PATH_INVALID", "Local parent path contains a symlink or non-directory.");
    }
  }
  let parentReal: string;
  try {
    parentReal = await realpath(cur);
  } catch {
    throw new TransferError("TRANSFER_PATH_INVALID", "Local parent directory resolution failed.");
  }
  if (!isInsideRoot(rootReal, parentReal)) {
    throw new TransferError("TRANSFER_PATH_INVALID", "Destination directory escapes the allowed root.");
  }
  return parentReal;
}

async function prepareLocalReceiveFile(
  rootReal: string,
  segs: readonly string[],
  overwrite: boolean,
  transferId: string,
): Promise<{ rootReal: string; targetPath: string; partPath: string; fileName: string }> {
  const parentReal = await ensureLocalParentDirs(rootReal, segs.slice(0, -1));
  const fileName = segs[segs.length - 1]!;
  const destPath = join(parentReal, fileName);
  const existing = await inspectLstatAllowMissing(destPath, "Cannot inspect local destination path.");
  if (existing) {
    if (existing.isSymbolicLink() || !existing.isFile()) {
      throw new TransferError("TRANSFER_PATH_INVALID", "Destination exists and is not a regular file.");
    }
    if (!overwrite) {
      throw new TransferError("DEST_EXISTS", "Destination file already exists.");
    }
  }
  return {
    rootReal,
    targetPath: destPath,
    partPath: join(parentReal, `.agentmesh-xfer-${transferId}.part`),
    fileName,
  };
}

async function prepareLocalFile(
  endpoint: TransferEndpoint,
  ioMode: "send" | "receive",
  rootPath: string,
  overwrite: boolean,
  maxFileBytes: number,
  transferId: string,
): Promise<{ rootReal: string; targetPath: string; partPath?: string; size?: number; fileName: string }> {
  const norm = normalizeTransferRelativePath(endpoint.relativePath);
  if (!norm.ok) throw new TransferError(norm.errorCode, norm.reason);
  const segs = norm.path.split("/");
  if (endpoint.scope === "inbox") {
    await mkdir(rootPath, { recursive: true, mode: 0o700 });
  }
  let rootReal: string;
  try {
    rootReal = await realpath(rootPath);
  } catch {
    throw new TransferError("TRANSFER_PATH_INVALID", "Local root directory does not exist.");
  }
  return ioMode === "send"
    ? prepareLocalSendFile(rootReal, segs, maxFileBytes)
    : prepareLocalReceiveFile(rootReal, segs, overwrite, transferId);
}

function sendChunkedWorkerConfig(terminal: PaseoTerminalHandle, cfg: Record<string, unknown>): void {
  const b64 = Buffer.from(JSON.stringify(cfg), "utf8").toString("base64");
  for (let i = 0; i < b64.length; i += CFG_CHUNK_SIZE) {
    terminal.write(`${WORKER_CFG_PREFIX}${b64.slice(i, i + CFG_CHUNK_SIZE)}\n`);
  }
  terminal.write(`${WORKER_CFG_END}\n`);
}

function sendChunkedFallbackConfig(terminal: PaseoTerminalHandle, stage: number, payload: Record<string, unknown>): void {
  const b64 = Buffer.from(JSON.stringify(payload), "utf8").toString("base64");
  for (let i = 0; i < b64.length; i += CFG_CHUNK_SIZE) {
    terminal.write(`${WORKER_FB_PREFIX}${stage}:${b64.slice(i, i + CFG_CHUNK_SIZE)}\n`);
  }
  terminal.write(`${WORKER_FB_END}${stage}\n`);
}

function asDirectFallbackReason(raw: string | undefined): TransferFallbackReason {
  switch (raw) {
    case "DIRECT_UNREACHABLE":
    case "DIRECT_TIMEOUT":
    case "DIRECT_HANDSHAKE_FAILED":
    case "TUNNEL_UNAVAILABLE":
      return raw;
    default:
      return "DIRECT_UNREACHABLE";
  }
}

function parseWorkerFallbackRequest(output: string, stage: number): TransferFallbackReason | undefined {
  const marker = `${WORKER_NEED_FALLBACK_PREFIX}${stage}:`;
  const idx = output.indexOf(marker);
  if (idx < 0) return undefined;
  const rest = output.slice(idx + marker.length);
  const end = rest.search(/[\r\n]/);
  const raw = (end >= 0 ? rest.slice(0, end) : rest).trim();
  return asDirectFallbackReason(raw);
}

async function waitForWorkerFallbackOrResult(
  terminal: PaseoTerminalHandle,
  stage: number,
  signal: AbortSignal,
  pollIntervalMs: number,
  timeoutMs = 180_000,
): Promise<{ kind: "fallback"; reason: TransferFallbackReason } | { kind: "result"; result: WorkerResult } | undefined> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (signal.aborted) return undefined;
    try {
      const res = await terminal.capture({ stripAnsi: true });
      const content = Array.isArray(res?.lines) ? res.lines.join("\n") : "";
      const parsed = parseWorkerResult(content);
      if (parsed) return { kind: "result", result: parsed };
      const fb = parseWorkerFallbackRequest(content, stage);
      if (fb) return { kind: "fallback", reason: fb };
    } catch {
      return undefined;
    }
    await sleep(pollIntervalMs, signal);
  }
  return undefined;
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.resolve();
  return new Promise(resolve => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    timer.unref?.();
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

async function verifyRemoteIdentity(target: PaseoApi, serverId: string): Promise<void> {
  const remoteDir = await target.hosts.list();
  const verifiedId = typeof remoteDir?.self?.serverId === "string" && SERVER_ID_RE.test(remoteDir.self.serverId)
    ? remoteDir.self.serverId
    : null;
  if (verifiedId !== serverId) {
    throw new TransferError("NODE_IDENTITY_MISMATCH", "Target host identity did not match requested server ID.");
  }
}

async function resolveWorkspaceForWorker(
  target: PaseoApi,
  _endpoint: TransferEndpoint,
  resolvedProjectPath: string | undefined,
): Promise<{ workspaceId: string; cwd: string; createdWorkspace?: PaseoWorkspaceHandle }> {
  return resolveRemoteWorkerWorkspace(target, {
    title: "agentmesh-xfer",
    preferredPath: resolvedProjectPath,
    onMissingCreate: () => {
      throw new TransferError("REMOTE_RUNTIME_UNAVAILABLE", "Remote host does not support workspace creation for transfer workers.");
    },
  });
}

async function waitForWorkerReady(
  terminal: PaseoTerminalHandle,
  signal: AbortSignal,
  pollIntervalMs: number,
  timeoutMs = WORKER_STARTUP_TIMEOUT_MS,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (signal.aborted) throw new TransferError("TRANSFER_CANCELLED", "Transfer cancelled.");
    let captured = "";
    try {
      const res = await terminal.capture({ stripAnsi: true });
      captured = Array.isArray(res?.lines) ? res.lines.join("\n") : "";
    } catch {
      // Keep polling briefly while terminal initializes.
    }
    const earlyResult = parseWorkerResult(captured);
    if (earlyResult && !earlyResult.ok) {
      throw new TransferError(asTransferErrorCode(earlyResult.code), earlyResult.reason ?? "Remote worker failed to start.");
    }
    if (captured.includes(WORKER_READY_MARKER)) return;
    await sleep(pollIntervalMs, signal);
  }
  throw new TransferError("REMOTE_RUNTIME_UNAVAILABLE", "Timed out waiting for remote transfer worker to initialize.");
}

async function waitForWorkerResult(
  terminal: PaseoTerminalHandle,
  signal: AbortSignal,
  pollIntervalMs: number,
  timeoutMs = 120_000,
): Promise<WorkerResult | undefined> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (signal.aborted) return undefined;
    try {
      const res = await terminal.capture({ stripAnsi: true });
      const content = Array.isArray(res?.lines) ? res.lines.join("\n") : "";
      const parsed = parseWorkerResult(content);
      if (parsed) return parsed;
    } catch {
      return undefined;
    }
    await sleep(pollIntervalMs, signal);
  }
  return undefined;
}

function resolveTransferPaths(baseDir: string, opts: TransferOptions) {
  return {
    configPath: opts.configPath ?? join(baseDir, "transfer-config.json"),
    receiptsPath: opts.receiptsPath ?? join(baseDir, "transfer-receipts.json"),
    inboxDir: opts.inboxDir ?? join(baseDir, "inbox"),
    binDir: opts.binDir ?? join(baseDir, "bin"),
    cfHomeDir: opts.cfHomeDir ?? join(baseDir, "cf-home"),
  };
}

function resolveTransferRuntimeConfig(options?: TransferOptions) {
  const opts: TransferOptions = options ?? {};
  const paths = resolveTransferPaths(agentMeshV2Dir(), opts);
  const baseSetup = createCloudflaredSetupManager({
    binDir: paths.binDir,
    cfHomeDir: paths.cfHomeDir,
    cloudflaredBinOverride: opts.cloudflaredBinOverride,
  });
  return {
    configPath: paths.configPath,
    receiptsPath: paths.receiptsPath,
    inboxDir: paths.inboxDir,
    binDir: paths.binDir,
    cfHomeDir: paths.cfHomeDir,
    now: opts.now ?? Date.now,
    pollIntervalMs: opts.workerPollIntervalMs ?? WORKER_POLL_INTERVAL_MS,
    workerNodeCommand: opts.workerNodeCommand ?? "node",
    directBindHost: opts.directBindHost ?? "0.0.0.0",
    setup: { ...baseSetup, ...(opts.setupOverrides ?? {}) } as CloudflaredSetupOps,
  };
}

function resolveOptionalTunnelField<T extends string>(
  raw: string | null | undefined,
  currentVal: string | undefined,
  validate: (v: string) => { ok: true; value: T } | { ok: false; reason: string },
): { ok: true; value: string | undefined } | { ok: false; reason: string } {
  if (raw === undefined) return { ok: true, value: currentVal };
  if (raw === null || raw.trim() === "") return { ok: true, value: undefined };
  const res = validate(raw);
  return res.ok ? { ok: true, value: res.value } : { ok: false, reason: res.reason };
}

function buildNextTransferConfig(
  current: TransferConfigStore,
  patch: Extract<z.output<typeof transferConfigRpc.input>, { action: "set" }>["patch"],
  relayUrl: string,
  nextTunnelName: string | undefined,
  nextTunnelHostname: string | undefined,
): TransferConfigStore {
  const unchanged = nextTunnelName === current.tunnelName && nextTunnelHostname === current.tunnelHostname;
  const keepManaged = Boolean(current.tunnelManaged && current.tunnelId && unchanged && nextTunnelName !== undefined);
  const base: TransferConfigStore = {
    version: TRANSFER_CONFIG_VERSION,
    transportMode: patch.transportMode ?? current.transportMode,
    relayUrl,
    directTimeoutMs: patch.directTimeoutMs ?? current.directTimeoutMs,
    maxFileBytes: patch.maxFileBytes ?? current.maxFileBytes,
    chunkSize: current.chunkSize,
    tunnelEnabled: patch.tunnelEnabled ?? current.tunnelEnabled,
    tunnelProtocol: patch.tunnelProtocol ?? current.tunnelProtocol,
    tunnelStartupTimeoutMs: patch.tunnelStartupTimeoutMs ?? current.tunnelStartupTimeoutMs,
    tunnelManaged: keepManaged,
  };
  if (keepManaged && current.tunnelId) base.tunnelId = current.tunnelId;
  if (nextTunnelName !== undefined) base.tunnelName = nextTunnelName;
  if (nextTunnelHostname !== undefined) base.tunnelHostname = nextTunnelHostname;
  return base;
}

function applyTransferConfigPatch(
  current: TransferConfigStore,
  patch: Extract<z.output<typeof transferConfigRpc.input>, { action: "set" }>["patch"],
): { ok: true; next: TransferConfigStore } | { ok: false; reason: string } {
  const nextRelay = patch.relayUrl !== undefined ? validateRelayUrl(patch.relayUrl) : undefined;
  if (nextRelay && !nextRelay.ok) return { ok: false, reason: nextRelay.reason };

  const nameRes = resolveOptionalTunnelField(patch.tunnelName, current.tunnelName, v => {
    const c = validateTunnelName(v);
    return c.ok ? { ok: true, value: c.name } : c;
  });
  if (!nameRes.ok) return nameRes;

  const hostRes = resolveOptionalTunnelField(patch.tunnelHostname, current.tunnelHostname, v => {
    const c = validateTunnelHostname(v);
    return c.ok ? { ok: true, value: c.hostname } : c;
  });
  if (!hostRes.ok) return hostRes;

  if ((nameRes.value !== undefined) !== (hostRes.value !== undefined)) {
    return { ok: false, reason: "Named tunnel configuration requires both tunnelName and tunnelHostname." };
  }
  const relayUrl = nextRelay && nextRelay.ok ? nextRelay.url : current.relayUrl;
  return { ok: true, next: buildNextTransferConfig(current, patch, relayUrl, nameRes.value, hostRes.value) };
}

function assertSenderHealthy(
  signal: AbortSignal,
  getRemoteErr: () => { code?: string; reason?: string } | undefined,
): void {
  if (signal.aborted) throw new TransferError("TRANSFER_CANCELLED", "Transfer cancelled.");
  const err = getRemoteErr();
  if (err) throw new TransferError(asTransferErrorCode(err.code), err.reason ?? "Remote receiver failed.");
}

async function commitReceivedPartFile(partPath: string, targetPath: string, overwrite: boolean): Promise<void> {
  try {
    await rename(partPath, targetPath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (overwrite && (code === "EEXIST" || code === "EPERM")) {
      await unlink(targetPath);
      await rename(partPath, targetPath);
      return;
    }
    throw err;
  }
}

function buildTransferFailurePatch(
  err: unknown,
  aborted: boolean,
  extraRedact: readonly string[] | undefined,
): Partial<TransferReceipt> {
  const isCancel = aborted || (err instanceof TransferError && err.errorCode === "TRANSFER_CANCELLED");
  const state: TransferState = isCancel ? "cancelled" : "failed";
  const errorCode: TransferErrorCode = isCancel
    ? "TRANSFER_CANCELLED"
    : err instanceof TransferError
      ? err.errorCode
      : "TRANSFER_TRANSPORT_FAILED";
  const fallbackReason = err instanceof TransferError ? err.fallbackReason : undefined;
  return {
    state,
    errorCode,
    errorSummary: sanitizeTransferErrorText(err, extraRedact),
    ...(fallbackReason ? { fallbackReason } : {}),
  };
}

export function registerTransfer(
  server: PluginServerContext,
  blocks: BlockStore,
  options?: TransferOptions,
): TransferService {
  const {
    configPath,
    receiptsPath,
    inboxDir,
    binDir,
    cfHomeDir,
    now,
    pollIntervalMs,
    workerNodeCommand,
    directBindHost,
    setup,
  } = resolveTransferRuntimeConfig(options);
  const activeTests = new Set<AbortController>();

  let queue: Promise<unknown> = Promise.resolve();
  const active = new Map<string, ActiveTransferHandle>();
  const subscribers = new Set<(event: TransferLiveEvent) => void>();

  function serialized<T>(fn: () => Promise<T>): Promise<T> {
    const next = queue.then(fn, fn);
    queue = next.catch(() => {});
    return next;
  }

  function emit(event: TransferLiveEvent): void {
    for (const listener of subscribers) {
      try {
        listener(event);
      } catch {
        // Never break transfer pipeline on subscriber errors.
      }
    }
  }

  async function loadConfig(): Promise<TransferConfigStore> {
    return (await readJsonStore(configPath, transferConfigStoreSchema)) ?? { ...DEFAULT_TRANSFER_CONFIG };
  }

  async function saveConfig(cfg: TransferConfigStore): Promise<TransferConfigStore> {
    const parsed = transferConfigStoreSchema.parse(cfg);
    await writeJsonStore(configPath, parsed);
    return parsed;
  }

  async function loadReceipts(): Promise<z.output<typeof transferReceiptStoreSchema>> {
    return (await readJsonStore(receiptsPath, transferReceiptStoreSchema)) ?? {
      version: TRANSFER_RECEIPT_STORE_VERSION,
      receipts: {},
    };
  }

  function pruneReceipts(map: Record<string, TransferReceipt>): Record<string, TransferReceipt> {
    const sorted = Object.values(map).sort((a, b) => b.updatedAt - a.updatedAt).slice(0, MAX_RECEIPTS);
    const out: Record<string, TransferReceipt> = {};
    for (const item of sorted) out[item.idempotencyKey] = item;
    return out;
  }

  async function saveReceipt(receipt: TransferReceipt, options?: { notify?: boolean }): Promise<TransferReceipt> {
    const parsed = transferReceiptSchema.parse(receipt);
    await serialized(async () => {
      const store = await loadReceipts();
      store.receipts[parsed.idempotencyKey] = parsed;
      store.receipts = pruneReceipts(store.receipts);
      await writeJsonStore(receiptsPath, store);
    });
    if (options?.notify !== false) {
      emit({ type: "update", receipt: toReceiptView(parsed) });
    }
    return parsed;
  }

  async function listReceipts(): Promise<TransferReceipt[]> {
    const store = await loadReceipts();
    return Object.values(store.receipts).sort((a, b) => b.updatedAt - a.updatedAt).slice(0, MAX_RECEIPTS);
  }

  async function acceptHandshake(params: {
    ch: FrameChannel;
    sessionId: string;
    secret: Buffer;
    kind: TransferTransportKind;
    timeoutMs: number;
    onAccepted: (res: { ch: FrameChannel; key: Buffer; transportKind: TransferTransportKind }) => boolean;
  }): Promise<void> {
    try {
      const raw = await params.ch.nextFrame(params.timeoutMs);
      const msg = JSON.parse(raw.toString("utf8")) as { type?: unknown; v?: unknown; sessionId?: unknown; pubKey?: unknown; proof?: unknown };
      if (msg?.type !== "hello" || msg.v !== 1 || msg.sessionId !== params.sessionId || typeof msg.pubKey !== "string" || typeof msg.proof !== "string") {
        throw new TransferError("TRANSFER_AUTH_FAILED", "Malformed handshake hello.");
      }
      if (!verifyHandshakeProof(params.secret, "client-hello", params.sessionId, msg.proof, msg.pubKey)) {
        throw new TransferError("TRANSFER_AUTH_FAILED", "Invalid handshake proof.");
      }
      const kp = generateX25519KeyPair();
      const key = deriveTransferSessionKey(kp.privateKey, msg.pubKey, params.secret, params.sessionId);
      const ack = {
        type: "hello_ack",
        v: 1,
        sessionId: params.sessionId,
        pubKey: kp.publicKeyB64,
        proof: computeHandshakeProof(params.secret, "server-ack", params.sessionId, kp.publicKeyB64, msg.pubKey),
      };
      if (!params.onAccepted({ ch: params.ch, key, transportKind: params.kind })) {
        params.ch.close();
        return;
      }
      params.ch.sendRaw(Buffer.from(JSON.stringify(ack), "utf8"));
    } catch {
      params.ch.close();
    }
  }

  async function openTunnelSession(params:
    | {
        mode: "direct";
        sessionId: string;
        connectionId: string;
        config: TransferConfigStore;
        signal: AbortSignal;
        onDirectConnection: (conn: TunnelWsConnection) => void;
      }
    | {
        mode: "room";
        sessionId: string;
        connectionId: string;
        config: TransferConfigStore;
        signal: AbortSignal;
      },
  ): Promise<{ baseWsUrl: string; pathToken: string; close: () => void }> {
    const extraRedact = params.config.tunnelHostname ? [params.config.tunnelHostname] : undefined;
    const launcher = options?.tunnelLauncherOverride === undefined
      ? spawnCloudflaredTunnel
      : options.tunnelLauncherOverride;
    if (!launcher) {
      throw new TunnelUnavailableError("cloudflared tunnel launcher is disabled.", extraRedact);
    }
    const localServer = params.mode === "direct"
      ? await createLocalTransferWsServer({ mode: "direct", onDirectConnection: params.onDirectConnection })
      : await createLocalTransferWsServer({ mode: "room", sessionId: params.sessionId, connectionId: params.connectionId });

    let tunnelHandle: { baseWsUrl: string; close: () => void };
    try {
      tunnelHandle = await launcher({
        localPort: localServer.port,
        healthToken: localServer.healthToken,
        protocol: params.config.tunnelProtocol,
        startupTimeoutMs: params.config.tunnelStartupTimeoutMs,
        tunnelManaged: params.config.tunnelManaged,
        tunnelId: params.config.tunnelId,
        tunnelName: params.config.tunnelName,
        tunnelHostname: params.config.tunnelHostname,
        binDir,
        cfHomeDir,
        cloudflaredBinOverride: options?.cloudflaredBinOverride,
        signal: params.signal,
      });
    } catch (err) {
      localServer.close();
      if (err instanceof TunnelUnavailableError) throw err;
      throw new TunnelUnavailableError(
        err instanceof Error ? err.message : "Failed to start cloudflared tunnel.",
        extraRedact,
      );
    }

    let closed = false;
    return {
      baseWsUrl: tunnelHandle.baseWsUrl,
      pathToken: localServer.pathToken,
      close() {
        if (closed) return;
        closed = true;
        try { tunnelHandle.close(); } catch {}
        try { localServer.close(); } catch {}
      },
    };
  }

  async function openTcpPhase(params: {
    sessionId: string;
    secret: Buffer;
    directTimeoutMs: number;
    signal: AbortSignal;
  }): Promise<{
    candidates: DirectCandidate[];
    waitWinner: () => Promise<{ ch: FrameChannel; key: Buffer; transportKind: TransferTransportKind }>;
    close: () => void;
  }> {
    let settled = false;
    let winnerSocket: Socket | undefined;
    const probeSockets = new Set<Socket>();
    let resolveWinner!: (val: { ch: FrameChannel; key: Buffer; transportKind: TransferTransportKind }) => void;
    let rejectWinner!: (err: Error) => void;
    const winnerPromise = new Promise<{ ch: FrameChannel; key: Buffer; transportKind: TransferTransportKind }>((res, rej) => {
      resolveWinner = res;
      rejectWinner = rej;
    });

    const tcpServer: Server = createServer(sock => {
      if (settled) {
        sock.destroy();
        return;
      }
      probeSockets.add(sock);
      const ch = makeFrameChannel(buf => {
        sock.write(encodeTcpLengthFrame(buf));
      }, () => sock.destroy());
      const decoder = new TcpFrameDecoder();
      sock.on("data", chunk => {
        try {
          for (const frame of decoder.push(Buffer.from(chunk))) ch.onFrame(frame);
        } catch (err) {
          ch.onClose(err instanceof Error ? err : new Error("Decode error"));
          sock.destroy();
        }
      });
      sock.on("close", () => {
        probeSockets.delete(sock);
        ch.onClose(new Error("Socket closed."));
      });
      sock.on("error", err => ch.onClose(err));
      const remoteIp = (sock.remoteAddress ?? "").replace(/^::ffff:/, "");
      const kind: TransferTransportKind = /^100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(remoteIp) ? "tailscale" : "direct";
      void acceptHandshake({
        ch,
        sessionId: params.sessionId,
        secret: params.secret,
        kind,
        timeoutMs: params.directTimeoutMs + 10_000,
        onAccepted(res) {
          if (settled) return false;
          settled = true;
          clearTimeout(overallTimer);
          params.signal.removeEventListener("abort", onAbort);
          winnerSocket = sock;
          try { tcpServer.close(); } catch {}
          for (const s of probeSockets) {
            if (s !== sock) try { s.destroy(); } catch {}
          }
          probeSockets.clear();
          resolveWinner(res);
          return true;
        },
      });
    });

    const close = () => {
      clearTimeout(overallTimer);
      params.signal.removeEventListener("abort", onAbort);
      try { tcpServer.close(); } catch {}
      for (const s of probeSockets) {
        if (s !== winnerSocket) try { s.destroy(); } catch {}
      }
      probeSockets.clear();
      if (winnerSocket) try { winnerSocket.destroy(); } catch {}
    };

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      close();
      rejectWinner(err);
    };

    const onAbort = () => fail(new TransferError("TRANSFER_CANCELLED", "Transfer cancelled."));
    params.signal.addEventListener("abort", onAbort, { once: true });
    const overallTimer = setTimeout(() => {
      fail(new TransferError("TRANSFER_TIMEOUT", "Timed out waiting for direct transfer connection."));
    }, Math.max(45_000, params.directTimeoutMs * 4));
    overallTimer.unref?.();

    await new Promise<void>((resolve, reject) => {
      tcpServer.once("error", reject);
      tcpServer.listen(0, directBindHost, () => resolve());
    });
    const addr = tcpServer.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;
    const candidates = port > 0
      ? (options?.directCandidatesOverride ? options.directCandidatesOverride(port) : discoverDirectCandidates(port))
      : [];

    return {
      candidates,
      waitWinner: () => winnerPromise,
      close: () => {
        if (!settled) {
          settled = true;
          close();
          rejectWinner(new TransferError("TRANSFER_TRANSPORT_FAILED", "Direct phase closed."));
        } else {
          close();
        }
      },
    };
  }

  async function openTunnelPhase(params: {
    sessionId: string;
    connectionId: string;
    secret: Buffer;
    config: TransferConfigStore;
    signal: AbortSignal;
  }): Promise<{
    wsUrl: string;
    waitWinner: () => Promise<{ ch: FrameChannel; key: Buffer; transportKind: TransferTransportKind }>;
    close: () => void;
  }> {
    let settled = false;
    let winnerConn: TunnelWsConnection | undefined;
    const conns = new Set<TunnelWsConnection>();
    let resolveWinner!: (val: { ch: FrameChannel; key: Buffer; transportKind: TransferTransportKind }) => void;
    let rejectWinner!: (err: Error) => void;
    const winnerPromise = new Promise<{ ch: FrameChannel; key: Buffer; transportKind: TransferTransportKind }>((res, rej) => {
      resolveWinner = res;
      rejectWinner = rej;
    });

    const session = await openTunnelSession({
      mode: "direct",
      sessionId: params.sessionId,
      connectionId: params.connectionId,
      config: params.config,
      signal: params.signal,
      onDirectConnection(conn) {
        if (settled) {
          conn.close();
          return;
        }
        conns.add(conn);
        const ch = makeFrameChannel(buf => conn.send(buf), () => conn.close());
        conn.onFrame = buf => ch.onFrame(buf);
        conn.onClose = err => {
          conns.delete(conn);
          ch.onClose(err);
        };
        void acceptHandshake({
          ch,
          sessionId: params.sessionId,
          secret: params.secret,
          kind: "tunnel",
          timeoutMs: 30_000,
          onAccepted(res) {
            if (settled) return false;
            settled = true;
            clearTimeout(overallTimer);
            params.signal.removeEventListener("abort", onAbort);
            winnerConn = conn;
            for (const c of conns) {
              if (c !== conn) try { c.close(); } catch {}
            }
            conns.clear();
            resolveWinner(res);
            return true;
          },
        });
      },
    });

    const close = () => {
      clearTimeout(overallTimer);
      params.signal.removeEventListener("abort", onAbort);
      for (const c of conns) {
        if (c !== winnerConn) try { c.close(); } catch {}
      }
      conns.clear();
      try { winnerConn?.close(); } catch {}
      session.close();
    };

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      close();
      rejectWinner(err);
    };

    const onAbort = () => fail(new TransferError("TRANSFER_CANCELLED", "Transfer cancelled."));
    params.signal.addEventListener("abort", onAbort, { once: true });
    const overallTimer = setTimeout(() => {
      fail(new TransferError("TRANSFER_TIMEOUT", "Timed out waiting for tunnel transfer connection."));
    }, 60_000);
    overallTimer.unref?.();

    return {
      wsUrl: buildTunnelDirectWsUrl(session.baseWsUrl, session.pathToken),
      waitWinner: () => winnerPromise,
      close: () => {
        if (!settled) {
          settled = true;
          close();
          rejectWinner(new TransferError("TRANSFER_TRANSPORT_FAILED", "Tunnel phase closed."));
        } else {
          close();
        }
      },
    };
  }

  function openRelayPhase(params: {
    sessionId: string;
    connectionId: string;
    secret: Buffer;
    relayUrl: string;
    signal: AbortSignal;
  }): {
    wsUrl: string;
    waitWinner: () => Promise<{ ch: FrameChannel; key: Buffer; transportKind: TransferTransportKind }>;
    close: () => void;
  } {
    let settled = false;
    let relayWs: WebSocket | undefined;
    let resolveWinner!: (val: { ch: FrameChannel; key: Buffer; transportKind: TransferTransportKind }) => void;
    let rejectWinner!: (err: Error) => void;
    const winnerPromise = new Promise<{ ch: FrameChannel; key: Buffer; transportKind: TransferTransportKind }>((res, rej) => {
      resolveWinner = res;
      rejectWinner = rej;
    });

    const close = () => {
      clearTimeout(overallTimer);
      params.signal.removeEventListener("abort", onAbort);
      if (relayWs && relayWs.readyState <= 1) try { relayWs.close(); } catch {}
    };

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      close();
      rejectWinner(err);
    };

    const onAbort = () => fail(new TransferError("TRANSFER_CANCELLED", "Transfer cancelled."));
    params.signal.addEventListener("abort", onAbort, { once: true });
    const overallTimer = setTimeout(() => {
      fail(new TransferError("TRANSFER_TIMEOUT", "Timed out waiting for relay transfer connection."));
    }, 60_000);
    overallTimer.unref?.();

    const serverRelayUrl = buildRelayRoleUrl(params.relayUrl, params.sessionId, "server", params.connectionId);
    const workerRelayUrl = buildRelayRoleUrl(params.relayUrl, params.sessionId, "client", params.connectionId);

    if (typeof WebSocket !== "function") {
      fail(new TransferError("REMOTE_RUNTIME_UNAVAILABLE", "WebSocket runtime unavailable on coordinator host."));
    } else {
      const ws = new WebSocket(serverRelayUrl);
      ws.binaryType = "arraybuffer";
      relayWs = ws;
      const ch = makeFrameChannel(buf => {
        if (ws.readyState !== 1) throw new TransferError("TRANSFER_TRANSPORT_FAILED", "Relay WebSocket closed.");
        ws.send(buf);
      }, () => {
        if (ws.readyState <= 1) try { ws.close(); } catch {}
      });
      ws.addEventListener("message", ev => {
        if (ev.data instanceof Blob) {
          void ev.data.arrayBuffer().then(ab => ch.onFrame(toBuffer(ab))).catch(err => ch.onClose(err instanceof Error ? err : new Error("Blob error")));
        } else {
          ch.onFrame(toBuffer(ev.data));
        }
      });
      ws.addEventListener("close", () => ch.onClose(new Error("Relay WebSocket closed.")));
      ws.addEventListener("error", () => {
        ch.onClose(new Error("Relay WebSocket error."));
        if (!settled) fail(new TransferError("TRANSFER_TRANSPORT_FAILED", "Relay WebSocket connection failed."));
      });
      ws.addEventListener("open", () => {
        if (settled) return;
        void acceptHandshake({
          ch,
          sessionId: params.sessionId,
          secret: params.secret,
          kind: "relay",
          timeoutMs: 30_000,
          onAccepted(res) {
            if (settled) return false;
            settled = true;
            clearTimeout(overallTimer);
            params.signal.removeEventListener("abort", onAbort);
            resolveWinner(res);
            return true;
          },
        });
      });
    }

    return {
      wsUrl: workerRelayUrl,
      waitWinner: () => winnerPromise,
      close: () => {
        if (!settled) {
          settled = true;
          close();
          rejectWinner(new TransferError("TRANSFER_TRANSPORT_FAILED", "Relay phase closed."));
        } else {
          close();
        }
      },
    };
  }

  function startSenderReadLoop(ch: FrameChannel, key: Buffer, sessionId: string) {
    let recvSeq = 1n;
    let lastAck = 0n;
    let ackWaiter: (() => void) | undefined;
    let remoteErr: { code?: string; reason?: string } | undefined;
    let verified: { ok?: boolean; sha256?: string } | undefined;

    const wakeAck = () => {
      if (!ackWaiter) return;
      const w = ackWaiter;
      ackWaiter = undefined;
      w();
    };

    const handleFrame = (frameType: number, plaintext: Buffer) => {
      if (frameType === TRANSFER_FRAME_TYPE.ACK) {
        const msg = JSON.parse(plaintext.toString("utf8")) as { ackSeq?: string };
        const ack = BigInt(msg.ackSeq ?? "0");
        if (ack > lastAck) lastAck = ack;
        wakeAck();
      } else if (frameType === TRANSFER_FRAME_TYPE.VERIFIED) {
        verified = JSON.parse(plaintext.toString("utf8")) as { ok?: boolean; sha256?: string };
        wakeAck();
      } else if (frameType === TRANSFER_FRAME_TYPE.ERROR) {
        remoteErr = JSON.parse(plaintext.toString("utf8")) as { code?: string; reason?: string };
        wakeAck();
      }
    };

    const done = (async () => {
      try {
        while (!verified && !remoteErr) {
          const raw = await ch.nextFrame(60_000);
          const f = decryptTransferFrame(key, sessionId, TRANSFER_DIR.CLIENT_TO_SERVER, recvSeq, raw);
          if (f.seq !== recvSeq) throw new TransferError("TRANSFER_AUTH_FAILED", "Unexpected frame sequence.");
          recvSeq++;
          handleFrame(f.frameType, f.plaintext);
        }
      } catch (err) {
        if (!verified) {
          remoteErr = err instanceof TransferError
            ? { code: err.errorCode, reason: err.message }
            : { code: "TRANSFER_TRANSPORT_FAILED", reason: sanitizeTransferErrorText(err) };
        }
        wakeAck();
      }
    })();

    return {
      done,
      getLastAck: () => lastAck,
      getRemoteErr: () => remoteErr,
      getVerified: () => verified,
      waitForAck: () => new Promise<void>(resolve => { ackWaiter = resolve; }),
    };
  }

  async function runLocalSender(params: {
    ch: FrameChannel;
    key: Buffer;
    sessionId: string;
    fileInfo: { targetPath: string; size: number; fileName: string };
    chunkSize: number;
    signal: AbortSignal;
    onProgress: (bytes: number, total: number) => void;
  }): Promise<{ bytesTransferred: number; sha256: string }> {
    let sendSeq = 1n;
    const sendFrame = (ft: (typeof TRANSFER_FRAME_TYPE)[keyof typeof TRANSFER_FRAME_TYPE], pt: Buffer) => {
      params.ch.sendRaw(encryptTransferFrame(params.key, params.sessionId, TRANSFER_DIR.SERVER_TO_CLIENT, sendSeq++, ft, pt));
    };
    const reader = startSenderReadLoop(params.ch, params.key, params.sessionId);

    sendFrame(
      TRANSFER_FRAME_TYPE.META,
      Buffer.from(JSON.stringify({ totalBytes: params.fileInfo.size, chunkSize: params.chunkSize, fileName: params.fileInfo.fileName }), "utf8"),
    );

    const hash = createHash("sha256");
    const fh = await open(params.fileInfo.targetPath, "r");
    let pos = 0;
    let bytesSent = 0;
    try {
      const chunkBuf = Buffer.allocUnsafe(params.chunkSize);
      while (pos < params.fileInfo.size) {
        assertSenderHealthy(params.signal, reader.getRemoteErr);
        const { bytesRead } = await fh.read(chunkBuf, 0, Math.min(params.chunkSize, params.fileInfo.size - pos), pos);
        if (bytesRead === 0) break;
        const slice = Buffer.from(chunkBuf.subarray(0, bytesRead));
        hash.update(slice);
        while (!reader.getRemoteErr() && !params.signal.aborted && (sendSeq - 1n) - reader.getLastAck() >= MAX_IN_FLIGHT_FRAMES) {
          await reader.waitForAck();
        }
        assertSenderHealthy(params.signal, reader.getRemoteErr);
        sendFrame(TRANSFER_FRAME_TYPE.DATA, slice);
        pos += bytesRead;
        bytesSent += bytesRead;
        params.onProgress(bytesSent, params.fileInfo.size);
      }
    } finally {
      await fh.close().catch(() => {});
    }

    const sha256 = hash.digest("hex");
    sendFrame(TRANSFER_FRAME_TYPE.DONE, Buffer.from(JSON.stringify({ totalBytes: bytesSent, sha256 }), "utf8"));
    await reader.done;
    const finalErr = reader.getRemoteErr();
    if (finalErr) throw new TransferError(asTransferErrorCode(finalErr.code), finalErr.reason ?? "Remote transfer failed.");
    const finalVerified = reader.getVerified();
    if (!finalVerified || finalVerified.ok !== true || finalVerified.sha256 !== sha256) {
      throw new TransferError("TRANSFER_INTEGRITY_MISMATCH", "Receiver failed SHA-256 verification.");
    }
    return { bytesTransferred: bytesSent, sha256 };
  }

  async function readReceiverMeta(
    ch: FrameChannel,
    key: Buffer,
    sessionId: string,
    maxFileBytes: number,
    sendErr: (code: TransferErrorCode, reason: string) => void,
  ): Promise<number> {
    const metaRaw = await ch.nextFrame(30_000);
    const metaF = decryptTransferFrame(key, sessionId, TRANSFER_DIR.CLIENT_TO_SERVER, 1n, metaRaw);
    if (metaF.seq !== 1n || metaF.frameType !== TRANSFER_FRAME_TYPE.META) {
      throw new TransferError("TRANSFER_TRANSPORT_FAILED", "Expected META frame.");
    }
    const meta = JSON.parse(metaF.plaintext.toString("utf8")) as { totalBytes?: number };
    const totalBytes = Number(meta.totalBytes);
    if (!Number.isSafeInteger(totalBytes) || totalBytes < 0 || totalBytes > maxFileBytes) {
      sendErr("SOURCE_TOO_LARGE", "Incoming file exceeds maxFileBytes.");
      throw new TransferError("SOURCE_TOO_LARGE", "Incoming file exceeds maxFileBytes.");
    }
    return totalBytes;
  }

  async function receiveDataFrames(params: {
    ch: FrameChannel;
    key: Buffer;
    sessionId: string;
    fh: Awaited<ReturnType<typeof open>>;
    hash: ReturnType<typeof createHash>;
    totalBytes: number;
    signal: AbortSignal;
    onProgress: (bytes: number, total: number) => void;
    sendFrame: (ft: (typeof TRANSFER_FRAME_TYPE)[keyof typeof TRANSFER_FRAME_TYPE], pt: Buffer) => void;
    sendErr: (code: TransferErrorCode, reason: string) => void;
  }): Promise<{ bytesWritten: number; doneMsg: { totalBytes?: number; sha256?: string } }> {
    let recvSeq = 2n;
    let bytesWritten = 0;
    let chunks = 0;
    while (true) {
      if (params.signal.aborted) throw new TransferError("TRANSFER_CANCELLED", "Transfer cancelled.");
      const raw = await params.ch.nextFrame(60_000);
      const f = decryptTransferFrame(params.key, params.sessionId, TRANSFER_DIR.CLIENT_TO_SERVER, recvSeq, raw);
      if (f.seq !== recvSeq) throw new TransferError("TRANSFER_AUTH_FAILED", "Unexpected frame sequence.");
      recvSeq++;
      if (f.frameType === TRANSFER_FRAME_TYPE.DATA) {
        if (bytesWritten + f.plaintext.length > params.totalBytes) {
          params.sendErr("TRANSFER_INTEGRITY_MISMATCH", "Received more bytes than declared.");
          throw new TransferError("TRANSFER_INTEGRITY_MISMATCH", "Received more bytes than declared.");
        }
        await params.fh.write(f.plaintext, 0, f.plaintext.length, bytesWritten);
        params.hash.update(f.plaintext);
        bytesWritten += f.plaintext.length;
        chunks++;
        params.onProgress(bytesWritten, params.totalBytes);
        if (chunks % 4 === 0 || bytesWritten === params.totalBytes) {
          params.sendFrame(TRANSFER_FRAME_TYPE.ACK, Buffer.from(JSON.stringify({ ackSeq: String(f.seq), bytesReceived: bytesWritten }), "utf8"));
        }
      } else if (f.frameType === TRANSFER_FRAME_TYPE.DONE) {
        return { bytesWritten, doneMsg: JSON.parse(f.plaintext.toString("utf8")) as { totalBytes?: number; sha256?: string } };
      } else if (f.frameType === TRANSFER_FRAME_TYPE.ERROR) {
        const er = JSON.parse(f.plaintext.toString("utf8")) as { code?: string; reason?: string };
        throw new TransferError(asTransferErrorCode(er.code), er.reason ?? "Remote sender failed.");
      }
    }
  }

  async function runLocalReceiver(params: {
    ch: FrameChannel;
    key: Buffer;
    sessionId: string;
    fileInfo: { targetPath: string; partPath: string };
    overwrite: boolean;
    maxFileBytes: number;
    signal: AbortSignal;
    onProgress: (bytes: number, total: number) => void;
    onVerifying: () => void;
  }): Promise<{ bytesTransferred: number; sha256: string }> {
    let sendSeq = 1n;
    const sendFrame = (ft: (typeof TRANSFER_FRAME_TYPE)[keyof typeof TRANSFER_FRAME_TYPE], pt: Buffer) => {
      params.ch.sendRaw(encryptTransferFrame(params.key, params.sessionId, TRANSFER_DIR.SERVER_TO_CLIENT, sendSeq++, ft, pt));
    };
    const sendErr = (code: TransferErrorCode, reason: string) => {
      try { sendFrame(TRANSFER_FRAME_TYPE.ERROR, Buffer.from(JSON.stringify({ code, reason }), "utf8")); } catch {}
    };

    const totalBytes = await readReceiverMeta(params.ch, params.key, params.sessionId, params.maxFileBytes, sendErr);
    const fh = await open(params.fileInfo.partPath, "wx", 0o600);
    const hash = createHash("sha256");
    let committed = false;

    try {
      const { bytesWritten, doneMsg } = await receiveDataFrames({
        ch: params.ch,
        key: params.key,
        sessionId: params.sessionId,
        fh,
        hash,
        totalBytes,
        signal: params.signal,
        onProgress: params.onProgress,
        sendFrame,
        sendErr,
      });
      params.onVerifying();
      await fh.sync();
      await fh.close();

      const sha256 = hash.digest("hex");
      if (bytesWritten !== totalBytes || Number(doneMsg.totalBytes) !== bytesWritten || doneMsg.sha256 !== sha256) {
        sendErr("TRANSFER_INTEGRITY_MISMATCH", "SHA-256 or byte count mismatch.");
        throw new TransferError("TRANSFER_INTEGRITY_MISMATCH", "SHA-256 or byte count mismatch.");
      }
      await commitReceivedPartFile(params.fileInfo.partPath, params.fileInfo.targetPath, params.overwrite);
      committed = true;
      sendFrame(TRANSFER_FRAME_TYPE.VERIFIED, Buffer.from(JSON.stringify({ ok: true, bytesWritten, sha256 }), "utf8"));
      return { bytesTransferred: bytesWritten, sha256 };
    } finally {
      await fh.close().catch(() => {});
      if (!committed) await unlink(params.fileInfo.partPath).catch(() => {});
    }
  }

  async function resolveRemoteProjectPath(target: PaseoApi, serverId: string, endpoint: TransferEndpoint): Promise<string | undefined> {
    if (endpoint.scope !== "project") return undefined;
    const caps = await readCapabilities(target, false, () => false);
    const resolved = resolveTargetProject(endpoint.project, caps.projects ?? []);
    if (!resolved.ok) {
      throw new TransferError(resolved.errorCode, resolved.reason);
    }
    if (await blocks.isBlocked(serverId, [endpoint.project, resolved.project.projectId, resolved.project.name, resolved.project.rootPath])) {
      throw new TransferError("PROJECT_BLOCKED", "This project is blocked for plugin-initiated transfers on the target host (host-level-guardrail).");
    }
    return resolved.project.rootPath;
  }

  async function resolveLocalProjectPath(paseo: PaseoApi, selfServerId: string, endpoint: TransferEndpoint): Promise<string> {
    if (endpoint.scope === "inbox") return inboxDir;
    const caps = await readCapabilities(paseo, true, () => false);
    const resolved = resolveTargetProject(endpoint.project, caps.projects ?? []);
    if (!resolved.ok) {
      throw new TransferError(resolved.errorCode, resolved.reason);
    }
    if (await blocks.isBlocked(selfServerId, [endpoint.project, resolved.project.projectId, resolved.project.name, resolved.project.rootPath])) {
      throw new TransferError("PROJECT_BLOCKED", "This project is blocked for plugin-initiated transfers on the local host (host-level-guardrail).");
    }
    return resolved.project.rootPath;
  }

  async function disposeRemote(remote: PaseoApi | undefined): Promise<void> {
    if (!remote || typeof remote.dispose !== "function") return;
    try {
      await Promise.resolve(remote.dispose()).catch(() => {});
    } catch {
      // Ignore disposal errors.
    }
  }

  type StartFailure = { ok: false; errorCode: TransferErrorCode; reason: string; receipt?: TransferReceiptView };

  function normalizeStartEndpoints(rawInput: z.output<typeof transferStartRpc.input>):
    | { ok: true; source: TransferEndpoint; destination: TransferEndpoint }
    | StartFailure {
    const normSrc = normalizeEndpointPath(rawInput.source);
    if (!normSrc.ok) return { ok: false, errorCode: normSrc.errorCode, reason: normSrc.reason };
    const normDst = normalizeEndpointPath(rawInput.destination);
    if (!normDst.ok) return { ok: false, errorCode: normDst.errorCode, reason: normDst.reason };
    if (normSrc.endpoint.serverId === normDst.endpoint.serverId) {
      return { ok: false, errorCode: "TRANSFER_SAME_HOST", reason: "Source and destination must be different hosts." };
    }
    return { ok: true, source: normSrc.endpoint, destination: normDst.endpoint };
  }

  async function resolveStartConfigAndReceipt(
    rawInput: z.output<typeof transferStartRpc.input>,
    source: TransferEndpoint,
    destination: TransferEndpoint,
  ): Promise<
    | { ok: true; reused: true; response: z.output<typeof transferStartRpc.output> }
    | { ok: true; reused: false; config: TransferConfigStore; transportMode: TransferTransportMode; idempotencyKey: string; digest: string }
    | StartFailure
  > {
    let config: TransferConfigStore;
    try {
      config = await loadConfig();
      await blocks.list();
    } catch {
      return { ok: false, errorCode: "TRANSFER_CONFIG_INVALID", reason: "Local transfer or blocklist configuration is invalid or unreadable." };
    }
    const transportMode: TransferTransportMode = rawInput.transportMode ?? config.transportMode;
    const idempotencyKey = rawInput.idempotencyKey ?? `xfer-${randomUUID().slice(0, 12)}`;
    let resolution;
    try {
      const store = await loadReceipts();
      const existing = Object.hasOwn(store.receipts, idempotencyKey) ? store.receipts[idempotencyKey] : undefined;
      resolution = resolveTransferReceipt(
        { idempotencyKey, source, destination, overwrite: rawInput.overwrite, transportMode },
        existing,
      );
    } catch {
      return { ok: false, errorCode: "TRANSFER_CONFIG_INVALID", reason: "Local transfer receipt store is invalid or unreadable." };
    }
    if (resolution.action === "reject") {
      return { ok: false, errorCode: resolution.errorCode, reason: resolution.reason };
    }
    if (resolution.action === "reuse") {
      return {
        ok: true,
        reused: true,
        response: {
          ok: true,
          reused: true,
          completed: isTerminalTransferState(resolution.receipt.state),
          trustBoundary: "host-level-guardrail",
          receipt: toReceiptView(resolution.receipt),
        },
      };
    }
    return { ok: true, reused: false, config, transportMode, idempotencyKey, digest: resolution.digest };
  }

  async function resolveDirectoryAndRoutes(
    paseo: PaseoApi,
    source: TransferEndpoint,
    destination: TransferEndpoint,
    transportMode: TransferTransportMode,
  ): Promise<
    | { ok: true; selfServerId: string; srcIsSelf: boolean; dstIsSelf: boolean; mode: TransferMode; remoteIds: Set<string> }
    | StartFailure
  > {
    let directory;
    try {
      directory = await readPaseoNodes(paseo, false);
    } catch {
      return { ok: false, errorCode: "NODE_OFFLINE", reason: "Paseo host directory unavailable." };
    }
    const selfServerId = directory.self.serverId;
    if (!selfServerId) {
      return { ok: false, errorCode: "NODE_OFFLINE", reason: "Local Paseo server ID unavailable." };
    }
    const srcIsSelf = source.serverId === selfServerId;
    const dstIsSelf = destination.serverId === selfServerId;
    const mode: TransferMode = srcIsSelf ? "push" : (dstIsSelf ? "pull" : "peer_to_peer");
    if (mode === "peer_to_peer" && transportMode === "direct-only") {
      return {
        ok: false,
        errorCode: "TRANSFER_CONFIG_INVALID",
        reason: "Peer-to-peer transfers between two remote hosts require tunnel or relay mode (auto, tunnel-only, or relay-only).",
      };
    }
    const remoteIds = new Set<string>();
    if (!srcIsSelf) remoteIds.add(source.serverId);
    if (!dstIsSelf) remoteIds.add(destination.serverId);
    for (const remoteId of remoteIds) {
      const node = directory.nodes.find(n => n.serverId === remoteId);
      const route = checkTargetRoute({ selfServerId, targetServerId: remoteId, node });
      if (!route.ok) {
        return {
          ok: false,
          errorCode: route.errorCode === "NODE_APP_ONLY_UNAVAILABLE" ? "NODE_APP_ONLY_UNAVAILABLE" : "NODE_OFFLINE",
          reason: route.reason,
        };
      }
    }
    return { ok: true, selfServerId, srcIsSelf, dstIsSelf, mode, remoteIds };
  }

  async function openHandlesAndPrepareRoots(params: {
    paseo: PaseoApi;
    selfServerId: string;
    source: TransferEndpoint;
    destination: TransferEndpoint;
    srcIsSelf: boolean;
    dstIsSelf: boolean;
    remoteIds: Set<string>;
    overwrite: boolean;
    maxFileBytes: number;
    transferId: string;
  }): Promise<
    | {
        ok: true;
        remoteHandles: Map<string, PaseoApi>;
        srcProjectRoot: string | undefined;
        dstProjectRoot: string | undefined;
        localFileInfo: { rootReal: string; targetPath: string; partPath?: string; size?: number; fileName: string } | undefined;
      }
    | StartFailure
  > {
    const remoteHandles = new Map<string, PaseoApi>();
    let srcProjectRoot: string | undefined;
    let dstProjectRoot: string | undefined;
    let localFileInfo: { rootReal: string; targetPath: string; partPath?: string; size?: number; fileName: string } | undefined;
    try {
      for (const remoteId of params.remoteIds) {
        const handle = await params.paseo.hosts.client(remoteId);
        remoteHandles.set(remoteId, handle);
        await verifyRemoteIdentity(handle, remoteId);
      }
      if (params.srcIsSelf) {
        srcProjectRoot = await resolveLocalProjectPath(params.paseo, params.selfServerId, params.source);
        localFileInfo = await prepareLocalFile(params.source, "send", srcProjectRoot, false, params.maxFileBytes, params.transferId);
      } else {
        srcProjectRoot = await resolveRemoteProjectPath(remoteHandles.get(params.source.serverId)!, params.source.serverId, params.source);
      }
      if (params.dstIsSelf) {
        dstProjectRoot = await resolveLocalProjectPath(params.paseo, params.selfServerId, params.destination);
        localFileInfo = await prepareLocalFile(params.destination, "receive", dstProjectRoot, params.overwrite, params.maxFileBytes, params.transferId);
      } else {
        dstProjectRoot = await resolveRemoteProjectPath(remoteHandles.get(params.destination.serverId)!, params.destination.serverId, params.destination);
      }
      return { ok: true, remoteHandles, srcProjectRoot, dstProjectRoot, localFileInfo };
    } catch (err) {
      for (const handle of remoteHandles.values()) await disposeRemote(handle);
      if (err instanceof TransferError) return { ok: false, errorCode: err.errorCode, reason: err.message };
      return { ok: false, errorCode: "TRANSFER_TRANSPORT_FAILED", reason: sanitizeTransferErrorText(err) };
    }
  }

  async function awaitTransferSettlement(
    run: Promise<TransferReceipt>,
    getCurrent: () => TransferReceipt,
    waitForCompletion: boolean,
    waitTimeoutMs: number,
  ): Promise<z.output<typeof transferStartRpc.output>> {
    if (!waitForCompletion) {
      return { ok: true, reused: false, completed: false, trustBoundary: "host-level-guardrail", receipt: toReceiptView(getCurrent()) };
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const waited = await Promise.race([
      run.then(receipt => ({ settled: true as const, receipt })),
      new Promise<{ settled: false }>(resolve => {
        timer = setTimeout(() => resolve({ settled: false }), waitTimeoutMs);
        timer.unref?.();
      }),
    ]);
    if (timer) clearTimeout(timer);
    if (!waited.settled) {
      return { ok: true, reused: false, completed: false, trustBoundary: "host-level-guardrail", receipt: toReceiptView(getCurrent()) };
    }
    if (waited.receipt.state === "completed") {
      return { ok: true, reused: false, completed: true, trustBoundary: "host-level-guardrail", receipt: toReceiptView(waited.receipt) };
    }
    return {
      ok: false,
      errorCode: waited.receipt.errorCode ?? "TRANSFER_TRANSPORT_FAILED",
      reason: waited.receipt.errorSummary ?? "Transfer did not complete.",
      receipt: toReceiptView(waited.receipt),
    };
  }

  type PushPullPhasesState = {
    activeTcp?: Awaited<ReturnType<typeof openTcpPhase>>;
    activeTunnel?: Awaited<ReturnType<typeof openTunnelPhase>>;
    activeRelay?: ReturnType<typeof openRelayPhase>;
    negotiatedFallbackReason?: TransferFallbackReason;
    initialDirectCandidates: DirectCandidate[];
    initialWsCandidate?: { url: string; kind: "tunnel" | "relay"; canFallback: boolean };
    initialCanFallback: boolean;
  };

  async function initAutoPushPullPhases(params: {
    sessionId: string;
    connectionId: string;
    secret: Buffer;
    config: TransferConfigStore;
    effectiveRelayUrl: string;
    signal: AbortSignal;
    state: PushPullPhasesState;
  }): Promise<void> {
    const tcp = await openTcpPhase({
      sessionId: params.sessionId,
      secret: params.secret,
      directTimeoutMs: params.config.directTimeoutMs,
      signal: params.signal,
    });
    if (tcp.candidates.length > 0) {
      params.state.activeTcp = tcp;
      params.state.initialDirectCandidates = tcp.candidates;
      params.state.initialCanFallback = true;
      return;
    }
    tcp.close();
    params.state.negotiatedFallbackReason = "DIRECT_UNREACHABLE";
    if (params.config.tunnelEnabled) {
      try {
        params.state.activeTunnel = await openTunnelPhase({
          sessionId: params.sessionId,
          connectionId: params.connectionId,
          secret: params.secret,
          config: params.config,
          signal: params.signal,
        });
        params.state.initialWsCandidate = { url: params.state.activeTunnel.wsUrl, kind: "tunnel", canFallback: true };
        return;
      } catch {
        params.state.negotiatedFallbackReason = "TUNNEL_UNAVAILABLE";
      }
    }
    params.state.activeRelay = openRelayPhase({
      sessionId: params.sessionId,
      connectionId: params.connectionId,
      secret: params.secret,
      relayUrl: params.effectiveRelayUrl,
      signal: params.signal,
    });
    params.state.initialWsCandidate = { url: params.state.activeRelay.wsUrl, kind: "relay", canFallback: false };
    if (!params.state.negotiatedFallbackReason) params.state.negotiatedFallbackReason = "TUNNEL_UNAVAILABLE";
  }

  async function initPushPullPhases(params: {
    transportMode: TransferTransportMode;
    initialFallbackReason: TransferFallbackReason | undefined;
    sessionId: string;
    connectionId: string;
    secret: Buffer;
    config: TransferConfigStore;
    effectiveRelayUrl: string;
    extraRedact: readonly string[] | undefined;
    signal: AbortSignal;
  }): Promise<PushPullPhasesState> {
    const state: PushPullPhasesState = {
      negotiatedFallbackReason: params.initialFallbackReason,
      initialDirectCandidates: [],
      initialCanFallback: false,
    };
    if (params.transportMode === "direct-only") {
      state.activeTcp = await openTcpPhase({
        sessionId: params.sessionId,
        secret: params.secret,
        directTimeoutMs: params.config.directTimeoutMs,
        signal: params.signal,
      });
      state.initialDirectCandidates = state.activeTcp.candidates;
      return state;
    }
    if (params.transportMode === "tunnel-only") {
      try {
        state.activeTunnel = await openTunnelPhase({
          sessionId: params.sessionId,
          connectionId: params.connectionId,
          secret: params.secret,
          config: params.config,
          signal: params.signal,
        });
      } catch (err) {
        throw new TransferError(
          "TRANSFER_TRANSPORT_FAILED",
          err instanceof Error ? err.message : "cloudflared tunnel unavailable.",
          "TUNNEL_UNAVAILABLE",
          params.extraRedact,
        );
      }
      state.initialWsCandidate = { url: state.activeTunnel.wsUrl, kind: "tunnel", canFallback: false };
      state.negotiatedFallbackReason = "POLICY_TUNNEL_ONLY";
      return state;
    }
    if (params.transportMode === "relay-only") {
      state.activeRelay = openRelayPhase({
        sessionId: params.sessionId,
        connectionId: params.connectionId,
        secret: params.secret,
        relayUrl: params.effectiveRelayUrl,
        signal: params.signal,
      });
      state.initialWsCandidate = { url: state.activeRelay.wsUrl, kind: "relay", canFallback: false };
      state.negotiatedFallbackReason = "POLICY_RELAY_ONLY";
      return state;
    }
    await initAutoPushPullPhases({ ...params, state });
    return state;
  }

  async function raceWithAbortSignal<T>(outerSignal: AbortSignal, fn: (pollSignal: AbortSignal) => Promise<T>): Promise<T> {
    const pollAc = new AbortController();
    const onOuterAbort = () => pollAc.abort();
    outerSignal.addEventListener("abort", onOuterAbort, { once: true });
    try {
      return await fn(pollAc.signal);
    } finally {
      pollAc.abort();
      outerSignal.removeEventListener("abort", onOuterAbort);
    }
  }

  async function waitRelayWinner(params: {
    activeRelay: ReturnType<typeof openRelayPhase>;
    term: PaseoTerminalHandle;
    signal: AbortSignal;
    fallbackReason: TransferFallbackReason | undefined;
    extraRedact: readonly string[] | undefined;
  }): Promise<{ ch: FrameChannel; key: Buffer; transportKind: TransferTransportKind }> {
    return raceWithAbortSignal(params.signal, pollSignal => Promise.race([
      params.activeRelay.waitWinner(),
      waitForWorkerResult(params.term, pollSignal, pollIntervalMs, 180_000).then(res => {
        if (!res) {
          throw new TransferError("TRANSFER_TRANSPORT_FAILED", "Remote worker exited before establishing relay channel.", params.fallbackReason, params.extraRedact);
        }
        throw new TransferError(asTransferErrorCode(res.code), res.reason ?? "Remote worker failed.", res.fallbackReason ?? params.fallbackReason, params.extraRedact);
      }),
    ]));
  }

  async function waitTunnelWinner(params: {
    activeTunnel: Awaited<ReturnType<typeof openTunnelPhase>>;
    term: PaseoTerminalHandle;
    signal: AbortSignal;
    fallbackReason: TransferFallbackReason | undefined;
    extraRedact: readonly string[] | undefined;
  }): Promise<{ ch: FrameChannel; key: Buffer; transportKind: TransferTransportKind } | "fallback"> {
    return raceWithAbortSignal(params.signal, async pollSignal => {
      const res = await Promise.race([
        params.activeTunnel.waitWinner().then(w => ({ kind: "winner" as const, winner: w })),
        waitForWorkerFallbackOrResult(params.term, 2, pollSignal, pollIntervalMs, 180_000).then(ev => ({ kind: "worker" as const, ev })),
      ]);
      if (res.kind === "winner") return res.winner;
      if (res.ev?.kind === "fallback") return "fallback";
      if (res.ev?.kind === "result") {
        throw new TransferError(
          asTransferErrorCode(res.ev.result.code),
          res.ev.result.reason ?? "Remote worker failed.",
          res.ev.result.fallbackReason ?? params.fallbackReason,
          params.extraRedact,
        );
      }
      throw new TransferError("TRANSFER_TIMEOUT", "Timed out waiting for tunnel handshake.", params.fallbackReason, params.extraRedact);
    });
  }

  async function waitDirectPhase1(params: {
    activeTcp: Awaited<ReturnType<typeof openTcpPhase>>;
    term: PaseoTerminalHandle;
    initialCanFallback: boolean;
    signal: AbortSignal;
    fallbackReason: TransferFallbackReason | undefined;
    extraRedact: readonly string[] | undefined;
  }): Promise<{ kind: "winner"; winner: { ch: FrameChannel; key: Buffer; transportKind: TransferTransportKind } } | { kind: "fallback"; reason: TransferFallbackReason }> {
    return raceWithAbortSignal(params.signal, async pollSignal => {
      const phase1 = await Promise.race([
        params.activeTcp.waitWinner().then(w => ({ kind: "winner" as const, winner: w })),
        params.initialCanFallback
          ? waitForWorkerFallbackOrResult(params.term, 1, pollSignal, pollIntervalMs, 180_000).then(ev => ({ kind: "worker" as const, ev }))
          : waitForWorkerResult(params.term, pollSignal, pollIntervalMs, 180_000).then(r => ({ kind: "worker" as const, ev: r ? { kind: "result" as const, result: r } : undefined })),
      ]);
      if (phase1.kind === "winner") return { kind: "winner", winner: phase1.winner };
      if (phase1.ev?.kind === "result") {
        throw new TransferError(asTransferErrorCode(phase1.ev.result.code), phase1.ev.result.reason ?? "Remote worker failed.", phase1.ev.result.fallbackReason, params.extraRedact);
      }
      if (phase1.ev?.kind === "fallback") return { kind: "fallback", reason: phase1.ev.reason };
      throw new TransferError("TRANSFER_TIMEOUT", "Timed out waiting for direct transfer connection.", params.fallbackReason, params.extraRedact);
    });
  }

  async function switchToRelayFallback(params: {
    state: PushPullPhasesState;
    term: PaseoTerminalHandle;
    stage: number;
    sessionId: string;
    connectionId: string;
    secret: Buffer;
    effectiveRelayUrl: string;
    signal: AbortSignal;
    extraRedact: readonly string[] | undefined;
  }): Promise<{ ch: FrameChannel; key: Buffer; transportKind: TransferTransportKind }> {
    params.state.activeTunnel?.close();
    params.state.activeTunnel = undefined;
    if (!params.state.negotiatedFallbackReason) params.state.negotiatedFallbackReason = "TUNNEL_UNAVAILABLE";
    params.state.activeRelay = openRelayPhase({
      sessionId: params.sessionId,
      connectionId: params.connectionId,
      secret: params.secret,
      relayUrl: params.effectiveRelayUrl,
      signal: params.signal,
    });
    sendChunkedFallbackConfig(params.term, params.stage, { url: params.state.activeRelay.wsUrl, kind: "relay", canFallback: false });
    return waitRelayWinner({
      activeRelay: params.state.activeRelay,
      term: params.term,
      signal: params.signal,
      fallbackReason: params.state.negotiatedFallbackReason,
      extraRedact: params.extraRedact,
    });
  }

  async function negotiateAfterDirectFallback(params: {
    state: PushPullPhasesState;
    term: PaseoTerminalHandle;
    sessionId: string;
    connectionId: string;
    secret: Buffer;
    config: TransferConfigStore;
    effectiveRelayUrl: string;
    signal: AbortSignal;
    extraRedact: readonly string[] | undefined;
  }): Promise<{ ch: FrameChannel; key: Buffer; transportKind: TransferTransportKind }> {
    if (params.config.tunnelEnabled) {
      let tunnelOpened = false;
      try {
        params.state.activeTunnel = await openTunnelPhase({
          sessionId: params.sessionId,
          connectionId: params.connectionId,
          secret: params.secret,
          config: params.config,
          signal: params.signal,
        });
        sendChunkedFallbackConfig(params.term, 1, { url: params.state.activeTunnel.wsUrl, kind: "tunnel", canFallback: true });
        tunnelOpened = true;
      } catch {
        params.state.activeTunnel?.close();
        params.state.activeTunnel = undefined;
        if (!params.state.negotiatedFallbackReason) params.state.negotiatedFallbackReason = "TUNNEL_UNAVAILABLE";
      }
      if (tunnelOpened && params.state.activeTunnel) {
        const tw = await waitTunnelWinner({
          activeTunnel: params.state.activeTunnel,
          term: params.term,
          signal: params.signal,
          fallbackReason: params.state.negotiatedFallbackReason,
          extraRedact: params.extraRedact,
        });
        if (tw !== "fallback") return tw;
        return switchToRelayFallback({ ...params, stage: 2 });
      }
    }
    return switchToRelayFallback({ ...params, stage: 1 });
  }

  async function negotiatePushPullWinner(params: {
    state: PushPullPhasesState;
    term: PaseoTerminalHandle;
    sessionId: string;
    connectionId: string;
    secret: Buffer;
    config: TransferConfigStore;
    effectiveRelayUrl: string;
    signal: AbortSignal;
    extraRedact: readonly string[] | undefined;
  }): Promise<{ ch: FrameChannel; key: Buffer; transportKind: TransferTransportKind }> {
    if (params.state.activeTcp) {
      const p1 = await waitDirectPhase1({
        activeTcp: params.state.activeTcp,
        term: params.term,
        initialCanFallback: params.state.initialCanFallback,
        signal: params.signal,
        fallbackReason: params.state.negotiatedFallbackReason,
        extraRedact: params.extraRedact,
      });
      if (p1.kind === "winner") return p1.winner;
      params.state.negotiatedFallbackReason = p1.reason;
      params.state.activeTcp.close();
      params.state.activeTcp = undefined;
      return negotiateAfterDirectFallback(params);
    }
    if (params.state.activeTunnel) {
      const tw = await waitTunnelWinner({
        activeTunnel: params.state.activeTunnel,
        term: params.term,
        signal: params.signal,
        fallbackReason: params.state.negotiatedFallbackReason,
        extraRedact: params.extraRedact,
      });
      if (tw !== "fallback") return tw;
      return switchToRelayFallback({ ...params, stage: 2 });
    }
    if (params.state.activeRelay) {
      return waitRelayWinner({
        activeRelay: params.state.activeRelay,
        term: params.term,
        signal: params.signal,
        fallbackReason: params.state.negotiatedFallbackReason,
        extraRedact: params.extraRedact,
      });
    }
    throw new TransferError("TRANSFER_TRANSPORT_FAILED", "No transport channel established.", params.state.negotiatedFallbackReason, params.extraRedact);
  }

  function buildPushPullWorkerConfig(params: {
    transferId: string;
    sessionId: string;
    connectionId: string;
    transferSecretB64: string;
    mode: "push" | "pull";
    remoteEndpoint: TransferEndpoint;
    remoteRoot: string | undefined;
    overwrite: boolean;
    config: TransferConfigStore;
    state: PushPullPhasesState;
  }): Record<string, unknown> {
    const cfg: Record<string, unknown> = {
      transferId: params.transferId,
      sessionId: params.sessionId,
      connectionId: params.connectionId,
      transferSecretB64: params.transferSecretB64,
      role: "client",
      ioMode: params.mode === "push" ? "receive" : "send",
      scope: params.remoteEndpoint.scope,
      relativePath: params.remoteEndpoint.relativePath,
      overwrite: params.overwrite,
      maxFileBytes: params.config.maxFileBytes,
      chunkSize: params.config.chunkSize,
      directCandidates: params.state.initialDirectCandidates,
      directTimeoutMs: params.config.directTimeoutMs,
    };
    if (params.remoteRoot) cfg.rootPath = params.remoteRoot;
    if (params.state.initialWsCandidate) cfg.wsCandidate = params.state.initialWsCandidate;
    if (params.state.initialCanFallback) {
      cfg.canFallback = true;
      cfg.fallbackWaitTimeoutMs = Math.max(45_000, params.config.tunnelStartupTimeoutMs + 15_000);
    }
    if (params.state.negotiatedFallbackReason) cfg.fallbackReason = params.state.negotiatedFallbackReason;
    return cfg;
  }

  async function executePushPullTransfer(params: {
    mode: "push" | "pull";
    transferId: string;
    sessionId: string;
    connectionId: string;
    secret: Buffer;
    transferSecretB64: string;
    workerSource: string;
    source: TransferEndpoint;
    destination: TransferEndpoint;
    srcProjectRoot: string | undefined;
    dstProjectRoot: string | undefined;
    localFileInfo: { rootReal: string; targetPath: string; partPath?: string; size?: number; fileName: string };
    remoteHandles: Map<string, PaseoApi>;
    createdWorkspaces: PaseoWorkspaceHandle[];
    createdTerminals: PaseoTerminalHandle[];
    overwrite: boolean;
    config: TransferConfigStore;
    transportMode: TransferTransportMode;
    effectiveRelayUrl: string;
    initialFallbackReason: TransferFallbackReason | undefined;
    extraRedact: readonly string[] | undefined;
    signal: AbortSignal;
    patchReceipt: (patch: Partial<TransferReceipt>, opts?: { forceNotify?: boolean }) => Promise<TransferReceipt>;
    registerCleanup: (state: PushPullPhasesState) => void;
  }): Promise<TransferReceipt> {
    const remoteId = params.mode === "push" ? params.destination.serverId : params.source.serverId;
    const remoteEndpoint = params.mode === "push" ? params.destination : params.source;
    const remoteRoot = params.mode === "push" ? params.dstProjectRoot : params.srcProjectRoot;
    const remoteHandle = params.remoteHandles.get(remoteId)!;

    const state = await initPushPullPhases({
      transportMode: params.transportMode,
      initialFallbackReason: params.initialFallbackReason,
      sessionId: params.sessionId,
      connectionId: params.connectionId,
      secret: params.secret,
      config: params.config,
      effectiveRelayUrl: params.effectiveRelayUrl,
      extraRedact: params.extraRedact,
      signal: params.signal,
    });
    params.registerCleanup(state);

    const wsInfo = await resolveWorkspaceForWorker(remoteHandle, remoteEndpoint, remoteRoot);
    if (wsInfo.createdWorkspace) params.createdWorkspaces.push(wsInfo.createdWorkspace);
    const term = await remoteHandle.terminals.create({
      workspaceId: wsInfo.workspaceId,
      cwd: wsInfo.cwd,
      name: "agentmesh-xfer",
      command: workerNodeCommand,
      args: ["-e", params.workerSource],
    });
    params.createdTerminals.push(term);

    await waitForWorkerReady(term, params.signal, pollIntervalMs);
    sendChunkedWorkerConfig(term, buildPushPullWorkerConfig({
      transferId: params.transferId,
      sessionId: params.sessionId,
      connectionId: params.connectionId,
      transferSecretB64: params.transferSecretB64,
      mode: params.mode,
      remoteEndpoint,
      remoteRoot,
      overwrite: params.overwrite,
      config: params.config,
      state,
    }));

    const winner = await negotiatePushPullWinner({
      state,
      term,
      sessionId: params.sessionId,
      connectionId: params.connectionId,
      secret: params.secret,
      config: params.config,
      effectiveRelayUrl: params.effectiveRelayUrl,
      signal: params.signal,
      extraRedact: params.extraRedact,
    });

    const transferStartedAt = now();
    await params.patchReceipt(
      {
        state: "transferring",
        transportKind: winner.transportKind,
        ...(state.negotiatedFallbackReason ? { fallbackReason: state.negotiatedFallbackReason } : {}),
      },
      { forceNotify: true },
    );

    const onProgress = (bytes: number, total: number) => {
      const elapsed = Math.max(0.001, (now() - transferStartedAt) / 1000);
      void params.patchReceipt({ totalBytes: total, bytesTransferred: bytes, bytesPerSec: Math.round(bytes / elapsed) });
    };
    const result = params.mode === "push"
      ? await runLocalSender({
          ch: winner.ch,
          key: winner.key,
          sessionId: params.sessionId,
          fileInfo: { targetPath: params.localFileInfo.targetPath, size: params.localFileInfo.size!, fileName: params.localFileInfo.fileName },
          chunkSize: params.config.chunkSize,
          signal: params.signal,
          onProgress,
        })
      : await runLocalReceiver({
          ch: winner.ch,
          key: winner.key,
          sessionId: params.sessionId,
          fileInfo: { targetPath: params.localFileInfo.targetPath, partPath: params.localFileInfo.partPath! },
          overwrite: params.overwrite,
          maxFileBytes: params.config.maxFileBytes,
          signal: params.signal,
          onProgress,
          onVerifying: () => { void params.patchReceipt({ state: "verifying" }, { forceNotify: true }); },
        });

    const workerRes = await waitForWorkerResult(term, params.signal, pollIntervalMs, 5_000).catch(() => undefined);
    winner.ch.close();
    const finalTs = now();
    const elapsed = Math.max(0.001, (finalTs - transferStartedAt) / 1000);
    const finalFallback = workerRes?.fallbackReason ?? state.negotiatedFallbackReason;
    return params.patchReceipt(
      {
        state: "completed",
        transportKind: workerRes?.transportKind ?? winner.transportKind,
        ...(finalFallback ? { fallbackReason: finalFallback } : {}),
        totalBytes: result.bytesTransferred,
        bytesTransferred: result.bytesTransferred,
        bytesPerSec: Math.round(result.bytesTransferred / elapsed),
        sha256: result.sha256,
        completedAt: finalTs,
      },
      { forceNotify: true },
    );
  }

  async function resolveP2pRoomUrls(params: {
    transportMode: TransferTransportMode;
    config: TransferConfigStore;
    sessionId: string;
    connectionId: string;
    effectiveRelayUrl: string;
    extraRedact: readonly string[] | undefined;
    signal: AbortSignal;
  }): Promise<{
    p2pKind: "tunnel" | "relay";
    p2pFallbackReason: TransferFallbackReason;
    serverWsUrl: string;
    clientWsUrl: string;
    roomTunnel?: Awaited<ReturnType<typeof openTunnelSession>>;
  }> {
    const relayFallback: TransferFallbackReason = params.transportMode === "relay-only" ? "POLICY_RELAY_ONLY" : "PEER_TO_PEER_RELAY_ONLY";
    const relayUrls = {
      p2pKind: "relay" as const,
      p2pFallbackReason: relayFallback,
      serverWsUrl: buildRelayRoleUrl(params.effectiveRelayUrl, params.sessionId, "server", params.connectionId),
      clientWsUrl: buildRelayRoleUrl(params.effectiveRelayUrl, params.sessionId, "client", params.connectionId),
    };
    const wantTunnel = params.transportMode === "tunnel-only" || (params.transportMode === "auto" && params.config.tunnelEnabled);
    if (!wantTunnel) return relayUrls;
    try {
      const roomTunnel = await openTunnelSession({
        mode: "room",
        sessionId: params.sessionId,
        connectionId: params.connectionId,
        config: params.config,
        signal: params.signal,
      });
      return {
        p2pKind: "tunnel",
        p2pFallbackReason: params.transportMode === "tunnel-only" ? "POLICY_TUNNEL_ONLY" : "PEER_TO_PEER_TUNNEL",
        serverWsUrl: buildTunnelRoomWsUrl(roomTunnel.baseWsUrl, roomTunnel.pathToken, params.sessionId, "server", params.connectionId),
        clientWsUrl: buildTunnelRoomWsUrl(roomTunnel.baseWsUrl, roomTunnel.pathToken, params.sessionId, "client", params.connectionId),
        roomTunnel,
      };
    } catch (err) {
      if (params.transportMode === "tunnel-only") {
        throw new TransferError(
          "TRANSFER_TRANSPORT_FAILED",
          err instanceof Error ? err.message : "cloudflared tunnel unavailable.",
          "TUNNEL_UNAVAILABLE",
          params.extraRedact,
        );
      }
      return relayUrls;
    }
  }

  function assertP2pWorkerOk(
    res: WorkerResult | undefined,
    fallbackMsg: string,
    extraRedact: readonly string[] | undefined,
  ): WorkerResult {
    if (!res) throw new TransferError("TRANSFER_TRANSPORT_FAILED", fallbackMsg, undefined, extraRedact);
    if (!res.ok) throw new TransferError(asTransferErrorCode(res.code), res.reason ?? fallbackMsg, undefined, extraRedact);
    return res;
  }

  function verifyPeerToPeerResults(
    srcRes: WorkerResult | undefined,
    dstRes: WorkerResult | undefined,
    aborted: boolean,
    extraRedact: readonly string[] | undefined,
  ): { bytes: number; sha256: string } {
    if (aborted) throw new TransferError("TRANSFER_CANCELLED", "Transfer cancelled.");
    const src = assertP2pWorkerOk(srcRes, "Source remote worker failed.", extraRedact);
    const dst = assertP2pWorkerOk(dstRes, "Destination remote worker failed.", extraRedact);
    if (!src.sha256 || src.sha256 !== dst.sha256) {
      throw new TransferError("TRANSFER_INTEGRITY_MISMATCH", "Peer-to-peer SHA-256 mismatch.");
    }
    return { bytes: dst.bytesTransferred ?? src.bytesTransferred ?? 0, sha256: dst.sha256 };
  }

  async function executePeerToPeerTransfer(params: {
    transferId: string;
    sessionId: string;
    connectionId: string;
    transferSecretB64: string;
    workerSource: string;
    source: TransferEndpoint;
    destination: TransferEndpoint;
    srcProjectRoot: string | undefined;
    dstProjectRoot: string | undefined;
    remoteHandles: Map<string, PaseoApi>;
    createdWorkspaces: PaseoWorkspaceHandle[];
    createdTerminals: PaseoTerminalHandle[];
    overwrite: boolean;
    config: TransferConfigStore;
    transportMode: TransferTransportMode;
    effectiveRelayUrl: string;
    extraRedact: readonly string[] | undefined;
    signal: AbortSignal;
    patchReceipt: (patch: Partial<TransferReceipt>, opts?: { forceNotify?: boolean }) => Promise<TransferReceipt>;
    setRoomTunnel: (room: Awaited<ReturnType<typeof openTunnelSession>> | undefined) => void;
  }): Promise<TransferReceipt> {
    const p2p = await resolveP2pRoomUrls({
      transportMode: params.transportMode,
      config: params.config,
      sessionId: params.sessionId,
      connectionId: params.connectionId,
      effectiveRelayUrl: params.effectiveRelayUrl,
      extraRedact: params.extraRedact,
      signal: params.signal,
    });
    params.setRoomTunnel(p2p.roomTunnel);

    const srcHandle = params.remoteHandles.get(params.source.serverId)!;
    const dstHandle = params.remoteHandles.get(params.destination.serverId)!;
    const [srcWs, dstWs] = await Promise.all([
      resolveWorkspaceForWorker(srcHandle, params.source, params.srcProjectRoot),
      resolveWorkspaceForWorker(dstHandle, params.destination, params.dstProjectRoot),
    ]);
    if (srcWs.createdWorkspace) params.createdWorkspaces.push(srcWs.createdWorkspace);
    if (dstWs.createdWorkspace) params.createdWorkspaces.push(dstWs.createdWorkspace);

    const [srcTerm, dstTerm] = await Promise.all([
      srcHandle.terminals.create({ workspaceId: srcWs.workspaceId, cwd: srcWs.cwd, name: "agentmesh-xfer", command: workerNodeCommand, args: ["-e", params.workerSource] }),
      dstHandle.terminals.create({ workspaceId: dstWs.workspaceId, cwd: dstWs.cwd, name: "agentmesh-xfer", command: workerNodeCommand, args: ["-e", params.workerSource] }),
    ]);
    params.createdTerminals.push(srcTerm, dstTerm);
    await Promise.all([
      waitForWorkerReady(srcTerm, params.signal, pollIntervalMs),
      waitForWorkerReady(dstTerm, params.signal, pollIntervalMs),
    ]);

    const sharedCfg = {
      transferId: params.transferId,
      sessionId: params.sessionId,
      connectionId: params.connectionId,
      transferSecretB64: params.transferSecretB64,
      maxFileBytes: params.config.maxFileBytes,
      chunkSize: params.config.chunkSize,
      directCandidates: [],
      directTimeoutMs: params.config.directTimeoutMs,
      fallbackReason: p2p.p2pFallbackReason,
    };
    const srcCfg: Record<string, unknown> = {
      ...sharedCfg,
      role: "server",
      ioMode: "send",
      scope: params.source.scope,
      relativePath: params.source.relativePath,
      overwrite: false,
      wsCandidate: { url: p2p.serverWsUrl, kind: p2p.p2pKind, canFallback: false },
    };
    if (params.srcProjectRoot) srcCfg.rootPath = params.srcProjectRoot;
    const dstCfg: Record<string, unknown> = {
      ...sharedCfg,
      role: "client",
      ioMode: "receive",
      scope: params.destination.scope,
      relativePath: params.destination.relativePath,
      overwrite: params.overwrite,
      wsCandidate: { url: p2p.clientWsUrl, kind: p2p.p2pKind, canFallback: false },
    };
    if (params.dstProjectRoot) dstCfg.rootPath = params.dstProjectRoot;
    sendChunkedWorkerConfig(srcTerm, srcCfg);
    sendChunkedWorkerConfig(dstTerm, dstCfg);

    const transferStartedAt = now();
    await params.patchReceipt(
      { state: "transferring", transportKind: p2p.p2pKind, fallbackReason: p2p.p2pFallbackReason },
      { forceNotify: true },
    );

    const [srcRes, dstRes] = await Promise.all([
      waitForWorkerResult(srcTerm, params.signal, pollIntervalMs, 180_000),
      waitForWorkerResult(dstTerm, params.signal, pollIntervalMs, 180_000),
    ]);
    const { bytes, sha256 } = verifyPeerToPeerResults(srcRes, dstRes, params.signal.aborted, params.extraRedact);
    const finalTs = now();
    const elapsed = Math.max(0.001, (finalTs - transferStartedAt) / 1000);
    return params.patchReceipt(
      {
        state: "completed",
        transportKind: p2p.p2pKind,
        fallbackReason: p2p.p2pFallbackReason,
        totalBytes: bytes,
        bytesTransferred: bytes,
        bytesPerSec: Math.round(bytes / elapsed),
        sha256,
        completedAt: finalTs,
      },
      { forceNotify: true },
    );
  }

  const start: TransferService["start"] = async (rawInput, paseo) => {
    const endpoints = normalizeStartEndpoints(rawInput);
    if (!endpoints.ok) return endpoints;
    const { source, destination } = endpoints;

    const cfgRes = await resolveStartConfigAndReceipt(rawInput, source, destination);
    if (!cfgRes.ok) return cfgRes;
    if (cfgRes.reused) return cfgRes.response;
    const { config, transportMode, idempotencyKey, digest } = cfgRes;

    const dirRes = await resolveDirectoryAndRoutes(paseo, source, destination, transportMode);
    if (!dirRes.ok) return dirRes;
    const { selfServerId, srcIsSelf, dstIsSelf, mode, remoteIds } = dirRes;

    const transferId = `xfer-${randomUUID().slice(0, 12)}`;
    const prep = await openHandlesAndPrepareRoots({
      paseo,
      selfServerId,
      source,
      destination,
      srcIsSelf,
      dstIsSelf,
      remoteIds,
      overwrite: rawInput.overwrite,
      maxFileBytes: config.maxFileBytes,
      transferId,
    });
    if (!prep.ok) return prep;

    const effectiveRelayUrl = options?.relayUrlOverride ?? config.relayUrl;
    const extraRedact = config.tunnelHostname ? [config.tunnelHostname] : undefined;
    const createdAt = now();
    const initialFallbackReason: TransferFallbackReason | undefined =
      transportMode === "tunnel-only"
        ? "POLICY_TUNNEL_ONLY"
        : (transportMode === "relay-only" ? "POLICY_RELAY_ONLY" : undefined);
    let currentReceipt: TransferReceipt = await saveReceipt({
      transferId,
      idempotencyKey,
      normalizedConfigDigest: digest,
      mode,
      source,
      destination,
      overwrite: rawInput.overwrite,
      state: "preparing",
      transportMode,
      ...(initialFallbackReason ? { fallbackReason: initialFallbackReason } : {}),
      ...(prep.localFileInfo?.size !== undefined ? { totalBytes: prep.localFileInfo.size } : {}),
      bytesTransferred: 0,
      createdAt,
      updatedAt: createdAt,
    });

    const abortController = new AbortController();
    const createdWorkspaces: PaseoWorkspaceHandle[] = [];
    const createdTerminals: PaseoTerminalHandle[] = [];
    let lastProgressAt = 0;

    const patchReceipt = async (patch: Partial<TransferReceipt>, opts?: { forceNotify?: boolean }): Promise<TransferReceipt> => {
      const ts = now();
      currentReceipt = { ...currentReceipt, ...patch, updatedAt: ts };
      const isProgress = !opts?.forceNotify && currentReceipt.state === "transferring";
      if (isProgress && ts - lastProgressAt < PROGRESS_EMIT_INTERVAL_MS) return currentReceipt;
      lastProgressAt = ts;
      return saveReceipt(currentReceipt);
    };

    const run = (async (): Promise<TransferReceipt> => {
      const sessionId = `xs_${randomBytes(12).toString("hex")}`;
      const connectionId = `xc_${randomBytes(12).toString("hex")}`;
      const secret = randomBytes(32);
      const transferSecretB64 = secret.toString("base64");
      const workerSource = buildRemoteWorkerSource();
      let pushPullState: PushPullPhasesState | undefined;
      let activeRoomTunnel: Awaited<ReturnType<typeof openTunnelSession>> | undefined;

      try {
        await patchReceipt({ state: "connecting" }, { forceNotify: true });
        if (mode === "push" || mode === "pull") {
          return await executePushPullTransfer({
            mode,
            transferId,
            sessionId,
            connectionId,
            secret,
            transferSecretB64,
            workerSource,
            source,
            destination,
            srcProjectRoot: prep.srcProjectRoot,
            dstProjectRoot: prep.dstProjectRoot,
            localFileInfo: prep.localFileInfo!,
            remoteHandles: prep.remoteHandles,
            createdWorkspaces,
            createdTerminals,
            overwrite: rawInput.overwrite,
            config,
            transportMode,
            effectiveRelayUrl,
            initialFallbackReason,
            extraRedact,
            signal: abortController.signal,
            patchReceipt,
            registerCleanup: s => { pushPullState = s; },
          });
        }
        return await executePeerToPeerTransfer({
          transferId,
          sessionId,
          connectionId,
          transferSecretB64,
          workerSource,
          source,
          destination,
          srcProjectRoot: prep.srcProjectRoot,
          dstProjectRoot: prep.dstProjectRoot,
          remoteHandles: prep.remoteHandles,
          createdWorkspaces,
          createdTerminals,
          overwrite: rawInput.overwrite,
          config,
          transportMode,
          effectiveRelayUrl,
          extraRedact,
          signal: abortController.signal,
          patchReceipt,
          setRoomTunnel: r => { activeRoomTunnel = r; },
        });
      } catch (err) {
        return await patchReceipt(buildTransferFailurePatch(err, abortController.signal.aborted, extraRedact), { forceNotify: true });
      } finally {
        pushPullState?.activeTcp?.close();
        pushPullState?.activeTunnel?.close();
        pushPullState?.activeRelay?.close();
        activeRoomTunnel?.close();
        for (const term of createdTerminals) await Promise.resolve(term.kill()).catch(() => {});
        for (const ws of createdWorkspaces) await Promise.resolve(ws.archive()).catch(() => {});
        for (const handle of prep.remoteHandles.values()) await disposeRemote(handle);
        active.delete(transferId);
      }
    })();

    const handle: ActiveTransferHandle = {
      cancelled: false,
      abortController,
      done: run,
      cancel() {
        handle.cancelled = true;
        abortController.abort();
      },
    };
    active.set(transferId, handle);
    return awaitTransferSettlement(run, () => currentReceipt, rawInput.waitForCompletion, rawInput.waitTimeoutMs);
  };

  const status: TransferService["status"] = async input => {
    try {
      const store = await loadReceipts();
      const found = input.idempotencyKey
        ? (Object.hasOwn(store.receipts, input.idempotencyKey) ? store.receipts[input.idempotencyKey] : undefined)
        : Object.values(store.receipts).find(r => r.transferId === input.transferId);
      if (!found) {
        return { ok: false as const, errorCode: "TRANSFER_NOT_FOUND" as const, reason: "No transfer receipt matches that identifier." };
      }
      return { ok: true as const, receipt: toReceiptView(found) };
    } catch {
      return { ok: false as const, errorCode: "TRANSFER_CONFIG_INVALID" as const, reason: "Local transfer receipt store is invalid or unreadable." };
    }
  };

  const cancel: TransferService["cancel"] = async ({ transferId }) => {
    const running = active.get(transferId);
    if (running) {
      running.cancel();
      const finalReceipt = await running.done;
      return { ok: true as const, receipt: toReceiptView(finalReceipt) };
    }
    const found = await status({ transferId });
    if (!found.ok) return found;
    if (!isActiveTransferState(found.receipt.state)) return found;
    const cancelled = await saveReceipt({
      ...found.receipt,
      state: "cancelled",
      errorCode: "TRANSFER_CANCELLED",
      errorSummary: "Transfer cancelled.",
      updatedAt: now(),
    });
    return { ok: true as const, receipt: toReceiptView(cancelled) };
  };

  const list: TransferService["list"] = async () => ({
    trustBoundary: "host-level-guardrail" as const,
    receipts: (await listReceipts()).map(toReceiptView),
  });

  const getConfig: TransferService["getConfig"] = async () => toConfigView(await loadConfig());

  server.handle(transferStartRpc, (input, { paseo }) => start(input, paseo));
  server.handle(transferStatusRpc, input => status(input));
  server.handle(transferCancelRpc, input => cancel(input));
  server.handle(transferListRpc, () => list());
  server.handle(transferConfigRpc, async input => {
    try {
      if (input.action === "get") {
        return { ok: true as const, config: toConfigView(await loadConfig()) };
      }
      const patched = applyTransferConfigPatch(await loadConfig(), input.patch);
      if (!patched.ok) {
        return { ok: false as const, errorCode: "TRANSFER_CONFIG_INVALID" as const, reason: patched.reason };
      }
      const next = await saveConfig(patched.next);
      return { ok: true as const, config: toConfigView(next) };
    } catch {
      return { ok: false as const, errorCode: "TRANSFER_CONFIG_INVALID" as const, reason: "Transfer configuration is invalid or unreadable." };
    }
  });

  async function buildSetupStatus(config?: TransferConfigStore): Promise<TunnelSetupStatus> {
    const cfg = config ?? await loadConfig();
    const binary = await setup.inspectBinary();
    const auth = setup.getAuthState();
    const managedCertPresent = setup.hasManagedCert();
    const managedCredentialsPresent = cfg.tunnelManaged && cfg.tunnelId
      ? setup.hasManagedCredentials(cfg.tunnelId)
      : false;
    return {
      binarySource: binary.source,
      ...(binary.version ? { binaryVersion: binary.version } : {}),
      canInstallBinary: getCloudflaredDownloadSpec() !== null,
      managedAuthStatus: auth.status,
      managedCertPresent,
      managedCredentialsPresent,
      externalCloudflaredDetected: setup.hasExternalCert(),
      ...(auth.status === "pending" && auth.authUrl ? { authUrl: auth.authUrl } : {}),
      ...(auth.authError ? { authError: auth.authError } : {}),
      effectiveMode: effectiveTunnelMode(cfg),
      config: toConfigView(cfg),
    };
  }

  async function handleStartAuthSetup(current: TransferConfigStore) {
    const auth = await setup.startAuth();
    const setupStatus = await buildSetupStatus(current);
    if (auth.status === "failed") {
      return {
        ok: false as const,
        errorCode: "TRANSFER_TRANSPORT_FAILED" as const,
        reason: auth.authError ?? "Cloudflare authorization failed to start.",
        status: setupStatus,
      };
    }
    return {
      ok: true as const,
      status: setupStatus,
      message: auth.status === "authorized"
        ? "Cloudflare authorization already active."
        : "Open the authorization link in your browser to authorize a zone.",
    };
  }

  async function handleProvisionTunnelSetup(
    input: Extract<z.output<typeof transferTunnelSetupRpc.input>, { action: "provision" }>,
    current: TransferConfigStore,
  ) {
    const hostCheck = validateTunnelHostname(input.tunnelHostname);
    if (!hostCheck.ok) {
      return { ok: false as const, errorCode: "TRANSFER_CONFIG_INVALID" as const, reason: hostCheck.reason, status: await buildSetupStatus(current) };
    }
    const nameCheck = validateTunnelName(input.tunnelName);
    if (!nameCheck.ok) {
      return { ok: false as const, errorCode: "TRANSFER_CONFIG_INVALID" as const, reason: nameCheck.reason, status: await buildSetupStatus(current) };
    }
    const created = await setup.provisionManagedTunnel({
      tunnelHostname: hostCheck.hostname,
      tunnelName: nameCheck.name,
      overwriteDns: input.overwriteDns,
    });
    const next = await saveConfig({
      ...current,
      version: TRANSFER_CONFIG_VERSION,
      tunnelEnabled: true,
      tunnelManaged: true,
      tunnelId: created.tunnelId,
      tunnelName: created.tunnelName,
      tunnelHostname: created.tunnelHostname,
    });
    return { ok: true as const, status: await buildSetupStatus(next), message: "Managed named tunnel created and bound." };
  }

  async function handleDisconnectTunnelSetup(current: TransferConfigStore) {
    await setup.disconnectManagedAuth();
    const wasManaged = current.tunnelManaged;
    const next = await saveConfig({
      version: TRANSFER_CONFIG_VERSION,
      transportMode: current.transportMode,
      relayUrl: current.relayUrl,
      directTimeoutMs: current.directTimeoutMs,
      maxFileBytes: current.maxFileBytes,
      chunkSize: current.chunkSize,
      tunnelEnabled: current.tunnelEnabled,
      tunnelProtocol: current.tunnelProtocol,
      tunnelStartupTimeoutMs: current.tunnelStartupTimeoutMs,
      tunnelManaged: false,
      ...(!wasManaged && current.tunnelName ? { tunnelName: current.tunnelName } : {}),
      ...(!wasManaged && current.tunnelHostname ? { tunnelHostname: current.tunnelHostname } : {}),
    });
    return { ok: true as const, status: await buildSetupStatus(next), message: "Removed isolated Cloudflare credentials." };
  }

  server.handle(transferTunnelSetupRpc, async input => {
    try {
      const current = await loadConfig();
      if (input.action === "status") return { ok: true as const, status: await buildSetupStatus(current) };
      if (input.action === "install-binary") {
        const installed = await setup.installBinary();
        return {
          ok: true as const,
          status: await buildSetupStatus(current),
          message: installed.version ? `Installed plugin-managed cloudflared ${installed.version}.` : "Installed plugin-managed cloudflared.",
        };
      }
      if (input.action === "remove-binary") {
        await setup.removeBinary();
        return { ok: true as const, status: await buildSetupStatus(current), message: "Removed plugin-managed cloudflared binary." };
      }
      if (input.action === "start-auth") return handleStartAuthSetup(current);
      if (input.action === "cancel-auth") {
        setup.cancelAuth();
        return { ok: true as const, status: await buildSetupStatus(current), message: "Authorization cancelled." };
      }
      if (input.action === "provision") return handleProvisionTunnelSetup(input, current);
      return handleDisconnectTunnelSetup(current);
    } catch (err) {
      const safeStatus = await buildSetupStatus().catch(() => undefined);
      return {
        ok: false as const,
        errorCode: err instanceof TunnelUnavailableError ? "TRANSFER_TRANSPORT_FAILED" as const : "TRANSFER_CONFIG_INVALID" as const,
        reason: sanitizeTransferErrorText(err),
        ...(safeStatus ? { status: safeStatus } : {}),
      };
    }
  });

  server.handle(transferTestTunnelRpc, async () => {
    const startedAt = now();
    let config: TransferConfigStore;
    try {
      config = await loadConfig();
    } catch {
      return {
        ok: false as const,
        errorCode: "TRANSFER_CONFIG_INVALID" as const,
        mode: "quick" as const,
        elapsedMs: Math.max(0, now() - startedAt),
        summary: "Transfer configuration is invalid or unreadable.",
      };
    }
    const mode = effectiveTunnelMode(config);
    const extraRedact = config.tunnelHostname ? [config.tunnelHostname] : undefined;
    if (mode === "managed-named" && !setup.hasManagedCredentials(config.tunnelId)) {
      return {
        ok: false as const,
        errorCode: "TRANSFER_CONFIG_INVALID" as const,
        mode,
        elapsedMs: Math.max(0, now() - startedAt),
        summary: "Managed tunnel credentials are missing. Re-create the tunnel in settings.",
      };
    }
    const ac = new AbortController();
    activeTests.add(ac);
    const timer = setTimeout(() => ac.abort(), config.tunnelStartupTimeoutMs + 5_000);
    timer.unref?.();
    let session: { close: () => void } | undefined;
    try {
      session = await openTunnelSession({
        mode: "direct",
        sessionId: `xt_${randomBytes(8).toString("hex")}`,
        connectionId: `xc_${randomBytes(8).toString("hex")}`,
        config,
        signal: ac.signal,
        onDirectConnection: conn => conn.close(),
      });
      return {
        ok: true as const,
        mode,
        protocol: config.tunnelProtocol,
        elapsedMs: Math.max(0, now() - startedAt),
        summary: "Tunnel reachable end-to-end via /healthz.",
      };
    } catch (err) {
      const elapsedMs = Math.max(0, now() - startedAt);
      return {
        ok: false as const,
        errorCode: ac.signal.aborted ? "TRANSFER_TIMEOUT" as const : "TUNNEL_UNAVAILABLE" as const,
        mode,
        elapsedMs,
        summary: sanitizeTransferErrorText(err, extraRedact),
      };
    } finally {
      clearTimeout(timer);
      activeTests.delete(ac);
      session?.close();
    }
  });

  server.handle(transferLiveSub, async (_, { push, signal }) => {
    const initial = await listReceipts().catch(() => []);
    await push({ type: "snapshot", receipts: initial.map(toReceiptView) });
    const listener = (event: TransferLiveEvent) => {
      if (!signal.aborted) void push(event).catch(() => {});
    };
    subscribers.add(listener);
    const cleanup = () => {
      subscribers.delete(listener);
    };
    signal.addEventListener("abort", cleanup, { once: true });
    return () => {
      signal.removeEventListener("abort", cleanup);
      cleanup();
    };
  });

  return {
    start,
    status,
    cancel,
    list,
    getConfig,
    dispose() {
      for (const h of active.values()) h.cancel();
      active.clear();
      for (const ac of activeTests) ac.abort();
      activeTests.clear();
      setup.dispose();
      subscribers.clear();
    },
  };
}
