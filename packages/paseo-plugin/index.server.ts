import { defineAgentTool, type PluginServerContext } from "@getpaseo/plugin/server";
import { z } from "zod";
import { registerDispatch } from "./server/dispatch";
import { nativeDiscovery, registerPaseoNodes } from "./server/paseo-nodes";
import { registerRepos } from "./server/repos";
import { peersRpc, statusRpc } from "./shared/discovery";
import { dispatchRpc } from "./shared/repos";

export default function contribute(server: PluginServerContext) {
  registerPaseoNodes(server);
  const repos = registerRepos(server);
  const dispatcher = registerDispatch(server, repos);

  server.handle(statusRpc, async (_, { paseo }) => {
    const status = await nativeDiscovery(paseo);
    return status.ready ? { ready: true as const, runtime: status.runtime, self: status.self } : status;
  });
  server.handle(peersRpc, (_, { paseo }) => nativeDiscovery(paseo));

  const discoverTool = defineAgentTool({
    name: "mesh_discover_peers",
    description: "Inspect Paseo Connected Hosts and the verified directed N x N topology (including single points of failure, missing links, and unverified peers). Call with {}. Discovery alone grants no execution access.",
    input: z.strictObject({}),
    async execute(_, { paseo }) {
      const result = await nativeDiscovery(paseo);
      return {
        isError: !result.ready,
        text: result.ready ? JSON.stringify(result) : result.error.message,
        structuredContent: result,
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

  const tools = [discoverTool, dispatchTool];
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
        "Paseo Native full-mesh: call mesh_discover_peers with {} before remote work. " +
        "Use mesh_dispatch_task for idempotent single-task dispatch against registered repositories with local read/execute guardrails. " +
        "App-only hosts cannot receive background dispatch. Do not retry DISPATCH_OUTCOME_UNKNOWN without reconciling the target host.",
      ];
    }
    return launch;
  });

  return () => removeHook();
}
