import { useEffect, useRef, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { useRpc, useSubscription, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import { useToast } from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  anchorCancelGoalRpc,
  anchorEvents,
  anchorGoalEvidenceRpc,
  anchorGoalStateRpc,
  anchorListWorkersRpc,
  anchorRemoveWorkerRpc,
  type AnchorEvent,
  type AnchorRole,
  type AnchorStatus,
} from "../shared/anchor";
import { AccentCard, KpiTile, PulseButton, StaleLockBanner, StatusPill, type Tone } from "./pulse";
import {
  SectionHeader,
  errorMessage,
  formatTime,
  goalTone,
  independenceMeta,
  shortSha,
  textStyles,
} from "./cockpit-shared";
import { EvidenceSheet, SubmitGoalSheet, WorkerActionSheet } from "./cockpit-modals";
import { ExceptionInbox } from "./cockpit-inbox";
import { GoalInspector, WorkerFleetPanel } from "./cockpit-inspector";

type AnchorSubscriptionSnapshot = {
  hostId: string;
  disconnected?: boolean;
  retired: string[];
  streamId?: string;
  revision?: number;
  event?: AnchorEvent;
  lastUpdatedAt?: number;
};

export function useAnchorEvents(hostId: string) {
  const [snapshot, setSnapshot] = useState<AnchorSubscriptionSnapshot>();

  const { status } = useSubscription(anchorEvents, {}, event => {
    setSnapshot(previous => {
      const prior = previous?.hostId === hostId ? previous : undefined;
      if (prior?.streamId && (!event.streamId || event.revision === undefined || prior.retired.includes(event.streamId))) {
        return previous;
      }
      if (prior && prior.streamId === event.streamId && prior.revision !== undefined &&
          event.revision <= prior.revision) {
        return previous;
      }
      const retired = prior?.streamId && prior.streamId !== event.streamId
        ? [...prior.retired, prior.streamId].slice(-64)
        : (prior?.retired ?? []);
      return {
        hostId,
        retired,
        streamId: event.streamId,
        revision: event.revision,
        event,
        disconnected: false,
        lastUpdatedAt: Date.now(),
      };
    });
  });

  useEffect(() => {
    if (status === "error" || status === "closed") {
      setSnapshot(previous => (previous && previous.hostId === hostId ? { ...previous, disconnected: true } : previous));
    }
  }, [status, hostId]);

  const current = snapshot?.hostId === hostId ? snapshot : undefined;
  const disconnected = status === "error" || status === "closed" || Boolean(current?.disconnected);
  const live = status === "live" && Boolean(current?.event) && !current?.disconnected;
  const event = current?.event;
  const anchorStatus: AnchorStatus | "connecting" = event ? event.anchorStatus : "connecting";
  const anchorReady = live && event?.anchorStatus === "ready";
  const role: AnchorRole | undefined = event?.role;

  return {
    status,
    disconnected,
    live,
    anchorStatus,
    anchorReady,
    role,
    goals: event?.goals ?? [],
    openEscalations: event?.openEscalations ?? [],
    activeWorkerAttempts: event?.activeWorkerAttempts ?? [],
    activeVerifications: event?.activeVerifications ?? [],
    recentFailovers: event?.recentFailovers ?? [],
    nodeNetwork: event?.nodeNetwork,
    lastConfirmed: current?.lastUpdatedAt ? new Date(current.lastUpdatedAt).toLocaleTimeString() : undefined,
  };
}

type EvidenceViewState = {
  target?: { goalId: string; digest: string };
  loading: boolean;
  data?: {
    goalId: string;
    digest: string;
    text: string;
    bytes: number;
    truncated: boolean;
    redacted: boolean;
  };
  error?: string;
};

export function CockpitScreen({
  host,
  layout,
  theme,
  initialGoalId,
  initialEscalationId,
  openSettings,
}: PluginSurfaceProps & {
  initialGoalId?: string;
  initialEscalationId?: string;
  openSettings: () => void;
}) {
  const toast = useToast();
  const qc = useQueryClient();
  const styles = textStyles(theme);
  const live = useAnchorEvents(host.id);

  const isCockpitRole = live.role === "cockpit";
  const isWorkerRole = live.role === "worker";
  const mutatingLocked = !live.anchorReady || !isCockpitRole;
  const roleLabel = isCockpitRole ? "Cockpit" : isWorkerRole ? "Worker" : "Connecting";

  const [manualGoalId, setManualGoalId] = useState<string | undefined>(initialGoalId);
  const [submitOpen, setSubmitOpen] = useState(false);
  const [workerSheet, setWorkerSheet] = useState<{ open: boolean; mode: "register" | "readmit"; peerId?: string }>({
    open: false,
    mode: "register",
  });
  const evidenceReqIdRef = useRef(0);
  const [evidenceState, setEvidenceState] = useState<EvidenceViewState>({ loading: false });
  const [removingPeerId, setRemovingPeerId] = useState<string | undefined>();

  useEffect(() => {
    if (initialGoalId) setManualGoalId(initialGoalId);
  }, [initialGoalId]);

  useEffect(() => {
    return () => {
      evidenceReqIdRef.current++;
      setEvidenceState({ loading: false });
    };
  }, [host.id]);

  const selectedGoalId = manualGoalId ?? initialGoalId ?? live.goals[0]?.goalId ?? live.openEscalations[0]?.goalId;

  const readGoalState = useRpc(anchorGoalStateRpc);
  const listWorkers = useRpc(anchorListWorkersRpc);
  const readEvidence = useRpc(anchorGoalEvidenceRpc);
  const cancelGoal = useRpc(anchorCancelGoalRpc);
  const removeWorker = useRpc(anchorRemoveWorkerRpc);

  const goalStateQuery = useQuery({
    queryKey: ["agentmesh", host.id, anchorGoalStateRpc.name, selectedGoalId],
    queryFn: () => readGoalState({ goalId: selectedGoalId! }),
    enabled: live.anchorReady && isCockpitRole && Boolean(selectedGoalId),
    retry: false,
    gcTime: 0,
    refetchInterval: 5_000,
  });

  const workersQuery = useQuery({
    queryKey: ["agentmesh", host.id, anchorListWorkersRpc.name],
    queryFn: () => listWorkers({}),
    enabled: live.anchorReady && isCockpitRole,
    retry: false,
    gcTime: 0,
    refetchInterval: 15_000,
  });

  const cancelGoalMutation = useMutation({
    mutationFn: (goalId: string) => cancelGoal({ goalId }),
    onSuccess: (_data, goalId) => {
      toast.show("Goal canceled", { variant: "success" });
      void qc.invalidateQueries({ queryKey: ["agentmesh", host.id, anchorGoalStateRpc.name, goalId] });
    },
    onError: err => {
      toast.error(errorMessage(err, "Could not cancel goal."));
    },
  });

  const removeWorkerMutation = useMutation({
    mutationFn: (peerId: string) => removeWorker({ peerId }),
    onMutate: peerId => setRemovingPeerId(peerId),
    onSuccess: () => {
      toast.show("Worker removed", { variant: "success" });
      if (live.anchorReady && isCockpitRole) void workersQuery.refetch();
    },
    onError: err => {
      toast.error(errorMessage(err, "Could not remove worker."));
    },
    onSettled: () => setRemovingPeerId(undefined),
  });

  function inspectEvidence(goalId: string, digest: string) {
    if (!live.anchorReady || !isCockpitRole) return;
    const reqId = ++evidenceReqIdRef.current;
    setEvidenceState({ target: { goalId, digest }, loading: true });
    void readEvidence({ goalId, digest }).then(
      data => {
        if (evidenceReqIdRef.current !== reqId) return;
        if (data.goalId !== goalId || data.digest !== digest) {
          setEvidenceState({
            target: { goalId, digest },
            loading: false,
            error: "Evidence payload mismatch: response goalId or digest did not match selection.",
          });
          return;
        }
        setEvidenceState({ target: { goalId, digest }, loading: false, data });
      },
      err => {
        if (evidenceReqIdRef.current !== reqId) return;
        setEvidenceState({
          target: { goalId, digest },
          loading: false,
          error: errorMessage(err, "Evidence cannot be loaded."),
        });
      },
    );
  }

  function handleCancelGoal(goalId: string) {
    if (mutatingLocked || cancelGoalMutation.isPending) return;
    cancelGoalMutation.mutate(goalId);
  }

  function handleRemoveWorker(peerId: string) {
    if (mutatingLocked || removeWorkerMutation.isPending) return;
    removeWorkerMutation.mutate(peerId);
  }

  const activeGoals = live.goals.filter(g => g.status === "active" || g.status === "escalated").length;
  const counts = live.goals.reduce(
    (acc, goal) => {
      acc.pending += goal.taskCounts.pending;
      acc.leased += goal.taskCounts.leased;
      acc.verifying += goal.taskCounts.verifying;
      acc.repairing += goal.taskCounts.repairing;
      return acc;
    },
    { pending: 0, leased: 0, verifying: 0, repairing: 0 },
  );

  const expiredCount = live.recentFailovers.filter(f => f.status === "lease_expired").length;
  const fencedCount = live.recentFailovers.filter(f => f.status === "fenced").length;
  const latestFailover = live.recentFailovers[0];

  const anchorKpiTone: Tone = live.disconnected || live.anchorStatus === "unreachable"
    ? "danger"
    : live.anchorStatus === "ready"
      ? "success"
      : live.anchorStatus === "disabled" || live.anchorStatus === "unconfigured"
        ? "warning"
        : "accent";

  const escalationKpiTone: Tone = live.openEscalations.some(e => e.kind === "class_b_approval" || e.kind === "policy_conflict")
    ? "danger"
    : live.openEscalations.length > 0
      ? "warning"
      : "success";

  const showOnboarding = !live.disconnected &&
    (live.anchorStatus === "disabled" || live.anchorStatus === "unconfigured");

  const nodeNetwork = live.nodeNetwork;
  const showNodeNetworkBanner = nodeNetwork?.status === "degraded" || nodeNetwork?.status === "detached";
  const isDetached = nodeNetwork?.status === "detached";
  const networkTone: Tone = isDetached ? "danger" : "warning";

  return (
    <View style={{ gap: 14 }}>
      {(live.disconnected || live.anchorStatus === "unreachable") && (
        <StaleLockBanner
          theme={theme}
          lastConfirmed={live.lastConfirmed}
          detail={live.anchorStatus === "unreachable"
            ? "Delivery Anchor is unreachable. Goal submission, escalation approvals and worker fleet actions are locked."
            : "Anchor subscription disconnected. Operator controls are locked until reconnection is verified."}
        />
      )}

      {showNodeNetworkBanner && nodeNetwork && (
        <AccentCard theme={theme} tone={networkTone}>
          <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
            <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 8, flexShrink: 1 }}>
              <StatusPill
                theme={theme}
                label={isDetached ? "Router Detached" : "Network Drift"}
                tone={networkTone}
                dot
              />
              <Text accessibilityRole="header" style={{ ...styles.heading, flexShrink: 1 }}>
                {isDetached ? "Local node detached from mesh router" : "Local node address drift detected"}
              </Text>
            </View>
            <PulseButton
              theme={theme}
              compact
              icon="Settings"
              label="Open Diagnostics"
              onPress={openSettings}
            />
          </View>
          <Text style={styles.body}>{nodeNetwork.summary}</Text>
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
            <StatusPill
              theme={theme}
              label={`Concrete listeners ${nodeNetwork.concreteListenCount}`}
              tone={nodeNetwork.concreteListenCount > 0 ? "warning" : "neutral"}
              mono
            />
            <StatusPill
              theme={theme}
              label={`Stale announced ${nodeNetwork.staleAnnouncedCount}`}
              tone={nodeNetwork.staleAnnouncedCount > 0 ? "warning" : "neutral"}
              mono
            />
            <StatusPill
              theme={theme}
              label={`Stale directory ${nodeNetwork.staleDirectoryCount}`}
              tone={nodeNetwork.staleDirectoryCount > 0 ? "warning" : "neutral"}
              mono
            />
            <StatusPill
              theme={theme}
              label={`Routers ${nodeNetwork.attachedRouterCount}`}
              tone={nodeNetwork.attachedRouterCount === 0 ? "danger" : "neutral"}
              mono
            />
            <StatusPill
              theme={theme}
              label={nodeNetwork.hasRelayCircuit ? "Relay active" : "No relay"}
              tone={nodeNetwork.hasRelayCircuit ? "accent" : "neutral"}
              mono
            />
          </View>
        </AccentCard>
      )}

      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 10 }}>
        <KpiTile
          theme={theme}
          compact={layout.compact}
          label="Anchor Status"
          value={live.disconnected ? "DISCONNECTED" : live.anchorStatus.toUpperCase()}
          note={`Role: ${roleLabel}${mutatingLocked ? " · Controls locked" : ""}`}
          tone={anchorKpiTone}
        />
        <KpiTile
          theme={theme}
          compact={layout.compact}
          label="Active Goals"
          value={String(activeGoals)}
          note={isCockpitRole
            ? `${counts.pending} pending · ${counts.leased} leased · ${counts.verifying} verifying · ${counts.repairing} repairing`
            : isWorkerRole
              ? `${live.activeWorkerAttempts.length} active attempts · ${live.activeVerifications.length} verifications`
              : "Waiting for Anchor role confirmation…"}
          tone={activeGoals > 0 ? "accent" : "neutral"}
        />
        <KpiTile
          theme={theme}
          compact={layout.compact}
          label="Open Exceptions"
          value={String(live.openEscalations.length)}
          note={live.openEscalations.length > 0
            ? "Human attention needed for open escalations"
            : "Autonomous exception queue clear"}
          tone={escalationKpiTone}
        />
        <KpiTile
          theme={theme}
          compact={layout.compact}
          label="Auto-Failovers"
          value={String(live.recentFailovers.length)}
          note={latestFailover
            ? `${expiredCount} lease_expired · ${fencedCount} fenced · latest ${latestFailover.workerPeerId} (E${latestFailover.epoch})`
            : "No recent lease expirations or fencing events"}
          tone={live.recentFailovers.length > 0 ? "warning" : "neutral"}
        />
      </View>

      {showOnboarding && (
        <AccentCard theme={theme} tone="warning">
          <Text accessibilityRole="header" style={styles.section}>
            {live.anchorStatus === "disabled" ? "Delivery Anchor is disabled" : "Configure Delivery Anchor"}
          </Text>
          <Text style={styles.body}>
            {live.anchorStatus === "disabled"
              ? "Enable Delivery Anchor in Agent Mesh settings to coordinate autonomous goals, verification, and exception approvals."
              : "Delivery Anchor is enabled but missing a valid Anchor Peer ID or 59-character Ed25519 public key."}
          </Text>
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
            <PulseButton
              theme={theme}
              primary
              label="Open Anchor Settings"
              icon="Settings"
              onPress={openSettings}
            />
          </View>
        </AccentCard>
      )}

      {!live.disconnected && live.role === undefined && (
        <AccentCard theme={theme} tone="accent">
          <Text accessibilityRole="header" style={styles.heading}>Connecting to Delivery Anchor…</Text>
          <Text style={styles.muted}>
            Waiting for live Anchor role and state snapshot. Operator controls remain locked until ready.
          </Text>
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
            <PulseButton theme={theme} compact label="Open Anchor Settings" icon="Settings" onPress={openSettings} />
          </View>
        </AccentCard>
      )}

      {isWorkerRole && live.anchorStatus === "ready" && (
        <View style={{ gap: 12 }}>
          <AccentCard theme={theme} tone="accent">
            <View style={{ flexDirection: "row", flexWrap: "wrap", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
              <View style={{ gap: 4, flexShrink: 1 }}>
                <Text accessibilityRole="header" style={styles.heading}>Worker Node Mode (Read-Only)</Text>
                <Text style={styles.muted}>
                  This host is running in worker role. Switch to cockpit role in Delivery Anchor settings to submit goals, resolve escalations, or manage the worker fleet.
                </Text>
              </View>
              <PulseButton theme={theme} compact label="Open Anchor Settings" icon="Settings" onPress={openSettings} />
            </View>
          </AccentCard>

          <SectionHeader theme={theme} title="Local Active Worker Attempts" count={live.activeWorkerAttempts.length} />
          {live.activeWorkerAttempts.length === 0 ? (
            <Text style={styles.muted}>No active execution attempts leased to this worker.</Text>
          ) : (
            live.activeWorkerAttempts.map(attempt => (
              <AccentCard key={attempt.attemptId} theme={theme} tone="accent">
                <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 6 }}>
                  <StatusPill theme={theme} label={`Epoch ${attempt.epoch}`} tone="accent" mono />
                  <StatusPill theme={theme} label={`Head ${shortSha(attempt.lastPushedHeadSha)}`} tone="neutral" mono />
                  <StatusPill theme={theme} label={`Lease exp ${formatTime(attempt.leaseExpiresAt)}`} tone="neutral" mono />
                </View>
                <Text selectable style={styles.mono}>
                  Attempt {shortSha(attempt.attemptId)} · Goal {shortSha(attempt.goalId)} · Agent {attempt.agentId}
                </Text>
              </AccentCard>
            ))
          )}

          <SectionHeader theme={theme} title="Local Active Verifications" count={live.activeVerifications.length} />
          {live.activeVerifications.length === 0 ? (
            <Text style={styles.muted}>No active independent verification attempts running on this worker.</Text>
          ) : (
            live.activeVerifications.map(item => {
              const ind = independenceMeta(item.independence);
              return (
                <AccentCard key={item.attemptId} theme={theme} tone={ind.tone}>
                  <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 6 }}>
                    <StatusPill theme={theme} label={ind.label} tone={ind.tone} />
                    <StatusPill theme={theme} label={`Epoch ${item.epoch}`} tone="neutral" mono />
                    <StatusPill theme={theme} label={`Candidate ${shortSha(item.candidateHeadSha)}`} tone="neutral" mono />
                  </View>
                  <Text selectable style={styles.mono}>
                    Verification {shortSha(item.attemptId)} · Goal {shortSha(item.goalId)} · Lease exp {formatTime(item.leaseExpiresAt)}
                  </Text>
                </AccentCard>
              );
            })
          )}
        </View>
      )}

      {isCockpitRole && !showOnboarding && (
        <View style={{ gap: 14 }}>
          <View style={{ flexDirection: "row", flexWrap: "wrap", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
            <Text accessibilityRole="header" style={styles.section}>Delivery Cockpit</Text>
            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
              <PulseButton
                theme={theme}
                compact
                label="Anchor Settings"
                icon="Settings"
                onPress={openSettings}
              />
              <PulseButton
                theme={theme}
                compact
                primary
                icon="Plus"
                label="Submit Goal"
                disabled={mutatingLocked}
                onPress={() => {
                  if (mutatingLocked) return;
                  setSubmitOpen(true);
                }}
              />
            </View>
          </View>

          {live.recentFailovers.length > 0 && (
            <AccentCard theme={theme} tone="warning">
              <Text style={styles.heading}>Recent Auto-Failovers ({live.recentFailovers.length})</Text>
              {live.recentFailovers.slice(0, 6).map(item => (
                <View key={item.attemptId} style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 6 }}>
                  <StatusPill
                    theme={theme}
                    label={item.status}
                    tone={item.status === "lease_expired" ? "warning" : "danger"}
                    mono
                  />
                  <Text selectable style={styles.mono}>
                    {item.workerPeerId} · Epoch {item.epoch} · Goal {shortSha(item.goalId)} · {formatTime(item.lastHeartbeatAt)}
                  </Text>
                </View>
              ))}
            </AccentCard>
          )}

          <ExceptionInbox
            theme={theme}
            escalations={live.openEscalations}
            selectedGoalId={selectedGoalId}
            goalState={goalStateQuery.data}
            highlightedEscalationId={initialEscalationId}
            mutatingLocked={mutatingLocked}
            onSelectGoal={setManualGoalId}
            onInspectEvidence={inspectEvidence}
            onResolved={goalId => {
              void qc.invalidateQueries({ queryKey: ["agentmesh", host.id, anchorGoalStateRpc.name, goalId] });
            }}
          />

          <SectionHeader theme={theme} title="Goals" count={live.goals.length} />
          {live.goals.length === 0 ? (
            <AccentCard theme={theme}>
              <Text style={styles.muted}>
                No Anchor goals recorded yet. Submit a goal to start autonomous execution and verification.
              </Text>
            </AccentCard>
          ) : (
            <View style={{ gap: 8 }}>
              {live.goals.map(goal => {
                const selected = goal.goalId === selectedGoalId;
                const tone = goalTone(goal.status);
                const tc = goal.taskCounts;
                return (
                  <Pressable
                    key={goal.goalId}
                    accessibilityRole="button"
                    accessibilityLabel={`Select Goal ${goal.repoId} ${shortSha(goal.goalId)}`}
                    accessibilityState={{ selected }}
                    onPress={() => setManualGoalId(goal.goalId)}
                  >
                    <AccentCard theme={theme} tone={tone} selected={selected}>
                      <View style={{ flexDirection: "row", flexWrap: "wrap", justifyContent: "space-between", alignItems: "center", gap: 6 }}>
                        <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 6 }}>
                          <StatusPill theme={theme} label={goal.status.toUpperCase()} tone={tone} dot mono />
                          <StatusPill theme={theme} label={goal.repoId} tone="neutral" mono />
                          {goal.openEscalationCount > 0 && (
                            <StatusPill
                              theme={theme}
                              label={`${goal.openEscalationCount} open escalation${goal.openEscalationCount === 1 ? "" : "s"}`}
                              tone="warning"
                              mono
                            />
                          )}
                        </View>
                        <Text style={styles.monoMuted}>{shortSha(goal.goalId)}</Text>
                      </View>
                      <Text style={styles.heading}>{goal.objectivePreview || "(no objective summary)"}</Text>
                      <Text style={styles.muted}>
                        Tasks: {tc.completed} completed · {tc.leased + tc.verifying + tc.repairing} active · {tc.pending} pending · {tc.escalated} escalated · {tc.failed} failed
                      </Text>
                    </AccentCard>
                  </Pressable>
                );
              })}
            </View>
          )}

          {selectedGoalId && (
            <GoalInspector
              theme={theme}
              goalState={goalStateQuery.data}
              loading={goalStateQuery.isLoading}
              error={goalStateQuery.isError ? errorMessage(goalStateQuery.error, "Failed to read goal state.") : undefined}
              mutatingLocked={mutatingLocked}
              canceling={cancelGoalMutation.isPending}
              onCancelGoal={handleCancelGoal}
              onInspectEvidence={inspectEvidence}
            />
          )}

          {(live.anchorReady || Boolean(workersQuery.data)) && (
            <WorkerFleetPanel
              theme={theme}
              workers={workersQuery.data?.workers ?? []}
              removals={workersQuery.data?.removals ?? []}
              loading={workersQuery.isFetching}
              error={workersQuery.isError ? errorMessage(workersQuery.error, "Failed to list Anchor workers.") : undefined}
              mutatingLocked={mutatingLocked}
              refreshDisabled={!live.anchorReady || !isCockpitRole}
              removingPeerId={removingPeerId}
              onRefresh={() => {
                if (!live.anchorReady || !isCockpitRole) return;
                void workersQuery.refetch();
              }}
              onRegister={() => {
                if (mutatingLocked) return;
                setWorkerSheet({ open: true, mode: "register" });
              }}
              onRemove={handleRemoveWorker}
              onReadmit={peerId => {
                if (mutatingLocked) return;
                setWorkerSheet({ open: true, mode: "readmit", peerId });
              }}
            />
          )}
        </View>
      )}

      <SubmitGoalSheet
        open={submitOpen}
        onClose={() => setSubmitOpen(false)}
        theme={theme}
        mutatingLocked={mutatingLocked}
        onSubmitted={goalId => setManualGoalId(goalId)}
      />

      <EvidenceSheet
        open={Boolean(evidenceState.target)}
        target={evidenceState.target}
        loading={evidenceState.loading}
        data={evidenceState.data}
        error={evidenceState.error}
        onClose={() => {
          evidenceReqIdRef.current++;
          setEvidenceState({ loading: false });
        }}
        theme={theme}
      />

      <WorkerActionSheet
        open={workerSheet.open}
        mode={workerSheet.mode}
        initialPeerId={workerSheet.peerId}
        onClose={() => setWorkerSheet(prev => ({ ...prev, open: false }))}
        theme={theme}
        mutatingLocked={mutatingLocked}
        onSuccess={() => {
          if (live.anchorReady && isCockpitRole) void workersQuery.refetch();
        }}
      />
    </View>
  );
}
