import { createHash, randomUUID } from "node:crypto";
import type { AgentMeshClient } from "../client/discovery.js";
import { MeshError, TASK_BLOCKED } from "../client/errors.js";
import type { TaskCoordinator } from "../tasks/coordinator.js";
import type { MeshTaskRecord } from "../tasks/store.js";
import type { A2ARequest, A2AUpdate } from "./client.js";

export class A2AClient {
  readonly #shutdown = new AbortController();
  readonly #active = new Set<string>();

  constructor(private readonly client: AgentMeshClient, private readonly tasks: TaskCoordinator,
    private readonly policy: { unattended?: boolean } = {}) {}

  dispose() {
    this.#shutdown.abort();
  }

  async call(input: A2ARequest & { idempotencyKey?: string }, callerAgentId: string, workspaceId?: string | null) {
    const status = this.client.status();
    if (!status.ready || this.#shutdown.signal.aborted) throw new MeshError("UNREADY", "Check mesh readiness.");
    const hash = (values: unknown[]) => createHash("sha256").update(JSON.stringify(values)).digest("hex");
    const requestDigest = hash([workspaceId, input.peerId, input.serviceName, input.projectId, input.prompt]);
    const dispatchKey = input.idempotencyKey && hash(["a2a", status.localPeerId, callerAgentId, input.idempotencyKey]);
    const prior = this.tasks.store.list().find(r => (dispatchKey && r.dispatchKey === dispatchKey) ||
      (!input.idempotencyKey && r.protocol === "a2a" && r.direction === "outbound" &&
       r.callerPeerId === status.localPeerId && r.callerAgentId === callerAgentId && r.requestDigest === requestDigest &&
       r.state === "submitted" && !r.remoteTaskId));
    if (prior) {
      if (prior.requestDigest !== requestDigest) throw new MeshError("CONFLICT", "A2A operation already bound to different work.");
      if (!prior.remoteTaskId && prior.state === "failed")
        throw new MeshError("FORBIDDEN", "A2A access was denied. Review the grant before starting a new operation.", 403);
      if (!prior.remoteTaskId) throw new MeshError("UNREADY", "Launch unconfirmed. Check the original A2A task " + prior.meshTaskId + " before resubmitting.");
      return { meshTaskId: prior.meshTaskId, peerId: prior.calleePeerId, protocol: "a2a", remoteTaskId: prior.remoteTaskId };
    }
    const meshTaskId = randomUUID();
    const now = new Date().toISOString();
    const row: MeshTaskRecord = {
      meshTaskId, ...(dispatchKey && { dispatchKey }), requestDigest, direction: "outbound", protocol: "a2a", projectId: input.projectId ?? input.serviceName,
      callerPeerId: status.localPeerId, callerAgentId, calleePeerId: input.peerId, calleeServiceName: input.serviceName,
      ...(workspaceId ? { localWorkspaceId: workspaceId } : {}),
      state: "submitted", lastSeq: 0, createdAt: now, updatedAt: now,
    };
    // Only the sender knows the operation before the first frame. A third party may
    // allocate its own task ID, so never invent a remote ID or resend on a timeout.
    let submitted = false;
    const updates = this.client.delegateA2A({ ...input, messageId: meshTaskId, beforeSubmit: async () => {
      if (submitted) return;
      // Discovery and credential setup have no launch effect. Commit before the first POST.
      await this.tasks.store.put(row);
      submitted = true;
    } }, this.#shutdown.signal);
    try {
      const initial = await updates.next();
      if (initial.done) throw new MeshError("INVALID_RESPONSE", "Expected a remote A2A task or message.");
      row.remoteTaskId = initial.value.remoteTaskId;
      await this.tasks.store.put(row);
      await this.#record(row, initial.value);
    } catch (error) {
      await updates.return();
      if (submitted && !row.remoteTaskId) {
        const refused = error instanceof MeshError && (error.status === 401 || error.status === 403);
        await this.tasks.store.put({ ...row, state: refused ? "failed" : "submitted",
          stale: !refused, lastSummary: refused ? "A2A access denied." : "Launch unconfirmed. Check the original worker before retrying." });
      }
      throw error;
    }
    if (row.state === "failed") await updates.return();
    else void this.#watch(row, updates);
    return { meshTaskId, peerId: input.peerId, protocol: "a2a", remoteTaskId: row.remoteTaskId };
  }

  async #record(row: MeshTaskRecord, update: A2AUpdate) {
    const request = update.pendingPermission;
    if (this.policy.unattended && update.state === "input_required" && request && typeof request === "object" &&
        "kind" in request && request.kind === "tool" && "permissionId" in request && typeof request.permissionId === "string") {
      const reason = TASK_BLOCKED + ". The executor requested interactive tool approval.";
      const reply = this.client.delegateA2A({
        taskId: update.remoteTaskId, peerId: row.calleePeerId, serviceName: row.calleeServiceName,
        permissionId: request.permissionId, decision: "deny", reason,
      }, this.#shutdown.signal);
      const delivered = await reply.next().then(result => !result.done, () => false);
      await reply.return().catch(() => undefined);
      update = { remoteTaskId: update.remoteTaskId, state: "failed",
        lastSummary: delivered ? reason : reason + " Remote denial unconfirmed." };
    }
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
          if (row.state === "failed") return;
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
