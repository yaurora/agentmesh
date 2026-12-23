import { defineAgentTool, type PluginServerContext } from "@getpaseo/plugin/server";
import { z } from "zod";
import { registerDispatch } from "./server/dispatch";
import { nativeDiscovery, registerPaseoNodes } from "./server/paseo-nodes";
import { registerRepos } from "./server/repos";
import { registerRouting } from "./server/routing";
import { peersRpc, statusRpc } from "./shared/discovery";
import { dispatchRpc, taskStatusRpc } from "./shared/repos";

export default function contribute(server: PluginServerContext) {
  const routing = registerRouting(server);
  registerPaseoNodes(server, routing.getAllTags);
  const repos = registerRepos(server);
  const dispatcher = registerDispatch(server, repos);

  server.handle(statusRpc, async (_, { paseo }) => {
    const status = await nativeDiscovery(paseo, { tagsByServerId: await routing.getAllTags() });
    return status.ready ? { ready: true as const, runtime: status.runtime, self: status.self } : status;
  });
  server.handle(peersRpc, async ({ includeCapabilities }, { paseo }) =>
    nativeDiscovery(paseo, { includeCapabilities, tagsByServerId: await routing.getAllTags() }));

  const discoverTool = defineAgentTool({
    name: "mesh_discover_peers",
    description: "Inspect Paseo Connected Hosts, role tags, directed N x N topology (SPOFs, missing/stale/unverified links), and optional live provider/model/mode capabilities. Call with {} or { includeCapabilities: true }. Discovery grants no execution access.",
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
    description: "List locally registered repositories, per-host read/execute dispatch guardrails (host-level-guardrail), and configured target checkout paths. Call with {} before dispatching.",
    input: z.strictObject({}),
    async execute() {
      const list = await repos.list();
      const payload = {
        trustBoundary: "host-level-guardrail" as const,
        repos: list.map(repo => ({
          repoId: repo.repoId,
          displayName: repo.displayName,
          gitRemoteUrl: repo.gitRemoteUrl,
          targetPaths: repo.targetPaths,
          authorizedNodes: repo.authorizedNodes,
        })),
      };
      return {
        isError: false,
        text: JSON.stringify(payload),
        structuredContent: payload,
      };
    },
  });

  const dispatchTool = defineAgentTool({
    name: "mesh_dispatch_task",
    description: "Dispatch a single task to a daemon-linked Paseo host (or self) with local repo read/execute guardrail checks and idempotent receipt tracking. Note: guardrails are local to this plugin; Paseo host-level workspace.write remains authoritative on the receiving daemon.",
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

  const tools = [discoverTool, listReposTool, dispatchTool, statusTool];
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
        "(1) call mesh_discover_peers({ includeCapabilities: true }) to check online daemon links, role tags, topology, and ready providers/models/modes; " +
        "(2) call mesh_list_repos({}) to verify read/execute guardrails and targetPaths; " +
        "(3) call mesh_dispatch_task(...) with a stable idempotencyKey; " +
        "(4) call mesh_task_status({ idempotencyKey }) to monitor status, outcomeExcerpt, and safeToRedistribute. " +
        "Never silently fall back to another host/OS if the requested target is offline. " +
        "Re-distribute (with a new attemptId and idempotencyKey) ONLY when safeToRedistribute is true (failed or reconciled not_started); never duplicate running, waiting_permission, or unreachable tasks.",
      ];
    }
    return launch;
  });

  return () => removeHook();
}
