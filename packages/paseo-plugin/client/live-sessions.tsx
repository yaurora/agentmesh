import { useState } from "react";
import { useRpc, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import { useQueries, useQuery } from "@tanstack/react-query";
import { Pressable, Text, View } from "react-native";
import type { PersistentTeam } from "../shared/teams";
import { actionRpc, type Run } from "../shared/events";
import { Icon } from "@getpaseo/plugin/client/ui";
import { PulseButton } from "./pulse";

const windowMinutes = 15;
const pollIntervalMs = 10_000;

type Props = PluginSurfaceProps & {
  machineNames?: ReadonlyMap<string, string>; runs: Run[]; stale?: boolean;
  team?: PersistentTeam; initialSession?: string;
  inspect?: (id: string, task: string, session: string) => void;
};

export function WorkerChat({ host, theme, navigation, task, run, peer, preview }: PluginSurfaceProps & {
  task: Run["tasks"][number]; run: Run; peer: string; preview?: boolean;
}) {
  const read = useRpc(actionRpc);
  const enabled = !!task.meshTaskId && !!task.agentId && !!task.assignmentRevision && task.protocol === "mcp" &&
    !task.stale && !task.pendingEffect && task.state !== "submitted";
  const result = useQuery({
    queryKey: ["agentmesh", host.id, "worker-chat", run.id, run.lead, task.meshTaskId, task.agentId, task.assignmentRevision, peer],
    enabled, retry: false, gcTime: 0, refetchInterval: pollIntervalMs,
    queryFn: async () => {
      const { conversation } = await read({ meshTaskId: task.meshTaskId!, action: "activity" });
      if (!conversation || conversation.lead !== run.lead || conversation.worker !== task.agentId ||
        conversation.revision !== task.assignmentRevision || conversation.meshTaskId !== task.meshTaskId ||
        conversation.peerId !== peer) throw new Error("Session changed.");
      return conversation;
    },
  });
  if (!enabled) return null;
  const current = result.isSuccess && result.isFetchedAfterMount ? result.data : undefined;
  const message = preview && current?.messages.findLast(m => m.at && Date.parse(m.at) <= Date.now() &&
    Date.now() - Date.parse(m.at) <= windowMinutes * 60000);
  const small = { color: theme.colors.foregroundMuted, fontSize: theme.fontSize?.sm ?? 12 };
  return <View style={{ gap: 6 }}>
    {message && <Text style={small} numberOfLines={3}>{new Date(message.at!).toLocaleTimeString()} · {message.text}</Text>}
    {current?.serverId && navigation ? <PulseButton theme={theme} compact disabled={result.isFetching} label="Open agent chat"
      onPress={() => navigation.openAgent({ agentId: current.worker, serverId: current.serverId })} /> :
      <Text style={small}>{result.isFetching ? "Checking access…" : "Agent chat unavailable"}</Text>}
  </View>;
}

type Point = { x: number; y: number };
export function LiveSessions({ theme, host, machineNames, navigation, layout, stale, runs, inspect, team, initialSession }: Props) {
  const [selected, choose] = useState(initialSession ?? "");
  const [positions, position] = useState<Record<string, Point>>({});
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
    const person = member.rosterId ?? JSON.stringify([run.id, member.id]);
    const lead = run.schedule?.delivery?.leadMemberId ?? JSON.stringify([run.owner, run.lead]);
    return [{ run, task, member, peer, key, locked, enabled, person, lead }];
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
    return sessions[index]?.enabled && result?.isSuccess && result.isFetchedAfterMount ? result.data : undefined;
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
  type Person = { relayed?: boolean; id: string; name: string; role?: string; avatar?: NonNullable<PersistentTeam["members"][number]["avatar"]> };
  const people = new Map<string, Person>();
  const unmatched = team && sessions.some(s => !s.member.rosterId || !s.run.schedule?.delivery?.leadMemberId);
  if (team) {
    const lead = team.members.find(m => m.id === team.leadMemberId);
    if (lead) people.set(lead.id, lead);
    for (const m of team.members) people.set(m.id, m);
  }
  for (const s of sessions) {
    if (!people.has(s.lead)) people.set(s.lead, { id: s.lead, name: s.run.lead, role: team ? "Lead · Unlinked assignment" : "Lead" });
    if (!people.has(s.person)) people.set(s.person, { id: s.person, name: s.member.role, role: team ? "Unlinked assignment" : undefined });
  }
  const edges = sessions.flatMap((s, i) => exchanges(i).map(event => {
    const outgoing = event.direction === "to-worker";
    const from = outgoing ? s.lead : s.person;
    const to = outgoing ? s.person : s.lead;
    return { from, to, at: event.at, session: s.key, label: people.get(from)!.name + " → " + people.get(to)!.name };
  }));
  // Only explicit, authorized child reports carry exchange evidence. A progress report alone is not a message.
  sessions.forEach((s, i) => {
    const relay = current(i)?.relay;
    if (!relay) return;
    for (const event of relay.exchanges.filter(e => recent(e.at))) {
      const remote = JSON.stringify([s.key, relay.peerId, relay.role]);
      people.set(remote, { relayed: true, id: remote, name: relay.role, role: "Relayed · " + name(relay.peerId) + " · " + relay.phase });
      const from = event.direction === "to-worker" ? s.person : remote;
      const to = event.direction === "to-worker" ? remote : s.person;
      edges.push({ from, to, at: event.at, session: s.key, label: people.get(from)!.name + " → " + people.get(to)!.name });
    }
  });
  edges.sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
  const nodes = [...people.values()];
  const connections = new Map(edges.map(e => [JSON.stringify([e.from, e.to]), e]));
  const node = { padding: 14, gap: 6, flexShrink: 1, width: compact ? "100%" as const : "39%" as const,
    borderRadius: 10, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface0 };
  return <View style={{ flexDirection: compact ? "column" : "row", flexWrap: "wrap", gap: 14 }}>
    {(!compact || !focused) && <View style={{ ...panel, flexGrow: 2, flexBasis: compact ? undefined : 460 }}>
      <View style={{ ...row, justifyContent: "space-between" }}>
        <Text style={{ ...muted, color: stale ? colors.statusWarning : colors.statusSuccess }}>{stale ? "Last confirmed" : "● Live"}</Text>
        <Text style={muted}>Last {windowMinutes} minutes</Text>
      </View>
      {!sessions.length && <Text style={muted}>No active sessions</Text>}
      <View style={{ gap: compact ? 10 : 48, flexDirection: "row", flexWrap: "wrap", justifyContent: "space-between", alignItems: "center" }}>
        {!compact && [...connections.entries()].map(([key, edge]) => {
          const a = positions[edge.from], b = positions[edge.to];
          if (!a || !b || edge.from === edge.to) return null;
          const dx = b.x - a.x, dy = b.y - a.y;
          const distance = Math.hypot(dx, dy);
          const both = connections.has(JSON.stringify([edge.to, edge.from]));
          if (both && edge.from > edge.to) return null;
          return <View key={key} pointerEvents="none" style={{ position: "absolute", width: distance, height: 2,
            top: (a.y + b.y) / 2, left: (a.x + b.x - distance) / 2, backgroundColor: colors.accent,
            transform: [{ rotate: Math.atan2(dy, dx) + "rad" }] }}>
            <Text style={{ position: "absolute", alignSelf: "center", backgroundColor: colors.surface1, top: -12,
              fontSize: 20, lineHeight: 24, color: colors.accent }}>{both ? "↔" : "→"}</Text>
          </View>;
        })}
        {nodes.map((person, i) => {
          const work = sessions.filter(s => s.person === person.id);
          const leads = sessions.find(s => s.lead === person.id);
          const center = !compact && (i === 0 || i === nodes.length - 1 && nodes.length % 2 === 0);
          return <View key={person.id} accessible={false}
            onLayout={({ nativeEvent: { layout: box } }) => {
              const x = box.x + box.width / 2, y = box.y + box.height / 2;
              position(prev => prev[person.id]?.x === x && prev[person.id]?.y === y ? prev : { ...prev, [person.id]: { x, y } });
            }}
            style={{ ...node, marginHorizontal: center ? "30%" : 0,
              borderColor: focused?.person === person.id ? colors.accent : colors.border }}>
            <View style={row}>
              <Icon name={person.avatar ?? "User"} color={colors.accent} size={18} />
              <Text accessibilityLabel={"Live member · " + person.name} style={{ ...heading, flexShrink: 1 }}>{person.name}</Text>
            </View>
            {person.role && <Text style={muted}>{person.role}</Text>}
            {!work.length && !person.relayed && <Text style={muted}>{leads ? "Lead · " + name(leads.run.owner) : unmatched ? "No linked assignment" : "Idle"}</Text>}
            {work.map(s => <Pressable key={s.key} accessibilityRole="button" accessibilityLabel={"Inspect session · " + s.task.title}
              accessibilityState={{ selected: s.key === selected }} onPress={() => choose(s.key)}
              style={{ gap: 4, justifyContent: "center", minHeight: 44 }}>
              <Text style={{ ...text, color: selected === s.key ? colors.accent : colors.foreground }}>{s.task.title}</Text>
              <Text style={muted}>{name(s.peer)} · {s.locked ? "Last confirmed" : s.task.state.replace("_", " ")}</Text>
            </Pressable>)}
          </View>;
        })}
      </View>
      {edges.map((edge, i) => <Pressable key={i} accessibilityRole="button" accessibilityLabel={edge.label}
        onPress={() => choose(edge.session)} style={{ ...row, minHeight: 44 }}>
        <Text style={{ ...muted, color: colors.accent }}>{edge.label}</Text>
        <Text style={muted}>{new Date(edge.at).toLocaleTimeString()}</Text>
      </Pressable>)}
    </View>}
    {focused && <View style={{ ...panel, flexGrow: 1, flexBasis: compact ? undefined : 245 }}>
      {compact && <PulseButton compact theme={theme} icon="ArrowLeft" label="Back to live graph" onPress={() => choose("")} />}
      <Text style={heading}>{people.get(focused.person)?.name}</Text>
      <Text style={muted}>Current task</Text>
      <Text style={text}>{focused.task.title}</Text>
      <Text style={muted}>{focused.task.projectId} · {name(focused.peer)}</Text>
      {edges.filter(edge => edge.session === focused.key).map((edge, i) => <Text key={i} style={{ ...muted, color: colors.accent }}>
        {edge.label + " · " + new Date(edge.at).toLocaleTimeString()}
      </Text>)}
      <Text style={heading}>Recent activity</Text>
      {!conversation && <Text style={muted}>{focused.enabled && activity[index]?.isFetching ? "Checking access…" : "Conversation unavailable"}</Text>}
      {messages?.length === 0 && <Text style={muted}>No recent messages</Text>}
      {messages?.map((m, i) => <Text key={i} selectable style={muted}>{new Date(m.at!).toLocaleTimeString()} · {m.text}</Text>)}
      {conversation?.serverId && navigation && <PulseButton theme={theme} label="Open worker chat" disabled={activity[index]?.isFetching} compact
        onPress={() => navigation.openAgent({ agentId: conversation.worker, serverId: conversation.serverId })} />}
      <PulseButton theme={theme} compact label="Inspect assignment" disabled={focused.locked}
        onPress={() => inspect?.(focused.run.id, focused.task.id, focused.key)} />
    </View>}
  </View>;
}
