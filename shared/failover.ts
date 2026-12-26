import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";
import { serverIdSchema } from "./paseo-nodes";
import { dispatchRoutingConstraintsSchema } from "./repos";
import { repoProvisionModeSchema, repoProvisionOptionsSchema, workspaceModeSchema } from "./routing";

const projectRefSchema = z.string().trim().min(1).max(256);
const idSchema = z.string().min(1).max(128);
const selectorSchema = z.string().regex(/^[\w.-]{1,64}$/);

export const failoverEffectClassSchema = z.enum(["class_a", "class_b"]);
export type FailoverEffectClass = z.infer<typeof failoverEffectClassSchema>;

export const failoverPolicyInputSchema = z.strictObject({
  effectClass: failoverEffectClassSchema.optional(),
  leaseTtlMs: z.number().int().min(1_000).max(3_600_000).optional(),
  gracePeriodMs: z.number().int().min(0).max(3_600_000).optional(),
  maxAttempts: z.number().int().min(1).max(10).optional(),
});

export const failoverPolicyViewSchema = z.strictObject({
  effectClass: failoverEffectClassSchema,
  leaseTtlMs: z.number().int().min(1_000).max(3_600_000),
  gracePeriodMs: z.number().int().min(0).max(3_600_000),
  maxAttempts: z.number().int().min(1).max(10),
});

export const failoverTaskStateSchema = z.enum([
  "queued",
  "leased",
  "waiting_for_host",
  "completed",
  "failed",
  "needs_review",
  "exhausted",
  "cancelled",
]);

export const failoverStoreModeSchema = z.enum([
  "coordinator-local-cas",
  "shared-cas",
]);

export const failoverAttemptViewSchema = z.strictObject({
  epoch: z.number().int().positive(),
  attemptId: idSchema,
  idempotencyKey: idSchema,
  serverId: serverIdSchema,
  workspaceId: idSchema.optional(),
  agentId: idSchema.optional(),
  status: z.enum(["active", "completed", "failed", "not_started", "unreachable", "fenced"]),
  startedAt: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative(),
  fencedAt: z.number().int().nonnegative().optional(),
  fencedReason: z.string().min(1).max(64).optional(),
  staleDetected: z.boolean().optional(),
  cleanupStatus: z.enum(["pending", "archived", "not_running", "cleanup_failed", "skipped"]).optional(),
  cleanupAttempts: z.number().int().nonnegative().max(32).optional(),
  errorSummary: z.string().max(240).optional(),
});

export const failoverTaskViewSchema = z.strictObject({
  taskId: idSchema,
  workspaceMode: workspaceModeSchema.optional(),
  project: projectRefSchema,
  policy: failoverPolicyViewSchema,
  state: failoverTaskStateSchema,
  epoch: z.number().int().nonnegative(),
  attemptsUsed: z.number().int().nonnegative(),
  leaseExpiresAt: z.number().int().nonnegative().optional(),
  graceStartedAt: z.number().int().nonnegative().optional(),
  waitingSince: z.number().int().nonnegative().optional(),
  excludedServerIds: z.array(serverIdSchema).max(32),
  failedServerIds: z.array(serverIdSchema).max(32).optional(),
  currentAttempt: failoverAttemptViewSchema.optional(),
  fencedAttempts: z.array(failoverAttemptViewSchema).max(32),
  lastReasonCode: z.string().min(1).max(64).optional(),
  lastReason: z.string().max(320).optional(),
  outcomeExcerpt: z.string().max(1500).optional(),
  createdAt: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative(),
});
export type FailoverTaskView = z.infer<typeof failoverTaskViewSchema>;

export const failoverErrorCodeSchema = z.enum([
  "FAILOVER_TASK_NOT_FOUND",
  "FAILOVER_STORE_INVALID",
  "DISPATCH_CONFLICT",
  "ROUTE_STAY_IN_SESSION",
  "DISPATCH_CONFIG_INVALID",
  "PROJECT_BLOCKED",
  "ROUTE_BLOCKED",
  "ROUTE_LOAD_UNAVAILABLE",
  "ROUTE_CAPACITY_CHANGED",
  "PROJECTLESS_UNSUPPORTED",
  "REPO_SOURCE_NOT_FOUND",
  "REPO_BUNDLE_TOO_LARGE",
  "REPO_PROVISION_FAILED",
  "REPO_PATH_CONFLICT",
]);

export const failoverDispatchRpc = defineRpc({
  name: "mesh.failover-dispatch",
  input: z.strictObject({
    taskId: idSchema.optional(),
    workspaceMode: workspaceModeSchema.optional(),
    project: projectRefSchema.optional(),
    prompt: z.string().min(1).max(65_536),
    provider: selectorSchema.optional(),
    model: z.string().regex(/^[\w.:/-]{1,128}$/).optional(),
    modeId: selectorSchema.optional(),
    effort: selectorSchema.optional(),
    role: z.string().min(1).max(64).optional(),
    title: z.string().min(1).max(160).optional(),
    routing: dispatchRoutingConstraintsSchema.optional(),
    provisionRepo: repoProvisionModeSchema.optional(),
    provisionOptions: repoProvisionOptionsSchema.optional(),
    policy: failoverPolicyInputSchema.optional(),
  }),
  output: z.union([
    z.strictObject({
      ok: z.literal(true),
      reused: z.boolean(),
      storeMode: failoverStoreModeSchema,
      task: failoverTaskViewSchema,
    }),
    z.strictObject({
      ok: z.literal(false),
      errorCode: failoverErrorCodeSchema,
      reason: z.string().max(480),
      storeMode: failoverStoreModeSchema,
    }),
  ]),
});

export const failoverStatusRpc = defineRpc({
  name: "mesh.failover-status",
  input: z.strictObject({
    taskId: idSchema,
  }),
  output: z.union([
    z.strictObject({
      ok: z.literal(true),
      storeMode: failoverStoreModeSchema,
      task: failoverTaskViewSchema,
    }),
    z.strictObject({
      ok: z.literal(false),
      errorCode: z.enum(["FAILOVER_TASK_NOT_FOUND", "FAILOVER_STORE_INVALID"]),
      reason: z.string().max(320),
      storeMode: failoverStoreModeSchema,
    }),
  ]),
});

export const failoverListRpc = defineRpc({
  name: "mesh.failover-list",
  input: z.strictObject({}),
  output: z.union([
    z.strictObject({
      ok: z.literal(true),
      storeMode: failoverStoreModeSchema,
      tasks: z.array(failoverTaskViewSchema).max(200),
    }),
    z.strictObject({
      ok: z.literal(false),
      errorCode: z.literal("FAILOVER_STORE_INVALID"),
      reason: z.string().max(320),
      storeMode: failoverStoreModeSchema,
    }),
  ]),
});

export const failoverCancelRpc = defineRpc({
  name: "mesh.failover-cancel",
  input: z.strictObject({
    taskId: idSchema,
  }),
  output: z.union([
    z.strictObject({
      ok: z.literal(true),
      storeMode: failoverStoreModeSchema,
      task: failoverTaskViewSchema,
    }),
    z.strictObject({
      ok: z.literal(false),
      errorCode: z.enum(["FAILOVER_TASK_NOT_FOUND", "FAILOVER_STORE_INVALID"]),
      reason: z.string().max(320),
      storeMode: failoverStoreModeSchema,
    }),
  ]),
});
