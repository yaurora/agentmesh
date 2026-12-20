import { useRpc, type PluginScreenProps } from "@getpaseo/plugin/client";
import { useQuery } from "@tanstack/react-query";
import { Text, View } from "react-native";
import { paseoDisplayName, paseoHostsRpc } from "../shared/machines";
import { PulseButton, StatusPill } from "./pulse";

const hostStatus = {
  online: { label: "Online", tone: "success" },
  offline: { label: "Unreachable", tone: "neutral" },
  connecting: { label: "Connecting", tone: "neutral" },
  disabled: { label: "Disabled", tone: "neutral" },
  error: { label: "Connection error", tone: "danger" },
} as const;

export function PaseoHosts({ host, theme }: Pick<PluginScreenProps, "host" | "theme">) {
  const read = useRpc(paseoHostsRpc);
  const directory = useQuery({
    queryKey: ["agentmesh", host.id, paseoHostsRpc.name],
    queryFn: () => read({}), retry: false, gcTime: 0, refetchInterval: 10_000,
  });
  const { colors, fontSize } = theme;
  const detail = { color: colors.foregroundMuted, fontSize: fontSize?.sm ?? 12 };
  const text = { color: colors.foreground, fontSize: fontSize?.base ?? 14 };
  const row = { flexDirection: "row" as const, alignItems: "center" as const, gap: 8 };
  const unavailable = directory.isError || directory.isPaused;
  const snapshot = unavailable ? undefined : directory.data;
  const source = paseoDisplayName(host.label, "Selected Paseo daemon");
  return <View style={{ backgroundColor: colors.surface1, borderColor: colors.border, borderWidth: 1,
    borderRadius: 12, padding: 14, gap: 10 }}>
    <View style={{ ...row, flexWrap: "wrap", justifyContent: "space-between" }}>
      <Text accessibilityRole="header" style={{ ...text, fontWeight: "600" }}>Paseo hosts</Text>
      <PulseButton theme={theme} compact label="Refresh hosts" disabled={directory.isFetching}
        onPress={() => void directory.refetch()} />
    </View>
    <Text style={detail}>Connections saved on the selected Paseo daemon. Online status alone does not grant Mesh access.</Text>
    {unavailable && <Text style={detail}>Paseo host status unknown. Refresh to check again.</Text>}
    {!unavailable && !snapshot && <Text style={detail}>Reading Paseo hosts…</Text>}
    {snapshot && <>
      <Text style={detail}>{source} · Checked {new Date(snapshot.observedAt).toLocaleString()}</Text>
      {snapshot.total > snapshot.hosts.length &&
        <Text style={detail}>Showing the first {snapshot.hosts.length} of {snapshot.total} saved hosts.</Text>}
      {!snapshot.hosts.length && <Text style={detail}>No Paseo hosts saved on this daemon.</Text>}
      {snapshot.hosts.map(item => <View key={item.key} style={{ ...row, flexWrap: "wrap" }}>
        <Text style={{ ...text, flexGrow: 1, flexShrink: 1 }} numberOfLines={2}>{item.name}</Text>
        <StatusPill theme={theme} dot {...hostStatus[item.status]} />
      </View>)}
    </>}
  </View>;
}
