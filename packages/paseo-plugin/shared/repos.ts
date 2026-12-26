import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";
import { nodeTagSchema, paseoProjectKindSchema, serverIdSchema } from "./paseo-nodes";
import {
  hostArchSchema,
  hostOsSchema,
  repoProvisionModeSchema,
  repoProvisionOptionsSchema,
  repoProvisionStrategySchema,
  routeExecutionHintSchema,
  workspaceModeSchema,
} from "./routing";

const projectRefSchema = z.string().trim().min(1).max(256);

export const blockedProjectRuleSchema = z.strictObject({
  serverId: serverIdSchema,
  project: projectRefSchema,
  blockedAt: z.number().int().nonnegative(),
});
export type BlockedProjectRule = z.infer<typeof blockedProjectRuleSchema>;

export const discoveredHostProjectSchema = z.strictObject({
  serverId: serverIdSchema,
  hostName: z.string().min(1).max(80),
  projectId: z.string().min(1).max(128),
  name: z.string().min(1).max(120),
  rootPath: z.string().min(1).max(1024),
  kind: paseoProjectKindSchema,
  blocked: z.boolean(),
});
export type DiscoveredHostProject = z.infer<typeof discoveredHostProjectSchema>;

export const reposListRpc = defineRpc({
  name: "mesh.repos",
  input: z.strictObject({}),
  output: z.strictObject({
    trustBoundary: z.literal("host-level-guardrail"),
    mode: z.literal("default-allow-denylist"),
    projects: z.array(discoveredHostProjectSchema).max(1000),
    blocked: z.array(blockedProjectRuleSchema).max(256),
  }),
});

export const projectBlockRpc = defineRpc({
  name: "mesh.project-block",
  input: z.strictObject({
    serverId: serverIdSchema,
    project: projectRefSchema,
    blocked: z.boolean(),
  }),
  output: z.strictObject({
    trustBoundary: z.literal("host-level-guardrail"),
    serverId: serverIdSchema,
    project: projectRefSchema,
    blocked: z.boolean(),
  }),
});

export const dispatchErrorCodeSchema = z.enum([
  "NODE_OFFLINE",
  "NODE_APP_ONLY_UNAVAILABLE",
  "NODE_IDENTITY_MISMATCH",
  "PROJECT_BLOCKED",
  "PROJECT_NOT_FOUND",
  "PROJECT_AMBIGUOUS",
  "REPO_PATH_REQUIRED",
  "DISPATCH_CONFLICT",
  "DISPATCH_OUTCOME_UNKNOWN",
  "CAPABILITY_UNAVAILABLE",
  "DISPATCH_CONFIG_INVALID",
  "ROUTE_STAY_IN_SESSION",
  "ROUTE_BLOCKED",
  "ROUTE_LOAD_UNAVAILABLE",
  "ROUTE_CAPACITY_CHANGED",
  "PROJECTLESS_UNSUPPORTED",
  "REPO_SOURCE_NOT_FOUND",
  "REPO_BUNDLE_TOO_LARGE",
  "REPO_PROVISION_FAILED",
  "REPO_PATH_CONFLICT",
]);

export const dispatchSelectionModeSchema = z.enum(["explicit", "auto"]);

export const dispatchRoutingConstraintsSchema = z.strictObject({
  executionHint: routeExecutionHintSchema.optional(),
  requiresLocalState: z.boolean().optional(),
  requiredOs: hostOsSchema.optional(),
  requiredArch: hostArchSchema.optional(),
  requiredTags: z.array(nodeTagSchema).max(12).optional(),
  preferredTags: z.array(nodeTagSchema).max(12).optional(),
  allowSelfDispatch: z.boolean().optional(),
  excludeServerIds: z.array(serverIdSchema).max(32).optional(),
});

export const dispatchRouteSummarySchema = z.strictObject({
  selectionMode: dispatchSelectionModeSchema,
  selectedServerId: serverIdSchema.optional(),
  matchedRules: z.array(z.string().min(1).max(160)).max(16).optional(),
  reasonCode: z.string().min(1).max(64).optional(),
  candidatesCount: z.number().int().nonnegative(),
  eligibleCount: z.number().int().nonnegative(),
  provisioned: z.boolean().optional(),
  provisionStrategy: repoProvisionStrategySchema.optional(),
  registeredAsProject: z.boolean().optional(),
});
export type DispatchRouteSummary = z.infer<typeof dispatchRouteSummarySchema>;

export const dispatchReceiptViewSchema = z.strictObject({
  targetServerId: serverIdSchema,
  selectionMode: dispatchSelectionModeSchema.optional(),
  workspaceMode: workspaceModeSchema.optional(),
  project: projectRefSchema,
  taskId: z.string().min(1).max(128),
  attemptId: z.string().min(1).max(128),
  idempotencyKey: z.string().min(1).max(128),
  normalizedConfigDigest: z.string().regex(/^[a-f0-9]{64}$/),
  status: z.enum(["pending", "confirmed", "unknown", "failed"]),
  workspaceId: z.string().min(1).max(128).optional(),
  agentId: z.string().min(1).max(128).optional(),
  agentLabel: z.string().min(1).max(128).optional(),
  createdAt: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative(),
  errorCode: dispatchErrorCodeSchema.optional(),
});
export type DispatchReceiptView = z.infer<typeof dispatchReceiptViewSchema>;

export const dispatchRpc = defineRpc({
  name: "mesh.dispatch",
  input: z.strictObject({
    targetServerId: z.union([z.literal("auto"), serverIdSchema]),
    workspaceMode: workspaceModeSchema.optional(),
    project: projectRefSchema.optional(),
    prompt: z.string().min(1).max(65_536),
    taskId: z.string().min(1).max(128).optional(),
    attemptId: z.string().min(1).max(128).optional(),
    idempotencyKey: z.string().min(1).max(128).optional(),
    provider: z.string().regex(/^[\w.-]{1,64}$/).optional(),
    model: z.string().regex(/^[\w.:/-]{1,128}$/).optional(),
    modeId: z.string().regex(/^[\w.-]{1,64}$/).optional(),
    effort: z.string().regex(/^[\w.-]{1,64}$/).optional(),
    role: z.string().min(1).max(64).optional(),
    title: z.string().min(1).max(160).optional(),
    cwd: z.string().min(1).max(1024).optional(),
    routing: dispatchRoutingConstraintsSchema.optional(),
    provisionRepo: repoProvisionModeSchema.optional(),
    provisionOptions: repoProvisionOptionsSchema.optional(),
  }),
  output: z.union([
    z.strictObject({
      ok: z.literal(true),
      reused: z.boolean(),
      trustBoundary: z.literal("host-level-guardrail"),
      receipt: dispatchReceiptViewSchema,
      routeSummary: dispatchRouteSummarySchema.optional(),
    }),
    z.strictObject({
      ok: z.literal(false),
      errorCode: dispatchErrorCodeSchema,
      reason: z.string().max(480),
      receipt: dispatchReceiptViewSchema.optional(),
      routeSummary: dispatchRouteSummarySchema.optional(),
    }),
  ]),
});

export const dispatchReceiptsRpc = defineRpc({
  name: "mesh.dispatch-receipts",
  input: z.strictObject({}),
  output: z.strictObject({
    receipts: z.array(dispatchReceiptViewSchema).max(200),
    storeError: z.string().max(240).optional(),
  }),
});

export const taskLiveStateSchema = z.enum([
  "running",
  "waiting_permission",
  "completed",
  "failed",
  "not_started",
  "unreachable",
]);

export const taskUsageViewSchema = z.strictObject({
  inputTokens: z.number().int().nonnegative().optional(),
  cachedInputTokens: z.number().int().nonnegative().optional(),
  outputTokens: z.number().int().nonnegative().optional(),
  totalCostUsd: z.number().nonnegative().optional(),
});

export const taskStatusRpc = defineRpc({
  name: "mesh.task-status",
  input: z.strictObject({
    idempotencyKey: z.string().min(1).max(128),
  }),
  output: z.union([
    z.strictObject({
      ok: z.literal(true),
      idempotencyKey: z.string().min(1).max(128),
      targetServerId: serverIdSchema,
      workspaceMode: workspaceModeSchema.optional(),
      project: projectRefSchema,
      taskId: z.string().min(1).max(128),
      attemptId: z.string().min(1).max(128),
      receiptStatus: z.enum(["pending", "confirmed", "unknown", "failed"]),
      reconciled: z.boolean(),
      state: taskLiveStateSchema,
      workspaceId: z.string().min(1).max(128).optional(),
      agentId: z.string().min(1).max(128).optional(),
      pendingPermissionCount: z.number().int().nonnegative(),
      outcomeExcerpt: z.string().max(1500).optional(),
      hasError: z.boolean(),
      errorSummary: z.string().max(240).optional(),
      usage: taskUsageViewSchema.optional(),
      safeToRedistribute: z.boolean(),
      recommendedAction: z.string().max(240),
    }),
    z.strictObject({
      ok: z.literal(false),
      errorCode: z.enum(["RECEIPT_NOT_FOUND", "DISPATCH_CONFIG_INVALID"]),
      reason: z.string().max(240),
    }),
  ]),
});
