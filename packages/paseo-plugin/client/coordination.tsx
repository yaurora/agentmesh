import { useState } from "react";
import { Pressable, Text, View } from "react-native";
import { useRpc, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import { SettingsInput } from "@getpaseo/plugin/client/ui";
import { useMutation } from "@tanstack/react-query";
import { coordinateRpc, type Work } from "../shared/events";

const proposals = {
  queue: "Wait for the accepted output. Review the new base and permissions before dispatch.",
  split: "Keep the current owner. Submit a revised plan with disjoint paths and agreed contracts.",
  consolidate: "Keep a single owner. Review the combined scope and preserve existing edits.",
  release: "Confirm that outstanding effects and changes are reconciled against this accepted revision.",
};

export function needsReview(work: Work) {
  return (work.state === "blocked" && !work.decision) || work.state === "stopped" || work.state === "drift";
}

type Props = PluginSurfaceProps & { work: Work; rows: Work[]; openTask?: () => void };
export function CoordinationCard({ work, rows, theme: { colors, fontSize }, layout, openTask }: Props) {
  const [proposal, select] = useState<keyof typeof proposals>();
  const [base, edit] = useState("");
  const submit = useRpc(coordinateRpc);
  const update = useMutation({ mutationFn: (action: keyof typeof proposals) =>
    submit({ attempt: work.attempt, version: work.version, action, ...(action === "release" ? { base } : {}) }), retry: false });
  const normal = { color: colors.foreground, fontSize: fontSize?.base ?? 14 };
  const small = { color: colors.foregroundMuted, fontSize: fontSize?.sm ?? 12 };
  const button = (label: string, press: () => void, disabled = false) =>
    <Pressable accessibilityRole="button" accessibilityLabel={label} disabled={disabled || update.isPending}
      onPress={press} style={{ borderRadius: 8, padding: 11, backgroundColor: colors.surface2 }}>
      <Text style={{ ...normal, color: disabled ? colors.foregroundMuted : colors.accent }}>{label}</Text>
    </Pressable>;
  const blockers = rows.filter(other => work.blockedBy.includes(other.attempt));
  return <View style={{ backgroundColor: colors.surface1, borderRadius: 12, padding: layout.compact ? 12 : 16, gap: 8 }}>
    <Text accessibilityRole="header" style={{ ...normal, fontWeight: "600" }}>
      {work.repositoryId} · {work.assignment?.taskId ?? work.session}
    </Text>
    <Text style={{ ...small, color: needsReview(work) ? colors.statusWarning : colors.foregroundMuted }}>
      {work.state === "drift" ? "Scope changed or unavailable · review the worktree" :
        work.state === "stopped" ? "Stop verified · reconcile outstanding changes" :
        work.state === "blocked" ? "Dispatch blocked" : "Reservation " + work.state}
      {work.decision ? " · " + work.decision + " recorded" : ""}
    </Text>
    <Text selectable style={small}>{work.worker} · {work.writes.join(", ") || "Entire repository"}</Text>
    {!!work.contracts.length && <Text style={small}>Shared resources · {work.contracts.join(", ")}</Text>}
    {!!work.related?.length && <Text style={normal}>Same task title · check for duplicate work before continuing.</Text>}
    {blockers.map(row => <Text selectable key={row.attempt} style={normal}>
      {row.state === "released" ? "Review accepted base" : "Owner"} · {row.session} on {row.worker}
      {row.acceptedBase && " · " + row.acceptedBase + " · Receipt " + row.version}
    </Text>)}
    <Text style={small}>Base {work.base.slice(0, 10)} · Updated {new Date(work.updated).toLocaleString()}</Text>
    {work.drifted && work.state !== "released" && <Text style={small}>Entire repository held until changes are reconciled.</Text>}
    {work.decision && work.decision !== "consolidate" && <Text selectable style={small}>Work receipt · {work.version}</Text>}
    {work.decidedBy && <Text style={small}>Decision by authority · {work.decidedBy}</Text>}
    {work.acceptedBase && <Text selectable style={small}>Accepted commit · {work.acceptedBase}</Text>}
    {openTask && button("Open task", openTask)}
    {work.state === "blocked" && !work.decision && <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
      {button("Queue", () => select("queue"))}
      {button("Divide scope", () => select("split"))}
      {button("One owner", () => select("consolidate"))}
    </View>}
    {work.state === "stopped" && !proposal && button("Review output", () => select("release"))}
    {proposal && <>
      <Text style={normal}>{proposals[proposal]}</Text>
      {proposal === "release" ? <SettingsInput label="Accepted commit" initialValue={base} onChangeText={edit} /> :
        <Text style={small}>This records a proposal. It starts no work and transfers no permissions.</Text>}
      {button(proposal === "release" ? "Confirm release" : "Confirm proposal", () => update.mutate(proposal),
        proposal === "release" && !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(base))}
      {update.isError && <Text style={small}>Decision unavailable. Check the latest ownership and access.</Text>}
    </>}
  </View>;
}
