import { useMutation, useQuery } from "@tanstack/react-query";
import { authorityRpc } from "../shared/events";
import { useRpc, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import { Icon, SettingsSelect } from "@getpaseo/plugin/client/ui";
import { useState } from "react";
import { Pressable, Text, View } from "react-native";
import { planRpc, replanRpc, type Run } from "../shared/events";
import { coverage, matches, TaskStatus, TeamGraph, type Filter, type ViewMode } from "./graph";
import { PendingProposal, StartTask } from "./run-editor";
import { LeadChange } from "./lead";
import { Recovery } from "./recovery";
import { ResultReport, VerifiedDeliverables } from "./result";
import { Routing } from "./routing";
import { CombinationReview, OutputReview } from "./output-review";
import { Quality } from "./quality";
import { Release } from "./release";
import { Knowledge } from "./knowledge";
import { PersistentTeamsBar } from "./team-editor";
import { AccentCard, MicroLabel, StatusPill } from "./pulse";

type Props = PluginSurfaceProps & {
  runs: Run[]; stale: boolean; initialRun?: string; initialTask?: string;
  machineNames?: ReadonlyMap<string, string>;
  remember?: (run: string, task?: string) => void;
  renderTask?: (id: string) => React.ReactNode;
  create?: () => void;
  openInTeams?: (params: Record<string, string>) => void;
};

export function Teams(props: Props) {
  const { runs, theme: { colors, fontSize }, create } = props;
  const [id, select] = useState(props.initialRun ?? "");
  const run = runs.find(r => r.id === id) ?? runs[0];
  const primary = create && <Pressable accessibilityRole="button" accessibilityLabel="Create team run" onPress={create}
    style={{ flexDirection: "row", alignItems: "center", gap: 7, paddingHorizontal: 14, paddingVertical: 11,
      borderRadius: 9, backgroundColor: colors.accent }}>
    <Icon name="Plus" color={colors.accentForeground} size={16} />
    <Text style={{ color: colors.accentForeground ?? colors.surface0, fontSize: fontSize?.base ?? 14, fontWeight: "600" }}>Create team run</Text>
  </Pressable>;
  if (!run) return <View style={{ gap: 16 }}>
    <PersistentTeamsBar {...props} />
    <View style={{ alignItems: "center", paddingVertical: 24, gap: 16 }}>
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
      <Text accessibilityRole="header" style={{ color: colors.foreground, fontSize: fontSize?.xl ?? 23, fontWeight: "600" }}>Build your first team</Text>
      <Text style={{ color: colors.foregroundMuted, fontSize: fontSize?.base ?? 14, lineHeight: 21, maxWidth: 380, textAlign: "center" }}>
        Choose a lead, assign roles across machines and decide which tasks can run together.
      </Text>
      {primary}
    </View>
  </View>;
  return <View style={{ gap: 16 }}>
    <PersistentTeamsBar {...props} />
    <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 12 }}>
      <View style={{ flexGrow: 1, flexShrink: 1, flexBasis: 220, gap: 6 }}>
        <Text accessibilityRole="header" style={{ color: colors.foreground, fontWeight: "600", fontSize: fontSize?.xl ?? 22 }}>{run.title}</Text>
        <Text style={{ fontSize: fontSize?.sm ?? 13, color: colors.foregroundMuted }}>
          {run.members.length} {run.members.length === 1 ? "role" : "roles"} · {run.completed} of {run.total} completed
        </Text>
      </View>
      {!props.layout.compact && primary}
    </View>
    {runs.length > 1 && <SettingsSelect label="Switch run" value={run.id} onValueChange={next => { select(next); props.remember?.(next); }}
      options={runs.map(item => ({ label: item.title, value: item.id }))} />}
    <RunView {...props} run={run} key={run.id} />
    {props.layout.compact && primary}
  </View>;
}

type RunProps = Props & { run: Run };
const views = { Team: "Network", Machines: "Monitor", Dependencies: "GitBranch" } as const;
const filters: Filter[] = ["All", "Working", "Attention", "Ready", "Done"];

type RunTask = Run["tasks"][number];

function nextDecision(run: Run) {
  const choices: [string, (task: RunTask) => boolean][] = [
    ["Reconcile operation", task => !!task.pendingEffect],
    ["Review input", task => task.state === "input_required" && !task.stale],
    ["Review ownership", task => !!task.workBlocked],
    ["Check connection", task => !!task.stale],
    ["Review interruption", task => ["failed", "interrupted"].includes(task.state)],
    ["Review checkpoint", task => !!task.workAtRisk],
    ["Check prerequisite", task => !!task.waiting.length],
    [run.schedule ? "Review plan" : "Review assignment", task => task.state === "ready"],
  ];
  for (const [action, applies] of choices) {
    const task = run.tasks.find(applies);
    if (!task) continue;
    const blocker = run.tasks.find(t => t.id === task.waiting[0]);
    return { action, task: blocker ?? task };
  }
}

function RunStatus({ run, machineNames, theme: { colors, fontSize }, stale, focus }: RunProps & { focus: (id: string) => void }) {
  const next = nextDecision(run);
  const workers = run.tasks.filter(task => task.meshTaskId && !["completed", "canceled"].includes(task.state));
  const missing = workers.filter(task => coverage(task) !== "Verified off machine");
  const atRisk = workers.filter(task => task.workAtRisk);
  const updated = Math.max(0, ...run.tasks.map(t => Date.parse(t.updatedAt ?? "") || 0));
  const muted = { color: colors.foregroundMuted, fontSize: fontSize?.sm ?? 12 };
  const affected = new Set<string>();
  if (next) {
    const queue = [next.task.id];
    for (const id of queue) {
      for (const t of run.tasks) if (t.waiting.includes(id) && !affected.has(t.id)) {
        affected.add(t.id);
        queue.push(t.id);
      }
    }
  }
  const owner = next?.task.currentPeer ?? run.members.find(m => m.id === next?.task.memberId)?.peerId;
  return <View style={{ gap: 6 }}>
    <Text style={muted}>Last confirmed update · {updated ? new Date(updated).toLocaleString() : "No report yet"}</Text>
    {!stale && workers.length > 0 && <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
      <Text style={muted}>Off-machine copies · {workers.length - missing.length} of {workers.length} open tasks</Text>
      {!!missing.length && <Text style={{ ...muted, color: colors.statusWarning }}>{missing.length} without independent coverage</Text>}
      {!!atRisk.length && <Text style={{ ...muted, color: colors.statusWarning }}>Newer work at risk · {atRisk.map(t => t.title).join(", ")}</Text>}
    </View>}
    {next ? <Pressable accessibilityRole="button" accessibilityLabel={next.action + " · " + next.task.title}
      onPress={() => focus(next.task.id)} style={{ borderRadius: 12, backgroundColor: colors.surface1,
        padding: 13, gap: 5, borderLeftWidth: 3, borderLeftColor: stale ? colors.border : colors.accent }}>
      <Text style={muted}>{stale ? "Last confirmed decision" : "Next decision"}</Text>
      <Text style={{ color: colors.foreground, fontSize: fontSize?.base ?? 15, fontWeight: "600" }}>{next.action} · {next.task.title}</Text>
      {!!affected.size && <Text style={muted}>Affected · {run.tasks.filter(t => affected.has(t.id)).map(t => t.title).join(", ")}</Text>}
      {owner && <Text style={muted}>{affected.size ? "Single-machine dependency" : "Assigned machine"} · {machineNames?.get(owner) ?? owner}</Text>}
    </Pressable> : <Text style={muted}>No pending decision</Text>}
  </View>;
}

function CoordinatorEvidence({ run, host, theme: { colors, fontSize } }: RunProps) {
  const inspect = useRpc(authorityRpc);
  const { data, isError, isFetching } = useQuery({
    queryKey: ["agentmesh", host.id, authorityRpc.name, run.id, run.revision],
    queryFn: () => inspect({ runId: run.id, revision: run.revision }),
    gcTime: 0, retry: false, refetchInterval: 10_000,
  });
  const detail = { color: colors.foregroundMuted, fontSize: fontSize?.sm ?? 12 };
  if (isError || isFetching || !data || data.state === "waiting")
    return <Text style={detail}>Waiting for coordinator · Check authority and replica access</Text>;
  return <View style={{ gap: 4 }}>
    {data.state === "incomplete" ? <Text style={{ color: colors.statusWarning }}>Waiting for coordinator · Run copy unavailable</Text> : <>
      <Text style={detail}>Coordinator · {data.owner} · This run</Text>
      {data.transfers.map(change => <Text key={change.epoch} style={detail}>Revision {change.revision} · {change.from} → {change.to}</Text>)}
      {data.state === "reconciling" && <Text style={detail}>Waiting for coordinator · Reconcile pending decisions</Text>}
    </>}
    <Text style={detail}>Last acknowledged revision · {data.acknowledged}</Text>
  </View>;
}

function RunView(props: RunProps) {
  const { run, theme: { colors, fontSize }, stale, layout } = props;
  const [section, navigate] = useState<"Plan" | "Live" | "Result">("Live");
  const current = stale ? "Live" : section;
  const approved = run.approval === "approved" && (run.expiresAt ?? 0) > Date.now();
  const [mode, change] = useState<ViewMode>("Team");
  const [selection, select] = useState(run.id === props.initialRun ? props.initialTask ?? "" : "");
  const [filter, apply] = useState<Filter>("All");
  const [width, resize] = useState(0);
  const [tools, expand] = useState(false);
  const active = run.tasks.find(task => task.id === selection && matches(task, filter));
  const compact = layout.compact || (width > 0 && width < 670);
  const muted = { color: colors.foregroundMuted, fontSize: fontSize?.sm ?? 13 };
  const row = { flexDirection: "row" as const, alignItems: "center" as const, flexWrap: "wrap" as const, gap: 6 };
  const visible = run.tasks.filter(task => matches(task, filter));
  function focus(id: string) {
    if (id && !visible.some(task => task.id === id)) apply("All");
    select(id);
    props.remember?.(run.id, id);
  }
  const inspector = active && <Inspector key={JSON.stringify([active.id, active.meshTaskId])} {...props} task={active} select={focus} />;
  return <View onLayout={event => resize(event.nativeEvent.layout.width)} style={{ gap: 14 }}>
    {stale && <Text style={{ color: colors.statusWarning }}>Disconnected · last confirmed status</Text>}
    {!stale && <View style={{ ...row, backgroundColor: colors.surface1, padding: 4, borderRadius: 12 }}>
      {(["Plan", "Live", "Result"] as const).map(page => {
        const activePage = current === page;
        const label = page === "Plan" ? "Plan · " + (approved ? "Approved" : "Review assignments") :
          page === "Result" ? "Result · " + run.title : "Live";
        return <Pressable key={page} accessibilityRole="tab" accessibilityLabel={label}
          accessibilityState={{ selected: activePage }} onPress={() => navigate(page)}
          style={{ flexGrow: 1, flexBasis: 72, minHeight: 44, padding: 8, alignItems: "center", justifyContent: "center",
            backgroundColor: activePage ? colors.accent : colors.surface1, borderRadius: 9 }}>
          <Text style={{ fontWeight: "600", color: activePage ? colors.accentForeground ?? colors.surface0 : colors.foreground }}>{page}</Text>
        </Pressable>;
      })}
    </View>}
    {current === "Plan" && <ReviewPlan {...props} approved={approved} />}
    {current === "Result" && <ResultReport {...props} />}
    {current === "Live" && <>
    {!stale && run.total > 0 && (run.completed === run.total ? <VerifiedDeliverables {...props} /> :
      <Text style={muted}>Verified deliverables · 0 of {run.total} · Awaiting combined revision</Text>)}
    <RunStatus {...props} focus={focus} />
    {!stale && (run.authorityManaged ? <CoordinatorEvidence {...props} /> :
      <Text style={muted}>Coordinator · {props.machineNames?.get(run.owner) ?? run.owner} · Single-host coordination</Text>)}
    <View style={{ ...row, borderBottomWidth: 1, borderColor: colors.border }}>
      {(Object.keys(views) as ViewMode[]).map(value => <Pressable key={value} accessibilityRole="button"
        accessibilityLabel={value} accessibilityState={{ selected: mode === value }} onPress={() => change(value)}
        style={{ ...row, minHeight: 44, paddingVertical: 11, paddingHorizontal: compact ? 5 : 12, borderBottomWidth: 2,
          borderColor: mode === value ? colors.accent : colors.surface0 }}>
        <Icon name={views[value]} color={mode === value ? colors.foreground : colors.foregroundMuted} size={15} />
        <Text style={{ fontWeight: "600", fontSize: compact ? fontSize?.sm ?? 12 : fontSize?.base ?? 14, color: mode === value ? colors.foreground : colors.foregroundMuted }}>{value}</Text>
      </Pressable>)}
    </View>
    <View style={row}>
      {filters.map(value => {
        const count = run.tasks.filter(t => matches(t, value)).length;
        if (!count && value !== filter && value !== "All") return null;
        return <Pressable key={value} accessibilityRole="button" accessibilityLabel={"Show " + value.toLowerCase()}
          accessibilityState={{ selected: filter === value }} onPress={() => {
            apply(value);
            if (active && !matches(active, value)) focus("");
          }} style={{ ...row, minHeight: 44, paddingVertical: 7, paddingHorizontal: 11, borderWidth: 1, borderRadius: 22,
            backgroundColor: filter === value ? colors.foreground : colors.surface0,
            borderColor: filter === value ? colors.foreground : colors.border }}>
          {value === "Attention" && <View style={{ height: 7, width: 7, borderRadius: 4, backgroundColor: colors.statusWarning }} />}
          <Text style={{ color: filter === value ? colors.surface0 : colors.foreground, fontSize: fontSize?.sm ?? 12, fontWeight: "500" }}>{value}  {count}</Text>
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
    {!stale && run.workspaceId && <LeadChange {...props} key={[props.host.id, run.id, run.lead, run.revision].join(":")} />}
    </>}
    {!stale && current !== "Plan" && <>
      <Pressable accessibilityRole="button" accessibilityLabel="Run tools" accessibilityState={{ expanded: tools }}
        onPress={() => expand(!tools)} style={{ ...row, paddingVertical: 10 }}>
        <Icon name={tools ? "ChevronDown" : "ChevronRight"} color={colors.foreground} size={16} />
        <Text style={{ color: colors.foreground, fontWeight: "600", fontSize: fontSize?.base ?? 14 }}>Run tools</Text>
        <Text style={muted}>Evidence, delivery and lessons</Text>
      </Pressable>
      {tools && <><Quality {...props} /><Release {...props} /><Knowledge {...props} /></>}
    </>}
  </View>;
}

function age(iso: string) {
  const minutes = Math.floor((Date.now() - Date.parse(iso)) / 60_000);
  if (minutes < 0) return "with unknown clock offset";
  if (!minutes) return "just now";
  if (minutes < 60) return minutes + " min ago";
  if (minutes < 1440) return Math.floor(minutes / 60) + " h ago";
  return Math.floor(minutes / 1440) + " d ago";
}

function Inspector(props: RunProps & { task: Run["tasks"][number]; select: (id: string) => void }) {
  const { run, task, theme, stale, select } = props;
  const { colors, fontSize } = theme;
  const [identity, showIdentity] = useState(false);
  const [panelTab, setPanelTab] = useState<"All" | "Details" | "Chat" | "Diff" | "Recovery">("All");
  const show = (tab: "Details" | "Chat" | "Diff" | "Recovery") => panelTab === "All" || panelTab === tab;
  const member = run.members.find(m => m.id === task.memberId);
  const peer = task.currentPeer ?? member?.peerId;
  const muted = { color: colors.foregroundMuted, fontSize: fontSize?.sm ?? 12 };
  const normal = { color: colors.foreground, fontSize: fontSize?.base ?? 14 };
  const heading = { ...normal, fontWeight: "600" as const };
  const links = run.tasks.filter(t => task.requires.includes(t.id) || t.requires.includes(task.id) ||
    t.parentId === task.id || task.parentId === t.id);
  return <View style={{ gap: 12, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface1, borderRadius: 14, padding: 15 }}>
    <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center" }}>
      <TaskStatus theme={theme} task={task} />
      <Pressable accessibilityRole="button" accessibilityLabel="Close details" onPress={() => select("")} style={{ minWidth: 44, minHeight: 44, alignItems: "center", justifyContent: "center" }}>
        <Icon name="X" color={colors.foregroundMuted} size={17} />
      </Pressable>
    </View>
    <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 4, backgroundColor: colors.surface0, padding: 3, borderRadius: 9, borderWidth: 1, borderColor: colors.border }}>
      {(["All", "Details", "Chat", "Diff", "Recovery"] as const).map(tabName => {
        const activeTab = panelTab === tabName;
        return <Pressable key={tabName} accessibilityRole="tab" accessibilityLabel={"Inspector · " + tabName}
          accessibilityState={{ selected: activeTab }} onPress={() => setPanelTab(tabName)}
          style={{ flexGrow: 1, minHeight: 34, paddingHorizontal: 8, paddingVertical: 5, borderRadius: 6,
            alignItems: "center", justifyContent: "center",
            backgroundColor: activeTab ? colors.surface2 : colors.surface0 }}>
          <Text style={{ fontSize: fontSize?.sm ?? 12, fontWeight: "600",
            color: activeTab ? colors.foreground : colors.foregroundMuted }}>{tabName}</Text>
        </Pressable>;
      })}
    </View>
    <View style={{ gap: 5 }}>
      <Text style={{ ...heading, fontSize: fontSize?.lg ?? 18 }}>{task.title}</Text>
      <Text style={normal}>{member?.role} · {peer && (props.machineNames?.get(peer) ?? peer)}</Text>
      {!stale && peer && props.machineNames?.has(peer) && <Pressable accessibilityLabel="Machine identity"
        accessibilityRole="button" accessibilityState={{ expanded: identity }} onPress={() => showIdentity(!identity)}
        style={{ minHeight: 44, justifyContent: "center" }}>
        <Text style={{ ...normal, fontWeight: "600" }}>{identity ? "Hide identity" : "Machine identity"}</Text>
        {identity && <Text selectable style={muted}>Peer ID · {peer}</Text>}
      </Pressable>}
      {!stale && <Text style={muted}>{task.projectId}</Text>}
      {!stale && props.openInTeams && task.meshTaskId && <Pressable accessibilityRole="button" accessibilityLabel="Open in Teams"
        onPress={() => props.openInTeams?.({ runId: run.id, taskId: task.id, meshTaskId: task.meshTaskId! })} style={{ paddingVertical: 8 }}>
        <Text style={{ color: colors.accent, fontSize: fontSize?.base ?? 14 }}>Open in Teams</Text>
      </Pressable>}
    </View>
    {!stale && show("Details") && <View style={{ gap: 5, paddingTop: 10, borderTopWidth: 1, borderColor: colors.border }}>
      <MicroLabel theme={theme}>Provider & Execution (ADR-0010)</MicroLabel>
      <Text style={muted}>Requested · {member?.provider ?? "Host default"}</Text>
      <Text style={normal}>Confirmed · {task.confirmedProvider ?? "Unknown"}</Text>
      <Text style={muted}>Capability · {task.protocol?.toUpperCase() ?? "Unconfirmed"}{member?.service ? " · " + member.service : ""}</Text>
      {task.updatedAt && <Text style={muted}>Updated · {new Date(task.updatedAt).toLocaleString()}</Text>}
      {!!task.workReceipts?.length && <Text selectable style={{ ...muted }}>Work receipts · {task.workReceipts.join(", ")}</Text>}
      {task.similarGoal && <Text style={{ color: colors.statusWarning, fontSize: fontSize?.sm ?? 12 }}>A task with the same title is active. Check for duplicate work.</Text>}
      {task.workBlocked && <Text style={{ color: colors.statusWarning, fontSize: fontSize?.sm ?? 12 }}>Ownership conflict · review with the coordinator before replanning.</Text>}
      {!run.schedule && task.baseCommit && <Text selectable style={{ ...muted }}>
        {task.baseCommit} · Writes · {task.writes?.join(", ") || "Entire repository"}
        {!!task.contracts?.length && " · Shared resources · " + task.contracts.join(", ")}
      </Text>}
      {task.stale && <AccentCard theme={theme} tone="warning">
        <StatusPill theme={theme} label="WAITING FOR STOP CONFIRMATION" tone="warning" mono dot />
        <Text style={{ color: colors.statusWarning, fontSize: fontSize?.sm ?? 12 }}>Last confirmed state · {task.state}</Text>
      </AccentCard>}
    </View>}
    {!stale && show("Details") && <Routing key={"routing:" + (task.meshTaskId ?? task.id)} {...props} />}
    {!stale && show("Diff") && <OutputReview {...props} />}
    {!stale && show("Recovery") && task.meshTaskId && task.protocol !== "a2a" && <View style={{ gap: 5 }}>
      <Text style={heading}>{coverage(task)}</Text>
      {task.checkpoint?.capturedAt && Number.isFinite(Date.parse(task.checkpoint.capturedAt)) &&
        <Text style={muted}>Captured {age(task.checkpoint.capturedAt)} · {new Date(task.checkpoint.capturedAt).toLocaleString()}</Text>}
      {task.checkpoint && <Text style={muted}>Excluded · {task.checkpoint.omissions?.join(", ") ||
        (task.checkpoint.omissions ? "None reported" : "Unknown")}</Text>}
      {task.workAtRisk && <Text style={{ ...normal, color: colors.statusWarning }}>Newer work at risk · {task.checkpointIssue === "denied"
        ? "Check mesh credentials and checkpoint access on both hosts"
        : task.checkpointIssue === "unavailable" ? "Check the worker connection and checkpoint storage"
        : "Waiting for a safe checkpoint"}</Text>}
      <Text style={muted}>Resume requires a compatible host, fresh grants and proof the previous worker cannot write.</Text>
    </View>}
    {!stale && show("Details") && task.progress && <View style={{ gap: 7 }}>
      <Text style={heading}>Reported · {task.progress.phase}</Text>
      {task.progress.milestones.map(m => <View key={m.id} style={{ flexDirection: "row", gap: 8, alignItems: "center" }}>
        <Icon name={m.done ? "CircleCheck" : "Circle"} color={m.done ? colors.statusSuccess : colors.foregroundMuted} size={15} />
        <Text style={{ ...normal, flexShrink: 1 }}>{m.id}</Text>
      </View>)}
    </View>}
    {show("Details") && links.map(link => {
      const relation = task.waiting.includes(link.id) ? "Waiting for" : task.requires.includes(link.id) ? "Requires" :
        link.requires.includes(task.id) ? "Required by" : task.parentId === link.id ? "From" : "Assigned to";
      return <Pressable key={link.id} accessibilityRole="button" onPress={() => select(link.id)}
        style={{ backgroundColor: colors.surface2, padding: 11, gap: 4, borderRadius: 9 }}>
        <Text style={muted}>{relation} {link.title}</Text>
        <TaskStatus theme={theme} task={link} />
      </Pressable>;
    })}
    {!stale && !task.stale && !run.schedule && !task.pendingEffect && task.state === "ready" && !task.attempts.length && <StartTask run={run} task={task} />}
    {!stale && !task.stale && !task.pendingEffect && task.meshTaskId && (show("Chat") || show("Details")) && props.renderTask?.(task.meshTaskId)}
    {!stale && show("Details") && task.attempts.map((attempt, i) => <Text key={attempt.meshTaskId} selectable style={muted}>
      Attempt {i + 1} · {props.machineNames?.get(attempt.peerId) ?? attempt.peerId}{attempt.agentId && " · " + attempt.agentId} · {attempt.state}
      {attempt.retired && " · Retired before handoff"}
      {attempt.lateResult && " · Late result (history only) · " + attempt.lateResult}
    </Text>)}
    {show("Recovery") && (task.protocol === "a2a" ? <Text style={muted}>A2A service · {member?.service} · Status only</Text>
      : <Recovery {...props} task={task} />)}
  </View>;
}

function ReviewPlan(props: RunProps & { approved: boolean }) {
  const { run, theme: { colors, fontSize } } = props;
  const [editing, edit] = useState<number>();
  const apply = useRpc(planRpc);
  const request = useMutation({ mutationFn: (action: "approve" | "pause" | "release" | "cancel") =>
    apply({ runId: run.id, revision: run.revision, action }) });
  const { schedule } = run;
  const detail = { color: colors.foregroundMuted, fontSize: fontSize?.sm ?? 12 };
  const { approved } = props;
  const button = (title: string, press: () => void) =>
    <Pressable accessibilityRole="button" accessibilityLabel={title} disabled={request.isPending} onPress={press}
      style={{ padding: 10, backgroundColor: colors.surface2, borderRadius: 8 }}>
      <Text style={{ color: colors.foreground, fontWeight: "600" }}>{title}</Text>
    </Pressable>;
  const dependencies = (task: RunTask) => task.requires.map(id => run.tasks.find(t => t.id === id)?.title ?? id).join(", ") || "None";
  if (!schedule) return <View style={{ gap: 10 }}>
    <Text accessibilityRole="header" style={{ color: colors.foreground, fontWeight: "600" }}>Manual assignments</Text>
    {run.tasks.map(task => {
      const member = run.members.find(m => m.id === task.memberId);
      return <View key={task.id} style={{ backgroundColor: colors.surface1, padding: 14, borderRadius: 12, gap: 6 }}>
        <Text style={{ color: colors.foreground, fontWeight: "600" }}>{task.title}</Text>
        <Text style={detail}>{member?.role} · {member?.provider ?? "Host default"} · {member?.peerId}</Text>
        <Text style={detail}>{task.projectId} · Requires · {dependencies(task)}</Text>
        {task.criteria?.map((check, i) => <Text key={i} style={detail}>• {check}</Text>)}
      </View>;
    })}
    <Text style={detail}>Open Live to inspect or start an assignment.</Text>
  </View>;
  const editable = schedule.proposal && run.approval === "pending" && !run.tasks.some(t => t.attempts.length);
  if (editable && editing === run.revision) return <View style={{ gap: 8 }}>
    {button("Discard edits", () => edit(undefined))}
    <PendingProposal {...props} close={() => edit(undefined)} />
  </View>;
  return <View style={{ gap: 8 }}>
    <Text accessibilityRole="header" style={{ color: colors.foreground, fontWeight: "600" }}>
      {run.cancelRequested ? "Cancellation requested" : approved ? "Approved" : run.approval === "paused" ? "Paused" : "Review assignments"}
    </Text>
      <Text selectable style={detail}>{schedule.source} · Revision {run.revision} · Limit {schedule.maxParallel} concurrent</Text>
      <Text selectable style={detail}>{schedule.digest}</Text>
      {editable && button("Edit proposal", () => edit(run.revision))}
      <Text style={detail}>First attempts only · No replacement, production write or release authorized.</Text>
      {schedule.requirements.map(r => <Text key={r.id} style={detail}>{r.text} · {r.criteria.join(", ")}</Text>)}
      {run.tasks.map(t => {
        const m = run.members.find(item => item.id === t.memberId);
        return <View key={t.id} style={{ gap: 6, padding: 14, backgroundColor: colors.surface1, borderRadius: 12 }}>
          <Text style={{ color: colors.foreground }}>{t.title} · {m?.provider} on {m?.peerId} via {m?.service ?? "paseo"}</Text>
          {t.similarGoal && <Text style={detail}>Same title as active work · check for duplication before approval.</Text>}
          <Text selectable style={detail}>{t.projectId} · {t.dispatchBase ?? t.baseCommit}</Text>
          {t.requiredOS && <Text style={detail}>Required system · {t.requiredOS}</Text>}
          {t.dispatchBlocker && <Text style={{ color: colors.statusWarning }}>{t.dispatchBlocker}</Text>}
          {run.placementHistory?.filter(change => change.taskId === t.id).map(change =>
            <Text key={change.revision} style={detail}>Approved move · {change.from} → {change.to} · {change.provider}</Text>)}
          {approved && schedule.proposal && t.state === "ready" && !t.attempts.length && !t.pendingEffect &&
            <ChangePlacement key={run.revision + ":" + t.dispatchBase} run={run} task={t} colors={colors} />}
          {t.state === "submitted" && <Text style={{ color: colors.statusWarning }}>Reconciling existing claim · cannot move work</Text>}
          <Text style={detail}>Writes · {t.writes?.join(", ") || "Entire project"} · Contracts · {t.contracts?.join(", ") || "None declared"}</Text>
          {!!t.workReceipts?.length && <Text selectable style={detail}>Work receipts · {t.workReceipts.join(", ")}</Text>}
          <Text style={detail}>Checks · {t.criteria?.join(", ")} · Requires · {dependencies(t)}</Text>
        </View>;
      })}
      {run.combinations?.map(choice => <CombinationReview key={run.revision + choice.digest} {...props} choice={choice} />)}
      <Text style={detail}>Paths describe intended changes. Worktrees isolate edits but cannot enforce file or spend limits.</Text>
      {run.cancelRequested ? <Text style={detail}>New starts stopped. Check remaining attempts for confirmation.</Text> : approved ? <>
        {button("Release ready tasks", () => request.mutate("release"))}
        {button("Pause new dispatches", () => request.mutate("pause"))}
      </> : button("Approve this plan for one hour", () => request.mutate("approve"))}
      {run.tasks.some(t => ["working", "submitted", "input_required"].includes(t.state)) &&
        button(run.cancelRequested ? "Reconcile cancellation" : "Cancel remaining work", () => request.mutate("cancel"))}
      {request.data && <Text style={detail}>{request.data.message}</Text>}
      {request.isError && <Text style={detail}>Check the host connection and reopen the plan.</Text>}
  </View>;
}

function ChangePlacement({ run, task, colors }: {
  run: Run; task: Run["tasks"][number]; colors: Props["theme"]["colors"];
}) {
  const review = useRpc(replanRpc);
  const request = useMutation({ retry: false, mutationFn: (approve?: { peerId: string; provider: string; base: string }) =>
    review({ runId: run.id, revision: run.revision, taskId: task.id, approve }) });
  const alternative = request.data?.alternative;
  const label = alternative ? "Approve move and start" : "Check placement";
  return <View style={{ gap: 6 }}>
    {request.data && <Text style={{ color: colors.foregroundMuted }}>{request.data.reason}</Text>}
    {alternative && <Text selectable style={{ color: colors.foreground }}>
      Move only this role to {alternative.peerId} · {alternative.provider} · {task.projectId} · {alternative.base}. Other approvals stay unchanged.
    </Text>}
    {request.isError && <Text style={{ color: colors.statusWarning }}>Recheck current access, approval and worker availability.</Text>}
    <Pressable accessibilityRole="button" accessibilityLabel={label + " · " + task.title} disabled={request.isPending}
      onPress={() => request.mutate(alternative)} style={{ paddingVertical: 10 }}>
      <Text style={{ color: colors.accent }}>{label}</Text>
    </Pressable>
  </View>;
}
