import { createHash, randomBytes } from "node:crypto";
import { posix } from "node:path";
import { z } from "zod";
import {
  sanitizePaseoHostName,
  serverIdSchema,
  type PaseoNodeCapabilities,
  type PaseoNodeEntry,
  type PaseoProjectSummary,
} from "./paseo-nodes.js";
import {
  repoProvisionModeSchema,
  repoProvisionOptionsSchema,
} from "./repo-provision.js";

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
export type DispatchErrorCode = z.infer<typeof dispatchErrorCodeSchema>;

export const workspaceModeSchema = z.enum(["project", "ephemeral"]);
export type WorkspaceMode = z.infer<typeof workspaceModeSchema>;
export const EPHEMERAL_PROJECT_SENTINEL = "__ephemeral__" as const;

export const dispatchSelectionModeSchema = z.enum(["explicit", "auto"]);
export type DispatchSelectionMode = z.infer<typeof dispatchSelectionModeSchema>;

const CONTROLS_RE = /\p{Cc}/u;
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function safeId(value: string): boolean {
  return !FORBIDDEN_KEYS.has(value) && !Object.hasOwn(Object.prototype, value);
}

function stripUndefined(value: unknown): unknown {
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map(stripUndefined);
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (v !== undefined) out[k] = stripUndefined(v);
  }
  return out;
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return "[" + value.map(canonicalJson).join(",") + "]";
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  return "{" + keys.map(key => JSON.stringify(key) + ":" + canonicalJson(record[key])).join(",") + "}";
}

function sha256Hex(value: unknown): string {
  return createHash("sha256").update(canonicalJson(stripUndefined(value))).digest("hex");
}

const idSchema = z.string().min(1).max(128).refine(safeId, "Reserved identifier.");
const selectorSchema = z.string().regex(/^[\w.-]{1,64}$/);
const dispatchTagSchema = z.string().regex(/^[\w.:-]{1,32}$/);
export const projectRefSchema = z.string().trim().min(1).max(256).refine(v => !CONTROLS_RE.test(v), "Invalid project reference.");

const concreteServerIdSchema = serverIdSchema.refine(safeId, "Reserved identifier.");
export const dispatchTargetServerIdSchema = z.union([z.literal("auto"), concreteServerIdSchema]);

export const dispatchRoutingConstraintsSchema = z.strictObject({
  executionHint: z.enum(["local", "offload", "any"]).optional(),
  requiresLocalState: z.boolean().optional(),
  requiredOs: z.enum(["darwin", "win32", "linux"]).optional(),
  requiredArch: z.enum(["arm64", "x64"]).optional(),
  requiredTags: z.array(dispatchTagSchema).max(12).optional(),
  preferredTags: z.array(dispatchTagSchema).max(12).optional(),
  allowSelfDispatch: z.boolean().optional(),
  excludeServerIds: z.array(concreteServerIdSchema).max(32).optional(),
});
export type DispatchRoutingConstraints = z.infer<typeof dispatchRoutingConstraintsSchema>;

const receiptIdentityShape = {
  targetServerId: concreteServerIdSchema,
  project: projectRefSchema,
  taskId: idSchema,
  attemptId: idSchema,
  idempotencyKey: idSchema,
};

const intentIdentityShape = {
  targetServerId: dispatchTargetServerIdSchema,
  workspaceMode: workspaceModeSchema.optional(),
  project: projectRefSchema.optional(),
  taskId: idSchema,
  attemptId: idSchema,
  idempotencyKey: idSchema,
};

export const dispatchIntentSchema = z.strictObject({
  ...intentIdentityShape,
  prompt: z.string().min(1).max(65_536),
  provider: selectorSchema.optional(),
  model: z.string().regex(/^[\w.:/-]{1,128}$/).optional(),
  modeId: selectorSchema.optional(),
  effort: selectorSchema.optional(),
  role: z.string().min(1).max(64).optional(),
  title: z.string().min(1).max(160).optional(),
  cwd: z.string().min(1).max(1024).refine(p => p === p.trim() && !CONTROLS_RE.test(p)).optional(),
  routing: dispatchRoutingConstraintsSchema.optional(),
  provisionRepo: repoProvisionModeSchema.optional(),
  provisionOptions: repoProvisionOptionsSchema.optional(),
});
export type DispatchIntent = z.infer<typeof dispatchIntentSchema>;

function validateWorkspaceModeConstraints(intent: DispatchIntent):
  | { ok: true }
  | { ok: false; errorCode: "DISPATCH_CONFIG_INVALID"; reason: string } {
  const mode: WorkspaceMode = intent.workspaceMode ?? "project";
  if (mode === "ephemeral") {
    if (intent.project !== undefined) {
      return { ok: false, errorCode: "DISPATCH_CONFIG_INVALID", reason: "Project must be omitted when workspaceMode is 'ephemeral'." };
    }
    if (intent.cwd !== undefined) {
      return { ok: false, errorCode: "DISPATCH_CONFIG_INVALID", reason: "Explicit cwd must be omitted when workspaceMode is 'ephemeral'." };
    }
    return { ok: true };
  }
  if (!intent.project) {
    return { ok: false, errorCode: "DISPATCH_CONFIG_INVALID", reason: "A project reference is required when workspaceMode is 'project'." };
  }
  return { ok: true };
}

function validateProvisionConstraints(intent: DispatchIntent):
  | { ok: true }
  | { ok: false; errorCode: "DISPATCH_CONFIG_INVALID"; reason: string } {
  const mode = intent.provisionRepo ?? "never";
  if (mode === "never") {
    if (intent.provisionOptions !== undefined) {
      return {
        ok: false,
        errorCode: "DISPATCH_CONFIG_INVALID",
        reason: "provisionOptions requires provisionRepo to be 'bundle', 'clone', or 'auto'.",
      };
    }
    return { ok: true };
  }
  if ((intent.workspaceMode ?? "project") === "ephemeral") {
    return {
      ok: false,
      errorCode: "DISPATCH_CONFIG_INVALID",
      reason: "provisionRepo cannot be combined with workspaceMode: 'ephemeral'.",
    };
  }
  if (intent.cwd !== undefined) {
    return {
      ok: false,
      errorCode: "DISPATCH_CONFIG_INVALID",
      reason: "provisionRepo cannot be combined with explicit cwd.",
    };
  }
  return { ok: true };
}

export function validateDispatchIntentConstraints(intent: DispatchIntent):
  | { ok: true }
  | { ok: false; errorCode: "DISPATCH_CONFIG_INVALID"; reason: string } {
  const modeCheck = validateWorkspaceModeConstraints(intent);
  if (!modeCheck.ok) return modeCheck;
  const provCheck = validateProvisionConstraints(intent);
  if (!provCheck.ok) return provCheck;
  if (intent.targetServerId === "auto" && intent.cwd !== undefined) {
    return {
      ok: false,
      errorCode: "DISPATCH_CONFIG_INVALID",
      reason: "Explicit cwd cannot be combined with targetServerId: 'auto'; let the router resolve the live project path per host.",
    };
  }
  if (intent.targetServerId !== "auto" && intent.routing !== undefined) {
    return {
      ok: false,
      errorCode: "DISPATCH_CONFIG_INVALID",
      reason: "Routing constraints apply only when targetServerId is 'auto'.",
    };
  }
  return { ok: true };
}

export function computeDispatchDigest(intent: DispatchIntent): string {
  const parsed = dispatchIntentSchema.parse(intent);
  const { workspaceMode, provisionRepo, provisionOptions, ...rest } = parsed;
  const normalized: Record<string, unknown> = { ...rest };
  if (workspaceMode === "ephemeral") normalized.workspaceMode = workspaceMode;
  if (provisionRepo && provisionRepo !== "never") {
    normalized.provisionRepo = provisionRepo;
    if (provisionOptions !== undefined) normalized.provisionOptions = provisionOptions;
  }
  return sha256Hex(normalized);
}

export function formatAgentLabel(role: string | undefined, hex4 = randomBytes(2).toString("hex")): string {
  const suffix = z.string().regex(/^[0-9a-f]{4}$/i).parse(hex4);
  return sanitizePaseoHostName(role, "worker") + "#" + suffix.toUpperCase();
}

/** Redact URLs, IPs, credentials, tokens, and control characters from remote error text. */
export function sanitizeDispatchErrorText(raw: unknown, max = 240): string | undefined {
  if (typeof raw !== "string") return undefined;
  const cleaned = raw
    .replace(/(?:wss?|https?|relay|ftp|ssh):\/\/\S+/gi, "[url]")
    .replace(/\b[a-z0-9-]+\.trycloudflare\.com\b/gi, "[tunnel]")
    .replace(/\[[0-9a-fA-F:]+\](?::\d{1,5})?/g, "[ip]")
    .replace(/\b(?:\d{1,3}\.){3}\d{1,3}(?::\d{1,5})?\b/g, "[ip]")
    .replace(/Bearer\s+\S+/gi, "Bearer [redacted]")
    .replace(/\b(?:token|secret|password|passwd|api[_-]?key|auth(?:orization)?|key)\s*[:=]\s*[^\s&"',;]+/gi, "[redacted]")
    .replace(/\b(?:sk-[A-Za-z0-9_-]{8,}|ghp_[A-Za-z0-9]{8,}|glpat-[A-Za-z0-9_-]{8,}|xox[baprs]-[A-Za-z0-9-]{8,})\b/g, "[redacted]")
    .replace(/\p{Cc}+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return undefined;
  return cleaned.length <= max ? cleaned : cleaned.slice(0, max - 1) + "…";
}

export const dispatchReceiptStatusSchema = z.enum(["pending", "confirmed", "unknown", "failed"]);
const storedReceiptSchema = z.strictObject({
  ...receiptIdentityShape,
  selectionMode: dispatchSelectionModeSchema.optional(),
  workspaceMode: workspaceModeSchema.optional(),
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

function isReceiptIdentityMatch(
  intent: DispatchIntent,
  existing: DispatchReceipt,
  digest: string,
): boolean {
  const existingMode: DispatchSelectionMode = existing.selectionMode ?? "explicit";
  const intentMode: DispatchSelectionMode = intent.targetServerId === "auto" ? "auto" : "explicit";
  const existingWorkspaceMode: WorkspaceMode = existing.workspaceMode ?? "project";
  const intentWorkspaceMode: WorkspaceMode = intent.workspaceMode ?? "project";
  const expectedProject = intentWorkspaceMode === "ephemeral" ? EPHEMERAL_PROJECT_SENTINEL : intent.project;
  return (
    existingMode === intentMode &&
    existingWorkspaceMode === intentWorkspaceMode &&
    existing.normalizedConfigDigest === digest &&
    existing.project === expectedProject &&
    existing.taskId === intent.taskId &&
    existing.attemptId === intent.attemptId &&
    existing.idempotencyKey === intent.idempotencyKey &&
    (existingMode !== "explicit" || existing.targetServerId === intent.targetServerId)
  );
}

/** Resolve a retry against a stored receipt before creating any remote workspace or agent. */
export function resolveDispatchReceipt(intent: DispatchIntent, existing: DispatchReceipt | undefined) {
  const digest = computeDispatchDigest(intent);
  if (existing === undefined) return { action: "create", digest } as const;
  storedReceiptSchema.parse(existing);
  if (!isReceiptIdentityMatch(intent, existing, digest)) {
    return { action: "reject", digest, errorCode: "DISPATCH_CONFLICT" as const } as const;
  }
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

function normalizeMatchPath(raw: string): { path: string; isWindows: boolean } {
  const slashed = raw.trim().replace(/\\/g, "/");
  const isWindows = /^[a-zA-Z]:\//.test(slashed) || /^[a-zA-Z]:$/.test(slashed) || raw.includes("\\");
  let normalized = posix.normalize(slashed);
  if (/^[a-zA-Z]:$/.test(normalized)) normalized += "/";
  if (normalized.length > 1 && !/^[a-zA-Z]:\/$/.test(normalized)) {
    normalized = normalized.replace(/\/+$/, "");
  }
  return { path: isWindows ? normalized.toLowerCase() : normalized, isWindows };
}

/** Match an explicit cwd against registered Paseo projects (exact root or subdirectory), deepest root first. */
export function matchProjectsByCwd(
  cwd: string,
  projects: readonly PaseoProjectSummary[],
): PaseoProjectSummary[] {
  const normCwd = normalizeMatchPath(cwd);
  if (!normCwd.path) return [];
  const matches: Array<{ project: PaseoProjectSummary; rootLen: number }> = [];
  for (const project of projects) {
    const normRoot = normalizeMatchPath(project.rootPath);
    if (!normRoot.path || normRoot.isWindows !== normCwd.isWindows) continue;
    const prefix = normRoot.path.endsWith("/") ? normRoot.path : normRoot.path + "/";
    if (normCwd.path === normRoot.path || normCwd.path.startsWith(prefix)) {
      matches.push({ project, rootLen: normRoot.path.length });
    }
  }
  return matches.sort((a, b) => b.rootLen - a.rootLen).map(entry => entry.project);
}

/** Resolve a project reference strictly against live projects reported by the target host. */
export function resolveTargetProject(
  projectRef: string,
  projects: readonly PaseoProjectSummary[],
):
  | { ok: true; project: PaseoProjectSummary }
  | { ok: false; errorCode: "PROJECT_NOT_FOUND" | "PROJECT_AMBIGUOUS"; reason: string } {
  const query = projectRef.trim();
  const lower = query.toLowerCase();

  const exactId = projects.find(p => p.projectId === query);
  if (exactId) return { ok: true, project: exactId };

  const exactPath = projects.find(p => p.rootPath === query);
  if (exactPath) return { ok: true, project: exactPath };

  const byName = projects.filter(p => p.name.toLowerCase() === lower);
  if (byName.length === 1) return { ok: true, project: byName[0]! };
  if (byName.length > 1) {
    const choices = byName.slice(0, 6).map(p => `${p.projectId} (${p.rootPath})`).join(", ");
    return {
      ok: false,
      errorCode: "PROJECT_AMBIGUOUS",
      reason: `Multiple projects match "${query}". Pass projectId or cwd: ${choices}`,
    };
  }

  const available = projects.slice(0, 12).map(p => p.name).join(", ");
  return {
    ok: false,
    errorCode: "PROJECT_NOT_FOUND",
    reason: available
      ? `Project "${query}" not found on target host. Available: ${available}`
      : `Project "${query}" not found and target host reports no Paseo projects.`,
  };
}

function providerMatchesConstraints(
  candidate: PaseoNodeCapabilities["providers"][number],
  requestedModel: string | undefined,
  modeId: string | undefined,
): boolean {
  return (
    candidate.ready === true &&
    (!requestedModel || candidate.models.includes(requestedModel)) &&
    (!modeId || candidate.modes.includes(modeId))
  );
}

function selectProviderForDispatch(
  capabilities: PaseoNodeCapabilities,
  requestedProvider: string | undefined,
  requestedModel: string | undefined,
  modeId: string | undefined,
) {
  const selected = requestedProvider
    ? capabilities.providers.find(candidate => candidate.id === requestedProvider)
    : capabilities.providers.find(candidate => providerMatchesConstraints(candidate, requestedModel, modeId));
  if (!selected || !providerMatchesConstraints(selected, requestedModel, modeId)) {
    const hasConstraint = Boolean(requestedProvider || requestedModel || modeId);
    return {
      ok: false,
      errorCode: "CAPABILITY_UNAVAILABLE" as const,
      reason: hasConstraint
        ? "The requested provider, model, or mode is unavailable on the target host."
        : "No ready agent provider is available on the target host.",
    } as const;
  }
  return { ok: true, provider: selected } as const;
}

export function mapPaseoAgentCreateOptions(input: {
  cwd?: string;
  intent: DispatchIntent;
  capabilities: PaseoNodeCapabilities;
  agentLabel: string;
}) {
  const { cwd, capabilities, agentLabel } = input;
  const parsed = dispatchIntentSchema.safeParse(input.intent);
  if (!parsed.success) {
    return { ok: false, errorCode: "DISPATCH_CONFIG_INVALID" as const, reason: "Invalid dispatch options." } as const;
  }
  const isEphemeral = parsed.data.workspaceMode === "ephemeral";
  if (!isEphemeral && (typeof cwd !== "string" || !cwd.trim() || CONTROLS_RE.test(cwd))) {
    return { ok: false, errorCode: "REPO_PATH_REQUIRED" as const, reason: "A valid target checkout path is required." } as const;
  }
  const { provider: requestedProvider, model: requestedModel, modeId, effort, idempotencyKey, prompt, title } = parsed.data;
  const picked = selectProviderForDispatch(capabilities, requestedProvider, requestedModel, modeId);
  if (!picked.ok) return picked;
  const selected = picked.provider;
  const resolvedModel = requestedModel ?? (requestedProvider ? undefined : (selected.defaultModel ?? selected.models[0]));
  const config = {
    provider: resolvedModel ? `${selected.id}/${resolvedModel}` : selected.id,
    ...(modeId ? { modeId } : {}),
    ...(effort ? { thinkingOptionId: effort } : {}),
  };
  return {
    ok: true,
    options: {
      ...(cwd !== undefined ? { cwd } : {}),
      idempotencyKey,
      config,
      prompt,
      title: title ?? agentLabel,
      labels: {
        "agentmesh.task": parsed.data.taskId,
        "agentmesh.attempt": parsed.data.attemptId,
        "agentmesh.idempotencyKey": idempotencyKey,
      },
    },
  } as const;
}
