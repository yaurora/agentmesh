import { join } from "node:path";
import { z } from "zod";
import { MeshError } from "../client/errors.js";
import {
  anchorEnvelopeSchema, anchorPeerIdSchema, canonicalJson, payloadDigest, sha256Schema,
  MAX_CLOCK_SKEW_MS, MAX_ENVELOPE_TTL_MS, type AnchorEnvelope,
} from "./envelope.js";
import { readOwnerFile, writeOwnerFile } from "./storage.js";

export const MAX_DEDUP_ENTRIES = 1024;
export const MAX_DEDUP_PER_SENDER = 128;
export const MAX_DEDUP_RESULT_BYTES = 64 * 1024;

const definingFields = anchorEnvelopeSchema.pick({
  operation: true, targetPeerId: true, anchorPeerId: true, epoch: true, leaseId: true, payloadDigest: true,
}).strip();

export function anchorRequestDigest(request: z.infer<typeof definingFields>): string {
  return payloadDigest(definingFields.parse(request));
}

const entrySchema = z.strictObject({
  senderPeerId: anchorPeerIdSchema, requestId: z.uuid(), requestDigest: sha256Schema,
  expiresAt: z.number().int().positive(),
  // An absent result is a durable reservation, never permission to repeat an uncertain effect.
  result: z.unknown().optional(),
});
type Entry = z.infer<typeof entrySchema>;

function resultSnapshot(value: unknown): unknown {
  const encoded = canonicalJson(value);
  if (Buffer.byteLength(encoded) > MAX_DEDUP_RESULT_BYTES) {
    throw new MeshError("INVALID_RESPONSE", "Deduplication result exceeds size limit.", 413);
  }
  return JSON.parse(encoded);
}

function unavailable(): never {
  throw new MeshError("UNREADY", "Replay protection capacity exhausted or result unavailable.", 503);
}

export class DurableDedupStore {
  private entries = new Map<string, Entry>();
  private readonly pending = new Map<string, { senderPeerId: string; requestDigest: string; promise: Promise<unknown> }>();
  private writes = Promise.resolve();
  private stopped = false;

  private constructor(private readonly file: string) {}

  static async open(dataDir: string) {
    const store = new DurableDedupStore(join(dataDir, "request-dedup.json"));
    const rows = await readOwnerFile(store.file, z.array(entrySchema).max(MAX_DEDUP_ENTRIES),
      MAX_DEDUP_ENTRIES * (MAX_DEDUP_RESULT_BYTES + 512));
    for (const row of rows ?? []) {
      const key = `${row.senderPeerId}:${row.requestId}`;
      if (store.entries.has(key)) unavailable();
      if ("result" in row) row.result = resultSnapshot(row.result);
      store.entries.set(key, row);
    }
    return store;
  }

  async stop() {
    this.stopped = true;
    await Promise.allSettled([...this.pending.values()].map(item => item.promise));
    await this.writes;
  }

  private record(key: string, entry: Entry, now: number) {
    const write = this.writes.then(async () => {
      const next = new Map(this.entries);
      let count = 0;
      for (const [id, row] of next) {
        if (row.expiresAt <= now && !this.pending.has(id)) next.delete(id);
        else if (row.senderPeerId === entry.senderPeerId) count++;
      }
      if (!next.has(key) && (next.size >= MAX_DEDUP_ENTRIES || count >= MAX_DEDUP_PER_SENDER)) unavailable();
      next.set(key, entry);
      await writeOwnerFile(this.file, [...next.values()]);
      this.entries = next;
    });
    this.writes = write.catch(() => {});
    return write;
  }

  /** Supply the verified request so the replay key cannot accidentally omit routing or lease fields. */
  async execute<T>(request: AnchorEnvelope, fn: () => Promise<T>, now = Date.now()): Promise<T> {
    if (this.stopped) unavailable();
    const { senderPeerId, requestId, expiresAt } = request;
    const requestDigest = anchorRequestDigest(request);
    const entry = entrySchema.parse({ senderPeerId, requestId, requestDigest, expiresAt });
    if (!Number.isSafeInteger(now) || expiresAt <= now || expiresAt - now > MAX_ENVELOPE_TTL_MS + MAX_CLOCK_SKEW_MS) {
      throw new MeshError("UNAUTHORIZED", "Invalid request expiry.", 401);
    }
    const key = `${senderPeerId}:${requestId}`;
    const pending = this.pending.get(key);
    const cached = this.entries.get(key);
    const existing = pending ?? (cached && cached.expiresAt > now ? cached : undefined);
    if (existing) {
      if (existing.requestDigest !== requestDigest) {
        throw new MeshError("CONFLICT", "Request ID already used with different content.", 409);
      }
      if ("promise" in existing) return structuredClone(await existing.promise) as T;
      if (!("result" in existing)) unavailable();
      return structuredClone(existing.result) as T;
    }
    if (this.pending.size >= MAX_DEDUP_ENTRIES) unavailable();
    let inFlight = 0;
    for (const item of this.pending.values()) {
      if (item.senderPeerId === senderPeerId && ++inFlight >= MAX_DEDUP_PER_SENDER) unavailable();
    }
    const promise = this.record(key, entry, now).then(async () => {
      const result = resultSnapshot(await fn());
      await this.record(key, { ...entry, result }, now);
      return result;
    });
    this.pending.set(key, { senderPeerId, requestDigest, promise });
    try {
      return structuredClone(await promise) as T;
    } finally {
      this.pending.delete(key);
    }
  }
}
