import { MeshError, placementRequest, recommendWorkers } from "@agentmesh/core";
import { matchWorkersRpc, remoteInfo, workerRpc } from "../shared/discovery";
import { defineAgentTool, type PluginServerContext } from "@getpaseo/plugin/server";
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
        const result = await recommendWorkers(client, input);
        if (client !== runtime.client) throw new MeshError("UNREADY", "Mesh host changed. Request fresh recommendations.");
        const excluded = result.excluded.map(entry => {
          if (entry.reason !== "FORBIDDEN" && entry.reason !== "UNAUTHORIZED") return entry;
          const check = entry.reason === "FORBIDDEN" ? "Check mesh policy for this caller and service."
            : "Check the configured mesh credentials.";
          return { ...entry, guidance: `Worker inspection denied for mcp://${result.service}. ${check} Project access and worker availability are unverified.` };
        });
        const structuredContent = { ...result, excluded };
        return { isError: false, structuredContent, text: JSON.stringify(structuredContent) };
      } catch (error) {
        return { isError: true, text: error instanceof MeshError ? error.message : "Check worker discovery and host access." };
      }
    },
  });
}

export function registerWorkerInspection(server: PluginServerContext, runtime: ReturnType<typeof registerBridge>) {
  async function worker(peerId: string, service: string, includeBases = false) {
    const { client } = runtime;
    if (!client) throw new Error("Wait for discovery.");
    await client.refresh();
    const current = () => {
      const snapshot = client.snapshot({ type: "mcp" });
      if (client !== runtime.client || !snapshot.ready || snapshot.localPeerId === peerId ||
          !snapshot.peers.some(p => p.peerId === peerId && p.services.some(s => s.name === service)))
        throw new Error("Refresh Machines and select an advertised service.");
      return snapshot.localPeerId;
    };
    const caller = current();
    const { handoffs, ...info } = remoteInfo.parse(await client.callMcp(peerId, service, "mesh_node_info", includeBases ? { includeBases } : {}));
    if (info.peerId !== peerId || caller !== current()) throw new Error("Verify machine identity.");
    const grants = info.allowlistedProjects.map(({ projectId }) => {
      const remote = handoffs?.filter(rule => rule.projectId === projectId);
      const local = runtime.values?.recovery.filter(rule => rule.peerId === peerId && rule.projectId === projectId);
      const source = remote?.length === 1 ? remote[0] : undefined;
      const destination = local?.length === 1 ? local[0] : undefined;
      return { projectId, remote: source?.mode, local: destination?.mode,
        matched: !!source && !!destination && source.repositoryId === destination.repositoryId };
    });
    return { ...info, handoffs: grants };
  }
  server.handle(workerRpc, async ({ peerId, service, includeBases }) => {
    try { return await worker(peerId, service, includeBases); }
    catch (error) {
      if (error instanceof MeshError && (error.status === 401 || error.status === 403)) return { denied: true as const };
      throw error;
    }
  });
  server.handle(matchWorkersRpc, async input => {
    const { client } = runtime;
    if (!client) throw new Error("Wait for discovery.");
    const result = await recommendWorkers(client, { ...input, runtime: "paseo", minFreeSlots: 1 });
    if (client !== runtime.client) throw new Error("Refresh after host change.");
    return matchWorkersRpc.output.parse(result);
  });
  return worker;
}
