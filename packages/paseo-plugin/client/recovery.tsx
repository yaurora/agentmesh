import { useRpc, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import { useMutation } from "@tanstack/react-query";
import { useState } from "react";
import { Pressable, Text, View } from "react-native";
import { coverage } from "./graph";
import type { Run } from "../shared/events";
import { recoveryRpc, type RecoveryAction } from "../shared/recovery";

type Props = PluginSurfaceProps & { machineNames?: ReadonlyMap<string, string>; run: Run; task: Run["tasks"][number]; stale?: boolean };

export function Recovery(props: Props) {
  const { task, host, run } = props;
  if (!task.meshTaskId || !["working", "input_required", "failed"].includes(task.state)) return null;
  if (props.stale) return <Text style={{ color: props.theme.colors.statusWarning }}>
    Reconnecting to the current attempt. Recovery waits for stop confirmation.
  </Text>;
  if (task.pendingEffect || run.cancelRequested) return <Text style={{ color: props.theme.colors.statusWarning }}>
    Recovery paused · {run.cancelRequested ? "Cancellation requested" : "Reconcile the original operation first"}
  </Text>;
  if (task.stale && (task.state === "input_required" || coverage(task) !== "Verified off machine")) return <Text style={{ color: props.theme.colors.statusWarning }}>
    Waiting for stop confirmation · Reconnect to verify the original attempt.
  </Text>;
  const key = [host.id, run.id, run.revision, task.meshTaskId, task.state, task.updatedAt, task.checkpoint?.digest, task.checkpoint?.acknowledgedAt, task.checkpoint?.availability, task.stale].join(":");
  return <Attempt {...props} key={key} meshTaskId={task.meshTaskId} />;
}

function Attempt({ run, task, machineNames, meshTaskId, theme: { colors, fontSize } }: Props & { meshTaskId: string }) {
  const submit = useRpc(recoveryRpc);
  const action = useMutation({ mutationFn: (request: RecoveryAction) => submit(request), retry: false });
  const source = task.attempts.find(a => a.meshTaskId === meshTaskId)?.peerId ?? "";
  const [details, show] = useState(false);
  const [acknowledged, acknowledge] = useState(false);
  const scope = { runId: run.id, taskId: task.id, meshTaskId, revision: run.revision };
  const detail = { color: colors.foregroundMuted, fontSize: fontSize?.sm ?? 12 };
  const normal = { color: colors.foreground, fontSize: fontSize?.base ?? 14 };
  const reply = action.data;
  const plan = reply?.status === "prepared" ? reply : undefined;
  const inspection = reply?.status === "inspected" && reply.digest === task.checkpoint?.digest &&
    coverage(task) === "Verified off machine" ? reply : undefined;
  const saved = reply?.status === "saved" ? reply : plan ?? inspection ?? task.checkpoint;
  function button(label: string, request: RecoveryAction, disabled = false) {
    return <Pressable key={label} accessibilityLabel={label} accessibilityRole="button" disabled={disabled || action.isPending}
      accessibilityState={{ disabled: disabled || action.isPending }}
      style={{ padding: 12, minHeight: 44, justifyContent: "center", backgroundColor: colors.surface2, borderRadius: 8 }}
      onPress={() => { acknowledge(false); action.mutate(request); }}>
      <Text style={disabled || action.isPending ? detail : { ...normal, fontWeight: "600" }}>{label}</Text>
    </Pressable>;
  }
  if (reply?.status === "started") return <Text style={normal}>Replacement requested. Checking the current owner…</Text>;
  const affected = run.tasks.filter(item => item.waiting.includes(task.id)).map(item => item.title);
  return <View style={{ gap: 9, paddingTop: 12, borderTopWidth: 1, borderColor: colors.border }}>
    <Text style={{ ...normal, fontWeight: "600" }} accessibilityRole="header">Recovery</Text>
    {!!affected.length && <Text style={detail}>Waiting on this task · {affected.join(", ")}</Text>}
    {task.stale && <View style={{ gap: 5 }}>
      <Text style={{ ...normal, color: colors.statusWarning }}>Waiting for stop confirmation</Text>
      <Text style={detail}>Independent isolation required if the worker stays offline. This host can wait for reconnection.</Text>
    </View>}
    {saved && <>
      {coverage(task) === "Verified off machine" && button("Inspect saved brief", { ...scope, action: "inspect" })}
      <Pressable accessibilityRole="button" accessibilityLabel="Checkpoint details" accessibilityState={{ expanded: details }}
        onPress={() => show(!details)} style={{ minHeight: 44, justifyContent: "center" }}>
        <Text style={{ ...normal, fontWeight: "600" }}>{details ? "Hide checkpoint details" : "Checkpoint details"} · {saved.tree.slice(0, 10)}</Text>
      </Pressable>
      {details && <View style={{ gap: 6 }}>
        <Text selectable style={detail}>Base · {saved.base}</Text>
        <Text selectable style={detail}>Tree · {saved.tree}</Text>
        <Text selectable style={detail}>Digest · {saved.digest}</Text>
        {saved.acknowledgedAt && <Text style={detail}>Acknowledged · {new Date(saved.acknowledgedAt).toLocaleString()}</Text>}
      </View>}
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
    {task.state !== "failed" && !task.stale ? <>
      <Text style={detail}>Reconnect follows the existing attempt. Checkpoints require a safe point.</Text>
      {button("Request checkpoint", { ...scope, action: "capture" })}
    </> : <>
      <Text style={detail}>Last owner · {machineNames?.get(source) ?? source} · {task.projectId} · {task.confirmedProvider ?? "Unknown provider"}</Text>
      <Text style={detail}>Requires a verified checkpoint, stop confirmation and recovery mappings on both hosts.</Text>
      {!saved && !task.stale && button("Request checkpoint", { ...scope, action: "capture" })}
      {reply?.status === "eligible" && <View style={{ gap: 6 }}>
        {reply.issues.includes("denied") && <Text style={{ color: colors.statusWarning }}>
          Access denied on some machines. Check mesh credentials and inspection policy.
        </Text>}
        {reply.issues.includes("unavailable") && <Text style={{ color: colors.statusWarning }}>
          Could not reach or verify some machines. Check their connections and refresh.
        </Text>}
        {reply.destinations.length > 0 ? <Text style={detail}>Eligible machine · project · provider</Text> :
          !reply.issues.length && <Text style={detail}>No verified destination. Check the Git base, project access, capacity and handoff grants.</Text>}
        {reply.destinations.map(destination => button(
          "Select " + [destination.peerId, destination.projectId, destination.provider].join(" · "),
          { ...scope, action: "prepare", destination }))}
      </View>}
      {plan ? <>
        <Text style={{ ...normal, fontWeight: "600" }}>Review handoff · {task.title}</Text>
        <Text style={detail}>Stop proof required · Confirmation checks the original worker again before starting a replacement.</Text>
        <Text style={detail}>From {plan.previousPeer} · {task.confirmedProvider ?? "Unknown provider"}</Text>
        <Text style={normal}>Fresh attempt · {plan.destination.peerId} · {plan.destination.projectId} · {plan.destination.provider}</Text>
        <Text style={{ color: colors.statusWarning }}>{plan.uncovered ? "Newer work at risk" : "Later edits are not covered"} · {plan.capturedAt
          ? "Since " + new Date(plan.capturedAt).toLocaleString() : "Capture time unknown"}</Text>
        <Text style={detail}>Checks to verify · {plan.remainingChecks.join(" · ") || "Review the restored work"}</Text>
        <Text style={detail}>Effects to reconcile · {plan.effects.join(" · ") || "Check outstanding writes and deployments"}</Text>
        <Text style={detail}>Reported effects are untrusted. Verify independently. Previous permissions will not transfer.</Text>
        <Pressable accessibilityRole="checkbox" accessibilityLabel="External effects reconciled"
          accessibilityState={{ checked: acknowledged }} disabled={action.isPending}
          onPress={() => acknowledge(!acknowledged)} style={{ minHeight: 44, padding: 12, borderRadius: 9,
            backgroundColor: colors.surface1, borderWidth: 1, borderColor: acknowledged ? colors.accent : colors.border }}>
          <Text style={normal}>{acknowledged ? "☑" : "☐"} I verified all external effects. None remain uncertain.</Text>
        </Pressable>
        {button("Confirm recovery", { ...scope, action: "confirm", destination: plan.destination,
          effectsResolved: true, planId: plan.planId }, !acknowledged)}
        <Pressable accessibilityRole="button" accessibilityLabel="Discard plan" disabled={action.isPending}
          onPress={() => { action.reset(); acknowledge(false); }} style={{ paddingVertical: 8 }}>
          <Text style={{ color: colors.accent }}>Discard plan</Text>
        </Pressable>
      </> : button(reply?.status === "eligible" ? "Refresh destinations" : "Review recovery",
        { ...scope, action: "destinations" }, !saved)}
    </>}
    {action.isPending && <Text style={detail}>Checking the current attempt…</Text>}
    {reply?.status === "blocked" && <Text style={{ color: colors.statusWarning }}>{reply.reason}</Text>}
    {action.isError && <Text style={{ color: colors.statusWarning }}>Check access and refresh the current attempt.</Text>}
  </View>;
}
