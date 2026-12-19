import { useEffect, useState } from "react";
import { Text, View } from "react-native";
import { useRpc } from "@getpaseo/plugin/client";
import { useToast } from "@getpaseo/plugin/client/ui";
import {
  anchorReadmitWorkerRpc,
  anchorRegisterWorkerRpc,
} from "../shared/anchor";
import { AccentCard, BottomSheet, MicroLabel, PulseButton, StatusPill, type Theme } from "./pulse";
import {
  ChoiceChips,
  CockpitInput,
  ToggleChip,
  errorMessage,
  parseIntStrict,
  splitList,
  textStyles,
} from "./cockpit-shared";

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
