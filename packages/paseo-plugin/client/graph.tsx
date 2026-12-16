import type { PluginSurfaceProps } from "@getpaseo/plugin/client";
import { Pressable, Text, View } from "react-native";
import type { Run } from "../shared/events";

type Task = Run["tasks"][number];
type Props = Pick<PluginSurfaceProps, "theme" | "layout"> & {
  run: Run; mode: string; selection: string; select: (id: string) => void;
};

// Group siblings even when a child arrived before its parent in a snapshot.
export function levels(tasks: Task[], parents: (task: Task) => string[]) {
  const pending = new Map(tasks.map(task => [task.id, task]));
  const rows: Task[][] = [];
  while (pending.size) {
    const row = [...pending.values()].filter(task => parents(task).every(id => !pending.has(id)));
    if (!row.length) break;
    rows.push(row);
    for (const task of row) pending.delete(task.id);
  }
  return rows;
}

export function TeamGraph({ run, theme, layout, mode, selection, select }: Props) {
  if (layout.compact) return null;
  const { colors, fontSize } = theme;
  const detail = { fontSize: fontSize?.sm ?? 12, color: colors.foregroundMuted };
  const title = { fontSize: fontSize?.base ?? 14, color: colors.foreground, fontWeight: "600" as const };
  const members = new Map(run.members.map(m => [m.id, m]));
  const names = new Map(run.tasks.map(t => [t.id, t.title]));
  const dependencies = mode === "Dependencies";
  const machines = mode === "Machines";
  const parents = (task: Task) => dependencies ? task.requires : task.parentId ? [task.parentId] : [];
  const idle = run.members.filter(m => !run.tasks.some(task => task.memberId === m.id));

  const selected = run.tasks.find(t => t.id === selection);
  function card(task: Task) {
    const owner = members.get(task.memberId);
    const peer = task.currentPeer ?? owner?.peerId;
    const active = selection === task.id;
    const related = selected && !machines && (parents(selected).includes(task.id) || parents(task).includes(selected.id));
    const milestones = task.progress?.milestones ?? [];
    const done = milestones.filter(m => m.done).length;
    const color = task.state === "failed" ? colors.statusDanger : task.state === "completed" ? colors.statusSuccess :
      task.waiting.length || task.state === "input_required" ? colors.statusWarning : colors.foreground;
    const state = task.state.replace("_", " ");
    const label = dependencies ? task.waiting.length ? "Needs · " + task.waiting.map(id => names.get(id)).join(", ")
      : task.requires.length ? "Satisfied prerequisite · " + task.requires.map(id => names.get(id)).join(", ") : "No prerequisites"
      : machines ? "Hosted on " + peer : task.parentId ? "Delegated by " + (names.get(task.parentId) ?? "Unavailable") : "Assigned by lead";
    const provider = task.confirmedProvider ? "Confirmed · " + task.confirmedProvider :
      owner?.provider ? "Requested · " + owner.provider : "Provider unknown";
    return <View key={task.id} style={{ alignItems: "center", flexBasis: 200, flexGrow: 1, flexShrink: 1 }}>
      <View style={{ width: 2, height: 12, backgroundColor: colors.border }} />
      <Pressable accessibilityRole="button" accessibilityLabel={"Inspect " + task.title + " · " + task.id}
        accessibilityHint={[owner?.role, peer, provider, state, label, task.progress?.phase].join(", ")}
        accessibilityState={{ selected: active }} onPress={() => select(task.id)}
        style={{ width: "100%", borderWidth: 1, borderColor: active || related ? colors.accent : colors.border,
          borderRadius: 10, padding: 12, gap: 6, backgroundColor: active ? colors.surface2 : colors.surface1 }}>
        <Text style={detail}>↓ {label}</Text>
        <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 6 }}>
          <Text style={{ ...title, flexGrow: 1 }}>{owner?.role}</Text>
          <Text style={{ ...detail, color, borderRadius: 10, borderColor: color, borderWidth: 1,
            paddingHorizontal: 8, paddingVertical: 2 }}>{state}</Text>
        </View>
        <Text style={detail}>{peer}{task.agentId ? " · " + task.agentId : ""}</Text>
        <Text style={detail}>{provider}</Text>
        <Text style={title}>{task.title}</Text>
        {task.stale && <Text style={{ ...detail, color: colors.statusWarning }}>Stale · last confirmed state</Text>}
        {task.updatedAt && <Text style={detail}>Updated · {task.updatedAt}</Text>}
        {task.relayed && <Text style={detail}>Relayed · {task.relayed.role} on {task.relayed.peerId} · {task.relayed.phase} · {task.relayed.asOf}</Text>}
        {!!task.waiting.length && <Text style={{ ...detail, color: colors.statusWarning }}>
          Waiting for {task.waiting.map(id => names.get(id) ?? id).join(", ")}
        </Text>}
        {task.progress && <Text style={detail}>Reported · {task.progress.phase}</Text>}
        {milestones.length > 0 && <>
          <View style={{ backgroundColor: colors.border, height: 4, borderRadius: 2 }}>
            <View style={{ width: `${done * 100 / milestones.length}%`, height: 4, borderRadius: 2, backgroundColor: color }} />
          </View>
          <Text style={detail}>{done} of {milestones.length} milestones</Text>
        </>}
      </Pressable>
    </View>;
  }

  function branch(task: Task) {
    const children = run.tasks.filter(child => child.parentId === task.id);
    return <View key={task.id} style={{ flexBasis: 210, flexGrow: 1, flexShrink: 1 }}>
      <View style={{ flexDirection: "row" }}>{card(task)}</View>
      {!!children.length && <>
        <View style={{ alignSelf: "center", width: 2, height: 12, backgroundColor: colors.border }} />
        <View style={{ flexDirection: "row", flexWrap: "wrap", columnGap: 10, borderTopWidth: 1, borderColor: colors.border }}>
          {children.map(branch)}
        </View>
      </>}
    </View>;
  }

  return <View style={{ padding: 12, borderRadius: 10, backgroundColor: colors.surface0 }}>
    <View style={{ alignSelf: "center", alignItems: "center", padding: 10, borderWidth: 1, borderColor: colors.accent,
      borderRadius: 10, backgroundColor: colors.surface1, maxWidth: "100%" }}>
      <Text style={title}>{dependencies ? "Prerequisite chain" : "Team lead · " + run.lead}</Text>
      <Text style={detail}>{dependencies ? "Required work first" : run.owner}</Text>
    </View>
    {machines ? <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 10, marginTop: 12 }}>
      {[...new Set([...run.members.map(m => m.peerId), ...run.tasks.flatMap(t => t.currentPeer ? [t.currentPeer] : [])])].map(peer => <View key={peer} style={{
        flexBasis: 220, flexGrow: 1, flexShrink: 1, borderTopColor: colors.accent, borderTopWidth: 2, paddingTop: 8 }}>
        <Text style={title}>Machine · {peer}</Text>
        <View style={{ flexDirection: "row", flexWrap: "wrap", columnGap: 8 }}>
          {run.tasks.filter(task => (task.currentPeer ?? members.get(task.memberId)?.peerId) === peer).map(card)}
        </View>
        {idle.filter(m => m.peerId === peer).map(m =>
          <Text key={m.id} style={{ ...detail, marginTop: 8 }}>{m.role} · Idle</Text>)}
      </View>)}
    </View> : !dependencies ? <View style={{ flexDirection: "row", flexWrap: "wrap", columnGap: 12 }}>
      {run.tasks.filter(task => !task.parentId).map(branch)}
    </View> : levels(run.tasks, parents).map((row, index) => <View key={index} style={{ marginTop: 12 }}>
      <Text style={detail}>{index === 0 ? "Independent tasks" : "After prerequisites · stage " + (index + 1)}</Text>
      <View style={{ flexDirection: "row", flexWrap: "wrap", columnGap: 10, width: "100%",
        rowGap: 8 }}>
        {row.map(card)}
      </View>
    </View>)}
    {!machines && !dependencies && idle.map(m => <Text key={m.id} style={{ ...detail, marginTop: 8 }}>{m.role} · {m.peerId} · Idle</Text>)}
  </View>;
}
