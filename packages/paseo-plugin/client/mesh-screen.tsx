import { useEffect, useState } from "react";
import { useWorkspaceLayout, useRpc, type PluginScreenProps } from "@getpaseo/plugin/client";
import { Icon, ScrollView } from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";
import { Pressable, Text, View } from "react-native";
import { TaskCard, useTasks } from "./tasks";
import { CoordinationCard, needsReview } from "./coordination";
import { VerifiedDeliverables } from "./result";
import { AddProject, ProjectOverview } from "./projects";
import { ExecutionRuns } from "./execution-runs";
import { machineName } from "./machines";
import { useNames } from "./names";
import { PaseoNodesView } from "./paseo-nodes";
import { MachineMap } from "./machine-map";
import { MeshSettingsScreen } from "./settings";
import { RunEditor, type Target } from "./run-editor";
import { AccentCard, MicroLabel, PulseButton, PulseShell, StaleLockBanner, StatusPill } from "./pulse";
import { CockpitScreen } from "./cockpit";
import { isUuid } from "./uuid";
import { workspaceRpc, terminalTaskStates, type Run } from "../shared/events";
import { peersRpc } from "../shared/discovery";
import { introduceMachineRpc } from "../shared/machines";
import { registerAppHost } from "./intro";
import { linksRpc } from "../shared/trust";

const tabs = ["Overview", "Machines", "Settings"] as const;
const taskTabs = ["Overview", "Machines", "Tasks", "Settings"] as const;
type Tab = typeof taskTabs[number];

export function MeshScreen(props: PluginScreenProps) {
  return <Dashboard key={JSON.stringify([props.host.id, props.params])} {...props} />;
}

function Dashboard(props: PluginScreenProps) {
  const { host, layout, theme } = props;
  const route = props.params;
  const planLink = route?.view === "teams" && isUuid(route.runId) ? route.runId : undefined;
  const linked = !!(route?.runId && route.taskId && route.meshTaskId);
  const routedPeer = route?.view === "machines" && typeof route.peerId === "string" ? route.peerId : undefined;
  const routedGoal = isUuid(route?.goalId) ? route.goalId : undefined;
  const routedEscalation = isUuid(route?.escalationId) ? route.escalationId : undefined;
  const [requestedTab, switchTo] = useState<Tab>(
    linked || planLink ? "Tasks" : routedPeer ? "Machines" : "Overview",
  );
  const [projectView, viewProject] = useState<{ mode: "add" } | { mode: "project"; id: string }>();
  const projectId = projectView?.mode === "project" ? projectView.id : undefined;
  const openProject = (id: string) => { viewProject({ mode: "project", id }); switchTo("Overview"); };
  const [focusPeer, focusOn] = useState(routedPeer);
  const [paseoSelection, selectPaseoHost] = useState("");
  const [editor, plan] = useState<Target>();
  const [focus, select] = useState<{ run?: string; task?: string; attempt?: string }>(linked
    ? { run: route.runId, task: route.taskId, attempt: route.meshTaskId } : { run: planLink });
  const live = useTasks(host.id);
  const current = live.runs.find(run => run.id === focus.run)?.tasks.find(task => task.id === focus.task);
  const unavailable = focus.attempt && current?.meshTaskId !== focus.attempt;
  const readPeers = useRpc(peersRpc);
  const { data, isError, refetch, isFetching } = useQuery({
    queryKey: ["agentmesh", host.id, peersRpc.name],
    queryFn: () => readPeers({}), retry: false, gcTime: 0,
    refetchInterval: query => {
      const result = query.state.data;
      return result && !result.ready && result.error.code === "STARTING" ? 1000 : 10_000;
    },
  });
  const native = data?.runtime === "paseo";
  // Only the optional Google catalog provides peer IDs, services and links.
  const ready = !isError && data?.ready && data.runtime !== "paseo";
  const tab = native && requestedTab === "Tasks" ? "Overview" : requestedTab;
  const privateNetwork = ready && data.runtime === "private";
  const localPeerId = ready && !privateNetwork ? data.localPeerId : undefined;
  const peers = ready ? data.peers.filter(peer => peer.peerId !== data.localPeerId) : [];
  const introduceMachine = useRpc(introduceMachineRpc);
  useEffect(() => {
    if (!localPeerId) return;
    let unregister = () => {};
    let active = true;
    void registerAppHost({
      hostId: host.id,
      peerId: localPeerId,
      label: host.label || host.id,
      service: "paseo",
      introduce: peer => introduceMachine({ local: localPeerId, ...peer, method: "registry" }),
    }).then(res => {
      if (active) unregister = res.unregister;
      else res.unregister();
    }).catch(() => {});
    return () => { active = false; unregister(); };
  }, [localPeerId, host.id, host.label]);
  const preferences = useNames();
  const names = new Map(peers.map(peer => [peer.peerId, machineName(peer)]));
  if (ready && host.label) names.set(data.localPeerId, host.label);
  for (const [id, name] of preferences.aliases) names.set(id, name);
  const readLinks = useRpc(linksRpc);
  const { data: relationships, refetch: refreshLinks, isError: linksFailed } = useQuery({
    queryKey: ["agentmesh", host.id, "requests", ready ? data.localPeerId : ""], enabled: !!ready && (tab === "Overview" || tab === "Tasks"),
    queryFn: () => readLinks({ local: ready ? data.localPeerId : "" }), retry: 2, retryDelay: 500, gcTime: 0, refetchInterval: 10_000,
  });
  const requests = (relationships?.links ?? []).filter(link => link.phase === "incoming");
  const { colors, fontSize } = theme;
  const padding = layout.compact ? 12 : 20;
  const detail = { color: colors.foregroundMuted, fontSize: fontSize?.sm ?? 12 };
  const title = { color: colors.foreground, fontSize: fontSize?.base ?? 14, fontWeight: "600" as const };
  const section = { ...title, fontSize: fontSize?.xl ?? 20 };
  const card = { backgroundColor: colors.surface1, borderWidth: 1, borderColor: colors.border, borderRadius: 12, padding: 16, gap: 8 };
  const row = { flexDirection: "row" as const, flexWrap: "wrap" as const, gap: 8, alignItems: "center" as const };

  const disconnected = live.disconnected || live.status === "error" || live.status === "closed";
  const staleStream = live.status !== "live";
  const error = data && !data.ready ? data.error : undefined;
  const failed = !native && (isError || (error && error.code !== "STARTING"));
  const mutatingLocked = disconnected;

  function openRun(run?: string, task?: string, attempt?: string) {
    select({ run, task, attempt });
    plan(undefined);
    switchTo("Tasks");
  }

  const work = ready && !disconnected ? live.coordination : [];
  const [history, showHistory] = useState("");
  const [review, choose] = useState("");
  const conflicts = work.filter(needsReview);
  const approvals = ready && !disconnected ? live.tasks.filter(t => t.pendingPermission) : [];
  const projectName = (id: string) => relationships?.projects?.find(p => p.id === id)?.name ?? id;
  const projects = new Map<string, typeof live.runs>();
  for (const run of live.runs) {
    for (const id of new Set(run.tasks.map(t => t.projectId))) projects.set(id, [...(projects.get(id) ?? []), run]);
  }
  for (const id of relationships?.approved ?? []) if (!projects.has(id)) projects.set(id, []);
  for (const t of live.tasks) if (!projects.has(t.projectId)) projects.set(t.projectId, []);
  const assigned = new Set(live.runs.flatMap(r => r.tasks.map(t => t.meshTaskId)));
  const remaining = ready && !staleStream ? live.tasks.filter(t => !t.pendingPermission && !assigned.has(t.meshTaskId)) : [];
  const issues = !ready || staleStream ? [] : live.runs.flatMap(run => run.tasks.filter(t => t.pendingEffect || t.dispatchBlocker || t.workBlocked || t.stale || t.waiting.length ||
    ["failed", "input_required", "interrupted"].includes(t.state)).map(task => ({ task, run })));

  const lastUpdatedMs = Math.max(0, ...live.runs.flatMap(r => r.tasks.map(t => Date.parse(t.updatedAt ?? "") || 0)));
  const lastConfirmed = lastUpdatedMs ? new Date(lastUpdatedMs).toLocaleTimeString() : undefined;

  return <PulseShell
    theme={theme}
    compact={layout.compact}
    tabs={ready || tab === "Tasks" ? taskTabs : tabs}
    activeTab={tab}
    onSelectTab={name => {
      viewProject(undefined);
      switchTo(name);
    }}
  >
    {ready && editor && <ScrollView style={{ flex: 1, display: tab === "Tasks" ? "flex" : "none" }}
      contentContainerStyle={{ padding, gap: 14 }}>
      <RunEditor {...props} peers={peers} initial={editor} close={openRun} />
    </ScrollView>}
    {tab === "Settings" ? <MeshSettingsScreen {...props} showDiagnostics={!!failed} /> : tab === "Tasks" && ready && editor ? null :
    <ScrollView key={tab} style={{ flex: 1 }} contentContainerStyle={{ padding, gap: 14 }}>
      {!native && disconnected && <StaleLockBanner theme={theme} lastConfirmed={lastConfirmed} onRetry={() => { live.retry(); void refetch(); }} />}
      {!native && !disconnected && staleStream && <Text style={detail}>Reconnecting · showing last confirmed task status</Text>}

      {tab === "Overview" && projectView?.mode === "add" && ready &&
        <AddProject {...props} open={openProject} close={() => viewProject(undefined)} refresh={refreshLinks} />}
      {tab === "Overview" && projectId !== undefined && ready && (
        relationships && !linksFailed ? <ProjectOverview {...props} key={data.localPeerId + ":" + projectId}
          local={data.localPeerId} peers={peers} names={names} links={relationships} projectId={projectId}
          runs={projects.get(projectId) ?? []} tasks={live.tasks.filter(t => t.projectId === projectId && !assigned.has(t.meshTaskId))}
          open={openProject} close={() => viewProject(undefined)} refresh={refreshLinks} inspect={openRun} /> :
        <PulseButton theme={theme} label={linksFailed ? "Projects unavailable · Retry" : "Loading project…"} onPress={() => void refreshLinks()} />)}
      {tab === "Overview" && !projectView && !native && <View style={{ ...row, justifyContent: "space-between" }}>
        <Text accessibilityRole="header" style={{ ...section, flexGrow: 1 }}>Projects</Text>
        {ready && (privateNetwork || !staleStream) && <StatusPill theme={theme} dot tone="success" label={privateNetwork ? "LOCAL ONLY" : lastConfirmed ? "Live · " + lastConfirmed : "Live"} />}
        {ready && <PulseButton theme={theme} icon="Plus" label="Add project" primary compact onPress={() => viewProject({ mode: "add" })} />}
      </View>}

      {(tab === "Machines" || (tab === "Overview" && !projectView && (native || failed))) && <PaseoNodesView
        host={host} theme={theme} layout={layout} map={native && tab === "Machines"} selected={paseoSelection}
        inspect={native ? id => { selectPaseoHost(id); switchTo("Machines"); } : undefined} />}
      {privateNetwork && (tab === "Overview" || tab === "Machines") &&
        <Text style={detail}>Private network ready on this computer. Mesh execution is local only.</Text>}
      {tab === "Machines" && ready && <>
        <MachineMap {...props} openProject={openProject} discover={async () => {
          const next = await refetch();
          if (!next.isSuccess || !next.data.ready || next.data.runtime === "paseo" || next.data.localPeerId !== data.localPeerId) return;
          return next.data.peers.filter(p => p.peerId !== data.localPeerId && !peers.some(previous => previous.peerId === p.peerId));
        }} preferences={preferences} key={data.localPeerId + (focusPeer ?? "")} peers={peers} caller={data.localPeerId} focus={focusPeer}
          runs={live.runs} stale={staleStream} openRun={openRun}
          delegate={target => { if (mutatingLocked) return; plan(target); switchTo("Tasks"); }} />
      </>}

      {!native && error?.code === "STARTING" && (tab === "Overview" || tab === "Machines") &&
        <Text style={detail}>Google AgentMesh · {error.message}</Text>}
      {failed && (tab === "Overview" || tab === "Machines") && <AccentCard theme={theme} tone="warning">
        <Text style={title}>{isError ? "Paseo connection" : error?.code === "INVALID_SETTINGS" ? "Host settings" : "Optional Google AgentMesh connection"}</Text>
        <Text style={detail}>{isError ? "Check the Paseo host connection." : error?.message ?? "Reading the latest mesh status…"}</Text>
        {error && <Text selectable style={detail}>{error.code} {error.status}</Text>}
        <View style={row}>
          {tab === "Overview" && <PulseButton theme={theme} compact label="View Paseo hosts" onPress={() => switchTo("Machines")} />}
          <PulseButton theme={theme} compact primary label="Open settings" onPress={() => switchTo("Settings")} />
          <PulseButton theme={theme} compact label={isFetching ? "Refreshing…" : "Refresh"} onPress={() => void refetch()} />
        </View>
      </AccentCard>}

      {tab === "Overview" && !projectView && !native && <CockpitScreen {...props} initialGoalId={routedGoal} initialEscalationId={routedEscalation} openSettings={() => switchTo("Settings")} />}

      {tab === "Machines" && work.length > 0 && <View style={card}>
        <MicroLabel theme={theme}>Reserved work by machine</MicroLabel>
        {[...new Set(work.map(w => w.worker))].map(worker => <Text key={worker} style={detail}>
          {worker} · {work.filter(w => w.worker === worker && ["active", "stopped", "drift"].includes(w.state)).length} held
        </Text>)}
      </View>}

      {tab === "Tasks" && !!work.length && <>
        <Text accessibilityRole="header" style={section}>Project coordination</Text>
        {work.filter(w => w.state !== "unused" && (w.state !== "released" || w.decision === "release")).sort((a, b) =>
          Number(b.attempt === review) - Number(a.attempt === review)).map(w => {
          const assignment = w.assignment;
          const local = assignment && live.runs.some(run => run.id === assignment.runId);
          return <CoordinationCard key={w.version} {...props} work={w} rows={work}
            {...(local && assignment ? { openTask: () => openRun(assignment.runId, assignment.taskId) } : {})} />;
        })}
      </>}

      {tab === "Overview" && !projectView && !native && <>
        {!!(requests.length || conflicts.length || approvals.length || issues.length) && <Text accessibilityRole="header" style={title}>Needs attention</Text>}
        {requests.map(link => <AccentCard key={link.peerId + link.service} theme={theme} tone="accent">
          <Text style={title}>{names.get(link.peerId) ?? link.name} wants to connect</Text>
          <Text style={detail}>Accept or decline from Machines.</Text>
          <PulseButton theme={theme} compact primary disabled={mutatingLocked} label="Review"
            onPress={() => { focusOn(link.peerId); switchTo("Machines"); }} />
        </AccentCard>)}
        {conflicts.map(w => <AccentCard key={w.attempt} theme={theme} tone="warning">
          <Text style={title}>{w.repositoryId} · {w.session}</Text>
          <Text style={detail}>{w.state === "blocked" ? "Competing work" :
            w.state === "drift" ? "Check write scope" : "Review pending output"}</Text>
          <PulseButton theme={theme} compact disabled={mutatingLocked}
            label={w.state === "blocked" ? "Review overlap" : "Review work"}
            onPress={() => { choose(w.attempt); openRun(); }} />
        </AccentCard>)}
        {approvals.map(task => {
          const run = live.runs.find(r => r.tasks.some(t => t.meshTaskId === task.meshTaskId));
          const assignment = run?.tasks.find(t => t.meshTaskId === task.meshTaskId);
          if (run && assignment) return <AccentCard key={task.meshTaskId} theme={theme} tone="warning">
            <View style={{ ...row, gap: 12 }}>
              <View style={{ flexGrow: 1, flexShrink: 1, flexBasis: 260, gap: 6 }}>
                <Text style={{ ...detail, color: colors.statusWarning }}>{task.pendingPermission?.kind === "tool" ? "Task blocked" : "Approval needed"}</Text>
                <Text style={title}>{task.pendingPermission?.title ?? assignment.title}</Text>
                <Text style={detail}>{projectName(task.projectId)} · {assignment.title} · {names.get(task.peerId) ?? task.peerId}</Text>
              </View>
              <Pressable accessibilityRole="button" accessibilityLabel={"Open assignment · " + assignment.title}
                style={{ ...row, flexWrap: "nowrap", minHeight: 44, paddingHorizontal: 14, borderRadius: 9, backgroundColor: colors.surface2 }}
                onPress={() => openRun(run.id, assignment.id, task.meshTaskId)}>
                <Icon name="ArrowUpRight" color={colors.foreground} size={16} />
                <Text style={title}>{task.pendingPermission?.kind === "tool" ? "View task" : "Review request"}</Text>
              </Pressable>
            </View>
          </AccentCard>;
          return <View key={task.meshTaskId} style={{ gap: 5 }}>
            <TaskCard {...props} task={task} />
          </View>;
        })}
        {issues.filter(({ task }) => !approvals.some(t => t.meshTaskId === task.meshTaskId)).map(({ run, task }) =>
          <Pressable key={run.id + task.id} accessibilityRole="button" accessibilityLabel={"Open assignment · " + task.title}
            onPress={() => openRun(run.id, task.id, task.meshTaskId)}>
            <AccentCard theme={theme} tone={task.state === "failed" ? "danger" : "warning"}>
              <Text style={title}>{task.title} · {task.pendingEffect ? "Reconcile operation" : task.state.replace("_", " ")}</Text>
              <Text style={detail}>{task.dispatchBlocker ?? run.title}{task.stale ? " · Last confirmed status" : ""}
                {task.waiting.length ? " · Waiting for " + task.waiting.map(id => run.tasks.find(t => t.id === id)?.title ?? id).join(", ") : ""}
              </Text>
            </AccentCard>
          </Pressable>)}
        <View style={row}>
          <Text accessibilityRole="header" style={title}>All projects</Text>
          {ready && !!projects.size && <Text style={detail}>{projects.size}</Text>}
        </View>
        {ready && !projects.size && <Text style={detail}>No project tasks yet.</Text>}
        {ready && !!projects.size && <View style={{ ...card, padding: 0, gap: 0, overflow: "hidden" }}>
          {[...projects].map(([project, runs], index) => {
            if (!runs.length) return <Pressable key={project} accessibilityRole="button" accessibilityLabel={"Open project · " + projectName(project)}
              onPress={() => openProject(project)} style={{ ...row, padding: 18, borderTopWidth: index ? 1 : 0, borderColor: colors.border }}>
              <Icon name="Folder" color={colors.accent} size={18} />
              <Text style={{ ...title, flexGrow: 1 }}>{projectName(project)}</Text>
              <Icon name="ChevronRight" color={colors.foregroundMuted} size={16} />
            </Pressable>;
            const active = runs.filter(r => r.tasks.some(t => t.projectId === project && !terminalTaskStates.has(t.state)));
            const current = active.length ? active : runs.slice(-1);
            const run = current.at(-1)!;
            const tasks = current.flatMap(r => r.tasks.filter(t => t.projectId === project));
            const peers = new Set(current.flatMap(r => r.tasks.filter(t => t.projectId === project)
              .map(t => t.currentPeer ?? r.members.find(m => m.id === t.memberId)?.peerId)).filter(Boolean));
            const needsInput = tasks.some(t => t.state === "input_required" || approvals.some(a => a.meshTaskId === t.meshTaskId));
            let status = "Queued";
            if (tasks.some(t => t.state === "working")) status = "In progress";
            if (tasks.every(t => t.state === "completed")) status = "Completed";
            if (tasks.some(t => ["failed","blocked","interrupted"].includes(t.state))) status = "Blocked";
            if (tasks.every(t => t.state === "canceled")) status = "Canceled";
            if (needsInput) status = "Needs input";
            if (current.some(r => r.approval === "pending")) status = "Awaiting approval";
            if (staleStream || tasks.some(t => t.stale)) status = "Last confirmed";
            return <View key={project} style={{ gap: 12, padding: 18, borderTopWidth: index ? 1 : 0, borderColor: colors.border }}>
              <View style={{ ...row, gap: 16 }}>
                <Pressable accessibilityRole="button" accessibilityLabel={"Open project · " + projectName(project)}
                  onPress={() => openProject(project)} style={{ ...row, flexWrap: "nowrap", flexGrow: 2, flexBasis: 265, minHeight: 50, gap: 12 }}>
                  <View style={{ backgroundColor: colors.surface2, borderRadius: 9, padding: 10 }}>
                    <Icon name="Folder" color={colors.accent} size={18} />
                  </View>
                  <View style={{ gap: 5, flexShrink: 1 }}>
                    <Text style={title}>{projectName(project)}</Text>
                    <Text style={detail}>{run.title}</Text>
                  </View>
                </Pressable>
                <View style={{ flexGrow: 1, flexBasis: 145, gap: 5 }}>
                  <Text style={detail}>{tasks.length} {tasks.length === 1 ? "task" : "tasks"} · {peers.size} {peers.size === 1 ? "machine" : "machines"}</Text>
                </View>
                {!staleStream && <ProjectTasks {...props} run={run} projectId={project} />}
                <Text style={{ ...detail, color: needsInput ? colors.statusWarning : colors.accent }}>● {status}</Text>
              </View>
            {runs.length > 1 && <View style={row}>
              <PulseButton theme={theme} compact label={history === project ? "Hide runs" : runs.length + " runs"}
                onPress={() => showHistory(history === project ? "" : project)} />
              {history === project && runs.map(run => <PulseButton key={run.id} theme={theme} compact
                label={run.title} onPress={() => openRun(run.id)} />)}
            </View>}
          </View>;
          })}
        </View>}
        {!!remaining.length && <Text accessibilityRole="header" style={section}>Tasks</Text>}
        {remaining.map(task => <TaskCard key={task.meshTaskId} {...props} task={task} />)}
      </>}

      {tab === "Tasks" && <>
        {failed && <Text style={detail}>Google AgentMesh · Discovery unavailable. Check Paseo hosts in Machines.</Text>}
        {ready && <View style={{ ...row, justifyContent: "space-between" }}>
          <Text accessibilityRole="header" style={section}>Mesh tasks</Text>
          <PulseButton theme={theme} primary compact label="New task" icon="Plus" disabled={mutatingLocked}
            onPress={() => plan({ peerId: "", service: "" })} />
        </View>}
        {!focus.run && remaining.map(task => <TaskCard key={task.meshTaskId} {...props} task={task} />)}
        {unavailable ? <View style={card}>
          <Text style={title}>This attempt is no longer current or access is unavailable.</Text>
          {current && <PulseButton theme={theme} compact label="View current assignment" onPress={() => openRun(focus.run, focus.task)} />}
          <PulseButton theme={theme} compact label="Open tasks" onPress={() => openRun()} />
        </View> : (focus.run || live.runs.length) ? <ExecutionRuns {...props} runs={live.runs} stale={staleStream}
          machineNames={names} remember={(run, task) => select({ run, task,
            attempt: live.runs.find(r => r.id === run)?.tasks.find(t => t.id === task)?.meshTaskId })}
          initialRun={focus.run} initialTask={focus.task} renderTask={id => {
            const task = live.tasks.find(t => t.meshTaskId === id);
            return task && <TaskCard key={id} {...props} task={task} />;
          }} /> : !remaining.length && !work.length && <Text style={detail}>No task history for this host.</Text>}
      </>}
    </ScrollView>}
  </PulseShell>;
}

function ProjectTasks(props: PluginScreenProps & { run: Run; projectId: string }) {
  const { projectId, run, host } = props;
  const resolve = useRpc(workspaceRpc);
  const binding = useQuery({
    queryKey: ["agentmesh", host.id, workspaceRpc.name, projectId, run.workspaceId],
    queryFn: () => resolve({ projectId, preferred: run.workspaceId ?? undefined }),
    retry: false, gcTime: 0, refetchInterval: 15000,
  });
  if (!binding.isSuccess || !binding.data.workspaceId) return null;
  const { workspaceId } = binding.data;
  return <>
    {run.tasks.some(t => t.projectId === projectId && t.state === "completed") &&
      <VerifiedDeliverables {...props} summaryProjectId={projectId} />}
    {props.navigation && <OpenTasks {...props} checking={binding.isFetching} workspaceId={workspaceId} />}
  </>;
}

function OpenTasks({ navigation, theme, workspaceId, checking }: PluginScreenProps & { workspaceId: string; checking: boolean }) {
  const layout = useWorkspaceLayout(workspaceId);
  const [failed, fail] = useState(false);
  return <PulseButton theme={theme} disabled={checking} label={failed ? "Workspace unavailable" : "Open tasks"} compact onPress={() => {
    try {
      navigation?.openWorkspace({ workspaceId });
      layout.open({ panelId: "mesh-tasks" }, { placement: { type: "explorer" } });
      fail(false);
    } catch { fail(true); }
  }} />;
}
