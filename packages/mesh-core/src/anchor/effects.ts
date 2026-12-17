import { createHash, randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";
import { z } from "zod";
import { MeshError } from "../client/errors.js";
import type { AnchorRpcClient } from "./client.js";
import { anchorPeerIdSchema, canonicalJson, type LeaseToken, publicKeySchema, sha256Schema, verifyLeaseToken } from "./envelope.js";
import { commitSchema } from "./ledger.js";
import { readOwnerFile, writeOwnerFile } from "./storage.js";

interface Pins {
  expectedAnchorPublicKey: string;
  expectedAnchorPeerId: string;
  expectedWorkerPeerId: string;
}

export function assertClassAExecution(input: Pins & {
  leaseToken: unknown; cwd: string; worktreeRoot: string; egressMode?: "none" | "read-only" | "read-write";
  gitAllowProtocol?: string; writeCredentialsPresent?: boolean; now?: number;
}): LeaseToken {
  try {
    const lease = verifyLeaseToken(input.leaseToken, { ...input, expectedRole: "execution" });
    const path = relative(realpathSync(input.worktreeRoot), realpathSync(input.cwd));
    if (lease.effectClass === "A" && input.expectedAnchorPeerId === lease.anchorPeerId && input.expectedWorkerPeerId === lease.workerPeerId &&
        path.length > 0 && !isAbsolute(path) && path.split(sep)[0] !== ".." && input.gitAllowProtocol === "" &&
        (input.egressMode === "none" || input.egressMode === "read-only") &&
        (input.writeCredentialsPresent === undefined || input.writeCredentialsPresent === false)) return lease;
  } catch { /* Deny invalid tokens and unresolved paths without leaking local paths. */ }
  throw new MeshError("FORBIDDEN", "Class A isolation or lease verification failed.", 403);
}

const actionSchema = z.strictObject({
  kind: z.string().regex(/^[\w.-]{1,128}$/), target: z.string().trim().min(1).max(2048),
  approvedHeadSha: commitSchema, params: z.unknown().optional(),
});
export type ClassBAction = z.input<typeof actionSchema>;

export function computeClassBActionDigest(action: ClassBAction): string {
  const parsed = actionSchema.safeParse(action);
  if (!parsed.success) throw new MeshError("FORBIDDEN", "Invalid Class B action.", 403);
  const encoded = canonicalJson(parsed.data);
  if (Buffer.byteLength(encoded) > 700_000) {
    throw new MeshError("FORBIDDEN", "Invalid Class B action.", 403);
  }
  return createHash("sha256").update(encoded).digest("hex");
}

const intentSchema = z.strictObject({
  intentId: z.uuid(), goalId: z.uuid(), taskId: z.uuid(), attemptId: z.uuid(), epoch: z.int().positive(),
  approvedHeadSha: commitSchema, actionDigest: sha256Schema, kind: actionSchema.shape.kind,
  status: z.enum(["pending_reconciliation", "completed", "aborted"]), createdAt: z.int().nonnegative(),
  receiptId: z.uuid().optional(), completedAt: z.int().nonnegative().optional(),
});
const intentsSchema = z.array(intentSchema).max(4096);
export type ClassBIntent = z.infer<typeof intentSchema>;
export interface ClassBGuardOptions {
  dataDir: string;
  rpc: Pick<AnchorRpcClient, "verifyEpoch">;
  expectedAnchorPublicKey: string;
  expectedAnchorPeerId: string;
  workerPeerId: string;
  now?: () => number;
}

export class ClassBEffectGuard {
  private queue = Promise.resolve();
  private stopped = false;
  private constructor(private file: string, private intents: ClassBIntent[], private rpc: ClassBGuardOptions["rpc"],
    private pins: Pins, private now: () => number) {}

  static async open(options: ClassBGuardOptions) {
    const pins = {
      expectedAnchorPublicKey: publicKeySchema.parse(options.expectedAnchorPublicKey),
      expectedAnchorPeerId: anchorPeerIdSchema.parse(options.expectedAnchorPeerId),
      expectedWorkerPeerId: anchorPeerIdSchema.parse(options.workerPeerId),
    };
    const file = join(options.dataDir, "anchor-class-b-intents.json");
    const intents = await readOwnerFile(file, intentsSchema, 4 * 1024 * 1024) ?? [];
    return new ClassBEffectGuard(file, intents, options.rpc, pins, options.now ?? Date.now);
  }

  listIntents() { return structuredClone(this.intents); }

  stop() {
    this.stopped = true;
    return this.queue;
  }

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    if (this.stopped) return Promise.reject(new MeshError("UNREADY", "Class B guard stopped.", 503));
    const result = this.queue.then(fn);
    this.queue = result.then(() => {}, () => {});
    return result;
  }

  private async save(rows: ClassBIntent[]) {
    const next = intentsSchema.parse(rows);
    await writeOwnerFile(this.file, next);
    this.intents = next;
  }

  private async finish(intentId: string, status: "completed" | "aborted") {
    const row = this.intents.find(i => i.intentId === intentId);
    if (!row || row.status !== "pending_reconciliation") throw new MeshError("CONFLICT", "No pending intent.", 409);
    const closed = { ...row, status, ...(status === "completed" ? { receiptId: randomUUID(), completedAt: this.now() } : {}) };
    await this.save(this.intents.map(i => i.intentId === intentId ? closed : i));
  }

  /** Local operator decision after independently reconciling the external action. */
  markReconciled(intentId: string, status: "completed" | "aborted") {
    return this.enqueue(() => this.finish(intentId, z.enum(["completed", "aborted"]).parse(status)));
  }

  execute<R>(input: {
    leaseToken: unknown; action: ClassBAction; executeAction: (context: { actionDigest: string; epoch: number }) => Promise<R>;
  }): Promise<R> {
    return this.enqueue(async () => {
      const lease = verifyLeaseToken(input.leaseToken, { ...this.pins, expectedRole: "execution", now: this.now() });
      if (lease.effectClass !== "B") throw new MeshError("FORBIDDEN", "Class B lease required.", 403);
      const actionDigest = computeClassBActionDigest(input.action);
      const { kind, approvedHeadSha } = input.action;
      const { taskId, goalId, attemptId, epoch } = lease;
      if (this.intents.some(i => i.taskId === taskId && i.epoch === epoch &&
          (i.status === "pending_reconciliation" || (i.actionDigest === actionDigest && i.status === "completed")))) {
        throw new MeshError("CONFLICT", "Class B action is already completed or pending reconciliation; do not replay automatically.", 409);
      }
      const intentId = randomUUID();
      await this.save([...this.intents, { intentId, goalId, taskId, attemptId, epoch, approvedHeadSha, actionDigest,
        kind, status: "pending_reconciliation", createdAt: this.now() }]);
      try {
        const verified = await this.rpc.verifyEpoch({ leaseToken: lease, approvedHeadSha, actionDigest });
        if (verified.valid !== true || verified.epoch !== epoch || this.now() >= lease.expiresAt) {
          throw new MeshError("EPOCH_FENCED", "Class B lease was not confirmed.", 409);
        }
      } catch (error) {
        await this.finish(intentId, "aborted");
        throw error;
      }
      // Once invoked, even an exception or failed receipt write leaves a durable replay barrier.
      const result = await input.executeAction({ actionDigest, epoch });
      await this.finish(intentId, "completed");
      return result;
    });
  }
}
