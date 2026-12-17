import {
  createHash, createPrivateKey, createPublicKey, generateKeyPairSync, randomUUID,
  sign, verify, type KeyObject,
} from "node:crypto";
import { readOwnerFile, writeOwnerFile } from "./storage.js";
import { join } from "node:path";
import { z } from "zod";
import { MeshError } from "../client/errors.js";

export const ANCHOR_PROTOCOL_VERSION = "am.v1";
export const DEFAULT_LEASE_TTL_MS = 120_000;
export const DEFAULT_HEARTBEAT_INTERVAL_MS = 30_000;
export const DEFAULT_LEASE_GRACE_MS = 15_000;
export const DEFAULT_ANCHOR_CHUNK_BYTES = 256 * 1024;
// Leave room for base64 and JSON below the 1 MiB MCP reply ceiling.
export const MAX_ANCHOR_CHUNK_BYTES = 496 * 1024;
export const MAX_ANCHOR_ENVELOPE_BYTES = 700_000;
export const DEFAULT_ENVELOPE_TTL_MS = 60_000;
export const MAX_ENVELOPE_TTL_MS = 300_000;
export const MAX_CLOCK_SKEW_MS = 30_000;

export const anchorPeerIdSchema = z.string().regex(/^[\w-]{1,128}$/);
export const sha256Schema = z.string().regex(/^[a-f0-9]{64}$/);
export const publicKeySchema = z.string().regex(/^[A-Za-z0-9_-]{59}$/).refine(value => {
  try {
    const key = createPublicKey({ key: Buffer.from(value, "base64url"), type: "spki", format: "der" });
    return key.asymmetricKeyType === "ed25519" && key.export({ type: "spki", format: "der" }).toString("base64url") === value;
  } catch { return false; }
});

const signed = {
  version: z.literal(ANCHOR_PROTOCOL_VERSION),
  issuedAt: z.number().int().nonnegative(),
  expiresAt: z.number().int().nonnegative(),
  signature: z.string().regex(/^[A-Za-z0-9_-]{86}$/),
};
const message = {
  ...signed,
  requestId: z.uuid(),
  senderPeerId: anchorPeerIdSchema,
  targetPeerId: anchorPeerIdSchema,
  payloadDigest: sha256Schema,
  payload: z.json(),
  senderPublicKey: publicKeySchema,
};
const epoch = z.number().int().positive();
const identifier = z.string().min(1).max(256);
export const anchorEnvelopeSchema = z.strictObject({
  ...message,
  anchorPeerId: anchorPeerIdSchema.optional(),
  epoch: epoch.optional(),
  leaseId: z.uuid().optional(),
  operation: z.string().regex(/^[\w.-]{1,128}$/),
});
export const anchorReplySchema = z.strictObject({ ...message, ok: z.boolean() });
export const leaseTokenSchema = z.strictObject({
  ...signed,
  leaseId: z.uuid(),
  goalId: identifier,
  taskId: identifier,
  attemptId: identifier,
  workerPeerId: anchorPeerIdSchema,
  anchorPeerId: anchorPeerIdSchema,
  epoch,
  effectClass: z.enum(["A", "B"]),
  role: z.enum(["execution", "verification"]).optional(),
  repoId: identifier,
  writeScope: z.array(z.string().min(1).max(512)).max(256),
  anchorPublicKey: publicKeySchema,
});
export type AnchorEnvelope = z.infer<typeof anchorEnvelopeSchema>;
export type AnchorReply = z.infer<typeof anchorReplySchema>;
export type LeaseToken = z.infer<typeof leaseTokenSchema>;

const persistedIdentitySchema = z.strictObject({
  version: z.literal(1),
  publicKey: publicKeySchema,
  privateKeyPem: z.string().min(64).max(4096),
});

export const MAX_JSON_DEPTH = 64;

function invalidJson(): never {
  throw new MeshError("INVALID_RESPONSE", "Expected bounded plain JSON data.", 400);
}

// Walk only own data properties. Never invoke getters or custom toJSON methods.
function encode(value: unknown, depth: number): string {
  if (depth > MAX_JSON_DEPTH) invalidJson();
  if (value === null || typeof value === "boolean" || typeof value === "string" ||
      (typeof value === "number" && Number.isFinite(value))) return JSON.stringify(value);
  if (typeof value !== "object") invalidJson();
  const array = Array.isArray(value);
  const proto = Object.getPrototypeOf(value);
  if (array ? proto !== Array.prototype : proto !== Object.prototype && proto !== null) invalidJson();
  const keys = Reflect.ownKeys(value);
  if (array && keys.length !== value.length + 1) invalidJson();
  const parts: string[] = [];
  for (const key of array ? keys : keys.sort()) {
    if (typeof key !== "string" || key === "__proto__") invalidJson();
    if (array && key === "length") continue;
    if (array && key !== String(parts.length)) invalidJson();
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor?.enumerable || !("value" in descriptor)) invalidJson();
    const encoded = encode(descriptor.value, depth + 1);
    parts.push(array ? encoded : JSON.stringify(key) + ":" + encoded);
  }
  return array ? "[" + parts.join(",") + "]" : "{" + parts.join(",") + "}";
}

export function canonicalJson(value: unknown): string {
  try {
    return encode(value, 0);
  } catch { invalidJson(); }
}

export function payloadDigest(payload: unknown): string {
  return createHash("sha256").update(canonicalJson(payload), "utf8").digest("hex");
}

function verifyEd25519(publicKeyBase64Url: string, bytes: Buffer, signatureBase64Url: string): boolean {
  try {
    const key = createPublicKey({
      key: Buffer.from(publicKeyBase64Url, "base64url"),
      format: "der",
      type: "spki",
    });
    const signature = Buffer.from(signatureBase64Url, "base64url");
    return key.asymmetricKeyType === "ed25519" && signature.toString("base64url") === signatureBase64Url &&
      verify(null, bytes, key, signature);
  } catch {
    return false;
  }
}

export function signPayload(identity: InstallationIdentity, tag: string, fields: Record<string, unknown>): string {
  return identity.sign(Buffer.from(canonicalJson([tag, fields]), "utf8"));
}

export function verifySignedPayload(
  publicKey: string,
  tag: string,
  fields: Record<string, unknown>,
  signature: string,
): boolean {
  return verifyEd25519(publicKey, Buffer.from(canonicalJson([tag, fields]), "utf8"), signature);
}

/**
 * Durable per-installation Ed25519 identity. Private key never leaves the daemon.
 */
export class InstallationIdentity {
  readonly publicKey: string;
  readonly #privateKey: KeyObject;

  private constructor(publicKey: string, privateKey: KeyObject) {
    this.publicKey = publicKey;
    this.#privateKey = privateKey;
  }

  static async open(dir: string): Promise<InstallationIdentity> {
    const file = join(dir, "installation-key.json");
    let parsed = await readOwnerFile(file, persistedIdentitySchema);
    if (!parsed) {
      const { publicKey, privateKey } = generateKeyPairSync("ed25519");
      const record = {
        version: 1,
        publicKey: publicKey.export({ type: "spki", format: "der" }).toString("base64url"),
        privateKeyPem: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
      };
      if (await writeOwnerFile(file, record, true)) return new InstallationIdentity(record.publicKey, privateKey);
      parsed = await readOwnerFile(file, persistedIdentitySchema);
    }
    try {
      if (!parsed) throw new Error();
      const priv = createPrivateKey(parsed.privateKeyPem);
      const derived = createPublicKey(priv).export({ type: "spki", format: "der" }).toString("base64url");
      if (derived !== parsed.publicKey) throw new Error();
      return new InstallationIdentity(parsed.publicKey, priv);
    } catch {
      throw new MeshError("KEY_MISMATCH", "Installation keypair integrity check failed.", 403);
    }
  }

  sign(bytes: Uint8Array): string {
    return sign(null, bytes, this.#privateKey).toString("base64url");
  }

  toJSON() {
    return { publicKey: this.publicKey };
  }
}

type Signed = AnchorEnvelope | AnchorReply | LeaseToken;
type Timing = { now?: number; ttlMs?: number };
type MessageInput = Timing & { senderPeerId: string; targetPeerId: string; payload: unknown };
type MessageChecks = { expectedTargetPeerId: string; expectedSenderPublicKey: string; now?: number };

function checkSize(value: unknown) {
  if (Buffer.byteLength(canonicalJson(value)) > MAX_ANCHOR_ENVELOPE_BYTES) {
    throw new MeshError("FORBIDDEN", "Anchor message exceeds size limit.", 413);
  }
}

function validity(now = Date.now(), ttlMs = DEFAULT_ENVELOPE_TTL_MS) {
  if (!Number.isSafeInteger(ttlMs) || ttlMs <= 0 || ttlMs > MAX_ENVELOPE_TTL_MS) {
    throw new MeshError("FORBIDDEN", "Anchor TTL out of bounds.", 400);
  }
  return { version: ANCHOR_PROTOCOL_VERSION, issuedAt: now, expiresAt: now + ttlMs };
}

function signRecord<T extends Signed>(identity: InstallationIdentity, tag: string, schema: z.ZodType<T>, fields: Record<string, unknown>): T {
  const record = { ...fields, signature: signPayload(identity, tag, fields) };
  checkSize(record);
  const parsed = schema.safeParse(record);
  if (!parsed.success) invalidJson();
  return parsed.data;
}

export function signAnchorEnvelope(identity: InstallationIdentity, input: MessageInput &
  Pick<AnchorEnvelope, "operation" | "anchorPeerId" | "epoch" | "leaseId"> & { requestId?: string }) {
  const { now, ttlMs, requestId = randomUUID(), ...fields } = input;
  return signRecord(identity, "am.v1.req", anchorEnvelopeSchema, {
    ...fields, ...validity(now, ttlMs), requestId, senderPublicKey: identity.publicKey,
    payloadDigest: payloadDigest(fields.payload),
  });
}

export function signAnchorReply(identity: InstallationIdentity, input: MessageInput & Pick<AnchorReply, "requestId" | "ok">) {
  const { now, ttlMs, ...fields } = input;
  return signRecord(identity, "am.v1.res", anchorReplySchema, {
    ...fields, ...validity(now, ttlMs), senderPublicKey: identity.publicKey,
    payloadDigest: payloadDigest(fields.payload),
  });
}

export function signLeaseToken(identity: InstallationIdentity, input: Timing &
  Omit<LeaseToken, keyof typeof signed | "leaseId" | "anchorPublicKey"> & { leaseId?: string }) {
  const { now, ttlMs = DEFAULT_LEASE_TTL_MS, leaseId = randomUUID(), ...fields } = input;
  return signRecord(identity, "am.v1.lease", leaseTokenSchema, {
    ...fields, ...validity(now, ttlMs), leaseId, anchorPublicKey: identity.publicKey,
  });
}

function verifyRecord<T extends Signed>(raw: unknown, tag: string, schema: z.ZodType<T>, pin: string, now = Date.now()): T {
  checkSize(raw);
  if (!raw || typeof raw !== "object" || !("version" in raw) || raw.version !== ANCHOR_PROTOCOL_VERSION) {
    throw new MeshError("INCOMPATIBLE_VERSION", "Expected am.v1.", 400);
  }
  const parsed = schema.safeParse(raw);
  if (!parsed.success) throw new MeshError("UNAUTHORIZED", "Malformed signed anchor message.", 401);
  const record = parsed.data;
  const publicKey = "anchorPublicKey" in record ? record.anchorPublicKey : record.senderPublicKey;
  if (publicKey !== pin) throw new MeshError("KEY_MISMATCH", "Installation key does not match pin.", 403);
  const ttl = record.expiresAt - record.issuedAt;
  if (!Number.isSafeInteger(now) || record.expiresAt <= now || record.issuedAt > now + MAX_CLOCK_SKEW_MS ||
      ttl <= 0 || ttl > MAX_ENVELOPE_TTL_MS) {
    throw new MeshError("UNAUTHORIZED", "Expired or outside anchor clock bounds.", 401);
  }
  if ("payload" in record && payloadDigest(record.payload) !== record.payloadDigest) {
    throw new MeshError("FORBIDDEN", "Payload digest mismatch.", 403);
  }
  const { signature, ...fields } = record;
  if (!verifySignedPayload(pin, tag, fields, signature)) {
    throw new MeshError("UNAUTHORIZED", "Invalid anchor signature.", 401);
  }
  return record;
}

export function verifyAnchorEnvelope(raw: unknown, options: MessageChecks) {
  const request = verifyRecord(raw, "am.v1.req", anchorEnvelopeSchema, options.expectedSenderPublicKey, options.now);
  if (request.targetPeerId !== options.expectedTargetPeerId || request.senderPeerId === request.targetPeerId) {
    throw new MeshError("IDENTITY_MISMATCH", "Anchor request target mismatch.", 403);
  }
  return request;
}

export function verifyAnchorRequest(rawEnvelope: unknown, options: MessageChecks & { verifiedXPeerId: string }) {
  const request = verifyAnchorEnvelope(rawEnvelope, options);
  if (request.senderPeerId !== options.verifiedXPeerId) {
    throw new MeshError("IDENTITY_MISMATCH", "Sender differs from verified X-Peer-Id.", 403);
  }
  return request;
}

export function verifyAnchorReply(raw: unknown, options: MessageChecks & { expectedSenderPeerId: string; expectedRequestId: string }) {
  const reply = verifyRecord(raw, "am.v1.res", anchorReplySchema, options.expectedSenderPublicKey, options.now);
  if (reply.targetPeerId !== options.expectedTargetPeerId || reply.senderPeerId !== options.expectedSenderPeerId ||
      reply.requestId !== options.expectedRequestId) {
    throw new MeshError("IDENTITY_MISMATCH", "Anchor reply does not match request.", 403);
  }
  return reply;
}

export function verifyLeaseToken(raw: unknown, options: {
  expectedRole?: "execution" | "verification";
  expectedAnchorPublicKey: string; expectedAnchorPeerId?: string; expectedWorkerPeerId?: string; minEpoch?: number; now?: number;
}) {
  const lease = verifyRecord(raw, "am.v1.lease", leaseTokenSchema, options.expectedAnchorPublicKey, options.now);
  if (options.expectedRole !== undefined && (lease.role ?? "execution") !== options.expectedRole) {
    throw new MeshError("FORBIDDEN", "Lease role mismatch.", 403);
  }
  if (options.expectedAnchorPeerId !== undefined && lease.anchorPeerId !== options.expectedAnchorPeerId) {
    throw new MeshError("FORBIDDEN", "Lease belongs to a different anchor.", 403);
  }
  if (options.minEpoch !== undefined && (!Number.isSafeInteger(options.minEpoch) || options.minEpoch < 1)) {
    throw new MeshError("FORBIDDEN", "Invalid minimum lease epoch.", 403);
  }
  if (options.expectedWorkerPeerId !== undefined && lease.workerPeerId !== options.expectedWorkerPeerId) {
    throw new MeshError("FORBIDDEN", "Lease belongs to a different worker.", 403);
  }
  if (options.minEpoch !== undefined && lease.epoch < options.minEpoch) {
    throw new MeshError("EPOCH_FENCED", "Lease epoch is stale.", 409);
  }
  return lease;
}
