import { useState } from "react";
import { Pressable, Text, View } from "react-native";
import { usePaseo, useRpc, useSettings, type PluginScreenProps } from "@getpaseo/plugin/client";
import { Icon, TextInput } from "@getpaseo/plugin/client/ui";
import { useQueries, useQuery } from "@tanstack/react-query";
import type { z } from "zod";
import { meshSettings } from "../shared/settings";
import { type Peer, workerRpc } from "../shared/discovery";
import { manifestRpc } from "../shared/machines";
import { bindProjectRpc, projectAccessRpc, repositoryRpc, type Grant } from "../shared/projects";
import { teamsListRpc } from "../shared/teams";
import type { linksRpc } from "../shared/trust";
import { workspaceRpc, type Run } from "../shared/events";
import { VerifiedDeliverables } from "./result";
import { PulseButton } from "./pulse";
import { TaskCard, type useTasks } from "./tasks";

type Props = PluginScreenProps & {
  local: string; peers: Peer[]; names: Map<string, string>; links: z.output<typeof linksRpc.output>;
  projectId: string; runs: Run[]; tasks: ReturnType<typeof useTasks>["tasks"];
  open: (id: string) => void; close: () => void; refresh: () => Promise<unknown>;
  inspect: (run: string, task?: string, attempt?: string) => void;
};
function styles({ theme: { colors, fontSize } }: PluginScreenProps) {
  const title = { color: colors.foreground, fontWeight: "600" as const, fontSize: fontSize?.base ?? 14, flexShrink: 1 };
  return {
    colors, title, heading: { ...title, fontSize: fontSize?.xl ?? 22 },
    note: { color: colors.foregroundMuted, fontSize: fontSize?.sm ?? 13, flexShrink: 1 },
    panel: { backgroundColor: colors.surface1, borderWidth: 1, borderColor: colors.border, borderRadius: 12, gap: 12, padding: 18 },
    row: { flexDirection: "row" as const, flexWrap: "wrap" as const, gap: 10, alignItems: "center" as const,
      justifyContent: "space-between" as const },
  };
}

export function AddProject(props: PluginScreenProps & Pick<Props, "open" | "close" | "refresh">) {
  const { title, heading, note, panel, row, colors } = styles(props);
  const inputStyle = { color: colors.foreground, backgroundColor: colors.surface0, borderWidth: 1, borderColor: colors.border,
    borderRadius: 8, paddingHorizontal: 12, minHeight: 44 };
  const settings = useSettings(meshSettings);
  const bind = useRpc(bindProjectRpc);
  const paseo = usePaseo();
  const [browsing, browse] = useState(false);
  const folders = useQuery({ queryKey: ["agentmesh", props.host.id, "project-folders"], enabled: browsing,
    queryFn: () => paseo.projects.list(), retry: false, gcTime: 0 });
  const [action, choose] = useState<"link" | "clone" | "create">("link");
  const [path, changePath] = useState("");
  const [url, changeUrl] = useState("");
  const [busy, pending] = useState(false);
  const [error, fail] = useState("");
  const choices = [
    ["link", "Link a local repository", "Choose a Git folder on " + props.host.label + ".", "Link repository"],
    ["clone", "Clone a repository", "Enter a Git URL to clone on this machine.", "Clone repository"],
    ["create", "Create a repository", "Initialize Git in a new folder.", "Create repository"],
  ] as const;
  async function save() {
    if (busy || settings.status !== "ready") return;
    pending(true);
    fail("");
    let phase: "folder" | "settings" | "refresh" = "folder";
    try {
      const { projectId } = await bind(action === "clone" ? { action, path, url: url.trim() } : { action, path });
      phase = "settings";
      const { values, revision } = settings;
      if (!values.allowedProjectIds.includes(projectId) && !await settings.save({
        ...values, allowedProjectIds: [...values.allowedProjectIds, projectId],
        projectBindings: [...values.projectBindings.filter(p => p.id !== projectId), { id: projectId }],
      }, revision)) {
        choose("link");
        return fail("Settings changed while adding this project. Reload and link the existing folder.");
      }
      phase = "refresh";
      await props.refresh();
      props.open(projectId);
    } catch (e) {
      if (phase === "refresh") return fail("Project saved. Reopen Overview to refresh the project.");
      if (phase === "settings") {
        choose("link");
        return fail("Could not save project settings. Reload and link the existing folder.");
      }
      fail(e instanceof Error && e.name !== "ZodError" ? e.message : "Check the Git folder and repository URL.");
    } finally { pending(false); }
  }
  return <View style={{ alignSelf: "center", maxWidth: 730, width: "100%", gap: 18, paddingTop: 18 }}>
    <Back label="All projects" onPress={props.close} {...props} />
    <Text accessibilityRole="header" style={heading}>Add project</Text>
    <View style={{ ...panel, padding: 0, gap: 0, overflow: "hidden" }}>
      {choices.map(([id, label, hint]) => <View key={id}>
        <Pressable accessibilityRole="button" accessibilityState={{ expanded: action === id }} disabled={busy}
          onPress={() => { choose(id); fail(""); }} style={{ ...row, padding: 18, backgroundColor: action === id ? colors.surface2 : colors.surface1 }}>
          <Icon name={id === "clone" ? "GitBranch" : "Folder"} color={action === id ? colors.accent : colors.foregroundMuted} size={18} />
          <View style={{ flex: 1, gap: 4 }}><Text style={title}>{label}</Text><Text style={note}>{hint}</Text></View>
          <Icon name={action === id ? "ChevronUp" : "ChevronDown"} color={colors.foregroundMuted} size={16} />
        </Pressable>
        {action === id && <View style={{ padding: 16, gap: 10 }}>
          {id === "clone" && <TextInput style={inputStyle} placeholderTextColor={colors.foregroundMuted} autoCapitalize="none" autoCorrect={false} accessibilityLabel="Repository URL" placeholder="https://github.com/owner/repo.git" value={url} onChangeText={changeUrl} />}
          <View style={row}>
            <View style={{ flex: 1 }}>
              <TextInput style={inputStyle} placeholderTextColor={colors.foregroundMuted} autoCapitalize="none" autoCorrect={false} accessibilityLabel="Local folder" placeholder="~/repos/checkout" value={path} onChangeText={changePath} />
            </View>
            {id === "link" && <PulseButton theme={props.theme} compact label={browsing ? "Close" : "Browse"}
              onPress={() => browse(!browsing)} />}
          </View>
          {id === "link" && browsing && <>
            <Text style={note}>{folders.isError ? "Paseo projects unavailable" : "Local Paseo projects"}</Text>
            {folders.data?.projects.map(p => p.projectRootPath &&
              <Pressable accessibilityRole="button" key={p.projectId} style={{ minHeight: 44, gap: 4 }}
                onPress={() => { changePath(p.projectRootPath!); browse(false); }}>
                <Text style={title}>{p.projectCustomName ?? p.projectDisplayName}</Text><Text style={note}>{p.projectRootPath}</Text>
              </Pressable>)}
          </>}
        </View>}
      </View>)}
    </View>
    <Text style={note}>New projects start with no machine access. Choose machines in the project overview.</Text>
    {!!error && <Text style={{ ...note, color: colors.statusDanger }}>{error}</Text>}
    <View style={{ ...row, justifyContent: "flex-end" }}>
      <PulseButton theme={props.theme} label="Cancel" disabled={busy} onPress={props.close} />
      <PulseButton theme={props.theme} primary label={busy ? "Adding…" : choices.find(c => c[0] === action)![3]}
        disabled={busy || settings.status !== "ready" || !path.trim() || (action === "clone" && !url.trim())} onPress={save} />
    </View>
  </View>;
}

function Back({ label, onPress, theme }: PluginScreenProps & { label: string; onPress: () => void }) {
  return <Pressable accessibilityRole="button" onPress={onPress}
    style={{ alignSelf: "flex-start", minHeight: 44, flexDirection: "row", alignItems: "center", gap: 6 }}>
    <Icon name="ChevronLeft" size={16} color={theme.colors.accent} /><Text style={{ color: theme.colors.accent }}>{label}</Text>
  </Pressable>;
}

type Machine = { peerId: string; name: string; status: string; grant: Grant; executors: string[]; online: boolean; restricted?: boolean };
function useMachines({ host, names, local, links, peers, projectId }: Props): Machine[] {
  const inspect = useRpc(workerRpc);
  const manifest = useRpc(manifestRpc);
  const localInfo = useQuery({ queryKey: ["agentmesh", host.id, manifestRpc.name, local],
    queryFn: () => manifest({}), retry: false, gcTime: 0, refetchInterval: 15000 });
  const introduced = (links.members ?? []).map(m => ({
    ...m, projects: m.projects ?? links.links.find(l => l.peerId === m.peerId && l.state === "trusted")?.projects,
  }));
  const manual = links.links.filter(l => l.state === "trusted" && !introduced.some(m => m.peerId === l.peerId))
    .map(l => ({ ...l, disconnected: false, introducedAt: l.requestId, executionProjects: l.projects }));
  const members = [...introduced, ...manual].map(m => ({ ...m, online: !m.disconnected && peers.some(p =>
    p.peerId === m.peerId && p.services.some(s => s.name === m.service && s.type === "mcp")) }));
  const workers = useQueries({ queries: members.map(m => ({
    queryKey: ["agentmesh", host.id, "project-worker", local, m.peerId, m.service, m.introducedAt],
    queryFn: () => inspect({ peerId: m.peerId, service: m.service }), enabled: m.online, retry: false, gcTime: 0, refetchInterval: 15000,
  })) });
  return [{ peerId: local, name: names.get(local) ?? host.label, status: "This machine", online: true,
    grant: links.localAccess?.[projectId] ?? "none",
    executors: localInfo.isSuccess ? localInfo.data.providers.filter(p => p.ready).map(p => p.id) : [] },
    ...members.map((m, i): Machine => {
      const result = workers[i];
      const worker = m.online && result?.isSuccess && !("denied" in result.data) ? result.data : undefined;
      return { peerId: m.peerId, name: names.get(m.peerId) ?? m.name, online: m.online,
        status: m.disconnected ? "Disconnected" : m.online ? "Connected" : "Offline",
        grant: m.executionProjects?.includes(projectId) ? "run" : m.projects?.includes(projectId) ? "read" : "none",
        restricted: !!worker?.executionProjects && !worker.executionProjects.includes(projectId),
        executors: worker?.placement?.providers.map(p => p.id) ?? [] };
    })];
}

function Access(props: Props & { machines: Machine[]; name: string; cancel: () => void }) {
  const { machines, local, projectId, theme, layout: { compact } } = props;
  const { row, panel, heading, title, note, colors } = styles(props);
  const [before] = useState(() => new Map(machines.map(m => [m.peerId, m.grant])));
  const [draft, change] = useState(before);
  const [busy, pending] = useState(false);
  const [error, fail] = useState("");
  const update = useRpc(projectAccessRpc);
  const edits = machines.flatMap(m => {
    const from = before.get(m.peerId), to = draft.get(m.peerId);
    return from && to && from !== to ? [{ peerId: m.peerId, before: from, after: to }] : [];
  });
  const invalid = before.size !== machines.length || machines.some(m => before.get(m.peerId) !== m.grant ||
    (draft.get(m.peerId) === "run" && m.grant !== "run" && !m.executors.length) ||
    (!m.online && m.grant === "none" && draft.get(m.peerId) !== "none"));
  async function save() {
    if (busy || invalid) return;
    pending(true);
    try {
      await update({ local, projectId, edits });
      await props.refresh();
      props.cancel();
    } catch { fail("Access changed or the machine is unavailable. Reopen access to try again."); }
    finally { pending(false); }
  }
  const col = { flex: 2, minWidth: 0 };
  return <View style={{ alignSelf: "center", width: "100%", maxWidth: 1000, gap: 14 }}>
    <Back {...props} label={props.name} onPress={props.cancel} />
    <Text accessibilityRole="header" style={heading}>Machine access</Text>
    <Text style={note}>Choose which machines can read {props.name} and which can run tasks in an isolated workspace.</Text>
    <View style={{ ...panel, gap: 0, paddingVertical: 0 }}>
      {!compact && <View style={{ ...row, minHeight: 54 }}>
        {["Machine", "Unattended execution", "Read repository", "Run tasks"].map((label, i) =>
          <Text key={label} style={{ ...note, flex: i < 2 ? 2 : 1, textAlign: i < 2 ? "left" : "center" }}>{label}</Text>)}
      </View>}
      {machines.map(m => {
        const grant = draft.get(m.peerId);
        const checked = (kind: "read" | "run") => {
          const read = kind === "read", label = read ? "Read repository" : "Run tasks";
          const selected = read ? grant !== "none" : grant === "run";
          const disabled = busy || (!selected && (!m.online || (!read && (grant === "none" || !m.executors.length))));
          const toggle = () => {
            const next = new Map(draft);
            if (read) next.set(m.peerId, selected ? "none" : "read");
            else next.set(m.peerId, selected ? "read" : "run");
            change(next);
          };
          return <Pressable accessibilityRole="checkbox" accessibilityLabel={label + " · " + m.name}
            accessibilityState={{ checked: selected, disabled }} disabled={disabled}
            style={{ flex: compact ? undefined : 1, flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 8, minHeight: 44 }}
            onPress={toggle}>
            <Icon name={selected ? "SquareCheck" : "Square"} size={18} color={selected ? colors.accent : disabled ? colors.border : colors.foregroundMuted} />
            {compact && <Text style={note}>{label}</Text>}
          </Pressable>;
        };
        return <View key={m.peerId} style={{ ...row, paddingVertical: 14, borderTopWidth: 1, borderColor: colors.border }}>
          <View style={{ ...(compact ? { flexGrow: 1 } : col), flexDirection: "row", alignItems: "center", gap: 10 }}>
            <Icon name={m.peerId === local ? "Laptop" : "Monitor"} size={17} color={colors.foregroundMuted} />
            <View style={{ flexShrink: 1 }}><Text style={title}>{m.name}</Text>{!compact && <Text style={note}>{m.status}</Text>}</View>
          </View>
          <Text style={{ ...note, ...(!compact && col), color: m.restricted ? colors.statusWarning : m.executors.length ? colors.statusSuccess : colors.foregroundMuted }}>
            {m.restricted ? "Receiver denies execution" : m.executors.length ? m.executors.join(", ") + " ready" : m.online ? "Execution unavailable" : m.status}
          </Text>
          {compact ? <View style={{ ...row, width: "100%" }}>{checked("read")}{checked("run")}</View> : <>{checked("read")}{checked("run")}</>}
        </View>;
      })}
    </View>
    <Text style={note}>Running tasks requires repository access and permission from the machine. Interactive executors are skipped.</Text>
    {(invalid || !!error) && <Text style={{ ...note, color: colors.statusWarning }}>{error || "Machine access or readiness changed. Reopen to review."}</Text>}
    <View style={row}>
      {!compact && <Text style={note}>{machines.filter(m => draft.get(m.peerId) === "run" && !m.restricted && m.executors.length).length} can run tasks</Text>}
      <View style={{ ...row, ...(compact && { width: "100%" }) }}>
        <PulseButton theme={theme} label="Cancel" disabled={busy} onPress={props.cancel} />
        <PulseButton theme={theme} label="Save access" fill={compact} primary disabled={busy || !edits.length || invalid} onPress={save} />
      </View>
    </View>
  </View>;
}

export function ProjectOverview(props: Props) {
  const { projectId, runs, names, links, host, theme, layout: { compact } } = props;
  const { panel, row, title, heading, note, colors } = styles(props);
  const machines = useMachines(props);
  const allowed = machines.filter(m => m.grant !== "none");
  const settings = useSettings(meshSettings);
  const [mode, show] = useState<"access" | "team" | "repo" | "overview">("overview");
  const [error, fail] = useState("");
  const inspect = useRpc(repositoryRpc);
  const resolve = useRpc(workspaceRpc);
  const list = useRpc(teamsListRpc);
  const key = ["agentmesh", host.id, projectId];
  const bound = links.approved?.includes(projectId);
  const repo = useQuery({ queryKey: [...key, repositoryRpc.name], queryFn: () => inspect({ projectId }), enabled: !!bound, gcTime: 0, retry: false });
  const teams = useQuery({ queryKey: ["agentmesh", host.id, teamsListRpc.name], queryFn: () => list({}), gcTime: 0, retry: 2 });
  const workspace = useQuery({ queryKey: [...key, workspaceRpc.name], queryFn: () => resolve({ projectId }), enabled: !!bound || links.links.some(l => l.state === "trusted" && l.projects.includes(projectId)), gcTime: 0, retry: 2 });
  const name = repo.data?.name ?? links.projects.find(p => p.id === projectId)?.name ?? projectId;
  const binding = settings.status === "ready" ? settings.values.projectBindings.find(p => p.id === projectId) : undefined;
  const team = teams.data?.teams.find(t => t.id === binding?.teamId);
  const assignments = runs.flatMap(run => run.tasks.filter(t => t.projectId === projectId).map(task => ({ run, task })));
  const evidence = [...assignments].reverse().find(({ task }) => task.state === "completed" && task.outputHead && !task.stale);
  async function associate(teamId?: string) {
    if (settings.status !== "ready" || !bound) return;
    const projectBindings = [...settings.values.projectBindings.filter(p => p.id !== projectId),
      { ...(binding ?? { id: projectId, existingScope: true as const }), teamId }];
    if (!await settings.save({ ...settings.values, projectBindings }, settings.revision))
      return fail("Team change failed. Refresh the project.");
    fail("");
    show("overview");
  }
  if (mode === "access") return <Access {...props} name={name} machines={machines} cancel={() => show("overview")} />;
  const link = (label: string, onPress: () => void) => <Pressable accessibilityRole="button" onPress={onPress}
    style={{ justifyContent: "center", minHeight: 44 }}><Text style={{ ...title, color: colors.accent }}>{label}</Text></Pressable>;
  return <View style={{ gap: 15 }}>
    <Back {...props} label="All projects" onPress={props.close} />
    <View style={row}>
      <View style={row}><Icon name="Folder" color={colors.accent} size={22} /><Text accessibilityRole="header" style={heading}>{name}</Text></View>
      {props.navigation && <PulseButton theme={theme} compact label="Open in Paseo" icon="ArrowUpRight"
        disabled={!workspace.data?.workspaceId || workspace.isError}
        onPress={() => workspace.data?.workspaceId && props.navigation?.openWorkspace({ workspaceId: workspace.data.workspaceId })} />}
    </View>
    <View style={{ flexDirection: compact ? "column" : "row", gap: 18 }}>
      <View style={{ flex: compact ? undefined : 2, gap: 18 }}>
        <View style={panel}>
          <View style={row}><Text style={title}>Repository</Text>
            {bound && link(mode === "repo" ? "Done" : "Manage", () => show(mode === "repo" ? "overview" : "repo"))}</View>
          {repo.isSuccess ? <>
            <View style={row}><Text style={title} selectable>{repo.data.remote ?? "Local repository"}</Text>
              <Text style={note}>{repo.data.branch ?? "Detached HEAD"}</Text></View>
            <View style={row}><Text style={note} selectable>{repo.data.path}</Text><Text style={note}>{host.label}</Text></View>
          </> : <Text style={note}>{!bound ? "No local repository linked" : repo.isError ? "Repository unavailable" : "Checking repository…"}</Text>}
          {mode === "repo" && link("Refresh repository", () => void repo.refetch())}
        </View>
        <Text accessibilityRole="header" style={title}>Tasks</Text>
        {!!assignments.length && <View style={{ ...panel, gap: 0, paddingVertical: 0 }}>
          {assignments.map(({ run, task }, i) => {
            const member = run.members.find(m => m.id === task.memberId);
            const peer = task.currentPeer ?? member?.peerId ?? "";
            const blocked = task.dispatchBlocker || task.workBlocked || task.state === "failed";
            return <Pressable key={run.id + task.id} accessibilityRole="button" onPress={() => props.inspect(run.id, task.id, task.meshTaskId)}
              style={{ ...row, paddingVertical: 16, borderTopWidth: i ? 1 : 0, borderColor: colors.border }}>
              <Icon size={16} name={blocked ? "CircleAlert" : task.state === "working" ? "Loader" : "Circle"}
                color={blocked ? colors.statusWarning : colors.accent} />
              <View style={{ flex: 1, gap: 5 }}><Text style={title}>{task.title}</Text>
                <Text style={note}>{[member?.role, names.get(peer) ?? peer, task.dispatchBlocker].filter(Boolean).join(" · ")}</Text></View>
              <Text style={{ ...note, color: blocked ? colors.statusWarning : colors.accent }}>
                {task.stale ? "Last confirmed" : blocked ? "Blocked" : task.state === "working" ? "Running" : task.state.charAt(0).toUpperCase() + task.state.slice(1).replace("_", " ")}
              </Text><Icon name="ChevronRight" color={colors.foregroundMuted} size={15} />
            </Pressable>;
          })}
        </View>}
        {!assignments.length && !props.tasks.length && <Text style={note}>No project tasks yet.</Text>}
        {props.tasks.map(task => <TaskCard {...props} key={task.meshTaskId} task={task} />)}
      </View>
      <View style={{ flex: compact ? undefined : 1, gap: 16 }}>
        <View style={panel}>
          <View style={row}><Text style={title}>Allowed machines</Text>{bound && link("Edit access", () => show("access"))}</View>
          {!allowed.length && <Text style={note}>No machine access</Text>}
          {allowed.map(m => <View key={m.peerId} style={row}>
            <View style={{ flexShrink: 1 }}><Text style={title}>{m.name}</Text>
              <Text style={note}>{[m.status, ...m.executors].join(" · ")}</Text></View>
            <Text style={{ ...note, color: m.grant === "run" && !m.restricted && m.executors.length ? colors.statusSuccess : colors.foregroundMuted }}>
              {m.grant === "read" ? "Read only" : m.restricted ? "Receiver denies execution" : m.executors.length ? "Can run tasks" : "Execution unavailable"}
            </Text></View>)}
          <Text style={note}>Only machines that allow unattended work can run tasks.</Text>
        </View>
        <View style={panel}>
          <View style={row}><Text style={title}>Team</Text>{bound && link(mode === "team" ? "Cancel" : "Change", () => show(mode === "team" ? "overview" : "team"))}</View>
          <Text style={note}>{team ? team.name + " · " + team.members.length + " members" : binding?.teamId ? "Team unavailable" : "No team assigned"}</Text>
          {mode === "team" && <>
            {teams.isError && <Text style={note}>Teams unavailable</Text>}
            {teams.data?.teams.map(t => <View key={t.id}>{link(t.name, () => void associate(t.id))}</View>)}
            {binding?.teamId && link("Remove team", () => void associate())}
            {!!error && <Text style={note}>{error}</Text>}
          </>}
        </View>
        {evidence && <View style={panel}>
          <View style={row}><Text style={title}>Latest result</Text>
            {link("View evidence", () => props.inspect(evidence.run.id, evidence.task.id, evidence.task.meshTaskId))}</View>
          <Text style={title}>{evidence.task.title}</Text>
          <Text style={note}>{evidence.task.outputHead?.slice(0, 8)}</Text>
          <VerifiedDeliverables {...props} run={evidence.run} summaryProjectId={projectId} />
        </View>}
      </View>
    </View>
  </View>;
}
