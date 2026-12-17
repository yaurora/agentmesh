import { join } from "node:path";
import { z } from "zod";
import { MeshError } from "../client/errors.js";
import { capabilityManifestSchema } from "../delivery/manifest.js";
import { anchorPeerIdSchema, publicKeySchema } from "./envelope.js";
import { readOwnerFile, writeOwnerFile } from "./storage.js";

const timestamp = z.number().int().nonnegative();
export const anchorManifestSchema = capabilityManifestSchema.extend({
  labels: z.array(z.string().min(1).max(128)).max(64).optional(),
});
const workerSchema = z.strictObject({
  peerId: anchorPeerIdSchema,
  publicKey: publicKeySchema,
  manifest: anchorManifestSchema,
  registeredAt: timestamp,
  readmittedAt: timestamp.optional(),
  lastHeartbeatAt: timestamp,
}).refine(w => w.manifest.peerId === w.peerId && w.lastHeartbeatAt >= w.registeredAt &&
  (w.readmittedAt === undefined || w.readmittedAt === w.registeredAt));
const removalSchema = z.strictObject({ peerId: anchorPeerIdSchema, by: anchorPeerIdSchema, removedAt: timestamp });
const registrySchema = z.strictObject({
  workers: z.array(workerSchema).max(256),
  removals: z.array(removalSchema).max(512),
}).refine(({ workers, removals }) => {
  const ids = new Set([...workers, ...removals].map(record => record.peerId));
  return ids.size === workers.length + removals.length;
});
export type AnchorWorker = z.infer<typeof workerSchema>;
export type WorkerRemoval = z.infer<typeof removalSchema>;
export const workerListSchema = z.strictObject({
  workers: z.array(workerSchema.safeExtend({ fresh: z.boolean() })).max(256),
  removals: registrySchema.shape.removals,
});
type Manifest = z.input<typeof anchorManifestSchema>;
type State = z.infer<typeof registrySchema>;

function deny(): never {
  throw new MeshError("FORBIDDEN", "Worker is absent, removed or stale. Explicit readmission required after removal.", 403);
}

export class AnchorWorkerRegistry {
  private writes = Promise.resolve();
  private stopped = false;

  private constructor(private readonly file: string, private state: State) {}

  static async open(dataDir: string) {
    const file = join(dataDir, "anchor-workers.json");
    const state = await readOwnerFile(file, registrySchema, 192 * 1024 * 1024);
    return new AnchorWorkerRegistry(file, state ?? { workers: [], removals: [] });
  }

  stop() {
    this.stopped = true;
    return this.writes;
  }

  private update<T>(mutate: (state: State) => T): Promise<T> {
    const write = this.writes.then(async () => {
      if (this.stopped) throw new MeshError("UNREADY", "Worker registry is closed.", 503);
      const draft = structuredClone(this.state);
      const result = mutate(draft);
      const next = registrySchema.parse(draft);
      await writeOwnerFile(this.file, next);
      this.state = next;
      return result;
    });
    this.writes = write.then(() => {}, () => {});
    return write;
  }

  get(peerId: string) {
    return structuredClone(this.state.workers.find(w => w.peerId === peerId));
  }

  requireAdmitted(peerId: string) {
    const worker = this.get(peerId);
    if (!worker) deny();
    return worker;
  }

  register(peerId: string, publicKey: string, manifest: Manifest, now = Date.now()) {
    return this.update(state => {
      if (state.removals.some(r => r.peerId === peerId)) deny();
      const current = state.workers.find(w => w.peerId === peerId);
      if (current && current.publicKey !== publicKey) {
        throw new MeshError("KEY_MISMATCH", "Worker key differs from pinned key.", 403);
      }
      if (current && now < current.lastHeartbeatAt) deny();
      const worker = workerSchema.parse({
        ...current, peerId, publicKey, manifest, registeredAt: current?.registeredAt ?? now, lastHeartbeatAt: now,
      });
      if (current) Object.assign(current, worker);
      else state.workers.push(worker);
      return worker;
    });
  }

  heartbeat(peerId: string, now = Date.now()) {
    return this.update(state => {
      const worker = state.workers.find(w => w.peerId === peerId);
      if (!worker || now < worker.lastHeartbeatAt) deny();
      worker.lastHeartbeatAt = now;
      return worker;
    });
  }

  isFresh(peerId: string, maxAgeMs: number, now = Date.now()) {
    const worker = this.state.workers.find(w => w.peerId === peerId);
    return !!worker && now >= worker.lastHeartbeatAt && now - worker.lastHeartbeatAt <= maxAgeMs;
  }

  list() {
    return structuredClone(this.state.workers);
  }

  listRemovals() {
    return structuredClone(this.state.removals);
  }

  remove(peerId: string, by: string, now = Date.now()) {
    return this.update(state => {
      const record = removalSchema.parse({ peerId, by, removedAt: now });
      const current = state.removals.find(r => r.peerId === peerId);
      if (current && current.removedAt >= now) return current;
      const worker = state.workers.find(w => w.peerId === peerId);
      if (worker?.readmittedAt !== undefined && now <= worker.readmittedAt) deny();
      state.workers = state.workers.filter(w => w.peerId !== peerId);
      if (current) Object.assign(current, record);
      else state.removals.push(record);
      return record;
    });
  }

  mergeRemovals(records: readonly WorkerRemoval[]) {
    return this.update(state => {
      if (!Array.isArray(records) || records.length > 512) deny();
      const batch = z.array(removalSchema).max(512).parse(records);
      if (new Set(batch.map(r => r.peerId)).size !== batch.length) deny();
      const workers = new Map(state.workers.map(w => [w.peerId, w]));
      const removals = new Map(state.removals.map(r => [r.peerId, r]));
      for (const record of batch) {
        const watermark = workers.get(record.peerId)?.readmittedAt;
        if (watermark !== undefined && record.removedAt <= watermark) continue;
        const prior = removals.get(record.peerId);
        if (prior && prior.removedAt >= record.removedAt) continue;
        workers.delete(record.peerId);
        removals.set(record.peerId, record);
      }
      state.workers = [...workers.values()];
      state.removals = [...removals.values()];
    });
  }

  readmit(peerId: string, publicKey: string, manifest: Manifest, now = Date.now()) {
    return this.update(state => {
      const removal = state.removals.find(r => r.peerId === peerId);
      if (!removal || now <= removal.removedAt) deny();
      const worker = workerSchema.parse({ peerId, publicKey, manifest, registeredAt: now, readmittedAt: now, lastHeartbeatAt: now });
      state.removals = state.removals.filter(r => r !== removal);
      state.workers.push(worker);
      return worker;
    });
  }
}
