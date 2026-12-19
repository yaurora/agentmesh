import { useState } from "react";
import { useRpc, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import { useQueries } from "@tanstack/react-query";
import { Pressable, Text, View } from "react-native";
import { actionRpc, type Run } from "../shared/events";
import { Icon } from "@getpaseo/plugin/client/ui";
import { PulseButton } from "./pulse";

const windowMinutes = 15;
const pollIntervalMs = 10_000;

type Props = PluginSurfaceProps & {
  machineNames?: ReadonlyMap<string, string>; runs: Run[]; stale?: boolean;
  inspect?: (id: string, task: string) => void;
};

export function LiveSessions({ theme, host, machineNames, navigation, layout, stale, runs, inspect }: Props) {
  const [selected, choose] = useState("");
  const { colors, fontSize } = theme;
  const read = useRpc(actionRpc);
  const name = (peer: string) => machineNames?.get(peer) ?? peer;
  const sessions = runs.flatMap(run => run.tasks.flatMap(task => {
    const member = run.members.find(m => m.id === task.memberId);
    if (!member) return [];
    const peer = task.currentPeer ?? member.peerId;
    const key = JSON.stringify([host.id, run.id, run.lead, task.id, task.meshTaskId, task.assignmentRevision, peer, task.agentId]);
    const locked = !!stale || !!task.stale || !!task.pendingEffect;
    const enabled = !locked && !!task.meshTaskId && task.protocol === "mcp" && !!task.agentId && !!task.assignmentRevision;
    return [{ run, task, member, peer, key, locked, enabled }];
  }));
  const activity = useQueries({ queries: sessions.map(({ key, run, task, peer, enabled }) => ({
    queryKey: ["agentmesh", "live", key, enabled, key === selected],
    enabled, retry: false, gcTime: 0, refetchInterval: pollIntervalMs,
    queryFn: async () => {
      const { conversation } = await read({ meshTaskId: task.meshTaskId!, action: key === selected ? "activity" : "exchanges" });
      if (!conversation && key !== selected) return null;
      if (!conversation || conversation.worker !== task.agentId || conversation.meshTaskId !== task.meshTaskId ||
        conversation.lead !== run.lead || conversation.peerId !== peer || conversation.revision !== task.assignmentRevision)
        throw new Error("Session changed.");
      return conversation;
    },
  })) });
  const current = (index: number) => {
    const result = activity[index];
    return sessions[index]?.enabled && result?.isSuccess && result.isFetchedAfterMount && !result.isFetching ? result.data : undefined;
  };
  const now = Date.now();
  const recent = (at?: string) => at && Date.parse(at) <= now && now - Date.parse(at) <= windowMinutes * 60_000;
  const exchanges = (i: number) => current(i)?.exchanges?.filter(e => recent(e.at)) ?? [];
  const index = sessions.findIndex(s => s.key === selected);
  const focused = sessions[index];
  const conversation = current(index);
  const messages = conversation?.messages.filter(m => recent(m.at));
  const compact = layout.compact;
  const muted = { color: colors.foregroundMuted, fontSize: fontSize?.sm ?? 12 };
  const text = { color: colors.foreground, fontSize: fontSize?.base ?? 14 };
  const heading = { ...text, fontWeight: "600" as const };
  const row = { flexDirection: "row" as const, flexWrap: "wrap" as const, alignItems: "center" as const, gap: 8 };
  const panel = { padding: 16, gap: 14, borderWidth: 1, borderRadius: 14, borderColor: colors.border, backgroundColor: colors.surface1 };
  const node = { padding: 14, gap: 6, flexGrow: 1, flexShrink: 1, flexBasis: compact ? undefined : 148,
    borderRadius: 10, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface0 };
  return <View style={{ flexDirection: compact ? "column" : "row", flexWrap: "wrap", gap: 14 }}>
    {(!compact || !focused) && <View style={{ ...panel, flexGrow: 2, flexBasis: compact ? undefined : 460 }}>
      <View style={{ ...row, justifyContent: "space-between" }}>
        <Text style={{ ...muted, color: stale ? colors.statusWarning : colors.statusSuccess }}>{stale ? "Last confirmed" : "● Live"}</Text>
        <Text style={muted}>Last {windowMinutes} minutes</Text>
      </View>
      {!runs.length && <Text style={muted}>No active sessions</Text>}
      {runs.map(run => <View key={run.id} style={{ gap: 12 }}>
        <Text style={heading}>{run.title}</Text>
        {!run.schedule?.delivery && <Text style={muted}>No linked team</Text>}
        <View style={{ ...row, gap: 14, alignItems: "stretch" }}>
          {sessions.map(({ key, task, member, peer, locked, run: owner }, i) => {
            if (owner.id !== run.id) return null;
            const edges = exchanges(i);
            return <View key={key} style={{ flexDirection: compact ? "column" : "row", alignItems: "stretch",
              flexGrow: 1, flexBasis: compact || edges.length ? "100%" : 200, gap: 6 }}>
              {!!edges.length && <>
                <View style={node}>
                  <Text style={heading}>{run.lead}</Text>
                  <Text style={muted}>Lead · {name(run.owner)}</Text>
                </View>
                {edges.map(event => {
                  const sent = event.direction === "to-worker";
                  return <View key={event.direction} accessible
                    accessibilityLabel={sent ? run.lead + " → " + member.role : member.role + " → " + run.lead}
                    style={{ alignItems: "center", justifyContent: "center", padding: 6 }}>
                    <Text style={{ ...muted, color: colors.accent }}>{sent ? "Follow-up" : "Update"}</Text>
                    <Icon name={compact ? (sent ? "ArrowDown" : "ArrowUp") : (sent ? "ArrowRight" : "ArrowLeft")} size={20} color={colors.accent} />
                    <Text style={muted}>{new Date(event.at).toLocaleTimeString()}</Text>
                  </View>;
                })}
              </>}
              <Pressable accessibilityRole="button" accessibilityLabel={"Inspect session · " + task.title}
                accessibilityState={{ selected: key === selected }} onPress={() => choose(key === selected ? "" : key)}
                style={{ ...node, borderColor: key === selected ? colors.accent : colors.border,
                  backgroundColor: key === selected ? colors.surface2 : colors.surface0 }}>
                <Text style={heading}>{member.role}</Text>
                <Text style={text}>{task.title}</Text>
                <Text style={muted}>{name(peer)} · {locked ? "Last confirmed" : task.state.replace("_", " ")}</Text>
              </Pressable>
            </View>;
          })}
          {run.members.filter(m => !run.tasks.some(t => t.memberId === m.id)).map(m =>
            <Text key={m.id} style={muted}>{m.role} · Idle</Text>)}
        </View>
      </View>)}
    </View>}
    {focused && <View style={{ ...panel, flexGrow: 1, flexBasis: compact ? undefined : 245 }}>
      {compact && <PulseButton compact theme={theme} icon="ArrowLeft" label="Back to live graph" onPress={() => choose("")} />}
      <Text style={heading}>{focused.member.role}</Text>
      <Text style={muted}>Current task</Text>
      <Text style={text}>{focused.task.title}</Text>
      <Text style={muted}>{focused.task.projectId} · {name(focused.peer)}</Text>
      {exchanges(index).map(event => <Text key={event.direction} style={{ ...muted, color: colors.accent }}>
        {event.direction === "to-worker" ? focused.run.lead + " → " + focused.member.role : focused.member.role + " → " + focused.run.lead}
        {" · " + new Date(event.at).toLocaleTimeString()}
      </Text>)}
      <Text style={heading}>Recent activity</Text>
      {!conversation && <Text style={muted}>{focused.enabled && activity[index]?.isFetching ? "Checking access…" : "Conversation unavailable"}</Text>}
      {messages?.length === 0 && <Text style={muted}>No recent messages</Text>}
      {messages?.map((m, i) => <Text key={i} selectable style={muted}>{new Date(m.at!).toLocaleTimeString()} · {m.text}</Text>)}
      {conversation?.serverId && navigation && <PulseButton theme={theme} label="Open worker chat" compact
        onPress={() => navigation.openAgent({ agentId: conversation.worker, serverId: conversation.serverId })} />}
      <PulseButton theme={theme} compact label="Inspect assignment" disabled={focused.locked}
        onPress={() => inspect?.(focused.run.id, focused.task.id)} />
    </View>}
  </View>;
}
