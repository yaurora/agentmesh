import { randomUUID } from "node:crypto";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { importPaseoAgentTeam, type TeamStateReplica } from "@agentmesh/core";
import {
  persistentTeamSchema, teamsImportRpc, teamsListRpc, teamsResolveConflictRpc, teamsSaveRpc,
  type PersistentTeam,
} from "../shared/teams";
import type { registerBridge } from "./bridge";

type Runtime = ReturnType<typeof registerBridge>;
const TEAMS_SCOPE = "scope:teams";

export function projectTeams(replica: TeamStateReplica) {
  const view = replica.view(TEAMS_SCOPE);
  const teams: PersistentTeam[] = [];
  for (const [entityId, fieldMap] of view.fields.entries()) {
    if (!entityId.startsWith("team:")) continue;
    const id = entityId.slice("team:".length);
    const raw = {
      id,
      slug: fieldMap.get("slug")?.value,
      name: fieldMap.get("name")?.value,
      leadMemberId: fieldMap.get("leadMemberId")?.value,
      process: fieldMap.get("process")?.value ?? ["plan", "build", "verify"],
      defaultTools: fieldMap.get("defaultTools")?.value ?? [],
      defaultSkills: fieldMap.get("defaultSkills")?.value ?? [],
      repositories: fieldMap.get("repositories")?.value ?? [],
      members: fieldMap.get("members")?.value,
      revision: [...fieldMap.values()].map(f => f.changeId.slice(0, 8)).sort().join("-") || "rev-0",
    };
    const parsed = persistentTeamSchema.safeParse(raw);
    if (parsed.success) teams.push(parsed.data);
  }
  teams.sort((a, b) => a.name.localeCompare(b.name));
  return {
    teams,
    conflicts: view.fieldConflicts,
    memoryCount: view.memory.length,
  };
}

export function registerTeams(server: PluginServerContext, runtime: Runtime) {
  server.handle(teamsListRpc, async (_, { paseo }) => {
    runtime.host.capture(paseo);
    const replica = await runtime.ensureTeamState();
    return projectTeams(replica);
  });

  server.handle(teamsSaveRpc, async (input, { paseo }) => {
    runtime.host.capture(paseo);
    const replica = await runtime.ensureTeamState();
    const id = input.id ?? `team-${randomUUID().slice(0, 8)}`;
    const current = projectTeams(replica).teams.find(t => t.id === id);
    if (current?.revision !== input.expectedRevision) throw new Error("Team changed. Review the latest revision.");
    const roster = new Map(input.members.map(m => [m.id, m]));
    if (roster.size !== input.members.length || !roster.has(input.leadMemberId) || roster.get(input.leadMemberId)?.reportsTo)
      throw new Error("Choose one lead and distinct members.");
    for (const member of input.members) {
      const visited = new Set<string>();
      let manager = member.reportsTo;
      while (manager) {
        if (!roster.has(manager) || visited.has(manager)) throw new Error("Invalid reporting line.");
        visited.add(manager);
        manager = roster.get(manager)?.reportsTo;
      }
    }
    const entityId = `team:${id}`;
    const fields: Array<[string, unknown]> = [
      ["slug", input.slug],
      ["name", input.name],
      ["leadMemberId", input.leadMemberId],
      ["process", input.process],
      ["defaultTools", input.defaultTools],
      ["defaultSkills", input.defaultSkills],
      ["repositories", input.repositories],
      ["members", input.members],
    ];
    const edits = fields.filter(([field, value]) => !current ||
      JSON.stringify(current[field as keyof PersistentTeam]) !== JSON.stringify(value));
    await replica.appendBatch(TEAMS_SCOPE, edits.map(([field, value]) => ({
      kind: "team-field", payload: { entityId, field, value },
    })), () => {
      if (projectTeams(replica).teams.find(t => t.id === id)?.revision !== input.expectedRevision)
        throw new Error("Team changed. Review the latest revision.");
    });
    const projected = projectTeams(replica).teams.find(t => t.id === id);
    if (!projected) throw new Error("Saved team failed projection validation.");
    return projected;
  });

  server.handle(teamsResolveConflictRpc, async (input, { paseo }) => {
    runtime.host.capture(paseo);
    const replica = await runtime.ensureTeamState();
    await replica.append({
      scope: TEAMS_SCOPE,
      kind: "team-field",
      parents: input.parents,
      payload: { entityId: input.entityId, field: input.field, value: input.value },
    });
    return { ok: true as const };
  });

  server.handle(teamsImportRpc, async ({ raw }, { paseo }) => {
    runtime.host.capture(paseo);
    const replica = await runtime.ensureTeamState();
    const { team, projectInstructions } = importPaseoAgentTeam(raw);
    const id = `team-${randomUUID().slice(0, 8)}`;
    const entityId = `team:${id}`;
    const fields: Array<[string, unknown]> = [
      ["slug", team.slug],
      ["name", team.name],
      ["leadMemberId", team.leadMemberId],
      ["process", team.process],
      ["defaultTools", team.defaultTools],
      ["defaultSkills", team.defaultSkills],
      ["repositories", team.repositories],
      ["members", team.members],
    ];
    await replica.appendBatch(TEAMS_SCOPE, fields.map(([field, value]) => ({
      kind: "team-field", payload: { entityId, field, value },
    })), () => {
      if (projectTeams(replica).teams.some(t => t.id === id)) throw new Error("Team already exists.");
    });
    const projected = projectTeams(replica).teams.find(t => t.id === id);
    if (!projected) throw new Error("Imported team failed projection validation.");
    const importedFolders: Record<string, string[]> = {};
    for (const [name, entry] of Object.entries(projectInstructions.members)) {
      importedFolders[name] = entry.ownedFolders;
    }
    return { team: projected, importedFolders };
  });
}
