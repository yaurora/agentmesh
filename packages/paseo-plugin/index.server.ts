import { defineAgentTool, type PluginServerContext } from "@getpaseo/plugin/server";
import { z } from "zod";
import { registerBlocks } from "./server/blocks";
import { registerDispatch } from "./server/dispatch";
import { registerFailover } from "./server/failover";
import { registerLive } from "./server/live";
import { nativeDiscovery, registerPaseoNodes } from "./server/paseo-nodes";
import { registerRouting } from "./server/routing";
import { registerTransfer } from "./server/transfer";
import { peersRpc, statusRpc } from "./shared/discovery";
import { failoverCancelRpc, failoverDispatchRpc, failoverStatusRpc } from "./shared/failover";
import { dispatchRpc, reposListRpc, taskStatusRpc, type DiscoveredHostProject } from "./shared/repos";
import { planRouteRpc } from "./shared/routing";
import { transferCancelRpc, transferStartRpc, transferStatusRpc } from "./shared/transfer";

export default function contribute(server: PluginServerContext) {
  const blocks = registerBlocks(server);
  const routing = registerRouting(server, blocks);
  registerPaseoNodes(server, routing.getAllTags);
  registerLive(server);
  const transfer = registerTransfer(server, blocks);
  const dispatcher = registerDispatch(server, blocks, routing, { transfer });
  const failover = registerFailover(server, dispatcher);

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
    description: "Dispatch a single task to a concrete daemon-linked Paseo host (or self), OR pass targetServerId: 'auto' (with optional routing constraints) for atomic deterministic host selection + serialized live load re-check before workspace creation. Supports workspaceMode: 'ephemeral' (projectless Paseo managed_directory, omit project) for temporary workspace-free tasks, and explicit opt-in provisionRepo: 'bundle' | 'clone' | 'auto' (default 'never') to transfer/clone a missing Git repo onto the target host (bare cache + managed_directory by default, or reposRoot + worktree with registerAsProject: true). Fails closed on stay_in_session, blocked, load unavailable/hasMore, capacity change, PROJECTLESS_UNSUPPORTED, or repo provisioning errors. Default-allow with optional per-project Block denylist (host-level-guardrail).",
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
    description: "Deterministically plan where a task should run (read-only: creates no workspaces or agents). Supports workspaceMode: 'ephemeral' (no project required) and explicit opt-in provisionRepo: 'bundle' | 'clone' | 'auto' (keeps missing-project hosts eligible with requiresRepoProvision: true while strictly preferring hosts that already have the project). Returns stay_in_session, dispatch (with selectedServerId, matchedRules, and optional resolvedProject), or blocked (with exact per-host disqualification codes).",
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

  const failoverDispatchTool = defineAgentTool({
    name: "mesh_failover_dispatch",
    description: "Opt-in task-level lease & epoch failover dispatch. Automatically re-dispatches class_a tasks from base commit onto another healthy Paseo host if the assigned worker disconnects past leaseTtlMs + gracePeriodMs (supports workspaceMode: 'ephemeral' and explicit opt-in provisionRepo: 'bundle' | 'clone' | 'auto'). Class B tasks never auto-re-dispatch (fail closed to needs_review). Default storeMode is coordinator-local-cas (covers worker loss; coordinator loss pauses watchdog).",
    input: failoverDispatchRpc.input,
    async execute(input, { paseo }) {
      const result = await failover.submit(input, paseo);
      return {
        isError: !result.ok,
        text: result.ok ? JSON.stringify(result) : `${result.errorCode}: ${result.reason}`,
        structuredContent: result,
      };
    },
  });

  const failoverStatusTool = defineAgentTool({
    name: "mesh_failover_status",
    description: "Inspect a failover task's current epoch, state, attemptsUsed, active attempt, and fencedAttempts (including staleDetected and cleanupStatus).",
    input: failoverStatusRpc.input,
    async execute(input, { paseo }) {
      const result = await failover.status(input, paseo);
      return {
        isError: !result.ok,
        text: result.ok ? JSON.stringify(result) : `${result.errorCode}: ${result.reason}`,
        structuredContent: result,
      };
    },
  });

  const failoverCancelTool = defineAgentTool({
    name: "mesh_failover_cancel",
    description: "Cancel a failover task, fencing its active attempt and stopping all future automatic re-dispatches.",
    input: failoverCancelRpc.input,
    async execute(input, { paseo }) {
      const result = await failover.cancel(input, paseo);
      return {
        isError: !result.ok,
        text: result.ok ? JSON.stringify(result) : `${result.errorCode}: ${result.reason}`,
        structuredContent: result,
      };
    },
  });

  const transferFileTool = defineAgentTool({
    name: "mesh_transfer_file",
    description: "Transfer a file between mesh hosts (push, pull, or peer-to-peer A->B) over E2EE hybrid Tailscale/Direct with lazy ephemeral cloudflared Tunnel (--protocol http2) fallback and Paseo E2EE Relay fallback, streaming SHA-256 verification, and atomic rename. Supports scope: 'project' (relative path, honors blocks.json) and scope: 'inbox' (dedicated agentmesh-v2/inbox). Blocks traversal, .git/, symlinks, and overwrites unless overwrite: true.",
    input: transferStartRpc.input,
    async execute(input, { paseo }) {
      const result = await transfer.start(input, paseo);
      return {
        isError: !result.ok,
        text: result.ok ? JSON.stringify(result) : `${result.errorCode}: ${result.reason}`,
        structuredContent: result,
      };
    },
  });

  const transferStatusTool = defineAgentTool({
    name: "mesh_transfer_status",
    description: "Check live progress, transportKind (tailscale/direct/tunnel/relay), fallbackReason, SHA-256, and final status for a mesh file transfer by transferId or idempotencyKey.",
    input: transferStatusRpc.input,
    async execute(input) {
      const result = await transfer.status(input);
      return {
        isError: !result.ok,
        text: result.ok ? JSON.stringify(result) : `${result.errorCode}: ${result.reason}`,
        structuredContent: result,
      };
    },
  });

  const transferCancelTool = defineAgentTool({
    name: "mesh_transfer_cancel",
    description: "Cancel an active mesh file transfer and clean up temporary files and ephemeral transfer terminals.",
    input: transferCancelRpc.input,
    async execute(input) {
      const result = await transfer.cancel(input);
      return {
        isError: !result.ok,
        text: result.ok ? JSON.stringify(result) : `${result.errorCode}: ${result.reason}`,
        structuredContent: result,
      };
    },
  });

  const tools = [
    discoverTool,
    listReposTool,
    planTaskTool,
    dispatchTool,
    statusTool,
    failoverDispatchTool,
    failoverStatusTool,
    failoverCancelTool,
    transferFileTool,
    transferStatusTool,
    transferCancelTool,
  ];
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
        "For temporary tasks that do not need a repository/workspace, pass workspaceMode: 'ephemeral' (omitting project) to avoid polluting existing projects. " +
        "For repo-bound tasks on a host missing the repo, explicitly opt in via provisionRepo: 'bundle' (commit-only E2EE transfer, works with unpushed commits and private repos; lands in isolated bare cache + managed_directory by default, or reposRoot + worktree with provisionOptions.registerAsProject: true), 'clone', or 'auto' (default is 'never'). " +
        "Before remote work without bundle provisioning, ensure needed commits are pushed, then: " +
        "(1) call mesh_plan_task(...) to preview stay_in_session vs dispatch vs blocked, OR call mesh_dispatch_task({ targetServerId: 'auto', ... }) directly for atomic deterministic selection + serialized live load re-check (never override ROUTE_STAY_IN_SESSION, ROUTE_BLOCKED, ROUTE_LOAD_UNAVAILABLE, or ROUTE_CAPACITY_CHANGED by guessing another host); " +
        "(2) optionally call mesh_discover_peers({ includeCapabilities: true }) or mesh_list_repos({}) to inspect topology or blocked projects; " +
        "(3) pass a stable idempotencyKey when retrying mesh_dispatch_task; " +
        "(4) call mesh_task_status({ idempotencyKey }) to monitor status, outcomeExcerpt, and safeToRedistribute. " +
        "Never silently fall back to another host/OS if the requested target is offline. " +
        "Re-distribute (with a new attemptId and idempotencyKey) ONLY when safeToRedistribute is true (reconciled not_started, or failed after user confirmation); never duplicate running, waiting_permission, or unreachable tasks. " +
        "For opt-in automatic worker-outage re-dispatch from base commit (class_a only), use mesh_failover_dispatch / mesh_failover_status / mesh_failover_cancel. " +
        "When moving build artifacts or untracked files between mesh hosts, use mesh_transfer_file / mesh_transfer_status / mesh_transfer_cancel (E2EE Direct/Tailscale → ephemeral cloudflared Tunnel → Relay fallback) instead of ad-hoc LAN HTTP servers.",
      ];
    }
    return launch;
  });

  return () => {
    removeHook();
    failover.dispose();
    transfer.dispose();
  };
}
