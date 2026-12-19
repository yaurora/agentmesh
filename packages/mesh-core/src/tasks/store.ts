import { PendingEffects } from "./pending-effects.js";
import { briefNotes } from "./brief.js";
import { MeshError } from "../client/errors.js";
import { WorkRegistry, workClaim, type WorkClaim } from "../delivery/coordination.js";
import { AdmissionBook } from "../delivery/admission.js";
import { checkpointInfo, verifySavedCoverage, type CheckpointInfo } from "./recovery.js";
import { RunBook, relayedSchema, type Relayed, assignmentSchema, progressSchema, teamId, type Assignment, type Progress } from "./runs.js";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { object } from "../mcp/inspection.js";
import { z } from "zod";

const launchRequest = z.strictObject({
  provider: teamId, model: z.string().regex(/^[\w.:/-]{1,256}$/),
});

export interface PendingPermission {
  permissionId: string;
  kind: "tool" | "plan" | "question" | "mode" | "other";
  toolName: string;
  title?: string;
  description?: string;
}
export interface GitStatus { branch?: string; headSha?: string; dirty?: boolean; diffStat?: string }

export const states = ["submitted", "working", "input_required", "completed", "failed", "canceled"] as const;
export interface MeshTaskRecord {
  meshTaskId: string;
  direction: "inbound" | "outbound";
  protocol: "mcp" | "a2a";
  projectId: string;
  callerPeerId: string;
  callerAgentId?: string;
  callerServiceName?: string;
  calleePeerId: string;
  calleeServiceName: string;
  localAgentId?: string;
  localWorkspaceId?: string;
  remoteAgentId?: string;
  remoteWorkspaceId?: string;
  remoteTaskId?: string;
  state: typeof states[number];
  checkpoint?: CheckpointInfo;
  acceptedOutputDigest?: string;
  checkpointPending?: boolean;
  checkpointIssue?: "denied" | "unavailable";
  brief?: NonNullable<Progress["brief"]>;
  retired?: boolean;
  lateResult?: { seq: number; summary: string };
  stopReported?: boolean;
  scheduledBase?: string;
  requestedProvider?: string;
  launchRequest?: z.output<typeof launchRequest>;
  workAuthority?: string;
  workDrift?: boolean;
  waitingForCoordinator?: boolean;
  workBlocked?: boolean;
  requestDigest?: string;
  scopeDigest?: string;
  worktreeDigest?: string;
  dispatchKey?: string;
  work?: WorkClaim;
  workVersion?: string;
  spawnClaimed?: boolean;
  wakeupUnconfirmed?: boolean;
  assignment?: Assignment;
  confirmedProvider?: string;
  progress?: Progress;
  relayed?: Relayed;
  stale?: boolean;
  lastSeq: number;
  lastSummary?: string;
  pendingPermission?: PendingPermission;
  git?: GitStatus;
  createdAt: string;
  updatedAt: string;
}

function text(value: unknown) {
  return typeof value === "string" && !!value.trim() && !value.includes("\0") && value.length <= 256;
}

function optionalText(value: unknown, max: number) {
  return value === undefined || (typeof value === "string" && value.length <= max);
}

function validPermission(value: unknown) {
  return object(value) && text(value.permissionId) && text(value.toolName) &&
    typeof value.kind === "string" && ["tool", "plan", "question", "mode", "other"].includes(value.kind) &&
    optionalText(value.title, 500) && optionalText(value.description, 4000);
}

function validGit(value: unknown) {
  return object(value) && optionalText(value.branch, 256) && optionalText(value.diffStat, 240) &&
    (value.headSha === undefined || (typeof value.headSha === "string" && /^[a-f0-9]{7,64}$/.test(value.headSha))) &&
    (value.dirty === undefined || typeof value.dirty === "boolean");
}

function valid(row: unknown): row is MeshTaskRecord {
  return object(row) && ["meshTaskId", "projectId", "callerPeerId", "calleePeerId", "calleeServiceName",
    "updatedAt", "createdAt"].every(key => text(row[key])) &&
    ["callerAgentId", "localAgentId", "remoteAgentId", "localWorkspaceId", "remoteWorkspaceId", "callerServiceName"]
      .every(key => {
        const id = row[key];
        return id === undefined || (typeof id === "string" && /^[\w][\w.-]{0,255}$/.test(id));
      }) &&
    (row.remoteTaskId === undefined || text(row.remoteTaskId)) && optionalText(row.lastSummary, 16000) &&
    (row.scheduledBase === undefined || (typeof row.scheduledBase === "string" && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(row.scheduledBase))) &&
    (row.requestedProvider === undefined || teamId.safeParse(row.requestedProvider).success) &&
    (row.launchRequest === undefined || (row.direction === "inbound" && launchRequest.safeParse(row.launchRequest).success)) &&
    (row.workAuthority === undefined || teamId.safeParse(row.workAuthority).success) &&
    (row.workDrift === undefined || typeof row.workDrift === "boolean") &&
    (row.waitingForCoordinator === undefined || typeof row.waitingForCoordinator === "boolean") &&
    (row.workBlocked === undefined || typeof row.workBlocked === "boolean") &&
    (row.scopeDigest === undefined || (typeof row.scopeDigest === "string" && /^[a-f0-9]{64}$/.test(row.scopeDigest))) &&
    (row.worktreeDigest === undefined || (typeof row.worktreeDigest === "string" && /^[a-f0-9]{64}$/.test(row.worktreeDigest))) &&
    (row.dispatchKey === undefined || (typeof row.dispatchKey === "string" && /^[a-f0-9]{64}$/.test(row.dispatchKey))) &&
    (row.requestDigest === undefined || (typeof row.requestDigest === "string" && /^[a-f0-9]{64}$/.test(row.requestDigest))) &&
    (row.work === undefined ? row.workVersion === undefined : workClaim.safeParse(row.work).success && teamId.safeParse(row.workVersion).success) &&
    (row.wakeupUnconfirmed === undefined || typeof row.wakeupUnconfirmed === "boolean") &&
    (row.spawnClaimed === undefined || typeof row.spawnClaimed === "boolean") &&
    (row.stopReported === undefined || typeof row.stopReported === "boolean") &&
    (row.retired === undefined || typeof row.retired === "boolean") &&
    (row.lateResult === undefined || (row.retired === true && object(row.lateResult) &&
      typeof row.lateResult.seq === "number" && Number.isSafeInteger(row.lateResult.seq) &&
      row.lateResult.seq > 0 && text(row.lateResult.summary))) &&
    (row.brief === undefined || (row.direction === "inbound" && briefNotes.safeParse(row.brief).success)) &&
    (row.acceptedOutputDigest === undefined || (row.direction === "outbound" && typeof row.acceptedOutputDigest === "string" &&
      /^[a-f0-9]{64}$/.test(row.acceptedOutputDigest))) &&
    (row.checkpointIssue === undefined || row.checkpointIssue === "denied" || row.checkpointIssue === "unavailable") &&
    (row.checkpointPending === undefined || typeof row.checkpointPending === "boolean") &&
    (row.checkpoint === undefined || checkpointInfo.safeParse(row.checkpoint).success) &&
    (row.assignment === undefined || assignmentSchema.safeParse(row.assignment).success) &&
    (row.stale === undefined || typeof row.stale === "boolean") &&
    (row.relayed === undefined || relayedSchema.safeParse(row.relayed).success) &&
    (row.progress === undefined || progressSchema.safeParse(row.progress).success) &&
    (row.confirmedProvider === undefined || teamId.safeParse(row.confirmedProvider).success) &&
    (row.pendingPermission === undefined || (row.state === "input_required" && validPermission(row.pendingPermission))) &&
    (row.git === undefined || validGit(row.git)) &&
    (row.direction === "outbound" || row.direction === "inbound") &&
    (row.protocol === "mcp" || row.protocol === "a2a") && states.some(state => row.state === state) &&
    typeof row.lastSeq === "number" && Number.isSafeInteger(row.lastSeq) && row.lastSeq >= 0;
}

// One writer per plugin. Publish the new snapshot only after the atomic rename.
export class MeshTaskStore {
  readonly #records = new Map<string, MeshTaskRecord>();
  readonly #listeners = new Set<(record: MeshTaskRecord, previousSeq?: number) => void>();
  #writes = Promise.resolve();

  private constructor(readonly directory: string, readonly runs: RunBook, readonly admission: AdmissionBook, readonly registry: WorkRegistry, readonly effects: PendingEffects) {}
  private get path() { return join(this.directory, "tasks.json"); }

  static async open(dir: string) {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const store = new MeshTaskStore(dir, await RunBook.open(dir), await AdmissionBook.open(dir), await WorkRegistry.open(dir), await PendingEffects.open(dir));
    const json = await readFile(store.path, "utf8").catch(error => {
      if (error.code === "ENOENT") return "[]";
      throw error;
    });
    const rows: unknown = JSON.parse(json);
    // Records saved before ADR-0010 carry a retired gateway flag.
    if (Array.isArray(rows)) for (const row of rows) if (object(row) && object(row.launchRequest)) delete row.launchRequest.gateway;
    if (!Array.isArray(rows) || !rows.every(valid)) throw new Error("Invalid mesh task store.");
    for (const row of rows) {
      await verifySavedCoverage(store, row);
      store.#records.set(row.meshTaskId, row);
    }
    return store;
  }

  list() { return structuredClone([...this.#records.values()]); }
  get(id: string) { return structuredClone(this.#records.get(id)); }
  subscribe(listener: (record: MeshTaskRecord, previousSeq?: number) => void) {
    this.#listeners.add(listener);
    return () => { this.#listeners.delete(listener); };
  }

  put(record: MeshTaskRecord) { return this.write(record); }
  async bindTask(id: string, assignment: Assignment) {
    const row = this.get(id);
    if (!row || row.direction !== "outbound" || row.protocol !== "a2a") throw new MeshError("FORBIDDEN", "Select an outbound A2A task.");
    await this.write(row, undefined, assignmentSchema.parse(assignment));
  }

  replaceAttempt(previous: MeshTaskRecord, next: MeshTaskRecord) {
    return this.write(next, previous);
  }

  private write(record: MeshTaskRecord, previous?: MeshTaskRecord, bind?: Assignment) {
    const row = structuredClone(record);
    const write = this.#writes.then(async () => {
      const original = this.#records.get(row.meshTaskId);
      if (!original && !previous && !row.assignment && row.direction === "outbound" && !row.dispatchKey &&
          row.requestDigest && [...this.#records.values()].some(r => r.protocol === row.protocol && r.direction === "outbound" &&
            r.callerPeerId === row.callerPeerId && r.callerAgentId === row.callerAgentId &&
            r.calleeServiceName === row.calleeServiceName && r.requestDigest === row.requestDigest && r.state === "submitted" && !r.remoteTaskId))
        throw new MeshError("UNREADY", "Launch unconfirmed. Check the original task.");
      if (!original && row.dispatchKey && [...this.#records.values()].some(r => r.dispatchKey === row.dispatchKey))
        throw new MeshError("CONFLICT", "Submission already recorded. Reconcile the original task before retrying.", 409);
      if (bind) {
        if (!original || original.assignment) throw new MeshError("FORBIDDEN", "Task is already assigned.");
        Object.assign(row, structuredClone(original), { assignment: bind });
      } else if (original?.assignment) row.assignment = original.assignment;
      if (original?.retired && !row.retired) throw new MeshError("FORBIDDEN", "Attempt is retired.");
      if (row.direction === "outbound" && row.assignment && !previous && !original?.assignment &&
          [...this.#records.values()].some(r => r.direction === "outbound" &&
            r.assignment?.runId === row.assignment!.runId && r.assignment.taskId === row.assignment!.taskId))
        throw new MeshError("FORBIDDEN", "The task already has an attempt.");
      if (!valid(row)) throw new Error("Invalid mesh task record.");
      const records = new Map(this.#records).set(row.meshTaskId, row);
      if (previous) {
        const current = this.#records.get(previous.meshTaskId);
        if (!current || current.retired || current.lastSeq !== previous.lastSeq ||
            current.remoteAgentId !== previous.remoteAgentId || current.checkpoint?.digest !== previous.checkpoint?.digest ||
            current.state !== previous.state || !(current.state === "failed" || (current.stale && current.state === "working")) ||
            this.#records.has(row.meshTaskId)) throw new Error("Attempt changed.");
        records.set(current.meshTaskId, { ...current, state: "failed", retired: true });
      }
      const tmp = this.path + "." + randomUUID();
      try {
        await writeFile(tmp, JSON.stringify([...records.values()]), { flag: "wx", mode: 0o600 });
        await rename(tmp, this.path);
      } catch (error) {
        await rm(tmp, { force: true });
        throw error;
      }
      const previousSeq = this.#records.get(row.meshTaskId)?.lastSeq;
      if (previous) this.#records.set(previous.meshTaskId, records.get(previous.meshTaskId)!);
      this.#records.set(row.meshTaskId, row);
      for (const listener of this.#listeners) listener(structuredClone(row), previousSeq);
    });
    this.#writes = write.catch(() => {});
    return write;
  }
}
