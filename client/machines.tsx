import { useState } from "react";
import { Pressable, Text, View } from "react-native";
import { useRpc, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import { SettingsSelect } from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";
import { type Peer, workerRpc } from "../shared/discovery";
import { PairHostButton } from "./pairing";
import { options } from "./choices";
import { Diagnostics } from "./settings";

export function machineName(peer: Peer) {
  return peer.labels.hostname || peer.labels.name || peer.peerId;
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

export function MachineCard(props: PluginSurfaceProps & {
  peer: Peer; delegate: (service: string) => void;
}) {
  const { host, theme: { colors }, peer } = props;
  const [details, expand] = useState(false);
  const [choice, choose] = useState("");
  const services = peer.services.filter(item => item.type === "mcp").map(item => item.name);
  const service = services.includes(choice) ? choice : services.length === 1 ? services[0] : undefined;
  const inspect = useRpc(workerRpc);
  const info = useQuery({
    queryKey: ["agentmesh", host.id, "worker", peer.peerId, service], enabled: details && !!service,
    queryFn: () => inspect({ peerId: peer.peerId, service: service! }), retry: false, gcTime: 0,
  });
  const title = { color: colors.foreground, fontSize: 16, fontWeight: "600" as const };
  const detail = { color: colors.foregroundMuted, fontSize: 13 };
  const action = { color: colors.foreground, fontSize: 14, fontWeight: "600" as const };
  return <View style={{ gap: 10, backgroundColor: colors.surface1, padding: 16,
    borderColor: colors.border, borderWidth: 1, borderRadius: 12 }}>
    <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 8 }}>
      <Text selectable style={{ ...title, flexGrow: 1 }}>{machineName(peer)}</Text>
      <Text style={{ ...detail, color: colors.statusSuccess }}>Discovered</Text>
    </View>
    <Text selectable style={detail}>{[peer.labels.os, peer.labels.arch, peer.labels.gpu,
      ...new Set(peer.services.map(item => item.type.toUpperCase()))].filter(Boolean).join(" · ")}</Text>
    {machineName(peer) !== peer.peerId && <Text selectable style={detail}>Peer ID · {peer.peerId}</Text>}
    <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 16 }}>
      {service && <Pressable accessibilityRole="button" onPress={() => props.delegate(service)} style={{ padding: 10, backgroundColor: colors.accent, borderRadius: 8 }}>
        <Text style={{ ...action, color: colors.accentForeground ?? colors.surface0 }}>Plan a task</Text>
      </Pressable>}
      <Pressable accessibilityRole="button" onPress={() => expand(!details)} style={{ paddingVertical: 10 }}>
        <Text style={action}>{details ? "Hide details" : "Services and access"}</Text>
      </Pressable>
    </View>
    {details && <>
      {Object.entries(peer.labels).map(([key, value]) => <Text key={key} selectable style={detail}>{key}={value}</Text>)}
      {peer.services.map(({ type, name }) => <Text key={type + name} selectable style={detail}>{type}://{name}</Text>)}
      {peer.services.some(item => item.type === "egress") &&
        <Text style={detail}>Egress destinations · discovery only. Access depends on mesh policy.</Text>}
      {services.length > 1 && <SettingsSelect label="Paseo service" value={service ?? ""} onValueChange={choose}
        options={[{ label: "Choose a service", value: "" }, ...options(services)]} />}
      {service && <>
        {info.isPending && <Text style={detail}>Checking shared projects…</Text>}
        {info.isError && <Text style={detail}>Could not verify shared projects. Check the service and mesh policy.</Text>}
        {info.isSuccess && <>
          <Text style={detail}>Shared projects · {info.data.allowlistedProjects.map(p => p.name).join(", ") || "None"}</Text>
          <Text style={detail}>Providers · {info.data.placement?.providers.map(p => p.id).join(", ") || "Host default"}</Text>
          <Text style={detail}>{info.data.supportsNativePairing ? "Native pairing grants broader Paseo access. It is optional for tasks."
            : "Native pairing is off on this machine."}</Text>
        </>}
        <PairHostButton key={service} host={host} theme={props.theme} peerId={peer.peerId} service={service} />
      </>}
    </>}
  </View>;
}
