import { defineAgentTool, type PluginServerContext } from "@getpaseo/plugin/server";
import { AgentMeshClient } from "@agentmesh/core";
import { discovery, discoveryStatus, nodeDirectory } from "./server/discovery";
import { peersRpc, statusRpc } from "./shared/discovery";

export default function contribute(server: PluginServerContext) {
  const client = new AgentMeshClient({ dataDir: nodeDirectory() });
  client.start();
  server.handle(statusRpc, () => discoveryStatus(client));
  server.handle(peersRpc, filter => discovery(client, filter));
  const tool = defineAgentTool({
    name: "mesh_discover_peers",
    description: "List mesh peers, verified labels and advertised services.",
    input: peersRpc.input,
    execute(filter) {
      const result = discovery(client, filter);
      return {
        isError: !result.ready,
        text: result.ready ? JSON.stringify(result) : result.error.message,
        structuredContent: result,
      };
    },
  });
  const remove = server.addHook("agent.open.before", async ({ request }) => {
    const { capabilities } = request;
    if (request.purpose === "history" || !capabilities.tools ||
        capabilities.disabledTools.includes(tool.name) ||
        request.tools.some(existing => existing.name === tool.name)) return;
    const launch = { ...request, tools: [...request.tools, tool] };
    if (capabilities.appendSystemPrompt) {
      const snapshot = client.status();
      const node = snapshot.ready ? `Local mesh peer: ${snapshot.localPeerId}.` : "Mesh discovery is not ready yet.";
      launch.appendSystemPrompt = [...(request.appendSystemPrompt ?? []),
        `${node} Use mesh_discover_peers to select services by verified labels. Never substitute local execution.`];
    }
    return launch;
  });
  return () => {
    remove();
    client.stop();
  };
}
