import { randomUUID } from "node:crypto";
import { TextDecoder } from "node:util";
import {
  anchorPeerIdSchema, AnchorRpcClient, AnchorVerifierClient, AnchorWorkerClient, boundedText,
  InstallationIdentity, MeshError, publicKeySchema, type AnchorGoalList, type AnchorWorkerHost,
  type GoalRecord, type MilestoneRecord, type TaskRecord, type VerificationFailure,
} from "@agentmesh/core";
import type { PaseoApi } from "@getpaseo/client";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import {
  anchorCancelGoalRpc, anchorEvents, anchorGoalEvidenceRpc, anchorGoalStateRpc, anchorGuardrailsSchema,
  anchorIdentityRpc, anchorListWorkersRpc, anchorNodeNetworkSchema, anchorReadmitWorkerRpc, anchorRegisterWorkerRpc,
  anchorRemoveWorkerRpc, anchorResolveEscalationRpc, anchorSubmitGoalRpc,
  type AnchorActiveWorkerAttempt, type AnchorEscalationRecord, type AnchorEvent, type AnchorGoalSummary,
  type AnchorNodeNetwork, type AnchorRecentFailover, type AnchorRole, type AnchorStatus,
} from "../shared/anchor";
import { DEFAULT_ALLOWED_VERIFICATION_BINARIES } from "../shared/settings";
import { mapBounded, prepareIsolatedAnchorWorktree } from "./anchor-worktree";
import type { registerBridge } from "./bridge";
import { createAnchorVerifierHost } from "./verifier";

const POLL_INTERVAL_MS = 5_000;
const NETWORK_PROBE_INTERVAL_MS = 5_000;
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

function buildAttemptPrompt(input: {
  goal: GoalRecord;
  task: TaskRecord;
  resumedFromMilestone?: MilestoneRecord | null;
  repairContext?: VerificationFailure;
  operatorGuidance?: string;
}) {
  const { goal, task, resumedFromMilestone, repairContext, operatorGuidance } = input;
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
  if (repairContext) {
    const failedIds = repairContext.failedCheckIds.join(", ") || "(none)";
    lines.push(
      `Verification repair round ${repairContext.repairRound} (failed head ${repairContext.failedHeadSha}):`,
      `Failed checks: ${failedIds}`,
      `Verification summary: ${repairContext.summary.slice(0, 2048)}`,
      ...(repairContext.repairHint ? [`Repair hint: ${repairContext.repairHint.slice(0, 2048)}`] : []),
    );
  }
  if (operatorGuidance) {
    lines.push(`Operator guidance: ${operatorGuidance.slice(0, 2048)}`);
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
  let verifierClient: AnchorVerifierClient | undefined;
  let verifierHost: ReturnType<typeof createAnchorVerifierHost> | undefined;
  let unsubscribeVerifier: (() => void) | undefined;
  let lastConfigKey = "";

  let cockpitGoals: AnchorGoalSummary[] = [];
  let cockpitEscalations: AnchorEscalationRecord[] = [];
  let cockpitFailovers: AnchorRecentFailover[] = [];
  let nodeNetwork: AnchorNodeNetwork | undefined;
  let lastNetworkProbeAt = -Infinity;
  let inFlightNetworkProbe: Promise<void> | undefined;
  const notifiedEscalations = new Set<string>();
  const seenGoalStatuses = new Map<string, AnchorGoalSummary["status"]>();
  const worktreeRoots = new Map<string, { worktreeRoot: string; projectId: string }>();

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
      activeVerifications: role === "worker" && verifierHost ? verifierHost.activeVerifications().slice(0, 64) : [],
      recentFailovers: role === "cockpit" ? cockpitFailovers : [],
      ...(nodeNetwork !== undefined ? { nodeNetwork } : {}),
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
      if (role === "cockpit") void pollCockpitOnce();
      else void probeNodeNetwork();
    }, POLL_INTERVAL_MS).unref();
  }

  async function notifyExceptions(goals: AnchorGoalSummary[], openEscalations: AnchorEscalationRecord[]) {
    const muted = runtime.values?.notifications === false;
    for (const esc of openEscalations) {
      if (esc.status !== "open" || notifiedEscalations.has(esc.escalationId)) continue;
      rememberBounded(notifiedEscalations, esc.escalationId);
      if (muted) continue;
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
      if (muted || (goal.status !== "completed" && goal.status !== "failed") || previous === goal.status) continue;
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

  function probeNodeNetwork(): Promise<void> {
    const anchor = runtime.values?.anchor;
    const client = runtime.client;
    const status = client?.status();
    if (disposed || !anchor?.enabled || !client || !status?.ready) {
      lastNetworkProbeAt = -Infinity;
      if (nodeNetwork !== undefined) {
        nodeNetwork = undefined;
        broadcast();
      }
      return Promise.resolve();
    }
    if (!rpc || typeof client.networkHealth !== "function") {
      if (nodeNetwork !== undefined) {
        nodeNetwork = undefined;
        broadcast();
      }
      return Promise.resolve();
    }
    if (inFlightNetworkProbe) return inFlightNetworkProbe;
    const now = Date.now();
    if (now >= lastNetworkProbeAt && now - lastNetworkProbeAt < NETWORK_PROBE_INTERVAL_MS) {
      return Promise.resolve();
    }
    const activeGen = reconfigureGeneration;
    const activeClient = client;
    const activeRpc = rpc;
    lastNetworkProbeAt = now;
    const probePromise = (async () => {
      try {
        const result = await activeClient.networkHealth();
        if (disposed || activeGen !== reconfigureGeneration || activeClient !== runtime.client ||
            activeRpc !== rpc || !activeClient.status().ready) {
          return;
        }
        const parsed = anchorNodeNetworkSchema.safeParse({
          status: result.status,
          staleAnnouncedCount: result.staleAnnouncedCount,
          staleDirectoryCount: result.staleDirectoryCount,
          concreteListenCount: result.concreteListenCount,
          attachedRouterCount: result.attachedRouterCount,
          hasRelayCircuit: result.hasRelayCircuit,
          summary: typeof result.summary === "string" ? result.summary.trim().slice(0, 240) : result.summary,
        });
        if (!parsed.success) return;
        const prev = nodeNetwork ? JSON.stringify(nodeNetwork) : "";
        const next = JSON.stringify(parsed.data);
        if (prev !== next) {
          nodeNetwork = parsed.data;
          broadcast();
        }
      } catch {
        // Swallow network probe failures; Anchor transport and bridge must remain unaffected.
      }
    })().finally(() => {
      if (inFlightNetworkProbe === probePromise) inFlightNetworkProbe = undefined;
    });
    inFlightNetworkProbe = probePromise;
    return probePromise;
  }

  function pollCockpitOnce(): Promise<void> {
    if (disposed || subscribers.size === 0 || role !== "cockpit" || !rpc) return Promise.resolve();
    void probeNodeNetwork();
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

  function createWorkerHost(pins: {
    anchorPeerId: string;
    anchorPublicKey: string;
    workerPeerId: string;
    repoMap: Record<string, string>;
  }): AnchorWorkerHost {
    return {
      async prepareWorktree({ attemptId, repoId, baseCommit, resumeBundle }) {
        const prepared = await prepareIsolatedAnchorWorktree({
          runtime,
          repoId,
          baseCommit,
          attemptId,
          repoMap: pins.repoMap,
          ...(resumeBundle ? { resumeBundle } : {}),
        });
        mapBounded(worktreeRoots, attemptId, { worktreeRoot: prepared.worktreeRoot, projectId: prepared.projectId });
        return {
          cwd: prepared.cwd,
          ...(prepared.workspaceId !== undefined ? { workspaceId: prepared.workspaceId } : {}),
          headSha: prepared.headSha,
        };
      },
      async startAttempt({ goal, task, attempt, leaseToken, cwd, workspaceId, resumedFromMilestone, repairContext, operatorGuidance }) {
        try {
          if (!workspaceId) {
            throw new MeshError("FORBIDDEN", "Anchor worker requires a Paseo workspace.", 403);
          }
          const prepared = worktreeRoots.get(attempt.attemptId);
          if (!prepared) {
            throw new MeshError("FORBIDDEN", "Missing verified Anchor worktree root.", 403);
          }
          const prompt = buildAttemptPrompt({ goal, task, resumedFromMilestone, repairContext, operatorGuidance });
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
            ...prepared,
          });
        } finally {
          worktreeRoots.delete(attempt.attemptId);
        }
      },
      async stopAttempt(agentId) {
        try {
          await runtime.host.cancelAgent(agentId, { archive: false });
        } catch (error) {
          const status = await runtime.host.getAgentStatus(agentId).catch(() => undefined);
          if (status?.state !== "closed") throw error;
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
    lastNetworkProbeAt = -Infinity;
    inFlightNetworkProbe = undefined;
    reconfigureQueue = reconfigureQueue.then(async () => {
      if (current !== reconfigureGeneration) return;

      const prevWorker = workerClient;
      const prevUnsub = unsubscribeWorker;
      const prevVerifier = verifierClient;
      const prevVerifierUnsub = unsubscribeVerifier;
      workerClient = undefined;
      unsubscribeWorker = undefined;
      verifierClient = undefined;
      verifierHost = undefined;
      unsubscribeVerifier = undefined;
      rpc = undefined;
      prevUnsub?.();
      prevVerifierUnsub?.();
      if (prevWorker) {
        await prevWorker.shutdown(SHUTDOWN_TIMEOUT_MS).catch(() => {
          console.warn("Anchor worker shutdown did not complete cleanly.");
        });
      }
      if (prevVerifier) {
        await prevVerifier.stop().catch(() => {
          console.warn("Anchor verifier shutdown did not complete cleanly.");
        });
      }
      worktreeRoots.clear();
      cockpitGoals = [];
      cockpitEscalations = [];
      cockpitFailovers = [];
      notifiedEscalations.clear();
      seenGoalStatuses.clear();
      nodeNetwork = undefined;
      lastNetworkProbeAt = -Infinity;
      inFlightNetworkProbe = undefined;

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
        const maxVerifications = anchor.maxConcurrentVerifications ?? 2;
        if (maxVerifications > 0) {
          const vHost = createAnchorVerifierHost({
            runtime,
            anchorPeerId: anchor.peerId,
            anchorPublicKey: anchor.publicKey,
            workerPeerId: localPeerId,
            repoMap: anchor.repoMap,
            allowedVerificationBinaries: anchor.allowedVerificationBinaries ?? DEFAULT_ALLOWED_VERIFICATION_BINARIES,
            onActiveChange: () => broadcast(),
          });
          const nextVerifier = new AnchorVerifierClient({
            rpc: nextRpc,
            expectedAnchorPeerId: anchor.peerId,
            expectedAnchorPublicKey: anchor.publicKey,
            workerPeerId: localPeerId,
            host: vHost,
            heartbeatIntervalMs: anchor.heartbeatMs,
            maxConcurrentVerifications: maxVerifications,
          });
          verifierHost = vHost;
          verifierClient = nextVerifier;
          unsubscribeVerifier = nextVerifier.subscribe(event => {
            if (event.type === "error") {
              if (event.code === "UNREACHABLE" || event.code === "HTTP_ERROR" || event.code === "TLS_ERROR" || event.code === "UNREADY") {
                anchorStatus = "unreachable";
              }
            } else if (event.type === "started" || event.type === "passed" || event.type === "failed" ||
                event.type === "fenced" || event.type === "canceled") {
              anchorStatus = "ready";
            }
            broadcast();
          });
          nextVerifier.start();
        }
      }

      broadcast();
      void probeNodeNetwork();
      if (role === "cockpit" && subscribers.size > 0) {
        ensurePolling();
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
    void scheduleReconfigure().then(() => probeNodeNetwork());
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
    const state = await client.getGoalState({ goalId });
    const parsed = anchorGoalStateRpc.output.safeParse(state);
    if (!parsed.success || parsed.data.goal.goalId !== goalId) {
      throw new MeshError("INVALID_RESPONSE", "Anchor returned an invalid goal state.", 400);
    }
    const { recovery, ...rest } = parsed.data;
    return recovery ? { ...rest, recovery } : rest;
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

  server.handle(anchorReadmitWorkerRpc, async (input, { paseo }) => {
    const client = await requireCockpitRpc(paseo);
    return client.readmitWorker(stripUndefined(input));
  });

  server.handle(anchorListWorkersRpc, async (_, { paseo }) => {
    const client = await requireCockpitRpc(paseo);
    return client.listWorkers();
  });

  server.handle(anchorGoalEvidenceRpc, async ({ goalId, digest }, { paseo }) => {
    const client = await requireCockpitRpc(paseo);
    const state = await client.getGoalState({ goalId });
    const referenced = new Set<string>();
    for (const verdict of state.verdicts) {
      for (const ref of verdict.evidenceRefs) referenced.add(ref);
      for (const check of verdict.checks) {
        if (check.evidenceRef) referenced.add(check.evidenceRef);
      }
    }
    for (const esc of state.escalations) {
      for (const ref of esc.evidenceRefs) referenced.add(ref);
    }
    for (const attempt of state.attempts) {
      for (const ref of attempt.evidenceRefs ?? []) referenced.add(ref);
    }
    for (const task of state.tasks) {
      for (const ref of task.lastVerificationFailure?.evidenceRefs ?? []) referenced.add(ref);
    }
    if (!referenced.has(digest)) {
      throw new MeshError("FORBIDDEN", "Evidence digest is not referenced by this goal.", 403);
    }
    const buf = await client.downloadBlob({ goalId, digest, maxBytes: 512 * 1024 });
    if (buf.includes(0) || /^# v\d+ git bundle/.test(buf.subarray(0, 32).toString("utf8"))) {
      throw new MeshError("INVALID_RESPONSE", "Binary or git bundle payloads cannot be returned as text evidence.", 400);
    }
    let decoded: string;
    try {
      decoded = new TextDecoder("utf-8", { fatal: true }).decode(buf);
    } catch {
      throw new MeshError("INVALID_RESPONSE", "Binary or non-UTF-8 evidence payload cannot be displayed as text.", 400);
    }
    const bounded = boundedText(decoded, 65_536);
    return {
      goalId,
      digest,
      text: bounded.text,
      bytes: buf.byteLength,
      truncated: bounded.truncated,
      redacted: bounded.redacted,
    };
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
    else void probeNodeNetwork();
    return remove;
  });

  const hookRemovers = [
    server.addHook("agent.permission.before", async ({ agent, request }, { paseo }) => {
      const wc = workerClient;
      if (request.kind !== "tool" || !wc?.activeAttempts().some(item => item.agentId === agent.id)) return;
      runtime.host.capture(paseo);
      try {
        await runtime.host.respondPermission(agent.id, request.id, "deny", "Interactive tools cannot run unattended.");
      } finally {
        await wc.abandonAttempt(agent.id, "failed").catch(() => console.warn("Anchor worker could not record the refused tool request."));
      }
    }),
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
    nodeNetwork = undefined;
    lastNetworkProbeAt = -Infinity;
    inFlightNetworkProbe = undefined;
    stopStateListener();
    clearInterval(pollTimer);
    pollTimer = undefined;
    subscribers.clear();
    for (const remove of hookRemovers) await remove();
    await reconfigureQueue.catch(() => {});
    unsubscribeWorker?.();
    unsubscribeWorker = undefined;
    unsubscribeVerifier?.();
    unsubscribeVerifier = undefined;
    const activeWorker = workerClient;
    const activeVerifier = verifierClient;
    workerClient = undefined;
    verifierClient = undefined;
    verifierHost = undefined;
    rpc = undefined;
    if (activeWorker) {
      await activeWorker.shutdown(SHUTDOWN_TIMEOUT_MS).catch(() => {});
    }
    if (activeVerifier) {
      await activeVerifier.stop().catch(() => {});
    }
    worktreeRoots.clear();
  };
}
