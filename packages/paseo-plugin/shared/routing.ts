import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";
import {
  nodeTagSchema,
  paseoProjectSummarySchema,
  paseoRouteKindSchema,
  serverIdSchema,
} from "./paseo-nodes";

const projectRefSchema = z.string().trim().min(1).max(256);
const selectorSchema = z.string().regex(/^[\w.-]{1,64}$/);
const CONTROLS_RE = /\p{Cc}/u;
const TRAVERSAL_RE = /(?:^|[\\/])\.\.(?:$|[\\/])/;

export const reposRootSchema = z
  .string()
  .trim()
  .min(1)
  .max(512)
  .refine(v => !CONTROLS_RE.test(v) && !v.startsWith("-") && !TRAVERSAL_RE.test(v), "Invalid reposRoot path.");

export const repoProvisionModeSchema = z.enum(["never", "bundle", "clone", "auto"]);
export type RepoProvisionMode = z.infer<typeof repoProvisionModeSchema>;

export const repoProvisionStrategySchema = z.enum(["bundle", "bundle-incremental", "clone"]);
export type RepoProvisionStrategy = z.infer<typeof repoProvisionStrategySchema>;

export const gitRefSchema = z
  .string()
  .regex(/^[A-Za-z0-9._/@^~-]{1,128}$/)
  .refine(v => !v.startsWith("-") && !v.includes("..") && !v.includes("@{"), "Invalid git ref.");

export const repoProvisionOptionsSchema = z.strictObject({
  ref: gitRefSchema.optional(),
  registerAsProject: z.boolean().optional(),
  sourceServerId: serverIdSchema.optional(),
  maxBundleBytes: z.number().int().min(1024 * 1024).max(2_147_483_648).optional(),
});
export type RepoProvisionOptions = z.infer<typeof repoProvisionOptionsSchema>;

export const hostRoleSchema = z.enum(["coordinator", "worker", "reserved"]);
export const hostOsSchema = z.enum(["darwin", "win32", "linux"]);
export const hostArchSchema = z.enum(["arm64", "x64"]);

export type HostRole = z.infer<typeof hostRoleSchema>;
export type HostOs = z.infer<typeof hostOsSchema>;
export type HostArch = z.infer<typeof hostArchSchema>;

export const hostRoutingPolicySchema = z.strictObject({
  role: hostRoleSchema.optional(),
  os: hostOsSchema.optional(),
  arch: hostArchSchema.optional(),
  maxConcurrent: z.number().int().min(0).max(32).optional(),
  drain: z.boolean().optional(),
  tags: z.array(nodeTagSchema).max(12).optional(),
  reposRoot: reposRootSchema.optional(),
  registerProvisionedRepos: z.boolean().optional(),
});
export type HostRoutingPolicy = z.infer<typeof hostRoutingPolicySchema>;

export const routingPolicyDefaultsSchema = z.strictObject({
  coordinatorMaxConcurrent: z.number().int().min(0).max(32),
  workerMaxConcurrent: z.number().int().min(0).max(32),
  preferOffload: z.boolean(),
});
export type RoutingPolicyDefaults = z.infer<typeof routingPolicyDefaultsSchema>;

export const routingPolicyViewSchema = z.strictObject({
  version: z.literal(2),
  defaults: routingPolicyDefaultsSchema,
  hostsByServerId: z.record(serverIdSchema, hostRoutingPolicySchema),
  projectAffinity: z.record(projectRefSchema, z.array(serverIdSchema).max(32)),
});
export type RoutingPolicyView = z.infer<typeof routingPolicyViewSchema>;

export const hostRoutingPatchSchema = z.strictObject({
  role: hostRoleSchema.nullable().optional(),
  os: hostOsSchema.nullable().optional(),
  arch: hostArchSchema.nullable().optional(),
  maxConcurrent: z.number().int().min(0).max(32).nullable().optional(),
  drain: z.boolean().nullable().optional(),
  tags: z.array(nodeTagSchema).max(12).optional(),
  reposRoot: reposRootSchema.nullable().optional(),
  registerProvisionedRepos: z.boolean().nullable().optional(),
});
export type HostRoutingPatch = z.infer<typeof hostRoutingPatchSchema>;

export const routingPolicyRpc = defineRpc({
  name: "mesh.routing-policy",
  input: z.discriminatedUnion("action", [
    z.strictObject({
      action: z.literal("get"),
    }),
    z.strictObject({
      action: z.literal("setHost"),
      serverId: serverIdSchema,
      patch: hostRoutingPatchSchema,
    }),
    z.strictObject({
      action: z.literal("setDefaults"),
      defaults: z.strictObject({
        coordinatorMaxConcurrent: z.number().int().min(0).max(32).optional(),
        workerMaxConcurrent: z.number().int().min(0).max(32).optional(),
        preferOffload: z.boolean().optional(),
      }),
    }),
    z.strictObject({
      action: z.literal("setProjectAffinity"),
      project: projectRefSchema,
      serverIds: z.array(serverIdSchema).max(32),
    }),
  ]),
  output: z.strictObject({
    trustBoundary: z.literal("coordinator-local-policy"),
    policy: routingPolicyViewSchema,
  }),
});

export const routeExecutionHintSchema = z.enum(["local", "offload", "any"]);
export type RouteExecutionHint = z.infer<typeof routeExecutionHintSchema>;

export const workspaceModeSchema = z.enum(["project", "ephemeral"]);
export type WorkspaceMode = z.infer<typeof workspaceModeSchema>;

export const routePlanInputSchema = z.strictObject({
  workspaceMode: workspaceModeSchema.optional(),
  project: projectRefSchema.optional(),
  executionHint: routeExecutionHintSchema.optional(),
  requiresLocalState: z.boolean().optional(),
  targetServerId: serverIdSchema.optional(),
  requiredOs: hostOsSchema.optional(),
  requiredArch: hostArchSchema.optional(),
  requiredTags: z.array(nodeTagSchema).max(12).optional(),
  preferredTags: z.array(nodeTagSchema).max(12).optional(),
  provider: selectorSchema.optional(),
  model: z.string().regex(/^[\w.:/-]{1,128}$/).optional(),
  modeId: selectorSchema.optional(),
  allowSelfDispatch: z.boolean().optional(),
  excludeServerIds: z.array(serverIdSchema).max(32).optional(),
  provisionRepo: repoProvisionModeSchema.optional(),
  provisionOptions: repoProvisionOptionsSchema.optional(),
}).superRefine((val, ctx) => {
  if (val.workspaceMode === "ephemeral" && val.project !== undefined) {
    ctx.addIssue({ code: "custom", path: ["project"], message: "project must be omitted when workspaceMode is 'ephemeral'." });
  }
  const prov = val.provisionRepo ?? "never";
  if (val.workspaceMode === "ephemeral" && prov !== "never") {
    ctx.addIssue({ code: "custom", path: ["provisionRepo"], message: "provisionRepo cannot be combined with workspaceMode: 'ephemeral'." });
  }
  if (prov === "never" && val.provisionOptions !== undefined) {
    ctx.addIssue({ code: "custom", path: ["provisionOptions"], message: "provisionOptions requires provisionRepo other than 'never'." });
  }
});
export type RoutePlanInput = z.infer<typeof routePlanInputSchema>;

export const routeDisqualificationCodeSchema = z.enum([
  "EXPLICIT_TARGET_MISMATCH",
  "NODE_OFFLINE",
  "NODE_APP_ONLY_UNAVAILABLE",
  "NODE_IDENTITY_MISMATCH",
  "HOST_RESERVED",
  "HOST_DRAINING",
  "PROJECT_NOT_FOUND",
  "PROJECT_AMBIGUOUS",
  "PROJECT_BLOCKED",
  "CAPABILITY_UNAVAILABLE",
  "OS_MISMATCH",
  "ARCH_MISMATCH",
  "TAG_MISMATCH",
  "LOAD_UNAVAILABLE",
  "AT_CAPACITY",
  "SELF_DISPATCH_DISABLED",
  "HOST_EXCLUDED",
  "PROJECTLESS_UNSUPPORTED",
]);
export type RouteDisqualificationCode = z.infer<typeof routeDisqualificationCodeSchema>;

export const routeCandidateEvaluationSchema = z.strictObject({
  serverId: serverIdSchema,
  hostName: z.string().min(1).max(80),
  eligible: z.boolean(),
  disqualifications: z.array(routeDisqualificationCodeSchema).max(20),
  effectiveRole: hostRoleSchema,
  effectiveOs: hostOsSchema.optional(),
  effectiveArch: hostArchSchema.optional(),
  routeKind: paseoRouteKindSchema.optional(),
  activeCount: z.number().int().nonnegative().optional(),
  maxConcurrent: z.number().int().min(0).max(32),
  utilizationRatio: z.number().min(0).max(1).optional(),
  projectAffinityRank: z.number().int().nonnegative().optional(),
  preferredTagMatches: z.number().int().nonnegative(),
  resolvedProject: paseoProjectSummarySchema.optional(),
  requiresRepoProvision: z.boolean().optional(),
});
export type RouteCandidateEvaluation = z.infer<typeof routeCandidateEvaluationSchema>;

export const routePlanOutputSchema = z.discriminatedUnion("action", [
  z.strictObject({
    action: z.literal("stay_in_session"),
    reasonCode: z.enum(["LOCAL_STATE_REQUIRED", "LOCAL_EXECUTION_HINT"]),
    reason: z.string().min(1).max(320),
    trustBoundary: z.literal("coordinator-local-policy"),
    candidates: z.array(routeCandidateEvaluationSchema).max(256),
  }),
  z.strictObject({
    action: z.literal("dispatch"),
    selectedServerId: serverIdSchema,
    selectedHostName: z.string().min(1).max(80),
    isSelf: z.boolean(),
    resolvedProject: paseoProjectSummarySchema.optional(),
    matchedRules: z.array(z.string().min(1).max(160)).max(16),
    trustBoundary: z.literal("coordinator-local-policy"),
    candidates: z.array(routeCandidateEvaluationSchema).max(256),
  }),
  z.strictObject({
    action: z.literal("blocked"),
    reasonCode: z.enum([
      "LOCAL_STATE_CONFLICT",
      "EXPLICIT_TARGET_UNAVAILABLE",
      "PROJECT_REQUIRED",
      "NO_ELIGIBLE_HOST",
    ]),
    reason: z.string().min(1).max(320),
    trustBoundary: z.literal("coordinator-local-policy"),
    candidates: z.array(routeCandidateEvaluationSchema).max(256),
  }),
]);
export type RoutePlanOutput = z.infer<typeof routePlanOutputSchema>;

export const planRouteRpc = defineRpc({
  name: "mesh.plan-route",
  input: routePlanInputSchema,
  output: routePlanOutputSchema,
});
