import { PulseButton } from "./pulse";
import { useState } from "react";
import { Pressable, Text, View } from "react-native";
import { usePaseo, useRpc, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import { Icon, ProviderIcon, SettingsAction, SettingsCard, SettingsInput, TextInput } from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery } from "@tanstack/react-query";
import { type Peer, workerRpc } from "../shared/discovery";
import { type AssignmentDraft, createRunRpc, writePaths, resources, dispatchRpc, type Run } from "../shared/events";
import { options, type Option } from "./choices";
import { machineName } from "./machines";

export type Target = { peerId: string; service: string; projectId?: string; provider?: string };
type Theme = PluginSurfaceProps["theme"];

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

function TaskTarget({ host, theme, row, machines, update }: PluginSurfaceProps & {
  row: AssignmentDraft; machines: Peer[]; update: (patch: Partial<AssignmentDraft>) => void;
}) {
  const { colors } = theme;
  const [scope, showScope] = useState(false);
  const inspect = useRpc(workerRpc);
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
      <Text style={{ color: colors.foreground, fontWeight: "600", fontSize: 15 }}>Remote task</Text>
    </View>
    <Field theme={theme} label="Task" value={row.title} placeholder="What should this agent deliver?" multiline change={title => update({ title })} />
    <Picker theme={theme} label="Machine" value={row.peerId} placeholder="Choose machine" disabled={!machines.length}
      items={machines.map(p => ({ value: p.peerId, label: machineName(p) === p.peerId ? p.peerId : machineName(p) + " · " + p.peerId }))}
      choose={peerId => {
        const mcp = machines.find(p => p.peerId === peerId)?.services.filter(s => s.type === "mcp") ?? [];
        if (peerId !== row.peerId) update({ peerId, service: mcp.length === 1 ? mcp[0]!.name : "", projectId: "", provider: undefined });
      }} />
    {services.length > 1 && <Picker theme={theme} label="Service" value={row.service} placeholder="Choose service"
      items={options(services)} choose={service => update({ service, projectId: "", provider: undefined })} />}
    {row.peerId && !services.length && <Text style={warning}>Machine unavailable. Choose a discovered machine.</Text>}
    {available && worker.isPending && <Text style={muted}>Checking shared projects…</Text>}
    {available && worker.isSuccess && "denied" in worker.data && <Text style={warning}>Access denied. Review the worker policy in Machines.</Text>}
    {available && worker.isError && <Pressable accessibilityRole="button" onPress={() => void worker.refetch()}>
      <Text style={warning}>Cannot inspect this service. Retry</Text>
    </Pressable>}
    {info && <>
      <Picker theme={theme} label="Shared project" value={row.projectId} placeholder="Choose project"
        items={info.allowlistedProjects.map(p => ({ label: p.name, value: p.projectId }))}
        choose={projectId => update({ projectId, provider: undefined })} disabled={!info.allowlistedProjects.length} />
      {!info.allowlistedProjects.length && <Text style={warning}>Ask the remote owner to share a project.</Text>}
      {info.executionProjects && row.projectId && !info.executionProjects.includes(row.projectId) &&
        <Text style={warning}>Execution is disabled on the receiving machine.</Text>}
      <Picker theme={theme} label="Provider" value={row.provider ?? ""} placeholder="Choose provider"
        items={[{ label: "Host default", value: "" }, ...options(info.placement?.providers.map(p => p.id) ?? [])]}
        choose={provider => update({ provider: provider || undefined })} />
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
  </View>;
}

export function RunEditor(props: PluginSurfaceProps & { peers: Peer[]; initial: Target; close: (id?: string) => void }) {
  const { host, theme, peers, initial, close } = props;
  const { colors } = theme;
  const api = usePaseo();
  const create = useRpc(createRunRpc);
  const [lead, chooseLead] = useState("");
  const [row, save] = useState<AssignmentDraft>({ projectId: "", ...initial, title: "", role: "Worker", requires: [] });
  const machines = peers.filter(peer => peer.services.some(s => s.type === "mcp"));
  const input = { title: row.title, lead, assignments: [{
    ...row,
    writes: row.writes && entries(row.writes), contracts: row.contracts && entries(row.contracts),
    workReceipts: row.workReceipts && entries(row.workReceipts),
  }] };
  const request = useMutation({ mutationFn: () => create(input), retry: false, onSuccess: ({ id }) => close(id) });
  const valid = createRunRpc.input.safeParse(input).success &&
    machines.some(p => p.peerId === row.peerId && p.services.some(s => s.type === "mcp" && s.name === row.service));
  const heading = { color: colors.foreground, fontSize: 16, fontWeight: "600" as const };
  const detail = { color: colors.foregroundMuted, fontSize: 13, lineHeight: 19 };
  const line = { flexDirection: "row" as const, alignItems: "center" as const, gap: 9 };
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
      <Text accessibilityRole="header" style={{ ...heading, fontSize: 22, flex: 1 }}>Delegate one task</Text>
      <Pressable accessibilityRole="button" disabled={request.isPending} onPress={() => close()} style={{ padding: 9 }}>
        <Text style={{ ...heading, fontSize: 14 }}>Cancel</Text>
      </Pressable>
    </View>
    <View style={{ gap: 14, padding: 16, backgroundColor: colors.surface1, borderRadius: 14 }}>
      <Picker theme={theme} label="Calling agent" value={lead} placeholder="Choose an agent in a local workspace"
        items={agents.data ?? []} choose={chooseLead} />
      {agents.isError && <PulseButton theme={theme} label="Could not load agents · Retry" onPress={() => void agents.refetch()} />}
    </View>
    <TaskTarget {...props} machines={machines} row={row}
      update={patch => { request.reset(); save(current => ({ ...current, ...patch })); }} />
    <Text style={detail}>Review this task before starting it. Saving starts no work.</Text>
    <PulseButton theme={theme} primary label="Review task" disabled={!valid || request.isPending} onPress={() => request.mutate()} />
    {request.isError && <Text style={{ ...detail, color: colors.statusDanger }}>Check access, project mapping and scope. Protected projects require a full base commit.</Text>}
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
