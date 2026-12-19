import { useState } from "react";
import { useRpc, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import { useQuery } from "@tanstack/react-query";
import { Pressable, Text, View } from "react-native";
import { actionRpc, type Run } from "../shared/events";
import { PulseButton } from "./pulse";

const windowMinutes = 15;
const pollIntervalMs = 10_000;

type Props = PluginSurfaceProps & {
  machineNames?: ReadonlyMap<string, string>; runs: Run[]; stale?: boolean;
  inspect?: (id: string, task: string) => void;
};

export function LiveSessions(props: Props) {
  const [selected, choose] = useState("");
  const { theme: { colors, fontSize }, runs } = props;
  const muted = { color: colors.foregroundMuted, fontSize: fontSize?.sm ?? 12 };
  return <View style={{ gap: 10 }}>
    <Text style={muted}>Last {windowMinutes} minutes · Confirmed exchanges</Text>
    {!runs.length && <Text style={muted}>No active sessions</Text>}
    {runs.map(run => <View key={run.id} style={{ gap: 8 }}>
      <Text style={{ color: colors.foreground, fontSize: fontSize?.base ?? 14, fontWeight: "600" }}>{run.title}</Text>
      {run.members.map(member => {
        const tasks = run.tasks.filter(t => t.memberId === member.id);
        return <View key={member.id} style={{ gap: 6 }}>
          {!tasks.length && <Text style={muted}>{member.role} · Idle</Text>}
          {tasks.map(task => {
            const key = JSON.stringify([run.id, task.id, task.meshTaskId]);
            return <Session {...props} key={key} run={run} task={task} member={member} selected={selected === key}
              select={() => choose(selected === key ? "" : key)} />;
          })}
        </View>;
      })}
    </View>)}
  </View>;
}

function Session({ theme, host, machineNames, navigation, stale, run, member, task, selected, select, inspect }: Props & {
  run: Run; task: Run["tasks"][number]; member: Run["members"][number]; selected: boolean; select: () => void;
}) {
  const { colors, fontSize } = theme;
  const muted = { color: colors.foregroundMuted, fontSize: fontSize?.sm ?? 12 };
  const peer = task.currentPeer ?? member.peerId;
  const read = useRpc(actionRpc);
  const locked = !!stale || !!task.stale || !!task.pendingEffect;
  const enabled = !locked && !!task.meshTaskId && task.protocol === "mcp" && !!task.agentId && !!task.assignmentRevision;
  const query = useQuery({
    queryKey: ["agentmesh", host.id, "live", run.id, run.lead, task.meshTaskId, task.assignmentRevision, peer, task.agentId, enabled],
    enabled, retry: false, gcTime: 0, refetchInterval: pollIntervalMs,
    queryFn: async () => {
      const { conversation } = await read({ meshTaskId: task.meshTaskId!, action: "activity" });
      if (!conversation || conversation.worker !== task.agentId || conversation.meshTaskId !== task.meshTaskId ||
        conversation.lead !== run.lead || conversation.peerId !== peer || conversation.revision !== task.assignmentRevision)
        throw new Error("Session changed.");
      return conversation;
    },
  });
  const current = enabled && query.isSuccess && !query.isFetching && query.isFetchedAfterMount ? query.data : undefined;
  const now = Date.now();
  const recent = (at?: string) => at && Date.parse(at) <= now && now - Date.parse(at) <= windowMinutes * 60_000;
  // A relayed progress event names its actual source. A transcript alone has no addressee.
  const relay = current && task.relayed && recent(task.relayed.asOf) ? task.relayed : undefined;
  return <View style={{ padding: 12, gap: 6, borderRadius: 10, backgroundColor: colors.surface0, borderWidth: 1,
    borderColor: selected ? colors.accent : colors.border }}>
    <Pressable accessibilityRole="button" accessibilityLabel={"Inspect session · " + task.title}
      accessibilityState={{ expanded: selected }} onPress={select} style={{ gap: 6, minHeight: 44 }}>
      <Text style={{ color: colors.foreground, fontSize: fontSize?.base ?? 14 }}>{member.role} · {task.title}</Text>
      <Text style={muted}>{machineNames?.get(peer) ?? peer} · {locked ? "Last confirmed" : task.state} · {task.agentId ?? "Awaiting session"}</Text>
    </Pressable>
    {relay && <Text style={{ ...muted, color: colors.accent }}>{relay.role} ({machineNames?.get(relay.peerId) ?? relay.peerId}) → {member.role} · {relay.phase} · {new Date(relay.asOf).toLocaleTimeString()}</Text>}
    {selected && <>
      {current ? current.messages.filter(m => recent(m.at)).map((m, i) =>
        <Text key={i} selectable style={muted}>{new Date(m.at!).toLocaleTimeString()} · {m.text}</Text>)
        : <Text style={muted}>{enabled && query.isFetching ? "Checking access…" : "Conversation unavailable"}</Text>}
      {current && navigation && <PulseButton theme={theme} label="Open lead chat" compact onPress={() => navigation.openAgent({ agentId: current.lead })} />}
      <PulseButton theme={theme} compact label="Inspect assignment" disabled={locked} onPress={() => inspect?.(run.id, task.id)} />
    </>}
  </View>;
}
