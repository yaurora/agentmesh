import { z } from "zod";
import type { AgentMeshClient } from "../client/discovery.js";
import { MeshError } from "../client/errors.js";

const id = z.string().regex(/^[\w-][\w.-]{0,127}$/);
const commit = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/);
const model = z.string().regex(/^[\w.:/-]{1,256}$/);
const provider = z.strictObject({
  id, freeSlots: z.int().nonnegative().optional(), models: z.array(model).max(256).optional(),
  costMicrosUSD: z.int().nonnegative().optional(), suitability: z.number().min(0).max(1).optional(),
});
export const placementFacts = z.strictObject({
  providers: z.array(provider).max(256).refine(list => new Set(list.map(p => p.id)).size === list.length),
  tools: z.array(id).max(256).optional(), isolation: z.boolean().optional(),
  bases: z.record(id, commit).optional(), enforcesSpendLimit: z.boolean().optional(),
});
export type PlacementFacts = z.infer<typeof placementFacts>;
const preference = z.enum(["suitability", "availability", "cost"]);

export const placementRequest = z.strictObject({
  projectId: id, serviceName: id.optional(), labels: z.record(id, z.string().max(256)).optional(),
  baseCommit: commit.optional(), tools: z.array(id).max(64).optional(), model: model.optional(),
  isolation: z.boolean().optional(), requiresSpendLimit: z.boolean().optional(),
  preferences: z.array(preference).max(3).optional(),
  runtime: id.optional(), provider: id.optional(), minFreeSlots: z.int().positive().optional(),
});
export type PlacementRequest = z.infer<typeof placementRequest>;
const info = z.object({
  peerId: id, runtime: id, providers: z.array(id).max(256),
  executionProjects: z.array(id).optional(),
  allowlistedProjects: z.array(z.object({ projectId: id })), placement: placementFacts.optional(),
});

interface Worker {
  peerId: string;
  provider: string;
  freeSlots: number | null;
  costMicrosUSD: number | null;
  suitability: number | null;
}

export async function recommendWorkers(client: AgentMeshClient, request: PlacementRequest, eligible?: (local: string, peer: string, service: string) => boolean) {
  const input = placementRequest.parse(request);
  await client.refresh();
  const snapshot = client.snapshot({ type: "mcp", ...(input.labels && { labels: input.labels }) });
  if (!snapshot.ready) throw new MeshError("UNREADY", "Refresh mesh discovery before choosing a worker.");
  const service = input.serviceName ?? "paseo";
  const peers = snapshot.peers.filter(p => p.peerId !== snapshot.localPeerId && p.services.some(item => item.name === service) &&
    (!eligible || eligible(snapshot.localPeerId, p.peerId, service)));
  if (peers.length > 32) throw new MeshError("UNREADY", "Narrow the worker search with verified labels.");
  const preferences = input.preferences ?? ["suitability", "availability", "cost"];
  const workers: Worker[] = [];
  const excluded: { peerId: string; reason: string }[] = [];
  await Promise.all(peers.map(async ({ peerId }) => {
    const reject = (reason: string) => { excluded.push({ peerId, reason }); };
    try {
      const data = info.safeParse(await client.callMcp(peerId, service, "mesh_node_info", input.baseCommit ? { projectId: input.projectId, baseCommit: input.baseCommit } : {}));
      if (!data.success || data.data.peerId !== peerId) return reject("Invalid worker identity or capabilities");
      const host = data.data;
      if (input.runtime && host.runtime !== input.runtime) return reject("Runtime unavailable");
      if (!host.allowlistedProjects.some(project => project.projectId === input.projectId)) return reject("Project unavailable");
      if (host.executionProjects && !host.executionProjects.includes(input.projectId)) return reject("Execution disabled on this machine");
      const facts = host.placement;
      if (input.baseCommit && facts?.bases?.[input.projectId] !== input.baseCommit) return reject("Unverified base");
      if (input.tools?.some(tool => !facts?.tools?.includes(tool))) return reject("Required tool unavailable");
      if (input.isolation && !facts?.isolation) return reject("Isolation unavailable");
      if (input.requiresSpendLimit && !facts?.enforcesSpendLimit) return reject("Spend enforcement unavailable");
      const available: PlacementFacts["providers"] = facts?.providers ?? [...new Set(host.providers)].map(id => ({ id }));
      const matching = available.filter(p => host.providers.includes(p.id) && (!input.provider || p.id === input.provider)
        && (!input.model || p.models?.includes(input.model)));
      if (!matching.length) return reject("Provider or model unavailable");
      const eligible = matching.filter(p => p.freeSlots === undefined ? !input.minFreeSlots :
        p.freeSlots >= (input.minFreeSlots ?? 1));
      if (!eligible.length) return reject("Insufficient or unknown capacity");
      for (const p of eligible) workers.push({
        peerId, provider: p.id, freeSlots: p.freeSlots ?? null,
        costMicrosUSD: p.costMicrosUSD ?? null, suitability: p.suitability ?? null,
      });
    } catch (error) {
      reject(error instanceof MeshError ? error.code : "Inspection unavailable");
    }
  }));
  // The inspected host may have changed while downstream MCP calls were in flight.
  const current = client.snapshot({ type: "mcp", ...(input.labels && { labels: input.labels }) });
  if (!current.ready || current.localPeerId !== snapshot.localPeerId ||
      workers.some(w => (eligible && !eligible(current.localPeerId, w.peerId, service)) ||
        !current.peers.some(p => p.peerId === w.peerId && p.services.some(s => s.name === service)))) {
    throw new MeshError("UNREADY", "Mesh identity or eligibility changed. Refresh the worker search.");
  }
  workers.sort((a, b) => {
    for (const key of preferences) {
      const field = key === "availability" ? "freeSlots" : key === "cost" ? "costMicrosUSD" : "suitability";
      const left = a[field], right = b[field];
      if (left === right) continue;
      if (left === null) return 1;
      if (right === null) return -1;
      return key === "cost" ? left - right : right - left;
    }
    return a.peerId.localeCompare(b.peerId) || a.provider.localeCompare(b.provider);
  });
  excluded.sort((a, b) => a.peerId.localeCompare(b.peerId));
  return { service, preferences, workers, excluded };
}
