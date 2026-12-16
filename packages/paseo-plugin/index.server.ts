import { placementTool } from "./server/placement";
import { registerLead } from "./server/lead";
import { registerRecovery } from "./server/recovery";
import { registerQuality } from "./server/quality";
import { registerRelease } from "./server/release";
import { registerKnowledge } from "./server/knowledge";
import { registerEvents } from "./server/events";
import { MeshError } from "@agentmesh/core";
import { registerPairing } from "./server/pairing";
import { registerSetup } from "./server/doctor";
import { registerTasks } from "./server/tasks";
import { registerBridge } from "./server/bridge";
import { defineAgentTool, type PluginServerContext } from "@getpaseo/plugin/server";
import { discovery, discoveryStatus } from "./server/discovery";
import { registerTrust } from "./server/trust";
import { registerMachines } from "./server/machines";
import { registerTeams } from "./server/teams";
import { peersRpc, statusRpc } from "./shared/discovery";

export default function contribute(server: PluginServerContext) {
  const runtime = registerBridge(server);
  const stopTrust = registerTrust(server, runtime);
  const stopMachines = registerMachines(server, runtime);
  registerTeams(server, runtime);
  const quality = registerQuality(server, runtime);
  registerRelease(server, runtime, quality);
  registerKnowledge(server, runtime, quality);
  registerRecovery(server, runtime);
  registerLead(server, runtime);
  registerSetup(server, runtime);
  const stopEvents = registerEvents(server, runtime);
  registerPairing(server, runtime);
  server.handle(statusRpc, async (_, { paseo }) => {
    runtime.host.capture(paseo);
    runtime.gateway.warm(paseo);
    const { client } = runtime;
    const status = discoveryStatus(runtime.discoveryClient);
    if (!client || !status.ready) return status;
    try {
      return { ...status, ...await client.gatewayStatus() };
    } catch (cause) {
      if (cause instanceof MeshError && cause.status === 404) return status;
      const zoneError = cause instanceof MeshError ? { code: cause.code, message: cause.message, status: cause.status }
        : { code: "UNAVAILABLE", message: "Check the gateway listener." };
      return { ...status, zoneError };
    }
  });
  server.handle(peersRpc, (filter, { paseo }) => {
    runtime.host.capture(paseo);
    runtime.gateway.warm(paseo);
    return discovery(runtime.discoveryClient, filter);
  });
  const tool = defineAgentTool({
    name: "mesh_discover_peers",
    description: "Paseo MCP (mcp__paseo): find a named machine or peer before remote work. Call with {} to list peers; check verified host labels, peer IDs and services. Do not run agentmesh-node or change gateway mode. Discovery alone grants no access.",
    input: peersRpc.input,
    execute(filter, { paseo }) {
      runtime.host.capture(paseo);
      runtime.gateway.warm(paseo);
      const result = discovery(runtime.discoveryClient, filter);
      return {
        isError: !result.ready,
        text: result.ready ? JSON.stringify(result) : result.error.message,
        structuredContent: result,
      };
    },
  });
  const tasks = registerTasks(server, runtime);
  const placement = placementTool(runtime);
  const remove = server.addHook("agent.open.before", async ({ request }, { paseo }) => {
    runtime.host.capture(paseo);
    runtime.gateway.warm(paseo);
    await runtime.settingsLoaded;
    const opened = await runtime.gateway.launch(request, runtime.values);
    const { capabilities } = request;
    // Paseo 0.21.3 Pi reports no general MCP server support, but its built-in
    // Paseo MCP still delivers attached tools and enforces provider policy.
    if (request.purpose === "history" || (!capabilities.tools && request.provider !== "pi")) {
      return opened === request ? undefined : opened;
    }
    const additions = [tool, placement, ...tasks.tools].filter(candidate =>
      !capabilities.disabledTools.includes(candidate.name) && !request.tools.some(existing => existing.name === candidate.name));
    if (!additions.length) return opened === request ? undefined : opened;
    const launch = { ...opened, tools: [...request.tools, ...additions] };
    if (capabilities.appendSystemPrompt && additions.includes(tool)) {
      const snapshot = discoveryStatus(runtime.discoveryClient);
      const node = snapshot.ready ? `Local mesh peer: ${snapshot.localPeerId}.` : "Mesh discovery is not ready yet.";
      const available = additions.map(candidate => candidate.name).filter(name =>
        ["mesh_recommend_workers", "mesh_spawn_task", "mesh_task_status"].includes(name));
      launch.appendSystemPrompt = [...(request.appendSystemPrompt ?? []),
        `${node} For a named machine, call mesh_discover_peers first with {} via the Paseo MCP server. ` +
        "In codemode, inspect api(\"mcp__paseo\") and use its mesh tools. If discovery is unavailable, report it and stop. " +
        (available.length ? `Related tools when enabled: ${available.join(", ")}. ` : "") +
        "Do not run agentmesh-node from the shell. Gateway mode is unrelated to peer discovery; do not change it. " +
        "Match the verified host label and any supplied exact peer ID before selecting a service. " +
        "DNS and SSH do not establish mesh availability. On access denial, report the blocked operation and stop. Do not infer trust mode or recommend widening access. Never substitute local execution."];
    }
    return launch;
  });
  return async () => {
    stopEvents();
    stopMachines();
    stopTrust();
    await remove();
    await tasks.dispose();
    await runtime.dispose();
  };
}
