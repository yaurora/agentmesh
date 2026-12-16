import { createHash, randomUUID } from "node:crypto";
import { recommendWorkers, type TeamPlan } from "@agentmesh/core";
import { defineAgentTool, type PluginServerContext, type PluginHandlerContext } from "@getpaseo/plugin/server";
import type { z } from "zod";
import { objective, proposeRunRpc, type ProposedRole } from "../shared/proposal";
import { remoteInfo } from "../shared/discovery";
import type { registerBridge } from "./bridge";

// Suggestions are editable. Text may narrow an assignment, but it cannot authorize a host.
function outline(goal: string): ProposedRole[] {
  const clauses = goal.split(/[.;]\s+|\s+and\s+(?=check|test|verify|validate|prove|build|implement)/i)
    .map(item => item.trim().replace(/\.$/, "")).filter(Boolean);
  const roles = clauses.map((title, i) => {
    const client = /\b(client|frontend|mobile|ui)\b/i.test(title);
    const test = !client && /^(test|check|verify|validate|prove)\b/i.test(title);
    const os = /\blinux\b/i.test(title) ? "linux" : /\b(mac|macos|darwin)\b/i.test(title) ? "darwin"
      : /\bwindows\b/i.test(title) ? "windows" : undefined;
    return { id: "task-" + i, title, role: client ? "Client" : test ? "Verification" : "Implementation",
      os, writes: [client ? "client" : test ? "test" : "server"], check: title, requires: [] as string[] };
  });
  const work = roles.filter(role => role.role !== "Verification");
  for (const item of roles) if (item.role === "Verification") item.requires = work.map(r => r.id);
  return [...work, ...roles.filter(role => role.role === "Verification")];
}

export function registerProposal(server: PluginServerContext, runtime: ReturnType<typeof registerBridge>) {
  async function propose(input: z.output<typeof proposeRunRpc.input>, { paseo }: PluginHandlerContext) {
    runtime.host.capture(paseo);
    const { tasks, client } = runtime;
    const { title, lead, projectId, baseCommit, runId = randomUUID() } = input;
    const current = await paseo.agents.ref(lead).refresh();
    const agent = current?.agent;
    if (!client || !tasks || agent?.id !== lead || !agent.workspaceId || agent.archivedAt || agent.status === "closed")
      throw new Error("Select an active lead in a local workspace.");
    if (input.revision !== undefined) {
      const current = tasks.teams().find(run => run.id === runId && run.revision === input.revision);
      if (!current?.schedule?.proposal || current.approval !== "pending" || current.lead !== lead ||
          current.workspaceId !== agent.workspaceId || current.title !== title || !input.roles ||
          current.tasks.some(t => t.projectId !== projectId || t.baseCommit !== baseCommit || t.attempts.length))
        throw new Error("Refresh the pending proposal before editing.");
    }
    const original = outline(title);
    const requested = input.roles ?? original;
    if (!original.length || original.length > 32 || requested.length !== original.length ||
        original.some(item => !requested.some(r => r.id === item.id)))
      throw new Error("Cover each objective with one assignment and a check.");
    const blockers: string[] = [];
    const roles: (ProposedRole & { reason: string })[] = [];
    const use = new Map<string, number>();
    const searches = new Map<string, Awaited<ReturnType<typeof recommendWorkers>>>();
    for (const item of requested) {
      const search = item.os ?? "";
      const ranked = searches.get(search) ?? await recommendWorkers(client, {
        projectId, baseCommit, runtime: "paseo", minFreeSlots: 1, ...(item.os && { labels: { os: item.os } }),
      });
      searches.set(search, ranked);
      const options = ranked.workers.filter(w => (!item.peerId || w.peerId === item.peerId) && (!item.provider || w.provider === item.provider));
      const worker = options.find(w => !use.has(w.peerId)) ?? options[0];
      let reason = "No eligible " + (item.os ?? "Paseo") + " worker. Check the project, base, provider and free slots.";
      if (worker) {
        const { peerId, provider } = worker;
        const info = remoteInfo.parse(await client.callMcp(peerId, ranked.service, "mesh_node_info", {}));
        if (info.peerId !== peerId || !info.allowlistedProjects.some(p => p.projectId === projectId))
          throw new Error("Refresh project access.");
        const remote = info.handoffs?.find(r => r.projectId === projectId);
        const local = runtime.values?.recovery.find(r => r.peerId === peerId && r.projectId === projectId);
        const portable = remote?.mode === "portable" && local?.mode === "portable" && remote.repositoryId === local.repositoryId;
        reason = [item.os ?? "Paseo", provider, worker.freeSlots + " free", "Project and base verified",
          portable ? "Portable handoff permitted" : "Portable handoff unavailable", "No verified checkpoint"].join(" · ");
        use.set(peerId, (use.get(peerId) ?? 0) + 1);
        roles.push({ ...item, peerId, provider, reason });
      } else {
        blockers.push(item.role + " · " + reason);
        roles.push({ ...item, reason });
      }
    }
    if (tasks !== runtime.tasks || client !== runtime.client) throw new Error("Refresh the mesh connection.");
    if (input.save) {
      if (blockers.length) throw new Error(blockers[0]);
      const plan: TeamPlan = {
        title, schedule: { proposal: true, source: "Reviewed objective", maxParallel: Math.min(roles.length, 16),
          digest: createHash("sha256").update(JSON.stringify([title, lead, projectId, baseCommit, roles])).digest("hex"),
          requirements: original.map(r => ({ id: r.id, text: r.title, criteria: [roles.find(item => item.id === r.id)!.check] })) },
        members: roles.map(r => ({ id: r.id, role: r.role, peerId: r.peerId!, provider: r.provider!, service: "paseo" })),
        tasks: roles.map(r => ({ id: r.id, title: r.title, memberId: r.id, projectId, baseCommit, requiredOS: r.os,
          requires: r.requires, writes: r.writes, criteria: [r.check] })),
      };
      await tasks.plan(lead, plan, agent.workspaceId, runId, input.revision);
    }
    return { runId, roles, blockers };
  }
  server.handle(proposeRunRpc, propose);
  return defineAgentTool({
    name: "mesh_propose_run", input: objective,
    description: "Propose a scheduled team for one goal on a shared project and exact base. Creates a pending plan only. No worker starts.",
    async execute(input, context) {
      try {
        const result = await propose({ ...input, lead: context.agent.id, save: true }, context);
        return { isError: false, structuredContent: result, text: JSON.stringify(result) };
      } catch {
        return { isError: true, text: "Check the lead, verified capabilities, project, base and write scope." };
      }
    },
  });
}
