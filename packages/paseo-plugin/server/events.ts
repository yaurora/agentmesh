import { projectTeams } from "./teams";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { MeshTaskRecord } from "@agentmesh/core";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { registerWorkerInspection } from "./placement";
import { authorityRpc, workspaceRpc, coordinateRpc, createRunRpc, dispatchRpc, planRpc, replanRpc, actionRpc, activityLimit, messageLimit, events, type Task } from "../shared/events";
import type { registerBridge } from "./bridge";

const activityMessage = z.object({
  type: z.literal("assistant_message"), text: z.string(), timestamp: z.iso.datetime({ offset: true }).optional().catch(undefined),
});

function view(record: MeshTaskRecord): Task {
  const outbound = record.direction === "outbound";
  return {
    meshTaskId: record.meshTaskId, state: record.state, protocol: record.protocol, direction: record.direction,
    assignmentRevision: record.assignment?.revision,
    peerId: outbound ? record.calleePeerId : record.callerPeerId, projectId: record.projectId,
    agentId: outbound ? record.callerAgentId : record.localAgentId, workspaceId: record.localWorkspaceId,
    ownership: record.waitingForCoordinator ? "waiting" : record.workDrift ? "drift" :
      record.work && !record.stopReported && !record.retired && ["failed","completed","canceled"].includes(record.state)
        ? "unconfirmed" : undefined,
    ...(record.wakeupUnconfirmed && { wakeupUnconfirmed: true }),
    lastSummary: record.lastSummary, git: record.git, pendingPermission: record.pendingPermission,
  };
}

async function notify(server: PluginServerContext, record: MeshTaskRecord) {
  if (record.direction !== "outbound" || !["input_required", "completed", "canceled", "failed"].includes(record.state)) return;
  const { agentId, state, projectId, peerId } = view(record);
  const params = record.assignment && { runId: record.assignment.runId, taskId: record.assignment.taskId, meshTaskId: record.meshTaskId };
  const open = agentId ? { type: "agent" as const, agentId } : undefined;
  const fits = open && Buffer.byteLength(JSON.stringify(open)) <= 1024;
  // Prompts, summaries and permission text can be private. Never send them to push services.
  const result = await server.notifications.send({
    key: record.meshTaskId + ":" + record.lastSeq + ":" + state,
    title: state === "input_required" ? "Mesh permission requested" : "Mesh task " + state,
    body: params ? "Review the current assignment in Teams." : Array.from(projectId + " · " + peerId).slice(0, 240).join(""),
    open: params ? { type: "screen", screenId: "mesh", params } : fits ? open : { type: "screen", screenId: "mesh" },
    data: params ?? (fits ? { agentId: open.agentId } : {}),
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
  server.handle(workspaceRpc, async ({ projectId, preferred }, { paseo }) => {
    runtime.host.capture(paseo);
    const tasks = runtime.tasks;
    if (!tasks || !runtime.meshProjects.includes(projectId)) throw new Error("Project access unavailable.");
    const workspaces = (await runtime.host.listWorkspaces({ projectId })).filter(w => w.projectId === projectId);
    if (tasks !== runtime.tasks || !runtime.meshProjects.includes(projectId)) throw new Error("Project access changed.");
    const match = workspaces.find(w => w.workspaceId === preferred) ?? (workspaces.length === 1 ? workspaces[0] : undefined);
    return match ? { workspaceId: match.workspaceId } : {};
  });
  const streamId = randomUUID();
  let revision = 0;
  function snapshot() {
    const identity = runtime.client?.status();
    const tasks = identity?.ready ? (runtime.tasks?.store.list() ?? []).filter(row =>
      row.direction === "outbound" ? row.callerPeerId === identity.localPeerId :
        row.calleePeerId === identity.localPeerId && runtime.meshProjects.includes(row.projectId)
    ).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).map(view) : [];
    const runs = (runtime.tasks?.teams() ?? []).map(run => {
      if (!run.schedule?.delivery) return run;
      // Expose roster identity for historical sessions without the retired project metadata.
      const { delivery, ...schedule } = run.schedule;
      const name = schedule.source.replace(/^Delivery · /, "");
      return { ...run, schedule: { ...schedule, source: name },
        team: { id: delivery.teamId, name, leadMemberId: delivery.leadMemberId } };
    });
    return { streamId, revision, tasks, coordination: runtime.tasks?.coordination() ?? [], runs };
  }
  const subscribers = new Set<(value: ReturnType<typeof snapshot>) => void>();
  const stop = runtime.subscribeTasks(record => {
    revision++;
    if (subscribers.size) {
      const value = snapshot();
      for (const publish of subscribers) publish(value);
    }
    if (record && runtime.values?.notifications !== false) void notify(server, record).catch(() => console.warn("Mesh notification delivery failed."));
  });
  const worker = registerWorkerInspection(server, runtime);
  server.handle(authorityRpc, async ({ runId, revision }) => {
    const { tasks } = runtime;
    if (!tasks) return { state: "waiting" as const };
    const status = await tasks.authorityStatus(runId, revision).catch(() => ({ state: "waiting" as const }));
    return tasks === runtime.tasks ? authorityRpc.output.parse(status) : { state: "waiting" as const };
  });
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
      if (runtime.machines?.blocksDispatch(row.peerId, row.projectId) !== false ||
          !info.allowlistedProjects.some(project => project.projectId === row.projectId) ||
          (info.executionProjects && !info.executionProjects.includes(row.projectId)) ||
          !info.placement?.providers.length || (row.provider && !info.placement.providers.some(p => p.id === row.provider))) {
        throw new Error("Check project execution access and the unattended executor on " + row.peerId + ".");
      }
    }
    const roster = assignments.find(row => row.roster)?.roster;
    const team = roster && projectTeams(await runtime.ensureTeamState()).teams.find(t => t.id === roster.teamId);
    const members = assignments.map(({ role, peerId, provider, service, roster, projectId }, i) => {
      const worker = { id: "worker-" + i, role, peerId, provider, service };
      if (!roster) return worker;
      const member = team?.members.find(m => m.id === roster.memberId);
      if (!member || !team || team.revision !== roster.revision || team.id !== roster.teamId ||
          !runtime.values?.projectBindings.some(p => p.id === projectId && p.teamId === team.id) ||
          (member.placement.kind === "pinned" && !member.placement.machines.includes(peerId))) {
        throw new Error("Review the current project team and member placement.");
      }
      const eligible = checked.get(peerId + ":" + service)?.placement?.providers ?? [];
      const choice = member.providerChoices.find(p => (!provider || provider === p.provider) &&
        eligible.some(e => e.id === p.provider));
      if (member.providerChoices.length && !choice)
        throw new Error("No allowed unattended executor for " + member.name + " on " + peerId + ".");
      if (choice?.model || choice?.effort || member.launchModePolicy.modeId)
        throw new Error("This worker cannot confirm the member's required model, effort or mode.");
      return { ...worker, provider: choice?.provider ?? provider, rosterId: member.id };
    });
    if (tasks !== runtime.tasks) throw new Error("Refresh the mesh connection.");
    const run = await tasks.plan(lead, {
      title, members,
      ...(team && { team: { id: team.id, name: team.name, revision: team.revision, leadMemberId: team.leadMemberId } }),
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
  // The SDK authenticates this API context. Never take the approving operator from RPC input.
  const operators = new WeakMap<object, string>();
  server.handle(replanRpc, async ({ runId, revision, taskId, approve }, { paseo }) => {
    const operator = operators.get(paseo);
    const tasks = runtime.tasks;
    if (!tasks || !operator) throw new Error("Review and approve the current run in this session.");
    const result = await tasks.replan(runId, revision, taskId, operator, approve);
    if (runtime.tasks !== tasks) throw new Error("Refresh the active mesh host.");
    return result;
  });
  server.handle(planRpc, async ({ runId, revision, action }, { paseo }) => {
    runtime.host.capture(paseo);
    const operator = operators.get(paseo) ?? randomUUID();
    operators.set(paseo, operator);
    try {
      const tasks = runtime.tasks;
      if (!tasks) throw new Error();
      if (action === "cancel") {
        const ok = await tasks.cancelPlan(runId, revision);
        return { ok, message: ok ? "New starts stopped. No active workers remain."
          : "New starts stopped. Reconcile unconfirmed workers before retrying cancellation." };
      }
      if (action !== "release") {
        await tasks.reviewPlan(runId, revision, action, operator);
        return { ok: true, message: action === "approve" ? "Approved for one hour." : "New dispatches paused." };
      }
      const results = await tasks.release(runId, revision, operator);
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
    const { assignment, calleePeerId, projectId } = record;
    function currentLead() {
      if (!assignment) return;
      const run = tasks?.teams().find(r => r.id === assignment.runId);
      const selected = run?.tasks.find(t => t.id === assignment.taskId);
      if (runtime.machines?.blocksDispatch(calleePeerId, projectId) || !run || selected?.meshTaskId !== meshTaskId || selected.stale || selected.pendingEffect)
        throw new Error("Refresh the current attempt.");
      return run.lead;
    }
    const lead = currentLead();
    if (action === "exchanges" && (!lead || !record.remoteAgentId || !record.relayed?.exchanges?.length &&
      !tasks.recentExchanges(meshTaskId, lead, record.remoteAgentId).length)) return { entries: [] };
    const { entries } = await tasks.status(meshTaskId);
    if (runtime.tasks !== tasks || currentLead() !== lead) throw new Error("Refresh the active mesh host.");
    const recent = action === "exchanges" ? [] : entries.slice(-activityLimit);
    if (assignment && lead) {
      if (!record.remoteAgentId) throw new Error("Check the remote worker identity.");
      const messages = recent.flatMap(entry => {
        const parsed = activityMessage.safeParse(entry);
        return parsed.success ? [{ text: parsed.data.text.slice(0, messageLimit), ...(parsed.data.timestamp && { at: parsed.data.timestamp }) }] : [];
      });
      const exchanges = tasks.recentExchanges(meshTaskId, lead, record.remoteAgentId);
      const machine = runtime.machines?.list(record.callerPeerId).find(m =>
        m.peerId === calleePeerId && m.service === record.calleeServiceName && m.verifiedAt && !m.disconnected);
      const latest = tasks.store.get(meshTaskId);
      if (latest?.remoteAgentId !== record.remoteAgentId || latest.calleePeerId !== calleePeerId)
        throw new Error("Refresh the current attempt.");
      const relay = latest.relayed;
      if (action === "exchanges" && !relay?.exchanges?.length && !exchanges.length) return { entries: [] };
      return { entries: messages.map(m => m.text), conversation: { meshTaskId, worker: record.remoteAgentId,
        ...(relay?.exchanges?.length && { relay: { role: relay.role, peerId: relay.peerId, phase: relay.phase, exchanges: relay.exchanges } }),
        ...(exchanges.length && { exchanges }), ...(machine?.serverId && { serverId: machine.serverId }),
        peerId: record.calleePeerId, lead, revision: assignment.revision, messages } };
    }
    const lines = recent.flatMap(entry => {
      if (typeof entry === "string") return [entry.slice(0, messageLimit)];
      if (!entry || typeof entry !== "object") return [];
      if ("text" in entry && typeof entry.text === "string") return [entry.text.slice(0, messageLimit)];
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
