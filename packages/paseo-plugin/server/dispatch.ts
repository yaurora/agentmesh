import { randomUUID } from "node:crypto";
import { join } from "node:path";
import {
  EPHEMERAL_PROJECT_SENTINEL,
  SERVER_ID_RE,
  checkTargetRoute,
  dispatchReceiptSchema,
  formatAgentLabel,
  mapPaseoAgentCreateOptions,
  matchProjectsByCwd,
  matchesProviderCapability,
  resolveDispatchReceipt,
  resolveTargetProject,
  sanitizeDispatchErrorText,
  validateDispatchIntentConstraints,
  type DispatchErrorCode,
  type DispatchIntent,
  type DispatchReceipt,
  type DispatchSelectionMode,
  type HostRoutingPolicy,
  type WorkspaceMode,
} from "@agentmesh/core";
import type { PaseoApi, PaseoWorkspaceAgentCreateOptions, PaseoWorkspaceCreateOptions, PaseoWorkspaceHandle } from "@getpaseo/client";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { z } from "zod";
import { CAPABILITY_TIMEOUT_MS } from "../shared/paseo-capabilities";
import {
  dispatchReceiptsRpc,
  dispatchRpc,
  taskStatusRpc,
  type DispatchRouteSummary,
} from "../shared/repos";
import { STORE_PRUNE_TARGET_BYTES, agentMeshV2Dir, readJsonStore, writeJsonStore, type BlockStore } from "./blocks";
import { readCapabilities, readLocalPaseoDirectory } from "./paseo-nodes";
import { createRepoProvisioner, type RepoProvisionPrepareResult } from "./repo-provision";
import { HostDirectoryUnavailableError, getEffectiveHostCapacity, readHostLoadFromHandle, type RoutingStore } from "./routing";
import type { TransferService } from "./transfer";

const DEFAULT_CREATE_TIMEOUT_MS = 30_000;
const MAX_STORED_RECEIPTS = 1_000;

function pruneReceipts(
  receipts: Record<string, DispatchReceipt>,
  preserveKey: string,
): Record<string, DispatchReceipt> {
  const out: Record<string, DispatchReceipt> = { ...receipts };
  const keys = Object.keys(out);
  const fits = () =>
    Object.keys(out).length <= MAX_STORED_RECEIPTS &&
    Buffer.byteLength(JSON.stringify({ version: 1, receipts: out }) + "\n", "utf8") <= STORE_PRUNE_TARGET_BYTES;
  if (fits()) return out;

  const evictable = keys
    .filter(k => k !== preserveKey && (out[k]!.status === "confirmed" || out[k]!.status === "failed"))
    .sort((a, b) => out[a]!.updatedAt - out[b]!.updatedAt || (a < b ? -1 : a > b ? 1 : 0));
  for (const key of evictable) {
    delete out[key];
    if (fits()) break;
  }
  return out;
}

function disposeRemoteSafe(target: PaseoApi | undefined) {
  if (!target || typeof target.dispose !== "function") return;
  try {
    void Promise.resolve(target.dispose()).catch(() => {});
  } catch {
    // Ignore disposal errors.
  }
}

async function withRemoteTimeout<T>(
  work: (isCancelled: () => boolean) => Promise<T>,
  timeoutMs: number,
): Promise<T> {
  let cancelled = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      cancelled = true;
      reject(new Error("Remote operation timed out."));
    }, timeoutMs);
    timer.unref?.();
  });
  try {
    return await Promise.race([work(() => cancelled), timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function openRemoteClient(paseo: PaseoApi, serverId: string, timeoutMs: number): Promise<PaseoApi> {
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const clientPromise = Promise.resolve().then(() => paseo.hosts.client(serverId));
  void clientPromise.then(handle => {
    if (timedOut) disposeRemoteSafe(handle);
    return undefined;
  }, () => undefined);
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      reject(new Error("Remote client open timed out."));
    }, timeoutMs);
    timer.unref?.();
  });
  try {
    return await Promise.race([clientPromise, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

const receiptStoreSchema = z.strictObject({
  version: z.literal(1),
  receipts: z.record(z.string(), dispatchReceiptSchema),
});

function validId(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 128 &&
    value !== "__proto__" && value !== "constructor" && value !== "prototype";
}

function fail(
  errorCode: DispatchErrorCode,
  reason: string,
  receipt?: DispatchReceipt,
  routeSummary?: DispatchRouteSummary,
) {
  return {
    ok: false as const,
    errorCode,
    reason,
    ...(receipt ? { receipt } : {}),
    ...(routeSummary ? { routeSummary } : {}),
  };
}

function isProjectlessUnsupportedError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err ?? "");
  if (/managed_directory|projectless|Update the host/i.test(msg)) return true;
  const mentionsLegacyKinds = /\bworktree\b/i.test(msg) && /\bdirectory\b/i.test(msg);
  const isSchemaValidation = /invalid[_\s]+(?:discriminator|union|enum|option|input|literal)|expected\b/i.test(msg);
  return mentionsLegacyKinds && isSchemaValidation;
}

function buildWorkspaceCreateSource(
  workspaceKind: "worktree" | "directory" | "managed_directory",
  targetCwd: string | undefined,
): PaseoWorkspaceCreateOptions["source"] {
  if (workspaceKind === "managed_directory") {
    // Paseo 0.22+ supports `{ kind: "managed_directory" }`; @getpaseo/client 0.21.3 types lag behind runtime.
    return { kind: "managed_directory" } as unknown as PaseoWorkspaceCreateOptions["source"];
  }
  return workspaceKind === "worktree"
    ? { kind: "worktree", cwd: targetCwd! }
    : { kind: "directory", path: targetCwd! };
}

function makeReceipt(
  intent: DispatchIntent,
  resolvedTargetServerId: string,
  selectionMode: DispatchSelectionMode,
  digest: string,
  status: DispatchReceipt["status"],
  createdAt: number,
  updatedAt: number,
  extra: Partial<Pick<DispatchReceipt, "workspaceId" | "agentId" | "agentLabel" | "errorCode">> = {},
): DispatchReceipt {
  const isEphemeral = intent.workspaceMode === "ephemeral";
  return dispatchReceiptSchema.parse({
    targetServerId: resolvedTargetServerId,
    ...(selectionMode === "auto" ? { selectionMode } : {}),
    ...(isEphemeral ? { workspaceMode: "ephemeral" as const } : {}),
    project: isEphemeral ? EPHEMERAL_PROJECT_SENTINEL : intent.project!,
    taskId: intent.taskId,
    attemptId: intent.attemptId,
    idempotencyKey: intent.idempotencyKey,
    normalizedConfigDigest: digest,
    status,
    createdAt,
    updatedAt,
    ...extra,
  });
}

function excerptText(raw: string | undefined, max: number): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  return trimmed.length <= max ? trimmed : trimmed.slice(0, max - 1) + "…";
}

function nonNegativeFinite(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function sanitizeUsage(usage: {
  inputTokens?: unknown;
  cachedInputTokens?: unknown;
  outputTokens?: unknown;
  totalCostUsd?: unknown;
} | undefined) {
  if (!usage || typeof usage !== "object") return undefined;
  const inputTokens = nonNegativeFinite(usage.inputTokens);
  const cachedInputTokens = nonNegativeFinite(usage.cachedInputTokens);
  const outputTokens = nonNegativeFinite(usage.outputTokens);
  const totalCostUsd = nonNegativeFinite(usage.totalCostUsd);
  const out = {
    ...(inputTokens !== undefined ? { inputTokens: Math.round(inputTokens) } : {}),
    ...(cachedInputTokens !== undefined ? { cachedInputTokens: Math.round(cachedInputTokens) } : {}),
    ...(outputTokens !== undefined ? { outputTokens: Math.round(outputTokens) } : {}),
    ...(totalCostUsd !== undefined ? { totalCostUsd } : {}),
  };
  return Object.keys(out).length > 0 ? out : undefined;
}

export interface Dispatcher {
  dispatch(rawInput: z.output<typeof dispatchRpc.input>, paseo: PaseoApi): Promise<z.output<typeof dispatchRpc.output>>;
  status(input: z.output<typeof taskStatusRpc.input>, paseo: PaseoApi): Promise<z.output<typeof taskStatusRpc.output>>;
}

export function registerDispatch(
  server: PluginServerContext,
  blocks: BlockStore,
  routing?: RoutingStore,
  options?: {
    storePath?: string;
    now?: () => number;
    remoteTimeoutMs?: number;
    createTimeoutMs?: number;
    transfer?: TransferService;
    allowFileRemoteForTests?: boolean;
    workerPollIntervalMs?: number;
  },
): Dispatcher {
  // Separate filename from 0.2.x repoId-keyed receipts so upgrades never fail schema validation.
  const storePath = options?.storePath ?? join(agentMeshV2Dir(), "dispatch-receipts-v3.json");
  const now = options?.now ?? Date.now;
  const remoteTimeoutMs = options?.remoteTimeoutMs ?? CAPABILITY_TIMEOUT_MS;
  const createTimeoutMs = options?.createTimeoutMs ?? DEFAULT_CREATE_TIMEOUT_MS;
  const repoProvisioner = createRepoProvisioner({
    blocks,
    transfer: options?.transfer,
    allowFileRemoteForTests: options?.allowFileRemoteForTests,
    workerPollIntervalMs: options?.workerPollIntervalMs,
  });
  let dispatchQueue: Promise<unknown> = Promise.resolve();
  let storeQueue: Promise<unknown> = Promise.resolve();

  function serializeDispatch<T>(fn: () => Promise<T>): Promise<T> {
    const next = dispatchQueue.then(fn, fn);
    dispatchQueue = next.catch(() => {});
    return next;
  }

  function serializeStore<T>(fn: () => Promise<T>): Promise<T> {
    const next = storeQueue.then(fn, fn);
    storeQueue = next.catch(() => {});
    return next;
  }

  function load(): Promise<z.output<typeof receiptStoreSchema>> {
    return serializeStore(async () =>
      (await readJsonStore(storePath, receiptStoreSchema)) ?? { version: 1, receipts: {} });
  }

  function saveReceipt(receipt: DispatchReceipt): Promise<DispatchReceipt> {
    return serializeStore(async () => {
      const store = (await readJsonStore(storePath, receiptStoreSchema)) ?? { version: 1, receipts: {} };
      store.receipts[receipt.idempotencyKey] = receipt;
      store.receipts = pruneReceipts(store.receipts, receipt.idempotencyKey);
      await writeJsonStore(storePath, store, { compact: true });
      return receipt;
    });
  }

  function deleteReceipt(idempotencyKey: string): Promise<void> {
    return serializeStore(async () => {
      const store = (await readJsonStore(storePath, receiptStoreSchema)) ?? { version: 1, receipts: {} };
      if (!Object.hasOwn(store.receipts, idempotencyKey)) return;
      delete store.receipts[idempotencyKey];
      await writeJsonStore(storePath, store, { compact: true });
    });
  }

  type DispatchResult = Awaited<ReturnType<Dispatcher["dispatch"]>>;
  type StatusResult = Awaited<ReturnType<Dispatcher["status"]>>;
  type StatusBase = {
    ok: true;
    idempotencyKey: string;
    targetServerId: string;
    workspaceMode?: WorkspaceMode;
    project: string;
    taskId: string;
    attemptId: string;
    receiptStatus: DispatchReceipt["status"];
    reconciled: boolean;
    workspaceId?: string;
    agentId?: string;
  };
  type LaunchCtx = {
    intent: DispatchIntent;
    targetServerId: string;
    selectionMode: DispatchSelectionMode;
    digest: string;
    createdAt: number;
    agentLabel: string;
    routeSummary: DispatchRouteSummary | undefined;
  };

  function makeStatusBase(receipt: DispatchReceipt, reconciled: boolean): StatusBase {
    return {
      ok: true as const,
      idempotencyKey: receipt.idempotencyKey,
      targetServerId: receipt.targetServerId,
      ...(receipt.workspaceMode ? { workspaceMode: receipt.workspaceMode } : {}),
      project: receipt.project,
      taskId: receipt.taskId,
      attemptId: receipt.attemptId,
      receiptStatus: receipt.status,
      reconciled,
      ...(receipt.workspaceId ? { workspaceId: receipt.workspaceId } : {}),
      ...(receipt.agentId ? { agentId: receipt.agentId } : {}),
    };
  }

  function unreachableStatus(
    baseObj: StatusBase,
    recommendedAction: string,
    extra?: { hasError?: boolean; errorSummary?: string },
  ): StatusResult {
    return {
      ...baseObj,
      state: "unreachable" as const,
      pendingPermissionCount: 0,
      hasError: extra?.hasError ?? false,
      ...(extra?.errorSummary ? { errorSummary: extra.errorSummary } : {}),
      safeToRedistribute: false,
      recommendedAction,
    };
  }

  async function verifyRemoteServerId(target: PaseoApi, expectedServerId: string): Promise<boolean> {
    const remoteDir = await withRemoteTimeout(() => target.hosts.list(), remoteTimeoutMs);
    const verifiedId = typeof remoteDir?.self?.serverId === "string" && SERVER_ID_RE.test(remoteDir.self.serverId)
      ? remoteDir.self.serverId
      : null;
    return verifiedId === expectedServerId;
  }

  async function resolveExistingReceipt(
    intent: DispatchIntent,
  ): Promise<{ done: true; result: DispatchResult } | { done: false; digest: string }> {
    let store: z.output<typeof receiptStoreSchema>;
    try {
      store = await load();
    } catch {
      return { done: true, result: fail("DISPATCH_CONFIG_INVALID", "Local dispatch receipt store is invalid or unreadable.") };
    }
    const existing = Object.hasOwn(store.receipts, intent.idempotencyKey) ? store.receipts[intent.idempotencyKey] : undefined;
    const resolution = resolveDispatchReceipt(intent, existing);
    if (resolution.action === "reject") {
      return { done: true, result: fail(resolution.errorCode, "Idempotency key already used with different dispatch parameters.") };
    }
    if (resolution.action === "hold") {
      return {
        done: true,
        result: fail(resolution.errorCode, "Prior dispatch outcome is unconfirmed. Reconcile on the target host before retrying.", resolution.receipt),
      };
    }
    if (resolution.action === "reuse") {
      if (resolution.receipt.workspaceMode !== "ephemeral") {
        try {
          if (await blocks.isBlocked(resolution.receipt.targetServerId, [resolution.receipt.project, intent.cwd])) {
            return {
              done: true,
              result: fail(
                "PROJECT_BLOCKED",
                "This project is blocked for plugin-initiated dispatch on the target host (host-level-guardrail).",
                resolution.receipt,
              ),
            };
          }
        } catch {
          return { done: true, result: fail("DISPATCH_CONFIG_INVALID", "Local blocklist configuration is invalid or unreadable.") };
        }
      }
      return {
        done: true,
        result: { ok: true as const, reused: true, trustBoundary: "host-level-guardrail" as const, receipt: resolution.receipt },
      };
    }
    return { done: false, digest: resolution.digest };
  }

  async function validateLocalStores(isAuto: boolean): Promise<DispatchResult | null> {
    try {
      await blocks.list();
      if (isAuto) {
        if (!routing) return fail("DISPATCH_CONFIG_INVALID", "Automatic routing store is unavailable.");
        await routing.getPolicy();
      }
      return null;
    } catch {
      return fail("DISPATCH_CONFIG_INVALID", "Local routing or blocklist configuration is invalid or unreadable.");
    }
  }

  async function resolveAutoTarget(
    intent: DispatchIntent,
    paseo: PaseoApi,
  ): Promise<{ ok: true; targetServerId: string; isSelf: boolean; routeSummary: DispatchRouteSummary } | { ok: false; result: DispatchResult }> {
    let plan;
    try {
      plan = await routing!.plan({
        ...(intent.workspaceMode ? { workspaceMode: intent.workspaceMode } : {}),
        ...(intent.project ? { project: intent.project } : {}),
        ...(intent.provisionRepo ? { provisionRepo: intent.provisionRepo } : {}),
        ...(intent.provisionOptions ? { provisionOptions: intent.provisionOptions } : {}),
        ...(intent.routing ?? {}),
        ...(intent.provider ? { provider: intent.provider } : {}),
        ...(intent.model ? { model: intent.model } : {}),
        ...(intent.modeId ? { modeId: intent.modeId } : {}),
      }, paseo, { throwOnDirectoryError: true });
    } catch (err) {
      if (err instanceof HostDirectoryUnavailableError) {
        return { ok: false, result: fail("NODE_OFFLINE", "Paseo host directory unavailable.") };
      }
      return { ok: false, result: fail("DISPATCH_CONFIG_INVALID", "Automatic routing failed due to invalid local routing configuration.") };
    }
    const routeSummary: DispatchRouteSummary = {
      selectionMode: "auto",
      candidatesCount: plan.candidates.length,
      eligibleCount: plan.candidates.filter(c => c.eligible).length,
      ...(plan.action === "dispatch"
        ? { selectedServerId: plan.selectedServerId, matchedRules: plan.matchedRules }
        : { reasonCode: plan.reasonCode }),
    };
    if (plan.action === "stay_in_session") {
      return { ok: false, result: fail("ROUTE_STAY_IN_SESSION", plan.reason, undefined, routeSummary) };
    }
    if (plan.action === "blocked") {
      return { ok: false, result: fail("ROUTE_BLOCKED", plan.reason, undefined, routeSummary) };
    }
    return { ok: true, targetServerId: plan.selectedServerId, isSelf: plan.isSelf, routeSummary };
  }

  async function checkExplicitHostPolicy(targetServerId: string, isSelf: boolean): Promise<DispatchResult | null> {
    if (!routing) return null;
    let explicitPolicy;
    try {
      explicitPolicy = await routing.getPolicy();
    } catch {
      return fail("DISPATCH_CONFIG_INVALID", "Local routing configuration is invalid or unreadable.");
    }
    const { effectiveRole, maxConcurrent, drain } = getEffectiveHostCapacity(explicitPolicy, targetServerId, isSelf);
    if (drain) return fail("ROUTE_BLOCKED", "Target host is draining; un-drain host policy before dispatching.");
    if (effectiveRole === "reserved" || maxConcurrent === 0) {
      return fail("ROUTE_BLOCKED", "Target host is reserved (maxConcurrent = 0); update host policy before dispatching.");
    }
    return null;
  }

  async function resolveExplicitTarget(
    intent: DispatchIntent,
    paseo: PaseoApi,
  ): Promise<{ ok: true; targetServerId: string; isSelf: boolean; routeSummary: undefined } | { ok: false; result: DispatchResult }> {
    if (intent.workspaceMode !== "ephemeral") {
      try {
        if (await blocks.isBlocked(intent.targetServerId, [intent.project, intent.cwd])) {
          return {
            ok: false,
            result: fail("PROJECT_BLOCKED", "This project is blocked for plugin-initiated dispatch on the target host (host-level-guardrail)."),
          };
        }
      } catch {
        return { ok: false, result: fail("DISPATCH_CONFIG_INVALID", "Local blocklist configuration is invalid or unreadable.") };
      }
    }
    let directory;
    try {
      directory = await withRemoteTimeout(() => readLocalPaseoDirectory(paseo), remoteTimeoutMs);
    } catch {
      return { ok: false, result: fail("NODE_OFFLINE", "Paseo host directory unavailable.") };
    }
    const targetNode = directory.nodes.find(node => node.serverId === intent.targetServerId);
    const route = checkTargetRoute({ selfServerId: directory.self.serverId, targetServerId: intent.targetServerId, node: targetNode });
    if (!route.ok) return { ok: false, result: fail(route.errorCode, route.reason) };
    const policyFail = await checkExplicitHostPolicy(intent.targetServerId, route.isSelf);
    if (policyFail) return { ok: false, result: policyFail };
    return { ok: true, targetServerId: intent.targetServerId, isSelf: route.isSelf, routeSummary: undefined };
  }

  async function checkAttemptCollision(
    intent: DispatchIntent,
    targetServerId: string,
    routeSummary: DispatchRouteSummary | undefined,
  ): Promise<DispatchResult | null> {
    const latestStore = await load().catch(() => undefined);
    if (!latestStore) {
      return fail("DISPATCH_CONFIG_INVALID", "Local dispatch receipt store is invalid or unreadable.", undefined, routeSummary);
    }
    const collided = Object.values(latestStore.receipts).some(r =>
      r.idempotencyKey !== intent.idempotencyKey &&
      r.targetServerId === targetServerId &&
      r.taskId === intent.taskId &&
      r.attemptId === intent.attemptId);
    if (collided) {
      return fail(
        "DISPATCH_CONFLICT",
        "Another dispatch receipt already uses this (targetServerId, taskId, attemptId) with a different idempotencyKey.",
        undefined,
        routeSummary,
      );
    }
    return null;
  }

  async function recheckAutoTargetOnHandle(
    target: PaseoApi,
    targetServerId: string,
    isSelf: boolean,
    intent: DispatchIntent,
    routeSummary: DispatchRouteSummary | undefined,
  ): Promise<DispatchResult | null> {
    let freshPolicy;
    try {
      freshPolicy = await routing!.getPolicy();
      if (intent.workspaceMode !== "ephemeral" && await blocks.isBlocked(targetServerId, [intent.project])) {
        return fail("PROJECT_BLOCKED", "This project is blocked for plugin-initiated dispatch on the selected host (host-level-guardrail).", undefined, routeSummary);
      }
    } catch {
      return fail("DISPATCH_CONFIG_INVALID", "Local routing or blocklist configuration is invalid or unreadable.", undefined, routeSummary);
    }
    const { effectiveRole, maxConcurrent, drain } = getEffectiveHostCapacity(freshPolicy, targetServerId, isSelf);
    if (drain || effectiveRole === "reserved" || maxConcurrent === 0) {
      return fail("ROUTE_CAPACITY_CHANGED", "Selected host became draining or reserved before workspace creation.", undefined, routeSummary);
    }
    const liveLoad = await readHostLoadFromHandle(target, targetServerId, remoteTimeoutMs);
    if (liveLoad.unavailable || liveLoad.hasMore) {
      return fail("ROUTE_LOAD_UNAVAILABLE", "Selected host active load could not be verified (unavailable, timed out, or paginated).", undefined, routeSummary);
    }
    if (liveLoad.activeCount >= maxConcurrent) {
      return fail("ROUTE_CAPACITY_CHANGED", `Selected host reached capacity (${liveLoad.activeCount}/${maxConcurrent}) before workspace creation.`, undefined, routeSummary);
    }
    return null;
  }

  async function checkProjectBlockedFailClosed(
    targetServerId: string,
    refs: readonly (string | undefined)[],
    routeSummary: DispatchRouteSummary | undefined,
  ): Promise<DispatchResult | null> {
    try {
      if (await blocks.isBlocked(targetServerId, refs)) {
        return fail("PROJECT_BLOCKED", "This project is blocked for plugin-initiated dispatch on the target host (host-level-guardrail).", undefined, routeSummary);
      }
      return null;
    } catch {
      return fail("DISPATCH_CONFIG_INVALID", "Local blocklist configuration is invalid or unreadable.", undefined, routeSummary);
    }
  }

  async function resolveTargetCwdAndKind(
    intent: DispatchIntent,
    targetServerId: string,
    capabilities: Awaited<ReturnType<typeof readCapabilities>>,
    routeSummary: DispatchRouteSummary | undefined,
  ): Promise<{ ok: true; cwd?: string; workspaceKind: "worktree" | "directory" | "managed_directory" } | { ok: false; result: DispatchResult }> {
    if (intent.workspaceMode === "ephemeral") {
      return { ok: true, workspaceKind: "managed_directory" };
    }
    const liveProjects = capabilities.projects ?? [];
    if (!intent.cwd) {
      const resolved = resolveTargetProject(intent.project!, liveProjects);
      if (!resolved.ok) return { ok: false, result: fail(resolved.errorCode, resolved.reason, undefined, routeSummary) };
      const blocked = await checkProjectBlockedFailClosed(
        targetServerId,
        [intent.project, resolved.project.projectId, resolved.project.name, resolved.project.rootPath],
        routeSummary,
      );
      if (blocked) return { ok: false, result: blocked };
      return { ok: true, cwd: resolved.project.rootPath, workspaceKind: resolved.project.kind === "git" ? "worktree" : "directory" };
    }
    const matchedByCwd = matchProjectsByCwd(intent.cwd, liveProjects);
    const resolvedByRef = resolveTargetProject(intent.project!, liveProjects);
    const allMatched = resolvedByRef.ok ? [...matchedByCwd, resolvedByRef.project] : matchedByCwd;
    const blockRefs = [intent.project, intent.cwd, ...allMatched.flatMap(p => [p.projectId, p.name, p.rootPath])];
    const blocked = await checkProjectBlockedFailClosed(targetServerId, blockRefs, routeSummary);
    if (blocked) return { ok: false, result: blocked };
    const workspaceKind = matchedByCwd.length > 0 && matchedByCwd[0]!.kind !== "git" ? "directory" : "worktree";
    return { ok: true, cwd: intent.cwd, workspaceKind };
  }

  async function saveUnknownReceipt(ctx: LaunchCtx, message: string, workspaceId?: string): Promise<DispatchResult> {
    const unknown = await saveReceipt(makeReceipt(
      ctx.intent,
      ctx.targetServerId,
      ctx.selectionMode,
      ctx.digest,
      "unknown",
      ctx.createdAt,
      now(),
      { ...(workspaceId ? { workspaceId } : {}), agentLabel: ctx.agentLabel, errorCode: "DISPATCH_OUTCOME_UNKNOWN" },
    ));
    return fail("DISPATCH_OUTCOME_UNKNOWN", message, unknown, ctx.routeSummary);
  }

  async function archiveWorkspaceBestEffort(target: PaseoApi, workspace: PaseoWorkspaceHandle, workspaceId: string): Promise<void> {
    try {
      if (typeof workspace.archive === "function") {
        await withRemoteTimeout(() => (workspace.archive as (opts?: unknown) => Promise<unknown>)({ force: true }), remoteTimeoutMs);
        return;
      }
      if (typeof target.workspaces?.archive === "function") {
        await withRemoteTimeout(() => target.workspaces.archive(workspaceId), remoteTimeoutMs);
      }
    } catch {
      // Best-effort cleanup of unobservable projectless workspace.
    }
  }

  async function verifyProjectlessAgentVisible(target: PaseoApi, agentId: string): Promise<boolean> {
    if (typeof target.agents?.ref !== "function") return true;
    try {
      const handle = target.agents.ref(agentId);
      if (typeof handle?.refresh !== "function") return true;
      const refreshed = await withRemoteTimeout(() => handle.refresh(), remoteTimeoutMs);
      return Boolean(refreshed?.agent ?? handle.current?.());
    } catch {
      return false;
    }
  }

  async function createRemoteWorkspace(
    target: PaseoApi,
    ctx: LaunchCtx,
    targetCwd: string | undefined,
    workspaceKind: "worktree" | "directory" | "managed_directory",
  ): Promise<{ ok: true; workspace: PaseoWorkspaceHandle; workspaceId: string } | { ok: false; result: DispatchResult }> {
    let workspace: PaseoWorkspaceHandle;
    try {
      workspace = await withRemoteTimeout(
        () => target.workspaces.create({
          source: buildWorkspaceCreateSource(workspaceKind, targetCwd),
          idempotencyKey: ctx.intent.idempotencyKey,
          ...(workspaceKind === "managed_directory" ? { title: ctx.intent.title ?? ctx.agentLabel } : {}),
        }),
        createTimeoutMs,
      );
    } catch (err) {
      if (workspaceKind === "managed_directory" && isProjectlessUnsupportedError(err)) {
        await deleteReceipt(ctx.intent.idempotencyKey).catch(() => {});
        return {
          ok: false,
          result: fail("PROJECTLESS_UNSUPPORTED", "Target Paseo host does not support projectless managed_directory workspaces.", undefined, ctx.routeSummary),
        };
      }
      return { ok: false, result: await saveUnknownReceipt(ctx, "Workspace creation outcome could not be confirmed.") };
    }
    const workspaceId = validId(workspace?.id) ? workspace.id : undefined;
    if (!workspaceId) {
      return { ok: false, result: await saveUnknownReceipt(ctx, "Workspace handle missing workspace identifier.") };
    }
    return { ok: true, workspace, workspaceId };
  }

  async function createRemoteAgent(
    target: PaseoApi,
    workspace: PaseoWorkspaceHandle,
    agentOptions: Extract<ReturnType<typeof mapPaseoAgentCreateOptions>, { ok: true }>["options"],
    ctx: LaunchCtx,
    workspaceId: string,
  ): Promise<{ ok: true; agentId: string } | { ok: false; result: DispatchResult }> {
    let agentId: string | undefined;
    try {
      const { cwd: _, ...workspaceAgentOptions } = agentOptions;
      const agent = await withRemoteTimeout(async () => {
        if (typeof workspace.agents?.create === "function") {
          return workspace.agents.create(workspaceAgentOptions as PaseoWorkspaceAgentCreateOptions);
        }
        if (workspace.directory) return target.agents.create({ ...agentOptions, cwd: workspace.directory });
        return undefined;
      }, createTimeoutMs);
      agentId = validId(agent?.id) ? agent.id : undefined;
    } catch {
      return { ok: false, result: await saveUnknownReceipt(ctx, "Agent launch outcome could not be confirmed.", workspaceId) };
    }
    if (!agentId) {
      return { ok: false, result: await saveUnknownReceipt(ctx, "Agent handle missing agent identifier.", workspaceId) };
    }
    return { ok: true, agentId };
  }

  async function launchWorkspaceAndAgent(
    target: PaseoApi,
    ctx: LaunchCtx,
    targetCwd: string | undefined,
    workspaceKind: "worktree" | "directory" | "managed_directory",
    agentOptions: Extract<ReturnType<typeof mapPaseoAgentCreateOptions>, { ok: true }>["options"],
    state: { pendingSaved: boolean },
  ): Promise<DispatchResult> {
    try {
      await saveReceipt(makeReceipt(ctx.intent, ctx.targetServerId, ctx.selectionMode, ctx.digest, "pending", ctx.createdAt, now(), { agentLabel: ctx.agentLabel }));
      state.pendingSaved = true;
    } catch {
      return fail("DISPATCH_CONFIG_INVALID", "Local dispatch receipt store could not be updated.", undefined, ctx.routeSummary);
    }

    const wsRes = await createRemoteWorkspace(target, ctx, targetCwd, workspaceKind);
    if (!wsRes.ok) return wsRes.result;
    const pending = await saveReceipt(makeReceipt(ctx.intent, ctx.targetServerId, ctx.selectionMode, ctx.digest, "pending", ctx.createdAt, now(), { workspaceId: wsRes.workspaceId, agentLabel: ctx.agentLabel }));

    const agentRes = await createRemoteAgent(target, wsRes.workspace, agentOptions, ctx, pending.workspaceId!);
    if (!agentRes.ok) return agentRes.result;

    if (workspaceKind === "managed_directory" && !(await verifyProjectlessAgentVisible(target, agentRes.agentId))) {
      await archiveWorkspaceBestEffort(target, wsRes.workspace, wsRes.workspaceId);
      await deleteReceipt(ctx.intent.idempotencyKey).catch(() => {});
      return fail("PROJECTLESS_UNSUPPORTED", "Target Paseo runtime hides projectless workspaces from plugins; update Paseo to enable projectless_workspaces.", undefined, ctx.routeSummary);
    }

    const confirmed = await saveReceipt(makeReceipt(ctx.intent, ctx.targetServerId, ctx.selectionMode, ctx.digest, "confirmed", ctx.createdAt, now(), { workspaceId: wsRes.workspaceId, agentId: agentRes.agentId, agentLabel: ctx.agentLabel }));
    return {
      ok: true as const,
      reused: false,
      trustBoundary: "host-level-guardrail" as const,
      receipt: confirmed,
      ...(ctx.routeSummary ? { routeSummary: ctx.routeSummary } : {}),
    };
  }

  function annotateProvisionSummary(
    base: DispatchRouteSummary | undefined,
    selectionMode: DispatchSelectionMode,
    targetServerId: string,
    prep: Extract<RepoProvisionPrepareResult, { ok: true }>,
  ): DispatchRouteSummary {
    return {
      ...(base ?? {
        selectionMode,
        selectedServerId: targetServerId,
        candidatesCount: 1,
        eligibleCount: 1,
      }),
      provisioned: true,
      provisionStrategy: prep.strategy,
      registeredAsProject: prep.registeredAsProject,
    };
  }

  async function readTargetHostPolicy(
    targetServerId: string,
    routeSummary: DispatchRouteSummary | undefined,
  ): Promise<{ ok: true; policy: HostRoutingPolicy | undefined } | { ok: false; result: DispatchResult }> {
    if (!routing) return { ok: true, policy: undefined };
    try {
      const policy = await routing.getPolicy();
      return {
        ok: true,
        policy: Object.hasOwn(policy.hostsByServerId, targetServerId) ? policy.hostsByServerId[targetServerId] : undefined,
      };
    } catch {
      return {
        ok: false,
        result: fail("DISPATCH_CONFIG_INVALID", "Local routing policy configuration is invalid or unreadable.", undefined, routeSummary),
      };
    }
  }

  async function launchProvisionedManagedWorkspace(
    target: PaseoApi,
    targetIsSelf: boolean,
    ctx: LaunchCtx,
    prep: Extract<RepoProvisionPrepareResult, { ok: true; mode: "managed_cache" }>,
    capabilities: Awaited<ReturnType<typeof readCapabilities>>,
    state: { pendingSaved: boolean },
  ): Promise<DispatchResult> {
    try {
      await saveReceipt(makeReceipt(ctx.intent, ctx.targetServerId, ctx.selectionMode, ctx.digest, "pending", ctx.createdAt, now(), { agentLabel: ctx.agentLabel }));
      state.pendingSaved = true;
    } catch {
      return fail("DISPATCH_CONFIG_INVALID", "Local dispatch receipt store could not be updated.", undefined, ctx.routeSummary);
    }

    const wsRes = await createRemoteWorkspace(target, ctx, undefined, "managed_directory");
    if (!wsRes.ok) return wsRes.result;
    const wsDir = wsRes.workspace.directory ?? wsRes.workspace.current?.()?.workspaceDirectory;
    if (!wsDir) {
      await archiveWorkspaceBestEffort(target, wsRes.workspace, wsRes.workspaceId);
      await deleteReceipt(ctx.intent.idempotencyKey).catch(() => {});
      return fail("REPO_PROVISION_FAILED", "Managed directory workspace missing filesystem path.", undefined, ctx.routeSummary);
    }

    const checkout = await repoProvisioner.checkoutManagedWorkspace({
      target,
      targetIsSelf,
      repoKey: prep.repoKey,
      workspaceDir: wsDir,
      targetSha: prep.targetSha,
      attemptSlug: ctx.intent.attemptId,
      originUrl: prep.originUrl,
    });
    if (!checkout.ok) {
      await archiveWorkspaceBestEffort(target, wsRes.workspace, wsRes.workspaceId);
      await deleteReceipt(ctx.intent.idempotencyKey).catch(() => {});
      return fail(checkout.errorCode, checkout.reason, undefined, ctx.routeSummary);
    }

    const mapped = mapPaseoAgentCreateOptions({ cwd: wsDir, intent: ctx.intent, capabilities, agentLabel: ctx.agentLabel });
    if (!mapped.ok) {
      await archiveWorkspaceBestEffort(target, wsRes.workspace, wsRes.workspaceId);
      await deleteReceipt(ctx.intent.idempotencyKey).catch(() => {});
      return fail(mapped.errorCode, mapped.reason, undefined, ctx.routeSummary);
    }

    const pending = await saveReceipt(makeReceipt(ctx.intent, ctx.targetServerId, ctx.selectionMode, ctx.digest, "pending", ctx.createdAt, now(), { workspaceId: wsRes.workspaceId, agentLabel: ctx.agentLabel }));
    const agentRes = await createRemoteAgent(target, wsRes.workspace, mapped.options, ctx, pending.workspaceId!);
    if (!agentRes.ok) return agentRes.result;

    if (!(await verifyProjectlessAgentVisible(target, agentRes.agentId))) {
      await archiveWorkspaceBestEffort(target, wsRes.workspace, wsRes.workspaceId);
      await deleteReceipt(ctx.intent.idempotencyKey).catch(() => {});
      return fail("PROJECTLESS_UNSUPPORTED", "Target Paseo runtime hides projectless workspaces from plugins; update Paseo to enable projectless_workspaces.", undefined, ctx.routeSummary);
    }

    const confirmed = await saveReceipt(makeReceipt(ctx.intent, ctx.targetServerId, ctx.selectionMode, ctx.digest, "confirmed", ctx.createdAt, now(), { workspaceId: wsRes.workspaceId, agentId: agentRes.agentId, agentLabel: ctx.agentLabel }));
    return {
      ok: true as const,
      reused: false,
      trustBoundary: "host-level-guardrail" as const,
      receipt: confirmed,
      ...(ctx.routeSummary ? { routeSummary: ctx.routeSummary } : {}),
    };
  }

  async function executeProvisionedDispatch(
    paseo: PaseoApi,
    target: PaseoApi,
    isSelf: boolean,
    ctx: LaunchCtx,
    capabilities: Awaited<ReturnType<typeof readCapabilities>>,
    launchState: { pendingSaved: boolean },
  ): Promise<DispatchResult> {
    if (!matchesProviderCapability(capabilities, ctx.intent)) {
      return fail("CAPABILITY_UNAVAILABLE", "Target host lacks a ready provider/model/mode matching this dispatch.", undefined, ctx.routeSummary);
    }
    const policyRes = await readTargetHostPolicy(ctx.targetServerId, ctx.routeSummary);
    if (!policyRes.ok) return policyRes.result;
    const targetHostPolicy = policyRes.policy;
    const prep = await repoProvisioner.prepareTarget({
      paseo,
      target,
      targetServerId: ctx.targetServerId,
      targetIsSelf: isSelf,
      project: ctx.intent.project!,
      provisionRepo: ctx.intent.provisionRepo as Exclude<typeof ctx.intent.provisionRepo, undefined | "never">,
      provisionOptions: ctx.intent.provisionOptions,
      targetHostPolicy,
    });
    if (!prep.ok) return fail(prep.errorCode, prep.reason, undefined, ctx.routeSummary);
    const provCtx: LaunchCtx = {
      ...ctx,
      routeSummary: annotateProvisionSummary(ctx.routeSummary, ctx.selectionMode, ctx.targetServerId, prep),
    };
    if (prep.mode === "managed_cache") {
      return launchProvisionedManagedWorkspace(target, isSelf, provCtx, prep, capabilities, launchState);
    }
    const mapped = mapPaseoAgentCreateOptions({ cwd: prep.targetPath, intent: provCtx.intent, capabilities, agentLabel: provCtx.agentLabel });
    if (!mapped.ok) return fail(mapped.errorCode, mapped.reason, undefined, provCtx.routeSummary);
    return launchWorkspaceAndAgent(target, provCtx, prep.targetPath, "worktree", mapped.options, launchState);
  }

  async function executeDispatchOnHandle(
    paseo: PaseoApi,
    target: PaseoApi,
    isSelf: boolean,
    isAuto: boolean,
    ctx: LaunchCtx,
    launchState: { pendingSaved: boolean },
  ): Promise<DispatchResult> {
    if (!isSelf && !(await verifyRemoteServerId(target, ctx.targetServerId))) {
      return fail("NODE_IDENTITY_MISMATCH", "Target host identity did not match the requested server ID.", undefined, ctx.routeSummary);
    }
    if (isAuto) {
      const recheckFail = await recheckAutoTargetOnHandle(target, ctx.targetServerId, isSelf, ctx.intent, ctx.routeSummary);
      if (recheckFail) return recheckFail;
    }
    const capabilities = await withRemoteTimeout(isCancelled => readCapabilities(target, isSelf, isCancelled), remoteTimeoutMs);
    const cwdRes = await resolveTargetCwdAndKind(ctx.intent, ctx.targetServerId, capabilities, ctx.routeSummary);
    if (!cwdRes.ok) {
      const shouldProvision =
        cwdRes.result.ok === false &&
        cwdRes.result.errorCode === "PROJECT_NOT_FOUND" &&
        ctx.intent.provisionRepo !== undefined &&
        ctx.intent.provisionRepo !== "never";
      if (shouldProvision) {
        return executeProvisionedDispatch(paseo, target, isSelf, ctx, capabilities, launchState);
      }
      return cwdRes.result;
    }
    const mapped = mapPaseoAgentCreateOptions({ cwd: cwdRes.cwd, intent: ctx.intent, capabilities, agentLabel: ctx.agentLabel });
    if (!mapped.ok) return fail(mapped.errorCode, mapped.reason, undefined, ctx.routeSummary);
    return launchWorkspaceAndAgent(target, ctx, cwdRes.cwd, cwdRes.workspaceKind, mapped.options, launchState);
  }

  const dispatch: Dispatcher["dispatch"] = (rawInput, paseo) => serializeDispatch(async () => {
    const idempotencyKey = rawInput.idempotencyKey ?? `disp-${randomUUID().slice(0, 12)}`;
    const intent: DispatchIntent = {
      ...rawInput,
      idempotencyKey,
      taskId: rawInput.taskId ?? idempotencyKey,
      attemptId: rawInput.attemptId ?? "a1",
    };

    const constraintCheck = validateDispatchIntentConstraints(intent);
    if (!constraintCheck.ok) return fail(constraintCheck.errorCode, constraintCheck.reason);

    const existingOutcome = await resolveExistingReceipt(intent);
    if (existingOutcome.done) return existingOutcome.result;

    const isAuto = intent.targetServerId === "auto";
    const storeFail = await validateLocalStores(isAuto);
    if (storeFail) return storeFail;

    const targetRes = isAuto ? await resolveAutoTarget(intent, paseo) : await resolveExplicitTarget(intent, paseo);
    if (!targetRes.ok) return targetRes.result;

    const collisionFail = await checkAttemptCollision(intent, targetRes.targetServerId, targetRes.routeSummary);
    if (collisionFail) return collisionFail;

    let remote: PaseoApi | undefined;
    const launchState = { pendingSaved: false };
    const ctx: LaunchCtx = {
      intent,
      targetServerId: targetRes.targetServerId,
      selectionMode: isAuto ? "auto" : "explicit",
      digest: existingOutcome.digest,
      createdAt: now(),
      agentLabel: formatAgentLabel(intent.role),
      routeSummary: targetRes.routeSummary,
    };

    try {
      const target = targetRes.isSelf ? paseo : (remote = await openRemoteClient(paseo, targetRes.targetServerId, remoteTimeoutMs));
      return await executeDispatchOnHandle(paseo, target, targetRes.isSelf, isAuto, ctx, launchState);
    } catch {
      const errorCode = launchState.pendingSaved ? "DISPATCH_OUTCOME_UNKNOWN" : "NODE_OFFLINE";
      const message = launchState.pendingSaved
        ? "Dispatch outcome could not be persisted after remote start."
        : "Target host became unreachable before workspace creation.";
      return fail(errorCode, message, undefined, ctx.routeSummary);
    } finally {
      disposeRemoteSafe(remote);
    }
  });

  function findReconciliationMatch(entries: Awaited<ReturnType<PaseoApi["agents"]["list"]>>["entries"], receipt: DispatchReceipt) {
    const exactMatch = entries.find(entry => entry.agent?.labels?.["agentmesh.idempotencyKey"] === receipt.idempotencyKey);
    return exactMatch ?? entries.find(entry =>
      entry.agent?.labels?.["agentmesh.idempotencyKey"] === undefined &&
      entry.agent?.labels?.["agentmesh.task"] === receipt.taskId &&
      entry.agent?.labels?.["agentmesh.attempt"] === receipt.attemptId);
  }

  async function reconcileUnknownReceipt(
    target: PaseoApi,
    receipt: DispatchReceipt,
  ): Promise<{ ok: true; receipt: DispatchReceipt; reconciled: boolean } | { ok: false; result: StatusResult }> {
    const baseObj = makeStatusBase(receipt, false);
    if (typeof target.agents?.list !== "function") {
      return { ok: false, result: unreachableStatus(baseObj, "Hold — target cannot list agents to reconcile DISPATCH_OUTCOME_UNKNOWN.") };
    }
    const listed = await withRemoteTimeout(
      () => target.agents.list({ includeBackground: true, filter: { includeArchived: true } }),
      remoteTimeoutMs,
    );
    if (!listed || typeof listed !== "object" || !Array.isArray(listed.entries)) {
      return { ok: false, result: unreachableStatus(baseObj, "Hold — target returned malformed agent listing; cannot prove absence safely.") };
    }
    const match = findReconciliationMatch(listed.entries, receipt);
    if (!match) {
      if (listed.pageInfo?.hasMore === true) {
        return { ok: false, result: unreachableStatus(baseObj, "Hold — target agent list is truncated; cannot prove absence safely.") };
      }
      return {
        ok: false,
        result: {
          ...baseObj,
          state: "not_started" as const,
          pendingPermissionCount: 0,
          hasError: false,
          safeToRedistribute: true,
          recommendedAction: "Confirmed absent on target host. Safe to retry or re-distribute with a new idempotencyKey.",
        },
      };
    }
    const recoveredWorkspaceId = validId(match.agent.workspaceId) ? match.agent.workspaceId : receipt.workspaceId;
    if (validId(match.agent.id) && recoveredWorkspaceId) {
      const { errorCode: _dropped, ...receiptWithoutError } = receipt;
      const updated = await saveReceipt(dispatchReceiptSchema.parse({
        ...receiptWithoutError,
        status: "confirmed",
        workspaceId: recoveredWorkspaceId,
        agentId: match.agent.id,
        updatedAt: now(),
      }));
      return { ok: true, receipt: updated, reconciled: true };
    }
    return { ok: false, result: unreachableStatus(baseObj, "Hold — matching agent found without complete handle; inspect target host manually.") };
  }

  async function fetchOutcomeExcerpt(handle: ReturnType<PaseoApi["agents"]["ref"]>): Promise<string | undefined> {
    if (typeof handle.timeline?.refetch !== "function") return undefined;
    try {
      const timeline = await withRemoteTimeout(() => handle.timeline.refetch({ direction: "tail", limit: 12 }), remoteTimeoutMs);
      const lastAssistant = [...(timeline.entries ?? [])]
        .reverse()
        .find(entry => entry.item?.type === "assistant_message" && typeof entry.item.text === "string");
      if (lastAssistant && lastAssistant.item.type === "assistant_message") {
        return excerptText(lastAssistant.item.text, 1500);
      }
    } catch {
      // Outcome text is optional; never mask live lifecycle status.
    }
    return undefined;
  }

  function resolveLifecycleVerdict(
    snap: NonNullable<ReturnType<ReturnType<PaseoApi["agents"]["ref"]>["current"]>>,
    isWaitingPermission: boolean,
    hasError: boolean,
  ): { state: "waiting_permission" | "running" | "failed" | "completed" | "unreachable"; safeToRedistribute: boolean; recommendedAction: string } {
    if (isWaitingPermission) {
      return { state: "waiting_permission", safeToRedistribute: false, recommendedAction: "Agent is alive and waiting for permission approval — do not kill or re-distribute." };
    }
    if (snap.status === "running" || snap.status === "initializing" || (snap.activeTurn != null && snap.status !== "error" && snap.status !== "closed")) {
      return { state: "running", safeToRedistribute: false, recommendedAction: "Task is still running on target host. Wait and re-check status rather than duplicating work." };
    }
    if (hasError) {
      return { state: "failed", safeToRedistribute: true, recommendedAction: "Inspect partial edits/side effects, then re-distribute with a new attemptId and idempotencyKey." };
    }
    if (snap.status === "closed" || (snap.archivedAt != null && snap.status !== "idle")) {
      return { state: "failed", safeToRedistribute: true, recommendedAction: "Session closed before clean idle completion. Check target worktree before re-distributing." };
    }
    if (snap.status === "idle") {
      return { state: "completed", safeToRedistribute: false, recommendedAction: "Review outcomeExcerpt and verify diffs/checks on the target worktree." };
    }
    return { state: "unreachable", safeToRedistribute: false, recommendedAction: "Hold — agent reported an unrecognized lifecycle state; inspect target host manually." };
  }

  function classifyAgentSnapshot(
    baseObj: StatusBase,
    snap: NonNullable<ReturnType<ReturnType<PaseoApi["agents"]["ref"]>["current"]>>,
    outcomeExcerpt: string | undefined,
  ): StatusResult {
    const pendingPermissionCount = Array.isArray(snap.pendingPermissions) ? snap.pendingPermissions.length : 0;
    const isWaitingPermission = pendingPermissionCount > 0 || snap.attentionReason === "permission";
    const errorSummary = sanitizeDispatchErrorText(snap.lastError, 240);
    const hasError = snap.status === "error" || Boolean(snap.lastError) || snap.attentionReason === "error";
    const usage = sanitizeUsage(snap.lastUsage);
    return {
      ...baseObj,
      pendingPermissionCount,
      ...(outcomeExcerpt ? { outcomeExcerpt } : {}),
      hasError,
      ...(errorSummary ? { errorSummary } : {}),
      ...(usage ? { usage } : {}),
      ...resolveLifecycleVerdict(snap, isWaitingPermission, hasError),
    };
  }

  async function resolveStatusRoute(
    receipt: DispatchReceipt,
    paseo: PaseoApi,
  ): Promise<{ ok: true; isSelf: boolean } | { ok: false; result: StatusResult }> {
    const baseObj = makeStatusBase(receipt, false);
    let directory;
    try {
      directory = await withRemoteTimeout(() => readLocalPaseoDirectory(paseo), remoteTimeoutMs);
    } catch {
      return { ok: false, result: unreachableStatus(baseObj, "Hold — local host directory unavailable. Retry status check before reassigning.") };
    }
    const targetNode = directory.nodes.find(node => node.serverId === receipt.targetServerId);
    const route = checkTargetRoute({ selfServerId: directory.self.serverId, targetServerId: receipt.targetServerId, node: targetNode });
    if (!route.ok) {
      return { ok: false, result: unreachableStatus(baseObj, "Hold — target host is offline or unreachable. Never auto-redistribute while remote state is unknown.") };
    }
    return { ok: true, isSelf: route.isSelf };
  }

  const status: Dispatcher["status"] = async ({ idempotencyKey }, paseo) => {
    let store: z.output<typeof receiptStoreSchema>;
    try {
      store = await load();
    } catch {
      return { ok: false as const, errorCode: "DISPATCH_CONFIG_INVALID" as const, reason: "Local dispatch receipt store is invalid or unreadable." };
    }
    const initial = Object.hasOwn(store.receipts, idempotencyKey) ? store.receipts[idempotencyKey] : undefined;
    if (!initial) {
      return { ok: false as const, errorCode: "RECEIPT_NOT_FOUND" as const, reason: "No dispatch receipt matches this idempotencyKey." };
    }

    let receipt = initial;
    let reconciled = false;
    const routeRes = await resolveStatusRoute(receipt, paseo);
    if (!routeRes.ok) return routeRes.result;

    let remote: PaseoApi | undefined;
    try {
      const target = routeRes.isSelf ? paseo : (remote = await openRemoteClient(paseo, receipt.targetServerId, remoteTimeoutMs));
      if (!routeRes.isSelf && !(await verifyRemoteServerId(target, receipt.targetServerId))) {
        return unreachableStatus(
          makeStatusBase(receipt, reconciled),
          "Hold — target server identity did not match receipt. Do not redistribute automatically.",
          { hasError: true, errorSummary: "Target server identity mismatch." },
        );
      }
      if (!receipt.agentId) {
        const recRes = await reconcileUnknownReceipt(target, receipt);
        if (!recRes.ok) return recRes.result;
        receipt = recRes.receipt;
        reconciled = recRes.reconciled;
      }
      const handle = target.agents.ref(receipt.agentId!);
      const refreshed = await withRemoteTimeout(() => handle.refresh(), remoteTimeoutMs);
      const snap = refreshed?.agent ?? handle.current();
      if (!snap) {
        return unreachableStatus(makeStatusBase(receipt, reconciled), "Hold — agent snapshot unavailable on target host.");
      }
      const outcomeExcerpt = await fetchOutcomeExcerpt(handle);
      return classifyAgentSnapshot(makeStatusBase(receipt, reconciled), snap, outcomeExcerpt);
    } catch {
      return unreachableStatus(
        makeStatusBase(receipt, reconciled),
        "Hold — failed to query target host. Never auto-redistribute while remote state is unknown.",
      );
    } finally {
      disposeRemoteSafe(remote);
    }
  };

  server.handle(dispatchRpc, (input, { paseo }) => dispatch(input, paseo));
  server.handle(taskStatusRpc, (input, { paseo }) => status(input, paseo));
  server.handle(dispatchReceiptsRpc, async () => {
    try {
      const store = await load();
      const receipts = Object.values(store.receipts)
        .sort((a, b) => b.updatedAt - a.updatedAt)
        .slice(0, 200);
      return { receipts };
    } catch {
      return {
        receipts: [],
        storeError: "Local dispatch receipt store is invalid or unreadable.",
      };
    }
  });

  return { dispatch, status };
}
