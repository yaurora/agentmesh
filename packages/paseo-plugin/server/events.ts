import type { MeshTaskRecord } from "@agentmesh/core";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { actionRpc, events, type Task } from "../shared/events";
import type { registerBridge } from "./bridge";

function view(record: MeshTaskRecord): Task {
  const outbound = record.direction === "outbound";
  return {
    meshTaskId: record.meshTaskId, state: record.state, protocol: record.protocol, direction: record.direction,
    peerId: outbound ? record.calleePeerId : record.callerPeerId, projectId: record.projectId,
    agentId: outbound ? record.callerAgentId : record.localAgentId, workspaceId: record.localWorkspaceId,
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
  const subscribers = new Set<(tasks: Task[]) => void>();
  function snapshot() {
    return (runtime.tasks?.store.list() ?? []).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).map(view);
  }
  const stop = runtime.subscribeTasks(record => {
    if (subscribers.size) {
      const tasks = snapshot();
      for (const publish of subscribers) publish(tasks);
    }
    if (record) void notify(server, record).catch(() => console.warn("Mesh notification delivery failed."));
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
    const publish = (tasks: Task[]) => {
      pending = pending.then(async () => {
        if (!signal.aborted && subscribers.has(publish)) await push({ tasks });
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
