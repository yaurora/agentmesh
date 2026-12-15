import { MeshError, placementRequest, recommendWorkers } from "@agentmesh/core";
import { defineAgentTool } from "@getpaseo/plugin/server";
import type { registerBridge } from "./bridge";

export function placementTool(runtime: ReturnType<typeof registerBridge>) {
  return defineAgentTool({
    name: "mesh_recommend_workers",
    description: "Inspect eligible MCP workers for an allowed project. Recommendations grant no authority and start no tasks. Unknown capacity and cost are null.",
    input: placementRequest,
    async execute(input, { paseo }) {
      runtime.host.capture(paseo);
      const client = runtime.client;
      try {
        if (!client) throw new MeshError("UNREADY", "Check mesh bridge readiness.");
        const structuredContent = await recommendWorkers(client, input);
        if (client !== runtime.client) throw new MeshError("UNREADY", "Mesh host changed. Request fresh recommendations.");
        return { isError: false, structuredContent, text: JSON.stringify(structuredContent) };
      } catch (error) {
        return { isError: true, text: error instanceof MeshError ? error.message : "Check worker discovery and host access." };
      }
    },
  });
}
