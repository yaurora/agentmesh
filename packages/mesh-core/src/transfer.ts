import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  hkdfSync,
  timingSafeEqual,
  type KeyObject,
} from "node:crypto";
import { z } from "zod";
import { serverIdSchema } from "./paseo-nodes.js";

export const TRANSFER_CONFIG_VERSION = 1 as const;
export const TRANSFER_RECEIPT_STORE_VERSION = 1 as const;
export const DEFAULT_TRANSFER_RELAY_URL = "wss://relay.paseo.sh/ws";
export const DEFAULT_DIRECT_TIMEOUT_MS = 1500;
export const DEFAULT_MAX_FILE_BYTES = 2_147_483_648; // 2 GiB
export const DEFAULT_TRANSFER_CHUNK_SIZE = 262_144; // 256 KiB
export const DEFAULT_TUNNEL_ENABLED = true;
export const DEFAULT_TUNNEL_PROTOCOL = "http2" as const;
export const DEFAULT_TUNNEL_STARTUP_TIMEOUT_MS = 20_000;
export const MAX_TCP_FRAME_BYTES = 2 * 1024 * 1024;
export const MAX_DIRECT_CANDIDATES = 8;

export const TRANSFER_FRAME_TYPE = {
  META: 1,
  DATA: 2,
  ACK: 3,
  DONE: 4,
  VERIFIED: 5,
  ERROR: 6,
} as const;
export type TransferFrameType = (typeof TRANSFER_FRAME_TYPE)[keyof typeof TRANSFER_FRAME_TYPE];

export const TRANSFER_DIR = {
  SERVER_TO_CLIENT: 1,
  CLIENT_TO_SERVER: 2,
} as const;
export type TransferDirection = (typeof TRANSFER_DIR)[keyof typeof TRANSFER_DIR];

export const transferEndpointScopeSchema = z.enum(["project", "inbox"]);
export type TransferEndpointScope = z.infer<typeof transferEndpointScopeSchema>;

const relativePathInputSchema = z.string().min(1).max(512);
const projectRefSchema = z.string().trim().min(1).max(256);

export const transferEndpointSchema = z.discriminatedUnion("scope", [
  z.strictObject({
    scope: z.literal("project"),
    serverId: serverIdSchema,
    project: projectRefSchema,
    relativePath: relativePathInputSchema,
  }),
  z.strictObject({
    scope: z.literal("inbox"),
    serverId: serverIdSchema,
    relativePath: relativePathInputSchema,
  }),
]);
export type TransferEndpoint = z.infer<typeof transferEndpointSchema>;

export const transferTransportModeSchema = z.enum(["auto", "tunnel-only", "relay-only", "direct-only"]);
export type TransferTransportMode = z.infer<typeof transferTransportModeSchema>;

export const transferTransportKindSchema = z.enum(["tailscale", "direct", "tunnel", "relay"]);
export type TransferTransportKind = z.infer<typeof transferTransportKindSchema>;

export const transferFallbackReasonSchema = z.enum([
  "DIRECT_UNREACHABLE",
  "DIRECT_TIMEOUT",
  "DIRECT_HANDSHAKE_FAILED",
  "TUNNEL_UNAVAILABLE",
  "PEER_TO_PEER_TUNNEL",
  "PEER_TO_PEER_RELAY_ONLY",
  "POLICY_TUNNEL_ONLY",
  "POLICY_RELAY_ONLY",
]);
export type TransferFallbackReason = z.infer<typeof transferFallbackReasonSchema>;

export const transferTunnelProtocolSchema = z.enum(["http2", "auto"]);
export type TransferTunnelProtocol = z.infer<typeof transferTunnelProtocolSchema>;

export const transferStateSchema = z.enum([
  "preparing",
  "connecting",
  "transferring",
  "verifying",
  "completed",
  "failed",
  "cancelled",
]);
export type TransferState = z.infer<typeof transferStateSchema>;

export const transferModeSchema = z.enum(["push", "pull", "peer_to_peer"]);
export type TransferMode = z.infer<typeof transferModeSchema>;

export const transferErrorCodeSchema = z.enum([
  "TRANSFER_NOT_FOUND",
  "TRANSFER_CONFLICT",
  "TRANSFER_CONFIG_INVALID",
  "TRANSFER_SAME_HOST",
  "TRANSFER_PATH_INVALID",
  "SOURCE_NOT_FOUND",
  "SOURCE_TOO_LARGE",
  "DEST_EXISTS",
  "PROJECT_BLOCKED",
  "PROJECT_NOT_FOUND",
  "PROJECT_AMBIGUOUS",
  "NODE_OFFLINE",
  "NODE_APP_ONLY_UNAVAILABLE",
  "NODE_IDENTITY_MISMATCH",
  "REMOTE_RUNTIME_UNAVAILABLE",
  "TRANSFER_TRANSPORT_FAILED",
  "TRANSFER_AUTH_FAILED",
  "TRANSFER_INTEGRITY_MISMATCH",
  "TRANSFER_TIMEOUT",
  "TRANSFER_CANCELLED",
]);
export type TransferErrorCode = z.infer<typeof transferErrorCodeSchema>;

export function validateRelayUrl(
  raw: string,
): { ok: true; url: string } | { ok: false; errorCode: "TRANSFER_CONFIG_INVALID"; reason: string } {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 512 || /[\x00-\x1f\x7f]/.test(trimmed)) {
    return { ok: false, errorCode: "TRANSFER_CONFIG_INVALID", reason: "Relay URL is empty or contains invalid characters." };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, errorCode: "TRANSFER_CONFIG_INVALID", reason: "Relay URL is not a valid URL." };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, errorCode: "TRANSFER_CONFIG_INVALID", reason: "Relay URL must not include embedded credentials." };
  }
  if (parsed.search || parsed.hash) {
    return { ok: false, errorCode: "TRANSFER_CONFIG_INVALID", reason: "Relay URL must not include query parameters or fragments." };
  }
  const hostname = parsed.hostname.toLowerCase();
  const isLoopback = hostname === "127.0.0.1" || hostname === "localhost" || hostname === "[::1]" || hostname === "::1";
  if (parsed.protocol === "wss:" || (parsed.protocol === "ws:" && isLoopback)) {
    const pathname = parsed.pathname && parsed.pathname !== "" ? parsed.pathname : "/";
    return { ok: true, url: `${parsed.origin}${pathname}` };
  }
  return {
    ok: false,
    errorCode: "TRANSFER_CONFIG_INVALID",
    reason: "Relay URL must use wss:// (ws:// is permitted only for loopback testing).",
  };
}

const validatedRelayUrlSchema = z.string().min(1).max(512).superRefine((value, ctx) => {
  const check = validateRelayUrl(value);
  if (!check.ok) {
    ctx.addIssue({ code: "custom", message: check.reason });
  }
}).transform(value => {
  const check = validateRelayUrl(value);
  return check.ok ? check.url : value;
});

const TUNNEL_HOSTNAME_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;
const TUNNEL_NAME_RE = /^[\w.-]{1,128}$/;
export const TUNNEL_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function validateTunnelId(
  raw: string,
): { ok: true; id: string } | { ok: false; errorCode: "TRANSFER_CONFIG_INVALID"; reason: string } {
  const trimmed = raw.trim().toLowerCase();
  if (!TUNNEL_UUID_RE.test(trimmed)) {
    return {
      ok: false,
      errorCode: "TRANSFER_CONFIG_INVALID",
      reason: "Tunnel ID must be a valid UUID.",
    };
  }
  return { ok: true, id: trimmed };
}

export function validateTunnelHostname(
  raw: string,
): { ok: true; hostname: string } | { ok: false; errorCode: "TRANSFER_CONFIG_INVALID"; reason: string } {
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed || trimmed.length > 253 || /[\x00-\x1f\x7f\s/:?#\[\]]/.test(trimmed)) {
    return {
      ok: false,
      errorCode: "TRANSFER_CONFIG_INVALID",
      reason: "Tunnel hostname must be a bare FQDN without scheme, path, port, or whitespace.",
    };
  }
  if (/^(?:\d{1,3}\.){3}\d{1,3}$/.test(trimmed)) {
    return {
      ok: false,
      errorCode: "TRANSFER_CONFIG_INVALID",
      reason: "Tunnel hostname must be a domain name, not an IP address.",
    };
  }
  if (!TUNNEL_HOSTNAME_RE.test(trimmed)) {
    return {
      ok: false,
      errorCode: "TRANSFER_CONFIG_INVALID",
      reason: "Tunnel hostname is not a valid FQDN.",
    };
  }
  return { ok: true, hostname: trimmed };
}

export function validateTunnelName(
  raw: string,
): { ok: true; name: string } | { ok: false; errorCode: "TRANSFER_CONFIG_INVALID"; reason: string } {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 128 || /[\x00-\x1f\x7f]/.test(trimmed) || !TUNNEL_NAME_RE.test(trimmed)) {
    return {
      ok: false,
      errorCode: "TRANSFER_CONFIG_INVALID",
      reason: "Tunnel name must be 1 to 128 characters containing only letters, digits, '.', '_', or '-'.",
    };
  }
  return { ok: true, name: trimmed };
}

const validatedTunnelNameSchema = z.string().min(1).max(128).superRefine((value, ctx) => {
  const check = validateTunnelName(value);
  if (!check.ok) ctx.addIssue({ code: "custom", message: check.reason });
}).transform(value => {
  const check = validateTunnelName(value);
  return check.ok ? check.name : value;
});

const validatedTunnelIdSchema = z.string().min(1).max(64).superRefine((value, ctx) => {
  const check = validateTunnelId(value);
  if (!check.ok) ctx.addIssue({ code: "custom", message: check.reason });
}).transform(value => {
  const check = validateTunnelId(value);
  return check.ok ? check.id : value;
});

const validatedTunnelHostnameSchema = z.string().min(1).max(253).superRefine((value, ctx) => {
  const check = validateTunnelHostname(value);
  if (!check.ok) ctx.addIssue({ code: "custom", message: check.reason });
}).transform(value => {
  const check = validateTunnelHostname(value);
  return check.ok ? check.hostname : value;
});

export const transferConfigStoreSchema = z.strictObject({
  version: z.literal(TRANSFER_CONFIG_VERSION),
  transportMode: transferTransportModeSchema.default("auto"),
  relayUrl: validatedRelayUrlSchema.default(DEFAULT_TRANSFER_RELAY_URL),
  directTimeoutMs: z.number().int().min(300).max(15_000).default(DEFAULT_DIRECT_TIMEOUT_MS),
  maxFileBytes: z.number().int().min(1024).max(10_737_418_240).default(DEFAULT_MAX_FILE_BYTES),
  chunkSize: z.number().int().min(16_384).max(1_048_576).default(DEFAULT_TRANSFER_CHUNK_SIZE),
  tunnelEnabled: z.boolean().default(DEFAULT_TUNNEL_ENABLED),
  tunnelProtocol: transferTunnelProtocolSchema.default(DEFAULT_TUNNEL_PROTOCOL),
  tunnelStartupTimeoutMs: z.number().int().min(2_000).max(60_000).default(DEFAULT_TUNNEL_STARTUP_TIMEOUT_MS),
  tunnelManaged: z.boolean().default(false),
  tunnelId: validatedTunnelIdSchema.optional(),
  tunnelName: validatedTunnelNameSchema.optional(),
  tunnelHostname: validatedTunnelHostnameSchema.optional(),
}).superRefine((value, ctx) => {
  const hasName = value.tunnelName !== undefined;
  const hasHost = value.tunnelHostname !== undefined;
  if (hasName !== hasHost) {
    ctx.addIssue({
      code: "custom",
      message: "Named tunnel configuration requires both tunnelName and tunnelHostname.",
    });
  }
  if (value.tunnelManaged && (!value.tunnelId || !hasName || !hasHost)) {
    ctx.addIssue({
      code: "custom",
      message: "Managed tunnel configuration requires tunnelId, tunnelName, and tunnelHostname.",
    });
  }
});
export type TransferConfigStore = z.infer<typeof transferConfigStoreSchema>;

export const DEFAULT_TRANSFER_CONFIG: TransferConfigStore = {
  version: TRANSFER_CONFIG_VERSION,
  transportMode: "auto",
  relayUrl: DEFAULT_TRANSFER_RELAY_URL,
  directTimeoutMs: DEFAULT_DIRECT_TIMEOUT_MS,
  maxFileBytes: DEFAULT_MAX_FILE_BYTES,
  chunkSize: DEFAULT_TRANSFER_CHUNK_SIZE,
  tunnelEnabled: DEFAULT_TUNNEL_ENABLED,
  tunnelProtocol: DEFAULT_TUNNEL_PROTOCOL,
  tunnelStartupTimeoutMs: DEFAULT_TUNNEL_STARTUP_TIMEOUT_MS,
  tunnelManaged: false,
};

export const transferReceiptSchema = z.strictObject({
  transferId: z.string().min(1).max(128),
  idempotencyKey: z.string().min(1).max(128),
  normalizedConfigDigest: z.string().regex(/^[a-f0-9]{64}$/),
  mode: transferModeSchema,
  source: transferEndpointSchema,
  destination: transferEndpointSchema,
  overwrite: z.boolean(),
  state: transferStateSchema,
  transportMode: transferTransportModeSchema,
  transportKind: transferTransportKindSchema.optional(),
  fallbackReason: transferFallbackReasonSchema.optional(),
  totalBytes: z.number().int().nonnegative().optional(),
  bytesTransferred: z.number().int().nonnegative(),
  bytesPerSec: z.number().nonnegative().optional(),
  sha256: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  errorCode: transferErrorCodeSchema.optional(),
  errorSummary: z.string().max(240).optional(),
  createdAt: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative(),
  completedAt: z.number().int().nonnegative().optional(),
});
export type TransferReceipt = z.infer<typeof transferReceiptSchema>;

export const transferReceiptStoreSchema = z.strictObject({
  version: z.literal(TRANSFER_RECEIPT_STORE_VERSION),
  receipts: z.record(z.string(), transferReceiptSchema),
});
export type TransferReceiptStore = z.infer<typeof transferReceiptStoreSchema>;

export function isTerminalTransferState(state: TransferState): boolean {
  return state === "completed" || state === "failed" || state === "cancelled";
}

const RESERVED_WIN_NAMES = new Set([
  "CON", "PRN", "AUX", "NUL",
  "COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8", "COM9",
  "LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9",
]);

export function normalizeTransferRelativePath(
  raw: string,
): { ok: true; path: string } | { ok: false; errorCode: "TRANSFER_PATH_INVALID"; reason: string } {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > 512) {
    return { ok: false, errorCode: "TRANSFER_PATH_INVALID", reason: "Relative path must be 1 to 512 characters." };
  }
  if (/[\x00-\x1f\x7f]/.test(raw)) {
    return { ok: false, errorCode: "TRANSFER_PATH_INVALID", reason: "Relative path must not contain control characters." };
  }
  if (raw.startsWith("/") || raw.startsWith("\\")) {
    return { ok: false, errorCode: "TRANSFER_PATH_INVALID", reason: "Absolute paths are not allowed; provide a relative path." };
  }
  if (/^[a-zA-Z]:/.test(raw)) {
    return { ok: false, errorCode: "TRANSFER_PATH_INVALID", reason: "Windows drive prefixes are not allowed; provide a relative path." };
  }
  const normalized = raw.replace(/\\/g, "/");
  if (normalized.endsWith("/")) {
    return { ok: false, errorCode: "TRANSFER_PATH_INVALID", reason: "Relative path must point to a file, not a directory." };
  }
  const segments = normalized.split("/");
  if (segments.length === 0) {
    return { ok: false, errorCode: "TRANSFER_PATH_INVALID", reason: "Relative path must contain at least one segment." };
  }
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i]!;
    if (!seg || seg === "." || seg === "..") {
      return { ok: false, errorCode: "TRANSFER_PATH_INVALID", reason: "Path traversal segments ('.', '..', empty) are not allowed." };
    }
    if (i === 0 && seg.toLowerCase() === ".git") {
      return { ok: false, errorCode: "TRANSFER_PATH_INVALID", reason: "Transfers into or out of .git/ are forbidden." };
    }
    const baseName = seg.split(".", 1)[0]?.toUpperCase() ?? "";
    if (RESERVED_WIN_NAMES.has(baseName)) {
      return { ok: false, errorCode: "TRANSFER_PATH_INVALID", reason: "Reserved Windows device names are not allowed in transfer paths." };
    }
    if (seg.endsWith(" ") || seg.endsWith(".")) {
      return { ok: false, errorCode: "TRANSFER_PATH_INVALID", reason: "Path segments must not end with spaces or dots." };
    }
  }
  return { ok: true, path: segments.join("/") };
}

function parseIpv4(ip: string): [number, number, number, number] | null {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip.trim());
  if (!m) return null;
  const octets = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])] as const;
  if (octets.some(o => o < 0 || o > 255)) return null;
  return [octets[0], octets[1], octets[2], octets[3]];
}

export function classifyDirectCandidateAddress(
  ip: string,
  options?: { allowLoopback?: boolean },
): "tailscale" | "direct" | null {
  const octets = parseIpv4(ip);
  if (!octets) return null;
  const [a, b] = octets;
  if (a === 0 || a >= 224) return null; // unspecified, multicast, reserved
  if (a === 169 && b === 254) return null; // link-local
  if (a === 127) return options?.allowLoopback ? "direct" : null;
  if (a === 100 && b >= 64 && b <= 127) return "tailscale";
  return "direct";
}

export interface DirectCandidate {
  ip: string;
  port: number;
  kind: "tailscale" | "direct";
}

export function rankDirectCandidates(
  candidates: readonly { ip: string; port: number }[],
  options?: { allowLoopback?: boolean },
): DirectCandidate[] {
  const seen = new Set<string>();
  const valid: DirectCandidate[] = [];
  for (const item of candidates) {
    if (!Number.isInteger(item.port) || item.port < 1 || item.port > 65_535) continue;
    const ip = item.ip.trim();
    const kind = classifyDirectCandidateAddress(ip, options);
    if (!kind) continue;
    const key = `${ip}:${item.port}`;
    if (seen.has(key)) continue;
    seen.add(key);
    valid.push({ ip, port: item.port, kind });
  }
  valid.sort((a, b) => {
    if (a.kind !== b.kind) return a.kind === "tailscale" ? -1 : 1;
    return `${a.ip}:${a.port}`.localeCompare(`${b.ip}:${b.port}`);
  });
  return valid.slice(0, MAX_DIRECT_CANDIDATES);
}

export interface NormalizedTransferIntent {
  idempotencyKey: string;
  source: TransferEndpoint;
  destination: TransferEndpoint;
  overwrite: boolean;
  transportMode: TransferTransportMode;
}

function canonicalEndpoint(ep: TransferEndpoint): string {
  return ep.scope === "project"
    ? JSON.stringify(["project", ep.serverId, ep.project.trim(), ep.relativePath])
    : JSON.stringify(["inbox", ep.serverId, ep.relativePath]);
}

export function computeTransferDigest(intent: Omit<NormalizedTransferIntent, "idempotencyKey">): string {
  const payload = JSON.stringify({
    source: canonicalEndpoint(intent.source),
    destination: canonicalEndpoint(intent.destination),
    overwrite: intent.overwrite,
    transportMode: intent.transportMode,
  });
  return createHash("sha256").update(payload, "utf8").digest("hex");
}

export function resolveTransferReceipt(
  intent: NormalizedTransferIntent,
  existing: TransferReceipt | undefined,
):
  | { action: "create"; digest: string }
  | { action: "reuse"; receipt: TransferReceipt }
  | { action: "reject"; errorCode: "TRANSFER_CONFLICT"; reason: string } {
  const digest = computeTransferDigest(intent);
  if (!existing) return { action: "create", digest };
  if (existing.normalizedConfigDigest !== digest) {
    return {
      action: "reject",
      errorCode: "TRANSFER_CONFLICT",
      reason: "Idempotency key already used with different transfer parameters.",
    };
  }
  return { action: "reuse", receipt: existing };
}

export function generateX25519KeyPair(): { privateKey: KeyObject; publicKeyB64: string } {
  const { privateKey, publicKey } = generateKeyPairSync("x25519");
  const der = publicKey.export({ type: "spki", format: "der" });
  return { privateKey, publicKeyB64: Buffer.from(der).toString("base64") };
}

export function computeHandshakeProof(
  secret: Buffer,
  label: string,
  sessionId: string,
  ...parts: string[]
): string {
  return createHmac("sha256", secret)
    .update([label, sessionId, ...parts].join("|"), "utf8")
    .digest("base64");
}

export function verifyHandshakeProof(
  secret: Buffer,
  label: string,
  sessionId: string,
  providedB64: string,
  ...parts: string[]
): boolean {
  if (typeof providedB64 !== "string" || !providedB64) return false;
  const expected = Buffer.from(computeHandshakeProof(secret, label, sessionId, ...parts), "base64");
  let provided: Buffer;
  try {
    provided = Buffer.from(providedB64, "base64");
  } catch {
    return false;
  }
  if (provided.length !== expected.length) return false;
  return timingSafeEqual(provided, expected);
}

export function deriveTransferSessionKey(
  privateKey: KeyObject,
  peerPublicKeyB64: string,
  secret: Buffer,
  sessionId: string,
): Buffer {
  const peerKey = createPublicKey({
    key: Buffer.from(peerPublicKeyB64, "base64"),
    format: "der",
    type: "spki",
  });
  const shared = diffieHellman({ privateKey, publicKey: peerKey });
  const ikm = Buffer.concat([shared, secret]);
  return Buffer.from(
    hkdfSync("sha256", ikm, Buffer.from(sessionId, "utf8"), Buffer.from("agentmesh-xfer-v1", "utf8"), 32),
  );
}

function buildFrameNonce(direction: TransferDirection, seq: bigint): Buffer {
  const nonce = Buffer.allocUnsafe(12);
  nonce.writeUInt32BE(direction, 0);
  nonce.writeBigUInt64BE(seq, 4);
  return nonce;
}

export function encryptTransferFrame(
  key: Buffer,
  sessionId: string,
  direction: TransferDirection,
  seq: bigint,
  frameType: TransferFrameType,
  plaintext: Buffer,
): Buffer {
  if (seq < 0n) throw new RangeError("Frame sequence must be non-negative.");
  const nonce = buildFrameNonce(direction, seq);
  const aad = Buffer.from(`${sessionId}|${direction}|${seq}|${frameType}`, "utf8");
  const cipher = createCipheriv("aes-256-gcm", key, nonce);
  cipher.setAAD(aad);
  const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  const header = Buffer.allocUnsafe(9);
  header.writeUInt8(frameType, 0);
  header.writeBigUInt64BE(seq, 1);
  return Buffer.concat([header, tag, encrypted]);
}

export function decryptTransferFrame(
  key: Buffer,
  sessionId: string,
  expectedDirection: TransferDirection,
  expectedMinSeq: bigint,
  raw: Buffer,
): { frameType: TransferFrameType; seq: bigint; plaintext: Buffer } {
  if (raw.length < 25) throw new Error("Transfer frame truncated.");
  const frameType = raw.readUInt8(0) as TransferFrameType;
  const seq = raw.readBigUInt64BE(1);
  if (seq < expectedMinSeq) throw new Error("Transfer frame sequence replay detected.");
  const tag = raw.subarray(9, 25);
  const ciphertext = raw.subarray(25);
  const nonce = buildFrameNonce(expectedDirection, seq);
  const aad = Buffer.from(`${sessionId}|${expectedDirection}|${seq}|${frameType}`, "utf8");
  const decipher = createDecipheriv("aes-256-gcm", key, nonce);
  decipher.setAAD(aad);
  decipher.setAuthTag(tag);
  const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  return { frameType, seq, plaintext };
}

export function encodeTcpLengthFrame(payload: Buffer): Buffer {
  if (payload.length > MAX_TCP_FRAME_BYTES) {
    throw new RangeError(`Transfer frame exceeds maximum size (${MAX_TCP_FRAME_BYTES} bytes).`);
  }
  const len = Buffer.allocUnsafe(4);
  len.writeUInt32BE(payload.length, 0);
  return Buffer.concat([len, payload]);
}

export class TcpFrameDecoder {
  private buf: Buffer = Buffer.alloc(0);

  push(chunk: Buffer): Buffer[] {
    if (chunk.length === 0) return [];
    this.buf = this.buf.length === 0 ? chunk : Buffer.concat([this.buf, chunk]);
    const frames: Buffer[] = [];
    while (this.buf.length >= 4) {
      const length = this.buf.readUInt32BE(0);
      if (length > MAX_TCP_FRAME_BYTES) {
        throw new Error("Incoming TCP transfer frame exceeds maximum allowed size.");
      }
      if (this.buf.length < 4 + length) break;
      frames.push(Buffer.from(this.buf.subarray(4, 4 + length)));
      this.buf = this.buf.subarray(4 + length);
    }
    return frames;
  }
}

export function sanitizeTransferErrorText(raw: unknown, extraRedact?: readonly string[]): string {
  const source = typeof raw === "string"
    ? raw
    : raw instanceof Error
      ? raw.message
      : "";
  let cleaned = source
    .replace(/(?:wss?|https?|relay):\/\/\S+/gi, "[url]")
    .replace(/\b[a-z0-9-]+\.trycloudflare\.com\b/gi, "[tunnel]")
    .replace(/\b(?:\d{1,3}\.){3}\d{1,3}(?::\d{1,5})?\b/g, "[ip]")
    .replace(/(?:token|secret|password|key)=[^\s&]+/gi, "[redacted]");
  if (extraRedact) {
    for (const item of extraRedact) {
      const literal = item.trim();
      if (!literal) continue;
      const escaped = literal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      cleaned = cleaned.replace(new RegExp(escaped, "gi"), "[tunnel]");
    }
  }
  cleaned = cleaned
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return "Transfer failed.";
  return cleaned.length <= 240 ? cleaned : cleaned.slice(0, 239) + "…";
}
