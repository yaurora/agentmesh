import type { MeshTaskRecord } from "@agentmesh/core";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { events, type Task } from "../shared/events";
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
