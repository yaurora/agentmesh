import { randomUUID } from "node:crypto";
import type { AgentMeshClient } from "../client/discovery.js";
import { MeshError } from "../client/errors.js";
import type { TaskCoordinator } from "../tasks/coordinator.js";
import type { MeshTaskRecord } from "../tasks/store.js";
import type { A2ARequest, A2AUpdate } from "./client.js";

export class A2AClient {
  readonly #shutdown = new AbortController();
  readonly #active = new Set<string>();

  constructor(private readonly client: AgentMeshClient, private readonly tasks: TaskCoordinator) {}

  dispose() {
    this.#shutdown.abort();
  }

  async call(input: A2ARequest, callerAgentId: string, workspaceId?: string | null) {
    const status = this.client.status();
    if (!status.ready || this.#shutdown.signal.aborted) throw new MeshError("UNREADY", "Check mesh readiness.");
    const updates = this.client.delegateA2A(input, this.#shutdown.signal);
    const initial = await updates.next();
    if (initial.done) throw new MeshError("INVALID_RESPONSE", "Expected a remote A2A task or message.");
    const meshTaskId = randomUUID();
    const { remoteTaskId } = initial.value;
    const now = new Date().toISOString();
    const row: MeshTaskRecord = {
      meshTaskId, direction: "outbound", protocol: "a2a", projectId: input.projectId ?? input.serviceName,
      callerPeerId: status.localPeerId, callerAgentId, calleePeerId: input.peerId, calleeServiceName: input.serviceName,
      ...(workspaceId ? { localWorkspaceId: workspaceId } : {}), remoteTaskId,
      state: "submitted", lastSeq: 0, createdAt: now, updatedAt: now,
    };
    try {
      await this.tasks.store.put(row);
      await this.#record(row, initial.value);
    } catch (error) {
      await updates.return();
      throw error;
    }
    void this.#watch(row, updates);
    return { meshTaskId, peerId: input.peerId, protocol: "a2a", remoteTaskId };
  }

  async #record(row: MeshTaskRecord, update: A2AUpdate) {
    await this.tasks.callback(row.calleePeerId, {
      ...update, meshTaskId: row.meshTaskId, seq: ++row.lastSeq,
      lastSummary: update.lastSummary || "A2A task " + update.state,
    });
    row.state = update.state;
  }

  async #watch(row: MeshTaskRecord, updates: AsyncGenerator<A2AUpdate>) {
    this.#active.add(row.meshTaskId);
    try {
      for await (const update of updates) {
        if (this.tasks.store.get(row.meshTaskId)?.state === "canceled") return;
        if (update.state !== row.state || update.lastSummary || update.state === "input_required") {
          await this.#record(row, update);
        }
      }
    } catch (error) {
      if (this.#shutdown.signal.aborted || this.tasks.store.get(row.meshTaskId)?.state === "canceled") return;
      if (error instanceof MeshError && (error.code === "UNREACHABLE" || error.code === "UNREADY" ||
          error.status === 502 || error.status === 503 || error.status === 504)) return;
      await this.#record(row, { state: "failed", remoteTaskId: row.remoteTaskId!, lastSummary: "Check remote A2A access and task status." })
        .catch(() => { /* Leave the durable record pending for reconciliation. */ });
    } finally {
      this.#active.delete(row.meshTaskId);
    }
  }

  async cancel(meshTaskId: string) {
    const row = this.tasks.store.get(meshTaskId);
    const status = this.client.status();
    if (!status.ready || !row || row.protocol !== "a2a" || row.direction !== "outbound" || !row.remoteTaskId ||
        row.callerPeerId !== status.localPeerId || !["working", "input_required"].includes(row.state)) {
      throw new MeshError("FORBIDDEN", "Check the active A2A task and caller identity.", 403);
    }
    const updates = this.client.delegateA2A({
      taskId: row.remoteTaskId, peerId: row.calleePeerId, serviceName: row.calleeServiceName, cancel: true,
    }, this.#shutdown.signal);
    for await (const update of updates) await this.#record(row, update);
  }

  async respondPermission(input: { meshTaskId: string; permissionId: string; decision: "allow" | "deny"; reason?: string | undefined }) {
    const row = this.tasks.store.get(input.meshTaskId);
    const status = this.client.status();
    if (!status.ready || !row || row.protocol !== "a2a" || row.direction !== "outbound" || !row.remoteTaskId ||
        row.callerPeerId !== status.localPeerId || row.state !== "input_required" ||
        row.pendingPermission?.permissionId !== input.permissionId) {
      throw new MeshError("FORBIDDEN", "Check the pending A2A permission and caller identity.", 403);
    }
    const updates = this.client.delegateA2A({
      taskId: row.remoteTaskId, peerId: row.calleePeerId, serviceName: row.calleeServiceName,
      permissionId: input.permissionId, decision: input.decision, ...(input.reason ? { reason: input.reason } : {}),
    }, this.#shutdown.signal);
    const first = await updates.next();
    if (first.done) throw new MeshError("INVALID_RESPONSE", "Expected an A2A permission result.");
    await this.#record(row, first.value);
    void this.#watch(row, updates);
  }

  reconcile() {
    const status = this.client.status();
    if (!status.ready || this.#shutdown.signal.aborted) return;
    for (const row of this.tasks.store.list()) {
      if (row.protocol !== "a2a" || row.direction !== "outbound" || row.callerPeerId !== status.localPeerId ||
          !row.remoteTaskId || !["working", "submitted", "input_required"].includes(row.state) || this.#active.has(row.meshTaskId)) continue;
      void this.#watch(row, this.client.delegateA2A({
        peerId: row.calleePeerId, serviceName: row.calleeServiceName, taskId: row.remoteTaskId,
      }, this.#shutdown.signal));
    }
  }
}
