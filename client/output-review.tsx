import { useMutation } from "@tanstack/react-query";
import { useRpc, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import { Pressable, Text, View } from "react-native";
import type { Run } from "../shared/events";
import { acceptOutputRpc, combineRpc } from "../shared/quality";

export function OutputReview({ run, task, theme: { colors } }: PluginSurfaceProps & { run: Run; task: Run["tasks"][number] }) {
  const send = useRpc(acceptOutputRpc);
  const { meshTaskId, reviewDigest, outputHead: head, pendingEffect } = task;
  const accept = useMutation({ mutationFn: () => send({ runId: run.id, revision: run.revision,
    taskId: task.id, meshTaskId: meshTaskId!, head: head!, reviewDigest: reviewDigest! }), retry: false });
  const detail = { fontSize: 13, color: colors.foregroundMuted };
  if (pendingEffect) return <View style={{ gap: 6 }}>
    <Text style={{ color: colors.statusWarning }}>Unknown {pendingEffect.kind} outcome · {pendingEffect.owner}</Text>
    <Text style={detail}>Check the original receipt with the broker for {pendingEffect.projectId}. Do not repeat the operation.</Text>
    <Text selectable style={detail}>{pendingEffect.operationId}</Text>
  </View>;
  if (!meshTaskId || !head || !reviewDigest || task.stale || task.state !== "completed") return null;
  return <View style={{ gap: 6 }}>
    <Text style={{ color: colors.foreground }}>{task.acceptedHead ? "Output accepted" : "Review this output"}</Text>
    <Text selectable style={detail}>{head}</Text>
    {task.criteria?.map((title, index) => <Text key={index} style={detail}>• {title}</Text>)}
    {!task.acceptedHead && <>
      <Text style={detail}>Confirm all criteria on this commit before dependent tasks use it. Combined checks and release remain separate.</Text>
      <Pressable accessibilityRole="button" accessibilityLabel="Accept reviewed output" disabled={accept.isPending}
        onPress={() => accept.mutate()} style={{ paddingVertical: 12 }}>
        <Text style={{ color: colors.accent }}>Accept reviewed output</Text>
      </Pressable>
      {accept.isError && <Text style={{ color: colors.statusWarning }}>Refresh the assignment and review the current commit.</Text>}
    </>}
  </View>;
}

export function CombinationReview({ run, choice, theme: { colors } }: PluginSurfaceProps & {
  run: Run; choice: NonNullable<Run["combinations"]>[number];
}) {
  const combine = useRpc(combineRpc);
  const request = useMutation({ retry: false, mutationFn: () =>
    combine({ runId: run.id, revision: run.revision, digest: choice.digest }) });
  const detail = { fontSize: 13, color: colors.foregroundMuted };
  const head = choice.head ?? request.data?.head;
  return <View style={{ gap: 6 }}>
    <Text style={{ color: colors.foreground }}>{choice.projectId} · {choice.consumers.join(", ") || "Final review"}</Text>
    {choice.inputs.map(input => <Text key={input.taskId} selectable style={detail}>{input.taskId} · {input.head}</Text>)}
    {head ? <Text selectable style={detail}>Combined revision · {head}</Text> : <>
      <Text style={detail}>Create a local commit without moving branches or pushing. All inputs must be available here.</Text>
      <Pressable accessibilityRole="button" accessibilityLabel="Combine reviewed outputs" disabled={request.isPending}
        onPress={() => request.mutate()} style={{ paddingVertical: 12 }}>
        <Text style={{ color: colors.accent }}>Combine reviewed outputs</Text>
      </Pressable>
      {request.isError && <Text style={{ color: colors.statusWarning }}>Refresh the plan and check local commits, changed paths and conflicts.</Text>}
    </>}
    {!!choice.consumers.length && <Text style={detail}>Each assigned machine must have the combined commit before it can start.</Text>}
  </View>;
}
