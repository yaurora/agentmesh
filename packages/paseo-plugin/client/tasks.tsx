import { PulseButton } from "./pulse";
import { WorkerChat } from "./live-sessions";
import { Delivery } from "./delivery";
import { isDeliveryReview } from "../shared/delivery";
import {
  useAgent, useRpc, useSubscription, useWorkspace, useWorkspaceLayout,
  type PluginComposerPillItemProps, type PluginComposerPillPopoverProps,
  type PluginSurfaceProps, type PluginWorkspacePanelProps,
} from "@getpaseo/plugin/client";
import { ComposerPill, ScrollView } from "@getpaseo/plugin/client/ui";
import { useMutation } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { useNames } from "./names";
import { Teams } from "./teams";
import { Conversation, type Decision } from "./conversation";
import { actionRpc, events, type Work, type Run, type Task } from "../shared/events";
import { respondPermissionRpc } from "../shared/tasks";

type ScopedTask = Task & { scope: string };

export function useTasks(hostId: string) {
  const [snapshot, set] = useState<{
    hostId: string; disconnected?: boolean; retired: string[]; coordination: Work[]; tasks: ScopedTask[]; runs: Run[]; streamId?: string; revision?: number;
  }>();
  const { status } = useSubscription(events, {}, ({ tasks, runs, coordination, streamId, revision }) => set(previous => {
    const prior = previous?.hostId === hostId ? previous : undefined;
    if (prior?.streamId && (!streamId || revision === undefined || prior.retired.includes(streamId))) return previous;
    if (prior && prior.streamId === streamId && prior.revision !== undefined &&
        (revision === undefined || revision <= prior.revision)) return previous;
    const retired = prior?.streamId && prior.streamId !== streamId ? [...prior.retired, prior.streamId] : prior?.retired ?? [];
    const unsafe = new Set<string>();
    const owners = new Map<string, Run>();
    for (const run of runs ?? []) for (const task of run.tasks) {
      if (task.meshTaskId) owners.set(task.meshTaskId, run);
      if (task.stale && task.meshTaskId) unsafe.add(task.meshTaskId);
      for (const attempt of task.attempts) if (attempt.meshTaskId !== task.meshTaskId) unsafe.add(attempt.meshTaskId);
    }
    const scoped = tasks.filter(t => !unsafe.has(t.meshTaskId)).map(task => {
      const run = owners.get(task.meshTaskId);
      const scope = JSON.stringify([hostId, streamId, run?.id, run?.revision, run?.lead, task.meshTaskId, task.peerId]);
      return { ...task, scope };
    });
    return { hostId, retired, tasks: scoped,
      coordination: coordination ?? [], runs: runs ?? [], streamId, revision };
  }));
  useEffect(() => {
    if (status === "error" || status === "closed") set(value => value && { ...value, disconnected: true });
  }, [status]);
  const current = snapshot?.hostId === hostId ? snapshot : undefined;
  const live = status === "live" && current && !current.disconnected;
  return { status: status === "live" && !live ? "connecting" : status,
    coordination: live ? current.coordination : [], runs: current?.runs ?? [], tasks: live ? current.tasks : [] };
}

function active(task: Task) {
  return ["submitted", "working", "input_required"].includes(task.state);
}

type CardProps = PluginSurfaceProps & { task: ScopedTask; workspaceId?: string };

export function TaskCard(props: CardProps) {
  return <CurrentTask key={props.task.scope} {...props} />;
}

function CurrentTask({ task, theme, navigation, workspaceId, layout }: CardProps) {
  const { aliases } = useNames();
  const { meshTaskId, pendingPermission: permission, git, agentId } = task;
  const agentWorkspace = useAgent(agentId ?? "", agent => agent.workspaceId);
  const [decision, recordDecision] = useState<Decision>();
  const action = useRpc(actionRpc);
  const respond = useRpc(respondPermissionRpc);
  const operation = useMutation({
    mutationFn: async (kind: "allow" | "deny" | "cancel" | "activity") => {
      if (kind === "activity" || kind === "cancel") return (await action({ meshTaskId, action: kind })).entries;
      if (!permission) throw new Error();
      const response = await respond({ meshTaskId, permissionId: permission.permissionId, decision: kind });
      if (!response.ok) throw new Error();
      recordDecision({ decision: kind, kind: permission.kind, at: new Date().toISOString() });
      return [];
    },
  });
  if (workspaceId && workspaceId !== (task.workspaceId ?? agentWorkspace)) return null;
  const { colors, fontSize } = theme;
  const normal = { color: colors.foreground, fontSize: fontSize?.base ?? 14 };
  const small = { color: colors.foregroundMuted, fontSize: fontSize?.sm ?? 12 };
  const color = task.state === "failed" ? colors.statusDanger : task.state === "completed" ? colors.statusSuccess
    : permission ? colors.statusWarning : colors.accent;
  const button = (label: string, onPress: () => void, danger = false) => (
    <Pressable accessibilityRole="button" accessibilityLabel={label} onPress={onPress} disabled={operation.isPending}
      style={{ backgroundColor: colors.surface2, paddingHorizontal: 12, paddingVertical: 10, borderRadius: 8 }}>
      <Text style={danger ? { ...normal, color: colors.statusDanger } : normal}>{label}</Text>
    </Pressable>
  );
  const outbound = task.direction === "outbound";
  const controls = outbound && task.state !== "submitted";
  const conversation = controls && task.protocol === "mcp" && !!task.assignmentRevision;
  return (
    <View style={{ padding: layout.compact ? 12 : 16, borderWidth: 1, borderColor: colors.border, gap: 9,
      backgroundColor: colors.surface1, borderRadius: 12 }}>
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8, justifyContent: "space-between" }}>
        <Text selectable style={{ ...normal, fontWeight: "600", maxWidth: "100%" }}>{task.projectId} · {aliases.get(task.peerId) ?? task.peerId}</Text>
        <Text style={{ ...small, color }}>{task.state.replace("_", " ")}</Text>
      </View>
      <Text style={small}>{task.direction} · {task.protocol.toUpperCase()} · {meshTaskId.slice(0, 10)}</Text>
      {task.ownership && <Text style={{ color: colors.statusWarning }}>
        {task.ownership === "waiting" ? "Waiting for coordinator" : task.ownership === "drift"
          ? "Review scope drift" : "Waiting for stop confirmation"}
      </Text>}
      {git && <Text selectable style={small}>
        {[git.branch, git.headSha?.slice(0, 8), git.dirty === undefined ? null : git.dirty ? "Modified" : "Clean", git.diffStat].filter(Boolean).join(" · ")}
      </Text>}
      {task.lastSummary && <Text selectable style={normal} numberOfLines={5}>{task.lastSummary}</Text>}
      {permission && <View style={{ gap: 6 }}>
        <Text style={{ ...normal, color: colors.statusWarning }}>{permission.kind} · {permission.toolName}</Text>
        <Text style={normal}>{permission.title ?? "Permission requested"}</Text>
        {permission.description && <Text selectable style={small}>{permission.description}</Text>}
        {outbound && <View style={{ flexDirection: "row", gap: 8 }}>
          {button("Allow", () => operation.mutate("allow"))}
          {button("Deny", () => operation.mutate("deny"), true)}
        </View>}
      </View>}
      {conversation && <Conversation task={task} scope={task.scope} theme={theme} decision={decision} />}
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
        {controls && task.protocol === "mcp" && !conversation && button("Activity", () => operation.mutate("activity"))}
        {controls && active(task) && button("Cancel", () => operation.mutate("cancel"), true)}
        {agentId && navigation && button(outbound ? "Open lead chat" : "Open agent", () => navigation.openAgent({ agentId }))}
      </View>
      {operation.isError && <Text style={{ ...small, color: colors.statusDanger }}>Action failed. Check task state and mesh access.</Text>}
      {operation.variables === "activity" && operation.data?.length === 0 && <Text style={small}>No activity yet.</Text>}
      {operation.data?.map((line, i) => <Text key={i} selectable style={small}>{line}</Text>)}
    </View>
  );
}

type ListProps = PluginSurfaceProps & { workspaceId?: string; agentId?: string; openInTeams?: (params: Record<string, string>) => void };
export function Tasks(props: ListProps) {
  return <TaskList {...props} live={useTasks(props.host.id)} />;
}

function TaskList({ live: { status, tasks, runs }, ...props }: ListProps & { live: ReturnType<typeof useTasks> }) {
  const { colors, fontSize } = props.theme;
  const filtered = tasks.filter(t => (!props.agentId || t.agentId === props.agentId) &&
    (!props.workspaceId || !t.workspaceId || t.workspaceId === props.workspaceId));
  const visibleRuns = runs.filter(r => !props.workspaceId || r.workspaceId === props.workspaceId);
  const showTeams = (!props.agentId || props.workspaceId) && visibleRuns.length > 0;
  const assigned = new Set(visibleRuns.flatMap(run => run.tasks.map(task => task.meshTaskId)));
  const standalone = showTeams ? filtered.filter(t => !assigned.has(t.meshTaskId)) : filtered;
  return <View style={{ gap: 10 }}>
    {showTeams && <Teams key={props.host.id} {...props} stale={status !== "live"} runs={visibleRuns}
      renderTask={id => {
        const task = filtered.find(t => t.meshTaskId === id);
        return task && <TaskCard key={id} {...props} task={task} />;
      }} />}
    {(!showTeams || standalone.length > 0) && <Text accessibilityRole="header"
      style={{ fontSize: fontSize?.xl ?? 20, color: colors.foreground, fontWeight: "600" }}>{showTeams ? "Other tasks" : "Tasks"}</Text>}
    {!showTeams && !filtered.length && <Text style={{ color: colors.foregroundMuted, fontSize: fontSize?.sm ?? 12 }}>
      {status === "live" ? "No tasks yet." : status === "connecting" ? "Connecting…" : "Task updates unavailable."}
    </Text>}
    {standalone.map(task => <TaskCard key={task.meshTaskId} {...props} task={task} />)}
  </View>;
}

export function TaskPanel(props: PluginWorkspacePanelProps) {
  const name = useWorkspace(props.workspaceId, workspace => workspace.title ?? workspace.name);
  const projectId = useWorkspace(props.workspaceId, workspace => workspace.projectId);
  return <ScrollView style={{ flex: 1, backgroundColor: props.theme.colors.surface0 }}
    contentContainerStyle={{ gap: 12, padding: props.layout.compact ? 12 : 20 }}>
    <Text style={{ color: props.theme.colors.foregroundMuted, fontSize: props.theme.fontSize?.sm ?? 12 }}>{name}</Text>
    {projectId ? <WorkspaceWork key={JSON.stringify([props.host.id, props.workspaceId, projectId])} {...props} projectId={projectId} /> :
      <Text style={{ color: props.theme.colors.foregroundMuted, fontSize: props.theme.fontSize?.sm ?? 12 }}>Repository binding unavailable</Text>}
  </ScrollView>;
}

function WorkspaceWork(props: PluginWorkspacePanelProps & { projectId: string }) {
  const { host, workspaceId, projectId, theme } = props;
  const [open, toggle] = useState(false);
  const live = useTasks(host.id);
  const layout = useWorkspaceLayout(workspaceId);
  const { aliases } = useNames();
  const tasks = live.tasks.filter(t => t.workspaceId === workspaceId && t.projectId === projectId);
  const runs = live.runs.filter(r => r.workspaceId === workspaceId && r.tasks.every(t => t.projectId === projectId));
  const toTeams = (params: Record<string, string>) => props.openScreen({ screenId: "mesh", params });
  const small = { color: theme.colors.foregroundMuted, fontSize: theme.fontSize?.sm ?? 12 };
  return <Delivery {...props} work={(item, fingerprint) => {
    if (live.status !== "live") return { details: null };
    let active: string | undefined;
    const details = runs.filter(r => r.schedule?.delivery?.fingerprint === fingerprint).flatMap(run =>
      run.tasks.filter(t => t.id === item.id || t.id === item.reviewTask.id).map(task => {
        const member = run.members.find(m => m.id === task.memberId);
        const peer = task.currentPeer ?? member?.peerId;
        const reviewing = isDeliveryReview(task.id);
        const sha = task.outputHead;
        const locked = !!task.stale || !!task.pendingEffect;
        let state = task.state;
        if (locked) state = "Last confirmed";
        else if (run.approval === "pending") state = "Review plan";
        else if (task.state === "working") {
          state = reviewing ? "Reviewing" : "Drafting";
          active = state;
        } else if (["ready", "blocked", "submitted"].includes(task.state)) state = "Queued";
        return <View key={run.id + "/" + task.id} style={{ gap: 5 }}>
          <Text style={small}>{state} · {task.title}</Text>
          <Text style={small}>{member?.role} · {peer && (aliases.get(peer) ?? peer)}</Text>
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
            <PulseButton theme={theme} compact label={reviewing ? "Inspect review" : "Inspect draft"} disabled={locked} onPress={() => toTeams({
              view: "teams", runId: run.id, ...(task.meshTaskId && { taskId: task.id, meshTaskId: task.meshTaskId }),
            })} />
            {!locked && sha && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(sha) && <PulseButton theme={theme} compact label="Open diff"
              onPress={() => layout.open({ panelId: "paseo/commit-diff", params: { sha } })} />}
            {!locked && peer && <WorkerChat {...props} peer={peer} task={task} run={run} />}
          </View>
        </View>;
      }));
    return { active, details };
  }}>
    <PulseButton theme={theme} compact label={open ? "Hide workspace tasks" : "Show workspace tasks"} onPress={() => toggle(!open)} />
    {open && <TaskList {...props} live={{ ...live, tasks, runs }} openInTeams={toTeams} />}
  </Delivery>;
}

function TaskPopover(props: PluginComposerPillPopoverProps) {
  return <View style={{ flex: 1, minHeight: 0, maxHeight: 440 }}>
    <ScrollView style={{ flex: 1 }} contentContainerStyle={{ padding: 12 }}>
      <Tasks {...props} />
    </ScrollView>
  </View>;
}

export function TaskPill(props: PluginComposerPillItemProps) {
  const { tasks } = useTasks(props.host.id);
  const count = tasks.filter(task => task.agentId === props.agentId && active(task)).length;
  if (!count) return null;
  const label = `${count} remote task${count === 1 ? "" : "s"}`;
  return <ComposerPill icon="Network" label={label} onPress={() => props.openPopover(TaskPopover)} />;
}
