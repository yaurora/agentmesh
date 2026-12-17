import { randomUUID } from "node:crypto";
import { isAbsolute } from "node:path";
import {
  anchorPeerIdSchema, AnchorRpcClient, AnchorWorkerClient, InstallationIdentity, MeshError,
  normalizeRepositoryId, publicKeySchema, restoreMilestoneBundle, type AnchorGoalList,
  type AnchorWorkerHost, type GoalRecord, type MilestoneRecord, type TaskRecord,
} from "@agentmesh/core";
import type { PaseoApi } from "@getpaseo/client";
import { execCommand, type PluginServerContext } from "@getpaseo/plugin/server";
import {
  anchorCancelGoalRpc, anchorEvents, anchorGoalStateRpc, anchorGuardrailsSchema, anchorIdentityRpc,
  anchorRegisterWorkerRpc, anchorRemoveWorkerRpc, anchorResolveEscalationRpc, anchorSubmitGoalRpc,
  type AnchorActiveWorkerAttempt, type AnchorEscalationRecord, type AnchorEvent, type AnchorGoalSummary,
  type AnchorRecentFailover, type AnchorRole, type AnchorStatus,
} from "../shared/anchor";
import type { registerBridge } from "./bridge";

const POLL_INTERVAL_MS = 5_000;
const SHUTDOWN_TIMEOUT_MS = 5_000;
const MAX_SEEN_CACHE = 1_024;
const MAX_NOTIFICATION_DATA_BYTES = 1_024;

const ESCALATION_BODY: Record<AnchorEscalationRecord["kind"], string> = {
  business_ambiguity: "Review open business ambiguity escalation in Mesh.",
  budget_exhausted: "Review open budget exhausted escalation in Mesh.",
  policy_conflict: "Review open policy conflict escalation in Mesh.",
  class_b_approval: "Review open Class B approval escalation in Mesh.",
  result_review: "Review open result review escalation in Mesh.",
};

function stripUndefined<T>(value: T): T {
  if (Array.isArray(value)) return value.map(item => stripUndefined(item)) as T;
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) {
      if (entry !== undefined) out[key] = stripUndefined(entry);
    }
    return out as T;
  }
  return value;
}

function gitEnv(protocol = ""): NodeJS.ProcessEnv {
  const disabled = process.platform === "win32" ? "NUL" : "/dev/null";
  return {
    ...(process.env.PATH !== undefined ? { PATH: process.env.PATH } : {}),
    ...(process.env.SystemRoot !== undefined ? { SystemRoot: process.env.SystemRoot } : {}),
    GIT_ALLOW_PROTOCOL: protocol,
    GIT_NO_REPLACE_OBJECTS: "1",
    GIT_NO_LAZY_FETCH: "1",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: disabled,
    GIT_TERMINAL_PROMPT: "0",
  };
}

async function gitIsolated(cwd: string, args: string[], protocol = "") {
  const disabled = process.platform === "win32" ? "NUL" : "/dev/null";
  const result = await execCommand("git", ["-c", "core.hooksPath=" + disabled, "-c", "commit.gpgSign=false", ...args], {
    cwd,
    timeout: 10_000,
    env: gitEnv(protocol),
  });
  return result.stdout;
}

function buildAttemptPrompt(input: {
  goal: GoalRecord;
  task: TaskRecord;
  resumedFromMilestone?: MilestoneRecord | null;
}) {
  const { goal, task, resumedFromMilestone } = input;
  const criteria = goal.acceptanceCriteria.map((item, index) => `${index + 1}. ${item}`).join("\n");
  const lines = [
    "You are executing an Anchor-leased task.",
    `Goal: ${goal.objective}`,
    criteria ? `Acceptance Criteria:\n${criteria}` : "",
    `Task ID: ${task.taskId} (Effect class ${task.effectClass})`,
    `Allowed write scope: ${task.writeScope.join(", ") || "(none)"}`,
    "Only modify files within the allowed write scope.",
  ];
  if (resumedFromMilestone) {
    lines.push(
      `Resumed from milestone epoch ${resumedFromMilestone.epoch} seq ${resumedFromMilestone.seq} at commit ${resumedFromMilestone.headSha}.`,
      ...(resumedFromMilestone.checksSummary ? [`Previous checks: ${resumedFromMilestone.checksSummary}`] : []),
      ...(resumedFromMilestone.nextStep ? [`Next step: ${resumedFromMilestone.nextStep}`] : []),
    );
  }
  return lines.filter(Boolean).join("\n\n");
}

function rememberBounded<T>(set: Set<T>, key: T) {
  if (set.size >= MAX_SEEN_CACHE) {
    const oldest = set.values().next().value;
    if (oldest !== undefined) set.delete(oldest);
  }
  set.add(key);
}

function mapBounded<K, V>(map: Map<K, V>, key: K, value: V) {
  if (!map.has(key) && map.size >= MAX_SEEN_CACHE) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, value);
}

export function registerAnchor(server: PluginServerContext, runtime: ReturnType<typeof registerBridge>) {
  const streamId = randomUUID();
  let revision = 0;
  let disposed = false;

  let identityPromise: Promise<InstallationIdentity> | undefined;
  function getIdentity() {
    identityPromise ??= InstallationIdentity.open(runtime.dataDir).catch(error => {
      identityPromise = undefined;
      throw error;
    });
    return identityPromise;
  }

  let anchorStatus: AnchorStatus = "disabled";
  let role: AnchorRole = "cockpit";
  let rpc: AnchorRpcClient | undefined;
  let workerClient: AnchorWorkerClient | undefined;
  let unsubscribeWorker: (() => void) | undefined;
  let lastConfigKey = "";

  let cockpitGoals: AnchorGoalSummary[] = [];
  let cockpitEscalations: AnchorEscalationRecord[] = [];
  let cockpitFailovers: AnchorRecentFailover[] = [];
  const notifiedEscalations = new Set<string>();
  const seenGoalStatuses = new Map<string, AnchorGoalSummary["status"]>();
  const worktreeRoots = new Map<string, string>();

  const clientIds = new WeakMap<object, number>();
  let nextClientId = 1;
  const clientIdOf = (client: unknown) => {
    if (!client || typeof client !== "object") return 0;
    let id = clientIds.get(client);
    if (!id) {
      id = nextClientId++;
      clientIds.set(client, id);
    }
    return id;
  };

  const subscribers = new Set<(event: AnchorEvent) => void>();
  let pollTimer: NodeJS.Timeout | undefined;
  let inFlightPoll: Promise<void> | undefined;
  let lastSnapshotKey = "";

  function activeWorkerAttempts(): AnchorActiveWorkerAttempt[] {
    if (role !== "worker" || !workerClient) return [];
    return workerClient.activeAttempts().slice(0, 64).map(item => ({
      agentId: item.agentId,
      attemptId: item.attempt.attemptId,
      taskId: item.task.taskId,
      goalId: item.goal.goalId,
      epoch: item.attempt.epoch,
      leaseExpiresAt: item.leaseExpiresAt,
      lastPushedHeadSha: item.lastPushedHeadSha,
    }));
  }

  function buildEventBody() {
    return {
      streamId,
      anchorStatus,
      role,
      goals: role === "cockpit" ? cockpitGoals : [],
      openEscalations: role === "cockpit" ? cockpitEscalations : [],
      activeWorkerAttempts: activeWorkerAttempts(),
      recentFailovers: role === "cockpit" ? cockpitFailovers : [],
    };
  }

  function currentSnapshot(): AnchorEvent {
    return { ...buildEventBody(), revision };
  }

  function broadcast(force = false) {
    if (disposed) return;
    const body = buildEventBody();
    const key = JSON.stringify(body);
    if (!force && key === lastSnapshotKey) return;
    lastSnapshotKey = key;
    revision++;
    if (!subscribers.size) return;
    const snapshot: AnchorEvent = { ...body, revision };
    for (const publish of subscribers) publish(snapshot);
  }

  function stopPollingIfIdle() {
    if (subscribers.size === 0 && pollTimer) {
      clearInterval(pollTimer);
      pollTimer = undefined;
    }
  }

  function ensurePolling() {
    if (disposed || subscribers.size === 0 || pollTimer) return;
    pollTimer = setInterval(() => {
      void pollCockpitOnce();
    }, POLL_INTERVAL_MS).unref();
  }

  async function notifyExceptions(goals: AnchorGoalSummary[], openEscalations: AnchorEscalationRecord[]) {
    for (const esc of openEscalations) {
      if (esc.status !== "open" || notifiedEscalations.has(esc.escalationId)) continue;
      rememberBounded(notifiedEscalations, esc.escalationId);
      const data = { goalId: esc.goalId, escalationId: esc.escalationId };
      if (Buffer.byteLength(JSON.stringify(data), "utf8") > MAX_NOTIFICATION_DATA_BYTES) continue;
      const result = await server.notifications.send({
        key: "anchor:escalation:" + esc.escalationId,
        title: "Mesh attention required",
        body: ESCALATION_BODY[esc.kind],
        open: { type: "screen", screenId: "mesh", params: { goalId: esc.goalId } },
        data,
      }).catch(() => undefined);
      if (result?.status === "rate_limited") {
        console.warn("Mesh anchor notification limit reached.");
      }
    }
    for (const goal of goals) {
      const previous = seenGoalStatuses.get(goal.goalId);
      mapBounded(seenGoalStatuses, goal.goalId, goal.status);
      if ((goal.status !== "completed" && goal.status !== "failed") || previous === goal.status) continue;
      const data = { goalId: goal.goalId };
      if (Buffer.byteLength(JSON.stringify(data), "utf8") > MAX_NOTIFICATION_DATA_BYTES) continue;
      const result = await server.notifications.send({
        key: "anchor:goal:" + goal.goalId + ":" + goal.status,
        title: goal.status === "completed" ? "Mesh goal completed" : "Mesh goal failed",
        body: goal.status === "completed" ? "Goal completed in Mesh." : "Goal failed in Mesh.",
        open: { type: "screen", screenId: "mesh", params: { goalId: goal.goalId } },
        data,
      }).catch(() => undefined);
      if (result?.status === "rate_limited") {
        console.warn("Mesh anchor notification limit reached.");
      }
    }
  }

  function pollCockpitOnce(): Promise<void> {
    if (disposed || subscribers.size === 0 || role !== "cockpit" || !rpc) return Promise.resolve();
    if (inFlightPoll) return inFlightPoll;
    const activeRpc = rpc;
    inFlightPoll = (async () => {
      try {
        const list: AnchorGoalList = await activeRpc.listGoals({ limit: 50 });
        if (disposed || activeRpc !== rpc) return;
        cockpitGoals = list.goals;
        cockpitEscalations = list.openEscalations;
        cockpitFailovers = list.recentFailovers;
        anchorStatus = "ready";
        void notifyExceptions(list.goals, list.openEscalations);
        broadcast();
      } catch {
        if (disposed || activeRpc !== rpc) return;
        anchorStatus = "unreachable";
        broadcast();
      }
    })().finally(() => {
      inFlightPoll = undefined;
    });
    return inFlightPoll;
  }

  async function resolveProjectId(repoId: string, repoMap: Record<string, string>) {
    const allowed = runtime.values?.allowedProjectIds ?? [];
    if (Object.hasOwn(repoMap, repoId)) {
      const mapped = repoMap[repoId];
      if (!mapped || !allowed.includes(mapped)) {
        throw new MeshError("FORBIDDEN", "Configured anchor.repoMap target is not in allowedProjectIds.", 403);
      }
      return mapped;
    }
    if (!allowed.length) {
      throw new MeshError("FORBIDDEN", "No allowedProjectIds are configured for Anchor worktrees.", 403);
    }
    const projects = await runtime.host.listProjects();
    const candidates = projects.filter(p => allowed.includes(p.projectId) && p.rootPath && isAbsolute(p.rootPath));
    const matches: string[] = [];
    for (const proj of candidates) {
      const remoteUrl = await gitIsolated(proj.rootPath!, ["remote", "get-url", "origin"])
        .then(out => out.trim(), () => "");
      if (normalizeRepositoryId(remoteUrl) === repoId) matches.push(proj.projectId);
    }
    if (!matches.length) {
      throw new MeshError("FORBIDDEN", `Repository ${repoId} does not match an allowed local project.`, 403);
    }
    if (matches.length > 1) {
      throw new MeshError("CONFLICT", `Repository ${repoId} matches multiple allowed projects; configure anchor.repoMap.`, 409);
    }
    return matches[0]!;
  }

  function createWorkerHost(pins: {
    anchorPeerId: string;
    anchorPublicKey: string;
    workerPeerId: string;
    repoMap: Record<string, string>;
  }): AnchorWorkerHost {
    return {
      async prepareWorktree({ attemptId, repoId, baseCommit, resumeBundle }) {
        const projectId = await resolveProjectId(repoId, pins.repoMap);
        const ws = await runtime.host.createAnchorWorktree({ projectId, baseCommit, attemptId });
        mapBounded(worktreeRoots, attemptId, ws.worktreeRoot);
        try {
          if (resumeBundle) {
            await restoreMilestoneBundle(
              ws.cwd,
              resumeBundle.bytes,
              resumeBundle.baseCommit,
              resumeBundle.expectedHeadSha,
              resumeBundle.refName,
            );
            await gitIsolated(ws.cwd, ["checkout", "--detach", resumeBundle.expectedHeadSha]);
          }
          const expectedHead = resumeBundle ? resumeBundle.expectedHeadSha : baseCommit;
          const headSha = (await gitIsolated(ws.cwd, ["rev-parse", "--verify", "HEAD^{commit}"])).trim();
          if (headSha !== expectedHead) {
            throw new MeshError("INVALID_RESPONSE", "Prepared worktree HEAD does not match expected commit.", 400);
          }
          return { cwd: ws.cwd, workspaceId: ws.workspaceId, headSha };
        } catch (error) {
          worktreeRoots.delete(attemptId);
          throw error;
        }
      },
      async startAttempt({ goal, task, attempt, leaseToken, cwd, workspaceId, resumedFromMilestone }) {
        try {
          if (!workspaceId) {
            throw new MeshError("FORBIDDEN", "Anchor worker requires a Paseo workspace.", 403);
          }
          const worktreeRoot = worktreeRoots.get(attempt.attemptId);
          if (!worktreeRoot) {
            throw new MeshError("FORBIDDEN", "Missing verified Anchor worktree root.", 403);
          }
          const prompt = buildAttemptPrompt({ goal, task, resumedFromMilestone });
          return await runtime.host.spawnAnchorAgent({
            workspaceId,
            cwd,
            title: "Anchor task " + task.taskId.slice(0, 8),
            prompt,
            effectClass: task.effectClass,
            leaseToken,
            anchorPeerId: pins.anchorPeerId,
            anchorPublicKey: pins.anchorPublicKey,
            workerPeerId: pins.workerPeerId,
            writeScope: task.writeScope,
            worktreeRoot,
          });
        } finally {
          worktreeRoots.delete(attempt.attemptId);
        }
      },
      async stopAttempt(agentId) {
        try {
          await runtime.host.cancelAgent(agentId, { archive: false });
        } catch {
          // Already stopped or archived agents must never block lease fencing cleanup.
        }
      },
    };
  }

  let reconfigureGeneration = 0;
  let reconfigureQueue = Promise.resolve();

  function scheduleReconfigure(): Promise<void> {
    const values = runtime.values;
    const anchor = values?.anchor;
    const client = runtime.client;
    const status = client?.status();
    const localPeerId = status?.ready ? status.localPeerId : null;
    const configKey = JSON.stringify({
      anchor: anchor ?? null,
      clientId: clientIdOf(client),
      localPeerId,
      allowedProjectIds: values?.allowedProjectIds ?? [],
      defaultProvider: values?.defaultProvider ?? null,
      defaultModel: values?.defaultModel ?? null,
      toolPolicy: values?.toolPolicy ?? null,
      disposed,
    });
    if (configKey === lastConfigKey) return reconfigureQueue;
    lastConfigKey = configKey;

    const current = ++reconfigureGeneration;
    reconfigureQueue = reconfigureQueue.then(async () => {
      if (current !== reconfigureGeneration) return;

      const prevWorker = workerClient;
      const prevUnsub = unsubscribeWorker;
      workerClient = undefined;
      unsubscribeWorker = undefined;
      rpc = undefined;
      prevUnsub?.();
      if (prevWorker) {
        await prevWorker.shutdown(SHUTDOWN_TIMEOUT_MS).catch(() => {
          console.warn("Anchor worker shutdown did not complete cleanly.");
        });
      }
      worktreeRoots.clear();
      cockpitGoals = [];
      cockpitEscalations = [];
      cockpitFailovers = [];
      notifiedEscalations.clear();
      seenGoalStatuses.clear();

      if (disposed || current !== reconfigureGeneration) return;
      role = anchor?.role ?? "cockpit";
      if (!anchor?.enabled) {
        anchorStatus = "disabled";
        broadcast();
        return;
      }
      if (!anchor.peerId || !anchor.publicKey || !anchorPeerIdSchema.safeParse(anchor.peerId).success ||
          !publicKeySchema.safeParse(anchor.publicKey).success) {
        anchorStatus = "unconfigured";
        broadcast();
        return;
      }
      if (!client || !localPeerId) {
        anchorStatus = "unreachable";
        broadcast();
        return;
      }
      if (anchor.peerId === localPeerId) {
        anchorStatus = "unconfigured";
        broadcast();
        return;
      }

      let identity: InstallationIdentity;
      try {
        identity = await getIdentity();
      } catch {
        if (disposed || current !== reconfigureGeneration) return;
        anchorStatus = "unconfigured";
        broadcast();
        return;
      }
      if (disposed || current !== reconfigureGeneration) return;

      let nextRpc: AnchorRpcClient;
      try {
        nextRpc = new AnchorRpcClient({
          client,
          identity,
          anchorPeerId: anchor.peerId,
          anchorPublicKey: anchor.publicKey,
          serviceName: anchor.serviceName,
          credentialMode: anchor.credentialMode,
        });
      } catch {
        anchorStatus = "unconfigured";
        broadcast();
        return;
      }

      rpc = nextRpc;
      anchorStatus = "ready";

      if (anchor.role === "worker") {
        const host = createWorkerHost({
          anchorPeerId: anchor.peerId,
          anchorPublicKey: anchor.publicKey,
          workerPeerId: localPeerId,
          repoMap: anchor.repoMap,
        });
        const nextWorker = new AnchorWorkerClient({
          rpc: nextRpc,
          expectedAnchorPeerId: anchor.peerId,
          expectedAnchorPublicKey: anchor.publicKey,
          workerPeerId: localPeerId,
          host,
          heartbeatIntervalMs: anchor.heartbeatMs,
          milestoneIntervalMs: anchor.milestoneIntervalMs,
          maxConcurrentAttempts: anchor.maxConcurrentAttempts,
        });
        workerClient = nextWorker;
        unsubscribeWorker = nextWorker.subscribe(event => {
          if (event.type === "error") {
            if (event.code === "UNREACHABLE" || event.code === "HTTP_ERROR" || event.code === "TLS_ERROR" || event.code === "UNREADY") {
              anchorStatus = "unreachable";
            }
          } else if (event.type === "started" || event.type === "milestone" || event.type === "completed" ||
              event.type === "fenced" || event.type === "canceled") {
            anchorStatus = "ready";
          }
          broadcast();
        });
        nextWorker.start();
      }

      broadcast();
      if (role === "cockpit" && subscribers.size > 0) {
        void pollCockpitOnce();
      }
    }).catch(() => {
      if (disposed || current !== reconfigureGeneration) return;
      anchorStatus = "unreachable";
      broadcast();
    });
    return reconfigureQueue;
  }

  const stopStateListener = runtime.subscribeState(() => {
    void scheduleReconfigure();
  });

  async function requireCockpitRpc(paseo: PaseoApi): Promise<AnchorRpcClient> {
    runtime.host.capture(paseo);
    await runtime.whenReady();
    await scheduleReconfigure();
    const anchor = runtime.values?.anchor;
    if (!anchor?.enabled) {
      throw new MeshError("UNREADY", "Enable Anchor settings before invoking cockpit RPCs.", 503);
    }
    if (anchor.role !== "cockpit") {
      throw new MeshError("FORBIDDEN", "Anchor cockpit RPCs are disabled in worker role.", 403);
    }
    if (!anchor.peerId || !anchor.publicKey) {
      throw new MeshError("UNREADY", "Configure the pinned Anchor peer ID and public key.", 503);
    }
    const status = runtime.client?.status();
    if (!status?.ready) {
      throw new MeshError("UNREADY", "Wait for mesh discovery before calling the Anchor.", 503);
    }
    if (!rpc) {
      throw new MeshError("UNREADY", "Anchor RPC client is not ready.", 503);
    }
    return rpc;
  }

  function refreshIfSubscribed() {
    if (subscribers.size > 0 && role === "cockpit") {
      return pollCockpitOnce();
    }
    return Promise.resolve();
  }

  server.handle(anchorIdentityRpc, async (_, { paseo }) => {
    runtime.host.capture(paseo);
    await runtime.whenReady();
    await scheduleReconfigure();
    const identity = await getIdentity();
    const anchor = runtime.values?.anchor;
    const status = runtime.client?.status();
    return {
      peerId: status?.ready ? status.localPeerId : null,
      publicKey: identity.publicKey,
      role: anchor?.role ?? "cockpit",
      anchorConfigured: anchorStatus !== "disabled" && anchorStatus !== "unconfigured",
      anchorPeerId: anchor?.peerId ?? null,
    };
  });

  server.handle(anchorSubmitGoalRpc, async (input, { paseo }) => {
    const client = await requireCockpitRpc(paseo);
    const { tasks, guardrails, ...goalInput } = input;
    const resolvedGuardrails = anchorGuardrailsSchema.parse(guardrails ?? {});
    const goal = await client.submitGoal(stripUndefined({
      ...goalInput,
      guardrails: resolvedGuardrails,
    }));
    let taskIds: string[] = [];
    if (tasks?.length) {
      const planned = await client.planTasks(stripUndefined({
        goalId: goal.goalId,
        tasks,
      }));
      taskIds = planned.taskIds;
    }
    void refreshIfSubscribed();
    return { goalId: goal.goalId, status: goal.status, taskIds };
  });

  server.handle(anchorGoalStateRpc, async ({ goalId }, { paseo }) => {
    const client = await requireCockpitRpc(paseo);
    return client.getGoalState({ goalId });
  });

  server.handle(anchorResolveEscalationRpc, async (input, { paseo }) => {
    const client = await requireCockpitRpc(paseo);
    const resolved = await client.resolveEscalation(stripUndefined(input));
    void refreshIfSubscribed();
    return resolved;
  });

  server.handle(anchorCancelGoalRpc, async ({ goalId }, { paseo }) => {
    const client = await requireCockpitRpc(paseo);
    const canceled = await client.cancelGoal({ goalId });
    void refreshIfSubscribed();
    return canceled;
  });

  server.handle(anchorRegisterWorkerRpc, async (input, { paseo }) => {
    const client = await requireCockpitRpc(paseo);
    return client.registerWorker(stripUndefined(input));
  });

  server.handle(anchorRemoveWorkerRpc, async ({ peerId }, { paseo }) => {
    const client = await requireCockpitRpc(paseo);
    return client.removeWorker({ peerId });
  });

  server.handle(anchorEvents, async (_, { push, paseo, signal }) => {
    runtime.host.capture(paseo);
    await runtime.whenReady();
    await scheduleReconfigure();
    let pendingPush = Promise.resolve();
    const pushLatest = (value: AnchorEvent) => {
      pendingPush = pendingPush.then(async () => {
        if (!signal.aborted && subscribers.has(pushLatest) && value.revision === revision) {
          await push(value);
        }
      }).catch(() => {
        subscribers.delete(pushLatest);
        stopPollingIfIdle();
      });
    };
    const remove = () => {
      subscribers.delete(pushLatest);
      stopPollingIfIdle();
    };
    subscribers.add(pushLatest);
    signal.addEventListener("abort", remove, { once: true });
    ensurePolling();
    pushLatest(currentSnapshot());
    await pendingPush;
    if (role === "cockpit") void pollCockpitOnce();
    return remove;
  });

  const hookRemovers = [
    server.addHook("agent.turn.after", async ({ agent, outcome }, { paseo }) => {
      runtime.host.capture(paseo);
      const wc = workerClient;
      const active = wc?.activeAttempts().find(item => item.agentId === agent.id);
      if (!wc || !active) return;
      if (outcome.kind === "completed") {
        if (active.task.effectClass === "A") {
          await wc.onTurnSettled(agent.id).catch(() => {
            console.warn("Anchor worker turn milestone push failed.");
          });
        }
        return;
      }
      if (outcome.kind === "failed" || outcome.kind === "canceled") {
        await wc.abandonAttempt(agent.id, outcome.kind === "failed" ? "failed" : "canceled").catch(() => {
          console.warn("Anchor worker turn abandon failed.");
        });
      }
    }),
    server.addHook("agent.close.after", async ({ agent }, { paseo }) => {
      runtime.host.capture(paseo);
      const wc = workerClient;
      if (!wc || !wc.activeAttempts().some(item => item.agentId === agent.id)) return;
      await wc.abandonAttempt(agent.id, "closed").catch(() => {
        console.warn("Anchor worker close-after abandon failed.");
      });
    }),
    server.addHook("agent.archive.after", async ({ agent }, { paseo }) => {
      runtime.host.capture(paseo);
      const wc = workerClient;
      if (!wc || !wc.activeAttempts().some(item => item.agentId === agent.id)) return;
      await wc.abandonAttempt(agent.id, "canceled", { flushMilestone: false }).catch(() => {
        console.warn("Anchor worker archive-after abandon failed.");
      });
    }),
  ];

  void runtime.whenReady().then(() => scheduleReconfigure());

  return async function dispose() {
    disposed = true;
    stopStateListener();
    clearInterval(pollTimer);
    pollTimer = undefined;
    subscribers.clear();
    for (const remove of hookRemovers) await remove();
    await reconfigureQueue.catch(() => {});
    unsubscribeWorker?.();
    unsubscribeWorker = undefined;
    const activeWorker = workerClient;
    workerClient = undefined;
    rpc = undefined;
    if (activeWorker) {
      await activeWorker.shutdown(SHUTDOWN_TIMEOUT_MS).catch(() => {});
    }
    worktreeRoots.clear();
  };
}
