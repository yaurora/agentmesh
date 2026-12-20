import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { MeshError, NO_UNATTENDED_MODE } from "../client/errors.js";
import {
  type CapabilityManifest, type LaunchModePolicy, repositoryIdSchema, unattendedMode,
} from "./manifest.js";

const slugSchema = z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/);
const safeRelPath = z.string().min(1).max(256).refine(
  v => !v.startsWith("/") && !v.includes("..") && !v.includes("\\") && !/\s/.test(v),
  "Write scope paths must be repository-relative without spaces or '..'.",
);

export const providerChoiceSchema = z.strictObject({
  provider: z.string().regex(/^[\w.-]{1,64}$/),
  model: z.string().regex(/^[\w.:/-]{1,128}$/).optional(),
  effort: z.enum(["low", "medium", "high", "xhigh"]).optional(),
});

export const placementRuleSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("pinned"), machines: z.array(z.string().regex(/^[\w-]{1,128}$/)).min(1).max(32) }),
  z.strictObject({
    kind: z.literal("auto"),
    os: z.string().regex(/^[\w.-]{1,64}$/).optional(),
    hardware: z.array(z.string().min(1).max(64)).max(16).optional(),
  }),
]);

export const teamMemberSchema = z.strictObject({
  id: z.string().regex(/^[\w-]{1,64}$/),
  name: z.string().min(1).max(128),
  role: z.string().trim().min(1).max(128).optional(),
  avatar: z.enum(["User", "Code", "Search", "Shield", "Database", "Workflow"]).optional(),
  stack: z.string().trim().max(256).optional(),
  memoryInstructions: z.string().max(4096).optional(),
  instructions: z.string().max(16_384).default(""),
  providerChoices: z.array(providerChoiceSchema).max(16).default([]),
  launchModePolicy: z.strictObject({
    modeId: z.string().regex(/^[\w.-]{1,64}$/).optional(),
    allowUnattended: z.boolean().optional(),
  }).default({}),
  requiredTools: z.array(z.string().regex(/^[\w.:-]{1,64}$/)).max(64).default([]),
  requiredSkills: z.array(z.string().regex(/^[\w.:-]{1,64}$/)).max(64).default([]),
  reportsTo: z.string().regex(/^[\w-]{1,64}$/).optional(),
  placement: placementRuleSchema.default({ kind: "auto" }),
  maxConcurrent: z.number().int().min(1).max(32).default(2),
});

export const teamRecordSchema = z.strictObject({
  id: z.string().regex(/^[\w-]{1,64}$/),
  slug: slugSchema,
  name: z.string().min(1).max(128),
  leadMemberId: z.string().regex(/^[\w-]{1,64}$/),
  process: z.array(z.string().min(1).max(64)).max(16).default(["plan", "build", "verify"]),
  defaultTools: z.array(z.string().regex(/^[\w.:-]{1,64}$/)).max(64).default([]),
  defaultSkills: z.array(z.string().regex(/^[\w.:-]{1,64}$/)).max(64).default([]),
  repositories: z.array(repositoryIdSchema).max(128).default([]),
  members: z.array(teamMemberSchema).min(1).max(64),
  revision: z.string().min(1).max(128),
});

export const teamMemorySchema = z.strictObject({
  id: z.string().min(1).max(128),
  teamId: z.string().regex(/^[\w-]{1,64}$/),
  memberId: z.string().regex(/^[\w-]{1,64}$/).optional(),
  repositoryId: repositoryIdSchema.optional(),
  text: z.string().min(1).max(4096),
  authorPeerId: z.string().regex(/^[\w-]{1,128}$/),
});

export const projectMemberInstructionSchema = z.strictObject({
  ownedFolders: z.array(safeRelPath).max(64).default([]),
  instructions: z.string().max(16_384).default(""),
  checks: z.array(z.string().min(1).max(256)).max(32).default([]),
  allowedProviders: z.array(z.string().regex(/^[\w.-]{1,64}$/)).max(16).optional(),
  allowedTools: z.array(z.string().regex(/^[\w.:-]{1,64}$/)).max(64).optional(),
});

export const projectInstructionsSchema = z.strictObject({
  members: z.record(z.string().min(1).max(128), projectMemberInstructionSchema),
});

export type TeamMemberRecord = z.infer<typeof teamMemberSchema>;
export type TeamRecord = z.infer<typeof teamRecordSchema>;
export type TeamMemoryRecord = z.infer<typeof teamMemorySchema>;
export type ProjectInstructions = z.infer<typeof projectInstructionsSchema>;

export interface MachineDefaults {
  defaultProvider: string;
  defaultModel?: string | undefined;
  defaultEffort?: "low" | "medium" | "high" | "xhigh" | undefined;
}

export interface ResolvedMemberSettings {
  provider: string;
  providerSource: "member" | "machine";
  model: string;
  modelSource: "member" | "machine" | "provider-default";
  effort: "low" | "medium" | "high" | "xhigh" | undefined;
  effortSource: "member" | "machine" | "unset";
  launchMode: string;
  launchModeSource: "member" | "reviewed-auto" | "provider-default";
}

export function resolveMemberSettings(
  member: TeamMemberRecord,
  manifest: CapabilityManifest,
  machineDefaults: MachineDefaults,
): ResolvedMemberSettings {
  let provider: string | undefined;
  let providerSource: "member" | "machine" = "machine";
  let model: string | undefined;
  let modelSource: "member" | "machine" | "provider-default" = "provider-default";
  let effort: ResolvedMemberSettings["effort"];
  let effortSource: ResolvedMemberSettings["effortSource"] = "unset";

  if (member.providerChoices.length) {
    const matched = member.providerChoices.find(choice => {
      const cap = manifest.providers.find(p => p.id === choice.provider && p.ready && unattendedMode(member.launchModePolicy, p.modes));
      if (!cap) return false;
      return !choice.model || cap.models.includes(choice.model);
    });
    if (!matched) {
      throw new MeshError("SPAWN_REJECTED", `No allowed unattended provider for ${member.name} on ${manifest.peerId}.`, 400);
    }
    provider = matched.provider;
    providerSource = "member";
    if (matched.model) { model = matched.model; modelSource = "member"; }
    if (matched.effort) { effort = matched.effort; effortSource = "member"; }
  } else {
    const ready = manifest.providers.filter(p => p.ready && unattendedMode(member.launchModePolicy, p.modes));
    provider = ready.find(p => p.id === machineDefaults.defaultProvider)?.id ?? ready[0]?.id;
    if (!provider) throw new MeshError("SPAWN_REJECTED", "No unattended provider on " + manifest.peerId);
    providerSource = "machine";
  }

  const cap = manifest.providers.find(p => p.id === provider && p.ready);
  if (!cap) {
    throw new MeshError("SPAWN_REJECTED", `Provider "${provider}" is signed out or not ready on ${manifest.peerId}.`, 503);
  }
  if (!model) {
    if (machineDefaults.defaultModel && cap.models.includes(machineDefaults.defaultModel)) {
      model = machineDefaults.defaultModel;
      modelSource = "machine";
    } else if (cap.defaultModel) {
      model = cap.defaultModel;
      modelSource = "provider-default";
    } else if (cap.models[0]) {
      model = cap.models[0];
      modelSource = "provider-default";
    } else {
      throw new MeshError("SPAWN_REJECTED", `Provider "${provider}" has no selectable model on ${manifest.peerId}.`, 400);
    }
  }
  if (!effort && machineDefaults.defaultEffort) {
    effort = machineDefaults.defaultEffort;
    effortSource = "machine";
  }

  const modePolicy: LaunchModePolicy = member.launchModePolicy;
  const mode = unattendedMode(modePolicy, cap.modes);
  if (!mode) throw new MeshError("SPAWN_REJECTED", NO_UNATTENDED_MODE);
  return {
    provider, providerSource,
    model, modelSource,
    effort, effortSource,
    launchMode: mode.modeId, launchModeSource: mode.source,
  };
}

export interface ExistingSession {
  sessionId: string;
  memberId: string;
  taskId: string;
  peerId: string;
}

export interface RankedPlacement {
  peerId: string;
  provider: string;
  model: string;
  continueSessionId?: string | undefined;
  hasExistingClone: boolean;
  loadRatio: number;
  reason: string;
}

export interface PlacementResult {
  eligible: RankedPlacement[];
  ineligible: Array<{ peerId: string; reasons: string[] }>;
  waitingReason?: string | undefined;
}

function evaluateHost(
  member: TeamMemberRecord,
  repositoryId: string,
  manifest: CapabilityManifest,
  existingSessions: readonly ExistingSession[],
  taskId: string,
): { ok: true; ranked: RankedPlacement } | { ok: false; reasons: string[] } {
  const reasons: string[] = [];
  if (manifest.load.active >= manifest.load.max) reasons.push("No free session slots");

  if (member.placement.kind === "auto") {
    if (member.placement.os && manifest.os !== member.placement.os) reasons.push(`Requires OS ${member.placement.os}`);
    for (const hw of member.placement.hardware ?? []) {
      if (!manifest.hardware.includes(hw)) reasons.push(`Missing hardware label ${hw}`);
    }
  }
  for (const t of member.requiredTools) {
    if (!manifest.tools.includes(t)) reasons.push(`Missing tool ${t}`);
  }
  for (const s of member.requiredSkills) {
    if (!manifest.skills.includes(s)) reasons.push(`Missing skill ${s}`);
  }
  const hasExistingClone = manifest.repositories.includes(repositoryId);
  if (!hasExistingClone && !manifest.allowClone) {
    reasons.push("Repository not bound and auto-clone is off");
  }

  // Provider check
  let provider: string | undefined;
  let model: string | undefined;
  if (member.providerChoices.length) {
    const match = member.providerChoices.find(c => {
      const p = manifest.providers.find(x => x.id === c.provider && x.ready && unattendedMode(member.launchModePolicy, x.modes));
      return !!p && (!c.model || p.models.includes(c.model));
    });
    if (!match) reasons.push("No allowed unattended provider/model");
    else {
      provider = match.provider;
      const cap = manifest.providers.find(x => x.id === match.provider)!;
      model = match.model ?? cap.defaultModel ?? cap.models[0] ?? "default";
    }
  } else {
    const ready = manifest.providers.find(p => p.ready && unattendedMode(member.launchModePolicy, p.modes));
    if (!ready) reasons.push("No ready unattended provider on machine");
    else {
      provider = ready.id;
      model = ready.defaultModel ?? ready.models[0] ?? "default";
    }
  }

  if (reasons.length) return { ok: false, reasons };

  const existing = existingSessions.find(s => s.memberId === member.id && s.taskId === taskId && s.peerId === manifest.peerId);
  const loadRatio = manifest.load.active / manifest.load.max;
  const parts = [
    existing ? "Continuing existing session" : undefined,
    hasExistingClone ? "Existing clone" : "Will clone repo",
    `${provider}/${model}`,
    `${manifest.load.active}/${manifest.load.max} load`,
  ].filter(Boolean);

  return {
    ok: true,
    ranked: {
      peerId: manifest.peerId,
      provider: provider!,
      model: model!,
      ...(existing ? { continueSessionId: existing.sessionId } : {}),
      hasExistingClone,
      loadRatio,
      reason: parts.join(" · "),
    },
  };
}

/**
 * ADR-0008 deterministic placement & ranking:
 * - Pinned: evaluates listed machines strictly in pinned order.
 * - Auto: filters by hard requirements and ranks by (1) existing task session, (2) existing clone, (3) lower load, (4) owner order.
 */
export function rankMemberPlacement(input: {
  member: TeamMemberRecord;
  repositoryId: string;
  taskId: string;
  existingSessions: readonly ExistingSession[];
  manifests: readonly CapabilityManifest[];
  machineOrder?: readonly string[] | undefined;
  activeMemberSessions?: number | undefined;
}): PlacementResult {
  const { member, repositoryId, taskId, existingSessions, manifests } = input;
  const order = input.machineOrder ?? [];
  if ((input.activeMemberSessions ?? 0) >= member.maxConcurrent) {
    return {
      eligible: [],
      ineligible: [],
      waitingReason: `${member.name} reached concurrency limit (${member.maxConcurrent}).`,
    };
  }

  const byPeer = new Map(manifests.map(m => [m.peerId, m]));
  const eligible: RankedPlacement[] = [];
  const ineligible: Array<{ peerId: string; reasons: string[] }> = [];

  if (member.placement.kind === "pinned") {
    for (const peerId of member.placement.machines) {
      const m = byPeer.get(peerId);
      if (!m) {
        ineligible.push({ peerId, reasons: ["Pinned machine offline or unavailable"] });
        continue;
      }
      const ev = evaluateHost(member, repositoryId, m, existingSessions, taskId);
      if (ev.ok) eligible.push(ev.ranked);
      else ineligible.push({ peerId, reasons: ev.reasons });
    }
    return {
      eligible,
      ineligible,
      ...(eligible.length === 0 ? {
        waitingReason: `Waiting for pinned machine (${member.placement.machines.join(", ")}): ${ineligible.map(i => `${i.peerId}: ${i.reasons.join(", ")}`).join("; ")}`,
      } : {}),
    };
  }

  for (const m of manifests) {
    const ev = evaluateHost(member, repositoryId, m, existingSessions, taskId);
    if (ev.ok) eligible.push(ev.ranked);
    else ineligible.push({ peerId: m.peerId, reasons: ev.reasons });
  }

  const orderIndex = (peerId: string) => {
    const idx = order.indexOf(peerId);
    return idx === -1 ? Number.MAX_SAFE_INTEGER : idx;
  };
  eligible.sort((a, b) => {
    const sessDiff = Number(!!b.continueSessionId) - Number(!!a.continueSessionId);
    if (sessDiff !== 0) return sessDiff;
    const cloneDiff = Number(b.hasExistingClone) - Number(a.hasExistingClone);
    if (cloneDiff !== 0) return cloneDiff;
    if (a.loadRatio !== b.loadRatio) return a.loadRatio - b.loadRatio;
    const ordDiff = orderIndex(a.peerId) - orderIndex(b.peerId);
    if (ordDiff !== 0) return ordDiff;
    return a.peerId.localeCompare(b.peerId);
  });

  return {
    eligible,
    ineligible,
    ...(eligible.length === 0 ? { waitingReason: `No eligible mesh machine meets requirements for ${member.name}.` } : {}),
  };
}

/** Receiving-machine dispatch verification: refuses stale/signed-out provider with no substitution or fallback. */
export function recheckDispatch(
  member: TeamMemberRecord,
  request: { provider: string; model: string; repositoryId: string },
  liveManifest: CapabilityManifest,
) {
  const cap = liveManifest.providers.find(p => p.id === request.provider);
  if (!cap || !cap.ready) {
    throw new MeshError("SPAWN_REJECTED", `Provider "${request.provider}" is signed out or not ready on ${liveManifest.peerId}.`, 503);
  }
  if (!unattendedMode(member.launchModePolicy, cap.modes))
    throw new MeshError("SPAWN_REJECTED", NO_UNATTENDED_MODE);
  if (!cap.models.includes(request.model)) {
    throw new MeshError("SPAWN_REJECTED", `Model "${request.model}" is unavailable for "${request.provider}" on ${liveManifest.peerId}.`, 400);
  }
  if (member.providerChoices.length && !member.providerChoices.some(c => c.provider === request.provider && (!c.model || c.model === request.model))) {
    throw new MeshError("SPAWN_REJECTED", `Provider/model "${request.provider}/${request.model}" is not allowed for ${member.name}.`, 403);
  }
  if (!liveManifest.repositories.includes(request.repositoryId) && !liveManifest.allowClone) {
    throw new MeshError("SPAWN_REJECTED", `Repository "${request.repositoryId}" is missing and auto-clone is disabled on ${liveManifest.peerId}.`, 400);
  }
  for (const tool of member.requiredTools) {
    if (!liveManifest.tools.includes(tool)) {
      throw new MeshError("SPAWN_REJECTED", `Required tool "${tool}" is absent on ${liveManifest.peerId}.`, 400);
    }
  }
  return true;
}

export function requiresReReview(runPinnedTeamRevision: string, currentTeamRevision: string) {
  return runPinnedTeamRevision !== currentTeamRevision;
}

/** Select team & member memory strictly scoped to the session's repository ID. */
export function selectMemoryForSession(
  records: readonly TeamMemoryRecord[],
  teamId: string,
  memberId: string,
  repositoryId: string,
): TeamMemoryRecord[] {
  return records.filter(r =>
    r.teamId === teamId &&
    (!r.memberId || r.memberId === memberId) &&
    (!r.repositoryId || r.repositoryId === repositoryId),
  );
}

/** Read `.agentmesh/teams/<team-slug>.json` from a repository root (returns undefined when absent). */
export async function loadProjectInstructions(repoRoot: string, teamSlug: string): Promise<ProjectInstructions | undefined> {
  const slug = slugSchema.parse(teamSlug);
  const file = join(repoRoot, ".agentmesh", "teams", `${slug}.json`);
  let raw: string;
  try {
    raw = await readFile(file, "utf8");
  } catch (err: any) {
    if (err?.code === "ENOENT") return undefined;
    throw err;
  }
  return projectInstructionsSchema.parse(JSON.parse(raw));
}

export interface MergedMemberPolicy {
  memberId: string;
  instructions: string;
  checks: string[];
  writeScope: string[];
  allowedProviders: string[];
  allowedTools: string[];
}

/**
 * Combine persistent team definition with repository project instructions.
 * Strict narrow-only invariant: project instructions can narrow providers/tools/scope but NEVER widen them.
 */
export function mergeProjectInstructions(team: TeamRecord, project: ProjectInstructions) {
  const unknownMembers: string[] = [];
  const warnings: string[] = [];
  const byNameOrId = new Map<string, TeamMemberRecord>();
  for (const m of team.members) {
    byNameOrId.set(m.id, m);
    byNameOrId.set(m.name, m);
  }

  const matched = new Map<string, z.infer<typeof projectMemberInstructionSchema>>();
  for (const [key, entry] of Object.entries(project.members)) {
    const member = byNameOrId.get(key);
    if (!member) {
      unknownMembers.push(key);
      continue;
    }
    matched.set(member.id, entry);
  }

  const members = new Map<string, MergedMemberPolicy>();
  for (const m of team.members) {
    const extra = matched.get(m.id);
    const teamProviders = m.providerChoices.map(c => c.provider);
    const teamTools = [...new Set([...team.defaultTools, ...m.requiredTools])];

    let allowedProviders = [...teamProviders];
    if (extra?.allowedProviders) {
      if (teamProviders.length) {
        const widened = extra.allowedProviders.filter(p => !teamProviders.includes(p));
        if (widened.length) warnings.push(`${m.name}: ignored widened providers (${widened.join(", ")})`);
        allowedProviders = extra.allowedProviders.filter(p => teamProviders.includes(p));
      } else {
        allowedProviders = [...extra.allowedProviders];
      }
    }

    let allowedTools = [...teamTools];
    if (extra?.allowedTools) {
      if (teamTools.length) {
        const widened = extra.allowedTools.filter(t => !teamTools.includes(t));
        if (widened.length) warnings.push(`${m.name}: ignored widened tools (${widened.join(", ")})`);
        allowedTools = extra.allowedTools.filter(t => teamTools.includes(t));
      } else {
        allowedTools = [...extra.allowedTools];
      }
    }

    const instructions = [m.instructions, m.memoryInstructions, extra?.instructions].filter(Boolean).join("\n\n");
    members.set(m.id, {
      memberId: m.id,
      instructions,
      checks: extra?.checks ?? [],
      writeScope: extra?.ownedFolders ?? [],
      allowedProviders,
      allowedTools,
    });
  }

  return { members, unknownMembers, warnings };
}

const legacyRoleSchema = z.object({
  id: z.string().min(1).max(64).optional(),
  name: z.string().min(1).max(128),
  provider: z.string().regex(/^[\w.-]{1,64}$/).optional(),
  model: z.string().regex(/^[\w.:/-]{1,128}$/).optional(),
  effort: z.enum(["low", "medium", "high", "xhigh"]).optional(),
  instructions: z.string().max(16_384).optional(),
  folders: z.array(safeRelPath).max(64).optional(),
});

const legacyTeamSchema = z.object({
  name: z.string().min(1).max(128),
  orchestrator: z.string().min(1).max(128).optional(),
  roles: z.array(legacyRoleSchema).min(1).max(64),
});

/** One-time import from a `paseo-agent-team` JSON file (`.agents/teams/`). Not kept in sync. */
export function importPaseoAgentTeam(raw: unknown): {
  team: Omit<TeamRecord, "id" | "revision">;
  projectInstructions: ProjectInstructions;
} {
  const parsed = legacyTeamSchema.parse(raw);
  const slug = parsed.name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 64) || "imported-team";
  const members: TeamMemberRecord[] = parsed.roles.map((r, i) => {
    const id = (r.id ?? r.name.toLowerCase().replace(/[^a-z0-9]+/g, "-")).replace(/^-+|-+$/g, "") || `member-${i + 1}`;
    return teamMemberSchema.parse({
      id,
      name: r.name,
      instructions: r.instructions ?? "",
      providerChoices: r.provider ? [{ provider: r.provider, ...(r.model ? { model: r.model } : {}), ...(r.effort ? { effort: r.effort } : {}) }] : [],
      launchModePolicy: { allowUnattended: false },
      placement: { kind: "auto" },
      maxConcurrent: 2,
    });
  });

  const lead = members.find(m => m.id === parsed.orchestrator || m.name === parsed.orchestrator) ?? members[0]!;
  for (const m of members) {
    if (m.id !== lead.id) m.reportsTo = lead.id;
  }

  const instrMembers: ProjectInstructions["members"] = {};
  for (const r of parsed.roles) {
    if (r.folders?.length) {
      instrMembers[r.name] = { ownedFolders: r.folders, instructions: "", checks: [] };
    }
  }

  return {
    team: {
      slug,
      name: parsed.name,
      leadMemberId: lead.id,
      process: ["plan", "build", "verify"],
      defaultTools: [],
      defaultSkills: [],
      repositories: [],
      members,
    },
    projectInstructions: { members: instrMembers },
  };
}
