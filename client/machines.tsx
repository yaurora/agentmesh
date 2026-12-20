import { configureMachineRpc, removeMachineRpc, type MeshMachine } from "../shared/machines";
import { useState } from "react";
import { Pressable, Text, View } from "react-native";
import { useRpc, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import { SettingsSelect, TextInput } from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";
import { type Peer, type InspectedWorker, workerRpc, matchWorkersRpc } from "../shared/discovery";
import { PairHostButton } from "./pairing";
import { options } from "./choices";
import { TrustControls, TrustHistory, relationship, type Relationships } from "./trust";
import { PulseButton } from "./pulse";

export function machineName(peer: Peer) {
  return peer.labels.hostname || peer.labels.name || peer.labels.host || peer.peerId;
}

export type MachineProps = PluginSurfaceProps & {
  peer: Peer; peers: Peer[]; caller: string;
  delegate: (target: { peerId: string; service: string; projectId: string; provider: string }) => void;
};

export function MachineCard(props: MachineProps & Relationships & { rename: React.ReactNode; member?: MeshMachine; status: string; approved: string[]; displayName: string; initialService?: string; details: boolean; expand: (open: boolean) => void }) {
  const { host, theme: { colors, fontSize }, peer, details, expand } = props;
  const [choice, choose] = useState(props.initialService ?? "");
  const advertised = peer.services.filter(item => item.type === "mcp").map(item => item.name);
  const services = [...new Set([...advertised, ...props.links.filter(l => l.peerId === peer.peerId).map(l => l.service)])];
  const member = props.member;
  const primary = relationship(peer, props.links);
  const service = member?.service ?? (services.includes(choice) ? choice : primary?.service ?? (services.includes("paseo") ? "paseo" : services[0]));
  const link = props.links.find(r => r.peerId === peer.peerId && r.service === service);
  const trusted = member ? props.status === "Connected" : link?.state === "trusted" && advertised.includes(link.service);
  const name = props.displayName;
  const inspect = useRpc(workerRpc);
  const removeMachine = useRpc(removeMachineRpc);
  const [removedNotice, setRemovedNotice] = useState(false);
  const [error, fail] = useState("");
  const configure = useRpc(configureMachineRpc);
  const [busy, pending] = useState(false);
  const [draft, edit] = useState<{ projects: string[]; executionProjects: string[]; skills: string[]; base: string }>();
  async function update(changes: Pick<MeshMachine, "disconnected" | "projects" | "executionProjects" | "skills"> | "remove") {
    if (busy) return;
    const identity = { local: props.caller, peerId: peer.peerId };
    pending(true);
    fail("");
    try {
      if (changes === "remove") {
        await removeMachine(identity);
        setRemovedNotice(true);
      } else await configure({ ...identity, ...changes });
      edit(undefined);
      await props.refreshLinks();
    } catch { fail("Could not update this machine. Refresh and check access."); }
    finally { pending(false); }
  }
  const skills = [...new Set(peer.labels.skills?.split(",").map(s => s.trim()).filter(s => /^[\w.:-]{1,64}$/.test(s)) ?? [])];
  const toggle = (values: string[], id: string) => values.includes(id) ? values.filter(v => v !== id) : [...values, id];
  const projects = props.projects.filter(p => props.approved.includes(p.id));
  const assigned = (member?.projects ?? link?.projects ?? []).filter(id => props.approved.includes(id));
  const skillLabel = (id: string) => skills.includes(id) ? id : id + " · Unavailable";
  const execution = (member?.executionProjects ?? []).filter(id => assigned.includes(id));
  const executionChanged = draft && JSON.stringify(execution) !== JSON.stringify(draft.executionProjects);
  const base = JSON.stringify([assigned, execution, member?.skills, props.approved, skills, props.projectsUnavailable]);
  const projectsChanged = draft && JSON.stringify(assigned) !== JSON.stringify(draft.projects);
  const skillsChanged = draft && JSON.stringify(member?.skills ?? []) !== JSON.stringify(draft.skills);
  const info = useQuery({
    queryKey: ["agentmesh", host.id, "machine", props.caller, peer.peerId, service, link?.requestId], enabled: trusted && (!member || details),
    queryFn: () => inspect({ peerId: peer.peerId, service: service! }), retry: false, gcTime: 0, refetchInterval: 10_000,
  });
  const worker = trusted && info.isSuccess && info.isFetchedAfterMount && !("denied" in info.data) ? info.data : undefined;
  const title = { color: colors.foreground, fontSize: fontSize?.lg ?? 16, fontWeight: "600" as const };
  const detail = { color: colors.foregroundMuted, fontSize: fontSize?.sm ?? 13 };
  const action = { color: colors.foreground, fontSize: fontSize?.base ?? 14, fontWeight: "600" as const };
  const option = (id: string, label: string, checked: boolean, onPress: () => void) =>
    <Pressable key={id} accessibilityRole="checkbox" accessibilityLabel={label} accessibilityState={{ checked }}
      disabled={busy} onPress={onPress} style={{ flexDirection: "row", alignItems: "center", gap: 10, minHeight: 44 }}>
      <Text style={{ color: checked ? colors.accent : colors.foregroundMuted, fontSize: 19 }}>{checked ? "☑" : "☐"}</Text>
      <Text style={{ ...detail, color: colors.foreground, flexShrink: 1 }}>{label}</Text>
    </Pressable>;
  return <View style={{ gap: draft ? 6 : 12, backgroundColor: colors.surface1, padding: 18,
    borderColor: colors.border, borderWidth: 1, borderRadius: 18 }}>
    <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 8 }}>
      <Text selectable style={{ ...title, flexGrow: 1, flexShrink: 1, flexBasis: 130 }}>{draft ? "Assign to " + name : name}</Text>
      <View style={{ paddingVertical: 5, paddingHorizontal: 10, borderRadius: 12, backgroundColor: colors.surface2 }}>
        <Text style={{ ...detail, color: colors.foreground }}>{props.status}</Text>
      </View>
    </View>
    {[peer.labels.os, peer.labels.arch, peer.labels.gpu].some(Boolean) &&
      <Text selectable style={detail}>{[peer.labels.os, peer.labels.arch, peer.labels.gpu].filter(Boolean).join(" · ")}</Text>}
    {!!error && <Text style={{ ...detail, color: colors.statusDanger }}>{error}</Text>}
    {draft && trusted && member ? <>
      <Text style={action}>Approved projects</Text>
      {props.projectsUnavailable ? <Text style={detail}>Project access unavailable</Text> : projects.map(p => option(p.id, p.name, draft.projects.includes(p.id),
        () => edit({ ...draft, projects: toggle(draft.projects, p.id),
          executionProjects: draft.executionProjects.filter(id => id !== p.id) })))}
      <Text style={action}>Allow this machine to start tasks here</Text>
      <Text style={detail}>Sharing a project alone allows reading. External actions still require separate approval.</Text>
      {!props.projectsUnavailable && projects.filter(p => draft.projects.includes(p.id)).map(p =>
        option("run:" + p.id, "Run tasks in " + p.name, draft.executionProjects.includes(p.id),
          () => edit({ ...draft, executionProjects: toggle(draft.executionProjects, p.id) })))}
      <Text style={action}>Skills</Text>
      {[...new Set([...skills, ...member.skills ?? []])].map(id => option(id, skillLabel(id), draft.skills.includes(id),
        () => edit({ ...draft, skills: toggle(draft.skills, id) })))}
      {base !== draft.base && <Text style={detail}>Assignments changed. Cancel and review this machine again.</Text>}
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
        <PulseButton theme={props.theme} compact disabled={busy} label="Cancel" onPress={() => { edit(undefined); fail(""); }} />
        <PulseButton theme={props.theme} compact primary label="Save changes"
          disabled={busy || draft.base !== base || (!projectsChanged && !executionChanged && !skillsChanged) || ((!!projectsChanged || !!executionChanged) && props.projectsUnavailable)}
          onPress={() => update({
            ...(projectsChanged && { projects: draft.projects }),
            ...(executionChanged && { executionProjects: draft.executionProjects }),
            ...(skillsChanged && { skills: draft.skills }),
          })} />
      </View>
    </> : <>
    {props.rename}
    {member ? <>
      <Text style={action}>Approved projects</Text>
      <Text style={detail}>{props.projectsUnavailable ? "Project access unavailable" :
        projects.filter(p => assigned.includes(p.id)).map(p => p.name).join(" · ") || "No projects assigned"}</Text>
      <Text style={detail}>{props.projectsUnavailable ? "Execution access unavailable" :
        "May start tasks here · " + (projects.filter(p => execution.includes(p.id)).map(p => p.name).join(" · ") || "None")}</Text>
      <Text style={action}>Skills</Text>
      <Text style={detail}>{member.skills?.map(skillLabel).join(" · ") || "No skills assigned"}</Text>
      {trusted && <PulseButton theme={props.theme} compact disabled={busy}
        label="Edit assignments" onPress={() => edit({ projects: assigned, executionProjects: execution, skills: member.skills ?? [], base })} />}
    </> : service ? <TrustControls key={JSON.stringify([service, link?.requestId, link?.state, link?.phase])} {...props}
      local={props.caller} peerId={peer.peerId} name={name} service={service} link={link} advertised={advertised.includes(service)} />
      : <Text style={detail}>{name} isn't offering Paseo. It can still provide other mesh services.</Text>}
    {service && trusted && (!member || details) && <>
      {info.isPending && <Text style={detail}>Checking what {name} shares with you…</Text>}
      {info.isError && <Text style={detail}>Couldn't reach {name}. Try again in a moment.</Text>}
      {info.isSuccess && "denied" in info.data && <Text style={{ ...detail, color: colors.statusWarning }}>
        {name} refused the check. Its owner may have disconnected. Refresh to see the latest state.
      </Text>}
      {worker && <CapabilityRequest key={"capability:" + service} {...props} service={service} worker={worker}
        refreshing={info.isFetching} refresh={() => void info.refetch()} />}
    </>}
    <Pressable accessibilityRole="button" accessibilityState={{ expanded: details }} onPress={() => expand(!details)}
      style={{ minHeight: 44, justifyContent: "center" }}>
      <Text style={{ ...action, color: colors.foregroundMuted }}>{details ? "Hide details" : "Details"}</Text>
    </Pressable>
    {details && <>
      <Text selectable style={detail}>Machine ID · {peer.peerId}</Text>
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
        {peer.services.map(({ type, name }) => <View key={type + ":" + name} style={{ maxWidth: "100%", paddingHorizontal: 10,
          paddingVertical: 6, borderRadius: 8, backgroundColor: colors.surface2 }}>
          <Text selectable style={{ ...detail, color: colors.foreground }}>{type}://{name}</Text>
        </View>)}
      </View>
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 10 }}>
        {Object.entries(peer.labels).map(([key, value]) => <Text key={key} selectable style={detail}>{key}={value}</Text>)}
      </View>
      {peer.services.some(item => item.type === "egress") &&
        <Text style={detail}>Egress destinations · discovery only. Access depends on mesh policy.</Text>}
      {services.length > 1 && <SettingsSelect label="Paseo service" value={service ?? ""} onValueChange={choose}
        options={options(services)} />}
      <TrustHistory theme={props.theme} link={link} />
      {trusted && <Pressable accessibilityRole="button" disabled={info.isFetching} onPress={() => void info.refetch()} style={{ minHeight: 44, justifyContent: "center" }}>
        <Text style={action}>{info.isFetching ? "Checking…" : "Check again"}</Text>
      </Pressable>}
      <PairHostButton key={JSON.stringify([service, trusted])} host={host} theme={props.theme} peerId={peer.peerId}
        service={service ?? ""} trusted={trusted} canRequest={worker?.supportsNativePairing === true} />
    </>}
    {(member || details) && <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
      {member && props.status !== "Offline" && <PulseButton theme={props.theme} compact disabled={busy}
        label={member.disconnected ? "Connect" : "Disconnect"} onPress={() => update({ disconnected: !member.disconnected })} />}
      <PulseButton theme={props.theme} compact danger disabled={removedNotice || busy}
        label={removedNotice ? "Removed from mesh" : "Remove from mesh"}
        onPress={() => update("remove")} />
    </View>}
    </>}
  </View>;
}

function CapabilityRequest({ theme: { colors }, host, caller, worker, peer, peers, service, delegate, refreshing, refresh, links }:
    MachineProps & Relationships & { service: string; worker: InspectedWorker; refreshing: boolean; refresh: () => void }) {
  const [project, select] = useState("");
  const [choice, choose] = useState("");
  const [required, edit] = useState("");
  const [label, constrain] = useState("");
  const [compare, show] = useState(false);
  const match = useRpc(matchWorkersRpc);
  const projects = worker.allowlistedProjects;
  const providers = worker.placement?.providers ?? [];
  const projectId = projects.find(p => p.projectId === project)?.projectId ??
    (!project && projects.length === 1 ? projects[0]?.projectId : undefined);
  const provider = providers.find(p => p.id === choice) ?? (!choice && providers.length === 1 ? providers[0] : undefined);
  const grant = worker.handoffs?.find(g => g.projectId === projectId);
  const portable = grant?.matched && grant.local === "portable" && grant.remote === "portable";
  const tools = required.split(",").map(item => item.trim()).filter(Boolean);
  const request = matchWorkersRpc.input.safeParse({ serviceName: service, projectId, provider: provider?.id, tools,
    ...(label && { labels: { [label]: peer.labels[label] } }) });
  const matches = useQuery({
    queryKey: ["agentmesh", host.id, "match", caller, request.data],
    queryFn: () => match(request.data!), enabled: compare && request.success, retry: false, gcTime: 0, refetchInterval: 10_000,
  });
  const detail = { color: colors.foregroundMuted, fontSize: 13 };
  const text = { color: colors.foreground, fontSize: 14 };
  const results = compare && request.success && matches.isSuccess && !matches.isFetching && !refreshing ? matches.data : undefined;
  const name = (id: string) => {
    const machine = peers.find(p => p.peerId === id);
    return machine ? machineName(machine) : id;
  };
  const here = machineName(peer);
  const primary = (title: string, press: () => void, disabled = false) => <Pressable accessibilityRole="button" accessibilityLabel={title}
    disabled={disabled} onPress={press} style={{ backgroundColor: colors.accent, borderRadius: 9, minHeight: 44, paddingHorizontal: 14,
      justifyContent: "center", alignItems: "center", opacity: disabled ? 0.5 : 1 }}>
    <Text style={{ ...text, fontWeight: "600", color: colors.accentForeground ?? colors.surface0 }}>{title}</Text>
  </Pressable>;
  if (results?.excluded.some(row => row.peerId === peer.peerId &&
      ["FORBIDDEN", "UNAUTHORIZED", "Project unavailable"].includes(row.reason)))
    return <Text style={detail}>{here} no longer shares this project with you. Refresh to see what it shares now.</Text>;
  return <View style={{ gap: 10, borderTopWidth: 1, borderColor: colors.border, paddingTop: 12 }}>
    <Text style={{ ...text, fontWeight: "600" }}>Delegate a task to {here}</Text>
    {!projects.length ? <Text style={detail}>{here} hasn't shared a project with you yet. Ask its owner to select this machine in Machines and choose Share projects.</Text> :
      !providers.length ? <Text style={detail}>{here} has no coding agent ready. Its owner can choose one in Agent Mesh settings.</Text> : <>
        {projects.length > 1 ? <SettingsSelect label="Project" value={projectId ?? ""} onValueChange={id => { select(id); show(false); }}
          options={[{ label: "Choose a project", value: "" }, ...projects.map(p => ({ label: p.name, value: p.projectId }))]} />
          : <Text style={text}>Project · {projects[0]!.name}</Text>}
        {providers.length > 1 ? <SettingsSelect label="Agent" value={provider?.id ?? ""} onValueChange={id => { choose(id); show(false); }}
          options={[{ label: "Choose an agent", value: "" }, ...options(providers.map(p => p.id))]} />
          : <Text style={text}>Agent · {providers[0]!.id}{providers[0]!.freeSlots === undefined ? "" : " · " + providers[0]!.freeSlots + " free"}</Text>}
        {projectId && <Text style={detail}>{portable
          ? "If " + here + " goes offline, the work can continue on another machine."
          : grant?.matched ? "If " + here + " goes offline, the work resumes there when it's back."
            : "The work stays on " + here + ". Moving it elsewhere needs matching handoff rules on both machines."}</Text>}
        {primary("Plan a task", () => projectId && provider && delegate({ peerId: peer.peerId, projectId, provider: provider.id, service }),
          !projectId || !provider)}
        <Pressable accessibilityRole="button" accessibilityState={{ expanded: compare }} onPress={() => show(!compare)} style={{ minHeight: 44, justifyContent: "center" }}>
          <Text style={{ ...text, color: colors.accent }}>{compare ? "Hide comparison" : "Compare with other machines"}</Text>
        </Pressable>
        {compare && <>
          <Text style={detail}>Agent tools on {here} · {worker.placement?.tools?.join(", ") || "Unknown"}</Text>
          <TextInput accessibilityLabel="Required tools" value={required} placeholder="Required tools, separated by commas"
            placeholderTextColor={colors.foregroundMuted} onChangeText={edit}
            style={{ ...text, padding: 10, borderColor: colors.border, borderRadius: 8, borderWidth: 1 }} />
          {!!Object.keys(peer.labels).length && <SettingsSelect label="Must match" value={label} onValueChange={constrain}
            options={[{ value: "", label: "Anything" }, ...Object.entries(peer.labels).map(([key,value]) => ({ value: key, label: key + "=" + value }))]} />}
          {!request.success && <Text style={detail}>Choose a project and agent, and check the tool names.</Text>}
          {matches.isFetching && <Text style={detail}>Checking machines…</Text>}
          {matches.isError && <Text style={detail}>Couldn't compare machines. Try again in a moment.</Text>}
          {results && !results.workers.length && <Text style={text}>No machine can take this task right now.</Text>}
          {results?.excluded.map(item => <Text key={item.peerId} style={detail}>
            {name(item.peerId)} · {["FORBIDDEN","UNAUTHORIZED"].includes(item.reason) ? "Not connected" : item.reason}
          </Text>)}
          {results?.workers.filter(item => links.some(l => l.peerId === item.peerId && l.service === service && l.state === "trusted")).map(item =>
            <View key={item.peerId} style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 8 }}>
              <Text style={{ ...text, flexGrow: 1 }}>{name(item.peerId)} · {item.provider} · {item.freeSlots} free</Text>
              {primary("Plan here", async () => {
                const fresh = await matches.refetch();
                if (fresh.isSuccess && projectId && fresh.data.workers.some(w => w.peerId === item.peerId && w.provider === item.provider))
                  delegate({ peerId: item.peerId, projectId, provider: item.provider, service });
                else refresh();
              })}
            </View>)}
        </>}
      </>}
    {worker.supportsNativePairing && <Text style={detail}>{here} also allows full remote control of its Paseo. See Details.</Text>}
  </View>;
}
