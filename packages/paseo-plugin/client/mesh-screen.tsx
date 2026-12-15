import { useRpc, type PluginScreenProps } from "@getpaseo/plugin/client";
import { ScrollView } from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";
import { Text, View } from "react-native";
import { Tasks } from "./tasks";
import { PairHostButton } from "./pairing";
import { peersRpc, statusRpc } from "../shared/discovery";

export function MeshScreen(props: PluginScreenProps) {
  const { host, layout, theme } = props;
  const readPeers = useRpc(peersRpc);
  const { data, isError } = useQuery({
    queryKey: ["agentmesh", host.id, peersRpc.name],
    queryFn: () => readPeers({}),
    retry: false,
    gcTime: 0,
    refetchInterval: query => {
      const result = query.state.data;
      return result && !result.ready && result.error.code === "STARTING" ? 1000 : 10_000;
    },
  });
  const readStatus = useRpc(statusRpc);
  const { data: status } = useQuery({
    queryKey: ["agentmesh", host.id, statusRpc.name], queryFn: () => readStatus({}),
    enabled: data?.ready === true, retry: false, gcTime: 0, refetchInterval: 10_000,
  });
  const { colors, fontSize } = theme;
  const padding = layout.compact ? 16 : 24;
  const detail = { color: colors.foregroundMuted, fontSize: fontSize?.sm ?? 12 };
  const title = { color: colors.foreground, fontSize: fontSize?.base ?? 14, fontWeight: "600" as const };
  if (isError || !data?.ready) {
    const error = data && !data.ready ? data.error : undefined;
    const failed = isError || (error && error.code !== "STARTING");
    return (
      <View style={{ flex: 1, backgroundColor: colors.surface0, padding, gap: 8 }}>
        <Text accessibilityRole="header" style={{ ...title, color: failed ? colors.statusDanger : colors.foreground }}>
          {failed ? "Mesh unavailable" : "Discovering peers"}
        </Text>
        <Text style={detail}>{isError ? "Check the Paseo host connection."
          : error?.message ?? "Reading the latest mesh status…"}</Text>
        {!isError && error && failed && (
          <Text selectable style={detail}>
            {error.code}{error.status === undefined ? "" : ` · HTTP ${error.status}`}
          </Text>
        )}
      </View>
    );
  }
  return (
    <ScrollView style={{ flex: 1, backgroundColor: colors.surface0 }} contentContainerStyle={{ padding, gap: 12 }}>
      {status?.ready && status.zone && <>
        <Text style={detail}>Trust zone · {status.zone}</Text>
        {status.orgLocked && <Text style={detail}>Organization policy enforced</Text>}
        {status.providerCount !== undefined && <Text style={detail}>Visible providers · {status.providerCount}</Text>}
        {status.meshModelCount !== undefined && <Text style={detail}>Mesh models · {status.meshModelCount}</Text>}
      </>}
      {status?.ready && status.zoneError && <Text style={detail}>Gateway · {status.zoneError.message}</Text>}
      <Text style={detail} selectable>Local peer · {data.localPeerId}</Text>
      <Text accessibilityRole="header" style={{ ...title, fontSize: fontSize?.xl ?? 20 }}>
        Peers ({data.peers.length})
      </Text>
      {data.peers.length === 0 && <Text style={detail}>No peers are advertising services.</Text>}
      {data.peers.map(peer => (
        <View key={peer.peerId} style={{ gap: 10, backgroundColor: colors.surface1, padding: 16,
          borderColor: colors.border, borderWidth: 1, borderRadius: 12 }}>
          <Text selectable style={title}>{peer.peerId}</Text>
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
            {Object.entries(peer.labels).map(([key, value]) => (
              <Text key={key} style={{ ...detail, backgroundColor: colors.surface2,
                borderRadius: 6, paddingVertical: 4, paddingHorizontal: 8 }}>{key}={value}</Text>
            ))}
          </View>
          <View style={{ flexDirection: layout.compact ? "column" : "row", flexWrap: "wrap", gap: 8 }}>
            {peer.services.map(({ type, name }) => (
              <Text key={type + ":" + name} selectable style={{ color: colors.foreground, fontSize: fontSize?.code ?? 13, maxWidth: "100%" }}>
                {type}://{name}
              </Text>
            ))}
          </View>
          {peer.services.some(item => item.type === "egress") &&
            <Text style={detail}>Egress destinations · discovery only. Access depends on mesh policy.</Text>}
          {peer.services.filter(item => item.type === "mcp").map(item =>
            <PairHostButton key={host.id + ":" + item.name} theme={theme} host={host} peerId={peer.peerId} service={item.name} />)}
        </View>
      ))}
      <Tasks {...props} />
    </ScrollView>
  );
}
