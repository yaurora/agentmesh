import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";
import { serverIdSchema } from "./paseo-nodes";

const repoIdSchema = z.string().min(3).max(256);
const pathSchema = z.string().min(1).max(1024);

export const repoAccessGrantSchema = z.strictObject({
  read: z.boolean(),
  execute: z.boolean(),
});

export const registeredRepoViewSchema = z.strictObject({
  repoId: repoIdSchema,
  displayName: z.string().min(1).max(80),
  gitRemoteUrl: z.string().nullable(),
  localPath: pathSchema.optional(),
  targetPaths: z.record(serverIdSchema, pathSchema),
  authorizedNodes: z.record(serverIdSchema, repoAccessGrantSchema),
  updatedAt: z.number().int().nonnegative(),
});
export type RegisteredRepoView = z.infer<typeof registeredRepoViewSchema>;

export const repoErrorCodeSchema = z.enum([
  "INVALID_GIT_URL",
  "CONFLICTING_ORIGIN",
  "INVALID_LOCAL_PATH",
  "REPO_NOT_FOUND",
  "REPO_NODE_UNAUTHORIZED",
  "REPO_EXECUTION_UNAUTHORIZED",
  "REPO_PATH_REQUIRED",
]);

export const reposListRpc = defineRpc({
  name: "mesh.repos",
  input: z.strictObject({}),
  output: z.strictObject({
    trustBoundary: z.literal("host-level-guardrail"),
    repos: z.array(registeredRepoViewSchema).max(256),
  }),
});

export const repoRegisterRpc = defineRpc({
  name: "mesh.repo-register",
  input: z.strictObject({
    displayName: z.string().trim().min(1).max(80),
    gitRemoteUrl: z.string().max(512).nullable().optional(),
    localPath: pathSchema.optional(),
    localSlug: z.string().regex(/^[\w-][\w.-]{0,127}$/).optional(),
  }),
  output: z.union([
    z.strictObject({ ok: z.literal(true), repo: registeredRepoViewSchema }),
    z.strictObject({ ok: z.literal(false), errorCode: repoErrorCodeSchema, reason: z.string().max(240) }),
  ]),
});

export const repoGrantRpc = defineRpc({
  name: "mesh.repo-grant",
  input: z.strictObject({
    repoId: repoIdSchema,
    serverId: serverIdSchema,
    read: z.boolean().optional(),
    execute: z.boolean().optional(),
    targetPath: pathSchema.nullable().optional(),
  }),
  output: z.union([
    z.strictObject({ ok: z.literal(true), repo: registeredRepoViewSchema }),
    z.strictObject({ ok: z.literal(false), errorCode: repoErrorCodeSchema, reason: z.string().max(240) }),
  ]),
});

export const repoRemoveRpc = defineRpc({
  name: "mesh.repo-remove",
  input: z.strictObject({ repoId: repoIdSchema }),
  output: z.strictObject({ removed: z.boolean() }),
});

export const dispatchErrorCodeSchema = z.enum([
  "NODE_OFFLINE",
  "NODE_APP_ONLY_UNAVAILABLE",
  "NODE_IDENTITY_MISMATCH",
  "REPO_NOT_FOUND",
  "REPO_NODE_UNAUTHORIZED",
  "REPO_EXECUTION_UNAUTHORIZED",
  "REPO_PATH_REQUIRED",
  "DISPATCH_CONFLICT",
  "DISPATCH_OUTCOME_UNKNOWN",
  "CAPABILITY_UNAVAILABLE",
  "DISPATCH_CONFIG_INVALID",
]);

export const dispatchReceiptViewSchema = z.strictObject({
  targetServerId: serverIdSchema,
  repoId: repoIdSchema,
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
    targetServerId: serverIdSchema,
    repoId: repoIdSchema,
    taskId: z.string().min(1).max(128),
    attemptId: z.string().min(1).max(128),
    idempotencyKey: z.string().min(1).max(128),
    prompt: z.string().min(1).max(65_536),
    provider: z.string().regex(/^[\w.-]{1,64}$/),
    model: z.string().regex(/^[\w.:/-]{1,128}$/).optional(),
    modeId: z.string().regex(/^[\w.-]{1,64}$/).optional(),
    effort: z.string().regex(/^[\w.-]{1,64}$/).optional(),
    role: z.string().min(1).max(64).optional(),
    title: z.string().min(1).max(160).optional(),
    cwd: pathSchema.optional(),
  }),
  output: z.union([
    z.strictObject({
      ok: z.literal(true),
      reused: z.boolean(),
      trustBoundary: z.literal("host-level-guardrail"),
      receipt: dispatchReceiptViewSchema,
    }),
    z.strictObject({
      ok: z.literal(false),
      errorCode: dispatchErrorCodeSchema,
      reason: z.string().max(240),
      receipt: dispatchReceiptViewSchema.optional(),
    }),
  ]),
});

export const dispatchReceiptsRpc = defineRpc({
  name: "mesh.dispatch-receipts",
  input: z.strictObject({}),
  output: z.strictObject({
    receipts: z.array(dispatchReceiptViewSchema).max(200),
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
      repoId: repoIdSchema,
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
      errorCode: z.literal("RECEIPT_NOT_FOUND"),
      reason: z.string().max(240),
    }),
  ]),
});
