import { randomUUID } from "node:crypto";
import type { MeshTaskRecord } from "@agentmesh/core";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { workerRpc } from "../shared/discovery";
import { coordinateRpc, createRunRpc, dispatchRpc, planRpc, actionRpc, events, type Task } from "../shared/events";
import type { registerBridge } from "./bridge";

function view(record: MeshTaskRecord): Task {
  const outbound = record.direction === "outbound";
  return {
    meshTaskId: record.meshTaskId, state: record.state, protocol: record.protocol, direction: record.direction,
    peerId: outbound ? record.calleePeerId : record.callerPeerId, projectId: record.projectId,
    agentId: outbound ? record.callerAgentId : record.localAgentId, workspaceId: record.localWorkspaceId,
    ownership: record.waitingForCoordinator ? "waiting" : record.workDrift ? "drift" :
      record.work && !record.stopReported && !record.retired && ["failed","completed","canceled"].includes(record.state)
        ? "unconfirmed" : undefined,
    lastSummary: record.lastSummary, git: record.git, pendingPermission: record.pendingPermission,
  };
}

async function notify(server: PluginServerContext, record: MeshTaskRecord) {
  if (record.direction !== "outbound" || !["input_required", "completed", "canceled", "failed"].includes(record.state)) return;
  const { agentId, state, projectId, peerId } = view(record);
  const open = agentId ? { type: "agent" as const, agentId } : undefined;
  const fits = open && Buffer.byteLength(JSON.stringify(open)) <= 1024;
  // Prompts, summaries and permission text can be private. Never send them to push services.
  const result = await server.notifications.send({
    key: record.meshTaskId + ":" + record.lastSeq + ":" + state,
    title: state === "input_required" ? "Mesh permission requested" : "Mesh task " + state,
    body: Array.from(projectId + " · " + peerId).slice(0, 240).join(""),
    open: fits ? open : { type: "screen", screenId: "mesh" }, data: fits ? { agentId: open.agentId } : {},
  });
  switch (result.status) {
    case "sent":
    case "deduplicated":
    case "suppressed": // Focused callers already see the live update.
      return;
    case "rate_limited":
      console.warn("Paseo notification limit reached. The task remains available in Mesh.");
  }
}

export function registerEvents(server: PluginServerContext, runtime: ReturnType<typeof registerBridge>) {
  const streamId = randomUUID();
  let revision = 0;
  function snapshot() {
    const identity = runtime.client?.status();
    const tasks = identity?.ready ? (runtime.tasks?.store.list() ?? []).filter(row =>
      row.direction === "outbound" ? row.callerPeerId === identity.localPeerId :
        row.calleePeerId === identity.localPeerId && runtime.values?.allowedProjectIds.includes(row.projectId)
    ).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).map(view) : [];
    return { streamId, revision, tasks, coordination: runtime.tasks?.coordination() ?? [], runs: runtime.tasks?.teams() ?? [] };
  }
  const subscribers = new Set<(value: ReturnType<typeof snapshot>) => void>();
  const stop = runtime.subscribeTasks(record => {
    revision++;
    if (subscribers.size) {
      const value = snapshot();
      for (const publish of subscribers) publish(value);
    }
    if (record) void notify(server, record).catch(() => console.warn("Mesh notification delivery failed."));
  });
  async function worker(peerId: string, service: string) {
    const { client } = runtime;
    const advertised = () => client?.snapshot({ type: "mcp" }).peers.some(peer =>
      peer.peerId === peerId && peer.services.some(s => s.name === service));
    if (!client || !advertised()) throw new Error("Refresh Machines and select an advertised service.");
    const info = workerRpc.output.parse(await client.callMcp(peerId, service, "mesh_node_info", {}));
    if (info.peerId !== peerId || client !== runtime.client || !advertised()) throw new Error("Verify machine identity.");
    return info;
  }
  server.handle(workerRpc, ({ peerId, service }) => worker(peerId, service));
  server.handle(createRunRpc, async ({ title, lead, assignments }, { paseo }) => {
    runtime.host.capture(paseo);
    const { tasks } = runtime;
    const current = await paseo.agents.ref(lead).refresh();
    if (!tasks || !current || current.agent.id !== lead || current.agent.archivedAt || !current.agent.workspaceId)
      throw new Error("Select an active lead in a local workspace.");
    const checked = new Map<string, Awaited<ReturnType<typeof worker>>>();
    for (const row of assignments) {
      const key = row.peerId + ":" + row.service;
      const info = checked.get(key) ?? await worker(row.peerId, row.service);
      checked.set(key, info);
      if (!info.allowlistedProjects.some(project => project.projectId === row.projectId) ||
          (row.provider && !info.placement?.providers.some(p => p.id === row.provider))) {
        throw new Error("Check the remote project and permitted provider.");
      }
    }
    if (tasks !== runtime.tasks) throw new Error("Refresh the mesh connection.");
    const run = await tasks.plan(lead, {
      title,
      members: assignments.map(({ role, peerId, provider, service }, i) => ({ id: "worker-" + i, role, peerId, provider, service })),
      tasks: assignments.map(({ title, projectId, requires, parentId, baseCommit, writes, contracts, workReceipts }, i) => ({
        id: "task-" + i, title, projectId, requires, parentId, baseCommit, writes, contracts, workReceipts, memberId: "worker-" + i,
      })),
    }, current.agent.workspaceId);
    return { id: run.id };
  });
  server.handle(dispatchRpc, async ({ runId, taskId, revision, prompt }, { paseo }) => {
    runtime.host.capture(paseo);
    const { tasks } = runtime;
    const run = tasks?.teams().find(r => r.id === runId && r.revision === revision);
    const task = run?.tasks.find(t => t.id === taskId);
    const member = run?.members.find(m => m.id === task?.memberId);
    if (!tasks || !run || run.schedule || !member || !task || task.state !== "ready" || task.attempts.length)
      throw new Error("Review the current assignment and prerequisites.");
    const current = await paseo.agents.ref(run.lead).refresh();
    const serviceName = member.service ?? "paseo";
    if (!current || current.agent.id !== run.lead || current.agent.archivedAt || current.agent.workspaceId !== run.workspaceId ||
        tasks !== runtime.tasks || !runtime.client?.snapshot({ type: "mcp" }).peers.some(p =>
          p.peerId === member.peerId && p.services.some(s => s.name === serviceName))) throw new Error("Check the lead and remote machine.");
    await tasks.spawn(run.lead, { peerId: member.peerId, serviceName, projectId: task.projectId,
      assignment: { runId, taskId, revision }, title: task.title, prompt, createWorktree: { action: "branch-off", ...(task.baseCommit && { baseBranch: task.baseCommit }) } }, run.workspaceId);
    return { started: true as const };
  });
  server.handle(coordinateRpc, async decision => {
    const tasks = runtime.tasks;
    if (!tasks) throw new Error("Refresh the coordination authority.");
    const { version } = await tasks.decideWork(decision);
    return { version };
  });
  server.handle(planRpc, async ({ runId, revision, action }, { paseo }) => {
    runtime.host.capture(paseo);
    try {
      const tasks = runtime.tasks;
      if (!tasks) throw new Error();
      if (action !== "release") {
        await tasks.reviewPlan(runId, revision, action);
        return { ok: true, message: action === "approve" ? "Approved for one hour." : "New dispatches paused." };
      }
      const results = await tasks.release(runId, revision);
      const failed = results.filter(result => result.status === "rejected");
      return { ok: !failed.length, message: failed.length
        ? "Some tasks could not start. Check provider, base revision and mesh access before reconciling."
        : results.length ? "Started " + results.length + " tasks." : "No eligible work. Check prerequisites and capacity." };
    } catch {
      return { ok: false, message: "Check mesh access and review the current plan revision." };
    }
  });
  server.handle(actionRpc, async ({ meshTaskId, action }, { paseo }) => {
    runtime.host.capture(paseo);
    const { tasks } = runtime;
    const record = tasks?.store.get(meshTaskId);
    if (!tasks || record?.direction !== "outbound" || record.state === "submitted") {
      throw new Error("Choose an outbound task with a remote agent.");
    }
    if (action === "cancel") {
      if (!["working", "input_required"].includes(record.state)) throw new Error("Task is not active.");
      if (record.protocol === "a2a") {
        if (!runtime.a2a) throw new Error("Check A2A readiness.");
        await runtime.a2a.cancel(meshTaskId);
      } else await tasks.cancel(meshTaskId);
      return { entries: [] };
    }
    if (record.protocol !== "mcp") throw new Error("Activity is only available for MCP tasks.");
    const { entries } = await tasks.status(meshTaskId);
    const lines = entries.slice(-20).flatMap(entry => {
      if (typeof entry === "string") return [entry.slice(0, 2000)];
      if (!entry || typeof entry !== "object") return [];
      if ("text" in entry && typeof entry.text === "string") return [entry.text.slice(0, 2000)];
      return "type" in entry && typeof entry.type === "string" ? [entry.type.slice(0, 100)] : [];
    });
    return { entries: lines };
  });
  server.handle(events, async (_, { push, paseo, signal }) => {
    runtime.host.capture(paseo);
    let pending = Promise.resolve();
    const publish = (value: ReturnType<typeof snapshot>) => {
      pending = pending.then(async () => {
        if (!signal.aborted && subscribers.has(publish) && value.revision === revision) await push(value);
      }).catch(() => { subscribers.delete(publish); });
    };
    subscribers.add(publish);
    publish(snapshot());
    await pending;
    return () => { subscribers.delete(publish); };
  });
  return () => {
    stop();
    subscribers.clear();
  };
}
