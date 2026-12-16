import { useEffect, useRef, useState } from "react";
import { useRpc, type PluginScreenProps } from "@getpaseo/plugin/client";
import { ScrollView } from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";
import { Pressable, Text, View } from "react-native";
import { TaskCard, useTasks } from "./tasks";
import { CoordinationCard, needsReview } from "./coordination";
import { RunResult } from "./result";
import { Teams } from "./teams";
import { ConnectGuide, machineName } from "./machines";
import { MachineMap } from "./machine-map";
import { MeshSettingsScreen } from "./settings";
import { RunEditor, type Target } from "./run-editor";
import { coverage } from "./graph";
import { AccentCard, KpiTile, MicroLabel, ProgressBar, PulseButton, PulseShell, StaleLockBanner, StatusPill } from "./pulse";
import { peersRpc, statusRpc } from "../shared/discovery";
import { introduceMachineRpc } from "../shared/machines";
import { registerAppHost } from "./intro";
import { linksRpc } from "../shared/trust";

const tabs = ["Overview", "Teams", "Machines", "Settings"] as const;
type Tab = typeof tabs[number];

export function MeshScreen(props: PluginScreenProps) {
  return <Dashboard key={JSON.stringify([props.host.id, props.params])} {...props} />;
}

function Dashboard(props: PluginScreenProps) {
  const { host, layout, theme } = props;
  const route = props.params;
  const linked = !!(route?.runId && route.taskId && route.meshTaskId);
  const routedPeer = route?.view === "machines" && typeof route.peerId === "string" ? route.peerId : undefined;
  const [tab, switchTo] = useState<Tab>(linked ? "Teams" : routedPeer ? "Machines" : "Overview");
  const [focusPeer, focusOn] = useState(routedPeer);
  const [details, expand] = useState(false);
  const [guide, showGuide] = useState(false);
  const [editor, plan] = useState<Target>();
  const [focus, select] = useState<{ run?: string; task?: string; attempt?: string }>(linked
    ? { run: route.runId, task: route.taskId, attempt: route.meshTaskId } : {});
  const lastTeam = useRef(focus);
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
  const ready = !isError && data?.ready;
  const localPeerId = ready ? data.localPeerId : undefined;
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
  const names = new Map(peers.map(peer => [peer.peerId, machineName(peer)]));
  if (ready && host.label) names.set(data.localPeerId, host.label);
  const readStatus = useRpc(statusRpc);
  const { data: gateway, isError: gatewayError } = useQuery({
    queryKey: ["agentmesh", host.id, statusRpc.name], queryFn: () => readStatus({}),
    enabled: !!ready, retry: false, gcTime: 0, refetchInterval: 10_000,
  });
  const readLinks = useRpc(linksRpc);
  const { data: relationships } = useQuery({
    queryKey: ["agentmesh", host.id, "requests", ready ? data.localPeerId : ""], enabled: !!ready && tab === "Overview",
    queryFn: () => readLinks({ local: ready ? data.localPeerId : "" }), retry: false, gcTime: 0, refetchInterval: 10_000,
  });
  const requests = (relationships?.links ?? []).filter(link => link.phase === "incoming");
  const status = ready && !gatewayError && gateway?.ready && gateway.localPeerId === data.localPeerId ? gateway : undefined;
  const { colors, fontSize } = theme;
  const padding = layout.compact ? 12 : 20;
  const detail = { color: colors.foregroundMuted, fontSize: fontSize?.sm ?? 12 };
  const title = { color: colors.foreground, fontSize: fontSize?.base ?? 14, fontWeight: "600" as const };
  const section = { ...title, fontSize: fontSize?.xl ?? 20 };
  const card = { backgroundColor: colors.surface1, borderWidth: 1, borderColor: colors.border, borderRadius: 12, padding: 16, gap: 8 };
  const row = { flexDirection: "row" as const, flexWrap: "wrap" as const, gap: 8, alignItems: "center" as const };

  const disconnected = live.status === "error" || live.status === "closed";
  const staleStream = live.status !== "live";
  const error = data && !data.ready ? data.error : undefined;
  const failed = isError || (error && error.code !== "STARTING");
  const mutatingLocked = disconnected;

  function openTeam(run?: string, task?: string) {
    lastTeam.current = { run, task };
    select(lastTeam.current);
    plan(undefined);
    switchTo("Teams");
  }

  const work = ready && !disconnected ? live.coordination : [];
  const [review, choose] = useState("");
  const conflicts = work.filter(needsReview);
  const approvals = ready && !disconnected ? live.tasks.filter(t => t.pendingPermission) : [];
  const remaining = ready && !disconnected ? live.tasks.filter(t => !t.pendingPermission) : [];
  const issues = live.runs.flatMap(run => run.tasks.filter(t => t.pendingEffect || t.workBlocked || t.stale || t.waiting.length ||
    ["failed", "input_required", "interrupted"].includes(t.state)).map(task => ({ task, run })));

  const activeRunTasks = live.runs.flatMap(run => run.tasks.filter(t => t.meshTaskId && !["completed", "canceled"].includes(t.state)));
  const verifiedOffHost = activeRunTasks.filter(t => coverage(t) === "Verified off machine").length;
  const offHostPct = activeRunTasks.length ? Math.round((verifiedOffHost * 100) / activeRunTasks.length) + "%" : "100%";
  const liveSessions = live.tasks.filter(t => ["submitted", "working", "input_required"].includes(t.state)).length;
  const lastUpdatedMs = Math.max(0, ...live.runs.flatMap(r => r.tasks.map(t => Date.parse(t.updatedAt ?? "") || 0)));
  const lastConfirmed = lastUpdatedMs ? new Date(lastUpdatedMs).toLocaleTimeString() : undefined;

  const connection = ready && <>
    {details && <Text selectable style={detail}>Machine ID · {data.localPeerId}</Text>}
    {details && status && <>
      {status.orgLocked && <Text style={detail}>Organization policy enforced</Text>}
      {status.providerCount !== undefined && <Text style={detail}>Visible providers · {status.providerCount}</Text>}
      {status.meshModelCount !== undefined && <Text style={detail}>Mesh models · {status.meshModelCount}</Text>}
    </>}
    {status && status.zoneError && <Text style={detail}>Gateway · {status.zoneError.message}</Text>}
  </>;
  const connectionButton = <PulseButton theme={theme} compact
    label={details ? "Hide connection details" : "Connection details"} onPress={() => expand(!details)} />;

  const statusTone = failed || disconnected ? "danger" : ready ? "success" : "warning";
  const statusLabel = failed ? "OFFLINE" : disconnected ? "DISCONNECTED" : ready ? `${peers.length + 1} ONLINE` : "STARTING";

  return <PulseShell
    theme={theme}
    compact={layout.compact}
    tabs={tabs}
    activeTab={tab}
    onSelectTab={name => {
      if (name === "Teams" && tab !== "Teams") select(lastTeam.current);
      switchTo(name);
    }}
    hostLabel={host.label || "This machine"}
    statusLabel={statusLabel}
    statusTone={statusTone}
    primaryAction={ready ? {
      label: "Plan from a goal",
      disabled: mutatingLocked,
      onPress: () => {
        if (mutatingLocked) return;
        plan({ peerId: "", service: "paseo", proposal: true });
        switchTo("Teams");
      },
    } : undefined}
  >
    {editor && <ScrollView style={{ flex: 1, display: tab === "Teams" ? "flex" : "none" }}
      contentContainerStyle={{ padding, gap: 14 }}>
      <RunEditor {...props} peers={peers} initial={editor} close={openTeam} />
    </ScrollView>}
    {tab === "Settings" ? <MeshSettingsScreen {...props} /> : tab === "Teams" && editor ? null :
    <ScrollView key={tab} style={{ flex: 1 }} contentContainerStyle={{ padding, gap: 14 }}>
      {disconnected && <StaleLockBanner theme={theme} lastConfirmed={lastConfirmed} onRetry={() => void refetch()} />}
      {!disconnected && staleStream && <Text style={detail}>Reconnecting · showing last confirmed team status</Text>}

      {tab === "Overview" && <>
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 10 }}>
          <KpiTile theme={theme} compact={layout.compact} label="Mesh hosts"
            value={ready ? `${peers.length + 1} / ${peers.length + 1}` : "—"}
            note={ready ? (peers.length ? `${peers.length} remote ${peers.length === 1 ? "host" : "hosts"} online` : "Local host online") : "Checking mesh"}
            tone={ready ? "success" : failed ? "danger" : "warning"} />
          <KpiTile theme={theme} compact={layout.compact} label="Active sessions"
            value={String(liveSessions)}
            note={live.runs.length ? `${live.runs.length} active ${live.runs.length === 1 ? "run" : "runs"}` : "Isolated per-task worktrees"}
            tone="accent" />
          <KpiTile theme={theme} compact={layout.compact} label="Off-host backup"
            value={offHostPct}
            note={activeRunTasks.length ? `${verifiedOffHost} of ${activeRunTasks.length} verified off-host` : "No active work at risk"}
            tone={activeRunTasks.length && verifiedOffHost < activeRunTasks.length ? "warning" : "success"} />
          <KpiTile theme={theme} compact={layout.compact} label="Needs attention"
            value={String(requests.length + conflicts.length + approvals.length + issues.length)}
            note={mutatingLocked ? "Actions locked while disconnected" : "Approvals, conflicts and blockers"}
            tone={requests.length + conflicts.length + approvals.length + issues.length > 0 ? "warning" : "neutral"} />
        </View>
      </>}

      {tab === "Machines" && ready && <>
        <View style={{ ...row, justifyContent: "space-between" }}>
          <View style={{ gap: 5 }}>
            <Text accessibilityRole="header" style={section}>Machines</Text>
            <View style={row}>
              <StatusPill theme={theme} label={`${peers.length} other ${peers.length === 1 ? "machine" : "machines"} online`} tone="success" dot />
              {status && status.zone && <Text style={detail}>Trust zone · {status.zone}</Text>}
            </View>
          </View>
          <View style={row}>
            <PulseButton theme={theme} compact label={isFetching ? "Refreshing…" : "Refresh"} onPress={() => void refetch()} />
            <PulseButton theme={theme} compact primary={!peers.length}
              label={guide ? "Close guide" : "Add a machine"} onPress={() => showGuide(!guide)} />
          </View>
        </View>
        {guide && <ConnectGuide {...props} />}
        <MachineMap {...props} key={data.localPeerId + (focusPeer ?? "")} peers={peers} caller={data.localPeerId} focus={focusPeer}
          runs={live.runs} stale={staleStream} openTeam={openTeam}
          local={() => expand(true)} connection={<>{connectionButton}{connection}</>}
          delegate={target => { if (mutatingLocked) return; plan(target); switchTo("Teams"); }} />
      </>}

      {(tab === "Overview" || (tab === "Machines" && !ready)) && <AccentCard theme={theme}
        tone={ready ? "success" : failed ? "danger" : "warning"}>
        <View style={row}>
          <View style={{ width: 9, height: 9, borderRadius: 5,
            backgroundColor: ready ? colors.statusSuccess : failed ? colors.statusDanger : colors.foregroundMuted }} />
          <Text accessibilityRole="header" style={{ ...title, flexGrow: 1, flexShrink: 1, flexBasis: 150 }}>
            {ready ? (host.label || "This machine") + " · Online" : failed ? "Mesh unavailable" : "Looking for machines…"}
          </Text>
          {status?.zone && <Text style={detail}>Trust zone · {status.zone}</Text>}
        </View>
        {ready ? <>
          <Text style={detail}>{peers.length ? peers.length + (peers.length === 1 ? " other machine online" : " other machines online") : "No other machines online yet."}</Text>
          {connection}
        </> : <>
          <Text style={detail}>{isError ? "Check the Paseo host connection." : error?.message ?? "Reading the latest mesh status…"}</Text>
          {!isError && error && failed && <Text selectable style={{ ...detail, color: colors.statusDanger, fontFamily: "monospace" }}>
            {error.code}{error.status === undefined ? "" : " · HTTP " + error.status}
          </Text>}
        </>}
        <View style={row}>
          {ready && connectionButton}
          {(tab === "Machines" || !peers.length) && <PulseButton theme={theme} compact
            label={guide ? "Close guide" : "Add a machine"} onPress={() => showGuide(!guide)} />}
          <PulseButton theme={theme} compact label={isFetching ? "Refreshing…" : "Refresh"} onPress={() => void refetch()} />
          {tab === "Overview" && !!peers.length && <PulseButton theme={theme} compact label="View machines" onPress={() => switchTo("Machines")} />}
        </View>
      </AccentCard>}

      {guide && (tab === "Overview" || (tab === "Machines" && !ready)) && <ConnectGuide {...props} />}

      {tab === "Machines" && work.length > 0 && <View style={card}>
        <MicroLabel theme={theme}>Reserved work by machine</MicroLabel>
        {[...new Set(work.map(w => w.worker))].map(worker => <Text key={worker} style={detail}>
          {worker} · {work.filter(w => w.worker === worker && ["active", "stopped", "drift"].includes(w.state)).length} held
        </Text>)}
      </View>}

      {tab === "Teams" && !!work.length && <>
        <Text accessibilityRole="header" style={section}>Project coordination</Text>
        {work.filter(w => w.state !== "unused" && (w.state !== "released" || w.decision === "release")).sort((a, b) =>
          Number(b.attempt === review) - Number(a.attempt === review)).map(w => {
          const assignment = w.assignment;
          const local = assignment && live.runs.some(run => run.id === assignment.runId);
          return <CoordinationCard key={w.version} {...props} work={w} rows={work}
            {...(local && assignment ? { openTask: () => openTeam(assignment.runId, assignment.taskId) } : {})} />;
        })}
      </>}

      {tab === "Overview" && <>
        <Text accessibilityRole="header" style={section}>Needs attention</Text>
        {requests.map(link => <AccentCard key={link.peerId + link.service} theme={theme} tone="accent">
          <Text style={title}>{link.name} wants to connect</Text>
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
            onPress={() => { choose(w.attempt); openTeam(); }} />
        </AccentCard>)}
        {!requests.length && !conflicts.length && !approvals.length && !issues.length && !staleStream && ready &&
          <Text style={detail}>No pending requests or blocked assignments.</Text>}
        {approvals.map(task => {
          const issue = issues.find(item => item.task.meshTaskId === task.meshTaskId);
          return <View key={task.meshTaskId} style={{ gap: 5 }}>
            {issue && <PulseButton theme={theme} compact label={"Open assignment · " + issue.task.title}
              onPress={() => openTeam(issue.run.id, issue.task.id)} />}
            <TaskCard {...props} task={task} />
          </View>;
        })}
        {issues.filter(({ task }) => !approvals.some(t => t.meshTaskId === task.meshTaskId)).map(({ run, task }) =>
          <Pressable key={run.id + task.id} accessibilityRole="button" accessibilityLabel={"Open assignment · " + task.title}
            onPress={() => openTeam(run.id, task.id)}>
            <AccentCard theme={theme} tone={task.state === "failed" ? "danger" : "warning"}>
              <Text style={title}>{task.title} · {task.pendingEffect ? "Reconcile operation" : task.state.replace("_", " ")}</Text>
              <Text style={detail}>{run.title}{task.stale ? " · Last confirmed status" : ""}
                {task.waiting.length ? " · Waiting for " + task.waiting.map(id => run.tasks.find(t => t.id === id)?.title ?? id).join(", ") : ""}
              </Text>
            </AccentCard>
          </Pressable>)}
        <View style={{ ...row, justifyContent: "space-between" }}>
          <Text accessibilityRole="header" style={section}>Team runs</Text>
          <PulseButton theme={theme} compact label="Open Teams" onPress={() => openTeam()} />
        </View>
        {!live.runs.length && <Text style={detail}>Plan a run in Teams to follow assignments and dependencies.</Text>}
        {live.runs.map(run => {
          const pct = run.total ? Math.round((run.completed * 100) / run.total) : 0;
          return <AccentCard key={run.id} theme={theme} tone={run.approval === "pending" ? "warning" : "accent"}>
            <Pressable accessibilityRole="button" onPress={() => openTeam(run.id)} style={{ gap: 6 }}>
              <View style={{ ...row, justifyContent: "space-between" }}>
                <Text style={title}>{run.title}</Text>
                <StatusPill theme={theme} mono label={`${pct}%`} tone={pct === 100 ? "success" : "accent"} />
              </View>
              <ProgressBar theme={theme} percent={pct} tone={pct === 100 ? "success" : "accent"} />
              <Text style={detail}>{run.completed} of {run.total} completed · {run.members.length} roles{run.approval === "pending" ? " · Awaiting approval" : ""}</Text>
            </Pressable>
            {ready && !staleStream && <RunResult {...props} run={run} />}
          </AccentCard>;
        })}
        {!!remaining.length && <Text accessibilityRole="header" style={section}>Tasks</Text>}
        {remaining.map(task => <TaskCard key={task.meshTaskId} {...props} task={task} />)}
      </>}

      {tab === "Teams" && <>
        {!ready && <Text style={detail}>Discovery unavailable. Check Machines to restore access.</Text>}
        {unavailable ? <View style={card}>
          <Text style={title}>This attempt is no longer current or access is unavailable.</Text>
          {current && <PulseButton theme={theme} compact label="View current assignment" onPress={() => openTeam(focus.run, focus.task)} />}
          <PulseButton theme={theme} compact label="Open Teams" onPress={() => openTeam()} />
        </View> : <Teams key={JSON.stringify(focus)} create={mutatingLocked ? undefined : () => plan({ peerId: "", service: "" })} {...props} runs={live.runs} stale={staleStream || !ready}
          machineNames={names} remember={(run, task) => { lastTeam.current = { run, task }; }}
          initialRun={focus.run} initialTask={focus.task} renderTask={id => {
            const task = live.tasks.find(t => t.meshTaskId === id);
            return task && <TaskCard key={id} {...props} task={task} />;
          }} />}
      </>}
    </ScrollView>}
  </PulseShell>;
}
