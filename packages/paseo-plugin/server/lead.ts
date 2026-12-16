import type { PluginServerContext } from "@getpaseo/plugin/server";
import type { PaseoApi } from "@getpaseo/client";
import type { registerBridge } from "./bridge";
import { leadRpc } from "../shared/lead";

export function registerLead(server: PluginServerContext, runtime: ReturnType<typeof registerBridge>) {
  const reviewed = new Map<string, { operator: PaseoApi; confirmation: string }>();
  server.handle(leadRpc, async (input, { paseo }) => {
    const { runId, revision, previous } = input;
    const { tasks } = runtime;
    const run = tasks?.teams().find(r => r.id === runId && r.revision === revision && r.lead === previous);
    const blocked = { status: "blocked" as const, reason: "Verify the failed lead, current plan and an idle agent in the same workspace." };
    if (!tasks || !run?.workspaceId) return blocked;
    runtime.host.capture(paseo);
    try {
      if (input.action === "candidates") {
        const old = (await paseo.agents.ref(previous).refresh())?.agent;
        if (!old || old.id !== previous || old.workspaceId !== run.workspaceId ||
            !(old.archivedAt || old.status === "closed" || old.status === "error")) return blocked;
        const candidates = [];
        let cursor: string | undefined;
        for (;;) {
          const { entries, pageInfo } = await paseo.agents.list({ page: { limit: 100, cursor } });
          for (const { agent } of entries) {
            if (agent.id === previous || agent.workspaceId !== run.workspaceId || agent.archivedAt ||
                agent.status !== "idle" || agent.activeTurn || agent.nextTurnPending || agent.pendingPermissions.length ||
                tasks.inbound(agent.id) || run.leadHistory?.some(h => h.previous === agent.id)) continue;
            candidates.push({ id: agent.id, title: agent.title || agent.id });
          }
          if (!pageInfo.hasMore) break;
          if (!pageInfo.nextCursor || pageInfo.nextCursor === cursor) return blocked;
          cursor = pageInfo.nextCursor;
        }
        if (tasks !== runtime.tasks) return blocked;
        return { status: "candidates" as const, candidates };
      }
      if (input.action === "review") {
        const result = await tasks.reviewLead(runId, revision, input.next);
        if (tasks !== runtime.tasks || result.brief.previous !== previous) return blocked;
        reviewed.set(runId, { operator: paseo, confirmation: result.confirmation });
        return { status: "reviewed" as const, ...result };
      }
      const review = reviewed.get(runId);
      if (review?.operator !== paseo || review.confirmation !== input.confirmation) return blocked;
      reviewed.delete(runId);
      return { status: "changed" as const, ...await tasks.replaceLead(input.confirmation) };
    } catch {
      return blocked;
    }
  });
}
