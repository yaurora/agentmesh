import { Text, View } from "react-native";
import type { AnchorWorkerRecord, AnchorWorkerRemoval } from "../shared/anchor";
import { AccentCard, MicroLabel, PulseButton, StatusPill, type Theme } from "./pulse";
import {
  EvidenceButtonRow,
  SectionHeader,
  attemptTone,
  formatTime,
  goalTone,
  independenceMeta,
  shortSha,
  taskTone,
  textStyles,
  type GoalStateData,
} from "./cockpit-shared";

export function GoalInspector({
  theme,
  goalState,
  observedAt,
  workers,
  route,
  loading,
  error,
  mutatingLocked,
  canceling,
  onCancelGoal,
  onInspectEvidence,
}: {
  theme: Theme;
  goalState?: GoalStateData;
  observedAt: number;
  workers?: AnchorWorkerRecord[] | undefined;
  route?: string | undefined;
  loading: boolean;
  error?: string;
  mutatingLocked: boolean;
  canceling: boolean;
  onCancelGoal: (goalId: string) => void;
  onInspectEvidence: (goalId: string, digest: string) => void;
}) {
  const styles = textStyles(theme);

  if (loading && !goalState) {
    return (
      <AccentCard theme={theme} tone="accent">
        <Text style={styles.muted}>Loading autonomous trajectory from Anchor…</Text>
      </AccentCard>
    );
  }
  if (error) {
    return (
      <AccentCard theme={theme} tone="danger">
        <Text style={styles.heading}>Could not load goal details</Text>
        <Text style={styles.error}>{error}</Text>
      </AccentCard>
    );
  }
  if (!goalState) {
    return (
      <AccentCard theme={theme}>
        <Text style={styles.muted}>Select a goal above to inspect tasks, attempts and verdicts.</Text>
      </AccentCard>
    );
  }

  const { goal, tasks, attempts, verdicts, recovery } = goalState;
  const terminal = !["active", "escalated"].includes(goal.status);

  return (
    <View style={{ gap: 12 }}>
      <AccentCard theme={theme} tone={goalTone(goal.status)}>
        <View style={{ flexDirection: "row", flexWrap: "wrap", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
          <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 6 }}>
            <StatusPill theme={theme} label={goal.status.toUpperCase()} tone={goalTone(goal.status)} dot mono />
            <StatusPill theme={theme} label={goal.repoId} tone="neutral" mono />
            <StatusPill theme={theme} label={`Base ${shortSha(goal.baseCommit)}`} tone="neutral" mono />
          </View>
          <PulseButton
            theme={theme}
            compact
            danger
            label={canceling ? "Canceling…" : "Cancel Goal"}
            disabled={mutatingLocked || canceling || terminal}
            onPress={() => onCancelGoal(goal.goalId)}
          />
        </View>

        <Text selectable style={styles.heading}>{goal.objective}</Text>
        <Text selectable style={styles.monoMuted}>Goal ID: {goal.goalId}</Text>
        {goal.operatorGuidance && (
          <Text style={styles.warning}>Operator guidance: {goal.operatorGuidance}</Text>
        )}

        {goal.acceptanceCriteria.length > 0 && (
          <View style={{ gap: 4 }}>
            <MicroLabel theme={theme}>ACCEPTANCE CRITERIA</MicroLabel>
            {goal.acceptanceCriteria.map((item, idx) => (
              <Text key={idx} style={styles.muted}>{idx + 1}. {item}</Text>
            ))}
          </View>
        )}

        <View style={{ gap: 4 }}>
          <MicroLabel theme={theme}>GUARDRAILS & VERIFICATION</MicroLabel>
          <Text style={styles.muted}>
            Max attempts: {goal.guardrails.maxAttempts} · Max repair rounds: {goal.guardrails.maxRepairRounds} · Lease TTL: {Math.round(goal.guardrails.leaseTtlMs / 1000)}s · Classes: {goal.guardrails.allowedEffectClasses.join(", ")}
          </Text>
          {goal.verification && (
            <Text style={styles.muted}>
              Verification: {goal.verification.mode} · {goal.verification.independence} · {goal.verification.executor} · Human review: {goal.verification.requireHumanResultReview ? "required" : "auto"} · Checks: {goal.verification.checks.length}
            </Text>
          )}
        </View>
      </AccentCard>

      <SectionHeader theme={theme} title="Tasks" count={tasks.length} />
      {tasks.length === 0 ? (
        <Text style={styles.muted}>No planned tasks on this goal yet.</Text>
      ) : (
        tasks.map(task => {
          const repairRound = task.repairRound ?? 0;
          const current = attempts.find(a => a.attemptId === task.activeAttemptId);
          const alternative = workers?.some(w => w.fresh && w.peerId !== current?.workerPeerId &&
            (!task.requirements.pinnedPeerId || w.peerId === task.requirements.pinnedPeerId));
          const active = !["failed", "completed", "canceled"].includes(task.state);
          const taskRecovery = recovery?.taskId === task.taskId ? recovery : undefined;
          const checkpointRecoverable = Boolean(task.latestMilestone) && taskRecovery?.checkpoint === "recoverable";
          return (
            <AccentCard key={task.taskId} theme={theme} tone={taskTone(task.state)}>
              <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 6 }}>
                <StatusPill theme={theme} label={task.state.toUpperCase()} tone={taskTone(task.state)} dot mono />
                <StatusPill theme={theme} label={`Epoch ${task.currentEpoch}`} tone="neutral" mono />
                <StatusPill
                  theme={theme}
                  label={`Repair round ${repairRound} / ${goal.guardrails.maxRepairRounds}`}
                  tone={repairRound > 0 ? "warning" : "neutral"}
                  mono
                />
                <StatusPill
                  theme={theme}
                  label={`Class ${task.effectClass}`}
                  tone={task.effectClass === "B" ? "danger" : "neutral"}
                  mono
                />
              </View>

              <Text selectable style={styles.monoMuted}>Task ID: {task.taskId}</Text>
              <Text selectable style={styles.muted}>
                Write scope: {task.writeScope.length ? task.writeScope.join(", ") : "(none)"}
              </Text>
              {task.operatorGuidance && (
                <Text style={styles.warning}>Operator guidance: {task.operatorGuidance}</Text>
              )}

              {active && (
                <View style={{ gap: 4 }}>
                  <Text style={styles.muted}>Anchor snapshot · {formatTime(observedAt)}{mutatingLocked ? " · Last confirmed" : ""}</Text>
                  {task.effectClass === "B" ? (
                    <Text style={styles.warning}>External action · Reconcile the original outcome before retrying.</Text>
                  ) : taskRecovery && mutatingLocked ? (
                    <>
                      <Text style={styles.warning}>Last confirmed snapshot only · Reconnect to reverify recovery authority and checkpoint.</Text>
                      <Text style={styles.muted}>Check the execution route. Keep the original task until its lease is reconciled.</Text>
                    </>
                  ) : taskRecovery ? (
                    <>
                      <Text style={styles.muted}>Raft majority confirmed · Route and eligible executor still required</Text>
                      <Text style={styles.muted}>{checkpointRecoverable
                        ? "Saved on Anchor · Independent restore confirmed"
                        : task.latestMilestone
                          ? "Saved on Anchor · Independent restore unconfirmed"
                          : "No saved milestone · Work since launch is at risk"}</Text>
                      <Text style={styles.muted}>{route === "detached" || route === "degraded"
                        ? "Check the execution route. Keep the original task until its lease is reconciled."
                        : alternative === false ? "No fresh alternate worker for this placement. Bring an eligible worker online."
                        : "Keep the Anchor reachable. An eligible replacement and backup route must be verified."}</Text>
                    </>
                  ) : (
                    <>
                      <Text style={styles.warning}>Whole-host takeover blocked · No movable authority confirmed</Text>
                      <Text style={styles.muted}>{task.latestMilestone
                        ? "Saved on Anchor · Independent restore unconfirmed"
                        : "No saved milestone · Work since launch is at risk"}</Text>
                      <Text style={styles.muted}>{mutatingLocked || route === "detached" || route === "degraded"
                        ? "Check the execution route. Keep the original task until its lease is reconciled."
                        : alternative === false ? "No fresh alternate worker for this placement. Bring an eligible worker online."
                        : "Keep the Anchor reachable. An eligible replacement and backup route must be verified."}</Text>
                    </>
                  )}
                </View>
              )}
              {task.latestMilestone && (
                <View style={{ gap: 2 }}>
                  <Text selectable style={styles.mono}>
                    Milestone #{task.latestMilestone.seq} (Epoch {task.latestMilestone.epoch}) · Head {shortSha(task.latestMilestone.headSha)}
                  </Text>
                  {task.latestMilestone.checksSummary && (
                    <Text style={styles.muted}>Checks: {task.latestMilestone.checksSummary}</Text>
                  )}
                  {task.latestMilestone.nextStep && (
                    <Text style={styles.muted}>Next step: {task.latestMilestone.nextStep}</Text>
                  )}
                </View>
              )}

              {(task.candidateHeadSha || task.acceptedHeadSha) && (
                <Text selectable style={styles.monoMuted}>
                  {task.candidateHeadSha ? `Candidate ${shortSha(task.candidateHeadSha)}` : ""}
                  {task.candidateHeadSha && task.acceptedHeadSha ? " · " : ""}
                  {task.acceptedHeadSha ? `Accepted ${shortSha(task.acceptedHeadSha)}` : ""}
                </Text>
              )}

              {task.lastVerificationFailure && (
                <AccentCard theme={theme} tone="warning">
                  <Text style={styles.heading}>
                    Last verification failure (Round {task.lastVerificationFailure.repairRound} · Head {shortSha(task.lastVerificationFailure.failedHeadSha)})
                  </Text>
                  <Text style={styles.muted}>{task.lastVerificationFailure.summary}</Text>
                  {task.lastVerificationFailure.failedCheckIds.length > 0 && (
                    <Text style={styles.monoMuted}>
                      Failed checks: {task.lastVerificationFailure.failedCheckIds.join(", ")}
                    </Text>
                  )}
                  {task.lastVerificationFailure.repairHint && (
                    <Text style={styles.warning}>Repair hint: {task.lastVerificationFailure.repairHint}</Text>
                  )}
                  <EvidenceButtonRow
                    theme={theme}
                    goalId={goal.goalId}
                    refs={task.lastVerificationFailure.evidenceRefs}
                    onInspectEvidence={onInspectEvidence}
                  />
                </AccentCard>
              )}
            </AccentCard>
          );
        })
      )}

      <SectionHeader theme={theme} title="Attempts" count={attempts.length} />
      {attempts.length === 0 ? (
        <Text style={styles.muted}>No leased attempts recorded yet.</Text>
      ) : (
        attempts.map(attempt => {
          const isVerification = attempt.role === "verification";
          const isFailover = attempt.status === "lease_expired" || attempt.status === "fenced";
          const ind = attempt.independence ? independenceMeta(attempt.independence) : undefined;
          return (
            <AccentCard key={attempt.attemptId} theme={theme} tone={attemptTone(attempt.status)}>
              <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 6 }}>
                <StatusPill
                  theme={theme}
                  label={isVerification ? "Verification" : "Execution"}
                  tone={isVerification ? "accent" : "neutral"}
                />
                <StatusPill theme={theme} label={attempt.status} tone={attemptTone(attempt.status)} dot mono />
                <StatusPill theme={theme} label={`Epoch ${attempt.epoch}`} tone="neutral" mono />
                {isFailover && (
                  <StatusPill
                    theme={theme}
                    label={attempt.status === "lease_expired" ? "Auto-failover · Lease expired" : "Auto-failover · Fenced"}
                    tone={attempt.status === "lease_expired" ? "warning" : "danger"}
                  />
                )}
                {ind && <StatusPill theme={theme} label={ind.label} tone={ind.tone} />}
              </View>
              <Text selectable style={styles.mono}>
                Worker: {attempt.workerPeerId} · Attempt {shortSha(attempt.attemptId)}
              </Text>
              <Text selectable style={styles.monoMuted}>
                Head: {shortSha(attempt.latestHeadSha)} · Milestones: {attempt.milestoneSeq} · Heartbeat: {formatTime(attempt.lastHeartbeatAt)}
              </Text>
              {attempt.evidenceRefs && attempt.evidenceRefs.length > 0 && (
                <EvidenceButtonRow
                  theme={theme}
                  goalId={goal.goalId}
                  refs={attempt.evidenceRefs}
                  onInspectEvidence={onInspectEvidence}
                />
              )}
            </AccentCard>
          );
        })
      )}

      <SectionHeader theme={theme} title="Verification Verdicts" count={verdicts.length} />
      {verdicts.length === 0 ? (
        <Text style={styles.muted}>No verification verdicts submitted yet.</Text>
      ) : (
        verdicts.map(verdict => {
          const ind = independenceMeta(verdict.independence);
          return (
            <AccentCard key={verdict.verdictId} theme={theme} tone={verdict.passed ? "success" : "danger"}>
              <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 6 }}>
                <StatusPill
                  theme={theme}
                  label={verdict.passed ? "PASSED" : "FAILED"}
                  tone={verdict.passed ? "success" : "danger"}
                  dot
                  mono
                />
                <StatusPill theme={theme} label={ind.label} tone={ind.tone} />
                <StatusPill theme={theme} label={`Repair round ${verdict.repairRound}`} tone="neutral" mono />
                <StatusPill theme={theme} label={`Epoch ${verdict.epoch}`} tone="neutral" mono />
              </View>
              <Text selectable style={styles.mono}>
                Verifier {verdict.verifierPeerId} · Candidate {shortSha(verdict.candidateHeadSha)}
              </Text>
              <Text style={styles.body}>{verdict.summary}</Text>
              {verdict.repairHint && (
                <Text style={styles.warning}>Repair hint: {verdict.repairHint}</Text>
              )}

              {verdict.checks.map(check => (
                <View
                  key={check.id}
                  style={{
                    padding: 8,
                    borderRadius: 8,
                    borderWidth: 1,
                    borderColor: theme.colors.border,
                    backgroundColor: theme.colors.surface0,
                    gap: 4,
                  }}
                >
                  <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 6 }}>
                    <StatusPill
                      theme={theme}
                      label={check.status.toUpperCase()}
                      tone={check.status === "passed" ? "success" : "danger"}
                      mono
                    />
                    <Text style={styles.heading}>{check.label} ({check.id})</Text>
                    {check.exitCode !== undefined && (
                      <StatusPill theme={theme} label={`exit ${check.exitCode}`} tone="neutral" mono />
                    )}
                  </View>
                  <Text style={styles.muted}>{check.summary}</Text>
                  {check.evidenceRef && (
                    <EvidenceButtonRow
                      theme={theme}
                      goalId={verdict.goalId}
                      refs={[check.evidenceRef]}
                      onInspectEvidence={onInspectEvidence}
                    />
                  )}
                </View>
              ))}

              <EvidenceButtonRow
                theme={theme}
                goalId={verdict.goalId}
                refs={verdict.evidenceRefs}
                onInspectEvidence={onInspectEvidence}
              />
            </AccentCard>
          );
        })
      )}
    </View>
  );
}

export function WorkerFleetPanel({
  theme,
  workers,
  removals,
  loading,
  error,
  mutatingLocked,
  refreshDisabled,
  removingPeerId,
  onRefresh,
  onRegister,
  onRemove,
  onReadmit,
}: {
  theme: Theme;
  workers: AnchorWorkerRecord[];
  removals: AnchorWorkerRemoval[];
  loading: boolean;
  error?: string;
  mutatingLocked: boolean;
  refreshDisabled?: boolean;
  removingPeerId?: string;
  onRefresh: () => void;
  onRegister: () => void;
  onRemove: (peerId: string) => void;
  onReadmit: (peerId: string) => void;
}) {
  const styles = textStyles(theme);
  const refreshLocked = Boolean(refreshDisabled ?? mutatingLocked) || loading;

  return (
    <View style={{ gap: 10 }}>
      <SectionHeader
        theme={theme}
        title="Worker Fleet"
        count={workers.length}
        right={
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
            <PulseButton
              theme={theme}
              compact
              label={loading ? "Refreshing…" : "Refresh Workers"}
              disabled={refreshLocked}
              onPress={() => {
                if (refreshLocked) return;
                onRefresh();
              }}
            />
            <PulseButton
              theme={theme}
              compact
              primary
              icon="Plus"
              label="Register Worker"
              disabled={mutatingLocked}
              onPress={onRegister}
            />
          </View>
        }
      />

      {error && (
        <AccentCard theme={theme} tone="danger">
          <Text style={styles.error}>{error}</Text>
        </AccentCard>
      )}

      {!error && workers.length === 0 && (
        <Text style={styles.muted}>No workers registered with this Delivery Anchor yet.</Text>
      )}

      {workers.map(worker => {
        const providerNames = worker.manifest.providers
          .map(p => `${p.id}${p.ready ? "" : " (unready)"}`)
          .join(", ");
        return (
          <AccentCard key={worker.peerId} theme={theme} tone={worker.fresh ? "success" : "warning"}>
            <View style={{ flexDirection: "row", flexWrap: "wrap", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
              <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 6 }}>
                <Text selectable style={styles.mono}>{worker.peerId}</Text>
                <StatusPill
                  theme={theme}
                  label={worker.fresh ? "Fresh" : "Stale"}
                  tone={worker.fresh ? "success" : "warning"}
                  dot
                  mono
                />
                <StatusPill theme={theme} label={`${worker.manifest.os}/${worker.manifest.arch}`} tone="neutral" mono />
                <StatusPill
                  theme={theme}
                  label={`Load ${worker.manifest.load.active}/${worker.manifest.load.max}`}
                  tone="accent"
                  mono
                />
              </View>
              <PulseButton
                theme={theme}
                compact
                danger
                label={removingPeerId === worker.peerId ? "Removing…" : "Remove"}
                disabled={mutatingLocked || removingPeerId === worker.peerId}
                onPress={() => onRemove(worker.peerId)}
              />
            </View>
            <Text style={styles.muted}>
              Providers: {providerNames || "none"} · Heartbeat: {formatTime(worker.lastHeartbeatAt)}
            </Text>
          </AccentCard>
        );
      })}

      {removals.length > 0 && (
        <View style={{ gap: 8 }}>
          <MicroLabel theme={theme} tone="danger">REMOVED WORKERS</MicroLabel>
          {removals.map(removal => (
            <AccentCard key={removal.peerId} theme={theme} tone="danger">
              <View style={{ flexDirection: "row", flexWrap: "wrap", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
                <View style={{ gap: 2, flexShrink: 1 }}>
                  <Text selectable style={styles.mono}>{removal.peerId}</Text>
                  <Text style={styles.muted}>
                    Removed by {removal.by} at {formatTime(removal.removedAt)}
                  </Text>
                </View>
                <PulseButton
                  theme={theme}
                  compact
                  label="Readmit"
                  disabled={mutatingLocked}
                  onPress={() => onReadmit(removal.peerId)}
                />
              </View>
            </AccentCard>
          ))}
        </View>
      )}
    </View>
  );
}
