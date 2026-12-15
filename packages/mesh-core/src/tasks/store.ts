import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { object } from "../mcp/inspection.js";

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

  private constructor(private readonly path: string) {}

  static async open(dir: string) {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const store = new MeshTaskStore(join(dir, "tasks.json"));
    const json = await readFile(store.path, "utf8").catch(error => {
      if (error.code === "ENOENT") return "[]";
      throw error;
    });
    const rows: unknown = JSON.parse(json);
    if (!Array.isArray(rows) || !rows.every(valid)) throw new Error("Invalid mesh task store.");
    for (const row of rows) store.#records.set(row.meshTaskId, row);
    return store;
  }

  list() { return structuredClone([...this.#records.values()]); }
  get(id: string) { return structuredClone(this.#records.get(id)); }
  subscribe(listener: (record: MeshTaskRecord, previousSeq?: number) => void) {
    this.#listeners.add(listener);
    return () => { this.#listeners.delete(listener); };
  }

  put(record: MeshTaskRecord) {
    const row = structuredClone(record);
    const write = this.#writes.then(async () => {
      if (!valid(row)) throw new Error("Invalid mesh task record.");
      const records = new Map(this.#records).set(row.meshTaskId, row);
      const tmp = this.path + "." + randomUUID();
      try {
        await writeFile(tmp, JSON.stringify([...records.values()]), { flag: "wx", mode: 0o600 });
        await rename(tmp, this.path);
      } catch (error) {
        await rm(tmp, { force: true });
        throw error;
      }
      const previousSeq = this.#records.get(row.meshTaskId)?.lastSeq;
      this.#records.set(row.meshTaskId, row);
      for (const listener of this.#listeners) listener(structuredClone(row), previousSeq);
    });
    this.#writes = write.catch(() => {});
    return write;
  }
}
