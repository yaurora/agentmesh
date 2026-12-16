import { useMutation } from "@tanstack/react-query";
import { planRpc } from "../shared/events";
import { useRpc, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import { Knowledge } from "./knowledge";
import { StartTask } from "./run-editor";
import { levels, TeamGraph } from "./graph";
import { Recovery } from "./recovery";
import { Quality } from "./quality";
import { Release } from "./release";
import { useState } from "react";
import { Pressable, Text, View } from "react-native";
import type { Run } from "../shared/events";

type Props = PluginSurfaceProps & { runs: Run[]; stale: boolean; initialRun?: string; initialTask?: string; renderTask?: (id: string) => React.ReactNode };

export function Teams(props: Props) {
  const { runs, theme: { colors } } = props;
  const [id, select] = useState(props.initialRun ?? "");
  const run = runs.find(r => r.id === id) ?? runs[0];
  if (!run) return <Text style={{ color: colors.foregroundMuted, fontSize: 14 }}>{props.stale ? "Waiting for team updates…" : "No team runs yet. Create a run to assign tasks to machines."}</Text>;
  return <View style={{ gap: 12 }}>
    <Text accessibilityRole="header" style={{ color: colors.foreground, fontWeight: "600", fontSize: 18 }}>Team runs</Text>
    {runs.length > 1 && <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 10 }}>
      {runs.map(item => <Pressable key={item.id} accessibilityRole="button" accessibilityLabel={item.title}
        accessibilityState={{ selected: run.id === item.id }} onPress={() => select(item.id)}>
        <Text style={{ color: colors.foreground, fontWeight: item.id === run.id ? "700" : "400" }}>{item.title}</Text>
      </Pressable>)}
    </View>}
    <RunView {...props} run={run} key={run.id} />
  </View>;
}

function RunView(props: Props & { run: Run }) {
  const { run, theme: { colors }, stale, layout } = props;
  const [mode, change] = useState("Team");
  const [selection, select] = useState(run.id === props.initialRun ? props.initialTask ?? "" : "");
  const active = run.tasks.find(task => task.id === selection);
  const muted = { color: colors.foregroundMuted, fontSize: 12 };
  const normal = { color: colors.foreground, fontSize: 14 };
  const member = (id: string) => run.members.find(item => item.id === id);
  const title = (id: string) => run.tasks.find(task => task.id === id)?.title ?? id;
  const currentPeer = (t: Run["tasks"][number]) => t.currentPeer ?? member(t.memberId)?.peerId;
  const peers = [...new Set([...run.members.map(item => item.peerId), ...run.tasks.flatMap(t => t.currentPeer ? [t.currentPeer] : [])])];
  const tree = levels(run.tasks, t => mode === "Dependencies" ? t.requires : t.parentId ? [t.parentId] : []);
  const groups = mode === "Machines" ? peers.map(peerId => ({
    id: peerId, title: peerId, tasks: run.tasks.filter(t => currentPeer(t) === peerId), indent: 0,
  })) : tree.map((tasks, index) => ({
    id: String(index), title: mode === "Dependencies" ? "Stage " + (index + 1) : "",
    tasks, indent: Math.min(index, 4) * 10,
  }));
  const links = active ? run.tasks.filter(task => mode === "Dependencies"
    ? active.requires.includes(task.id) || task.requires.includes(active.id)
    : task.parentId === active.id || active.parentId === task.id) : [];
  return <View style={{ gap: 12, borderRadius: 12, padding: 14, backgroundColor: colors.surface1, borderColor: colors.border, borderWidth: 1 }}>
    <Text style={{ ...normal, fontWeight: "600" }}>{run.title} · {run.completed} of {run.total} completed</Text>
    {!run.tasks.length && <Text style={muted}>No tasks assigned.</Text>}
    {layout.compact && <Text style={muted}>Lead · {run.lead} on {run.owner}</Text>}
    {stale && <Text style={{ color: colors.statusWarning }}>Disconnected · last confirmed status</Text>}
    <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
      {["Team", "Machines", "Dependencies"].map(value => <Pressable key={value} accessibilityRole="button"
        accessibilityLabel={value} accessibilityState={{ selected: mode === value }} onPress={() => change(value)}
        style={{ padding: 9, borderRadius: 8, backgroundColor: mode === value ? colors.accent : colors.surface2 }}>
        <Text style={{ color: mode === value ? colors.accentForeground : colors.foreground }}>{value}</Text>
      </Pressable>)}
    </View>

    <View style={{ gap: 14, flexDirection: layout.compact ? "column" : "row" }}>
      <View style={{ gap: 12, flexGrow: 1, flexShrink: 1 }}>
        {!layout.compact ? <TeamGraph {...props} mode={mode} selection={selection} select={select} /> : <>
        {groups.map(group => <View key={group.id} style={{ gap: 5, marginLeft: group.indent }}>
          {!!group.title && <Text style={{ ...normal, fontWeight: "600" }}>{group.title}</Text>}
          {!group.tasks.length && <Text style={muted}>Idle</Text>}
          {group.tasks.map(task => <Pressable key={task.id} accessibilityRole="button" accessibilityLabel={task.title}
            onPress={() => select(task.id)} accessibilityState={{ selected: task.id === selection }}
            style={{ padding: 9, borderLeftWidth: 3, borderColor: selection === task.id ? colors.accent : colors.border }}>
            <Text style={muted}>{member(task.memberId)?.role} · {currentPeer(task)}</Text>
            <Text style={normal}>{task.title} · {task.state.replace("_", " ")}</Text>
            {task.stale && <Text style={{ color: colors.statusWarning }}>Stale · last confirmed state</Text>}
            {task.relayed && <Text style={muted}>↳ Relayed · {task.relayed.role} on {task.relayed.peerId} · {task.relayed.phase} · {task.relayed.asOf}</Text>}
            {mode === "Team" && task.parentId && <Text style={muted}>Delegated from {title(task.parentId)}</Text>}
            {!!task.waiting.length && <Text style={{ color: colors.statusWarning }}>Waiting for {task.waiting.map(title).join(", ")}</Text>}
            {mode === "Dependencies" && !task.waiting.length && !!task.requires.length &&
              <Text style={muted}>Satisfied · {task.requires.map(title).join(", ")}</Text>}
          </Pressable>)}
        </View>)}
        {run.members.filter(m => !run.tasks.some(t => t.memberId === m.id)).map(m =>
          <Text key={m.id} style={muted}>{m.role} · {m.peerId} · Idle</Text>)}
        </>}
      </View>
      {active && <View key={active.id} style={{ gap: 8, width: layout.compact ? undefined : "38%", flexShrink: 1, backgroundColor: colors.surface2, padding: 12, borderRadius: 10 }}>
        <Pressable accessibilityRole="button" onPress={() => select("")} style={{ paddingVertical: 8 }}>
          <Text style={{ color: colors.foreground, fontWeight: "600" }}>Close details</Text>
        </Pressable>
        <Text style={normal}>{active.title} · {active.projectId}</Text>
        <Text style={muted}>{member(active.memberId)?.role} · {currentPeer(active)}</Text>
        <Text style={muted}>Requested · {member(active.memberId)?.provider ?? "Host default"}</Text>
        <Text style={normal}>Confirmed · {active.confirmedProvider ?? "Unknown"}</Text>
        {active.waiting.map(id => <Text key={id} style={{ color: colors.statusWarning }}>
          Waiting for {title(id)} · {run.tasks.find(t => t.id === id)?.state ?? "Unknown"}
        </Text>)}
        {active.updatedAt && <Text style={muted}>Updated · {active.updatedAt}</Text>}
        {active.progress && <Text style={normal}>Reported · {active.progress.phase}</Text>}
        {active.progress?.milestones.map(m => <Text key={m.id} style={muted}>{m.done ? "Done" : "Pending"} · {m.id}</Text>)}
        {links.map(link => <Pressable key={link.id} accessibilityRole="button" onPress={() => select(link.id)} style={{ paddingVertical: 6 }}>
          <Text style={{ color: colors.foreground, fontWeight: "600" }}>{mode === "Dependencies"
            ? active.requires.includes(link.id) ? "Requires" : "Required by"
            : active.parentId === link.id ? "From" : "Assigned to"} · {link.title} · {link.state}</Text>
        </Pressable>)}
        {!stale && !run.schedule && active.state === "ready" && !active.attempts.length &&
          <StartTask run={run} task={active} />}
        {!stale && active.meshTaskId && props.renderTask?.(active.meshTaskId)}
        {active.attempts.map((attempt, i) => <Text key={attempt.meshTaskId} style={muted}>
          Attempt {i + 1} · {attempt.peerId}{attempt.agentId && " · " + attempt.agentId} · {attempt.state}
        </Text>)}
        {active.protocol === "a2a" ? <Text style={muted}>A2A service · {member(active.memberId)?.service} · Status only</Text>
          : <Recovery {...props} task={active} />}
      </View>}
    </View>
    {!stale && run.schedule && <ReviewPlan {...props} />}
    {!stale && <Quality {...props} />}
    {!stale && <Release {...props} />}
    {!stale && <Knowledge {...props} />}
  </View>;
}

function ReviewPlan({ run, theme: { colors } }: Props & { run: Run }) {
  const apply = useRpc(planRpc);
  const [open, toggle] = useState(false);
  const request = useMutation({ mutationFn: (action: "approve" | "pause" | "release") =>
    apply({ runId: run.id, revision: run.revision, action }) });
  const schedule = run.schedule!;
  const detail = { color: colors.foregroundMuted, fontSize: 12 };
  const approved = run.approval === "approved" && (run.expiresAt ?? 0) > Date.now();
  const button = (title: string, press: () => void) =>
    <Pressable accessibilityRole="button" accessibilityLabel={title} disabled={request.isPending} onPress={press}
      style={{ padding: 10, backgroundColor: colors.surface2, borderRadius: 8 }}>
      <Text style={{ color: colors.foreground, fontWeight: "600" }}>{title}</Text>
    </Pressable>;
  return <View style={{ gap: 8 }}>
    {button("Plan · " + (approved ? "Approved" : "Review assignments"), () => toggle(!open))}
    {open && <>
      <Text selectable style={detail}>{schedule.source} · Revision {run.revision} · Limit {schedule.maxParallel} concurrent</Text>
      <Text selectable style={detail}>{schedule.digest}</Text>
      {schedule.requirements.map(r => <Text key={r.id} style={detail}>{r.text} · {r.criteria.join(", ")}</Text>)}
      {run.tasks.map(t => {
        const m = run.members.find(item => item.id === t.memberId);
        return <View key={t.id} style={{ gap: 4 }}>
          <Text style={{ color: colors.foreground }}>{t.title} · {m?.provider} on {m?.peerId} via {m?.service ?? "paseo"}</Text>
          <Text selectable style={detail}>{t.projectId} · {t.baseCommit}</Text>
          <Text style={detail}>Writes · {t.writes?.join(", ") || "Entire project"} · Contracts · {t.contracts?.join(", ") || "None declared"}</Text>
          <Text style={detail}>Checks · {t.criteria?.join(", ")} · Requires · {t.requires.join(", ") || "None"}</Text>
        </View>;
      })}
      <Text style={detail}>Paths describe intended changes. Worktrees isolate edits but cannot enforce file or spend limits.</Text>
      {approved ? <>
        {button("Release ready tasks", () => request.mutate("release"))}
        {button("Pause new dispatches", () => request.mutate("pause"))}
      </> : button("Approve this plan for one hour", () => request.mutate("approve"))}
      {request.data && <Text style={detail}>{request.data.message}</Text>}
      {request.isError && <Text style={detail}>Check the host connection and reopen the plan.</Text>}
    </>}
  </View>;
}
