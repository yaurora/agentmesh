import { useRef, useState } from "react";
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
import { peersRpc, statusRpc } from "../shared/discovery";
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
  const peers = ready ? data.peers.filter(peer => peer.peerId !== data.localPeerId) : [];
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
  const padding = layout.compact ? 12 : 24;
  const detail = { color: colors.foregroundMuted, fontSize: fontSize?.sm ?? 12 };
  const title = { color: colors.foreground, fontSize: fontSize?.base ?? 14, fontWeight: "600" as const };
  const section = { ...title, fontSize: fontSize?.xl ?? 20 };
  const card = { backgroundColor: colors.surface1, borderRadius: 12, padding: 16, gap: 8 };
  const row = { flexDirection: "row" as const, flexWrap: "wrap" as const, gap: 8, alignItems: "center" as const };
  const button = (label: string, press: () => void, active = false, tabButton = false) =>
    <Pressable key={label} accessibilityRole="button" accessibilityLabel={label} onPress={press}
      accessibilityState={{ selected: active }} style={{ paddingVertical: 10, paddingHorizontal: layout.compact && tabButton ? 3 : 12,
        minHeight: 44, justifyContent: "center", alignItems: "center", flexShrink: 1,
        ...(layout.compact && tabButton && { flexGrow: 1, flexBasis: 66 }),
        borderRadius: 10, backgroundColor: active ? colors.accent : tabButton ? colors.surface0 : colors.surface2 }}>
      <Text style={{ ...title, fontSize: layout.compact ? 12 : 14, color: active ? colors.accentForeground ?? colors.surface0 : colors.foreground }}>
        {label}
      </Text>
    </Pressable>;
  function openTeam(run?: string, task?: string) {
    lastTeam.current = { run, task };
    select(lastTeam.current);
    plan(undefined);
    switchTo("Teams");
  }
  const error = data && !data.ready ? data.error : undefined;
  const failed = isError || (error && error.code !== "STARTING");
  const work = ready ? live.coordination : [];
  const [review, choose] = useState("");
  const conflicts = work.filter(needsReview);
  const approvals = ready ? live.tasks.filter(t => t.pendingPermission) : [];
  const remaining = ready ? live.tasks.filter(t => !t.pendingPermission) : [];
  const issues = live.runs.flatMap(run => run.tasks.filter(t => t.pendingEffect || t.workBlocked || t.stale || t.waiting.length ||
    ["failed", "input_required", "interrupted"].includes(t.state)).map(task => ({ task, run })));
  const connection = ready && <>
    {details && <Text selectable style={detail}>Machine ID · {data.localPeerId}</Text>}
    {details && status && <>
      {status.orgLocked && <Text style={detail}>Organization policy enforced</Text>}
      {status.providerCount !== undefined && <Text style={detail}>Visible providers · {status.providerCount}</Text>}
      {status.meshModelCount !== undefined && <Text style={detail}>Mesh models · {status.meshModelCount}</Text>}
    </>}
    {status && status.zoneError && <Text style={detail}>Gateway · {status.zoneError.message}</Text>}
  </>;
  const connectionButton = button(details ? "Hide connection details" : "Connection details", () => expand(!details));
  return <View style={{ flex: 1, backgroundColor: colors.surface0 }}>
    <View style={{ ...row, gap: 4, paddingHorizontal: padding, paddingVertical: 8, borderBottomWidth: 1, borderColor: colors.border }}>
      {tabs.map(name => button(name, () => {
        if (name === "Teams" && tab !== "Teams") select(lastTeam.current);
        switchTo(name);
      }, tab === name, true))}
    </View>
    {editor && <ScrollView style={{ flex: 1, display: tab === "Teams" ? "flex" : "none" }}
      contentContainerStyle={{ padding, gap: 14 }}>
      <RunEditor {...props} peers={peers} initial={editor} close={openTeam} />
    </ScrollView>}
    {tab === "Settings" ? <MeshSettingsScreen {...props} /> : tab === "Teams" && editor ? null :
    <ScrollView key={tab} style={{ flex: 1 }} contentContainerStyle={{ padding, gap: 14 }}>
      {tab === "Overview" && <View style={{ ...row, justifyContent: "space-between" }}>
        <Text accessibilityRole="header" style={{ ...section, flexShrink: 1 }}>Team overview</Text>
        {ready && button("Plan from a goal", () => {
          plan({ peerId: "", service: "paseo", proposal: true });
          switchTo("Teams");
        }, true)}
      </View>}
      {tab === "Machines" && ready && <>
        <View style={{ ...row, justifyContent: "space-between" }}>
          <View style={{ gap: 5 }}>
            <Text accessibilityRole="header" style={section}>Machines</Text>
            <View style={row}>
              <View style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: colors.statusSuccess }} />
              <Text style={detail}>{peers.length} other {peers.length === 1 ? "machine" : "machines"} online</Text>
              {status && status.zone && <Text style={detail}>Trust zone · {status.zone}</Text>}
            </View>
          </View>
          <View style={row}>
            {button(isFetching ? "Refreshing…" : "Refresh", () => void refetch())}
            {button(guide ? "Close guide" : "Add a machine", () => showGuide(!guide), !peers.length)}
          </View>
        </View>
        {guide && <ConnectGuide {...props} />}
        <MachineMap {...props} key={data.localPeerId + (focusPeer ?? "")} peers={peers} caller={data.localPeerId} focus={focusPeer}
          runs={live.runs} stale={live.status !== "live"} openTeam={openTeam}
          local={() => expand(true)} connection={<>{connectionButton}{connection}</>}
          delegate={target => { plan(target); switchTo("Teams"); }} />
      </>}
      {(tab === "Overview" || (tab === "Machines" && !ready)) && <View style={{ ...card, gap: 10 }}>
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
          {!isError && error && failed && <Text selectable style={detail}>
            {error.code}{error.status === undefined ? "" : " · HTTP " + error.status}
          </Text>}
        </>}
        <View style={row}>
          {ready && connectionButton}
          {(tab === "Machines" || !peers.length) && button(guide ? "Close guide" : "Add a machine", () => showGuide(!guide))}
          {button(isFetching ? "Refreshing…" : "Refresh", () => void refetch())}
          {tab === "Overview" && !!peers.length && button("View machines", () => switchTo("Machines"))}
        </View>
      </View>}
      {guide && (tab === "Overview" || (tab === "Machines" && !ready)) && <ConnectGuide {...props} />}
      {tab === "Machines" && work.length > 0 && <View style={card}>
        <Text style={title}>Reserved work by machine</Text>
        {[...new Set(work.map(w => w.worker))].map(worker => <Text key={worker} style={detail}>
          {worker} · {work.filter(w => w.worker === worker && ["active","stopped","drift"].includes(w.state)).length} held
        </Text>)}
      </View>}
      {tab === "Teams" && !!work.length && <>
        <Text accessibilityRole="header" style={section}>Project coordination</Text>
        {work.filter(w => w.state !== "unused" && (w.state !== "released" || w.decision === "release")).sort((a,b) =>
          Number(b.attempt === review) - Number(a.attempt === review)).map(w => {
          const assignment = w.assignment;
          const local = assignment && live.runs.some(run => run.id === assignment.runId);
          return <CoordinationCard key={w.version} {...props} work={w} rows={work}
            {...(local && assignment ? { openTask: () => openTeam(assignment.runId, assignment.taskId) } : {})} />;
        })}
      </>}
      {tab === "Overview" && <>
        <Text accessibilityRole="header" style={section}>Needs attention</Text>
        {live.status !== "live" && <Text style={detail}>Reconnecting · showing last confirmed team status</Text>}
        {requests.map(link => <View key={link.peerId + link.service} style={card}>
          <Text style={title}>{link.name} wants to connect</Text>
          <Text style={detail}>Accept or decline from Machines.</Text>
          {button("Review", () => { focusOn(link.peerId); switchTo("Machines"); }, true)}
        </View>)}
        {conflicts.map(w => <View key={w.attempt} style={card}>
          <Text style={title}>{w.repositoryId} · {w.session}</Text>
          <Text style={detail}>{w.state === "blocked" ? "Competing work" :
            w.state === "drift" ? "Check write scope" : "Review pending output"}</Text>
          {button(w.state === "blocked" ? "Review overlap" : "Review work", () => { choose(w.attempt); openTeam(); })}
        </View>)}
        {!requests.length && !conflicts.length && !approvals.length && !issues.length && live.status === "live" && ready &&
          <Text style={detail}>No pending requests or blocked assignments.</Text>}
        {approvals.map(task => {
          const issue = issues.find(item => item.task.meshTaskId === task.meshTaskId);
          return <View key={task.meshTaskId} style={{ gap: 5 }}>
            {issue && button("Open assignment · " + issue.task.title, () => openTeam(issue.run.id, issue.task.id))}
            <TaskCard {...props} task={task} />
          </View>;
        })}
        {issues.filter(({ task }) => !approvals.some(t => t.meshTaskId === task.meshTaskId)).map(({ run, task }) =>
          <Pressable key={run.id + task.id} accessibilityRole="button" accessibilityLabel={"Open assignment · " + task.title} style={card} onPress={() => openTeam(run.id, task.id)}>
            <Text style={title}>{task.title} · {task.pendingEffect ? "Reconcile operation" : task.state.replace("_", " ")}</Text>
            <Text style={detail}>{run.title}{task.stale ? " · Last confirmed status" : ""}
              {task.waiting.length ? " · Waiting for " + task.waiting.map(id => run.tasks.find(t => t.id === id)?.title ?? id).join(", ") : ""}
            </Text>
          </Pressable>)}
        <View style={row}>
          <Text accessibilityRole="header" style={{ ...section, flexGrow: 1 }}>Team runs</Text>
          {button("Open Teams", () => openTeam())}
        </View>
        {!live.runs.length && <Text style={detail}>Plan a run in Teams to follow assignments and dependencies.</Text>}
        {live.runs.map(run => <View key={run.id} style={card}>
          <Pressable accessibilityRole="button" onPress={() => openTeam(run.id)}>
          <Text style={title}>{run.title}</Text>
          <Text style={detail}>{run.completed} of {run.total} completed · {run.members.length} roles{run.approval === "pending" ? " · Awaiting approval" : ""}</Text>
          </Pressable>
          {ready && live.status === "live" && <RunResult {...props} run={run} />}
        </View>)}
        {!!remaining.length && <Text accessibilityRole="header" style={section}>Tasks</Text>}
        {remaining.map(task => <TaskCard key={task.meshTaskId} {...props} task={task} />)}
      </>}
      {tab === "Teams" && <>
        {!ready && <Text style={detail}>Discovery unavailable. Check Machines to restore access.</Text>}
        {unavailable ? <View style={card}>
          <Text style={title}>This attempt is no longer current or access is unavailable.</Text>
          {current && button("View current assignment", () => openTeam(focus.run, focus.task))}
          {button("Open Teams", () => openTeam())}
        </View> : <Teams key={JSON.stringify(focus)} create={() => plan({ peerId: "", service: "" })} {...props} runs={live.runs} stale={live.status !== "live" || !ready}
          machineNames={names} remember={(run, task) => { lastTeam.current = { run, task }; }}
          initialRun={focus.run} initialTask={focus.task} renderTask={id => {
            const task = live.tasks.find(t => t.meshTaskId === id);
            return task && <TaskCard key={id} {...props} task={task} />;
          }} />}
      </>}
    </ScrollView>}
  </View>;
}
