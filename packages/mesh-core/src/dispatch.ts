import { createHash, randomBytes } from "node:crypto";
import { z } from "zod";
import {
  sanitizePaseoHostName,
  serverIdSchema,
  type PaseoNodeCapabilities,
  type PaseoNodeEntry,
} from "./paseo-nodes.js";
import { repoIdSchema } from "./repositories.js";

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
export type DispatchErrorCode = z.infer<typeof dispatchErrorCodeSchema>;

const CONTROLS_RE = /[\x00-\x1f\x7f-\x9f]/;
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function safeId(value: string): boolean {
  return !FORBIDDEN_KEYS.has(value) && !Object.hasOwn(Object.prototype, value);
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return "[" + value.map(canonicalJson).join(",") + "]";
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  return "{" + keys.map(key => JSON.stringify(key) + ":" + canonicalJson(record[key])).join(",") + "}";
}

function sha256Hex(value: unknown): string {
  return createHash("sha256").update(canonicalJson(value)).digest("hex");
}

const idSchema = z.string().min(1).max(128).refine(safeId, "Reserved identifier.");
const selectorSchema = z.string().regex(/^[\w.-]{1,64}$/);

const identityShape = {
  targetServerId: serverIdSchema.refine(safeId, "Reserved identifier."),
  repoId: repoIdSchema,
  taskId: idSchema,
  attemptId: idSchema,
  idempotencyKey: idSchema,
};

export const dispatchIntentSchema = z.strictObject({
  ...identityShape,
  prompt: z.string().min(1).max(65_536),
  provider: selectorSchema,
  model: z.string().regex(/^[\w.:/-]{1,128}$/).optional(),
  modeId: selectorSchema.optional(),
  effort: selectorSchema.optional(),
  role: z.string().min(1).max(64).optional(),
  title: z.string().min(1).max(160).optional(),
  cwd: z.string().min(1).max(1024).refine(p => p === p.trim() && !CONTROLS_RE.test(p)).optional(),
});
export type DispatchIntent = z.infer<typeof dispatchIntentSchema>;

export function computeDispatchDigest(intent: DispatchIntent): string {
  const parsed = dispatchIntentSchema.parse(intent);
  return sha256Hex(Object.fromEntries(Object.entries(parsed).filter(([, value]) => value !== undefined)));
}

export function formatAgentLabel(role: string | undefined, hex4 = randomBytes(2).toString("hex")): string {
  const suffix = z.string().regex(/^[0-9a-f]{4}$/i).parse(hex4);
  return sanitizePaseoHostName(role, "worker") + "#" + suffix.toUpperCase();
}

export const dispatchReceiptStatusSchema = z.enum(["pending", "confirmed", "unknown", "failed"]);
const storedReceiptSchema = z.strictObject({
  ...identityShape,
  normalizedConfigDigest: z.string().regex(/^[a-f0-9]{64}$/),
  status: dispatchReceiptStatusSchema,
  workspaceId: idSchema.optional(),
  agentId: idSchema.optional(),
  agentLabel: idSchema.optional(),
  createdAt: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative(),
  errorCode: dispatchErrorCodeSchema.optional(),
});
export const dispatchReceiptSchema = storedReceiptSchema.refine(
  receipt => receipt.status !== "confirmed" || !!(receipt.workspaceId && receipt.agentId),
  "Confirmed receipts require both workspaceId and agentId.",
);
export type DispatchReceipt = z.infer<typeof dispatchReceiptSchema>;

/** Resolve a retry against a stored receipt before creating any remote workspace or agent. */
export function resolveDispatchReceipt(intent: DispatchIntent, existing: DispatchReceipt | undefined) {
  const digest = computeDispatchDigest(intent);
  if (existing === undefined) return { action: "create", digest } as const;
  storedReceiptSchema.parse(existing);
  const mismatch =
    existing.normalizedConfigDigest !== digest ||
    (Object.keys(identityShape) as Array<keyof typeof identityShape>).some(key => existing[key] !== intent[key]);
  if (mismatch) return { action: "reject", digest, errorCode: "DISPATCH_CONFLICT" as const } as const;
  if (existing.status !== "confirmed" || !existing.workspaceId || !existing.agentId) {
    return { action: "hold", digest, errorCode: "DISPATCH_OUTCOME_UNKNOWN" as const, receipt: existing } as const;
  }
  return { action: "reuse", digest, receipt: existing } as const;
}

export function checkTargetRoute(input: {
  selfServerId: string | null;
  targetServerId: string;
  node?: PaseoNodeEntry;
}) {
  if (input.selfServerId && input.targetServerId === input.selfServerId) {
    return { ok: true, isSelf: true } as const;
  }
  if (input.node?.linkKind === "app-only") {
    return {
      ok: false,
      errorCode: "NODE_APP_ONLY_UNAVAILABLE" as const,
      reason: "Background dispatch requires a saved daemon-to-daemon link.",
    } as const;
  }
  if (
    input.node?.linkKind !== "daemon-linked" ||
    input.node.serverId !== input.targetServerId ||
    input.node.status !== "online" ||
    input.node.enabled !== true
  ) {
    return {
      ok: false,
      errorCode: "NODE_OFFLINE" as const,
      reason: "The target daemon link is missing, disabled, or offline.",
    } as const;
  }
  return { ok: true, isSelf: false } as const;
}

export function mapPaseoAgentCreateOptions(input: {
  cwd: string;
  intent: DispatchIntent;
  capabilities: PaseoNodeCapabilities;
  agentLabel: string;
}) {
  const { cwd, capabilities, agentLabel } = input;
  if (typeof cwd !== "string" || !cwd.trim() || CONTROLS_RE.test(cwd)) {
    return { ok: false, errorCode: "REPO_PATH_REQUIRED" as const, reason: "A valid target checkout path is required." } as const;
  }
  const parsed = dispatchIntentSchema.safeParse(input.intent);
  if (!parsed.success) {
    return { ok: false, errorCode: "DISPATCH_CONFIG_INVALID" as const, reason: "Invalid dispatch options." } as const;
  }
  const { provider, model, modeId, effort, idempotencyKey, prompt, title } = parsed.data;
  const selected = capabilities.providers.find(candidate => candidate.id === provider);
  if (
    selected?.ready !== true ||
    (model && !selected.models.includes(model)) ||
    (modeId && !selected.modes.includes(modeId))
  ) {
    return {
      ok: false,
      errorCode: "CAPABILITY_UNAVAILABLE" as const,
      reason: "The requested provider, model, or mode is unavailable on the target host.",
    } as const;
  }
  const config = {
    provider: model ? `${provider}/${model}` : provider,
    ...(modeId ? { modeId } : {}),
    ...(effort ? { thinkingOptionId: effort } : {}),
  };
  return {
    ok: true,
    options: {
      cwd,
      idempotencyKey,
      config,
      prompt,
      title: title ?? agentLabel,
      labels: {
        "agentmesh.task": parsed.data.taskId,
        "agentmesh.attempt": parsed.data.attemptId,
      },
    },
  } as const;
}
