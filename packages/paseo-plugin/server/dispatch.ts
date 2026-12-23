import { randomUUID } from "node:crypto";
import { join } from "node:path";
import {
  SERVER_ID_RE,
  checkTargetRoute,
  dispatchReceiptSchema,
  formatAgentLabel,
  mapPaseoAgentCreateOptions,
  resolveDispatchReceipt,
  resolveTargetProject,
  type DispatchErrorCode,
  type DispatchIntent,
  type DispatchReceipt,
} from "@agentmesh/core";
import type { PaseoApi, PaseoWorkspaceAgentCreateOptions, PaseoWorkspaceHandle } from "@getpaseo/client";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { z } from "zod";
import { dispatchReceiptsRpc, dispatchRpc, taskStatusRpc } from "../shared/repos";
import { agentMeshV2Dir, readJsonStore, writeJsonStore, type BlockStore } from "./blocks";
import { readCapabilities, readPaseoNodes } from "./paseo-nodes";

const receiptStoreSchema = z.strictObject({
  version: z.literal(1),
  receipts: z.record(z.string(), dispatchReceiptSchema),
});

function validId(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 128 &&
    value !== "__proto__" && value !== "constructor" && value !== "prototype";
}

function fail(errorCode: DispatchErrorCode, reason: string, receipt?: DispatchReceipt) {
  return {
    ok: false as const,
    errorCode,
    reason,
    ...(receipt ? { receipt } : {}),
  };
}

function makeReceipt(
  intent: DispatchIntent,
  digest: string,
  status: DispatchReceipt["status"],
  createdAt: number,
  updatedAt: number,
  extra: Partial<Pick<DispatchReceipt, "workspaceId" | "agentId" | "agentLabel" | "errorCode">> = {},
): DispatchReceipt {
  return dispatchReceiptSchema.parse({
    targetServerId: intent.targetServerId,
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

export function registerDispatch(server: PluginServerContext, blocks: BlockStore, options?: {
  storePath?: string;
  now?: () => number;
}): Dispatcher {
  // Separate filename from 0.2.x repoId-keyed receipts so upgrades never fail schema validation.
  const storePath = options?.storePath ?? join(agentMeshV2Dir(), "dispatch-receipts-v3.json");
  const now = options?.now ?? Date.now;
  let queue: Promise<unknown> = Promise.resolve();

  function serialized<T>(fn: () => Promise<T>): Promise<T> {
    const next = queue.then(fn, fn);
    queue = next.catch(() => {});
    return next;
  }

  async function load(): Promise<z.output<typeof receiptStoreSchema>> {
    return (await readJsonStore(storePath, receiptStoreSchema)) ?? { version: 1, receipts: {} };
  }

  async function saveReceipt(receipt: DispatchReceipt): Promise<DispatchReceipt> {
    const store = await load();
    store.receipts[receipt.idempotencyKey] = receipt;
    await writeJsonStore(storePath, store);
    return receipt;
  }

  const dispatch: Dispatcher["dispatch"] = (rawInput, paseo) => serialized(async () => {
    const idempotencyKey = rawInput.idempotencyKey ?? `disp-${randomUUID().slice(0, 12)}`;
    const taskId = rawInput.taskId ?? idempotencyKey;
    const attemptId = rawInput.attemptId ?? "a1";
    const intent: DispatchIntent = {
      ...rawInput,
      idempotencyKey,
      taskId,
      attemptId,
    };

    const store = await load();
    const existing = Object.hasOwn(store.receipts, intent.idempotencyKey) ? store.receipts[intent.idempotencyKey] : undefined;
    const resolution = resolveDispatchReceipt(intent, existing);
    if (resolution.action === "reject") {
      return fail(resolution.errorCode, "Idempotency key already used with different dispatch parameters.");
    }
    if (resolution.action === "hold") {
      return fail(resolution.errorCode, "Prior dispatch outcome is unconfirmed. Reconcile on the target host before retrying.", resolution.receipt);
    }

    if (await blocks.isBlocked(intent.targetServerId, [intent.project, intent.cwd])) {
      return fail(
        "PROJECT_BLOCKED",
        "This project is blocked for plugin-initiated dispatch on the target host (host-level-guardrail).",
        resolution.action === "reuse" ? resolution.receipt : undefined,
      );
    }

    if (resolution.action === "reuse") {
      return { ok: true as const, reused: true, trustBoundary: "host-level-guardrail" as const, receipt: resolution.receipt };
    }

    let directory;
    try {
      directory = await readPaseoNodes(paseo, false);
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

    let remote: PaseoApi | undefined;
    const createdAt = now();
    const agentLabel = formatAgentLabel(intent.role);

    try {
      const target = route.isSelf ? paseo : (remote = await paseo.hosts.client(intent.targetServerId));
      if (!route.isSelf) {
        const remoteDir = await target.hosts.list();
        const verifiedId = typeof remoteDir?.self?.serverId === "string" && SERVER_ID_RE.test(remoteDir.self.serverId)
          ? remoteDir.self.serverId
          : null;
        if (verifiedId !== intent.targetServerId) {
          return fail("NODE_IDENTITY_MISMATCH", "Target host identity did not match the requested server ID.");
        }
      }

      const capabilities = await readCapabilities(target, route.isSelf, () => false);

      // Resolve project path directly from target's live Paseo projects unless cwd was explicitly supplied.
      let targetCwd = intent.cwd;
      let workspaceKind: "worktree" | "directory" = "worktree";
      if (!targetCwd) {
        const resolved = resolveTargetProject(intent.project, capabilities.projects ?? []);
        if (!resolved.ok) return fail(resolved.errorCode, resolved.reason);
        if (await blocks.isBlocked(intent.targetServerId, [intent.project, resolved.project.projectId, resolved.project.name, resolved.project.rootPath])) {
          return fail("PROJECT_BLOCKED", "This project is blocked for plugin-initiated dispatch on the target host (host-level-guardrail).");
        }
        targetCwd = resolved.project.rootPath;
        workspaceKind = resolved.project.kind === "git" ? "worktree" : "directory";
      }

      const mapped = mapPaseoAgentCreateOptions({ cwd: targetCwd, intent, capabilities, agentLabel });
      if (!mapped.ok) return fail(mapped.errorCode, mapped.reason);

      // Persist pending BEFORE creating remote side effects so crashes fail closed as unknown.
      let pending = await saveReceipt(makeReceipt(intent, resolution.digest, "pending", createdAt, now(), { agentLabel }));

      let workspace: PaseoWorkspaceHandle;
      try {
        workspace = await target.workspaces.create({
          source: workspaceKind === "worktree"
            ? { kind: "worktree", cwd: targetCwd }
            : { kind: "directory", path: targetCwd },
          idempotencyKey: intent.idempotencyKey,
        });
      } catch {
        const unknown = await saveReceipt(makeReceipt(intent, resolution.digest, "unknown", createdAt, now(), {
          agentLabel,
          errorCode: "DISPATCH_OUTCOME_UNKNOWN",
        }));
        return fail("DISPATCH_OUTCOME_UNKNOWN", "Workspace creation outcome could not be confirmed.", unknown);
      }

      const workspaceId = validId(workspace?.id) ? workspace.id : undefined;
      if (!workspaceId) {
        const unknown = await saveReceipt(makeReceipt(intent, resolution.digest, "unknown", createdAt, now(), {
          agentLabel,
          errorCode: "DISPATCH_OUTCOME_UNKNOWN",
        }));
        return fail("DISPATCH_OUTCOME_UNKNOWN", "Workspace handle missing workspace identifier.", unknown);
      }
      pending = await saveReceipt(makeReceipt(intent, resolution.digest, "pending", createdAt, now(), {
        workspaceId,
        agentLabel,
      }));

      let agentId: string | undefined;
      try {
        const { cwd: _, ...workspaceAgentOptions } = mapped.options;
        const agent = typeof workspace.agents?.create === "function"
          ? await workspace.agents.create(workspaceAgentOptions as PaseoWorkspaceAgentCreateOptions)
          : workspace.directory
            ? await target.agents.create({ ...mapped.options, cwd: workspace.directory })
            : undefined;
        agentId = validId(agent?.id) ? agent.id : undefined;
      } catch {
        const unknown = await saveReceipt(makeReceipt(intent, resolution.digest, "unknown", createdAt, now(), {
          workspaceId: pending.workspaceId,
          agentLabel,
          errorCode: "DISPATCH_OUTCOME_UNKNOWN",
        }));
        return fail("DISPATCH_OUTCOME_UNKNOWN", "Agent launch outcome could not be confirmed.", unknown);
      }

      if (!agentId) {
        const unknown = await saveReceipt(makeReceipt(intent, resolution.digest, "unknown", createdAt, now(), {
          workspaceId: pending.workspaceId,
          agentLabel,
          errorCode: "DISPATCH_OUTCOME_UNKNOWN",
        }));
        return fail("DISPATCH_OUTCOME_UNKNOWN", "Agent handle missing agent identifier.", unknown);
      }

      const confirmed = await saveReceipt(makeReceipt(intent, resolution.digest, "confirmed", createdAt, now(), {
        workspaceId,
        agentId,
        agentLabel,
      }));
      return { ok: true as const, reused: false, trustBoundary: "host-level-guardrail" as const, receipt: confirmed };
    } finally {
      if (remote && typeof remote.dispose === "function") {
        try {
          void Promise.resolve(remote.dispose()).catch(() => {});
        } catch {
          // Ignore disposal errors.
        }
      }
    }
  });

  const status: Dispatcher["status"] = ({ idempotencyKey }, paseo) => serialized(async () => {
    const store = await load();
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
      directory = await readPaseoNodes(paseo, false);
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
      const target = route.isSelf ? paseo : (remote = await paseo.hosts.client(receipt.targetServerId));
      if (!route.isSelf) {
        const remoteDir = await target.hosts.list();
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
        const listed = await target.agents.list({});
        const match = listed.entries.find(entry =>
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
      const refreshed = await handle.refresh();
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
      const errorSummary = excerptText(snap.lastError, 240);
      const hasError = snap.status === "error" || Boolean(snap.lastError) || snap.attentionReason === "error";
      const usage = sanitizeUsage(snap.lastUsage);

      let outcomeExcerpt: string | undefined;
      if (typeof handle.timeline?.refetch === "function") {
        try {
          const timeline = await handle.timeline.refetch({ direction: "tail", limit: 12 });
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

      if (pendingPermissionCount > 0) {
        return {
          ...common,
          state: "waiting_permission" as const,
          safeToRedistribute: false,
          recommendedAction: "Agent is alive and waiting for permission approval — do not kill or re-distribute.",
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
      if (snap.status === "running" || snap.status === "initializing" || snap.activeTurn != null) {
        return {
          ...common,
          state: "running" as const,
          safeToRedistribute: false,
          recommendedAction: "Task is still running on target host. Wait and re-check status rather than duplicating work.",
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
      return {
        ...common,
        state: "completed" as const,
        safeToRedistribute: false,
        recommendedAction: "Review outcomeExcerpt and verify diffs/checks on the target worktree.",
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
      if (remote && typeof remote.dispose === "function") {
        try {
          void Promise.resolve(remote.dispose()).catch(() => {});
        } catch {
          // Ignore disposal errors.
        }
      }
    }
  });

  server.handle(dispatchRpc, (input, { paseo }) => dispatch(input, paseo));
  server.handle(taskStatusRpc, (input, { paseo }) => status(input, paseo));
  server.handle(dispatchReceiptsRpc, async () => {
    const store = await load();
    const receipts = Object.values(store.receipts)
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, 200);
    return { receipts };
  });

  return { dispatch, status };
}
