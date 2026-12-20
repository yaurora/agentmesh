import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

const idSchema = z.string().regex(/^[\w-]{1,64}$/);
const slugSchema = z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/);
const peerSchema = z.string().regex(/^[\w-]{1,128}$/);
const repoIdSchema = z.string().min(3).max(256).refine(
  v => /^[a-z0-9.-]+\/[a-z0-9._/-]+$/.test(v) && !v.startsWith("/") && !v.includes("..") && !v.includes("@"),
);

// Profiles can target executors on another machine. Availability is checked on that worker.
export const executorLabels: Readonly<Record<string, string>> = {
  codex: "Codex", claude: "Claude Code", antigravity: "Antigravity", pi: "Pi",
};

export const providerChoiceInput = z.strictObject({
  provider: z.string().regex(/^[\w.-]{1,64}$/),
  model: z.string().regex(/^[\w.:/-]{1,128}$/).optional(),
  effort: z.enum(["low", "medium", "high", "xhigh"]).optional(),
});

export const placementRuleInput = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("pinned"), machines: z.array(peerSchema).min(1).max(32) }),
  z.strictObject({
    kind: z.literal("auto"),
    os: z.string().regex(/^[\w.-]{1,64}$/).optional(),
    hardware: z.array(z.string().min(1).max(64)).max(16).optional(),
  }),
]);

export const persistentMemberSchema = z.strictObject({
  id: idSchema,
  name: z.string().min(1).max(128),
  role: z.string().trim().min(1).max(128).optional(),
  avatar: z.enum(["User", "Code", "Search", "Shield", "Database", "Workflow"]).optional(),
  stack: z.string().trim().max(256).optional(),
  memoryInstructions: z.string().max(4096).optional(),
  instructions: z.string().max(16_384).default(""),
  providerChoices: z.array(providerChoiceInput).max(16).default([]),
  launchModePolicy: z.strictObject({
    modeId: z.string().regex(/^[\w.-]{1,64}$/).optional(),
    allowUnattended: z.boolean().optional(),
  }).default({}),
  requiredTools: z.array(z.string().regex(/^[\w.:-]{1,64}$/)).max(64).default([]),
  requiredSkills: z.array(z.string().regex(/^[\w.:-]{1,64}$/)).max(64).default([]),
  reportsTo: idSchema.optional(),
  placement: placementRuleInput.default({ kind: "auto" }),
  maxConcurrent: z.number().int().min(1).max(32).default(2),
});

export const persistentTeamSchema = z.strictObject({
  id: idSchema,
  slug: slugSchema,
  name: z.string().min(1).max(128),
  leadMemberId: idSchema,
  process: z.array(z.string().min(1).max(64)).max(16).default(["plan", "build", "verify"]),
  defaultTools: z.array(z.string().regex(/^[\w.:-]{1,64}$/)).max(64).default([]),
  defaultSkills: z.array(z.string().regex(/^[\w.:-]{1,64}$/)).max(64).default([]),
  repositories: z.array(repoIdSchema).max(128).default([]),
  members: z.array(persistentMemberSchema).min(1).max(64),
  revision: z.string().min(1).max(128),
});

export const teamFieldConflictSchema = z.strictObject({
  entityId: z.string().min(1).max(256),
  field: z.string().min(1).max(128),
  competing: z.array(z.strictObject({
    changeId: z.string().min(1).max(128),
    authorPeerId: peerSchema,
    value: z.unknown(),
  })).min(2),
});

export type PersistentTeam = z.output<typeof persistentTeamSchema>;
export type PersistentMember = z.output<typeof persistentMemberSchema>;
export type TeamFieldConflict = z.output<typeof teamFieldConflictSchema>;

export const teamsListRpc = defineRpc({
  name: "mesh.teams.list",
  input: z.strictObject({}),
  output: z.strictObject({
    teams: z.array(persistentTeamSchema),
    conflicts: z.array(teamFieldConflictSchema),
    memoryCount: z.number().int().nonnegative(),
  }),
});

export const teamsSaveRpc = defineRpc({
  name: "mesh.teams.save",
  input: z.strictObject({
    id: idSchema.optional(),
    expectedRevision: z.string().min(1).max(128).optional(),
    slug: slugSchema,
    name: z.string().min(1).max(128),
    leadMemberId: idSchema,
    process: z.array(z.string().min(1).max(64)).max(16).default(["plan", "build", "verify"]),
    defaultTools: z.array(z.string().regex(/^[\w.:-]{1,64}$/)).max(64).default([]),
    defaultSkills: z.array(z.string().regex(/^[\w.:-]{1,64}$/)).max(64).default([]),
    repositories: z.array(repoIdSchema).max(128).default([]),
    members: z.array(persistentMemberSchema).min(1).max(64),
  }),
  output: persistentTeamSchema,
});

export const teamsResolveConflictRpc = defineRpc({
  name: "mesh.teams.resolve-conflict",
  input: z.strictObject({
    entityId: z.string().min(1).max(256),
    field: z.string().min(1).max(128),
    parents: z.array(z.string().min(1).max(128)).min(2).max(32),
    value: z.unknown(),
  }),
  output: z.strictObject({ ok: z.literal(true) }),
});

export const teamsImportRpc = defineRpc({
  name: "mesh.teams.import",
  input: z.strictObject({
    raw: z.unknown(),
  }),
  output: z.strictObject({
    team: persistentTeamSchema,
    importedFolders: z.record(z.string(), z.array(z.string())),
  }),
});
