import { defineAgentTool, type PluginServerContext } from "@getpaseo/plugin/server";
import { z } from "zod";
import { registerBlocks } from "./server/blocks";
import { registerDispatch } from "./server/dispatch";
import { registerLive } from "./server/live";
import { nativeDiscovery, registerPaseoNodes } from "./server/paseo-nodes";
import { registerRouting } from "./server/routing";
import { peersRpc, statusRpc } from "./shared/discovery";
import { dispatchRpc, reposListRpc, taskStatusRpc, type DiscoveredHostProject } from "./shared/repos";
import { planRouteRpc } from "./shared/routing";

export default function contribute(server: PluginServerContext) {
  const blocks = registerBlocks(server);
  const routing = registerRouting(server, blocks);
  registerPaseoNodes(server, routing.getAllTags);
  registerLive(server);
  const dispatcher = registerDispatch(server, blocks, routing);

  async function discoverLiveProjects(paseo: Parameters<typeof nativeDiscovery>[0]) {
    const [directory, blocked] = await Promise.all([
      nativeDiscovery(paseo, { includeCapabilities: true, tagsByServerId: await routing.getAllTags() }),
      blocks.list(),
    ]);
    const projects: DiscoveredHostProject[] = [];
    if (directory.ready) {
      for (const node of directory.nodes) {
        if (!node.serverId || !node.capabilities?.projects) continue;
        for (const p of node.capabilities.projects) {
          const isBlocked = await blocks.isBlocked(node.serverId, [p.projectId, p.name, p.rootPath]);
          projects.push({
            serverId: node.serverId,
            hostName: node.name,
            projectId: p.projectId,
            name: p.name,
            rootPath: p.rootPath,
            kind: p.kind,
            blocked: isBlocked,
          });
          if (projects.length >= 1000) break;
        }
        if (projects.length >= 1000) break;
      }
    }
    return {
      trustBoundary: "host-level-guardrail" as const,
      mode: "default-allow-denylist" as const,
      projects,
      blocked,
    };
  }

  server.handle(statusRpc, async (_, { paseo }) => {
    const status = await nativeDiscovery(paseo, { tagsByServerId: await routing.getAllTags() });
    return status.ready ? { ready: true as const, runtime: status.runtime, self: status.self } : status;
  });
  server.handle(peersRpc, async ({ includeCapabilities }, { paseo }) =>
    nativeDiscovery(paseo, { includeCapabilities, tagsByServerId: await routing.getAllTags() }));
  server.handle(reposListRpc, (_, { paseo }) => discoverLiveProjects(paseo));

  const discoverTool = defineAgentTool({
    name: "mesh_discover_peers",
    description: "Inspect Paseo Connected Hosts, role tags, directed N x N topology, and optional live provider/model/mode capabilities and projects. Call with {} or { includeCapabilities: true }. Discovery grants no extra host permissions.",
    input: z.strictObject({ includeCapabilities: z.boolean().default(false) }),
    async execute({ includeCapabilities }, { paseo }) {
      const result = await nativeDiscovery(paseo, {
        includeCapabilities,
        tagsByServerId: await routing.getAllTags(),
      });
      return {
        isError: !result.ready,
        text: result.ready ? JSON.stringify(result) : result.error.message,
        structuredContent: result,
      };
    },
  });

  const listReposTool = defineAgentTool({
    name: "mesh_list_repos",
    description: "Auto-discover live Paseo projects across connected online hosts and show optional per-host blocklist entries (default-allow-denylist, host-level-guardrail). Zero manual registration required.",
    input: z.strictObject({}),
    async execute(_, { paseo }) {
      const payload = await discoverLiveProjects(paseo);
      return {
        isError: false,
        text: JSON.stringify(payload),
        structuredContent: payload,
      };
    },
  });

  const dispatchTool = defineAgentTool({
    name: "mesh_dispatch_task",
    description: "Dispatch a single task to a concrete daemon-linked Paseo host (or self), OR pass targetServerId: 'auto' (with optional routing constraints) for atomic deterministic host selection + serialized live load re-check before workspace creation. Fails closed on stay_in_session, blocked, load unavailable/hasMore, or capacity change. Default-allow with optional per-project Block denylist (host-level-guardrail).",
    input: dispatchRpc.input,
    async execute(input, { paseo }) {
      const result = await dispatcher.dispatch(input, paseo);
      return {
        isError: !result.ok,
        text: result.ok ? JSON.stringify(result) : `${result.errorCode}: ${result.reason}`,
        structuredContent: result,
      };
    },
  });

  const statusTool = defineAgentTool({
    name: "mesh_task_status",
    description: "Check live status, outcome excerpt, usage, and recovery guidance for a dispatched task. Automatically reconciles DISPATCH_OUTCOME_UNKNOWN by label when the target host is online. Re-distribute ONLY when safeToRedistribute is true (failed or reconciled not_started), never when running, waiting_permission, or unreachable.",
    input: taskStatusRpc.input,
    async execute(input, { paseo }) {
      const result = await dispatcher.status(input, paseo);
      return {
        isError: !result.ok,
        text: result.ok ? JSON.stringify(result) : `${result.errorCode}: ${result.reason}`,
        structuredContent: result,
      };
    },
  });

  const planTaskTool = defineAgentTool({
    name: "mesh_plan_task",
    description: "Deterministically plan where a task should run (read-only: creates no workspaces or agents). Returns stay_in_session, dispatch (with selectedServerId, matchedRules, and resolvedProject), or blocked (with exact per-host disqualification codes) using live capabilities, active load (running + initializing + waiting_permission), blocks.json, and coordinator-local routing.json.",
    input: planRouteRpc.input,
    async execute(input, { paseo }) {
      const result = await routing.plan(input, paseo);
      return {
        isError: false,
        text: JSON.stringify(result),
        structuredContent: result,
      };
    },
  });

  const tools = [discoverTool, listReposTool, planTaskTool, dispatchTool, statusTool];
  const removeHook = server.addHook("agent.open.before", async ({ request }) => {
    const { capabilities } = request;
    if (request.purpose === "history" || (!capabilities.tools && request.provider !== "pi")) {
      return undefined;
    }
    const additions = tools.filter(tool =>
      !capabilities.disabledTools.includes(tool.name) &&
      !request.tools.some(existing => existing.name === tool.name));
    if (additions.length === 0) return undefined;
    const launch = { ...request, tools: [...request.tools, ...additions] };
    if (capabilities.appendSystemPrompt) {
      launch.appendSystemPrompt = [
        ...(request.appendSystemPrompt ?? []),
        "Paseo Native full-mesh workflow: stay local for small edits or unpushed local state. " +
        "Before remote work, ensure needed commits are pushed, then: " +
        "(1) call mesh_plan_task(...) to preview stay_in_session vs dispatch vs blocked, OR call mesh_dispatch_task({ targetServerId: 'auto', project, prompt, routing }) directly for atomic deterministic selection + serialized live load re-check (never override ROUTE_STAY_IN_SESSION, ROUTE_BLOCKED, ROUTE_LOAD_UNAVAILABLE, or ROUTE_CAPACITY_CHANGED by guessing another host); " +
        "(2) optionally call mesh_discover_peers({ includeCapabilities: true }) or mesh_list_repos({}) to inspect topology or blocked projects; " +
        "(3) pass a stable idempotencyKey when retrying mesh_dispatch_task; " +
        "(4) call mesh_task_status({ idempotencyKey }) to monitor status, outcomeExcerpt, and safeToRedistribute. " +
        "Never silently fall back to another host/OS if the requested target is offline. " +
        "Re-distribute (with a new attemptId and idempotencyKey) ONLY when safeToRedistribute is true (reconciled not_started, or failed after user confirmation); never duplicate running, waiting_permission, or unreachable tasks.",
      ];
    }
    return launch;
  });

  return () => removeHook();
}
