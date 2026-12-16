import { useRpc, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import { SettingsInput, SettingsSelect } from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { Text, View, Pressable } from "react-native";
import { knowledgeRpc, lessonDays, lessonLifetime, lessonKinds, maxClaim, type KnowledgeCommand } from "../shared/knowledge";
import type { Run } from "../shared/events";

type Props = Pick<PluginSurfaceProps, "host" | "theme"> & { run: Run; stale?: boolean };
type Kind = Extract<KnowledgeCommand, { action: "propose" }>["kind"];

function formatMetric(value: number | null, unit: string) {
  if (value === null) return "Unavailable";
  return unit === "ratio" ? (value * 100).toFixed(1) + "%" : value.toFixed(2) + " " + unit;
}

export function Knowledge(props: Props) {
  const [open, toggle] = useState(false);
  const [selection, select] = useState("");
  const projects = [...new Set(props.run.tasks.map(task => task.projectId))];
  const projectId = projects.find(id => id === selection) ?? projects[0];
  if (!projectId || props.stale) return null;
  const { colors } = props.theme;
  return <View style={{ gap: 8 }}>
    <Pressable accessibilityRole="button" accessibilityLabel="Knowledge and outcomes"
      accessibilityState={{ expanded: open }} onPress={() => toggle(!open)} style={{ paddingVertical: 8 }}>
      <Text style={{ color: colors.foreground, fontSize: 14 }}>Knowledge and outcomes {open ? "−" : "+"}</Text>
    </Pressable>
    {open && <>
      {projects.length > 1 && <SettingsSelect label="Project" value={projectId} onValueChange={select}
        options={projects.map(value => ({ value, label: value }))} />}
      <ProjectKnowledge key={[props.host.id, props.run.id, projectId].join(":")} {...props} projectId={projectId} />
    </>}
  </View>;
}

function ProjectKnowledge({ theme: { colors }, run, host, projectId }: Props & { projectId: string }) {
  const invoke = useRpc(knowledgeRpc);
  const [claim, write] = useState("");
  const [draftKey, resetDraft] = useState(0);
  const trimmed = claim.trim();
  const [kind, setKind] = useState<Kind>("decision");
  const [selected, select] = useState("");
  const [search, filter] = useState("");
  const scope = { runId: run.id, projectId };
  const query = useQuery({
    queryKey: ["agentmesh", host.id, knowledgeRpc.name, run.id, projectId, run.revision],
    queryFn: () => invoke({ ...scope, action: "inspect" }), retry: false, gcTime: 0, refetchInterval: 10_000,
  });
  const change = useMutation({
    mutationFn: (command: KnowledgeCommand) => invoke(command),
    onSettled: () => query.refetch(),
    onSuccess: (_, command) => {
      if (command.action === "propose") {
        write(current => current.trim() === command.claim ? "" : current);
        resetDraft(key => key + 1);
      }
    },
  });
  const text = { color: colors.foreground, fontSize: 14 };
  const detail = { color: colors.foregroundMuted, fontSize: 12 };
  if (query.isError) return <Text style={detail}>Knowledge unavailable. Check project access and reconnect.</Text>;
  if (!query.data) return <Text style={detail}>Reading project evidence…</Text>;
  const { lessons, metrics, source, from, observedAt, windowMs } = query.data;
  const matches = lessons.filter(item => item.status !== "revoked" &&
    [item.kind, item.claim, ...item.revisions].join(" ").toLowerCase().includes(search.trim().toLowerCase()));
  const action = (label: string, command: KnowledgeCommand) => <Pressable accessibilityRole="button"
    accessibilityLabel={label} disabled={change.isPending} onPress={() => change.mutate(command)} style={{ padding: 8 }}>
    <Text style={{ ...text, color: colors.foreground }}>{label}</Text>
  </Pressable>;
  return <View style={{ gap: 8 }}>
    <Text style={{ ...text, fontWeight: "600" }} accessibilityRole="header">Knowledge · {projectId}</Text>
    <Text style={detail}>Local only. Reuse approved lessons at their verified revision.</Text>
    <SettingsInput label="Search lessons or revisions" initialValue="" onChangeText={filter} />
    {!matches.length && <Text style={detail}>No matching lessons.</Text>}
    {matches.map(item => <View key={item.id} style={{ gap: 4, backgroundColor: colors.surface2, borderRadius: 8, padding: 10 }}>
      <Text style={text}>{item.kind} · {item.status}</Text>
      <Text selectable style={text}>{item.claim}</Text>
      <Text selectable style={detail}>Revision · {item.revisions.join(", ")}</Text>
      {item.sources.map(ref => <Text selectable key={ref.id} style={detail}>Run {ref.id} · {ref.digest}</Text>)}
      {item.reviewedAt && <Text style={detail}>Reviewed by {item.reviewer} · {new Date(item.reviewedAt).toISOString()}</Text>}
      <Text style={detail}>Expires · {new Date(item.expiresAt).toISOString()}</Text>
      <View style={{ flexDirection: "row", flexWrap: "wrap" }}>
        {item.status === "proposed" && action("Approve for local use", { ...scope, action: "approve", id: item.id, version: item.version })}
        {action("Revoke", { ...scope, action: "revoke", id: item.id, version: item.version })}
      </View>
    </View>)}
    {source ? <>
      <Text selectable style={detail}>Verified integration · {source.head}</Text>
      <SettingsSelect label="Lesson type" value={kind} onValueChange={value => setKind(value as Kind)}
        options={lessonKinds.map(value => ({ label: value, value }))} />
      <SettingsInput key={draftKey} label="Lesson without secrets, logs or commands" initialValue={claim} onChangeText={write} />
      {trimmed.length > maxClaim && <Text style={detail}>Shorten the lesson to {maxClaim} characters.</Text>}
      {trimmed.length > 0 && trimmed.length <= maxClaim &&
        action("Propose for " + lessonDays + " days", { ...scope, action: "propose", digest: source.digest, kind, claim: trimmed,
          expiresAt: observedAt + lessonLifetime })}
    </> : <Text style={detail}>A current passing integration candidate is required to propose a lesson.</Text>}
    {change.isError && <Text style={{ ...detail, color: colors.statusDanger }}>Review the current source and lesson before retrying.</Text>}
    <Text style={{ ...text, fontWeight: "600" }} accessibilityRole="header">Outcomes · {projectId}</Text>
    <Text style={detail}>{new Date(from).toISOString()} to {new Date(observedAt).toISOString()} · defect window {windowMs / 86_400_000} days</Text>
    {metrics.map(metric => <View key={metric.id} style={{ gap: 4 }}>
      <Pressable accessibilityRole="button" accessibilityLabel={metric.name} accessibilityState={{ expanded: selected === metric.id }}
        onPress={() => select(selected === metric.id ? "" : metric.id)} style={{ paddingVertical: 8 }}>
        <Text style={text}>{metric.name} · {formatMetric(metric.value, metric.unit)}</Text>
      </Pressable>
      {selected === metric.id && <>
        <Text style={detail}>{metric.event} · {metric.numerator ?? "—"} / {metric.denominator} · Missing · {metric.missing}</Text>
        <Text selectable style={detail}>{metric.changeIds.length ? metric.changeIds.join(", ") : "No eligible records"}</Text>
      </>}
    </View>)}
  </View>;
}
