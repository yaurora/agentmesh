import { randomUUID } from "node:crypto";
import { join } from "node:path";
import {
  SERVER_ID_RE,
  checkTargetRoute,
  dispatchReceiptSchema,
  formatAgentLabel,
  mapPaseoAgentCreateOptions,
  matchProjectsByCwd,
  resolveDispatchReceipt,
  resolveTargetProject,
  sanitizeDispatchErrorText,
  validateDispatchIntentConstraints,
  type DispatchErrorCode,
  type DispatchIntent,
  type DispatchReceipt,
  type DispatchSelectionMode,
} from "@agentmesh/core";
import type { PaseoApi, PaseoWorkspaceAgentCreateOptions, PaseoWorkspaceHandle } from "@getpaseo/client";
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
import { HostDirectoryUnavailableError, getEffectiveHostCapacity, readHostLoadFromHandle, type RoutingStore } from "./routing";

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
  return dispatchReceiptSchema.parse({
    targetServerId: resolvedTargetServerId,
    ...(selectionMode === "auto" ? { selectionMode } : {}),
    project: intent.project,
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

function sanitizeUsage(usage: {
  inputTokens?: unknown;
  cachedInputTokens?: unknown;
  outputTokens?: unknown;
  totalCostUsd?: unknown;
} | undefined) {
  if (!usage || typeof usage !== "object") return undefined;
  const out: { inputTokens?: number; cachedInputTokens?: number; outputTokens?: number; totalCostUsd?: number } = {};
  if (typeof usage.inputTokens === "number" && Number.isFinite(usage.inputTokens) && usage.inputTokens >= 0) out.inputTokens = Math.round(usage.inputTokens);
  if (typeof usage.cachedInputTokens === "number" && Number.isFinite(usage.cachedInputTokens) && usage.cachedInputTokens >= 0) out.cachedInputTokens = Math.round(usage.cachedInputTokens);
  if (typeof usage.outputTokens === "number" && Number.isFinite(usage.outputTokens) && usage.outputTokens >= 0) out.outputTokens = Math.round(usage.outputTokens);
  if (typeof usage.totalCostUsd === "number" && Number.isFinite(usage.totalCostUsd) && usage.totalCostUsd >= 0) out.totalCostUsd = usage.totalCostUsd;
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
  },
): Dispatcher {
  // Separate filename from 0.2.x repoId-keyed receipts so upgrades never fail schema validation.
  const storePath = options?.storePath ?? join(agentMeshV2Dir(), "dispatch-receipts-v3.json");
  const now = options?.now ?? Date.now;
  const remoteTimeoutMs = options?.remoteTimeoutMs ?? CAPABILITY_TIMEOUT_MS;
  const createTimeoutMs = options?.createTimeoutMs ?? DEFAULT_CREATE_TIMEOUT_MS;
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

  const dispatch: Dispatcher["dispatch"] = (rawInput, paseo) => serializeDispatch(async () => {
    const idempotencyKey = rawInput.idempotencyKey ?? `disp-${randomUUID().slice(0, 12)}`;
    const taskId = rawInput.taskId ?? idempotencyKey;
    const attemptId = rawInput.attemptId ?? "a1";
    const intent: DispatchIntent = {
      ...rawInput,
      idempotencyKey,
      taskId,
      attemptId,
    };

    // 1. Validate caller input constraints before any disk/network work.
    const constraintCheck = validateDispatchIntentConstraints(intent);
    if (!constraintCheck.ok) {
      return fail(constraintCheck.errorCode, constraintCheck.reason);
    }

    // 2. Load receipt store fail-closed and resolve idempotency FIRST (before any routing or network call).
    let store: z.output<typeof receiptStoreSchema>;
    try {
      store = await load();
    } catch {
      return fail("DISPATCH_CONFIG_INVALID", "Local dispatch receipt store is invalid or unreadable.");
    }

    const existing = Object.hasOwn(store.receipts, intent.idempotencyKey) ? store.receipts[intent.idempotencyKey] : undefined;
    const resolution = resolveDispatchReceipt(intent, existing);
    if (resolution.action === "reject") {
      return fail(resolution.errorCode, "Idempotency key already used with different dispatch parameters.");
    }
    if (resolution.action === "hold") {
      return fail(resolution.errorCode, "Prior dispatch outcome is unconfirmed. Reconcile on the target host before retrying.", resolution.receipt);
    }

    if (resolution.action === "reuse") {
      try {
        if (await blocks.isBlocked(resolution.receipt.targetServerId, [resolution.receipt.project, intent.cwd])) {
          return fail(
            "PROJECT_BLOCKED",
            "This project is blocked for plugin-initiated dispatch on the target host (host-level-guardrail).",
            resolution.receipt,
          );
        }
      } catch {
        return fail("DISPATCH_CONFIG_INVALID", "Local blocklist configuration is invalid or unreadable.");
      }
      return { ok: true as const, reused: true, trustBoundary: "host-level-guardrail" as const, receipt: resolution.receipt };
    }

    const isAuto = intent.targetServerId === "auto";
    const selectionMode: DispatchSelectionMode = isAuto ? "auto" : "explicit";

    // 3. Validate local policy & blocklist stores strictly (never silently fall back to empty/allow-all).
    try {
      await blocks.list();
      if (isAuto) {
        if (!routing) {
          return fail("DISPATCH_CONFIG_INVALID", "Automatic routing store is unavailable.");
        }
        await routing.getPolicy();
      }
    } catch {
      return fail("DISPATCH_CONFIG_INVALID", "Local routing or blocklist configuration is invalid or unreadable.");
    }

    let resolvedTargetServerId: string;
    let isSelf: boolean;
    let routeSummary: DispatchRouteSummary | undefined;

    if (isAuto) {
      let plan;
      try {
        plan = await routing!.plan({
          project: intent.project,
          ...(intent.routing ?? {}),
          ...(intent.provider ? { provider: intent.provider } : {}),
          ...(intent.model ? { model: intent.model } : {}),
          ...(intent.modeId ? { modeId: intent.modeId } : {}),
        }, paseo, { throwOnDirectoryError: true });
      } catch (err) {
        if (err instanceof HostDirectoryUnavailableError) {
          return fail("NODE_OFFLINE", "Paseo host directory unavailable.");
        }
        return fail("DISPATCH_CONFIG_INVALID", "Automatic routing failed due to invalid local routing configuration.");
      }

      routeSummary = {
        selectionMode: "auto",
        candidatesCount: plan.candidates.length,
        eligibleCount: plan.candidates.filter(c => c.eligible).length,
        ...(plan.action === "dispatch"
          ? { selectedServerId: plan.selectedServerId, matchedRules: plan.matchedRules }
          : { reasonCode: plan.reasonCode }),
      };

      if (plan.action === "stay_in_session") {
        return fail("ROUTE_STAY_IN_SESSION", plan.reason, undefined, routeSummary);
      }
      if (plan.action === "blocked") {
        return fail("ROUTE_BLOCKED", plan.reason, undefined, routeSummary);
      }
      resolvedTargetServerId = plan.selectedServerId;
      isSelf = plan.isSelf;
    } else {
      try {
        if (await blocks.isBlocked(intent.targetServerId, [intent.project, intent.cwd])) {
          return fail(
            "PROJECT_BLOCKED",
            "This project is blocked for plugin-initiated dispatch on the target host (host-level-guardrail).",
          );
        }
      } catch {
        return fail("DISPATCH_CONFIG_INVALID", "Local blocklist configuration is invalid or unreadable.");
      }

      let directory;
      try {
        directory = await withRemoteTimeout(() => readLocalPaseoDirectory(paseo), remoteTimeoutMs);
      } catch {
        return fail("NODE_OFFLINE", "Paseo host directory unavailable.");
      }
      const targetNode = directory.nodes.find(node => node.serverId === intent.targetServerId);
      const route = checkTargetRoute({
        selfServerId: directory.self.serverId,
        targetServerId: intent.targetServerId,
        node: targetNode,
      });
      if (!route.ok) return fail(route.errorCode, route.reason);
      resolvedTargetServerId = intent.targetServerId;
      isSelf = route.isSelf;

      if (routing) {
        let explicitPolicy;
        try {
          explicitPolicy = await routing.getPolicy();
        } catch {
          return fail("DISPATCH_CONFIG_INVALID", "Local routing configuration is invalid or unreadable.");
        }
        const { effectiveRole, maxConcurrent, drain } = getEffectiveHostCapacity(explicitPolicy, resolvedTargetServerId, isSelf);
        if (drain) {
          return fail("ROUTE_BLOCKED", "Target host is draining; un-drain host policy before dispatching.");
        }
        if (effectiveRole === "reserved" || maxConcurrent === 0) {
          return fail("ROUTE_BLOCKED", "Target host is reserved (maxConcurrent = 0); update host policy before dispatching.");
        }
      }
    }

    // Reject duplicate (targetServerId, taskId, attemptId) with a different idempotencyKey before remote side effects.
    const latestStore = await load().catch(() => undefined);
    if (!latestStore) {
      return fail("DISPATCH_CONFIG_INVALID", "Local dispatch receipt store is invalid or unreadable.", undefined, routeSummary);
    }
    const collided = Object.values(latestStore.receipts).some(r =>
      r.idempotencyKey !== intent.idempotencyKey &&
      r.targetServerId === resolvedTargetServerId &&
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

    let remote: PaseoApi | undefined;
    let pendingSaved = false;
    const createdAt = now();
    const agentLabel = formatAgentLabel(intent.role);

    try {
      const target = isSelf ? paseo : (remote = await openRemoteClient(paseo, resolvedTargetServerId, remoteTimeoutMs));
      if (!isSelf) {
        const remoteDir = await withRemoteTimeout(() => target.hosts.list(), remoteTimeoutMs);
        const verifiedId = typeof remoteDir?.self?.serverId === "string" && SERVER_ID_RE.test(remoteDir.self.serverId)
          ? remoteDir.self.serverId
          : null;
        if (verifiedId !== resolvedTargetServerId) {
          return fail("NODE_IDENTITY_MISMATCH", "Target host identity did not match the requested server ID.", undefined, routeSummary);
        }
      }

      // Single-handle live policy, blocklist, and load re-check for targetServerId: "auto" right before side effects.
      if (isAuto) {
        let freshPolicy;
        try {
          freshPolicy = await routing!.getPolicy();
          if (await blocks.isBlocked(resolvedTargetServerId, [intent.project])) {
            return fail(
              "PROJECT_BLOCKED",
              "This project is blocked for plugin-initiated dispatch on the selected host (host-level-guardrail).",
              undefined,
              routeSummary,
            );
          }
        } catch {
          return fail("DISPATCH_CONFIG_INVALID", "Local routing or blocklist configuration is invalid or unreadable.", undefined, routeSummary);
        }

        const { effectiveRole, maxConcurrent, drain } = getEffectiveHostCapacity(freshPolicy, resolvedTargetServerId, isSelf);
        if (drain || effectiveRole === "reserved" || maxConcurrent === 0) {
          return fail(
            "ROUTE_CAPACITY_CHANGED",
            "Selected host became draining or reserved before workspace creation.",
            undefined,
            routeSummary,
          );
        }

        const liveLoad = await readHostLoadFromHandle(target, resolvedTargetServerId, remoteTimeoutMs);
        if (liveLoad.unavailable || liveLoad.hasMore) {
          return fail(
            "ROUTE_LOAD_UNAVAILABLE",
            "Selected host active load could not be verified (unavailable, timed out, or paginated).",
            undefined,
            routeSummary,
          );
        }
        if (liveLoad.activeCount >= maxConcurrent) {
          return fail(
            "ROUTE_CAPACITY_CHANGED",
            `Selected host reached capacity (${liveLoad.activeCount}/${maxConcurrent}) before workspace creation.`,
            undefined,
            routeSummary,
          );
        }
      }

      const capabilities = await withRemoteTimeout(
        isCancelled => readCapabilities(target, isSelf, isCancelled),
        remoteTimeoutMs,
      );

      // Resolve project path directly from target's live Paseo projects unless cwd was explicitly supplied.
      let targetCwd = intent.cwd;
      let workspaceKind: "worktree" | "directory" = "worktree";
      if (!targetCwd) {
        const resolved = resolveTargetProject(intent.project, capabilities.projects ?? []);
        if (!resolved.ok) return fail(resolved.errorCode, resolved.reason, undefined, routeSummary);
        try {
          if (await blocks.isBlocked(resolvedTargetServerId, [intent.project, resolved.project.projectId, resolved.project.name, resolved.project.rootPath])) {
            return fail(
              "PROJECT_BLOCKED",
              "This project is blocked for plugin-initiated dispatch on the target host (host-level-guardrail).",
              undefined,
              routeSummary,
            );
          }
        } catch {
          return fail("DISPATCH_CONFIG_INVALID", "Local blocklist configuration is invalid or unreadable.", undefined, routeSummary);
        }
        targetCwd = resolved.project.rootPath;
        workspaceKind = resolved.project.kind === "git" ? "worktree" : "directory";
      } else {
        const liveProjects = capabilities.projects ?? [];
        const matchedByCwd = matchProjectsByCwd(targetCwd, liveProjects);
        const resolvedByRef = resolveTargetProject(intent.project, liveProjects);
        const allMatched = resolvedByRef.ok ? [...matchedByCwd, resolvedByRef.project] : matchedByCwd;
        const blockRefs = [
          intent.project,
          targetCwd,
          ...allMatched.flatMap(p => [p.projectId, p.name, p.rootPath]),
        ];
        try {
          if (await blocks.isBlocked(resolvedTargetServerId, blockRefs)) {
            return fail(
              "PROJECT_BLOCKED",
              "This project is blocked for plugin-initiated dispatch on the target host (host-level-guardrail).",
              undefined,
              routeSummary,
            );
          }
        } catch {
          return fail("DISPATCH_CONFIG_INVALID", "Local blocklist configuration is invalid or unreadable.", undefined, routeSummary);
        }
        if (matchedByCwd.length > 0) {
          workspaceKind = matchedByCwd[0]!.kind === "git" ? "worktree" : "directory";
        }
      }

      const mapped = mapPaseoAgentCreateOptions({ cwd: targetCwd, intent, capabilities, agentLabel });
      if (!mapped.ok) return fail(mapped.errorCode, mapped.reason, undefined, routeSummary);

      // Persist pending BEFORE creating remote side effects so crashes fail closed as unknown.
      let pending: DispatchReceipt;
      try {
        pending = await saveReceipt(makeReceipt(
          intent,
          resolvedTargetServerId,
          selectionMode,
          resolution.digest,
          "pending",
          createdAt,
          now(),
          { agentLabel },
        ));
        pendingSaved = true;
      } catch {
        return fail("DISPATCH_CONFIG_INVALID", "Local dispatch receipt store could not be updated.", undefined, routeSummary);
      }

      let workspace: PaseoWorkspaceHandle;
      try {
        workspace = await withRemoteTimeout(
          () => target.workspaces.create({
            source: workspaceKind === "worktree"
              ? { kind: "worktree", cwd: targetCwd }
              : { kind: "directory", path: targetCwd },
            idempotencyKey: intent.idempotencyKey,
          }),
          createTimeoutMs,
        );
      } catch {
        const unknown = await saveReceipt(makeReceipt(
          intent,
          resolvedTargetServerId,
          selectionMode,
          resolution.digest,
          "unknown",
          createdAt,
          now(),
          { agentLabel, errorCode: "DISPATCH_OUTCOME_UNKNOWN" },
        ));
        return fail("DISPATCH_OUTCOME_UNKNOWN", "Workspace creation outcome could not be confirmed.", unknown, routeSummary);
      }

      const workspaceId = validId(workspace?.id) ? workspace.id : undefined;
      if (!workspaceId) {
        const unknown = await saveReceipt(makeReceipt(
          intent,
          resolvedTargetServerId,
          selectionMode,
          resolution.digest,
          "unknown",
          createdAt,
          now(),
          { agentLabel, errorCode: "DISPATCH_OUTCOME_UNKNOWN" },
        ));
        return fail("DISPATCH_OUTCOME_UNKNOWN", "Workspace handle missing workspace identifier.", unknown, routeSummary);
      }
      pending = await saveReceipt(makeReceipt(
        intent,
        resolvedTargetServerId,
        selectionMode,
        resolution.digest,
        "pending",
        createdAt,
        now(),
        { workspaceId, agentLabel },
      ));

      let agentId: string | undefined;
      try {
        const { cwd: _, ...workspaceAgentOptions } = mapped.options;
        const agent = await withRemoteTimeout(async () => {
          if (typeof workspace.agents?.create === "function") {
            return workspace.agents.create(workspaceAgentOptions as PaseoWorkspaceAgentCreateOptions);
          }
          if (workspace.directory) {
            return target.agents.create({ ...mapped.options, cwd: workspace.directory });
          }
          return undefined;
        }, createTimeoutMs);
        agentId = validId(agent?.id) ? agent.id : undefined;
      } catch {
        const unknown = await saveReceipt(makeReceipt(
          intent,
          resolvedTargetServerId,
          selectionMode,
          resolution.digest,
          "unknown",
          createdAt,
          now(),
          { workspaceId: pending.workspaceId, agentLabel, errorCode: "DISPATCH_OUTCOME_UNKNOWN" },
        ));
        return fail("DISPATCH_OUTCOME_UNKNOWN", "Agent launch outcome could not be confirmed.", unknown, routeSummary);
      }

      if (!agentId) {
        const unknown = await saveReceipt(makeReceipt(
          intent,
          resolvedTargetServerId,
          selectionMode,
          resolution.digest,
          "unknown",
          createdAt,
          now(),
          { workspaceId: pending.workspaceId, agentLabel, errorCode: "DISPATCH_OUTCOME_UNKNOWN" },
        ));
        return fail("DISPATCH_OUTCOME_UNKNOWN", "Agent handle missing agent identifier.", unknown, routeSummary);
      }

      const confirmed = await saveReceipt(makeReceipt(
        intent,
        resolvedTargetServerId,
        selectionMode,
        resolution.digest,
        "confirmed",
        createdAt,
        now(),
        { workspaceId, agentId, agentLabel },
      ));
      return {
        ok: true as const,
        reused: false,
        trustBoundary: "host-level-guardrail" as const,
        receipt: confirmed,
        ...(routeSummary ? { routeSummary } : {}),
      };
    } catch {
      if (pendingSaved) {
        return fail("DISPATCH_OUTCOME_UNKNOWN", "Dispatch outcome could not be persisted after remote start.", undefined, routeSummary);
      }
      return fail("NODE_OFFLINE", "Target host became unreachable before workspace creation.", undefined, routeSummary);
    } finally {
      disposeRemoteSafe(remote);
    }
  });

  const status: Dispatcher["status"] = async ({ idempotencyKey }, paseo) => {
    let store: z.output<typeof receiptStoreSchema>;
    try {
      store = await load();
    } catch {
      return {
        ok: false as const,
        errorCode: "DISPATCH_CONFIG_INVALID" as const,
        reason: "Local dispatch receipt store is invalid or unreadable.",
      };
    }
    const initial = Object.hasOwn(store.receipts, idempotencyKey) ? store.receipts[idempotencyKey] : undefined;
    if (!initial) {
      return { ok: false as const, errorCode: "RECEIPT_NOT_FOUND" as const, reason: "No dispatch receipt matches this idempotencyKey." };
    }

    let receipt = initial;
    let reconciled = false;
    const base = () => ({
      ok: true as const,
      idempotencyKey: receipt.idempotencyKey,
      targetServerId: receipt.targetServerId,
      project: receipt.project,
      taskId: receipt.taskId,
      attemptId: receipt.attemptId,
      receiptStatus: receipt.status,
      reconciled,
      ...(receipt.workspaceId ? { workspaceId: receipt.workspaceId } : {}),
      ...(receipt.agentId ? { agentId: receipt.agentId } : {}),
    });

    let directory;
    try {
      directory = await withRemoteTimeout(() => readLocalPaseoDirectory(paseo), remoteTimeoutMs);
    } catch {
      return {
        ...base(),
        state: "unreachable" as const,
        pendingPermissionCount: 0,
        hasError: false,
        safeToRedistribute: false,
        recommendedAction: "Hold — local host directory unavailable. Retry status check before reassigning.",
      };
    }

    const targetNode = directory.nodes.find(node => node.serverId === receipt.targetServerId);
    const route = checkTargetRoute({
      selfServerId: directory.self.serverId,
      targetServerId: receipt.targetServerId,
      node: targetNode,
    });
    if (!route.ok) {
      return {
        ...base(),
        state: "unreachable" as const,
        pendingPermissionCount: 0,
        hasError: false,
        safeToRedistribute: false,
        recommendedAction: "Hold — target host is offline or unreachable. Never auto-redistribute while remote state is unknown.",
      };
    }

    let remote: PaseoApi | undefined;
    try {
      const target = route.isSelf ? paseo : (remote = await openRemoteClient(paseo, receipt.targetServerId, remoteTimeoutMs));
      if (!route.isSelf) {
        const remoteDir = await withRemoteTimeout(() => target.hosts.list(), remoteTimeoutMs);
        const verifiedId = typeof remoteDir?.self?.serverId === "string" && SERVER_ID_RE.test(remoteDir.self.serverId)
          ? remoteDir.self.serverId
          : null;
        if (verifiedId !== receipt.targetServerId) {
          return {
            ...base(),
            state: "unreachable" as const,
            pendingPermissionCount: 0,
            hasError: true,
            errorSummary: "Target server identity mismatch.",
            safeToRedistribute: false,
            recommendedAction: "Hold — target server identity did not match receipt. Do not redistribute automatically.",
          };
        }
      }

      if (!receipt.agentId) {
        if (typeof target.agents?.list !== "function") {
          return {
            ...base(),
            state: "unreachable" as const,
            pendingPermissionCount: 0,
            hasError: false,
            safeToRedistribute: false,
            recommendedAction: "Hold — target cannot list agents to reconcile DISPATCH_OUTCOME_UNKNOWN.",
          };
        }
        const listed = await withRemoteTimeout(
          () => target.agents.list({ includeBackground: true, filter: { includeArchived: true } }),
          remoteTimeoutMs,
        );
        if (!listed || typeof listed !== "object" || !Array.isArray(listed.entries)) {
          return {
            ...base(),
            state: "unreachable" as const,
            pendingPermissionCount: 0,
            hasError: false,
            safeToRedistribute: false,
            recommendedAction: "Hold — target returned malformed agent listing; cannot prove absence safely.",
          };
        }
        const exactMatch = listed.entries.find(entry =>
          entry.agent?.labels?.["agentmesh.idempotencyKey"] === receipt.idempotencyKey);
        const match = exactMatch ?? listed.entries.find(entry =>
          entry.agent?.labels?.["agentmesh.idempotencyKey"] === undefined &&
          entry.agent?.labels?.["agentmesh.task"] === receipt.taskId &&
          entry.agent?.labels?.["agentmesh.attempt"] === receipt.attemptId);
        if (!match) {
          if (listed.pageInfo?.hasMore === true) {
            return {
              ...base(),
              state: "unreachable" as const,
              pendingPermissionCount: 0,
              hasError: false,
              safeToRedistribute: false,
              recommendedAction: "Hold — target agent list is truncated; cannot prove absence safely.",
            };
          }
          return {
            ...base(),
            state: "not_started" as const,
            pendingPermissionCount: 0,
            hasError: false,
            safeToRedistribute: true,
            recommendedAction: "Confirmed absent on target host. Safe to retry or re-distribute with a new idempotencyKey.",
          };
        }
        const recoveredWorkspaceId = validId(match.agent.workspaceId) ? match.agent.workspaceId : receipt.workspaceId;
        if (validId(match.agent.id) && recoveredWorkspaceId) {
          const { errorCode: _dropped, ...receiptWithoutError } = receipt;
          receipt = await saveReceipt(dispatchReceiptSchema.parse({
            ...receiptWithoutError,
            status: "confirmed",
            workspaceId: recoveredWorkspaceId,
            agentId: match.agent.id,
            updatedAt: now(),
          }));
          reconciled = true;
        }
      }

      if (!receipt.agentId) {
        return {
          ...base(),
          state: "unreachable" as const,
          pendingPermissionCount: 0,
          hasError: false,
          safeToRedistribute: false,
          recommendedAction: "Hold — matching agent found without complete handle; inspect target host manually.",
        };
      }

      const handle = target.agents.ref(receipt.agentId);
      const refreshed = await withRemoteTimeout(() => handle.refresh(), remoteTimeoutMs);
      const snap = refreshed?.agent ?? handle.current();
      if (!snap) {
        return {
          ...base(),
          state: "unreachable" as const,
          pendingPermissionCount: 0,
          hasError: false,
          safeToRedistribute: false,
          recommendedAction: "Hold — agent snapshot unavailable on target host.",
        };
      }

      const pendingPermissionCount = Array.isArray(snap.pendingPermissions) ? snap.pendingPermissions.length : 0;
      const isWaitingPermission = pendingPermissionCount > 0 || snap.attentionReason === "permission";
      const errorSummary = sanitizeDispatchErrorText(snap.lastError, 240);
      const hasError = snap.status === "error" || Boolean(snap.lastError) || snap.attentionReason === "error";
      const usage = sanitizeUsage(snap.lastUsage);

      let outcomeExcerpt: string | undefined;
      if (typeof handle.timeline?.refetch === "function") {
        try {
          const timeline = await withRemoteTimeout(
            () => handle.timeline.refetch({ direction: "tail", limit: 12 }),
            remoteTimeoutMs,
          );
          const lastAssistant = [...(timeline.entries ?? [])]
            .reverse()
            .find(entry => entry.item?.type === "assistant_message" && typeof entry.item.text === "string");
          if (lastAssistant && lastAssistant.item.type === "assistant_message") {
            outcomeExcerpt = excerptText(lastAssistant.item.text, 1500);
          }
        } catch {
          // Outcome text is optional; never mask live lifecycle status.
        }
      }

      const common = {
        ...base(),
        pendingPermissionCount,
        ...(outcomeExcerpt ? { outcomeExcerpt } : {}),
        hasError,
        ...(errorSummary ? { errorSummary } : {}),
        ...(usage ? { usage } : {}),
      };

      if (isWaitingPermission) {
        return {
          ...common,
          state: "waiting_permission" as const,
          safeToRedistribute: false,
          recommendedAction: "Agent is alive and waiting for permission approval — do not kill or re-distribute.",
        };
      }
      if (
        snap.status === "running" ||
        snap.status === "initializing" ||
        (snap.activeTurn != null && snap.status !== "error" && snap.status !== "closed")
      ) {
        return {
          ...common,
          state: "running" as const,
          safeToRedistribute: false,
          recommendedAction: "Task is still running on target host. Wait and re-check status rather than duplicating work.",
        };
      }
      if (hasError) {
        return {
          ...common,
          state: "failed" as const,
          safeToRedistribute: true,
          recommendedAction: "Inspect partial edits/side effects, then re-distribute with a new attemptId and idempotencyKey.",
        };
      }
      if (snap.status === "closed" || (snap.archivedAt != null && snap.status !== "idle")) {
        return {
          ...common,
          state: "failed" as const,
          safeToRedistribute: true,
          recommendedAction: "Session closed before clean idle completion. Check target worktree before re-distributing.",
        };
      }
      if (snap.status === "idle") {
        return {
          ...common,
          state: "completed" as const,
          safeToRedistribute: false,
          recommendedAction: "Review outcomeExcerpt and verify diffs/checks on the target worktree.",
        };
      }
      return {
        ...common,
        state: "unreachable" as const,
        safeToRedistribute: false,
        recommendedAction: "Hold — agent reported an unrecognized lifecycle state; inspect target host manually.",
      };
    } catch {
      return {
        ...base(),
        state: "unreachable" as const,
        pendingPermissionCount: 0,
        hasError: false,
        safeToRedistribute: false,
        recommendedAction: "Hold — failed to query target host. Never auto-redistribute while remote state is unknown.",
      };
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
