import { registerEvents } from "./server/events";
import { registerSetup } from "./server/doctor";
import { registerTasks } from "./server/tasks";
import { registerBridge } from "./server/bridge";
import { defineAgentTool, type PluginServerContext } from "@getpaseo/plugin/server";
import { discovery, discoveryStatus } from "./server/discovery";
import { peersRpc, statusRpc } from "./shared/discovery";

export default function contribute(server: PluginServerContext) {
  const runtime = registerBridge(server);
  registerSetup(server, runtime);
  const stopEvents = registerEvents(server, runtime);
  server.handle(statusRpc, (_, { paseo }) => {
    runtime.host.capture(paseo);
    return discoveryStatus(runtime.client);
  });
  server.handle(peersRpc, (filter, { paseo }) => {
    runtime.host.capture(paseo);
    return discovery(runtime.client, filter);
  });
  const tool = defineAgentTool({
    name: "mesh_discover_peers",
    description: "List mesh peers, verified labels and advertised services.",
    input: peersRpc.input,
    execute(filter, { paseo }) {
      runtime.host.capture(paseo);
      const result = discovery(runtime.client, filter);
      return {
        isError: !result.ready,
        text: result.ready ? JSON.stringify(result) : result.error.message,
        structuredContent: result,
      };
    },
  });
  const tasks = registerTasks(server, runtime);
  const remove = server.addHook("agent.open.before", async ({ request }, { paseo }) => {
    runtime.host.capture(paseo);
    const { capabilities } = request;
    if (request.purpose === "history" || !capabilities.tools) return;
    const additions = [tool, ...tasks.tools].filter(candidate =>
      !capabilities.disabledTools.includes(candidate.name) && !request.tools.some(existing => existing.name === candidate.name));
    if (!additions.length) return;
    const launch = { ...request, tools: [...request.tools, ...additions] };
    if (capabilities.appendSystemPrompt && additions.includes(tool)) {
      const snapshot = discoveryStatus(runtime.client);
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
