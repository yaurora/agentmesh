import type { ReactNode } from "react";
import { Pressable, Text, View } from "react-native";
import { TextInput } from "@getpaseo/plugin/client/ui";
import { StatusPill, toneColor, type Theme, type Tone } from "./pulse";
import type {
  AnchorAttemptRecord,
  AnchorEscalationRecord,
  AnchorGoalRecord,
  AnchorTaskRecord,
  VerificationVerdict,
} from "../shared/anchor";

export { UUID_RE, isUuid } from "./uuid";
export const SHA256_RE = /^[a-f0-9]{64}$/;
export const COMMIT_RE = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;

export type GoalStateData = {
  goal: AnchorGoalRecord;
  tasks: AnchorTaskRecord[];
  attempts: AnchorAttemptRecord[];
  escalations: AnchorEscalationRecord[];
  verdicts: VerificationVerdict[];
};

export function shortSha(sha?: string): string {
  return sha ? sha.slice(0, 10) : "—";
}

export function formatTime(ts?: number): string {
  return ts ? new Date(ts).toLocaleTimeString() : "—";
}

export function errorMessage(err: unknown, fallback = "Operation failed."): string {
  if (err instanceof Error && err.message) return err.message;
  if (typeof err === "string" && err.trim()) return err;
  return fallback;
}

export function generateUuid(): string {
  const maybeCrypto = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto;
  if (typeof maybeCrypto?.randomUUID === "function") {
    return maybeCrypto.randomUUID();
  }
  const hex = "0123456789abcdef";
  let out = "";
  for (let i = 0; i < 36; i++) {
    if (i === 8 || i === 13 || i === 18 || i === 23) out += "-";
    else if (i === 14) out += "4";
    else if (i === 19) out += hex.charAt((Math.floor(Math.random() * 16) & 0x3) | 0x8);
    else out += hex.charAt(Math.floor(Math.random() * 16));
  }
  return out;
}

export function splitLines(raw: string): string[] {
  return raw.split(/\r?\n/).map(item => item.trim()).filter(Boolean);
}

export function splitList(raw: string): string[] {
  return raw.split(/[\r\n,]+/).map(item => item.trim()).filter(Boolean);
}

export function parseIntStrict(raw: string): number {
  const trimmed = raw.trim();
  return /^\d+$/.test(trimmed) ? Number(trimmed) : Number.NaN;
}

export function goalTone(status: AnchorGoalRecord["status"]): Tone {
  if (status === "active") return "accent";
  if (status === "completed") return "success";
  if (status === "escalated") return "warning";
  if (status === "failed") return "danger";
  return "neutral";
}

export function taskTone(state: AnchorTaskRecord["state"]): Tone {
  if (state === "leased" || state === "verifying") return "accent";
  if (state === "repairing" || state === "escalated") return "warning";
  if (state === "completed") return "success";
  if (state === "failed") return "danger";
  return "neutral";
}

export function attemptTone(status: AnchorAttemptRecord["status"]): Tone {
  if (status === "running") return "accent";
  if (status === "completed") return "success";
  if (status === "lease_expired") return "warning";
  if (status === "failed" || status === "fenced") return "danger";
  return "neutral";
}

export function escalationTone(kind: AnchorEscalationRecord["kind"]): Tone {
  if (kind === "class_b_approval" || kind === "policy_conflict") return "danger";
  return "warning";
}

export function escalationTitle(kind: AnchorEscalationRecord["kind"]): string {
  switch (kind) {
    case "class_b_approval": return "Class B Approval";
    case "budget_exhausted": return "Budget Exhausted";
    case "business_ambiguity": return "Business Ambiguity";
    case "policy_conflict": return "Policy Conflict";
    case "result_review": return "Result Review";
  }
}

export function independenceMeta(value: "different_peer" | "same_peer_fresh_worktree"): { label: string; tone: Tone } {
  return value === "different_peer"
    ? { label: "Independent peer", tone: "success" }
    : { label: "Same peer · fresh worktree", tone: "warning" };
}

export function textStyles(theme: Theme) {
  const { colors, fontSize } = theme;
  const sm = fontSize?.sm ?? 12;
  const base = fontSize?.base ?? 14;
  const xl = fontSize?.xl ?? 20;
  return {
    body: { color: colors.foreground, fontSize: base },
    muted: { color: colors.foregroundMuted, fontSize: sm },
    heading: { color: colors.foreground, fontSize: base, fontWeight: "600" as const },
    section: { color: colors.foreground, fontSize: xl, fontWeight: "600" as const },
    mono: { color: colors.foreground, fontSize: sm, fontFamily: "monospace" },
    monoMuted: { color: colors.foregroundMuted, fontSize: sm, fontFamily: "monospace" },
    error: { color: colors.statusDanger, fontSize: sm },
    warning: { color: colors.statusWarning, fontSize: sm },
  };
}

export function CockpitInput({
  theme,
  label,
  value,
  onChangeText,
  placeholder,
  hint,
  error,
  multiline = false,
  mono = false,
  disabled = false,
}: {
  theme: Theme;
  label: string;
  value: string;
  onChangeText: (text: string) => void;
  placeholder?: string;
  hint?: string;
  error?: string | null;
  multiline?: boolean;
  mono?: boolean;
  disabled?: boolean;
}) {
  const { colors, fontSize } = theme;
  const styles = textStyles(theme);
  return (
    <View style={{ gap: 5 }}>
      <Text style={styles.muted}>{label}</Text>
      <TextInput
        accessibilityLabel={label}
        value={value}
        onChangeText={onChangeText}
        placeholder={placeholder}
        placeholderTextColor={colors.foregroundMuted}
        multiline={multiline}
        editable={!disabled}
        style={{
          color: colors.foreground,
          fontSize: mono ? (fontSize?.sm ?? 12) : (fontSize?.base ?? 14),
          ...(mono ? { fontFamily: "monospace" } : {}),
          backgroundColor: colors.surface0,
          borderWidth: 1,
          borderColor: error ? colors.statusDanger : colors.border,
          borderRadius: 8,
          paddingHorizontal: 11,
          paddingVertical: 9,
          minHeight: multiline ? 76 : 42,
          textAlignVertical: multiline ? "top" : "center",
          opacity: disabled ? 0.55 : 1,
        }}
      />
      {hint && !error && <Text style={styles.muted}>{hint}</Text>}
      {error && <Text style={styles.error}>{error}</Text>}
    </View>
  );
}

export function ChoiceChips<T extends string>({
  theme,
  label,
  value,
  options,
  onChange,
  disabled = false,
}: {
  theme: Theme;
  label: string;
  value: T;
  options: readonly { value: T; label: string }[];
  onChange: (value: T) => void;
  disabled?: boolean;
}) {
  const { colors, fontSize } = theme;
  const styles = textStyles(theme);
  return (
    <View style={{ gap: 6 }}>
      <Text style={styles.muted}>{label}</Text>
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
        {options.map(option => {
          const selected = option.value === value;
          return (
            <Pressable
              key={option.value}
              accessibilityRole="button"
              accessibilityLabel={`${label} · ${option.label}`}
              accessibilityState={{ selected, disabled }}
              disabled={disabled}
              onPress={() => onChange(option.value)}
              style={{
                minHeight: 38,
                paddingHorizontal: 11,
                paddingVertical: 7,
                borderRadius: 8,
                justifyContent: "center",
                backgroundColor: selected ? colors.surface2 : colors.surface0,
                borderWidth: 1,
                borderColor: selected ? colors.accent : colors.border,
                opacity: disabled ? 0.5 : 1,
              }}
            >
              <Text style={{
                color: selected ? colors.accent : colors.foreground,
                fontSize: fontSize?.sm ?? 12,
                fontWeight: selected ? "700" : "500",
              }}>
                {option.label}
              </Text>
            </Pressable>
          );
        })}
      </View>
    </View>
  );
}

export function ToggleChip({
  theme,
  label,
  value,
  onChange,
  disabled = false,
}: {
  theme: Theme;
  label: string;
  value: boolean;
  onChange: (next: boolean) => void;
  disabled?: boolean;
}) {
  const { colors, fontSize } = theme;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ selected: value, disabled }}
      disabled={disabled}
      onPress={() => onChange(!value)}
      style={{
        flexDirection: "row",
        alignItems: "center",
        justifyContent: "space-between",
        gap: 10,
        minHeight: 42,
        paddingHorizontal: 11,
        paddingVertical: 8,
        borderRadius: 8,
        backgroundColor: colors.surface0,
        borderWidth: 1,
        borderColor: value ? colors.accent : colors.border,
        opacity: disabled ? 0.5 : 1,
      }}
    >
      <Text style={{ color: colors.foreground, fontSize: fontSize?.sm ?? 12, fontWeight: "600", flexShrink: 1 }}>
        {label}
      </Text>
      <StatusPill theme={theme} label={value ? "ON" : "OFF"} tone={value ? "accent" : "neutral"} mono />
    </Pressable>
  );
}

export function EvidenceButtonRow({
  theme,
  goalId,
  refs,
  onInspectEvidence,
}: {
  theme: Theme;
  goalId: string;
  refs: readonly string[];
  onInspectEvidence: (goalId: string, digest: string) => void;
}) {
  const valid = [...new Set(refs.filter(ref => SHA256_RE.test(ref)))];
  if (!valid.length) return null;
  const { colors, fontSize } = theme;
  return (
    <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
      {valid.map(digest => (
        <Pressable
          key={digest}
          accessibilityRole="button"
          accessibilityLabel={`Inspect Evidence ${shortSha(digest)}`}
          onPress={() => onInspectEvidence(goalId, digest)}
          style={{
            minHeight: 36,
            paddingHorizontal: 10,
            paddingVertical: 6,
            borderRadius: 8,
            backgroundColor: colors.surface2,
            borderWidth: 1,
            borderColor: colors.border,
            justifyContent: "center",
          }}
        >
          <Text style={{ color: colors.accent, fontSize: fontSize?.sm ?? 12, fontWeight: "600", fontFamily: "monospace" }}>
            Inspect Evidence · {shortSha(digest)}
          </Text>
        </Pressable>
      ))}
    </View>
  );
}

export function SectionHeader({
  theme,
  title,
  count,
  tone = "neutral",
  right,
}: {
  theme: Theme;
  title: string;
  count?: number;
  tone?: Tone;
  right?: ReactNode;
}) {
  const styles = textStyles(theme);
  return (
    <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
        <Text accessibilityRole="header" style={styles.section}>{title}</Text>
        {count !== undefined && (
          <StatusPill theme={theme} label={String(count)} tone={tone} mono />
        )}
      </View>
      {right}
    </View>
  );
}

export function toneBorderStyle(theme: Theme, tone: Tone) {
  return { borderColor: tone === "neutral" ? theme.colors.border : toneColor(theme, tone) };
}
