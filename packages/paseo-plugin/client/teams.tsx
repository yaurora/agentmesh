import { useMutation } from "@tanstack/react-query";
import { planRpc } from "../shared/events";
import { useRpc, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import { Knowledge } from "./knowledge";
import { TeamGraph } from "./graph";
import { Recovery } from "./recovery";
import { Quality } from "./quality";
import { Release } from "./release";
import { useState } from "react";
import { Pressable, Text, View } from "react-native";
import type { Run } from "../shared/events";

type Props = PluginSurfaceProps & { runs: Run[]; stale: boolean };

export function Teams(props: Props) {
  const { runs, theme: { colors } } = props;
  const [id, select] = useState("");
  const run = runs.find(r => r.id === id) ?? runs[0];
  if (!run) return null;
  return <View style={{ gap: 12 }}>
    <Text accessibilityRole="header" style={{ color: colors.foreground, fontWeight: "600", fontSize: 18 }}>Team runs</Text>
    {runs.length > 1 && <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 10 }}>
      {runs.map(item => <Pressable key={item.id} accessibilityRole="button" accessibilityLabel={item.title}
        accessibilityState={{ selected: run.id === item.id }} onPress={() => select(item.id)}>
        <Text style={{ color: item.id === run.id ? colors.accent : colors.foreground }}>{item.title}</Text>
      </Pressable>)}
    </View>}
    <RunView {...props} run={run} key={run.id} />
  </View>;
}

function RunView(props: Props & { run: Run }) {
  const { run, theme: { colors }, stale, layout } = props;
  const [mode, change] = useState("Team");
  const [selection, select] = useState("");
  const active = run.tasks.find(task => task.id === selection);
  const muted = { color: colors.foregroundMuted, fontSize: 12 };
  const normal = { color: colors.foreground, fontSize: 14 };
  const member = (id: string) => run.members.find(item => item.id === id);
  const title = (id: string) => run.tasks.find(task => task.id === id)?.title ?? id;
  const currentPeer = (t: Run["tasks"][number]) => t.currentPeer ?? member(t.memberId)?.peerId;
  const peers = [...new Set([...run.members.map(item => item.peerId), ...run.tasks.flatMap(t => t.currentPeer ? [t.currentPeer] : [])])];
  const groups = mode === "Machines" ? peers.map(peerId => ({
    id: peerId, title: peerId, tasks: run.tasks.filter(t => currentPeer(t) === peerId),
  })) : mode === "Dependencies" ? [{ id: "dependencies", title: "Prerequisites", tasks: run.tasks }]
    : run.members.flatMap(m => {
      const tasks = run.tasks.filter(t => t.memberId === m.id);
      const hosts = tasks.length ? new Set(tasks.map(currentPeer)) : [m.peerId];
      return [...hosts].map(peer => ({
        id: m.id + ":" + peer, title: m.role + " · " + peer, tasks: tasks.filter(t => currentPeer(t) === peer),
      }));
    });
  return <View style={{ gap: 12, borderRadius: 12, padding: 14, backgroundColor: colors.surface1, borderColor: colors.border, borderWidth: 1 }}>
    <Text style={{ ...normal, fontWeight: "600" }}>{run.title} · {run.completed} of {run.total} completed</Text>
    <Text style={muted}>Lead · {run.lead} on {run.owner}</Text>
    {stale && <Text style={{ color: colors.statusWarning }}>Disconnected · last confirmed status</Text>}
    <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
      {["Team", "Machines", "Dependencies"].map(value => <Pressable key={value} accessibilityRole="button"
        accessibilityLabel={value} accessibilityState={{ selected: mode === value }} onPress={() => change(value)}
        style={{ padding: 9, borderRadius: 8, backgroundColor: colors.surface2 }}>
        <Text style={{ color: mode === value ? colors.accent : colors.foreground }}>{value}</Text>
      </Pressable>)}
    </View>
    <TeamGraph {...props} mode={mode} selection={selection} select={select} />
    <View style={{ gap: 14, flexDirection: layout.compact ? "column" : "row" }}>
      <View style={{ gap: 12, flexGrow: 1, flexShrink: 1 }}>
        {groups.map(group => <View key={group.id} style={{ gap: 5 }}>
          <Text style={{ ...normal, fontWeight: "600" }}>{group.title}</Text>
          {!group.tasks.length && <Text style={muted}>Idle</Text>}
          {group.tasks.map(task => <Pressable key={task.id} accessibilityRole="button" accessibilityLabel={task.title}
            onPress={() => select(task.id)} accessibilityState={{ selected: task.id === selection }}
            style={{ padding: 9, borderLeftWidth: 3, borderColor: selection === task.id ? colors.accent : colors.border }}>
            <Text style={normal}>{task.title} · {task.state.replace("_", " ")}</Text>
            {task.stale && <Text style={{ color: colors.statusWarning }}>Stale · last confirmed state</Text>}
            {task.relayed && <Text style={muted}>↳ Relayed · {task.relayed.role} on {task.relayed.peerId} · {task.relayed.phase} · {task.relayed.asOf}</Text>}
            {task.parentId && <Text style={muted}>Delegated from {title(task.parentId)}</Text>}
            {!!task.waiting.length && <Text style={{ color: colors.statusWarning }}>Waiting for {task.waiting.map(title).join(", ")}</Text>}
            {mode === "Dependencies" && !task.waiting.length && !!task.requires.length &&
              <Text style={muted}>Satisfied · {task.requires.map(title).join(", ")}</Text>}
          </Pressable>)}
        </View>)}
      </View>
      {active && <View style={{ gap: 6, flexShrink: 1, backgroundColor: colors.surface2, padding: 12, borderRadius: 10 }}>
        <Text style={normal}>{active.title} · {active.projectId}</Text>
        <Text style={muted}>{member(active.memberId)?.role} · {currentPeer(active)}</Text>
        <Text style={muted}>Requested · {member(active.memberId)?.provider ?? "Host default"}</Text>
        <Text style={normal}>Confirmed · {active.confirmedProvider ?? "Unknown"}</Text>
        {active.updatedAt && <Text style={muted}>Updated · {active.updatedAt}</Text>}
        {active.progress && <Text style={normal}>Reported · {active.progress.phase}</Text>}
        {active.progress?.milestones.map(m => <Text key={m.id} style={muted}>{m.done ? "Done" : "Pending"} · {m.id}</Text>)}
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
      <Text style={{ color: colors.accent }}>{title}</Text>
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
