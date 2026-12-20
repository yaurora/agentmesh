import { PulseButton } from "./pulse";
import { useRef, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { meshSettings } from "../shared/settings";
import { teamsListRpc } from "../shared/teams";
import { usePaseo, useSettings, useRpc, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import { Icon, ProviderIcon, SettingsAction, SettingsCard, SettingsInput, TextInput } from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery } from "@tanstack/react-query";
import { type Peer, peersRpc, workerRpc } from "../shared/discovery";
import { type AssignmentDraft, createRunRpc, writePaths, resources, dispatchRpc, type Run } from "../shared/events";
import { proposeRunRpc, type ProposedRole } from "../shared/proposal";
import { options, type Option } from "./choices";
import { machineName } from "./machines";

export type Target = { peerId: string; service: string; projectId?: string; provider?: string };
type Theme = PluginSurfaceProps["theme"];
type Role = AssignmentDraft & { key: string };

function Picker({ theme: { colors }, label, value, items, choose, placeholder, disabled }: {
  theme: Theme; label: string; value: string; items: Option[]; choose: (value: string) => void;
  placeholder: string; disabled?: boolean;
}) {
  const [open, toggle] = useState(false);
  const [search, filter] = useState("");
  const selected = items.find(item => item.value === value);
  const results = items.filter(item => (item.label + " " + item.value).toLowerCase().includes(search.trim().toLowerCase()));
  const muted = { fontSize: 12, color: colors.foregroundMuted };
  const text = { color: colors.foreground, fontSize: 14 };
  return <View style={{ gap: 6 }}>
    <Text style={muted}>{label}</Text>
    <Pressable accessibilityRole="button" accessibilityLabel={label + " · " + (selected?.label ?? placeholder)}
      accessibilityState={{ expanded: open, disabled: !!disabled }} disabled={disabled}
      onPress={() => { filter(""); toggle(!open); }}
      style={{ flexDirection: "row", gap: 6, alignItems: "center", paddingHorizontal: 11, minHeight: 42,
        borderRadius: 8, backgroundColor: colors.surface0, borderColor: open ? colors.accent : colors.border, borderWidth: 1 }}>
      <Text style={{ ...text, flex: 1, color: selected ? colors.foreground : colors.foregroundMuted }} numberOfLines={1}>
        {selected?.label ?? placeholder}
      </Text>
      <Icon name={open ? "ChevronUp" : "ChevronDown"} size={15} color={muted.color} />
    </Pressable>
    {open && !disabled && <View style={{ padding: 6, gap: 3, backgroundColor: colors.surface0, borderRadius: 10,
      borderWidth: 1, borderColor: colors.border }}>
      {items.length > 5 && <TextInput accessibilityLabel={"Find " + label} placeholder="Search" value={search}
        placeholderTextColor={muted.color} onChangeText={filter} style={{ ...text, padding: 10 }} />}
      {results.slice(0, 20).map(item => <Pressable key={item.value} accessibilityRole="button"
        accessibilityState={{ selected: item.value === value }} onPress={() => { choose(item.value); toggle(false); }}
        style={{ padding: 10, borderRadius: 6, backgroundColor: item.value === value ? colors.surface2 : colors.surface0 }}>
        <Text style={text}>{item.label}</Text>
      </Pressable>)}
      {!results.length && <Text style={muted}>No matches</Text>}
      {results.length > 20 && <Text style={muted}>Search to narrow the list.</Text>}
    </View>}
  </View>;
}

function Field({ theme: { colors }, label, value, change, placeholder, list = false, multiline = false }: {
  theme: Theme; label: string; value: string; change: (value: string) => void; placeholder: string; list?: boolean; multiline?: boolean;
}) {
  return <View style={{ gap: 6 }}>
    <Text style={{ fontSize: 12, color: colors.foregroundMuted }}>{label}</Text>
    <TextInput accessibilityLabel={label} value={value} placeholder={placeholder} multiline={multiline}
      placeholderTextColor={colors.foregroundMuted} maxLength={list ? undefined : 120} onChangeText={text => change(text.replace(/[\r\n]/g, " "))}
      style={{ fontSize: 14, color: colors.foreground, padding: 11, minHeight: multiline ? 70 : 42,
        textAlignVertical: multiline ? "top" : "center", backgroundColor: colors.surface0, borderWidth: 1,
        borderRadius: 8, borderColor: colors.border }} />
  </View>;
}

function entries(values: string[]) {
  return values.map(value => value.trim()).filter(Boolean);
}

function RoleEditor({ host, theme, row, previous, machines, update, remove, linked }: PluginSurfaceProps & {
  row: Role; previous: Option[]; machines: Peer[]; update: (patch: Partial<AssignmentDraft>) => void;
  remove?: () => void; linked: boolean;
}) {
  const { colors } = theme;
  const [scope, showScope] = useState(false);
  const inspect = useRpc(workerRpc);
  const settings = useSettings(meshSettings);
  const teamId = settings.status === "ready" && settings.values.projectBindings?.find(p => p.id === row.projectId)?.teamId;
  const list = useRpc(teamsListRpc);
  const teams = useQuery({ queryKey: ["agentmesh", host.id, "assignment-team", teamId],
    queryFn: () => list({}), enabled: !!teamId, retry: false, gcTime: 0 });
  const team = teams.data?.teams.find(t => t.id === teamId);
  const selected = team?.members.find(m => m.id === row.roster?.memberId);
  const services = machines.find(p => p.peerId === row.peerId)?.services.filter(s => s.type === "mcp").map(s => s.name) ?? [];
  const available = services.includes(row.service);
  const worker = useQuery({ queryKey: ["agentmesh", host.id, "worker", row.peerId, row.service],
    queryFn: () => inspect({ peerId: row.peerId, service: row.service }), enabled: available, retry: false, gcTime: 0, refetchInterval: 10_000 });
  const info = available && worker.isSuccess && worker.isFetchedAfterMount && !("denied" in worker.data) ? worker.data : undefined;
  const muted = { fontSize: 12, color: colors.foregroundMuted };
  const warning = { fontSize: 13, color: colors.statusWarning };
  const horizontal = { flexDirection: "row" as const, gap: 8, alignItems: "center" as const };
  return <View style={{ flexGrow: 1, flexBasis: 285, padding: 15, gap: 12, backgroundColor: colors.surface1,
    borderWidth: 1, borderColor: colors.border, borderRadius: 14 }}>
    <View style={horizontal}>
      {row.provider ? <ProviderIcon provider={row.provider} size={20} color={colors.foreground} />
        : <Icon name="Bot" size={20} color={colors.foreground} />}
      <Text style={{ color: colors.foreground, fontWeight: "600", fontSize: 15, flex: 1 }} numberOfLines={1}>{row.role || "New role"}</Text>
      {remove && <Pressable accessibilityRole="button" accessibilityLabel={"Remove " + (row.role || "role")}
        disabled={linked} onPress={remove} style={{ padding: 6 }}>
        <Icon name="Trash2" size={16} color={linked ? colors.border : colors.foregroundMuted} />
      </Pressable>}
    </View>
    {linked && <Text style={muted}>Remove links from other roles before deleting this one.</Text>}
    <Field theme={theme} label="Role" value={row.role} placeholder="Developer" change={role => update({ role })} />
    <Field theme={theme} label="Task" value={row.title} placeholder="What should this agent deliver?" multiline change={title => update({ title })} />
    <Picker theme={theme} label="Machine" value={row.peerId} placeholder="Choose machine" disabled={!machines.length}
      items={machines.map(p => ({ value: p.peerId, label: machineName(p) === p.peerId ? p.peerId : machineName(p) + " · " + p.peerId }))}
      choose={peerId => {
        const mcp = machines.find(p => p.peerId === peerId)?.services.filter(s => s.type === "mcp") ?? [];
        if (peerId !== row.peerId) update({ peerId, service: mcp.length === 1 ? mcp[0]!.name : "", projectId: "", roster: undefined, provider: undefined });
      }} />
    {services.length > 1 && <Picker theme={theme} label="Service" value={row.service} placeholder="Choose service"
      items={options(services)} choose={service => update({ service, projectId: "", roster: undefined, provider: undefined })} />}
    {row.peerId && !services.length && <Text style={warning}>Machine unavailable. Choose a discovered machine.</Text>}
    {available && worker.isPending && <Text style={muted}>Checking shared projects…</Text>}
    {available && worker.isSuccess && "denied" in worker.data && <Text style={warning}>Access denied. Review the worker policy in Machines.</Text>}
    {available && worker.isError && <Pressable accessibilityRole="button" onPress={() => void worker.refetch()}>
      <Text style={warning}>Cannot inspect this service. Retry</Text>
    </Pressable>}
    {info && <>
      <Picker theme={theme} label="Shared project" value={row.projectId} placeholder="Choose project"
        items={info.allowlistedProjects.map(p => ({ label: p.name, value: p.projectId }))}
        choose={projectId => update({ projectId, roster: undefined, provider: undefined })} disabled={!info.allowlistedProjects.length} />
      {!info.allowlistedProjects.length && <Text style={warning}>Ask the remote owner to share a project.</Text>}
      {team && <Picker theme={theme} label={team.name} value={row.roster?.memberId ?? ""} placeholder="Choose member"
        items={[{ label: "Custom role", value: "" }, ...team.members.map(m => ({ label: m.name, value: m.id }))]}
        choose={id => {
          const member = team.members.find(m => m.id === id);
          update({ roster: member ? { teamId: team.id, memberId: member.id, revision: team.revision } : undefined,
            role: member?.role ?? member?.name ?? row.role, provider: undefined });
        }} />}
      {info.executionProjects && row.projectId && !info.executionProjects.includes(row.projectId) &&
        <Text style={warning}>Execution is disabled on the receiving machine.</Text>}
      {selected?.providerChoices.length ? <Text style={muted}>Preferred executor · {selected.providerChoices.map(p => p.provider).join(", ")}</Text> :
      <Picker theme={theme} label="Provider" value={row.provider ?? ""} placeholder="Choose provider"
        items={[{ label: "Host default", value: "" }, ...options(info.placement?.providers.map(p => p.id) ?? [])]}
        choose={provider => update({ provider: provider || undefined })} />}
    </>}
    <Pressable accessibilityRole="button" accessibilityState={{ expanded: scope }} onPress={() => showScope(!scope)}>
      <Text style={{ color: colors.accent }}>{scope ? "Hide work scope" : "Work scope and base commit"}</Text>
    </Pressable>
    {scope && <>
      <Text style={muted}>Protected projects require a full commit ID. Leaving paths empty reserves the entire repository.</Text>
      <Field theme={theme} label="Base commit" value={row.baseCommit ?? ""} placeholder="Full Git commit ID"
        change={value => update({ baseCommit: value.trim() || undefined })} />
      <Field theme={theme} list label="Write paths" value={row.writes?.join(",") ?? ""} placeholder="src/auth, test/auth"
        change={value => update({ writes: value.split(",") })} />
      {!writePaths.safeParse(entries(row.writes ?? [])).success &&
        <Text style={warning}>Enter up to 64 repository-relative paths without spaces, trailing slashes or dot segments.</Text>}
      <Field theme={theme} list label="Work receipts" value={row.workReceipts?.join(",") ?? ""} placeholder="Proposal and output IDs, separated by commas"
        change={value => update({ workReceipts: value.split(",") })} />
      <Field theme={theme} list label="Shared resources" value={row.contracts?.join(",") ?? ""} placeholder="contract:auth, environment:qa"
        change={value => update({ contracts: value.split(",") })} />
      {!resources.safeParse(entries(row.contracts ?? [])).success &&
        <Text style={warning}>Use up to 32 resource IDs, such as contract:auth or environment:qa.</Text>}
    </>}
    {!!previous.length && <>
      <Picker theme={theme} label="Delegated by" value={row.parentId ?? ""} placeholder="Choose role"
        items={[{ label: "Team lead", value: "" }, ...previous]} choose={parentId => update({ parentId: parentId || undefined })} />
      <Text style={muted}>Wait for these tasks before starting</Text>
      {previous.map(item => {
        const checked = row.requires.includes(item.value);
        return <Pressable key={item.value} accessibilityRole="checkbox" accessibilityLabel={"Wait for " + item.label}
          accessibilityState={{ checked }} style={{ ...horizontal, paddingVertical: 5 }}
          onPress={() => update({ requires: checked ? row.requires.filter(id => id !== item.value) : [...row.requires, item.value] })}>
          <Icon name={checked ? "SquareCheck" : "Square"} size={16} color={colors.foreground} />
          <Text style={{ color: colors.foreground, fontSize: 13, flex: 1 }}>{item.label}</Text>
        </Pressable>;
      })}
    </>}
  </View>;
}

export function RunEditor(props: PluginSurfaceProps & { peers: Peer[]; initial: Target; close: (id?: string) => void }) {
  const [suggest, setSuggest] = useState(false);
  const { host, theme, peers, initial, close } = props;
  const { colors } = theme;
  const api = usePaseo();
  const create = useRpc(createRunRpc);
  const [lead, chooseLead] = useState("");
  const [title, rename] = useState("");
  const next = useRef(1);
  const [rows, save] = useState<Role[]>([{ key: "0", projectId: "", ...initial, title: "", role: "", requires: [] }]);
  const machines = peers.filter(peer => peer.services.some(s => s.type === "mcp"));
  // Resolve the editor's stable keys only at submission. Deleting a sibling must never redirect a dependency.
  function taskId(key: string) {
    return "task-" + rows.findIndex(row => row.key === key);
  }
  const assignments = rows.map(({ key, parentId, requires, ...rest }) => ({
    ...rest,
    ...(rest.writes && { writes: entries(rest.writes) }),
    ...(rest.workReceipts && { workReceipts: entries(rest.workReceipts) }),
    ...(rest.contracts && { contracts: entries(rest.contracts) }),
    parentId: parentId ? taskId(parentId) : undefined, requires: requires.map(taskId),
  }));
  const request = useMutation({ mutationFn: () => create({ title, lead, assignments }),
    retry: false, onSuccess: ({ id }) => close(id) });
  const valid = createRunRpc.input.safeParse({ title, lead, assignments }).success && rows.every(row =>
    machines.some(p => p.peerId === row.peerId && p.services.some(s => s.type === "mcp" && s.name === row.service)));
  const heading = { color: colors.foreground, fontSize: 16, fontWeight: "600" as const };
  const detail = { color: colors.foregroundMuted, fontSize: 13, lineHeight: 19 };
  const line = { flexDirection: "row" as const, alignItems: "center" as const, gap: 9 };
  function add(role: string) {
    const last = rows.at(-1)!;
    const review = role === "Reviewer";
    save([...rows, { key: String(next.current++), peerId: last.peerId, service: last.service, projectId: last.projectId,
      role, title: review && last.title ? ("Review " + last.title).slice(0, 120) : "", requires: review ? [last.key] : [] }]);
  }
  const agents = useQuery({ queryKey: ["agentmesh", host.id, "leads"], retry: false, gcTime: 0,
    queryFn: async () => {
      const choices = [];
      let cursor: string | undefined;
      for (;;) {
        const { entries, pageInfo } = await api.agents.list({ page: { limit: 100, cursor } });
        for (const { agent } of entries) {
          if (!agent.archivedAt && agent.workspaceId && agent.status !== "closed") {
            choices.push({ value: agent.id, label: (agent.title || agent.id) + " · " + agent.provider });
          }
        }
        if (!pageInfo.hasMore) return choices;
        if (!pageInfo.nextCursor || cursor === pageInfo.nextCursor) throw new Error("Invalid agent page.");
        cursor = pageInfo.nextCursor;
      }
    } });

  return <View style={{ gap: 18, maxWidth: 1120, width: "100%", alignSelf: "center" }}>
    <View style={line}>
      <Text accessibilityRole="header" style={{ ...heading, fontSize: 22, flex: 1 }}>New team run</Text>
      <Pressable accessibilityRole="button" disabled={request.isPending} onPress={() => close()} style={{ padding: 9 }}>
        <Text style={{ ...heading, fontSize: 14 }}>Cancel</Text>
      </Pressable>
    </View>
    <View style={{ gap: 14, padding: 16, backgroundColor: colors.surface1, borderRadius: 14 }}>
      <Field theme={theme} label="Run title" value={title} change={rename} placeholder="Name this assignment" />
      <Picker theme={theme} label="Lead agent" value={lead} placeholder="Choose an agent in a local workspace"
        items={agents.data ?? []} choose={chooseLead} />
      {agents.isError && <Pressable accessibilityRole="button" onPress={() => void agents.refetch()}>
        <Text style={detail}>Could not load agents. Retry</Text>
      </Pressable>}
      {agents.data?.length === 0 && <Text style={detail}>Open an agent in a local workspace to lead this run.</Text>}
    </View>
    <PulseButton theme={theme} compact label={suggest ? "Edit roles manually" : "Suggest roles"}
      onPress={() => setSuggest(!suggest)} />
    {suggest ? <GoalPlan key={JSON.stringify([lead,title])} {...props} machines={machines} lead={lead} title={title} /> : <>
    <View style={{ ...line, flexWrap: "wrap" }}>
      <Text style={{ ...heading, flexGrow: 1 }}>Roles · {rows.length}</Text>
      {["Reviewer", ""].map(role => <Pressable key={role} accessibilityRole="button"
        disabled={rows.length >= 64 || request.isPending} onPress={() => add(role)}
        style={{ ...line, backgroundColor: colors.surface2, padding: 10, borderRadius: 9 }}>
        <Icon name="Plus" size={15} color={colors.foreground} />
        <Text style={{ color: colors.foreground, fontSize: 13 }}>{role ? "Add reviewer" : "Add role"}</Text>
      </Pressable>)}
    </View>
    {!machines.length && <Text style={detail}>Connect to another machine in Machines to assign tasks. You can draft roles now.</Text>}
    <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "flex-start", gap: 12 }}>
      {rows.map((row, index) => <RoleEditor key={row.key} {...props} machines={machines} row={row}
        previous={rows.slice(0, index).map((item, i) => ({ value: item.key,
          label: [item.role || "Role " + (i + 1), item.title].filter(Boolean).join(" · ") }))}
        update={patch => { if (request.isError) request.reset(); save(rows.map(r => r === row ? { ...r, ...patch } : r)); }}
        linked={rows.some(r => r.parentId === row.key || r.requires.includes(row.key))}
        remove={rows.length > 1 ? () => save(rows.filter(r => r !== row)) : undefined} />)}
    </View>
    <View style={{ ...line, flexWrap: "wrap", paddingBottom: 12 }}>
      <Text style={{ ...detail, flexBasis: 220, flexGrow: 1 }}>Saving creates a plan. Start each ready task from its details.</Text>
      <Pressable accessibilityRole="button" disabled={!valid || request.isPending} onPress={() => request.mutate()}
        style={{ backgroundColor: valid ? colors.accent : colors.surface2, paddingHorizontal: 18, paddingVertical: 12, borderRadius: 9 }}>
        <Text style={{ ...heading, fontSize: 14, color: valid ? colors.accentForeground : colors.foregroundMuted }}>
          {request.isPending ? "Saving…" : "Create run"}
        </Text>
      </Pressable>
    </View>
    {request.isError && <Text style={{ color: colors.statusDanger }}>Check access, project mapping and scope. Protected projects require a full base commit.</Text>}
    </>}
  </View>;
}

export function StartTask({ run, task }: { run: Run; task: Run["tasks"][number] }) {
  const dispatch = useRpc(dispatchRpc);
  const [prompt, change] = useState(task.title);
  const request = useMutation({ mutationFn: () => dispatch({ runId: run.id, taskId: task.id, revision: run.revision, prompt }), retry: false });
  return <SettingsCard>
    <SettingsInput label="Instructions" initialValue={prompt} onChangeText={change} />
    <SettingsAction label="Start in a new remote worktree" actionLabel="Delegate task"
      disabled={!prompt.trim() || request.isPending || request.isSuccess}
      error={request.isError ? "Check the latest task status, permissions and machine connection." : null}
      onPress={() => request.mutate()} />
  </SettingsCard>;
}

export function PendingProposal(props: PluginSurfaceProps & { run: Run; close: () => void }) {
  const { run, host } = props;
  const peers = useRpc(peersRpc);
  const discovery = useQuery({ queryKey: ["agentmesh", host.id, "edit", run.id, run.revision],
    queryFn: () => peers({ type: "mcp" }), retry: false, gcTime: 0 });
  return <GoalPlan {...props} machines={discovery.isSuccess && discovery.data.ready ? discovery.data.peers : []}
    lead={run.lead} title={run.title} pending={run} />;
}

function GoalPlan({ host, theme, machines, lead, title, close, pending }: PluginSurfaceProps & {
  machines: Peer[]; lead: string; title: string; close: (id?: string) => void; pending?: Run;
}) {
  const { colors } = theme;
  const inspect = useRpc(workerRpc);
  const propose = useRpc(proposeRunRpc);
  const first = pending?.tasks[0];
  const [project, select] = useState(first ? first.projectId + ":" + first.baseCommit : "");
  const [roles, update] = useState<ProposedRole[]>(() => pending?.tasks.map(task => {
    const member = pending.members.find(m => m.id === task.memberId);
    return { id: task.id, title: task.title, role: member?.role ?? "", check: task.criteria?.[0] ?? "",
      peerId: member?.peerId, provider: member?.provider, os: task.requiredOS, writes: task.writes ?? [], requires: task.requires };
  }) ?? []);
  const [preview, show] = useState<Awaited<ReturnType<typeof propose>>>();
  const [original, remember] = useState<ProposedRole[]>(roles);
  const candidates = machines.filter(p => p.services.some(s => s.type === "mcp" && s.name === "paseo"));
  const inventory = useQuery({ queryKey: ["agentmesh", host.id, "proposal", candidates.map(p => p.peerId)],
    retry: false, gcTime: 0, refetchInterval: 15_000, queryFn: async () => {
      const result = await Promise.allSettled(candidates.slice(0, 32).map(p => inspect({ peerId: p.peerId, service: "paseo", includeBases: true })));
      return result.flatMap(r => r.status === "fulfilled" && !("denied" in r.value) ? [r.value] : []);
    } });
  const projects = new Map<string, string>();
  const infos = inventory.isSuccess ? inventory.data : [];
  for (const info of infos) for (const item of info.allowlistedProjects) {
    const sha = info.placement?.bases?.[item.projectId];
    if (sha) projects.set(item.projectId + ":" + sha, item.name + " · " + sha.slice(0, 12));
  }
  const [projectId, baseCommit] = project.split(":");
  const input = { lead, title, projectId: projectId!, baseCommit: baseCommit!,
    ...(pending ? { runId: pending.id, revision: pending.revision, roles } : preview && { runId: preview.runId, roles }) };
  const request = useMutation({ retry: false, mutationFn: (save: boolean) => propose({ ...input, save }),
    onSuccess: (data, save) => {
      if (save) return close(data.runId);
      const assignments = data.roles.map(({ reason, ...role }) => role);
      if (!preview && !pending) remember(assignments);
      show(data);
      update(assignments);
    } });
  const text = { color: colors.foreground, fontSize: 14 };
  const muted = { color: colors.foregroundMuted, fontSize: 13 };
  const dirty = preview && JSON.stringify(roles) !== JSON.stringify(preview.roles.map(({ reason, ...role }) => role));
  const save = !!preview && !dirty && !preview.blockers.length;
  const action = !preview && !pending ? "Preview team" : save ? "Save for approval" : "Review changes";
  const valid = !request.isPending && projects.has(project) && proposeRunRpc.input.safeParse(input).success;
  return <View style={{ gap: 12 }}>
    <Picker theme={theme} label="Project and base" value={project} disabled={!!pending}
      items={Array.from(projects, ([value,label]) => ({ value, label }))} placeholder="Choose a shared revision"
      choose={value => { select(value); show(undefined); update([]); }} />
    {!projects.size && !inventory.isPending && <Text style={muted}>No verified shared revisions. Check project access and machine connectivity.</Text>}
    <Text style={muted}>Only the selected project, task instructions and checks go to each approved machine. No production writes or publication authorized.</Text>
    {preview && <Text selectable style={muted}>Lead · {lead} · Run {preview.runId}</Text>}
    {roles.map((r,i) => {
      const initial = original[i]!;
      const change = (patch: Partial<ProposedRole>) => update(roles.map(item => item.id === r.id ? { ...item, ...patch } : item));
      const eligible = infos.filter(info => info.placement?.bases?.[projectId!] === baseCommit &&
        (!r.os || candidates.find(c => c.peerId === info.peerId)?.labels.os === r.os));
      const providers = eligible.find(info => info.peerId === r.peerId)?.placement?.providers ?? [];
      return <View key={r.id} style={{ gap: 10, backgroundColor: colors.surface1, borderRadius: 14, padding: 14 }}>
        <Text style={{ ...text, fontWeight: "600" }}>{r.role} · {r.requires.length ? "After " + r.requires.map(key => roles.find(t => t.id === key)?.role).join(", ") : "Independent"}</Text>
        <Text style={muted}>{dirty ? "Review changes to refresh eligibility" : preview?.roles[i]?.reason}</Text>
        <Field theme={theme} label="Role" value={r.role} change={role => change({ role })} placeholder="Responsibility" />
        <Field theme={theme} label="Deliverable" value={r.title} change={value => change({ title: value })} placeholder="Expected output" />
        <Field theme={theme} label="Acceptance check" value={r.check} change={check => change({ check })} placeholder="What must pass?" />
        <Field theme={theme} list label="Write paths" value={r.writes.join(",")} change={value => change({ writes: value.split(",").map(v => v.trim()) })} placeholder="src/api, test/api" />
        <Picker theme={theme} label="Machine" value={r.peerId ?? ""} items={options(eligible.map(info => info.peerId))}
          choose={peerId => change({ peerId, provider: undefined })} placeholder="Choose eligible worker" />
        <Picker theme={theme} label="Provider" value={r.provider ?? ""} items={options(providers.map(item => item.id))}
          choose={provider => change({ provider })} placeholder="Recommend provider" />
        {roles.filter(other => other.id !== r.id).map(other => {
          const checked = r.requires.includes(other.id);
          return <Pressable key={other.id} accessibilityRole="checkbox" accessibilityState={{ checked }}
            accessibilityLabel={"Wait for " + other.role} onPress={() => change({ requires: checked
              ? r.requires.filter(id => id !== other.id) : [...r.requires, other.id] })} style={{ paddingVertical: 7 }}>
            <Text style={text}>{checked ? "☑" : "☐"} Wait for {other.role}</Text>
          </Pressable>;
        })}
        {(["role", "title", "check", "writes", "peerId", "provider", "requires"] as const).map(key =>
          String(initial[key]) !== String(r[key]) && <Text key={key} style={{ color: colors.accent }}>
            {key} · {String(initial[key] || "None")} → {String(r[key] || "None")}
          </Text>)}
      </View>;
    })}
    {preview?.blockers.map((reason, i) => <Text key={i} style={{ color: colors.statusWarning }}>{reason}</Text>)}
    <Pressable accessibilityRole="button" accessibilityLabel={action} disabled={!valid}
      style={{ padding: 14, borderRadius: 9, alignItems: "center", backgroundColor: valid ? colors.accent : colors.surface2 }}
      onPress={() => request.mutate(save)}>
      <Text style={{ ...text, color: valid ? colors.accentForeground : colors.foregroundMuted }}>{action}</Text>
    </Pressable>
    {request.isError && <Text style={{ color: colors.statusDanger }}>Review checks, project access, overlapping write paths and dependency cycles.</Text>}
  </View>;
}
