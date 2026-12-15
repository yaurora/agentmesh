import { audit } from "./audit.js";
import { createHash, randomUUID } from "node:crypto";
import type { HostRuntimeAdapter, HostWorkspace } from "../adapter/host-runtime.js";
import type { AgentMeshClient } from "../client/discovery.js";
import { invalidResponse, MeshError } from "../client/errors.js";
import { object } from "../mcp/inspection.js";
import { MeshTaskStore, states, type MeshTaskRecord, type GitStatus, type PendingPermission } from "./store.js";

export interface Worktree {
  action: "branch-off" | "checkout";
  branchName?: string;
  baseBranch?: string;
  refName?: string;
  checkoutSource?: { kind: "change_request"; forge: string; number: number };
}

export interface SpawnRequest {
  peerId: string;
  serviceName?: string;
  projectId: string;
  workspaceId?: string;
  createWorktree?: Worktree;
  title: string;
  prompt: string;
  idempotencyKey?: string;
}

export interface TaskHost extends HostRuntimeAdapter {
  respondPermission(agentId: string, permissionId: string, decision: "allow" | "deny", reason?: string): Promise<void>;
  sendPrompt(agentId: string, prompt: string, behavior: "queue" | "steer" | "interrupt"): Promise<void>;
  getAgentStatus(agentId: string): Promise<{ state: "running" | "idle" | "closed" | "failed"; git?: GitStatus; summary?: string }>;
  getAgentActivity(agentId: string, limit: number): Promise<{ entries: unknown[] }>;
  cancelAgent(agentId: string, options: { archive: boolean }): Promise<void>;
  deliverWakeup(agentId: string, summary: string): Promise<void>;
  createWorkspace(request: Worktree & { projectId: string }): Promise<HostWorkspace>;
  spawnAgent(request: { workspaceId: string; title: string; prompt: string; idempotencyKey: string }): Promise<{ agentId: string; workspaceId: string }>;
}

interface Config {
  store: MeshTaskStore;
  host: TaskHost;
  client: AgentMeshClient;
  allowedProjectIds: readonly string[];
  serviceName: string;
}

function denied(): never {
  throw new MeshError("FORBIDDEN", "Check the authenticated peer, task and project allowlist.", 403);
}

function text(value: unknown, max = 256): string {
  if (typeof value !== "string" || !value.trim() || value.length > max || value.includes("\0")) denied();
  return value;
}

function identifier(value: unknown) {
  const id = text(value);
  if (!/^[\w-][\w.-]*$/.test(id)) denied();
  return id;
}

function permission(value: unknown): PendingPermission {
  if (!object(value)) denied();
  const { kind } = value;
  if (kind !== "tool" && kind !== "plan" && kind !== "question" && kind !== "mode" && kind !== "other") denied();
  return {
    permissionId: text(value.permissionId), kind, toolName: text(value.toolName),
    ...(typeof value.title === "string" ? { title: value.title.slice(0, 500) } : {}),
    ...(typeof value.description === "string" ? { description: value.description.slice(0, 4000) } : {}),
  };
}

function updateGit(row: MeshTaskRecord, value: unknown) {
  if (!object(value)) return false;
  const { branch, headSha, dirty, diffStat } = value;
  const git: GitStatus = {
    ...(typeof branch === "string" ? { branch: branch.slice(0, 256) } : {}),
    ...(typeof headSha === "string" && /^[a-f0-9]{7,64}$/.test(headSha) ? { headSha } : {}),
    ...(typeof dirty === "boolean" ? { dirty } : {}),
    ...(typeof diffStat === "string" ? { diffStat: diffStat.slice(0, 240) } : {}),
  };
  if (!Object.keys(git).length || JSON.stringify(git) === JSON.stringify(row.git)) return false;
  row.git = git;
  return true;
}

function worktree(value: unknown): Worktree {
  if (!object(value) || !["branch-off", "checkout"].includes(String(value.action))) denied();
  const input: Worktree = { action: value.action === "checkout" ? "checkout" : "branch-off" };
  for (const key of ["branchName", "baseBranch", "refName"] as const) {
    if (value[key] === undefined) continue;
    const ref = text(value[key]);
    if (/^[-/]|\.\.|[\\\s:~^?*\[]/.test(ref)) denied();
    input[key] = ref;
  }
  if (value.checkoutSource !== undefined) {
    const source = value.checkoutSource;
    if (!object(source) || source.kind !== "change_request" || typeof source.number !== "number" ||
        !Number.isSafeInteger(source.number) || source.number <= 0 || source.projectPath !== undefined) denied();
    input.checkoutSource = { kind: "change_request", forge: identifier(source.forge), number: source.number };
  }
  if ("cwd" in value || "projectPath" in value || "projectId" in value) denied();
  return input;
}

function handle(row: MeshTaskRecord) {
  if (!row.remoteAgentId || !row.remoteWorkspaceId) invalidResponse();
  return {
    meshTaskId: row.meshTaskId, peerId: row.calleePeerId, protocol: "mcp" as const,
    remoteTaskId: row.meshTaskId, remoteAgentId: row.remoteAgentId, remoteWorkspaceId: row.remoteWorkspaceId,
  };
}

export const taskTools = ["mesh_create_workspace", "mesh_spawn_agent", "mesh_deliver_callback",
  "mesh_send_prompt", "mesh_get_task_status", "mesh_get_task_activity", "mesh_cancel_agent", "mesh_respond_permission"];

export class TaskCoordinator {
  readonly store: MeshTaskStore;
  readonly #locks = new Map<string, Promise<unknown>>();
  #stopped = false;

  constructor(private readonly config: Config) {
    this.store = config.store;
  }

  #timer?: NodeJS.Timeout;
  start(reconcileA2A: () => void) {
    if (this.#timer) return;
    const poll = async () => {
      reconcileA2A();
      await this.reconcile();
      if (!this.#stopped) this.#timer = setTimeout(poll, 30_000).unref();
    };
    this.#timer = setTimeout(poll, 1000).unref();
  }

  stop() { this.#stopped = true; clearTimeout(this.#timer); }

  async #exclusive<T>(id: string, action: () => Promise<T>): Promise<T> {
    const pending = (this.#locks.get(id) ?? Promise.resolve()).catch(() => {}).then(action);
    this.#locks.set(id, pending);
    try {
      return await pending;
    } finally {
      if (this.#locks.get(id) === pending) this.#locks.delete(id);
    }
  }

  #local() {
    const status = this.config.client.status();
    if (!status.ready || this.#stopped) throw new MeshError("UNREADY", "Check mesh readiness.");
    return status.localPeerId;
  }

  async spawn(callerAgentId: string, request: SpawnRequest, localWorkspaceId?: string | null) {
    const callerPeerId = this.#local();
    const calleePeerId = identifier(request.peerId);
    const calleeServiceName = identifier(request.serviceName ?? "paseo");
    const projectId = identifier(request.projectId);
    const key = request.idempotencyKey;
    const meshTaskId = key ? createHash("sha256").update(JSON.stringify([
      callerPeerId, callerAgentId, calleePeerId, calleeServiceName, projectId, key,
    ])).digest("hex") : randomUUID();
    return this.#exclusive(meshTaskId, async () => {
      const now = new Date().toISOString();
      const row: MeshTaskRecord = this.store.get(meshTaskId) ?? {
        meshTaskId, protocol: "mcp", direction: "outbound", projectId, callerPeerId, callerAgentId,
        callerServiceName: this.config.serviceName, calleePeerId, calleeServiceName, state: "submitted",
        lastSeq: 0, createdAt: now, updatedAt: now, ...(localWorkspaceId ? { localWorkspaceId } : {}),
      };
      if (row.direction !== "outbound" || row.callerAgentId !== callerAgentId) denied();
      if (row.remoteAgentId) return handle(row);
      row.state = "submitted";
      await this.store.put(row);
      const args = { meshTaskId, projectId, callerServiceName: this.config.serviceName };
      const call = async (tool: string, input: object) => {
        let spawnDispatched = false;
        try {
          return await this.config.client.callMcp(calleePeerId, calleeServiceName, tool, { ...args, ...input }, () => {
            spawnDispatched = tool === "mesh_spawn_agent";
          });
        } catch (error) {
          // A lost reply after dispatch may still correspond to a running agent.
          if (!spawnDispatched || (error instanceof MeshError &&
              (error.status === 401 || error.status === 403 || error.code === "SPAWN_REJECTED"))) {
            await this.store.put({ ...row, state: "failed", updatedAt: new Date().toISOString() });
          }
          throw error;
        }
      };
      const workspace = request.createWorktree
        ? await call("mesh_create_workspace", { createWorktree: request.createWorktree })
        : { localWorkspaceId: request.workspaceId };
      const remote = await call("mesh_spawn_agent", {
        workspaceId: workspace.localWorkspaceId, title: request.title, prompt: request.prompt,
      });
      if (remote.meshTaskId !== meshTaskId || remote.calleePeerId !== calleePeerId) invalidResponse();
      row.remoteAgentId = identifier(remote.localAgentId);
      row.remoteWorkspaceId = identifier(remote.localWorkspaceId);
      row.remoteTaskId = meshTaskId;
      row.state = "working";
      await this.store.put(row);
      return handle(row);
    });
  }

  #outbound(id: string) {
    const row = this.store.get(id);
    if (!row || row.direction !== "outbound" || row.callerPeerId !== this.#local() || row.protocol !== "mcp") denied();
    return row;
  }

  async #remote(id: string, tool: string, args = {}) {
    const row = this.#outbound(id);
    return this.config.client.callMcp(row.calleePeerId, row.calleeServiceName, tool, { meshTaskId: id, ...args });
  }

  async #sync(id: string, tool: string, args = {}) {
    const row = this.#outbound(id);
    const data = await this.#remote(id, tool, args);
    if (data.meshTaskId !== id || data.calleePeerId !== row.calleePeerId) invalidResponse();
    await this.callback(row.calleePeerId, { ...data, seq: data.lastSeq });
    return this.#outbound(id);
  }

  send(id: string, prompt: string, behavior: "queue" | "steer" | "interrupt") {
    return this.#sync(id, "mesh_send_prompt", { prompt, behavior });
  }

  cancel(id: string, archive = false) {
    return this.#sync(id, "mesh_cancel_agent", { archive });
  }

  async status(id: string) {
    const task = await this.#sync(id, "mesh_get_task_status");
    const { entries } = await this.#remote(id, "mesh_get_task_activity");
    if (!Array.isArray(entries)) invalidResponse();
    return { task, entries };
  }

  async #refresh(row: MeshTaskRecord) {
    if (!row.localAgentId || !["working", "input_required"].includes(row.state)) return row;
    const snapshot = await this.config.host.getAgentStatus(row.localAgentId);
    const gitChanged = updateGit(row, snapshot.git);
    if (snapshot.state === "closed" || snapshot.state === "failed") {
      return this.#transition(row, "failed", "Remote agent is no longer running.");
    }
    if (snapshot.state === "idle" && snapshot.summary) return this.#transition(row, "completed", snapshot.summary);
    if (gitChanged) await this.store.put(row);
    return row;
  }

  async reconcile() {
    const status = this.config.client.status();
    if (!status.ready) return;
    for (const row of this.store.list()) {
      if (this.#stopped) return;
      if (!["working", "input_required", "submitted"].includes(row.state)) continue;
      try {
        if (row.direction === "outbound" && row.protocol === "mcp") {
          await this.#sync(row.meshTaskId, "mesh_get_task_status");
        } else if (row.direction === "inbound" && row.calleePeerId === status.localPeerId && this.config.allowedProjectIds.includes(row.projectId)) {
          await this.#exclusive(row.meshTaskId, () => this.#refresh(this.store.get(row.meshTaskId)!));
        }
      } catch {
        // Connectivity errors leave the durable record intact for the next bounded poll.
      }
    }
  }

  async permission(agentId: string, request: PendingPermission) {
    const task = this.inbound(agentId);
    if (!task) return;
    await this.#exclusive(task.meshTaskId, async () => {
      const row = this.store.get(task.meshTaskId)!;
      if (!["working", "input_required"].includes(row.state) || row.pendingPermission?.permissionId === request.permissionId) return;
      row.pendingPermission = permission(request);
      await this.#transition(row, "input_required", "Permission requested: " + (request.title || request.toolName));
    });
  }

  async resolved(agentId: string, permissionId: string) {
    const task = this.inbound(agentId);
    if (!task) return;
    await this.#exclusive(task.meshTaskId, async () => {
      const row = this.store.get(task.meshTaskId)!;
      if (row.pendingPermission?.permissionId === permissionId) {
        audit(row, "permission.resolved");
        await this.#transition(row, "working", "Permission resolved.");
      }
    });
  }

  async respondPermission(input: { meshTaskId: string; permissionId: string; decision: "allow" | "deny"; reason?: string }) {
    const { meshTaskId, ...args } = input;
    if (this.#outbound(meshTaskId).pendingPermission?.permissionId !== input.permissionId) denied();
    return this.#sync(meshTaskId, "mesh_respond_permission", args);
  }

  async callback(peerId: string, update: unknown) {
    if (!object(update)) denied();
    const id = identifier(update.meshTaskId);
    await this.#exclusive(id, async () => {
      const row = this.store.get(id);
      if (!row || row.direction !== "outbound" || row.calleePeerId !== peerId || row.callerPeerId !== this.#local()) denied();
      const seq = update.seq;
      if (typeof seq !== "number" || !Number.isSafeInteger(seq) || seq < 0) denied();
      if (seq < row.lastSeq) return;
      const gitChanged = updateGit(row, update.git);
      if (seq === row.lastSeq) {
        if (gitChanged) await this.store.put(row);
        return;
      }
      const state = states.find(value => value === update.state);
      if (!state) denied();
      const summary = text(update.lastSummary ?? state, 16000);
      const pending = state === "input_required" && (row.protocol === "mcp" || update.pendingPermission)
        ? permission(update.pendingPermission) : undefined;
      // GetTask repeats the current input request without a remote sequence number.
      if (row.protocol === "a2a" && state === "input_required" && row.state === state &&
          pending?.permissionId === row.pendingPermission?.permissionId && summary === row.lastSummary) {
        if (gitChanged) await this.store.put(row);
        return;
      }
      if (pending) row.pendingPermission = pending;
      else delete row.pendingPermission;
      if (row.callerAgentId && ["completed", "failed", "canceled", "input_required"].includes(state)) {
        await this.config.host.deliverWakeup(row.callerAgentId, summary);
      }
      await this.store.put({ ...row, state, lastSeq: seq, lastSummary: summary, updatedAt: new Date().toISOString() });
    });
  }

  async #push(row: MeshTaskRecord) {
    if (row.protocol !== "mcp") return;
    for (const delay of [0, 200, 800, 3200]) {
      if (delay) await new Promise(resolve => setTimeout(resolve, delay).unref());
      const status = this.config.client.status();
      if (this.#stopped || !status.ready || row.calleePeerId !== status.localPeerId ||
          !this.config.allowedProjectIds.includes(row.projectId) || this.store.get(row.meshTaskId)?.lastSeq !== row.lastSeq) return;
      try {
        await this.config.client.callMcp(row.callerPeerId, row.callerServiceName!, "mesh_deliver_callback", {
          meshTaskId: row.meshTaskId, state: row.state, seq: row.lastSeq, lastSummary: row.lastSummary, pendingPermission: row.pendingPermission, git: row.git,
        });
        return;
      } catch (error) {
        if (error instanceof MeshError && (error.status === 401 || error.status === 403)) return;
      }
    }
  }

  async #transition(row: MeshTaskRecord, state: MeshTaskRecord["state"], lastSummary: string) {
    if (state !== "input_required") delete row.pendingPermission;
    const next = { ...row, state, lastSeq: row.lastSeq + 1, lastSummary: lastSummary.slice(0, 16000) || state, updatedAt: new Date().toISOString() };
    await this.store.put(next);
    void this.#push(next);
    return next;
  }

  inbound(agentId: string) {
    const status = this.config.client.status();
    if (!status.ready || this.#stopped) return;
    return this.store.list().find(row => row.direction === "inbound" && row.localAgentId === agentId &&
      row.calleePeerId === status.localPeerId && this.config.allowedProjectIds.includes(row.projectId));
  }

  async settle(agentId: string, state: "completed" | "failed" | "canceled", summary: string, git?: GitStatus) {
    const task = this.inbound(agentId);
    if (!task) return;
    await this.#exclusive(task.meshTaskId, async () => {
      const current = this.store.get(task.meshTaskId)!;
      if (!["working", "input_required"].includes(current.state)) return;
      updateGit(current, git);
      await this.#transition(current, state, summary);
    });
  }

  async receive(peerId: string, name: string, args: unknown, protocol: "mcp" | "a2a" = "mcp"): Promise<unknown> {
    if (!object(args) || "cwd" in args || "path" in args || "projectPath" in args) denied();
    const meshTaskId = identifier(args.meshTaskId);
    if (name === "mesh_deliver_callback") {
      if (this.store.get(meshTaskId)?.protocol !== "mcp") denied();
      await this.callback(peerId, args);
      return { ok: true };
    }
    const calleePeerId = this.#local();
    const callerPeerId = identifier(peerId);
    return this.#exclusive(meshTaskId, async () => {
      const row = this.store.get(meshTaskId);
      if (row && (row.direction !== "inbound" || row.callerPeerId !== callerPeerId ||
          row.protocol !== protocol || row.calleePeerId !== calleePeerId)) denied();
      const projectId = identifier(args.projectId ?? row?.projectId);
      if (!this.config.allowedProjectIds.includes(projectId) || (row && row.projectId !== projectId)) denied();
      if (!["mesh_spawn_agent", "mesh_create_workspace"].includes(name)) {
        if (!row?.localAgentId) denied();
        const { host } = this.config;
        if (name === "mesh_get_task_status") return this.#refresh(row);
        if (name === "mesh_get_task_activity") return host.getAgentActivity(row.localAgentId, 20);
        if (name === "mesh_respond_permission") {
          if (row.state !== "input_required" || !row.pendingPermission || row.pendingPermission.permissionId !== args.permissionId ||
              (args.decision !== "allow" && args.decision !== "deny")) denied();
          try {
            await host.respondPermission(row.localAgentId, row.pendingPermission.permissionId, args.decision,
              args.reason === undefined ? undefined : text(args.reason, 4000));
          } catch (error) {
            audit(row, "permission.failed");
            throw error;
          }
          audit(row, args.decision === "allow" ? "permission.allow" : "permission.deny");
          return this.#transition(row, "working", "Permission resolved.");
        }
        if (name === "mesh_send_prompt") {
          if (row.pendingPermission) denied();
          const behavior = args.behavior;
          if (behavior !== "queue" && behavior !== "steer" && behavior !== "interrupt") denied();
          await host.sendPrompt(row.localAgentId, text(args.prompt, 48000), behavior);
          return this.#transition(row, "working", "Follow-up sent.");
        }
        if (name === "mesh_cancel_agent") {
          if (!["working", "input_required"].includes(row.state)) denied();
          await host.cancelAgent(row.localAgentId, { archive: args.archive === true });
          return this.#transition(row, "canceled", "Remote agent stopped.");
        }
        denied();
      }
      if (row?.localAgentId) return row;
      const { host } = this.config;
      const now = new Date().toISOString();
      const task: MeshTaskRecord = row ?? {
        meshTaskId, direction: "inbound", protocol, callerPeerId, callerServiceName: identifier(args.callerServiceName ?? "paseo"),
        calleePeerId, calleeServiceName: this.config.serviceName, projectId, lastSeq: 0, state: "submitted", createdAt: now, updatedAt: now,
      };
      if (!task.localWorkspaceId) {
        if (!(await host.listProjects()).some(project => project.projectId === projectId)) denied();
        const workspace = args.createWorktree !== undefined
          ? await host.createWorkspace({ projectId, ...worktree(args.createWorktree) })
          : (await host.listWorkspaces({ projectId })).find(w => w.workspaceId === args.workspaceId);
        if (!workspace || workspace.projectId !== projectId) denied();
        task.localWorkspaceId = identifier(workspace.workspaceId);
        await this.store.put(task);
      }
      if (name === "mesh_create_workspace") return task;
      const agent = await host.spawnAgent({
        workspaceId: task.localWorkspaceId, prompt: text(args.prompt, 48_000), title: text(args.title),
        idempotencyKey: meshTaskId,
      }).catch(async error => {
        audit(task, "spawn.failed");
        if (error instanceof MeshError && error.code === "SPAWN_REJECTED") {
          await this.store.put({ ...task, state: "failed", updatedAt: new Date().toISOString() });
        }
        throw error;
      });
      audit(task, "spawn.created");
      if (agent.workspaceId !== task.localWorkspaceId) denied();
      task.localAgentId = identifier(agent.agentId);
      task.state = "working";
      await this.store.put(task);
      return task;
    });
  }
}
