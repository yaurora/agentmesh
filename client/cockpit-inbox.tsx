import { useEffect, useState } from "react";
import { Text, View } from "react-native";
import { useRpc } from "@getpaseo/plugin/client";
import { useToast } from "@getpaseo/plugin/client/ui";
import {
  anchorResolveEscalationRpc,
  type AnchorEscalationRecord,
  type AnchorGoalRecord,
  type AnchorTaskRecord,
  type VerificationVerdict,
} from "../shared/anchor";
import { AccentCard, PulseButton, StatusPill, type Theme } from "./pulse";
import {
  COMMIT_RE,
  CockpitInput,
  EvidenceButtonRow,
  SHA256_RE,
  SectionHeader,
  errorMessage,
  escalationTitle,
  escalationTone,
  formatTime,
  independenceMeta,
  parseIntStrict,
  shortSha,
  textStyles,
  type GoalStateData,
} from "./cockpit-shared";

function EscalationCard({
  theme,
  escalation,
  goal,
  task,
  verdict,
  selectedGoalId,
  highlighted,
  mutatingLocked,
  onSelectGoal,
  onInspectEvidence,
  onResolved,
}: {
  theme: Theme;
  escalation: AnchorEscalationRecord;
  goal?: AnchorGoalRecord;
  task?: AnchorTaskRecord;
  verdict?: VerificationVerdict;
  selectedGoalId?: string;
  highlighted: boolean;
  mutatingLocked: boolean;
  onSelectGoal: (goalId: string) => void;
  onInspectEvidence: (goalId: string, digest: string) => void;
  onResolved: (goalId: string) => void;
}) {
  const resolveEscalation = useRpc(anchorResolveEscalationRpc);
  const toast = useToast();
  const styles = textStyles(theme);

  const [approvedSha, setApprovedSha] = useState(task?.acceptedHeadSha ?? "");
  const [shaTouched, setShaTouched] = useState(false);
  const [actionDigest, setActionDigest] = useState("");
  const [note, setNote] = useState("");
  const [budgetText, setBudgetText] = useState("");
  const [budgetTouched, setBudgetTouched] = useState(false);
  const [pending, setPending] = useState(false);
  const [formError, setFormError] = useState("");

  useEffect(() => {
    if (!shaTouched && task?.acceptedHeadSha) {
      setApprovedSha(task.acceptedHeadSha);
    }
  }, [shaTouched, task?.acceptedHeadSha]);

  const repairExhausted = Boolean(
    task?.lastVerificationFailure &&
    task.lastVerificationFailure.repairRound === (task.repairRound ?? 0),
  );
  const currentBudget = goal
    ? (repairExhausted ? goal.guardrails.maxRepairRounds : goal.guardrails.maxAttempts)
    : undefined;
  const maxBudgetCeiling = repairExhausted ? 10 : 20;

  useEffect(() => {
    if (!budgetTouched && currentBudget !== undefined) {
      setBudgetText(String(Math.min(maxBudgetCeiling, currentBudget + 1)));
    }
  }, [budgetTouched, currentBudget, maxBudgetCeiling]);

  const trimmedNote = note.trim();
  const trimmedApprovedSha = approvedSha.trim().toLowerCase();
  const trimmedDigest = actionDigest.trim().toLowerCase();

  const parsedBudget = parseIntStrict(budgetText);
  const budgetValid = currentBudget !== undefined &&
    Number.isInteger(parsedBudget) &&
    parsedBudget > currentBudget &&
    parsedBudget <= maxBudgetCeiling;

  const contextLoaded = goal?.goalId === escalation.goalId;
  const hasTaskContext = contextLoaded && Boolean(task);
  const classBExpectedSha = hasTaskContext ? task?.acceptedHeadSha : undefined;
  const classBShaMatches = Boolean(hasTaskContext && classBExpectedSha) && trimmedApprovedSha === classBExpectedSha;

  const canApproveClassB = !mutatingLocked && !pending &&
    Boolean(hasTaskContext && classBExpectedSha) &&
    COMMIT_RE.test(trimmedApprovedSha) &&
    classBShaMatches &&
    SHA256_RE.test(trimmedDigest);
  const canRetryBudget = !mutatingLocked && !pending && hasTaskContext && Boolean(goal) && budgetValid;
  const canClarify = !mutatingLocked && !pending && Boolean(trimmedNote);
  const canOverridePolicy = !mutatingLocked && !pending && hasTaskContext && task!.effectClass !== "B" && Boolean(trimmedNote);
  const canAcceptResult = !mutatingLocked && !pending && hasTaskContext && Boolean(task?.candidateHeadSha);
  const canRequestChanges = !mutatingLocked && !pending && hasTaskContext && (task!.repairRound ?? 0) < 10 && Boolean(trimmedNote);

  async function submitResolution(input: {
    decision: string;
    approvedHeadSha?: string;
    actionDigest?: string;
    note?: string;
    maxAttempts?: number;
    maxRepairRounds?: number;
  }) {
    if (mutatingLocked || pending) return;
    setFormError("");

    const resolvedApprovedSha = (input.approvedHeadSha ?? trimmedApprovedSha).trim().toLowerCase();
    const resolvedDigest = (input.actionDigest ?? trimmedDigest).trim().toLowerCase();
    const resolvedNote = (input.note ?? trimmedNote).trim();

    let payload: Record<string, unknown>;
    switch (escalation.kind) {
      case "class_b_approval": {
        if (input.decision === "approve") {
          if (!hasTaskContext || !classBExpectedSha || !COMMIT_RE.test(resolvedApprovedSha) ||
              resolvedApprovedSha !== classBExpectedSha || !SHA256_RE.test(resolvedDigest)) {
            setFormError("Load goal task context and enter matching acceptedHeadSha and 64-hex SHA-256 action digest.");
            return;
          }
          payload = {
            escalationId: escalation.escalationId,
            resolution: {
              decision: "approve",
              approvedHeadSha: classBExpectedSha,
              actionDigest: resolvedDigest,
              ...(resolvedNote ? { note: resolvedNote } : {}),
            },
          };
        } else if (input.decision === "reject") {
          payload = {
            escalationId: escalation.escalationId,
            resolution: {
              decision: "reject",
              ...(resolvedNote ? { note: resolvedNote } : {}),
            },
          };
        } else {
          setFormError("Unsupported Class B escalation decision.");
          return;
        }
        break;
      }
      case "budget_exhausted": {
        if (input.decision === "retry") {
          if (!hasTaskContext || !goal || !budgetValid) {
            setFormError("Load goal task context and enter a valid increased budget ceiling before retrying.");
            return;
          }
          payload = {
            escalationId: escalation.escalationId,
            resolution: {
              decision: "retry",
              ...(resolvedNote ? { note: resolvedNote } : {}),
            },
            ...(repairExhausted ? { maxRepairRounds: parsedBudget } : { maxAttempts: parsedBudget }),
          };
        } else if (input.decision === "cancel") {
          payload = {
            escalationId: escalation.escalationId,
            resolution: {
              decision: "cancel",
              ...(resolvedNote ? { note: resolvedNote } : {}),
            },
          };
        } else {
          setFormError("Unsupported budget escalation decision.");
          return;
        }
        break;
      }
      case "business_ambiguity": {
        if (input.decision === "clarify") {
          if (!resolvedNote) {
            setFormError("Clarification note is required.");
            return;
          }
          payload = {
            escalationId: escalation.escalationId,
            resolution: { decision: "clarify", note: resolvedNote },
          };
        } else if (input.decision === "cancel") {
          payload = {
            escalationId: escalation.escalationId,
            resolution: {
              decision: "cancel",
              ...(resolvedNote ? { note: resolvedNote } : {}),
            },
          };
        } else {
          setFormError("Unsupported business ambiguity decision.");
          return;
        }
        break;
      }
      case "policy_conflict": {
        if (input.decision === "override_retry") {
          if (!hasTaskContext || !task || task.effectClass === "B" || !resolvedNote) {
            setFormError("Load Class A task context and enter an override note before retrying.");
            return;
          }
          payload = {
            escalationId: escalation.escalationId,
            resolution: { decision: "override_retry", note: resolvedNote },
          };
        } else if (input.decision === "cancel") {
          payload = {
            escalationId: escalation.escalationId,
            resolution: {
              decision: "cancel",
              ...(resolvedNote ? { note: resolvedNote } : {}),
            },
          };
        } else {
          setFormError("Unsupported policy conflict decision.");
          return;
        }
        break;
      }
      case "result_review": {
        if (input.decision === "accept") {
          if (!hasTaskContext || !task?.candidateHeadSha) {
            setFormError("Load task context with a candidateHeadSha before accepting.");
            return;
          }
          payload = {
            escalationId: escalation.escalationId,
            resolution: {
              decision: "accept",
              approvedHeadSha: task.candidateHeadSha,
              ...(resolvedNote ? { note: resolvedNote } : {}),
            },
          };
        } else if (input.decision === "request_changes") {
          if (!hasTaskContext || !task || (task.repairRound ?? 0) >= 10 || !resolvedNote) {
            setFormError("Load task context (repair round < 10) and enter review notes before requesting changes.");
            return;
          }
          payload = {
            escalationId: escalation.escalationId,
            resolution: { decision: "request_changes", note: resolvedNote },
          };
        } else {
          setFormError("Unsupported result review decision.");
          return;
        }
        break;
      }
    }

    const parsed = anchorResolveEscalationRpc.input.safeParse(payload);
    if (!parsed.success) {
      const msg = parsed.error.issues.map(i => i.message).join(" · ") || "Invalid escalation resolution.";
      setFormError(msg);
      return;
    }

    setPending(true);
    try {
      await resolveEscalation(parsed.data);
      toast.show("Escalation resolved", { variant: "success" });
      onResolved(escalation.goalId);
    } catch (err) {
      const msg = errorMessage(err, "Failed to resolve escalation.");
      setFormError(msg);
      toast.error(msg);
    } finally {
      setPending(false);
    }
  }

  const evidenceRefs = [
    ...escalation.evidenceRefs,
    ...(escalation.kind === "result_review" && verdict ? verdict.evidenceRefs : []),
  ];
  const tone = escalationTone(escalation.kind);

  return (
    <AccentCard theme={theme} tone={tone} selected={highlighted}>
      <View style={{ flexDirection: "row", flexWrap: "wrap", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
        <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 6 }}>
          <StatusPill theme={theme} label={escalationTitle(escalation.kind)} tone={tone} dot />
          {highlighted && <StatusPill theme={theme} label="Deep-linked" tone="accent" mono />}
        </View>
        <Text style={styles.monoMuted}>Created {formatTime(escalation.createdAt)}</Text>
      </View>

      <Text style={styles.heading}>{escalation.summary}</Text>
      <Text selectable style={styles.monoMuted}>
        Goal {shortSha(escalation.goalId)}
        {escalation.taskId ? ` · Task ${shortSha(escalation.taskId)}` : ""}
        {task ? ` · Epoch ${task.currentEpoch}` : ""}
      </Text>

      {(!contextLoaded || escalation.goalId !== selectedGoalId) && (
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
          <PulseButton
            theme={theme}
            compact
            label="Load Goal Context"
            onPress={() => onSelectGoal(escalation.goalId)}
          />
        </View>
      )}

      <EvidenceButtonRow
        theme={theme}
        goalId={escalation.goalId}
        refs={evidenceRefs}
        onInspectEvidence={onInspectEvidence}
      />

      {escalation.kind === "class_b_approval" && (
        <View style={{ gap: 8 }}>
          {!hasTaskContext ? (
            <Text style={styles.warning}>
              Waiting for Goal task context before approving/retrying...
            </Text>
          ) : (
            <Text style={styles.muted}>
              Task acceptedHeadSha: {task?.acceptedHeadSha ?? "(none)"} · Current epoch: {task?.currentEpoch}
            </Text>
          )}
          {hasTaskContext && !classBExpectedSha && (
            <Text style={styles.error}>
              Task acceptedHeadSha is missing; Class B approval is blocked until an accepted head SHA is present.
            </Text>
          )}
          <Text style={{
            color: theme.colors.statusWarning,
            fontSize: theme.fontSize?.sm ?? 12,
            fontWeight: "700",
          }}>
            Security check: independently verify that this SHA-256 action digest and approved head SHA match the exact external side effect before approving.
          </Text>
          <CockpitInput
            theme={theme}
            label="Confirmed Approved Head SHA"
            value={approvedSha}
            onChangeText={val => {
              setShaTouched(true);
              setApprovedSha(val);
            }}
            placeholder="40- or 64-character hex SHA matching acceptedHeadSha"
            error={trimmedApprovedSha && (!COMMIT_RE.test(trimmedApprovedSha) || !classBShaMatches)
              ? (classBExpectedSha ? `Must match task acceptedHeadSha (${shortSha(classBExpectedSha)}).` : "Waiting for task acceptedHeadSha context.")
              : null}
            mono
            disabled={mutatingLocked || pending}
          />
          <CockpitInput
            theme={theme}
            label="Class B Action Digest (64-hex SHA-256)"
            value={actionDigest}
            onChangeText={setActionDigest}
            placeholder="64-character lowercase hex SHA-256 digest"
            error={trimmedDigest && !SHA256_RE.test(trimmedDigest) ? "Must be a 64-character hex SHA-256 digest." : null}
            mono
            disabled={mutatingLocked || pending}
          />
          <CockpitInput
            theme={theme}
            label="Operator Note (optional)"
            value={note}
            onChangeText={setNote}
            placeholder="Approval rationale or constraints"
            disabled={mutatingLocked || pending}
          />
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
            <PulseButton
              theme={theme}
              primary
              compact
              label="Approve Class B"
              disabled={!canApproveClassB}
              onPress={() => void submitResolution({
                decision: "approve",
                approvedHeadSha: trimmedApprovedSha,
                actionDigest: trimmedDigest,
                ...(trimmedNote ? { note: trimmedNote } : {}),
              })}
            />
            <PulseButton
              theme={theme}
              danger
              compact
              label="Reject"
              disabled={mutatingLocked || pending}
              onPress={() => void submitResolution({
                decision: "reject",
                ...(trimmedNote ? { note: trimmedNote } : {}),
              })}
            />
          </View>
        </View>
      )}

      {escalation.kind === "budget_exhausted" && (
        <View style={{ gap: 8 }}>
          {!hasTaskContext ? (
            <Text style={styles.warning}>
              Waiting for Goal task context before approving/retrying...
            </Text>
          ) : (
            <Text style={styles.muted}>
              {repairExhausted
                ? `Repair rounds exhausted (current maxRepairRounds: ${currentBudget}, ceiling: 10).`
                : `Attempts exhausted (current maxAttempts: ${currentBudget}, ceiling: 20).`}
            </Text>
          )}
          {hasTaskContext && (
            <CockpitInput
              theme={theme}
              label={repairExhausted ? "New maxRepairRounds" : "New maxAttempts"}
              value={budgetText}
              onChangeText={val => {
                setBudgetTouched(true);
                setBudgetText(val);
              }}
              error={currentBudget !== undefined && currentBudget >= maxBudgetCeiling
                ? "Maximum guardrail ceiling reached; cancel instead."
                : budgetText.trim() && !budgetValid
                  ? `Enter a whole number > ${currentBudget} and <= ${maxBudgetCeiling}.`
                  : null}
              mono
              disabled={mutatingLocked || pending}
            />
          )}
          <CockpitInput
            theme={theme}
            label="Operator Guidance (optional)"
            value={note}
            onChangeText={setNote}
            placeholder="Guidance for the next attempt"
            disabled={mutatingLocked || pending}
          />
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
            <PulseButton
              theme={theme}
              primary
              compact
              label="Increase Budget & Retry"
              disabled={!canRetryBudget}
              onPress={() => void submitResolution({
                decision: "retry",
                ...(trimmedNote ? { note: trimmedNote } : {}),
                ...(repairExhausted ? { maxRepairRounds: parsedBudget } : { maxAttempts: parsedBudget }),
              })}
            />
            <PulseButton
              theme={theme}
              danger
              compact
              label="Cancel"
              disabled={mutatingLocked || pending}
              onPress={() => void submitResolution({
                decision: "cancel",
                ...(trimmedNote ? { note: trimmedNote } : {}),
              })}
            />
          </View>
        </View>
      )}

      {escalation.kind === "business_ambiguity" && (
        <View style={{ gap: 8 }}>
          <CockpitInput
            theme={theme}
            label="Clarification Note (required)"
            value={note}
            onChangeText={setNote}
            placeholder="Provide business clarification to unblock autonomous execution"
            multiline
            disabled={mutatingLocked || pending}
          />
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
            <PulseButton
              theme={theme}
              primary
              compact
              label="Clarify & Resume"
              disabled={!canClarify}
              onPress={() => void submitResolution({
                decision: "clarify",
                note: trimmedNote,
              })}
            />
            <PulseButton
              theme={theme}
              danger
              compact
              label="Cancel"
              disabled={mutatingLocked || pending}
              onPress={() => void submitResolution({
                decision: "cancel",
                ...(trimmedNote ? { note: trimmedNote } : {}),
              })}
            />
          </View>
        </View>
      )}

      {escalation.kind === "policy_conflict" && (
        <View style={{ gap: 8 }}>
          {!hasTaskContext && (
            <Text style={styles.warning}>
              Waiting for Goal task context before approving/retrying...
            </Text>
          )}
          {hasTaskContext && task?.effectClass === "B" && (
            <Text style={styles.warning}>
              Class B tasks cannot be auto-retried via policy override; resolve or cancel.
            </Text>
          )}
          <CockpitInput
            theme={theme}
            label="Override Resolution Note (required)"
            value={note}
            onChangeText={setNote}
            placeholder="Document why policy override is safe for this task"
            multiline
            disabled={mutatingLocked || pending}
          />
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
            <PulseButton
              theme={theme}
              primary
              compact
              label="Override & Retry"
              disabled={!canOverridePolicy}
              onPress={() => void submitResolution({
                decision: "override_retry",
                note: trimmedNote,
              })}
            />
            <PulseButton
              theme={theme}
              danger
              compact
              label="Cancel"
              disabled={mutatingLocked || pending}
              onPress={() => void submitResolution({
                decision: "cancel",
                ...(trimmedNote ? { note: trimmedNote } : {}),
              })}
            />
          </View>
        </View>
      )}

      {escalation.kind === "result_review" && (
        <View style={{ gap: 8 }}>
          {!hasTaskContext && (
            <Text style={styles.warning}>
              Waiting for Goal task context before approving/retrying...
            </Text>
          )}
          <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 6 }}>
            <Text selectable style={styles.mono}>
              Candidate Head: {hasTaskContext ? (task?.candidateHeadSha ?? "(none)") : "(load goal context)"}
            </Text>
            {verdict && (
              <StatusPill
                theme={theme}
                label={independenceMeta(verdict.independence).label}
                tone={independenceMeta(verdict.independence).tone}
              />
            )}
          </View>
          {verdict && (
            <Text style={styles.muted}>Verdict: {verdict.summary}</Text>
          )}
          <CockpitInput
            theme={theme}
            label="Review Note (required to request changes)"
            value={note}
            onChangeText={setNote}
            placeholder="Acceptance note or specific repair guidance"
            multiline
            disabled={mutatingLocked || pending}
          />
          {hasTaskContext && (task?.repairRound ?? 0) >= 10 && (
            <Text style={styles.warning}>
              Repair round ceiling (10) reached; further change requests are disabled.
            </Text>
          )}
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
            <PulseButton
              theme={theme}
              primary
              compact
              label="Accept Result"
              disabled={!canAcceptResult}
              onPress={() => void submitResolution({
                decision: "accept",
                approvedHeadSha: task?.candidateHeadSha,
                ...(trimmedNote ? { note: trimmedNote } : {}),
              })}
            />
            <PulseButton
              theme={theme}
              danger
              compact
              label="Request Changes"
              disabled={!canRequestChanges}
              onPress={() => void submitResolution({
                decision: "request_changes",
                note: trimmedNote,
              })}
            />
          </View>
        </View>
      )}

      {formError ? <Text style={styles.error}>{formError}</Text> : null}
    </AccentCard>
  );
}

export function ExceptionInbox({
  theme,
  escalations,
  selectedGoalId,
  goalState,
  highlightedEscalationId,
  mutatingLocked,
  onSelectGoal,
  onInspectEvidence,
  onResolved,
}: {
  theme: Theme;
  escalations: AnchorEscalationRecord[];
  selectedGoalId?: string;
  goalState?: GoalStateData;
  highlightedEscalationId?: string;
  mutatingLocked: boolean;
  onSelectGoal: (goalId: string) => void;
  onInspectEvidence: (goalId: string, digest: string) => void;
  onResolved: (goalId: string) => void;
}) {
  const styles = textStyles(theme);
  const openItems = escalations.filter(e => e.status === "open");

  return (
    <View style={{ gap: 10 }}>
      <SectionHeader
        theme={theme}
        title="Exception Inbox"
        count={openItems.length}
        tone={openItems.length > 0 ? "warning" : "success"}
      />
      {openItems.length === 0 ? (
        <AccentCard theme={theme} tone="success">
          <Text style={styles.muted}>
            No open exceptions. Delivery Anchor is operating autonomously.
          </Text>
        </AccentCard>
      ) : (
        openItems.map(esc => {
          const matchingGoal = goalState?.goal.goalId === esc.goalId ? goalState : undefined;
          const task = matchingGoal && esc.taskId
            ? matchingGoal.tasks.find(t => t.taskId === esc.taskId)
            : undefined;
          const verdict = matchingGoal && task
            ? (task.latestVerdictId
              ? matchingGoal.verdicts.find(v => v.verdictId === task.latestVerdictId)
              : [...matchingGoal.verdicts].reverse().find(v => v.taskId === task.taskId))
            : undefined;
          return (
            <EscalationCard
              key={esc.escalationId}
              theme={theme}
              escalation={esc}
              goal={matchingGoal?.goal}
              task={task}
              verdict={verdict}
              selectedGoalId={selectedGoalId}
              highlighted={esc.escalationId === highlightedEscalationId}
              mutatingLocked={mutatingLocked}
              onSelectGoal={onSelectGoal}
              onInspectEvidence={onInspectEvidence}
              onResolved={onResolved}
            />
          );
        })
      )}
    </View>
  );
}
