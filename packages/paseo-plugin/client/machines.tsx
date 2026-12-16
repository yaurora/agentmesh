import { useState } from "react";
import { Pressable, Text, View } from "react-native";
import { useRpc, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import { SettingsSelect, TextInput } from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";
import { type Peer, type InspectedWorker, workerRpc, matchWorkersRpc } from "../shared/discovery";
import { PairHostButton } from "./pairing";
import { options } from "./choices";
import { TrustControls, relationship, linkLabel, type Relationships } from "./trust";
import { Diagnostics } from "./settings";

export function machineName(peer: Peer) {
  return peer.labels.hostname || peer.labels.name || peer.labels.host || peer.peerId;
}

export function ConnectGuide({ theme }: PluginSurfaceProps) {
  const normal = { color: theme.colors.foreground, fontSize: 14 };
  return <View style={{ padding: 16, gap: 12, backgroundColor: theme.colors.surface1, borderRadius: 12 }}>
    <Text style={{ ...normal, fontWeight: "600" }}>Connect a machine</Text>
    <Text style={normal}>1. Install Agent Mesh Bridge on both Paseo hosts. Ask your mesh administrator to enroll both nodes on the same network.</Text>
    <Text style={normal}>2. Start agentmesh-node on each machine and run checks on both hosts. Adjust paths in Settings → Advanced if needed.</Text>
    <Diagnostics />
    <Text style={normal}>3. Check that mesh policy allows discovery of the other machine’s services. Refresh Machines and verify its peer ID.</Text>
    <Text style={normal}>4. For delegated work, the remote owner chooses shared projects in Settings. Native pairing is optional and grants broader Paseo access.</Text>
  </View>;
}

export type MachineProps = PluginSurfaceProps & {
  peer: Peer; peers: Peer[]; caller: string;
  delegate: (target: { peerId: string; service: string; projectId: string; provider: string }) => void;
};

export function MachineCard(props: MachineProps & Relationships & { initialService?: string; details: boolean; expand: (open: boolean) => void }) {
  const { host, theme: { colors, fontSize }, peer, details, expand } = props;
  const [choice, choose] = useState(props.initialService ?? "");
  const advertised = peer.services.filter(item => item.type === "mcp").map(item => item.name);
  const services = [...new Set([...advertised, ...props.links.filter(l => l.peerId === peer.peerId).map(l => l.service)])];
  const primary = relationship(peer, props.links);
  const service = services.includes(choice) ? choice : primary?.service ?? (services.length === 1 ? services[0] : undefined);
  const link = props.links.find(r => r.peerId === peer.peerId && r.service === service);
  const trusted = link?.state === "trusted" && advertised.includes(link.service);
  const inspect = useRpc(workerRpc);
  const info = useQuery({
    queryKey: ["agentmesh", host.id, "machine", props.caller, peer.peerId, service, link?.requestId], enabled: details && trusted,
    queryFn: () => inspect({ peerId: peer.peerId, service: service! }), retry: false, gcTime: 0, refetchInterval: 10_000,
  });
  const worker = trusted && info.isSuccess && info.isFetchedAfterMount && !("denied" in info.data) ? info.data : undefined;
  const title = { color: colors.foreground, fontSize: fontSize?.lg ?? 16, fontWeight: "600" as const };
  const detail = { color: colors.foregroundMuted, fontSize: fontSize?.sm ?? 13 };
  const action = { color: colors.foreground, fontSize: fontSize?.base ?? 14, fontWeight: "600" as const };
  return <View style={{ gap: 12, backgroundColor: colors.surface1, padding: 18,
    borderColor: colors.border, borderWidth: 1, borderRadius: 18 }}>
    <Text style={{ ...detail, fontWeight: "600" }}>Machine inspector</Text>
    <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 8 }}>
      <Text selectable style={{ ...title, flexGrow: 1, flexShrink: 1, flexBasis: 130 }}>{machineName(peer)}</Text>
      <View style={{ paddingVertical: 5, paddingHorizontal: 10, borderRadius: 12, backgroundColor: colors.surface2 }}>
        <Text style={{ ...detail, color: info.data && "denied" in info.data ? colors.statusWarning : colors.foreground }}>
          {info.data && "denied" in info.data ? "Discovery only" : linkLabel(link)}
        </Text>
      </View>
    </View>
    <Text selectable style={detail}>{[peer.labels.os, peer.labels.arch, peer.labels.gpu,
      ...new Set(peer.services.map(item => item.type.toUpperCase()))].filter(Boolean).join(" · ")}</Text>
    <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
      {peer.services.map(({ type, name }) => <View key={type + ":" + name} style={{ maxWidth: "100%", paddingHorizontal: 10,
        paddingVertical: 6, borderRadius: 8, backgroundColor: colors.surface2 }}>
        <Text selectable style={{ ...detail, color: colors.foreground }}>{type}://{name}</Text>
      </View>)}
    </View>
    <Pressable accessibilityRole="button" accessibilityState={{ expanded: details }} onPress={() => expand(!details)}
      style={{ padding: 12, minHeight: 44, alignItems: "center", justifyContent: "center", borderRadius: 10,
        backgroundColor: details ? colors.surface2 : colors.accent }}>
      <Text style={{ ...action, color: details ? colors.foreground : colors.accentForeground ?? colors.surface0 }}>
        {details ? "Hide details" : "Services and access"}
      </Text>
    </Pressable>
    {details && <>
      {info.isSuccess && "denied" in info.data && <View style={{ borderLeftWidth: 3, borderColor: colors.statusWarning,
        paddingLeft: 10, gap: 5 }}>
        <Text style={{ ...action, color: colors.statusWarning }}>Access denied</Text>
        <Text style={detail}>Ask the host owner to check inspection policy for this caller. Project access and capacity are unverified.</Text>
      </View>}
      <Text selectable style={detail}>Peer ID · {peer.peerId}</Text>
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 10 }}>
        {Object.entries(peer.labels).map(([key, value]) => <Text key={key} selectable style={detail}>{key}={value}</Text>)}
      </View>
      {peer.services.some(item => item.type === "egress") &&
        <Text style={detail}>Egress destinations · discovery only. Access depends on mesh policy.</Text>}
      {services.length > 1 && <SettingsSelect label="Paseo service" value={service ?? ""} onValueChange={choose}
        options={[{ label: "Choose a service", value: "" }, ...options(services)]} />}
      {service && <TrustControls key={JSON.stringify([service, link?.requestId, link?.state, link?.phase])} {...props}
        local={props.caller} peerId={peer.peerId} service={service} link={link} advertised={advertised.includes(service)} />}
      {service && trusted && <>
        {info.isPending && <Text style={detail}>Checking shared projects…</Text>}
        {info.isError && <Text style={detail}>Inspection unavailable. Check the service and try again.</Text>}
        {worker && <CapabilityRequest key={"capability:" + service} {...props} service={service} worker={worker}
          refreshing={info.isFetching} refresh={() => void info.refetch()} />}
        <Pressable accessibilityRole="button" disabled={info.isFetching} onPress={() => void info.refetch()} style={{ minHeight: 44, justifyContent: "center" }}>
          <Text style={action}>{info.isFetching ? "Checking access…" : "Refresh access"}</Text>
        </Pressable>
      </>}
      <PairHostButton key={JSON.stringify([service, trusted])} host={host} theme={props.theme} peerId={peer.peerId}
        service={service ?? ""} trusted={trusted} canRequest={worker?.supportsNativePairing === true} />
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
  if (results?.excluded.some(row => row.peerId === peer.peerId &&
      ["FORBIDDEN", "UNAUTHORIZED", "Project unavailable"].includes(row.reason)))
    return <Text style={detail}>Access denied · review the project grant and refresh access.</Text>;
  const name = (id: string) => {
    const machine = peers.find(p => p.peerId === id);
    return machine ? machineName(machine) : id;
  };
  return <View style={{ gap: 10, borderTopWidth: 1, borderColor: colors.border, paddingTop: 12 }}>
    <Text selectable style={detail}>Caller · {caller}</Text>
    {!projects.length ? <Text style={text}>Discovery only · no shared projects. Ask the owner to review project access.</Text> :
      !providers.length ? <Text style={text}>No verified task provider. Check the worker configuration.</Text> : <>
        <Text style={{ ...text, fontWeight: "600" }}>Task requirements</Text>
        <SettingsSelect label="Shared project" value={projectId ?? ""} onValueChange={id => { select(id); show(false); }}
          options={[{ label: "Choose project", value: "" }, ...projects.map(p => ({ label: p.name, value: p.projectId }))]} />
        <SettingsSelect label="Provider" value={provider?.id ?? ""} onValueChange={id => { choose(id); show(false); }}
          options={[{ label: "Choose provider", value: "" }, ...options(providers.map(p => p.id))]} />
        {projectId && <Text selectable style={text}>
          {projects.find(p => p.projectId === projectId)?.name} · {provider?.id ?? "Choose provider"} · {provider?.freeSlots === undefined ? "Capacity unknown" : provider.freeSlots + (provider.freeSlots === 1 ? " free slot" : " free slots")}
        </Text>}
        {projectId && <>
          <Text style={detail}>Project shared with mesh-authorized callers. Execution requires worker admission and task approval.</Text>
          <Text style={detail}>{portable
            ? "Portable handoff · worker may export to this caller. This caller may store the copy. Restore requires fresh approval."
            : grant?.matched ? "Local handoff only · restore on this worker. Portable export and storage require matching portable grants."
              : "No verified handoff · approve matching project and repository rules on both machines before export, storage or restore."}</Text>
        </>}
        <Text style={detail}>Worker tools · {worker.placement?.tools?.join(", ") || "Unknown"}</Text>
        <TextInput accessibilityLabel="Required tools" value={required} placeholder="Required tools, separated by commas"
          placeholderTextColor={colors.foregroundMuted} onChangeText={value => { edit(value); show(false); }}
          style={{ ...text, padding: 10, borderColor: colors.border, borderRadius: 8, borderWidth: 1 }} />
        {!!Object.keys(peer.labels).length && <SettingsSelect label="Require verified label"
          value={label} onValueChange={key => { constrain(key); show(false); }}
          options={[{ value: "", label: "Any" }, ...Object.entries(peer.labels).map(([key,value]) => ({ value: key, label: key + "=" + value }))]} />}
        {projectId && provider && !request.success && <Text style={detail}>Check the tool names and selected label.</Text>}
        <Pressable accessibilityRole="button" disabled={!request.success || refreshing || matches.isFetching}
          onPress={() => compare ? void matches.refetch() : show(true)}>
          <Text style={{ ...text, color: request.success ? colors.accent : colors.foregroundMuted, fontWeight: "600" }}>
            {matches.isFetching ? "Checking machines…" : "Compare machines"}
          </Text>
        </Pressable>
        {compare && matches.isError && <Text style={detail}>Discovery unavailable. Refresh access and check the mesh.</Text>}
        {results && !results.workers.length && <Text style={text}>No eligible machines for this request.</Text>}
        {results?.excluded.map(item => <Text key={item.peerId} style={detail}>
          {name(item.peerId)} · {["FORBIDDEN","UNAUTHORIZED"].includes(item.reason) ? "Access denied" : item.reason}
        </Text>)}
        {results?.workers.filter(item => links.some(l => l.peerId === item.peerId && l.service === service && l.state === "trusted")).map(item => <View key={item.peerId} style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 8 }}>
          <Text style={{ ...text, flexGrow: 1 }}>Eligible · {name(item.peerId)} · {item.provider} · {item.freeSlots} free</Text>
          <Pressable accessibilityRole="button" onPress={async () => {
            const fresh = await matches.refetch();
            if (fresh.isSuccess && projectId && fresh.data.workers.some(w => w.peerId === item.peerId && w.provider === item.provider))
              delegate({ peerId: item.peerId, projectId, provider: item.provider, service });
            else refresh();
          }} style={{ backgroundColor: colors.accent, borderRadius: 8, padding: 10 }}>
            <Text style={{ ...text, color: colors.accentForeground ?? colors.surface0 }}>Plan a task</Text>
          </Pressable>
        </View>)}
      </>}
    {worker.supportsNativePairing && <Text style={detail}>Native pairing is optional and grants broader Paseo access.</Text>}
  </View>;
}
