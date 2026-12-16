import { useMutation } from "@tanstack/react-query";
import { useRpc, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import { Icon, SettingsSelect } from "@getpaseo/plugin/client/ui";
import { useState } from "react";
import { Pressable, Text, View } from "react-native";
import { planRpc, type Run } from "../shared/events";
import { matches, TaskStatus, TeamGraph, type Filter, type ViewMode } from "./graph";
import { StartTask } from "./run-editor";
import { Recovery } from "./recovery";
import { Quality } from "./quality";
import { Release } from "./release";
import { Knowledge } from "./knowledge";

type Props = PluginSurfaceProps & {
  runs: Run[]; stale: boolean; initialRun?: string; initialTask?: string;
  renderTask?: (id: string) => React.ReactNode;
  create?: () => void;
};

export function Teams(props: Props) {
  const { runs, theme: { colors }, create } = props;
  const [id, select] = useState(props.initialRun ?? "");
  const run = runs.find(r => r.id === id) ?? runs[0];
  const primary = create && <Pressable accessibilityRole="button" accessibilityLabel="Create team run" onPress={create}
    style={{ flexDirection: "row", alignItems: "center", gap: 7, paddingHorizontal: 14, paddingVertical: 11,
      borderRadius: 9, backgroundColor: colors.accent }}>
    <Icon name="Plus" color={colors.accentForeground} size={16} />
    <Text style={{ color: colors.accentForeground ?? colors.surface0, fontSize: 14, fontWeight: "600" }}>Create team run</Text>
  </Pressable>;
  if (!run) return <View style={{ alignItems: "center", paddingVertical: 32, gap: 16 }}>
    <View style={{ alignItems: "center" }}>
      <View style={{ backgroundColor: colors.accent, padding: 12, borderRadius: 15 }}>
        <Icon name="Workflow" size={25} color={colors.accentForeground} />
      </View>
      <View style={{ height: 14, width: 2, backgroundColor: colors.border }} />
      <View style={{ width: 128, height: 16, borderColor: colors.border, borderWidth: 2, borderBottomWidth: 0, borderTopLeftRadius: 10, borderTopRightRadius: 10 }}>
        <View style={{ alignSelf: "center", height: 14, width: 2, backgroundColor: colors.border }} />
      </View>
      <View style={{ flexDirection: "row", gap: 24 }}>
        {["Code", "Search", "ListChecks"].map(name => <View key={name} style={{ padding: 10, borderRadius: 12, backgroundColor: colors.surface2 }}>
          <Icon name={name} color={colors.foreground} size={20} />
        </View>)}
      </View>
    </View>
    <Text accessibilityRole="header" style={{ color: colors.foreground, fontSize: 23, fontWeight: "600" }}>Build your first team</Text>
    <Text style={{ color: colors.foregroundMuted, fontSize: 14, lineHeight: 21, maxWidth: 380, textAlign: "center" }}>
      Choose a lead, assign roles across machines and decide which tasks can run together.
    </Text>
    {primary}
  </View>;
  return <View style={{ gap: 16 }}>
    <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 12 }}>
      <View style={{ flexGrow: 1, flexShrink: 1, flexBasis: 220, gap: 6 }}>
        <Text accessibilityRole="header" style={{ color: colors.foreground, fontWeight: "600", fontSize: 22 }}>{run.title}</Text>
        <Text style={{ fontSize: 13, color: colors.foregroundMuted }}>
          {run.members.length} {run.members.length === 1 ? "role" : "roles"} · {run.completed} of {run.total} completed
        </Text>
      </View>
      {primary}
    </View>
    {runs.length > 1 && <SettingsSelect label="Switch run" value={run.id} onValueChange={select}
      options={runs.map(item => ({ label: item.title, value: item.id }))} />}
    <RunView {...props} run={run} key={run.id} />
  </View>;
}

type RunProps = Props & { run: Run };
const views = { Team: "Network", Machines: "Monitor", Dependencies: "GitBranch" } as const;
const filters: Filter[] = ["All", "Working", "Attention", "Ready", "Done"];

function RunView(props: RunProps) {
  const { run, theme: { colors }, stale, layout } = props;
  const [mode, change] = useState<ViewMode>("Team");
  const [selection, select] = useState(run.id === props.initialRun ? props.initialTask ?? "" : "");
  const [filter, apply] = useState<Filter>("All");
  const [width, resize] = useState(0);
  const [tools, expand] = useState(false);
  const active = run.tasks.find(task => task.id === selection && matches(task, filter));
  const compact = layout.compact || (width > 0 && width < 670);
  const muted = { color: colors.foregroundMuted, fontSize: 13 };
  const row = { flexDirection: "row" as const, alignItems: "center" as const, flexWrap: "wrap" as const, gap: 6 };
  const visible = run.tasks.filter(task => matches(task, filter));
  function focus(id: string) {
    if (id && !visible.some(task => task.id === id)) apply("All");
    select(id);
  }
  const inspector = active && <Inspector key={active.id} {...props} task={active} select={focus} />;
  return <View onLayout={event => resize(event.nativeEvent.layout.width)} style={{ gap: 14 }}>
    {stale && <Text style={{ color: colors.statusWarning }}>Disconnected · last confirmed status</Text>}
    {!stale && run.schedule && <ReviewPlan {...props} />}
    <View style={{ ...row, borderBottomWidth: 1, borderColor: colors.border }}>
      {(Object.keys(views) as ViewMode[]).map(value => <Pressable key={value} accessibilityRole="button"
        accessibilityLabel={value} accessibilityState={{ selected: mode === value }} onPress={() => change(value)}
        style={{ ...row, paddingVertical: 11, paddingHorizontal: compact ? 5 : 12, borderBottomWidth: 2,
          borderColor: mode === value ? colors.accent : colors.surface0 }}>
        <Icon name={views[value]} color={mode === value ? colors.foreground : colors.foregroundMuted} size={15} />
        <Text style={{ fontWeight: "600", fontSize: compact ? 12 : 14, color: mode === value ? colors.foreground : colors.foregroundMuted }}>{value}</Text>
      </Pressable>)}
    </View>
    <View style={row}>
      {filters.map(value => {
        const count = run.tasks.filter(t => matches(t, value)).length;
        if (!count && value !== filter && value !== "All") return null;
        return <Pressable key={value} accessibilityRole="button" accessibilityLabel={"Show " + value.toLowerCase()}
          accessibilityState={{ selected: filter === value }} onPress={() => {
            apply(value);
            if (active && !matches(active, value)) select("");
          }} style={{ ...row, paddingVertical: 7, paddingHorizontal: 11, borderWidth: 1, borderRadius: 18,
            backgroundColor: filter === value ? colors.foreground : colors.surface0,
            borderColor: filter === value ? colors.foreground : colors.border }}>
          {value === "Attention" && <View style={{ height: 7, width: 7, borderRadius: 4, backgroundColor: colors.statusWarning }} />}
          <Text style={{ color: filter === value ? colors.surface0 : colors.foreground, fontSize: 12, fontWeight: "500" }}>{value}  {count}</Text>
        </Pressable>;
      })}
    </View>
    <View style={{ gap: 14, flexDirection: compact ? "column" : "row", alignItems: "stretch" }}>
      <View style={{ flexGrow: 1, flexShrink: 1, flexBasis: compact ? "auto" : 0, gap: 10, borderRadius: 16,
        backgroundColor: colors.surface1, padding: compact ? 10 : 18 }}>
        {filter !== "All" && !visible.length ? <Text style={muted}>No matching tasks. Choose All to see the team.</Text> : <>
          {!run.tasks.length && <Text style={muted}>No tasks assigned.</Text>}
          <TeamGraph {...props} mode={mode} selection={active?.id ?? ""} inlineDetails={compact && inspector} select={focus} filter={filter}
            narrow={compact || width > 0 && width < (active ? 1050 : 730)} />
        </>}
      </View>
      {!compact && inspector && <View style={{ width: "37%", minWidth: 290, maxWidth: 440 }}>{inspector}</View>}
    </View>
    {!stale && <>
      <Pressable accessibilityRole="button" accessibilityLabel="Run tools" accessibilityState={{ expanded: tools }}
        onPress={() => expand(!tools)} style={{ ...row, paddingVertical: 10 }}>
        <Icon name={tools ? "ChevronDown" : "ChevronRight"} color={colors.foreground} size={16} />
        <Text style={{ color: colors.foreground, fontWeight: "600", fontSize: 14 }}>Run tools</Text>
        <Text style={muted}>Evidence, delivery and lessons</Text>
      </Pressable>
      {tools && <><Quality {...props} /><Release {...props} /><Knowledge {...props} /></>}
    </>}
  </View>;
}

function Inspector(props: RunProps & { task: Run["tasks"][number]; select: (id: string) => void }) {
  const { run, task, theme, stale, select } = props;
  const { colors } = theme;
  const member = run.members.find(m => m.id === task.memberId);
  const muted = { color: colors.foregroundMuted, fontSize: 12 };
  const normal = { color: colors.foreground, fontSize: 14 };
  const heading = { ...normal, fontWeight: "600" as const };
  const links = run.tasks.filter(t => task.requires.includes(t.id) || t.requires.includes(task.id) ||
    t.parentId === task.id || task.parentId === t.id);
  return <View style={{ gap: 12, borderWidth: 1, borderColor: colors.border, borderRadius: 14, padding: 15 }}>
    <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center" }}>
      <TaskStatus theme={theme} task={task} />
      <Pressable accessibilityRole="button" accessibilityLabel="Close details" onPress={() => select("")} style={{ padding: 6 }}>
        <Icon name="X" color={colors.foregroundMuted} size={17} />
      </Pressable>
    </View>
    <View style={{ gap: 5 }}>
      <Text style={{ ...heading, fontSize: 18 }}>{task.title}</Text>
      <Text style={normal}>{member?.role} · {task.currentPeer ?? member?.peerId}</Text>
      <Text style={muted}>{task.projectId}</Text>
    </View>
    <View style={{ gap: 5, paddingTop: 10, borderTopWidth: 1, borderColor: colors.border }}>
      <Text style={muted}>Requested · {member?.provider ?? "Host default"}</Text>
      <Text style={normal}>Confirmed · {task.confirmedProvider ?? "Unknown"}</Text>
      {task.updatedAt && <Text style={muted}>Updated · {new Date(task.updatedAt).toLocaleString()}</Text>}
      {!!task.workReceipts?.length && <Text selectable style={{ color: colors.foregroundMuted }}>Work receipts · {task.workReceipts.join(", ")}</Text>}
      {task.similarGoal && <Text style={{ color: colors.statusWarning }}>A task with the same title is active. Check for duplicate work.</Text>}
      {task.workBlocked && <Text style={{ color: colors.statusWarning }}>Ownership conflict · review with the coordinator before replanning.</Text>}
      {!run.schedule && task.baseCommit && <Text selectable style={{ color: colors.foregroundMuted }}>
        {task.baseCommit} · Writes · {task.writes?.join(", ") || "Entire repository"}
        {!!task.contracts?.length && " · Shared resources · " + task.contracts.join(", ")}
      </Text>}
      {task.stale && <Text style={{ color: colors.statusWarning }}>Last confirmed state · {task.state}</Text>}
    </View>
    {task.progress && <View style={{ gap: 7 }}>
      <Text style={heading}>Reported · {task.progress.phase}</Text>
      {task.progress.milestones.map(m => <View key={m.id} style={{ flexDirection: "row", gap: 8, alignItems: "center" }}>
        <Icon name={m.done ? "CircleCheck" : "Circle"} color={m.done ? colors.statusSuccess : colors.foregroundMuted} size={15} />
        <Text style={{ ...normal, flexShrink: 1 }}>{m.id}</Text>
      </View>)}
    </View>}
    {links.map(link => {
      const relation = task.waiting.includes(link.id) ? "Waiting for" : task.requires.includes(link.id) ? "Requires" :
        link.requires.includes(task.id) ? "Required by" : task.parentId === link.id ? "From" : "Assigned to";
      return <Pressable key={link.id} accessibilityRole="button" onPress={() => select(link.id)}
        style={{ backgroundColor: colors.surface2, padding: 11, gap: 4, borderRadius: 9 }}>
        <Text style={muted}>{relation} {link.title}</Text>
        <TaskStatus theme={theme} task={link} />
      </Pressable>;
    })}
    {!stale && !run.schedule && task.state === "ready" && !task.attempts.length && <StartTask run={run} task={task} />}
    {!stale && task.meshTaskId && props.renderTask?.(task.meshTaskId)}
    {task.attempts.map((attempt, i) => <Text key={attempt.meshTaskId} selectable style={muted}>
      Attempt {i + 1} · {attempt.peerId}{attempt.agentId && " · " + attempt.agentId} · {attempt.state}
    </Text>)}
    {task.protocol === "a2a" ? <Text style={muted}>A2A service · {member?.service} · Status only</Text>
      : <Recovery {...props} task={task} />}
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
          {t.similarGoal && <Text style={detail}>Same title as active work · check for duplication before approval.</Text>}
          <Text selectable style={detail}>{t.projectId} · {t.baseCommit}</Text>
          <Text style={detail}>Writes · {t.writes?.join(", ") || "Entire project"} · Contracts · {t.contracts?.join(", ") || "None declared"}</Text>
          {!!t.workReceipts?.length && <Text selectable style={detail}>Work receipts · {t.workReceipts.join(", ")}</Text>}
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
