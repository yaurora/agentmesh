import { placementFacts } from "../delivery/placement.js";
import type { InspectionConfig } from "./bridge.js";
import { admitsCaller, callerProjects, executionProjects } from "./access.js";

export const tools = [
  ["mesh_node_info", "Inspect host capabilities and allowed projects."],
  ["mesh_list_projects", "List projects available for inspection."],
  ["mesh_list_workspaces", "List workspaces in an allowed project."],
].map(([name, description]) => ({
  name, description, inputSchema: {
    type: "object", additionalProperties: false,
    properties: name === "mesh_list_workspaces" ? { projectId: { type: "string" } } :
      name === "mesh_node_info" ? {
        includeBases: { type: "boolean" }, projectId: { type: "string" }, baseCommit: { type: "string" },
      } : {},
    required: name === "mesh_list_workspaces" ? ["projectId"] : [],
  },
}));

export function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

export async function inspect(config: InspectionConfig, params: Record<string, unknown>, caller?: string) {
  const status = config.client.status();
  if (!status.ready) return { status: 503, error: { code: -32000, message: "Check agentmesh-node readiness." } };
  const { host } = config;
  const allowedProjectIds = callerProjects(config, caller);
  const args = params.arguments === undefined ? {} : params.arguments;
  const workspace = params.name === "mesh_list_workspaces";
  const denied = () => ({ status: 403, error: { code: -32003, message: "Use an allowed project ID. Paths are forbidden." } });
  if (!object(args)) return denied();
  const probe = caller && params.name === "mesh_node_info" && Object.keys(args).length === 2 &&
    typeof args.projectId === "string" && allowedProjectIds.includes(args.projectId) &&
    typeof args.baseCommit === "string" && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(args.baseCommit)
    ? { projectId: args.projectId, baseCommit: args.baseCommit } : undefined;
  if (!probe && Object.keys(args).some(key =>
      !(workspace && key === "projectId") &&
      !(caller && params.name === "mesh_node_info" && key === "includeBases" && typeof args.includeBases === "boolean"))) return denied();
  const projectId = args.projectId;
  function result(data: object) {
    const current = callerProjects(config, caller);
    if (!admitsCaller(config, caller) || allowedProjectIds.some(id => !current.includes(id))) return denied();
    return { status: 200, result: { content: [{ type: "text", text: JSON.stringify(data) }], structuredContent: data } };
  }
  if (workspace) {
    if (typeof projectId !== "string" || !allowedProjectIds.includes(projectId)) return denied();
    const rows = await host.listWorkspaces({ projectId });
    return result({ workspaces: rows.filter(row => row.projectId === projectId)
      .map(({ workspaceId, name, branch }) => ({ workspaceId, projectId, name, branch })) });
  }
  const info = params.name === "mesh_node_info" ? await host.getNodeCapabilities(args.includeBases === true) : null;
  const projects = (info ? info.allowlistedProjects : await host.listProjects())
    .filter(project => allowedProjectIds.includes(project.projectId))
    .map(({ projectId, name }) => ({ projectId, name }));
  if (!info) return result({ projects });
  const placement = info.placement === undefined ? undefined : placementFacts.parse(info.placement);
  const access = caller ? config.tasks?.workerAccess(caller, projects.map(p => p.projectId)) : undefined;
  if (placement && access) for (const provider of placement.providers) {
    provider.freeSlots = Math.min(provider.freeSlots ?? access.freeSlots, access.freeSlots);
  }
  if (probe) {
    if (!projects.some(project => project.projectId === probe.projectId)) return denied();
    if (placement) placement.bases = await host.hasCommit?.(probe.projectId, probe.baseCommit)
      ? { [probe.projectId]: probe.baseCommit } : {};
  } else if (placement?.bases) {
    placement.bases = Object.fromEntries(Object.entries(placement.bases)
      .filter(([projectId]) => projects.some(p => p.projectId === projectId)));
  }
  return result({
    ...(placement && { placement }),
    ...(caller && config.machines && { executionProjects: projects.map(p => p.projectId)
      .filter(id => executionProjects(config, caller).includes(id)) }),
    ...(access && { handoffs: access.handoffs }),
    peerId: status.localPeerId, runtime: info.runtime, version: info.version,
    providers: info.providers, profiles: info.profiles.map(({ id }) => ({ id })),
    supportsNativePairing: info.supportsNativePairing, allowlistedProjects: projects,
  });
}
