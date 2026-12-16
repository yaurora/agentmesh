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
import { peersRpc, statusRpc } from "./shared/discovery";

export default function contribute(server: PluginServerContext) {
  const runtime = registerBridge(server);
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
    description: "List mesh peers, verified labels and advertised services.",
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
    if (request.purpose === "history" || !capabilities.tools) return opened === request ? undefined : opened;
    const additions = [tool, placement, ...tasks.tools].filter(candidate =>
      !capabilities.disabledTools.includes(candidate.name) && !request.tools.some(existing => existing.name === candidate.name));
    if (!additions.length) return opened === request ? undefined : opened;
    const launch = { ...opened, tools: [...request.tools, ...additions] };
    if (capabilities.appendSystemPrompt && additions.includes(tool)) {
      const snapshot = discoveryStatus(runtime.discoveryClient);
      const node = snapshot.ready ? `Local mesh peer: ${snapshot.localPeerId}.` : "Mesh discovery is not ready yet.";
      launch.appendSystemPrompt = [...(request.appendSystemPrompt ?? []),
        `${node} Use mesh_discover_peers to select services by verified labels. Never substitute local execution.`];
    }
    return launch;
  });
  return async () => {
    stopEvents();
    await remove();
    await tasks.dispose();
    await runtime.dispose();
  };
}
