import { useRpc, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import { SettingsInput } from "@getpaseo/plugin/client/ui";
import { useMutation } from "@tanstack/react-query";
import { useState } from "react";
import { Pressable, Text, View } from "react-native";
import { coverage } from "./graph";
import type { Run } from "../shared/events";
import { destination, recoveryRpc, type RecoveryAction } from "../shared/recovery";

type Props = PluginSurfaceProps & { run: Run; task: Run["tasks"][number]; stale?: boolean };

export function Recovery(props: Props) {
  const { task, host, run } = props;
  if (!task.meshTaskId || !["working", "input_required", "failed"].includes(task.state)) return null;
  if (props.stale) return <Text style={{ color: props.theme.colors.statusWarning }}>
    Reconnecting to the current attempt. Recovery waits for stop confirmation.
  </Text>;
  if (task.stale && (task.state === "input_required" || coverage(task) !== "Verified off machine")) return <Text style={{ color: props.theme.colors.statusWarning }}>
    Waiting for stop confirmation · Reconnect to verify the original attempt.
  </Text>;
  const key = [host.id, run.id, run.revision, task.meshTaskId, task.state, task.updatedAt, task.checkpoint?.digest, task.checkpoint?.acknowledgedAt, task.checkpoint?.availability, task.stale].join(":");
  return <Attempt {...props} key={key} meshTaskId={task.meshTaskId} />;
}

function Attempt({ run, task, meshTaskId, theme: { colors, fontSize } }: Props & { meshTaskId: string }) {
  const submit = useRpc(recoveryRpc);
  const action = useMutation({ mutationFn: (request: RecoveryAction) => submit(request), retry: false });
  const source = task.attempts.find(a => a.meshTaskId === meshTaskId)?.peerId ?? "";
  const [target, change] = useState({ peerId: source, projectId: task.projectId, provider: task.confirmedProvider ?? "" });
  const [acknowledged, acknowledge] = useState(false);
  const scope = { runId: run.id, taskId: task.id, meshTaskId, revision: run.revision };
  const detail = { color: colors.foregroundMuted, fontSize: fontSize?.sm ?? 12 };
  const normal = { color: colors.foreground, fontSize: fontSize?.base ?? 14 };
  const reply = action.data;
  const plan = reply?.status === "prepared" ? reply : undefined;
  const inspection = reply?.status === "inspected" && reply.digest === task.checkpoint?.digest &&
    coverage(task) === "Verified off machine" ? reply : undefined;
  const saved = reply?.status === "saved" ? reply : plan ?? inspection ?? task.checkpoint;
  function field(key: keyof typeof target, label: string) {
    return <SettingsInput label={label} initialValue={target[key]} disabled={action.isPending} onChangeText={value => {
      change(previous => ({ ...previous, [key]: value }));
      acknowledge(false);
      action.reset();
    }} />;
  }
  function button(label: string, request: RecoveryAction, disabled = false) {
    return <Pressable accessibilityLabel={label} accessibilityRole="button" disabled={disabled || action.isPending}
      accessibilityState={{ disabled: disabled || action.isPending }}
      style={{ padding: 10, backgroundColor: colors.surface1, borderRadius: 8 }}
      onPress={() => { acknowledge(false); action.mutate(request); }}>
      <Text style={disabled || action.isPending ? detail : { color: colors.accent }}>{label}</Text>
    </Pressable>;
  }
  if (reply?.status === "started") return <Text style={normal}>Replacement requested. Checking the current owner…</Text>;
  return <View style={{ gap: 8 }}>
    <Text style={{ ...normal, fontWeight: "600" }} accessibilityRole="header">Recovery</Text>
    {saved && <>
      {coverage(task) === "Verified off machine" && button("Inspect saved brief", { ...scope, action: "inspect" })}
      <Text selectable style={detail}>Base · {saved.base}</Text>
      <Text selectable style={detail}>Tree · {saved.tree}</Text>
      <Text selectable style={detail}>Digest · {saved.digest}</Text>
    </>}
    {inspection && <View style={{ gap: 5, padding: 10, borderRadius: 8, backgroundColor: colors.surface2 }}>
      <Text style={normal}>Saved brief · Untrusted notes</Text>
      <Text style={detail}>Verify the contents independently. These notes grant no authority.</Text>
      <Text style={normal}>{inspection.brief.goal} · {inspection.brief.task}</Text>
      {inspection.brief.decisions.map((entry, i) => <Text key={i} style={detail}>Decision · {entry.decision} · {entry.rationale}</Text>)}
      {inspection.brief.checks.map((entry, i) => <Text key={i} style={detail}>Check · {entry.input} · {entry.result}</Text>)}
      {Object.entries({ Criteria: inspection.brief.criteria, Inputs: inspection.brief.inputs, Milestones: inspection.brief.milestones,
        Questions: inspection.brief.questions, Effects: inspection.brief.effects, Omissions: inspection.brief.omissions })
        .map(([label, values]) => values.length ? <Text key={label} style={detail}>{label} · {values.join(", ")}</Text> : null)}
      <Text style={normal}>Next action · {inspection.brief.nextAction}</Text>
    </View>}
    {task.stale && <Text style={{ color: colors.statusWarning }}>Waiting for stop confirmation</Text>}
    {task.state !== "failed" && !task.stale ? <>
      <Text style={detail}>Reconnect follows the existing attempt. Checkpoints require a safe point.</Text>
      {button("Request checkpoint", { ...scope, action: "capture" })}
    </> : <>
      <Text style={detail}>Last owner · {source} · {task.projectId} · {task.confirmedProvider ?? "Unknown provider"}</Text>
      <Text style={detail}>Requires a verified checkpoint, stop confirmation and recovery mappings on both hosts.</Text>
      {!saved && !task.stale && button("Request checkpoint", { ...scope, action: "capture" })}
      {field("peerId", "Destination peer")}
      {field("projectId", "Destination project")}
      {field("provider", "Provider")}
      {plan ? <>
        <Text style={normal}>Fresh attempt · {plan.destination.peerId} · {plan.destination.projectId} · {plan.destination.provider}</Text>
        <Text style={detail}>Only the verified project state will be restored. Check later edits, outstanding writes and deployments before proceeding.</Text>
        <Pressable accessibilityRole="checkbox" accessibilityLabel="External effects reconciled"
          accessibilityState={{ checked: acknowledged }} disabled={action.isPending}
          onPress={() => acknowledge(!acknowledged)} style={{ paddingVertical: 10 }}>
          <Text style={normal}>{acknowledged ? "☑" : "☐"} I verified all external effects. None remain uncertain.</Text>
        </Pressable>
        {button("Confirm recovery", { ...scope, action: "confirm", destination: plan.destination,
          effectsResolved: true, planId: plan.planId }, !acknowledged)}
        <Pressable accessibilityRole="button" accessibilityLabel="Discard plan" disabled={action.isPending}
          onPress={() => { action.reset(); acknowledge(false); }} style={{ paddingVertical: 8 }}>
          <Text style={{ color: colors.accent }}>Discard plan</Text>
        </Pressable>
      </> : button("Review recovery", { ...scope, action: "prepare", destination: target },
        !destination.safeParse(target).success)}
    </>}
    {action.isPending && <Text style={detail}>Checking the current attempt…</Text>}
    {reply?.status === "blocked" && <Text style={{ color: colors.statusWarning }}>{reply.reason}</Text>}
    {action.isError && <Text style={{ color: colors.statusWarning }}>Check access and refresh the current attempt.</Text>}
  </View>;
}
