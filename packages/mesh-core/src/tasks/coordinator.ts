import { createHash, randomUUID } from "node:crypto";
import type { HostRuntimeAdapter, HostWorkspace } from "../adapter/host-runtime.js";
import type { AgentMeshClient } from "../client/discovery.js";
import { invalidResponse, MeshError } from "../client/errors.js";
import { object } from "../mcp/inspection.js";
import { MeshTaskStore, states, type MeshTaskRecord } from "./store.js";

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

export const taskTools = ["mesh_create_workspace", "mesh_spawn_agent", "mesh_deliver_callback"];

export class TaskCoordinator {
  readonly store: MeshTaskStore;
  readonly #locks = new Map<string, Promise<unknown>>();
  #stopped = false;

  constructor(private readonly config: Config) {
    this.store = config.store;
  }

  stop() { this.#stopped = true; }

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
      await this.store.put(row);
      const args = { meshTaskId, projectId, callerServiceName: this.config.serviceName };
      const call = (tool: string, input: object) => this.config.client.callMcp(calleePeerId, calleeServiceName, tool, { ...args, ...input });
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

  async callback(peerId: string, update: unknown) {
    if (!object(update)) denied();
    const id = identifier(update.meshTaskId);
    await this.#exclusive(id, async () => {
      const row = this.store.get(id);
      if (!row || row.direction !== "outbound" || row.calleePeerId !== peerId || row.callerPeerId !== this.#local()) denied();
      const seq = update.seq;
      if (typeof seq !== "number" || !Number.isSafeInteger(seq) || seq < 0) denied();
      if (seq <= row.lastSeq) return;
      const state = states.find(value => value === update.state);
      if (!state) denied();
      const summary = text(update.lastSummary ?? state, 16000);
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
      if (this.#stopped || this.store.get(row.meshTaskId)?.lastSeq !== row.lastSeq) return;
      try {
        await this.config.client.callMcp(row.callerPeerId, row.callerServiceName!, "mesh_deliver_callback", {
          meshTaskId: row.meshTaskId, state: row.state, seq: row.lastSeq, lastSummary: row.lastSummary,
        });
        return;
      } catch (error) {
        if (error instanceof MeshError && (error.status === 401 || error.status === 403)) return;
      }
    }
  }

  async #transition(row: MeshTaskRecord, state: MeshTaskRecord["state"], lastSummary: string) {
    const next = { ...row, state, lastSeq: row.lastSeq + 1, lastSummary: lastSummary.slice(0, 16000) || state, updatedAt: new Date().toISOString() };
    await this.store.put(next);
    void this.#push(next);
    return next;
  }

  inbound(agentId: string) {
    return this.store.list().find(row => row.direction === "inbound" && row.localAgentId === agentId);
  }

  async settle(agentId: string, state: "completed" | "failed" | "canceled", summary: string) {
    const task = this.inbound(agentId);
    if (!task) return;
    await this.#exclusive(task.meshTaskId, async () => {
      const current = this.store.get(task.meshTaskId)!;
      if (["working", "input_required"].includes(current.state)) await this.#transition(current, state, summary);
    });
  }

  async receive(peerId: string, name: string, args: unknown, protocol: "mcp" | "a2a" = "mcp"): Promise<unknown> {
    if (!object(args) || "cwd" in args || "path" in args || "projectPath" in args) denied();
    const meshTaskId = identifier(args.meshTaskId);
    if (name === "mesh_deliver_callback") {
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
      if (!["mesh_spawn_agent", "mesh_create_workspace"].includes(name)) denied();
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
      });
      if (agent.workspaceId !== task.localWorkspaceId) denied();
      task.localAgentId = identifier(agent.agentId);
      task.state = "working";
      await this.store.put(task);
      return task;
    });
  }
}
