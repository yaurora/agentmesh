import { useEffect, useState } from "react";
import { Text, View } from "react-native";
import { useRpc } from "@getpaseo/plugin/client";
import { useToast } from "@getpaseo/plugin/client/ui";
import {
  anchorReadmitWorkerRpc,
  anchorRegisterWorkerRpc,
  anchorSubmitGoalRpc,
} from "../shared/anchor";
import { AccentCard, BottomSheet, MicroLabel, PulseButton, StatusPill, type Theme } from "./pulse";
import {
  ChoiceChips,
  CockpitInput,
  ToggleChip,
  errorMessage,
  generateUuid,
  parseIntStrict,
  splitLines,
  splitList,
  textStyles,
} from "./cockpit-shared";

type CheckDraft = {
  key: number;
  id: string;
  label: string;
  kind: "command" | "agent_review";
  argvText: string;
  criterion: string;
  required: boolean;
  timeoutMsText: string;
};

type VerificationMode = "independent_required" | "self_check_allowed";
type IndependencePref = "prefer_different_peer" | "strict_different_peer";
type ExecutorKind = "hybrid" | "command_only" | "agent_only";

function parseArgvInput(raw: string): { ok: true; argv: string[] } | { ok: false; message: string } {
  const trimmed = raw.trim();
  if (!trimmed) return { ok: false, message: "Command check argv cannot be empty." };
  if (trimmed.startsWith("[")) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (Array.isArray(parsed) && parsed.length > 0 && parsed.every(item => typeof item === "string" && item.length > 0)) {
        return { ok: true, argv: parsed };
      }
      return { ok: false, message: "Command argv JSON must be a non-empty array of strings." };
    } catch {
      return { ok: false, message: "Command argv JSON array is malformed." };
    }
  }
  return { ok: true, argv: trimmed.split(/\s+/).filter(Boolean) };
}

export function SubmitGoalSheet({
  open,
  onClose,
  theme,
  mutatingLocked,
  onSubmitted,
}: {
  open: boolean;
  onClose: () => void;
  theme: Theme;
  mutatingLocked: boolean;
  onSubmitted: (goalId: string) => void;
}) {
  const submitGoal = useRpc(anchorSubmitGoalRpc);
  const toast = useToast();
  const styles = textStyles(theme);

  const [repoId, setRepoId] = useState("");
  const [baseCommit, setBaseCommit] = useState("");
  const [objective, setObjective] = useState("");
  const [acceptanceText, setAcceptanceText] = useState("");
  const [writeScopeText, setWriteScopeText] = useState("");
  const [effectClass, setEffectClass] = useState<"A" | "B">("A");

  const [mode, setMode] = useState<VerificationMode>("independent_required");
  const [independence, setIndependence] = useState<IndependencePref>("prefer_different_peer");
  const [executor, setExecutor] = useState<ExecutorKind>("hybrid");
  const [requireHumanResultReview, setRequireHumanResultReview] = useState(false);
  const [checks, setChecks] = useState<CheckDraft[]>([]);
  const [nextCheckKey, setNextCheckKey] = useState(1);

  const [maxAttemptsText, setMaxAttemptsText] = useState("3");
  const [maxRepairRoundsText, setMaxRepairRoundsText] = useState("2");
  const [leaseTtlMsText, setLeaseTtlMsText] = useState("120000");

  const [submitting, setSubmitting] = useState(false);
  const [formError, setFormError] = useState("");

  function addCheck(kind: "command" | "agent_review") {
    const key = nextCheckKey;
    setNextCheckKey(key + 1);
    setChecks(prev => [
      ...prev,
      {
        key,
        id: kind === "command" ? `check-${key}` : `review-${key}`,
        label: kind === "command" ? `Command check ${key}` : `Agent review ${key}`,
        kind,
        argvText: kind === "command" ? "npm test" : "",
        criterion: kind === "agent_review" ? "Verify implementation matches acceptance criteria." : "",
        required: true,
        timeoutMsText: "120000",
      },
    ]);
  }

  function updateCheck(key: number, patch: Partial<CheckDraft>) {
    setChecks(prev => prev.map(row => (row.key === key ? { ...row, ...patch } : row)));
  }

  function removeCheck(key: number) {
    setChecks(prev => prev.filter(row => row.key !== key));
  }

  function resetForm() {
    setRepoId("");
    setBaseCommit("");
    setObjective("");
    setAcceptanceText("");
    setWriteScopeText("");
    setEffectClass("A");
    setMode("independent_required");
    setIndependence("prefer_different_peer");
    setExecutor("hybrid");
    setRequireHumanResultReview(false);
    setChecks([]);
    setMaxAttemptsText("3");
    setMaxRepairRoundsText("2");
    setLeaseTtlMsText("120000");
    setFormError("");
  }

  async function handleSubmit() {
    if (mutatingLocked || submitting) return;
    setFormError("");

    const builtChecks: Array<Record<string, unknown>> = [];
    for (const row of checks) {
      const timeoutMs = parseIntStrict(row.timeoutMsText);
      if (row.kind === "command") {
        const parsedArgv = parseArgvInput(row.argvText);
        if (!parsedArgv.ok) {
          setFormError(`Check "${row.id || row.label}": ${parsedArgv.message}`);
          return;
        }
        builtChecks.push({
          id: row.id.trim(),
          label: row.label.trim(),
          kind: "command",
          argv: parsedArgv.argv,
          required: row.required,
          timeoutMs,
        });
      } else {
        builtChecks.push({
          id: row.id.trim(),
          label: row.label.trim(),
          kind: "agent_review",
          criterion: row.criterion.trim(),
          required: row.required,
          timeoutMs,
        });
      }
    }

    const writeScope = splitList(writeScopeText);
    const acceptanceCriteria = splitLines(acceptanceText);
    const candidate: Record<string, unknown> = {
      repoId: repoId.trim(),
      baseCommit: baseCommit.trim().toLowerCase(),
      objective: objective.trim(),
      acceptanceCriteria,
      guardrails: {
        maxAttempts: parseIntStrict(maxAttemptsText),
        maxRepairRounds: parseIntStrict(maxRepairRoundsText),
        leaseTtlMs: parseIntStrict(leaseTtlMsText),
        allowedEffectClasses: effectClass === "B" ? ["A", "B"] : ["A"],
      },
      verification: {
        mode,
        independence,
        executor,
        requireHumanResultReview,
        checks: builtChecks,
      },
    };

    if (writeScope.length > 0 || effectClass === "B") {
      candidate.tasks = [{
        taskId: generateUuid(),
        dependsOn: [],
        writeScope,
        effectClass,
        requirements: {},
      }];
    }

    const parsed = anchorSubmitGoalRpc.input.safeParse(candidate);
    if (!parsed.success) {
      const summary = parsed.error.issues
        .slice(0, 4)
        .map(issue => (issue.path.length ? `${issue.path.join(".")}: ` : "") + issue.message)
        .join(" · ");
      setFormError(summary || "Review goal fields before submitting.");
      return;
    }

    setSubmitting(true);
    try {
      const result = await submitGoal(parsed.data);
      toast.show("Goal submitted", { variant: "success" });
      resetForm();
      onSubmitted(result.goalId);
      onClose();
    } catch (err) {
      const message = errorMessage(err, "Could not submit goal.");
      setFormError(message);
      toast.error(message);
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <BottomSheet open={open} title="Submit Delivery Goal" onClose={onClose} theme={theme}>
      <Text style={styles.muted}>
        Dispatch an autonomous goal to the Delivery Anchor. Only validated fields are sent.
      </Text>

      <CockpitInput
        theme={theme}
        label="Repository ID"
        value={repoId}
        onChangeText={setRepoId}
        placeholder="github.com/org/repo or repo-id"
        mono
        disabled={mutatingLocked || submitting}
      />
      <CockpitInput
        theme={theme}
        label="Base Commit SHA (40 or 64 hex)"
        value={baseCommit}
        onChangeText={setBaseCommit}
        placeholder="40- or 64-character lowercase hex SHA"
        mono
        disabled={mutatingLocked || submitting}
      />
      <CockpitInput
        theme={theme}
        label="Objective"
        value={objective}
        onChangeText={setObjective}
        placeholder="Describe the engineering goal and constraints"
        multiline
        disabled={mutatingLocked || submitting}
      />
      <CockpitInput
        theme={theme}
        label="Acceptance Criteria (one per line)"
        value={acceptanceText}
        onChangeText={setAcceptanceText}
        placeholder={"All unit tests pass\nNo API breaking changes"}
        multiline
        disabled={mutatingLocked || submitting}
      />
      <CockpitInput
        theme={theme}
        label="Initial Task Write Scope (comma or newline separated)"
        value={writeScopeText}
        onChangeText={setWriteScopeText}
        placeholder="src/auth, test/auth"
        hint="Provide repository-relative paths to dispatch an initial Class A task immediately."
        multiline
        mono
        disabled={mutatingLocked || submitting}
      />

      <ChoiceChips
        theme={theme}
        label="Initial Task Effect Class"
        value={effectClass}
        options={[
          { value: "A", label: "Class A (Autonomous)" },
          { value: "B", label: "Class B (Approval Gated)" },
        ]}
        onChange={setEffectClass}
        disabled={mutatingLocked || submitting}
      />

      <View style={{ gap: 10, paddingTop: 4 }}>
        <MicroLabel theme={theme}>VERIFICATION POLICY</MicroLabel>
        <ChoiceChips
          theme={theme}
          label="Verification Mode"
          value={mode}
          options={[
            { value: "independent_required", label: "Independent Required" },
            { value: "self_check_allowed", label: "Self-Check Allowed" },
          ]}
          onChange={setMode}
          disabled={mutatingLocked || submitting}
        />
        <ChoiceChips
          theme={theme}
          label="Peer Independence"
          value={independence}
          options={[
            { value: "prefer_different_peer", label: "Prefer Different Peer" },
            { value: "strict_different_peer", label: "Strict Different Peer" },
          ]}
          onChange={setIndependence}
          disabled={mutatingLocked || submitting}
        />
        <ChoiceChips
          theme={theme}
          label="Verification Executor"
          value={executor}
          options={[
            { value: "hybrid", label: "Hybrid" },
            { value: "command_only", label: "Command Only" },
            { value: "agent_only", label: "Agent Only" },
          ]}
          onChange={setExecutor}
          disabled={mutatingLocked || submitting}
        />
        <ToggleChip
          theme={theme}
          label="Require Human Result Review"
          value={requireHumanResultReview}
          onChange={setRequireHumanResultReview}
          disabled={mutatingLocked || submitting}
        />

        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
          <PulseButton
            theme={theme}
            compact
            label="Add Command Check"
            icon="Plus"
            disabled={mutatingLocked || submitting || executor === "agent_only"}
            onPress={() => addCheck("command")}
          />
          <PulseButton
            theme={theme}
            compact
            label="Add Agent Review Check"
            icon="Plus"
            disabled={mutatingLocked || submitting || executor === "command_only"}
            onPress={() => addCheck("agent_review")}
          />
        </View>

        {checks.map(check => {
          const incompatible = (executor === "command_only" && check.kind !== "command") ||
            (executor === "agent_only" && check.kind !== "agent_review");
          return (
            <AccentCard key={check.key} theme={theme} tone={incompatible ? "danger" : "neutral"}>
              <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
                <StatusPill
                  theme={theme}
                  label={check.kind === "command" ? "Command" : "Agent Review"}
                  tone={incompatible ? "danger" : "accent"}
                  mono
                />
                <PulseButton
                  theme={theme}
                  compact
                  danger
                  label="Remove Check"
                  disabled={mutatingLocked || submitting}
                  onPress={() => removeCheck(check.key)}
                />
              </View>
              {incompatible && (
                <Text style={styles.error}>
                  Check kind "{check.kind}" is incompatible with executor "{executor}".
                </Text>
              )}
              <CockpitInput
                theme={theme}
                label="Check ID"
                value={check.id}
                onChangeText={id => updateCheck(check.key, { id })}
                mono
                disabled={mutatingLocked || submitting}
              />
              <CockpitInput
                theme={theme}
                label="Check Label"
                value={check.label}
                onChangeText={label => updateCheck(check.key, { label })}
                disabled={mutatingLocked || submitting}
              />
              {check.kind === "command" ? (
                <CockpitInput
                  theme={theme}
                  label="Argv (space-separated or JSON array)"
                  value={check.argvText}
                  onChangeText={argvText => updateCheck(check.key, { argvText })}
                  placeholder='npm test or ["npm","test"]'
                  mono
                  disabled={mutatingLocked || submitting}
                />
              ) : (
                <CockpitInput
                  theme={theme}
                  label="Review Criterion"
                  value={check.criterion}
                  onChangeText={criterion => updateCheck(check.key, { criterion })}
                  multiline
                  disabled={mutatingLocked || submitting}
                />
              )}
              <CockpitInput
                theme={theme}
                label="Timeout (ms)"
                value={check.timeoutMsText}
                onChangeText={timeoutMsText => updateCheck(check.key, { timeoutMsText })}
                mono
                disabled={mutatingLocked || submitting}
              />
              <ToggleChip
                theme={theme}
                label="Required Check"
                value={check.required}
                onChange={required => updateCheck(check.key, { required })}
                disabled={mutatingLocked || submitting}
              />
            </AccentCard>
          );
        })}
      </View>

      <View style={{ gap: 10, paddingTop: 4 }}>
        <MicroLabel theme={theme}>GUARDRAILS</MicroLabel>
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
          <View style={{ flexGrow: 1, flexBasis: 130 }}>
            <CockpitInput
              theme={theme}
              label="Max Attempts"
              value={maxAttemptsText}
              onChangeText={setMaxAttemptsText}
              mono
              disabled={mutatingLocked || submitting}
            />
          </View>
          <View style={{ flexGrow: 1, flexBasis: 130 }}>
            <CockpitInput
              theme={theme}
              label="Max Repair Rounds"
              value={maxRepairRoundsText}
              onChangeText={setMaxRepairRoundsText}
              mono
              disabled={mutatingLocked || submitting}
            />
          </View>
          <View style={{ flexGrow: 1, flexBasis: 150 }}>
            <CockpitInput
              theme={theme}
              label="Lease TTL (ms)"
              value={leaseTtlMsText}
              onChangeText={setLeaseTtlMsText}
              mono
              disabled={mutatingLocked || submitting}
            />
          </View>
        </View>
      </View>

      {formError ? <Text style={styles.error}>{formError}</Text> : null}

      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8, justifyContent: "flex-end" }}>
        <PulseButton theme={theme} label="Cancel" onPress={onClose} disabled={submitting} />
        <PulseButton
          theme={theme}
          primary
          label={submitting ? "Submitting…" : "Submit Goal"}
          disabled={mutatingLocked || submitting}
          onPress={() => void handleSubmit()}
        />
      </View>
    </BottomSheet>
  );
}

export function EvidenceSheet({
  open,
  target,
  loading,
  data,
  error,
  onClose,
  theme,
}: {
  open: boolean;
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
  onClose: () => void;
  theme: Theme;
}) {
  const styles = textStyles(theme);
  const { colors } = theme;
  const matchedData = data && target && data.goalId === target.goalId && data.digest === target.digest
    ? data
    : undefined;
  const mismatchError = !loading && !error && data && target && !matchedData
    ? "Evidence payload mismatch: response goalId or digest did not match selection."
    : undefined;
  const displayError = error ?? mismatchError;
  const stillLoading = loading || (!displayError && !matchedData && Boolean(target));

  return (
    <BottomSheet open={open} title="Verification & Escalation Evidence" onClose={onClose} theme={theme}>
      {target && (
        <View style={{ gap: 4 }}>
          <Text style={styles.muted}>Goal ID: {target.goalId}</Text>
          <Text selectable style={styles.mono}>Digest: {target.digest}</Text>
        </View>
      )}
      {stillLoading && <Text style={styles.body}>Loading sanitized evidence…</Text>}
      {!stillLoading && displayError && (
        <AccentCard theme={theme} tone="danger">
          <Text style={styles.heading}>Evidence unavailable</Text>
          <Text style={styles.error}>{displayError}</Text>
        </AccentCard>
      )}
      {!stillLoading && !displayError && matchedData && (
        <View style={{ gap: 8 }}>
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
            <StatusPill theme={theme} label={`${matchedData.bytes} bytes`} tone="neutral" mono />
            <StatusPill
              theme={theme}
              label={matchedData.truncated ? "Truncated" : "Complete"}
              tone={matchedData.truncated ? "warning" : "neutral"}
              mono
            />
            <StatusPill
              theme={theme}
              label={matchedData.redacted ? "Redacted" : "Unredacted"}
              tone={matchedData.redacted ? "warning" : "success"}
              mono
            />
          </View>
          <View style={{
            backgroundColor: colors.surface1,
            borderWidth: 1,
            borderColor: colors.border,
            borderRadius: 10,
            padding: 12,
          }}>
            <Text selectable style={styles.mono}>{matchedData.text || "(empty evidence)"}</Text>
          </View>
        </View>
      )}
      <View style={{ flexDirection: "row", justifyContent: "flex-end" }}>
        <PulseButton theme={theme} label="Close" onPress={onClose} />
      </View>
    </BottomSheet>
  );
}

export function WorkerActionSheet({
  open,
  mode,
  initialPeerId,
  onClose,
  theme,
  mutatingLocked,
  onSuccess,
}: {
  open: boolean;
  mode: "register" | "readmit";
  initialPeerId?: string;
  onClose: () => void;
  theme: Theme;
  mutatingLocked: boolean;
  onSuccess: () => void;
}) {
  const registerWorker = useRpc(anchorRegisterWorkerRpc);
  const readmitWorker = useRpc(anchorReadmitWorkerRpc);
  const toast = useToast();
  const styles = textStyles(theme);

  const [inputMode, setInputMode] = useState<"form" | "json">("form");
  const [peerId, setPeerId] = useState(initialPeerId ?? "");
  const [publicKey, setPublicKey] = useState("");
  const [os, setOs] = useState("darwin");
  const [arch, setArch] = useState("arm64");
  const [providersText, setProvidersText] = useState("codex");
  const [toolsText, setToolsText] = useState("git");
  const [reposText, setReposText] = useState("");
  const [maxLoadText, setMaxLoadText] = useState("2");
  const [allowClone, setAllowClone] = useState(false);
  const [jsonText, setJsonText] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [formError, setFormError] = useState("");

  useEffect(() => {
    if (open) {
      setPeerId(initialPeerId ?? "");
      setPublicKey("");
      setFormError("");
      setJsonText("");
    }
  }, [open, mode, initialPeerId]);

  async function handleSubmit() {
    if (mutatingLocked || submitting) return;
    setFormError("");

    let payload: unknown;
    if (inputMode === "json") {
      try {
        payload = JSON.parse(jsonText);
      } catch {
        setFormError("Worker JSON payload is malformed.");
        return;
      }
    } else {
      const cleanPeerId = peerId.trim();
      const maxLoad = parseIntStrict(maxLoadText);
      payload = {
        peerId: cleanPeerId,
        publicKey: publicKey.trim(),
        manifest: {
          peerId: cleanPeerId,
          os: os.trim(),
          arch: arch.trim(),
          hardware: [],
          providers: splitList(providersText).map(id => ({ id, ready: true, models: [], modes: [] })),
          tools: splitList(toolsText),
          skills: [],
          repositories: splitList(reposText),
          load: { active: 0, max: maxLoad },
          allowClone,
          updatedAt: Date.now(),
        },
      };
    }

    const parsed = mode === "register"
      ? anchorRegisterWorkerRpc.input.safeParse(payload)
      : anchorReadmitWorkerRpc.input.safeParse(payload);

    if (!parsed.success) {
      const summary = parsed.error.issues
        .slice(0, 4)
        .map(issue => (issue.path.length ? `${issue.path.join(".")}: ` : "") + issue.message)
        .join(" · ");
      setFormError(summary || "Review worker identity and manifest fields.");
      return;
    }

    setSubmitting(true);
    try {
      if (mode === "register") {
        await registerWorker(parsed.data);
        toast.show("Worker registered", { variant: "success" });
      } else {
        await readmitWorker(parsed.data);
        toast.show("Worker readmitted", { variant: "success" });
      }
      onSuccess();
      onClose();
    } catch (err) {
      const message = errorMessage(err, `Could not ${mode} worker.`);
      setFormError(message);
      toast.error(message);
    } finally {
      setSubmitting(false);
    }
  }

  const title = mode === "register" ? "Register Worker" : "Readmit Removed Worker";
  const actionLabel = submitting
    ? (mode === "register" ? "Registering…" : "Readmitting…")
    : (mode === "register" ? "Register Worker" : "Readmit Worker");

  return (
    <BottomSheet open={open} title={title} onClose={onClose} theme={theme}>
      <ChoiceChips
        theme={theme}
        label="Input Format"
        value={inputMode}
        options={[
          { value: "form", label: "Structured Form" },
          { value: "json", label: "JSON Payload" },
        ]}
        onChange={setInputMode}
        disabled={mutatingLocked || submitting}
      />

      {inputMode === "json" ? (
        <CockpitInput
          theme={theme}
          label="Worker Registration JSON"
          value={jsonText}
          onChangeText={setJsonText}
          placeholder='{"peerId":"worker-1","publicKey":"...","manifest":{...}}'
          multiline
          mono
          disabled={mutatingLocked || submitting}
        />
      ) : (
        <View style={{ gap: 10 }}>
          <CockpitInput
            theme={theme}
            label="Worker Peer ID"
            value={peerId}
            onChangeText={setPeerId}
            placeholder="peer-id"
            mono
            disabled={mutatingLocked || submitting}
          />
          <CockpitInput
            theme={theme}
            label="Worker Public Key (59 chars)"
            value={publicKey}
            onChangeText={setPublicKey}
            placeholder="59-character Ed25519 public key"
            mono
            disabled={mutatingLocked || submitting}
          />
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
            <View style={{ flexGrow: 1, flexBasis: 120 }}>
              <CockpitInput
                theme={theme}
                label="OS"
                value={os}
                onChangeText={setOs}
                mono
                disabled={mutatingLocked || submitting}
              />
            </View>
            <View style={{ flexGrow: 1, flexBasis: 120 }}>
              <CockpitInput
                theme={theme}
                label="Arch"
                value={arch}
                onChangeText={setArch}
                mono
                disabled={mutatingLocked || submitting}
              />
            </View>
            <View style={{ flexGrow: 1, flexBasis: 120 }}>
              <CockpitInput
                theme={theme}
                label="Max Load"
                value={maxLoadText}
                onChangeText={setMaxLoadText}
                mono
                disabled={mutatingLocked || submitting}
              />
            </View>
          </View>
          <CockpitInput
            theme={theme}
            label="Providers (comma separated)"
            value={providersText}
            onChangeText={setProvidersText}
            placeholder="codex, claude"
            mono
            disabled={mutatingLocked || submitting}
          />
          <CockpitInput
            theme={theme}
            label="Tools (comma separated)"
            value={toolsText}
            onChangeText={setToolsText}
            placeholder="git, node"
            mono
            disabled={mutatingLocked || submitting}
          />
          <CockpitInput
            theme={theme}
            label="Repositories (host/owner/repo, comma separated)"
            value={reposText}
            onChangeText={setReposText}
            placeholder="github.com/org/repo"
            mono
            disabled={mutatingLocked || submitting}
          />
          <ToggleChip
            theme={theme}
            label="Allow Clone Missing Repositories"
            value={allowClone}
            onChange={setAllowClone}
            disabled={mutatingLocked || submitting}
          />
        </View>
      )}

      {formError ? <Text style={styles.error}>{formError}</Text> : null}

      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8, justifyContent: "flex-end" }}>
        <PulseButton theme={theme} label="Cancel" onPress={onClose} disabled={submitting} />
        <PulseButton
          theme={theme}
          primary
          label={actionLabel}
          disabled={mutatingLocked || submitting}
          onPress={() => void handleSubmit()}
        />
      </View>
    </BottomSheet>
  );
}
