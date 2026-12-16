import { useRpc, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { Pressable, Text, View } from "react-native";
import { actionRpc, type Task } from "../shared/events";

export type Decision = { decision: "allow" | "deny"; kind: string; at: string };

type Props = Pick<PluginSurfaceProps, "theme"> & { task: Task; scope: string; decision?: Decision };

export function Conversation({ task, decision, scope, theme: { colors, fontSize } }: Props) {
  const [open, setOpen] = useState(false);
  const inspect = useRpc(actionRpc);
  const { meshTaskId, assignmentRevision, peerId } = task;
  const query = useQuery({
    queryKey: ["agentmesh", "conversation", scope, assignmentRevision, task.pendingPermission?.permissionId],
    queryFn: async () => {
      const { conversation } = await inspect({ meshTaskId, action: "activity" });
      if (!conversation || conversation.meshTaskId !== meshTaskId || conversation.peerId !== peerId ||
          conversation.revision !== assignmentRevision) throw new Error("Refresh the current attempt.");
      return conversation;
    },
    enabled: open, retry: false, refetchInterval: 15_000, gcTime: 0,
  });
  const detail = { color: colors.foregroundMuted, fontSize: fontSize?.sm ?? 13 };
  const button = (label: string, press: () => void) =>
    <Pressable accessibilityRole="button" accessibilityLabel={label} onPress={press}
      style={{ minHeight: 44, justifyContent: "center", paddingHorizontal: 8 }}>
      <Text style={{ color: colors.accent, fontWeight: "600" }}>{label}</Text>
    </Pressable>;
  if (!open) return button("Conversation", () => setOpen(true));
  const current = !query.isFetching && !query.isError && query.data;
  return <View style={{ gap: 8, padding: 12, backgroundColor: colors.surface2, borderRadius: 10 }}>
    <Text accessibilityRole="header" style={{ color: colors.foreground, fontWeight: "600" }}>Conversation</Text>
    {query.isFetching && <Text style={detail}>Checking access…</Text>}
    {query.isError && <Text style={{ color: colors.statusWarning }}>Conversation unavailable. Check the current attempt and access.</Text>}
    {current && <>
      <Text selectable style={detail}>Worker · {current.worker} · {peerId}</Text>
      <Text selectable style={detail}>Lead · {current.lead} · Revision {assignmentRevision}</Text>
      {!current.messages.length && <Text style={detail}>No shared messages in recent activity.</Text>}
      {current.messages.map(({ text, at }, i) => <View key={i} style={{ gap: 4, padding: 10,
        backgroundColor: colors.surface1, borderRadius: 8 }}>
        <Text style={detail}>{current.worker} → {current.lead}{at && " · " + new Date(at).toLocaleString()}</Text>
        <Text selectable style={{ color: colors.foreground }}>{text}</Text>
      </View>)}
      {decision && <Text style={detail}>You {decision.decision === "allow" ? "allowed" : "denied"} · {decision.kind} · {new Date(decision.at).toLocaleString()}</Text>}
      {task.pendingPermission && <Text style={{ color: colors.statusWarning }}>
        {current.worker} → You · {task.pendingPermission.title ?? task.pendingPermission.toolName}
      </Text>}
    </>}
    <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
      {button("Close conversation", () => setOpen(false))}
      {!query.isFetching && button("Refresh conversation", () => void query.refetch())}
    </View>
  </View>;
}
