import { createHash, randomBytes, randomUUID } from "node:crypto";
import { lstat, mkdir, open, realpath, rename, unlink } from "node:fs/promises";
import { createServer, type Server, type Socket } from "node:net";
import { homedir, networkInterfaces } from "node:os";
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

  if (ioMode === "send") {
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

  let cur = rootReal;
  for (let i = 0; i < segs.length - 1; i++) {
    cur = join(cur, segs[i]!);
    let st = null;
    try {
      st = await lstat(cur);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
        throw new TransferError("TRANSFER_PATH_INVALID", "Cannot inspect local parent directory.");
      }
    }
    if (st) {
      if (st.isSymbolicLink() || !st.isDirectory()) {
        throw new TransferError("TRANSFER_PATH_INVALID", "Local parent path contains a symlink or non-directory.");
      }
    } else {
      await mkdir(cur, { mode: 0o700 });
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
  const destPath = join(parentReal, segs[segs.length - 1]!);
  let existing = null;
  try {
    existing = await lstat(destPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      throw new TransferError("TRANSFER_PATH_INVALID", "Cannot inspect local destination path.");
    }
  }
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
    fileName: segs[segs.length - 1]!,
  };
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
  endpoint: TransferEndpoint,
  resolvedProjectPath: string | undefined,
): Promise<{ workspaceId: string; cwd: string; createdWorkspace?: PaseoWorkspaceHandle }> {
  if (typeof target.workspaces?.list === "function") {
    try {
      const listed = await target.workspaces.list({});
      const entries = Array.isArray(listed?.entries) ? listed.entries : [];
      const usable = entries.find(w => w && w.archivingAt == null && w.background !== true && w.id);
      if (usable) {
        return {
          workspaceId: usable.id,
          cwd: resolvedProjectPath ?? usable.workspaceDirectory ?? ".",
        };
      }
    } catch {
      // Fall through to workspace creation.
    }
  }
  if (typeof target.workspaces?.create !== "function") {
    throw new TransferError("REMOTE_RUNTIME_UNAVAILABLE", "Remote host does not support workspace creation for transfer workers.");
  }
  let cwd = resolvedProjectPath;
  if (!cwd) {
    try {
      const projects = await target.projects.list();
      cwd = projects.projects?.[0]?.projectRootPath;
    } catch {
      // Fall back to /tmp below.
    }
  }
  if (!cwd) cwd = "/tmp";
  const created = await target.workspaces.create({
    source: { kind: "directory", path: cwd },
    background: true,
    title: "agentmesh-xfer",
  });
  return {
    workspaceId: created.id,
    cwd: created.current()?.workspaceDirectory ?? cwd,
    createdWorkspace: created,
  };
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

export function registerTransfer(
  server: PluginServerContext,
  blocks: BlockStore,
  options?: TransferOptions,
): TransferService {
  const baseDir = agentMeshV2Dir();
  const configPath = options?.configPath ?? join(baseDir, "transfer-config.json");
  const receiptsPath = options?.receiptsPath ?? join(baseDir, "transfer-receipts.json");
  const inboxDir = options?.inboxDir ?? join(baseDir, "inbox");
  const binDir = options?.binDir ?? join(baseDir, "bin");
  const cfHomeDir = options?.cfHomeDir ?? join(baseDir, "cf-home");
  const now = options?.now ?? Date.now;
  const pollIntervalMs = options?.workerPollIntervalMs ?? WORKER_POLL_INTERVAL_MS;
  const workerNodeCommand = options?.workerNodeCommand ?? "node";
  const directBindHost = options?.directBindHost ?? "0.0.0.0";

  const baseSetup = createCloudflaredSetupManager({
    binDir,
    cfHomeDir,
    cloudflaredBinOverride: options?.cloudflaredBinOverride,
  });
  const setup: CloudflaredSetupOps = {
    ...baseSetup,
    ...(options?.setupOverrides ?? {}),
  };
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
    let recvSeq = 1n;
    let lastAck = 0n;
    let ackWaiter: (() => void) | undefined;
    let remoteErr: { code?: string; reason?: string } | undefined;
    let verified: { ok?: boolean; sha256?: string } | undefined;
    const getRemoteErr = () => remoteErr;
    const getVerified = () => verified;

    const sendFrame = (ft: (typeof TRANSFER_FRAME_TYPE)[keyof typeof TRANSFER_FRAME_TYPE], pt: Buffer) => {
      params.ch.sendRaw(encryptTransferFrame(params.key, params.sessionId, TRANSFER_DIR.SERVER_TO_CLIENT, sendSeq++, ft, pt));
    };

    const readLoop = (async () => {
      try {
        while (!verified && !remoteErr) {
          const raw = await params.ch.nextFrame(60_000);
          const f = decryptTransferFrame(params.key, params.sessionId, TRANSFER_DIR.CLIENT_TO_SERVER, recvSeq, raw);
          if (f.seq !== recvSeq) throw new TransferError("TRANSFER_AUTH_FAILED", "Unexpected frame sequence.");
          recvSeq++;
          if (f.frameType === TRANSFER_FRAME_TYPE.ACK) {
            const msg = JSON.parse(f.plaintext.toString("utf8")) as { ackSeq?: string };
            const ack = BigInt(msg.ackSeq ?? "0");
            if (ack > lastAck) lastAck = ack;
            if (ackWaiter) { const w = ackWaiter; ackWaiter = undefined; w(); }
          } else if (f.frameType === TRANSFER_FRAME_TYPE.VERIFIED) {
            verified = JSON.parse(f.plaintext.toString("utf8")) as { ok?: boolean; sha256?: string };
            if (ackWaiter) { const w = ackWaiter; ackWaiter = undefined; w(); }
          } else if (f.frameType === TRANSFER_FRAME_TYPE.ERROR) {
            remoteErr = JSON.parse(f.plaintext.toString("utf8")) as { code?: string; reason?: string };
            if (ackWaiter) { const w = ackWaiter; ackWaiter = undefined; w(); }
          }
        }
      } catch (err) {
        if (!verified) {
          remoteErr = err instanceof TransferError
            ? { code: err.errorCode, reason: err.message }
            : { code: "TRANSFER_TRANSPORT_FAILED", reason: sanitizeTransferErrorText(err) };
        }
        if (ackWaiter) { const w = ackWaiter; ackWaiter = undefined; w(); }
      }
    })();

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
        if (params.signal.aborted) throw new TransferError("TRANSFER_CANCELLED", "Transfer cancelled.");
        const errNow = getRemoteErr();
        if (errNow) throw new TransferError(asTransferErrorCode(errNow.code), errNow.reason ?? "Remote receiver failed.");
        const { bytesRead } = await fh.read(chunkBuf, 0, Math.min(params.chunkSize, params.fileInfo.size - pos), pos);
        if (bytesRead === 0) break;
        const slice = Buffer.from(chunkBuf.subarray(0, bytesRead));
        hash.update(slice);
        while (!getRemoteErr() && !params.signal.aborted && (sendSeq - 1n) - lastAck >= MAX_IN_FLIGHT_FRAMES) {
          await new Promise<void>(resolve => { ackWaiter = resolve; });
        }
        if (params.signal.aborted) throw new TransferError("TRANSFER_CANCELLED", "Transfer cancelled.");
        const errAfter = getRemoteErr();
        if (errAfter) throw new TransferError(asTransferErrorCode(errAfter.code), errAfter.reason ?? "Remote receiver failed.");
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
    await readLoop;
    const finalErr = getRemoteErr();
    if (finalErr) throw new TransferError(asTransferErrorCode(finalErr.code), finalErr.reason ?? "Remote transfer failed.");
    const finalVerified = getVerified();
    if (!finalVerified || finalVerified.ok !== true || finalVerified.sha256 !== sha256) {
      throw new TransferError("TRANSFER_INTEGRITY_MISMATCH", "Receiver failed SHA-256 verification.");
    }
    return { bytesTransferred: bytesSent, sha256 };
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
    let recvSeq = 1n;
    const sendFrame = (ft: (typeof TRANSFER_FRAME_TYPE)[keyof typeof TRANSFER_FRAME_TYPE], pt: Buffer) => {
      params.ch.sendRaw(encryptTransferFrame(params.key, params.sessionId, TRANSFER_DIR.SERVER_TO_CLIENT, sendSeq++, ft, pt));
    };
    const sendErr = (code: TransferErrorCode, reason: string) => {
      try { sendFrame(TRANSFER_FRAME_TYPE.ERROR, Buffer.from(JSON.stringify({ code, reason }), "utf8")); } catch {}
    };

    const metaRaw = await params.ch.nextFrame(30_000);
    const metaF = decryptTransferFrame(params.key, params.sessionId, TRANSFER_DIR.CLIENT_TO_SERVER, recvSeq, metaRaw);
    if (metaF.seq !== recvSeq || metaF.frameType !== TRANSFER_FRAME_TYPE.META) {
      throw new TransferError("TRANSFER_TRANSPORT_FAILED", "Expected META frame.");
    }
    recvSeq++;
    const meta = JSON.parse(metaF.plaintext.toString("utf8")) as { totalBytes?: number };
    const totalBytes = Number(meta.totalBytes);
    if (!Number.isSafeInteger(totalBytes) || totalBytes < 0 || totalBytes > params.maxFileBytes) {
      sendErr("SOURCE_TOO_LARGE", "Incoming file exceeds maxFileBytes.");
      throw new TransferError("SOURCE_TOO_LARGE", "Incoming file exceeds maxFileBytes.");
    }

    const fh = await open(params.fileInfo.partPath, "wx", 0o600);
    const hash = createHash("sha256");
    let bytesWritten = 0;
    let chunks = 0;
    let doneMsg: { totalBytes?: number; sha256?: string } | undefined;
    let committed = false;

    try {
      while (!doneMsg) {
        if (params.signal.aborted) throw new TransferError("TRANSFER_CANCELLED", "Transfer cancelled.");
        const raw = await params.ch.nextFrame(60_000);
        const f = decryptTransferFrame(params.key, params.sessionId, TRANSFER_DIR.CLIENT_TO_SERVER, recvSeq, raw);
        if (f.seq !== recvSeq) throw new TransferError("TRANSFER_AUTH_FAILED", "Unexpected frame sequence.");
        recvSeq++;
        if (f.frameType === TRANSFER_FRAME_TYPE.DATA) {
          if (bytesWritten + f.plaintext.length > totalBytes) {
            sendErr("TRANSFER_INTEGRITY_MISMATCH", "Received more bytes than declared.");
            throw new TransferError("TRANSFER_INTEGRITY_MISMATCH", "Received more bytes than declared.");
          }
          await fh.write(f.plaintext, 0, f.plaintext.length, bytesWritten);
          hash.update(f.plaintext);
          bytesWritten += f.plaintext.length;
          chunks++;
          params.onProgress(bytesWritten, totalBytes);
          if (chunks % 4 === 0 || bytesWritten === totalBytes) {
            sendFrame(TRANSFER_FRAME_TYPE.ACK, Buffer.from(JSON.stringify({ ackSeq: String(f.seq), bytesReceived: bytesWritten }), "utf8"));
          }
        } else if (f.frameType === TRANSFER_FRAME_TYPE.DONE) {
          doneMsg = JSON.parse(f.plaintext.toString("utf8")) as { totalBytes?: number; sha256?: string };
        } else if (f.frameType === TRANSFER_FRAME_TYPE.ERROR) {
          const er = JSON.parse(f.plaintext.toString("utf8")) as { code?: string; reason?: string };
          throw new TransferError(asTransferErrorCode(er.code), er.reason ?? "Remote sender failed.");
        }
      }
      params.onVerifying();
      await fh.sync();
      await fh.close();

      const sha256 = hash.digest("hex");
      if (bytesWritten !== totalBytes || Number(doneMsg.totalBytes) !== bytesWritten || doneMsg.sha256 !== sha256) {
        sendErr("TRANSFER_INTEGRITY_MISMATCH", "SHA-256 or byte count mismatch.");
        throw new TransferError("TRANSFER_INTEGRITY_MISMATCH", "SHA-256 or byte count mismatch.");
      }
      try {
        await rename(params.fileInfo.partPath, params.fileInfo.targetPath);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (params.overwrite && (code === "EEXIST" || code === "EPERM")) {
          await unlink(params.fileInfo.targetPath);
          await rename(params.fileInfo.partPath, params.fileInfo.targetPath);
        } else {
          throw err;
        }
      }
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

  const start: TransferService["start"] = async (rawInput, paseo) => {
    const normSrc = normalizeEndpointPath(rawInput.source);
    if (!normSrc.ok) return { ok: false as const, errorCode: normSrc.errorCode, reason: normSrc.reason };
    const normDst = normalizeEndpointPath(rawInput.destination);
    if (!normDst.ok) return { ok: false as const, errorCode: normDst.errorCode, reason: normDst.reason };

    const source = normSrc.endpoint;
    const destination = normDst.endpoint;
    if (source.serverId === destination.serverId) {
      return { ok: false as const, errorCode: "TRANSFER_SAME_HOST" as const, reason: "Source and destination must be different hosts." };
    }

    let config: TransferConfigStore;
    try {
      config = await loadConfig();
      await blocks.list();
    } catch {
      return { ok: false as const, errorCode: "TRANSFER_CONFIG_INVALID" as const, reason: "Local transfer or blocklist configuration is invalid or unreadable." };
    }

    const transportMode: TransferTransportMode = rawInput.transportMode ?? config.transportMode;
    const effectiveRelayUrl = options?.relayUrlOverride ?? config.relayUrl;
    const extraRedact = config.tunnelHostname ? [config.tunnelHostname] : undefined;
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
      return { ok: false as const, errorCode: "TRANSFER_CONFIG_INVALID" as const, reason: "Local transfer receipt store is invalid or unreadable." };
    }
    if (resolution.action === "reject") {
      return { ok: false as const, errorCode: resolution.errorCode, reason: resolution.reason };
    }
    if (resolution.action === "reuse") {
      return {
        ok: true as const,
        reused: true,
        completed: isTerminalTransferState(resolution.receipt.state),
        trustBoundary: "host-level-guardrail" as const,
        receipt: toReceiptView(resolution.receipt),
      };
    }

    let directory;
    try {
      directory = await readPaseoNodes(paseo, false);
    } catch {
      return { ok: false as const, errorCode: "NODE_OFFLINE" as const, reason: "Paseo host directory unavailable." };
    }
    const selfServerId = directory.self.serverId;
    if (!selfServerId) {
      return { ok: false as const, errorCode: "NODE_OFFLINE" as const, reason: "Local Paseo server ID unavailable." };
    }

    const srcIsSelf = source.serverId === selfServerId;
    const dstIsSelf = destination.serverId === selfServerId;
    const mode: TransferMode = srcIsSelf ? "push" : dstIsSelf ? "pull" : "peer_to_peer";

    if (mode === "peer_to_peer" && transportMode === "direct-only") {
      return {
        ok: false as const,
        errorCode: "TRANSFER_CONFIG_INVALID" as const,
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
          ok: false as const,
          errorCode: route.errorCode === "NODE_APP_ONLY_UNAVAILABLE" ? "NODE_APP_ONLY_UNAVAILABLE" : "NODE_OFFLINE",
          reason: route.reason,
        };
      }
    }

    const transferId = `xfer-${randomUUID().slice(0, 12)}`;
    const remoteHandles = new Map<string, PaseoApi>();
    const createdWorkspaces: PaseoWorkspaceHandle[] = [];
    const createdTerminals: PaseoTerminalHandle[] = [];
    let srcProjectRoot: string | undefined;
    let dstProjectRoot: string | undefined;
    let localFileInfo: { rootReal: string; targetPath: string; partPath?: string; size?: number; fileName: string } | undefined;

    try {
      for (const remoteId of remoteIds) {
        const handle = await paseo.hosts.client(remoteId);
        remoteHandles.set(remoteId, handle);
        await verifyRemoteIdentity(handle, remoteId);
      }

      if (srcIsSelf) {
        srcProjectRoot = await resolveLocalProjectPath(paseo, selfServerId, source);
        localFileInfo = await prepareLocalFile(source, "send", srcProjectRoot, false, config.maxFileBytes, transferId);
      } else {
        srcProjectRoot = await resolveRemoteProjectPath(remoteHandles.get(source.serverId)!, source.serverId, source);
      }

      if (dstIsSelf) {
        dstProjectRoot = await resolveLocalProjectPath(paseo, selfServerId, destination);
        localFileInfo = await prepareLocalFile(destination, "receive", dstProjectRoot, rawInput.overwrite, config.maxFileBytes, transferId);
      } else {
        dstProjectRoot = await resolveRemoteProjectPath(remoteHandles.get(destination.serverId)!, destination.serverId, destination);
      }
    } catch (err) {
      for (const handle of remoteHandles.values()) await disposeRemote(handle);
      if (err instanceof TransferError) {
        return { ok: false as const, errorCode: err.errorCode, reason: err.message };
      }
      return { ok: false as const, errorCode: "TRANSFER_TRANSPORT_FAILED" as const, reason: sanitizeTransferErrorText(err) };
    }

    const createdAt = now();
    const initialFallbackReason: TransferFallbackReason | undefined =
      transportMode === "tunnel-only"
        ? "POLICY_TUNNEL_ONLY"
        : transportMode === "relay-only"
          ? "POLICY_RELAY_ONLY"
          : undefined;
    let currentReceipt: TransferReceipt = await saveReceipt({
      transferId,
      idempotencyKey,
      normalizedConfigDigest: resolution.digest,
      mode,
      source,
      destination,
      overwrite: rawInput.overwrite,
      state: "preparing",
      transportMode,
      ...(initialFallbackReason ? { fallbackReason: initialFallbackReason } : {}),
      ...(localFileInfo?.size !== undefined ? { totalBytes: localFileInfo.size } : {}),
      bytesTransferred: 0,
      createdAt,
      updatedAt: createdAt,
    });

    const abortController = new AbortController();
    let lastProgressAt = 0;
    let transferStartedAt = 0;

    const patchReceipt = async (
      patch: Partial<TransferReceipt>,
      opts?: { forceNotify?: boolean },
    ): Promise<TransferReceipt> => {
      const ts = now();
      currentReceipt = {
        ...currentReceipt,
        ...patch,
        updatedAt: ts,
      };
      const isProgress = !opts?.forceNotify && currentReceipt.state === "transferring";
      if (isProgress && ts - lastProgressAt < PROGRESS_EMIT_INTERVAL_MS) {
        return currentReceipt;
      }
      lastProgressAt = ts;
      return saveReceipt(currentReceipt);
    };

    const run = (async (): Promise<TransferReceipt> => {
      const sessionId = `xs_${randomBytes(12).toString("hex")}`;
      const connectionId = `xc_${randomBytes(12).toString("hex")}`;
      const secret = randomBytes(32);
      const transferSecretB64 = secret.toString("base64");
      const workerSource = buildRemoteWorkerSource();
      let activeTcp: Awaited<ReturnType<typeof openTcpPhase>> | undefined;
      let activeTunnel: Awaited<ReturnType<typeof openTunnelPhase>> | undefined;
      let activeRelay: ReturnType<typeof openRelayPhase> | undefined;
      let activeRoomTunnel: Awaited<ReturnType<typeof openTunnelSession>> | undefined;

      try {
        await patchReceipt({ state: "connecting" }, { forceNotify: true });

        if (mode === "push" || mode === "pull") {
          const remoteId = mode === "push" ? destination.serverId : source.serverId;
          const remoteEndpoint = mode === "push" ? destination : source;
          const remoteRoot = mode === "push" ? dstProjectRoot : srcProjectRoot;
          const remoteHandle = remoteHandles.get(remoteId)!;

          let negotiatedFallbackReason: TransferFallbackReason | undefined = initialFallbackReason;
          let initialDirectCandidates: DirectCandidate[] = [];
          let initialWsCandidate: { url: string; kind: "tunnel" | "relay"; canFallback: boolean } | undefined;
          let initialCanFallback = false;

          if (transportMode === "direct-only") {
            activeTcp = await openTcpPhase({
              sessionId,
              secret,
              directTimeoutMs: config.directTimeoutMs,
              signal: abortController.signal,
            });
            initialDirectCandidates = activeTcp.candidates;
          } else if (transportMode === "tunnel-only") {
            try {
              activeTunnel = await openTunnelPhase({
                sessionId,
                connectionId,
                secret,
                config,
                signal: abortController.signal,
              });
            } catch (err) {
              throw new TransferError(
                "TRANSFER_TRANSPORT_FAILED",
                err instanceof Error ? err.message : "cloudflared tunnel unavailable.",
                "TUNNEL_UNAVAILABLE",
                extraRedact,
              );
            }
            initialWsCandidate = { url: activeTunnel.wsUrl, kind: "tunnel", canFallback: false };
            negotiatedFallbackReason = "POLICY_TUNNEL_ONLY";
          } else if (transportMode === "relay-only") {
            activeRelay = openRelayPhase({
              sessionId,
              connectionId,
              secret,
              relayUrl: effectiveRelayUrl,
              signal: abortController.signal,
            });
            initialWsCandidate = { url: activeRelay.wsUrl, kind: "relay", canFallback: false };
            negotiatedFallbackReason = "POLICY_RELAY_ONLY";
          } else {
            // auto: Priority 1 Direct/Tailscale -> Priority 2 Tunnel (lazy) -> Priority 3 Relay (lazy)
            activeTcp = await openTcpPhase({
              sessionId,
              secret,
              directTimeoutMs: config.directTimeoutMs,
              signal: abortController.signal,
            });
            if (activeTcp.candidates.length > 0) {
              initialDirectCandidates = activeTcp.candidates;
              initialCanFallback = true;
            } else {
              activeTcp.close();
              activeTcp = undefined;
              negotiatedFallbackReason = "DIRECT_UNREACHABLE";
              if (config.tunnelEnabled) {
                try {
                  activeTunnel = await openTunnelPhase({
                    sessionId,
                    connectionId,
                    secret,
                    config,
                    signal: abortController.signal,
                  });
                  initialWsCandidate = { url: activeTunnel.wsUrl, kind: "tunnel", canFallback: true };
                } catch {
                  negotiatedFallbackReason = "TUNNEL_UNAVAILABLE";
                }
              }
              if (!initialWsCandidate) {
                activeRelay = openRelayPhase({
                  sessionId,
                  connectionId,
                  secret,
                  relayUrl: effectiveRelayUrl,
                  signal: abortController.signal,
                });
                initialWsCandidate = { url: activeRelay.wsUrl, kind: "relay", canFallback: false };
                if (!negotiatedFallbackReason) negotiatedFallbackReason = "TUNNEL_UNAVAILABLE";
              }
            }
          }

          const wsInfo = await resolveWorkspaceForWorker(remoteHandle, remoteEndpoint, remoteRoot);
          if (wsInfo.createdWorkspace) createdWorkspaces.push(wsInfo.createdWorkspace);

          const term = await remoteHandle.terminals.create({
            workspaceId: wsInfo.workspaceId,
            cwd: wsInfo.cwd,
            name: "agentmesh-xfer",
            command: workerNodeCommand,
            args: ["-e", workerSource],
          });
          createdTerminals.push(term);

          await waitForWorkerReady(term, abortController.signal, pollIntervalMs);
          sendChunkedWorkerConfig(term, {
            transferId,
            sessionId,
            connectionId,
            transferSecretB64,
            role: "client",
            ioMode: mode === "push" ? "receive" : "send",
            scope: remoteEndpoint.scope,
            ...(remoteRoot ? { rootPath: remoteRoot } : {}),
            relativePath: remoteEndpoint.relativePath,
            overwrite: rawInput.overwrite,
            maxFileBytes: config.maxFileBytes,
            chunkSize: config.chunkSize,
            directCandidates: initialDirectCandidates,
            directTimeoutMs: config.directTimeoutMs,
            ...(initialWsCandidate ? { wsCandidate: initialWsCandidate } : {}),
            ...(initialCanFallback ? { canFallback: true, fallbackWaitTimeoutMs: Math.max(45_000, config.tunnelStartupTimeoutMs + 15_000) } : {}),
            ...(negotiatedFallbackReason ? { fallbackReason: negotiatedFallbackReason } : {}),
          });

          const waitRelayWinner = async (): Promise<{ ch: FrameChannel; key: Buffer; transportKind: TransferTransportKind }> => {
            const pollAc = new AbortController();
            const onOuterAbort = () => pollAc.abort();
            abortController.signal.addEventListener("abort", onOuterAbort, { once: true });
            try {
              const relayWinnerPromise = activeRelay!.waitWinner();
              const earlyExitPromise = waitForWorkerResult(term, pollAc.signal, pollIntervalMs, 180_000).then(res => {
                if (!res) {
                  throw new TransferError("TRANSFER_TRANSPORT_FAILED", "Remote worker exited before establishing relay channel.", negotiatedFallbackReason, extraRedact);
                }
                throw new TransferError(asTransferErrorCode(res.code), res.reason ?? "Remote worker failed.", res.fallbackReason ?? negotiatedFallbackReason, extraRedact);
              });
              return await Promise.race([relayWinnerPromise, earlyExitPromise]);
            } finally {
              pollAc.abort();
              abortController.signal.removeEventListener("abort", onOuterAbort);
            }
          };

          const waitTunnelWinner = async (): Promise<{ ch: FrameChannel; key: Buffer; transportKind: TransferTransportKind } | "fallback"> => {
            const pollAc = new AbortController();
            const onOuterAbort = () => pollAc.abort();
            abortController.signal.addEventListener("abort", onOuterAbort, { once: true });
            try {
              const res = await Promise.race([
                activeTunnel!.waitWinner().then(w => ({ kind: "winner" as const, winner: w })),
                waitForWorkerFallbackOrResult(term, 2, pollAc.signal, pollIntervalMs, 180_000).then(ev => ({ kind: "worker" as const, ev })),
              ]);
              if (res.kind === "winner") return res.winner;
              if (res.ev?.kind === "fallback") return "fallback";
              if (res.ev?.kind === "result") {
                throw new TransferError(
                  asTransferErrorCode(res.ev.result.code),
                  res.ev.result.reason ?? "Remote worker failed.",
                  res.ev.result.fallbackReason ?? negotiatedFallbackReason,
                  extraRedact,
                );
              }
              throw new TransferError("TRANSFER_TIMEOUT", "Timed out waiting for tunnel handshake.", negotiatedFallbackReason, extraRedact);
            } finally {
              pollAc.abort();
              abortController.signal.removeEventListener("abort", onOuterAbort);
            }
          };

          let winner: { ch: FrameChannel; key: Buffer; transportKind: TransferTransportKind } | undefined;

          if (activeTcp) {
            const pollAc = new AbortController();
            const onOuterAbort = () => pollAc.abort();
            abortController.signal.addEventListener("abort", onOuterAbort, { once: true });
            try {
              const phase1 = await Promise.race([
                activeTcp.waitWinner().then(w => ({ kind: "winner" as const, winner: w })),
                initialCanFallback
                  ? waitForWorkerFallbackOrResult(term, 1, pollAc.signal, pollIntervalMs, 180_000).then(ev => ({ kind: "worker" as const, ev }))
                  : waitForWorkerResult(term, pollAc.signal, pollIntervalMs, 180_000).then(r => ({ kind: "worker" as const, ev: r ? { kind: "result" as const, result: r } : undefined })),
              ]);
              if (phase1.kind === "winner") {
                winner = phase1.winner;
              } else if (phase1.ev?.kind === "result") {
                throw new TransferError(
                  asTransferErrorCode(phase1.ev.result.code),
                  phase1.ev.result.reason ?? "Remote worker failed.",
                  phase1.ev.result.fallbackReason,
                  extraRedact,
                );
              } else if (phase1.ev?.kind === "fallback") {
                negotiatedFallbackReason = phase1.ev.reason;
                activeTcp.close();
                activeTcp = undefined;
              } else {
                throw new TransferError("TRANSFER_TIMEOUT", "Timed out waiting for direct transfer connection.", negotiatedFallbackReason, extraRedact);
              }
            } finally {
              pollAc.abort();
              abortController.signal.removeEventListener("abort", onOuterAbort);
            }

            if (!winner) {
              // Phase 2: try ephemeral cloudflared Tunnel first if enabled
              let tunnelSentStage1 = false;
              if (config.tunnelEnabled) {
                try {
                  activeTunnel = await openTunnelPhase({
                    sessionId,
                    connectionId,
                    secret,
                    config,
                    signal: abortController.signal,
                  });
                  sendChunkedFallbackConfig(term, 1, {
                    url: activeTunnel.wsUrl,
                    kind: "tunnel",
                    canFallback: true,
                  });
                  tunnelSentStage1 = true;
                } catch {
                  activeTunnel?.close();
                  activeTunnel = undefined;
                  if (!negotiatedFallbackReason) negotiatedFallbackReason = "TUNNEL_UNAVAILABLE";
                }
              }

              if (tunnelSentStage1 && activeTunnel) {
                const tw = await waitTunnelWinner();
                if (tw !== "fallback") {
                  winner = tw;
                } else {
                  activeTunnel.close();
                  activeTunnel = undefined;
                  if (!negotiatedFallbackReason) negotiatedFallbackReason = "TUNNEL_UNAVAILABLE";
                  activeRelay = openRelayPhase({
                    sessionId,
                    connectionId,
                    secret,
                    relayUrl: effectiveRelayUrl,
                    signal: abortController.signal,
                  });
                  sendChunkedFallbackConfig(term, 2, {
                    url: activeRelay.wsUrl,
                    kind: "relay",
                    canFallback: false,
                  });
                  winner = await waitRelayWinner();
                }
              } else {
                activeRelay = openRelayPhase({
                  sessionId,
                  connectionId,
                  secret,
                  relayUrl: effectiveRelayUrl,
                  signal: abortController.signal,
                });
                sendChunkedFallbackConfig(term, 1, {
                  url: activeRelay.wsUrl,
                  kind: "relay",
                  canFallback: false,
                });
                winner = await waitRelayWinner();
              }
            }
          } else if (activeTunnel) {
            const tw = await waitTunnelWinner();
            if (tw !== "fallback") {
              winner = tw;
            } else {
              activeTunnel.close();
              activeTunnel = undefined;
              if (!negotiatedFallbackReason) negotiatedFallbackReason = "TUNNEL_UNAVAILABLE";
              activeRelay = openRelayPhase({
                sessionId,
                connectionId,
                secret,
                relayUrl: effectiveRelayUrl,
                signal: abortController.signal,
              });
              sendChunkedFallbackConfig(term, 2, {
                url: activeRelay.wsUrl,
                kind: "relay",
                canFallback: false,
              });
              winner = await waitRelayWinner();
            }
          } else if (activeRelay) {
            winner = await waitRelayWinner();
          }

          if (!winner) {
            throw new TransferError("TRANSFER_TRANSPORT_FAILED", "No transport channel established.", negotiatedFallbackReason, extraRedact);
          }

          transferStartedAt = now();
          await patchReceipt(
            {
              state: "transferring",
              transportKind: winner.transportKind,
              ...(negotiatedFallbackReason ? { fallbackReason: negotiatedFallbackReason } : {}),
            },
            { forceNotify: true },
          );

          const result = mode === "push"
            ? await runLocalSender({
                ch: winner.ch,
                key: winner.key,
                sessionId,
                fileInfo: {
                  targetPath: localFileInfo!.targetPath,
                  size: localFileInfo!.size!,
                  fileName: localFileInfo!.fileName,
                },
                chunkSize: config.chunkSize,
                signal: abortController.signal,
                onProgress: (bytes, total) => {
                  const elapsed = Math.max(0.001, (now() - transferStartedAt) / 1000);
                  void patchReceipt({
                    totalBytes: total,
                    bytesTransferred: bytes,
                    bytesPerSec: Math.round(bytes / elapsed),
                  });
                },
              })
            : await runLocalReceiver({
                ch: winner.ch,
                key: winner.key,
                sessionId,
                fileInfo: {
                  targetPath: localFileInfo!.targetPath,
                  partPath: localFileInfo!.partPath!,
                },
                overwrite: rawInput.overwrite,
                maxFileBytes: config.maxFileBytes,
                signal: abortController.signal,
                onProgress: (bytes, total) => {
                  const elapsed = Math.max(0.001, (now() - transferStartedAt) / 1000);
                  void patchReceipt({
                    totalBytes: total,
                    bytesTransferred: bytes,
                    bytesPerSec: Math.round(bytes / elapsed),
                  });
                },
                onVerifying: () => {
                  void patchReceipt({ state: "verifying" }, { forceNotify: true });
                },
              });

          const workerRes = await waitForWorkerResult(term, abortController.signal, pollIntervalMs, 5_000).catch(() => undefined);
          winner.ch.close();
          const finalTs = now();
          const elapsed = Math.max(0.001, (finalTs - transferStartedAt) / 1000);
          const finalFallback = workerRes?.fallbackReason ?? negotiatedFallbackReason;
          return await patchReceipt(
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

        // Peer-to-peer (remoteA -> remoteB): prefer coordinator ephemeral Tunnel Room in auto/tunnel-only, else Relay.
        let p2pKind: "tunnel" | "relay" = "relay";
        let p2pFallbackReason: TransferFallbackReason = transportMode === "relay-only" ? "POLICY_RELAY_ONLY" : "PEER_TO_PEER_RELAY_ONLY";
        let serverWsUrl: string;
        let clientWsUrl: string;

        if (transportMode === "tunnel-only" || (transportMode === "auto" && config.tunnelEnabled)) {
          try {
            activeRoomTunnel = await openTunnelSession({
              mode: "room",
              sessionId,
              connectionId,
              config,
              signal: abortController.signal,
            });
            p2pKind = "tunnel";
            p2pFallbackReason = transportMode === "tunnel-only" ? "POLICY_TUNNEL_ONLY" : "PEER_TO_PEER_TUNNEL";
            serverWsUrl = buildTunnelRoomWsUrl(activeRoomTunnel.baseWsUrl, activeRoomTunnel.pathToken, sessionId, "server", connectionId);
            clientWsUrl = buildTunnelRoomWsUrl(activeRoomTunnel.baseWsUrl, activeRoomTunnel.pathToken, sessionId, "client", connectionId);
          } catch (err) {
            if (transportMode === "tunnel-only") {
              throw new TransferError(
                "TRANSFER_TRANSPORT_FAILED",
                err instanceof Error ? err.message : "cloudflared tunnel unavailable.",
                "TUNNEL_UNAVAILABLE",
                extraRedact,
              );
            }
            serverWsUrl = buildRelayRoleUrl(effectiveRelayUrl, sessionId, "server", connectionId);
            clientWsUrl = buildRelayRoleUrl(effectiveRelayUrl, sessionId, "client", connectionId);
          }
        } else {
          serverWsUrl = buildRelayRoleUrl(effectiveRelayUrl, sessionId, "server", connectionId);
          clientWsUrl = buildRelayRoleUrl(effectiveRelayUrl, sessionId, "client", connectionId);
        }

        const srcHandle = remoteHandles.get(source.serverId)!;
        const dstHandle = remoteHandles.get(destination.serverId)!;
        const [srcWs, dstWs] = await Promise.all([
          resolveWorkspaceForWorker(srcHandle, source, srcProjectRoot),
          resolveWorkspaceForWorker(dstHandle, destination, dstProjectRoot),
        ]);
        if (srcWs.createdWorkspace) createdWorkspaces.push(srcWs.createdWorkspace);
        if (dstWs.createdWorkspace) createdWorkspaces.push(dstWs.createdWorkspace);

        const [srcTerm, dstTerm] = await Promise.all([
          srcHandle.terminals.create({
            workspaceId: srcWs.workspaceId,
            cwd: srcWs.cwd,
            name: "agentmesh-xfer",
            command: workerNodeCommand,
            args: ["-e", workerSource],
          }),
          dstHandle.terminals.create({
            workspaceId: dstWs.workspaceId,
            cwd: dstWs.cwd,
            name: "agentmesh-xfer",
            command: workerNodeCommand,
            args: ["-e", workerSource],
          }),
        ]);
        createdTerminals.push(srcTerm, dstTerm);

        await Promise.all([
          waitForWorkerReady(srcTerm, abortController.signal, pollIntervalMs),
          waitForWorkerReady(dstTerm, abortController.signal, pollIntervalMs),
        ]);

        sendChunkedWorkerConfig(srcTerm, {
          transferId,
          sessionId,
          connectionId,
          transferSecretB64,
          role: "server",
          ioMode: "send",
          scope: source.scope,
          ...(srcProjectRoot ? { rootPath: srcProjectRoot } : {}),
          relativePath: source.relativePath,
          overwrite: false,
          maxFileBytes: config.maxFileBytes,
          chunkSize: config.chunkSize,
          directCandidates: [],
          directTimeoutMs: config.directTimeoutMs,
          wsCandidate: { url: serverWsUrl, kind: p2pKind, canFallback: false },
          fallbackReason: p2pFallbackReason,
        });
        sendChunkedWorkerConfig(dstTerm, {
          transferId,
          sessionId,
          connectionId,
          transferSecretB64,
          role: "client",
          ioMode: "receive",
          scope: destination.scope,
          ...(dstProjectRoot ? { rootPath: dstProjectRoot } : {}),
          relativePath: destination.relativePath,
          overwrite: rawInput.overwrite,
          maxFileBytes: config.maxFileBytes,
          chunkSize: config.chunkSize,
          directCandidates: [],
          directTimeoutMs: config.directTimeoutMs,
          wsCandidate: { url: clientWsUrl, kind: p2pKind, canFallback: false },
          fallbackReason: p2pFallbackReason,
        });

        transferStartedAt = now();
        await patchReceipt(
          { state: "transferring", transportKind: p2pKind, fallbackReason: p2pFallbackReason },
          { forceNotify: true },
        );

        const [srcRes, dstRes] = await Promise.all([
          waitForWorkerResult(srcTerm, abortController.signal, pollIntervalMs, 180_000),
          waitForWorkerResult(dstTerm, abortController.signal, pollIntervalMs, 180_000),
        ]);
        if (abortController.signal.aborted) {
          throw new TransferError("TRANSFER_CANCELLED", "Transfer cancelled.");
        }
        if (!srcRes || !srcRes.ok) {
          throw new TransferError(asTransferErrorCode(srcRes?.code), srcRes?.reason ?? "Source remote worker failed.", undefined, extraRedact);
        }
        if (!dstRes || !dstRes.ok) {
          throw new TransferError(asTransferErrorCode(dstRes?.code), dstRes?.reason ?? "Destination remote worker failed.", undefined, extraRedact);
        }
        if (!srcRes.sha256 || srcRes.sha256 !== dstRes.sha256) {
          throw new TransferError("TRANSFER_INTEGRITY_MISMATCH", "Peer-to-peer SHA-256 mismatch.");
        }
        const finalTs = now();
        const bytes = dstRes.bytesTransferred ?? srcRes.bytesTransferred ?? 0;
        const elapsed = Math.max(0.001, (finalTs - transferStartedAt) / 1000);
        return await patchReceipt(
          {
            state: "completed",
            transportKind: p2pKind,
            fallbackReason: p2pFallbackReason,
            totalBytes: bytes,
            bytesTransferred: bytes,
            bytesPerSec: Math.round(bytes / elapsed),
            sha256: dstRes.sha256,
            completedAt: finalTs,
          },
          { forceNotify: true },
        );
      } catch (err) {
        const isCancel = abortController.signal.aborted || (err instanceof TransferError && err.errorCode === "TRANSFER_CANCELLED");
        const state: TransferState = isCancel ? "cancelled" : "failed";
        const errorCode: TransferErrorCode = isCancel
          ? "TRANSFER_CANCELLED"
          : err instanceof TransferError
            ? err.errorCode
            : "TRANSFER_TRANSPORT_FAILED";
        const fallbackReason = err instanceof TransferError ? err.fallbackReason : undefined;
        return await patchReceipt(
          {
            state,
            errorCode,
            errorSummary: sanitizeTransferErrorText(err, extraRedact),
            ...(fallbackReason ? { fallbackReason } : {}),
          },
          { forceNotify: true },
        );
      } finally {
        activeTcp?.close();
        activeTunnel?.close();
        activeRelay?.close();
        activeRoomTunnel?.close();
        for (const term of createdTerminals) {
          await Promise.resolve(term.kill()).catch(() => {});
        }
        for (const ws of createdWorkspaces) {
          await Promise.resolve(ws.archive()).catch(() => {});
        }
        for (const handle of remoteHandles.values()) {
          await disposeRemote(handle);
        }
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

    if (!rawInput.waitForCompletion) {
      return {
        ok: true as const,
        reused: false,
        completed: false,
        trustBoundary: "host-level-guardrail" as const,
        receipt: toReceiptView(currentReceipt),
      };
    }

    let timer: ReturnType<typeof setTimeout> | undefined;
    const waited = await Promise.race([
      run.then(receipt => ({ settled: true as const, receipt })),
      new Promise<{ settled: false }>(resolve => {
        timer = setTimeout(() => resolve({ settled: false }), rawInput.waitTimeoutMs);
        timer.unref?.();
      }),
    ]);
    if (timer) clearTimeout(timer);

    if (waited.settled) {
      if (waited.receipt.state === "completed") {
        return {
          ok: true as const,
          reused: false,
          completed: true,
          trustBoundary: "host-level-guardrail" as const,
          receipt: toReceiptView(waited.receipt),
        };
      }
      return {
        ok: false as const,
        errorCode: waited.receipt.errorCode ?? "TRANSFER_TRANSPORT_FAILED",
        reason: waited.receipt.errorSummary ?? "Transfer did not complete.",
        receipt: toReceiptView(waited.receipt),
      };
    }

    return {
      ok: true as const,
      reused: false,
      completed: false,
      trustBoundary: "host-level-guardrail" as const,
      receipt: toReceiptView(currentReceipt),
    };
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
      const current = await loadConfig();
      const nextRelay = input.patch.relayUrl !== undefined ? validateRelayUrl(input.patch.relayUrl) : undefined;
      if (nextRelay && !nextRelay.ok) {
        return { ok: false as const, errorCode: "TRANSFER_CONFIG_INVALID" as const, reason: nextRelay.reason };
      }

      let nextTunnelName = current.tunnelName;
      if (input.patch.tunnelName !== undefined) {
        if (input.patch.tunnelName === null || input.patch.tunnelName.trim() === "") {
          nextTunnelName = undefined;
        } else {
          const check = validateTunnelName(input.patch.tunnelName);
          if (!check.ok) {
            return { ok: false as const, errorCode: "TRANSFER_CONFIG_INVALID" as const, reason: check.reason };
          }
          nextTunnelName = check.name;
        }
      }

      let nextTunnelHostname = current.tunnelHostname;
      if (input.patch.tunnelHostname !== undefined) {
        if (input.patch.tunnelHostname === null || input.patch.tunnelHostname.trim() === "") {
          nextTunnelHostname = undefined;
        } else {
          const check = validateTunnelHostname(input.patch.tunnelHostname);
          if (!check.ok) {
            return { ok: false as const, errorCode: "TRANSFER_CONFIG_INVALID" as const, reason: check.reason };
          }
          nextTunnelHostname = check.hostname;
        }
      }

      if ((nextTunnelName !== undefined) !== (nextTunnelHostname !== undefined)) {
        return {
          ok: false as const,
          errorCode: "TRANSFER_CONFIG_INVALID" as const,
          reason: "Named tunnel configuration requires both tunnelName and tunnelHostname.",
        };
      }

      const nameChanged = nextTunnelName !== current.tunnelName;
      const hostChanged = nextTunnelHostname !== current.tunnelHostname;
      const keepManaged =
        current.tunnelManaged &&
        Boolean(current.tunnelId) &&
        !nameChanged &&
        !hostChanged &&
        nextTunnelName !== undefined &&
        nextTunnelHostname !== undefined;

      const next = await saveConfig({
        version: TRANSFER_CONFIG_VERSION,
        transportMode: input.patch.transportMode ?? current.transportMode,
        relayUrl: nextRelay?.ok ? nextRelay.url : current.relayUrl,
        directTimeoutMs: input.patch.directTimeoutMs ?? current.directTimeoutMs,
        maxFileBytes: input.patch.maxFileBytes ?? current.maxFileBytes,
        chunkSize: current.chunkSize,
        tunnelEnabled: input.patch.tunnelEnabled ?? current.tunnelEnabled,
        tunnelProtocol: input.patch.tunnelProtocol ?? current.tunnelProtocol,
        tunnelStartupTimeoutMs: input.patch.tunnelStartupTimeoutMs ?? current.tunnelStartupTimeoutMs,
        tunnelManaged: keepManaged,
        ...(keepManaged && current.tunnelId ? { tunnelId: current.tunnelId } : {}),
        ...(nextTunnelName !== undefined ? { tunnelName: nextTunnelName } : {}),
        ...(nextTunnelHostname !== undefined ? { tunnelHostname: nextTunnelHostname } : {}),
      });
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

  server.handle(transferTunnelSetupRpc, async input => {
    try {
      const current = await loadConfig();
      if (input.action === "status") {
        return { ok: true as const, status: await buildSetupStatus(current) };
      }
      if (input.action === "install-binary") {
        const installed = await setup.installBinary();
        return {
          ok: true as const,
          status: await buildSetupStatus(current),
          message: installed.version
            ? `Installed plugin-managed cloudflared ${installed.version}.`
            : "Installed plugin-managed cloudflared.",
        };
      }
      if (input.action === "remove-binary") {
        await setup.removeBinary();
        return {
          ok: true as const,
          status: await buildSetupStatus(current),
          message: "Removed plugin-managed cloudflared binary.",
        };
      }
      if (input.action === "start-auth") {
        const auth = await setup.startAuth();
        const status = await buildSetupStatus(current);
        if (auth.status === "failed") {
          return {
            ok: false as const,
            errorCode: "TRANSFER_TRANSPORT_FAILED" as const,
            reason: auth.authError ?? "Cloudflare authorization failed to start.",
            status,
          };
        }
        return {
          ok: true as const,
          status,
          message: auth.status === "authorized"
            ? "Cloudflare authorization already active."
            : "Open the authorization link in your browser to authorize a zone.",
        };
      }
      if (input.action === "cancel-auth") {
        setup.cancelAuth();
        return {
          ok: true as const,
          status: await buildSetupStatus(current),
          message: "Authorization cancelled.",
        };
      }
      if (input.action === "provision") {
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
        return {
          ok: true as const,
          status: await buildSetupStatus(next),
          message: "Managed named tunnel created and bound.",
        };
      }
      // disconnect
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
      return {
        ok: true as const,
        status: await buildSetupStatus(next),
        message: "Removed isolated Cloudflare credentials.",
      };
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
