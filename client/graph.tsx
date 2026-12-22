import { useAgent, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import { Icon, ProviderIcon } from "@getpaseo/plugin/client/ui";
import { Pressable, Text, View } from "react-native";
import type { Run } from "../shared/events";

type Task = Run["tasks"][number];
type Theme = PluginSurfaceProps["theme"];
export type ViewMode = "Tasks" | "Machines" | "Dependencies";
export type Filter = "All" | "Working" | "Attention" | "Ready" | "Done";

export function coverage(task: Task) {
  if (task.protocol === "a2a") return "Status only";
  const copy = task.checkpoint;
  if (!copy || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(copy.base) ||
      !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(copy.tree) || !/^[0-9a-f]{64}$/.test(copy.digest))
    return "No verified checkpoint";
  if (copy.availability === "local") return "Local only";
  if (copy.availability === "portable" && copy.capturedAt && copy.acknowledgedAt &&
      Number.isFinite(Date.parse(copy.capturedAt)) && Number.isFinite(Date.parse(copy.acknowledgedAt)))
    return "Verified off machine";
  return "No verified checkpoint";
}

export function matches(task: Task, filter: Filter) {
  if (filter === "All") return true;
  if (task.stale || task.waiting.length || ["input_required", "failed", "blocked", "interrupted"].includes(task.state))
    return filter === "Attention";
  if (filter === "Working") return task.state === "working" || task.state === "submitted";
  return filter === "Done" ? task.state === "completed" : filter === "Ready" && task.state === "ready";
}

export function TaskStatus({ task, theme: { colors } }: { task: Task; theme: Theme }) {
  const color = task.stale ? colors.statusWarning : task.state === "failed" ? colors.statusDanger :
    matches(task, "Attention") ? colors.statusWarning : matches(task, "Working") || task.state === "completed"
      ? colors.statusSuccess : colors.foregroundMuted;
  const names: Record<string, string> = { input_required: "Needs input", submitted: "Starting", completed: "Done" };
  const state = task.stale ? "Stale" : names[task.state] ?? task.state[0]?.toUpperCase() + task.state.slice(1).replaceAll("_", " ");
  return <View style={{ flexDirection: "row", gap: 5, alignItems: "center" }}>
    <View style={{ width: 7, height: 7, borderRadius: 4, backgroundColor: color }} />
    <Text style={{ fontSize: 12, fontWeight: "500", color: colors.foreground }}>{state}</Text>
  </View>;
}

type Props = PluginSurfaceProps & {
  machineNames?: ReadonlyMap<string, string>;
  run: Run; stale: boolean; mode: ViewMode; filter: Filter; selection: string; select: (id: string) => void; narrow: boolean; inlineDetails?: React.ReactNode;
};

// Keep every prerequisite visible in an earlier stage, even when the snapshot arrives out of order.
function stages(tasks: Task[]) {
  const remaining = new Map(tasks.map(task => [task.id, task]));
  const groups: Task[][] = [];
  while (remaining.size) {
    const group = [...remaining.values()].filter(task => task.requires.every(id => !remaining.has(id)));
    if (!group.length) break;
    groups.push(group);
    for (const task of group) remaining.delete(task.id);
  }
  return groups;
}

export function ExecutionGraph({ run, machineNames, stale, theme, layout, mode, filter, selection, select, narrow, navigation, inlineDetails }: Props) {
  const { colors } = theme;
  const lead = useAgent(run.lead, agent => agent.title);
  const detail = { fontSize: theme.fontSize?.sm ?? 12, color: colors.foregroundMuted };
  const title = { fontSize: theme.fontSize?.base ?? 14, color: colors.foreground, fontWeight: "600" as const };
  const members = new Map(run.members.map(m => [m.id, m]));
  const byId = new Map(run.tasks.map(t => [t.id, t]));
  const name = (id: string) => byId.get(id)?.title ?? id;
  const display = (id?: string) => id && (machineNames?.get(id) ?? (id.length > 24 ? id.slice(0, 8) + "…" + id.slice(-6) : id));
  const machine = (t: Task) => t.currentPeer ?? members.get(t.memberId)?.peerId;
  const visible = run.tasks.filter(t => matches(t, filter));
  const idle = filter === "All" ? run.members.filter(m => !run.tasks.some(t => t.memberId === m.id)) : [];
  const stack = { flexDirection: "row" as const, alignItems: "center" as const, gap: 7 };
  const line = { backgroundColor: colors.border, width: 2, height: 14, alignSelf: "center" as const };
  const grid = { flexDirection: "row" as const, flexWrap: "wrap" as const, gap: 10 };

  function card(task: Task) {
    const member = members.get(task.memberId);
    const active = task.id === selection;
    const peer = display(machine(task));
    const provider = task.confirmedProvider ?? member?.provider;
    const saved = coverage(task);
    const milestones = stale ? [] : task.progress?.milestones ?? [];
    const completed = milestones.filter(m => m.done).length;
    const relationship = mode === "Dependencies"
      ? task.waiting.length ? "Waiting for " + task.waiting.map(name).join(", ")
        : task.requires.length ? "Satisfied prerequisite · " + task.requires.map(name).join(", ") : ""
      : mode === "Machines" ? "Hosted on " + peer : task.parentId ? "Delegated by " + name(task.parentId) : "";
    const node = <Pressable key={task.id} accessibilityRole="button"
      accessibilityLabel={layout.compact ? task.title : "Inspect " + task.title + " · " + task.id}
      accessibilityHint={[member?.role, peer, provider, task.state, relationship, !stale && task.progress?.phase].filter(Boolean).join(", ")}
      accessibilityState={{ selected: active }} onPress={() => select(task.id)}
      style={{ backgroundColor: active ? colors.surface2 : colors.surface0, borderRadius: 12, gap: 9,
        borderWidth: 1, borderColor: active ? colors.accent : colors.border, padding: narrow ? 12 : 15 }}>
      <View style={{ ...stack, flexWrap: "wrap" }}>
        <View style={{ ...stack, flexGrow: 1, flexShrink: 1 }}>
          <View style={{ width: 30, height: 30, backgroundColor: active ? colors.surface0 : colors.surface2,
            borderRadius: 9, alignItems: "center", justifyContent: "center" }}>
            {provider ? <ProviderIcon provider={provider} color={colors.foreground} size={18} />
              : <Icon name="Bot" color={colors.foreground} size={17} />}
          </View>
          <View style={{ flexShrink: 1, gap: 2 }}>
            <Text style={title}>{member?.role}</Text>
            <Text style={detail}>{task.confirmedProvider ?? (provider ? "Requested · " + provider : "Host default")}</Text>
          </View>
        </View>
        <TaskStatus task={task} theme={theme} />
      </View>
      <Text style={{ ...title, fontWeight: "500" }}>{task.title}</Text>
      {!stale && task.progress && <Text style={detail} numberOfLines={2}>{task.progress.phase}</Text>}
      {!!milestones.length && <View style={{ gap: 4 }}>
        <View style={{ backgroundColor: colors.border, height: 4, borderRadius: 2 }}>
          <View style={{ width: `${completed * 100 / milestones.length}%`, height: 4, borderRadius: 2, backgroundColor: colors.statusSuccess }} />
        </View>
        <Text style={detail}>{completed} of {milestones.length} milestones</Text>
      </View>}
      {!!relationship && <Text style={detail}>{relationship}</Text>}
      {!!task.waiting.length && mode !== "Dependencies" &&
        <Text style={{ ...detail, color: colors.statusWarning }}>Waiting for {task.waiting.map(name).join(", ")}</Text>}
      {task.stale && <Text style={detail}>Last confirmed · {task.state.replaceAll("_", " ")} {task.updatedAt && new Date(task.updatedAt).toLocaleString()}</Text>}
      {task.meshTaskId && !stale && <Text style={detail}>
        {saved}{saved === "Verified off machine" && " · " + display(run.owner)}{task.workAtRisk && " · Newer work at risk"}
      </Text>}
      {!stale && task.relayed && <Text style={detail}>Relayed · {task.relayed.role} on {task.relayed.peerId} · {task.relayed.phase} · {task.relayed.asOf}</Text>}
      {mode !== "Machines" && <View style={stack}>
        <Icon name="Monitor" color={detail.color} size={13} />
        <Text numberOfLines={1} style={{ ...detail, flex: 1 }}>{peer}</Text>
        <Icon name="ChevronRight" color={detail.color} size={14} />
      </View>}
    </Pressable>;
    return active && inlineDetails ? <View key={task.id} style={{ gap: 8 }}>{node}<View>{inlineDetails}</View></View> : node;
  }

  const idleRow = (member: Run["members"][number]) => <View key={member.id} style={{ ...stack, padding: 10 }}>
    <Icon name="Moon" size={14} color={detail.color} />
    <Text style={detail}>{member.role} · Idle</Text>
    {mode === "Tasks" && <Text style={{ ...detail, flexShrink: 1 }}>{display(member.peerId)}</Text>}
  </View>;
  if (mode === "Machines") {
    const peers = new Set([...visible.map(machine), ...idle.map(m => m.peerId)]);
    return <View style={grid}>{[...peers].map(peer => <View key={peer} style={{ flexGrow: 1, flexShrink: 1, flexBasis: narrow ? "100%" : 260, gap: 10 }}>
      <View style={{ ...stack, paddingVertical: 6 }}>
        <Icon name="Monitor" size={16} color={colors.foreground} />
        <Text style={{ ...title, flexShrink: 1 }}>Machine · {display(peer)}</Text>
      </View>
      {visible.filter(t => machine(t) === peer).map(card)}
      {idle.filter(m => m.peerId === peer).map(idleRow)}
    </View>)}</View>;
  }
  if (mode === "Dependencies") return <View style={{ gap: 14 }}>
    {stages(run.tasks).map((group, index) => {
      const tasks = group.filter(t => matches(t, filter));
      return tasks.length ? <View key={index} style={{ gap: 8 }}>
        <View style={stack}>
          <Icon name={index ? "CornerDownRight" : "GitBranch"} color={detail.color} size={16} />
          <Text style={title}>{index ? "Stage " + (index + 1) : "No prerequisites"}</Text>
        </View>
        <View style={grid}>{tasks.map(t => <View key={t.id} style={{ flexBasis: narrow ? "100%" : 240, flexGrow: 1, flexShrink: 1 }}>{card(t)}</View>)}</View>
      </View> : null;
    })}
  </View>;

  // Filter whole branches so a blocked subtask retains its path to the lead.
  const included = new Set<string>();
  for (const task of visible) {
    let cursor: Task | undefined = task;
    while (cursor && !included.has(cursor.id)) {
      included.add(cursor.id);
      cursor = cursor.parentId ? byId.get(cursor.parentId) : undefined;
    }
  }
  const children = (id?: string) => run.tasks.filter(t => included.has(t.id) && t.parentId === id);
  function branch(task: Task, depth: number): React.ReactNode {
    const reports = children(task.id);
    return <View key={task.id}>{card(task)}{branches(reports, depth)}</View>;
  }
  function branches(reports: Task[], depth: number) {
    if (!reports.length) return null;
    if (narrow && depth >= 1) return <View style={{ gap: 10, paddingTop: 10 }}>
      {reports.map(child => branch(child, depth + 1))}
    </View>;
    return <View style={{ marginLeft: narrow ? 0 : depth < 3 ? 14 : 0 }}>
        {reports.map((child, i) => <View key={child.id} style={{ flexDirection: "row" }}>
          <View style={{ width: 16 }}>
            <View style={{ borderLeftWidth: 2, borderBottomWidth: 2, height: 39, borderBottomLeftRadius: 8, borderColor: colors.border }} />
            {i < reports.length - 1 && <View style={{ ...line, alignSelf: "flex-start", position: "absolute", top: 30, bottom: 0, height: undefined }} />}
          </View>
          <View style={{ flex: 1, paddingTop: 10 }}>{branch(child, depth + 1)}</View>
        </View>)}
    </View>;
  }
  const roots = children();
  const columns = narrow || roots.length > 3 ? 1 : roots.length;
  return <View>
    <View style={{ ...stack, alignSelf: columns === 1 ? "stretch" : "center", maxWidth: "100%", backgroundColor: colors.surface0,
      borderWidth: 1, borderColor: colors.border, borderRadius: 12, padding: 12, gap: 12 }}>
      <View style={{ padding: 9, borderRadius: 10, backgroundColor: colors.accent }}>
        <Icon name="Workflow" color={colors.accentForeground} size={19} />
      </View>
      <View style={{ flexShrink: 1, gap: 3 }}>
        <Text style={title} numberOfLines={1}>Caller · {lead || run.lead}</Text>
        <Text style={detail} numberOfLines={1}>{display(run.owner)}</Text>
      </View>
      {!stale && navigation && <Pressable accessibilityRole="button" accessibilityLabel="Open lead conversation"
        onPress={() => navigation.openAgent({ agentId: run.lead })} style={{ padding: 7 }}>
        <Icon name="MessageSquare" color={colors.foreground} size={17} />
      </Pressable>}
    </View>
    {columns > 1 && <View style={line} />}
    {columns > 1 ? <View style={{ flexDirection: "row" }}>
      {roots.map((task, i) => <View key={task.id} style={{ flex: 1 }}>
        <View style={{ height: 14, width: i === 0 || i === columns - 1 ? "50%" : "100%",
          alignSelf: i === 0 ? "flex-end" : "flex-start", borderTopWidth: 2, borderColor: colors.border }}>
          <View style={{ ...line, position: "absolute", top: -2, left: i === 0 ? 0 : i === columns - 1 ? "100%" : "50%" }} />
        </View>
        <View style={{ paddingHorizontal: 4 }}>{branch(task, 1)}</View>
      </View>)}
    </View> : branches(roots, 0)}
    {idle.map(idleRow)}
  </View>;
}
