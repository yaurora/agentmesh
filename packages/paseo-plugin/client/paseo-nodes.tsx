import { Text, View } from "react-native";
import { useRpc, type PluginScreenProps } from "@getpaseo/plugin/client";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { paseoHostLimit } from "../shared/machines";
import {
  mergeClientPaseoNodes,
  paseoNodesRpc,
  sanitizeClientPaseoHostName,
  type PaseoNodeCapabilities,
  type PaseoNodeEntry,
  type PaseoNodeStatus,
} from "../shared/paseo-nodes";
import { readAppCapabilities, useAppNodes } from "./app-nodes";
import { PulseButton, StatusPill, type Theme, type Tone } from "./pulse";

const nodeStatus: Record<PaseoNodeStatus, { label: string; tone: Tone }> = {
  online: { label: "Online", tone: "success" },
  offline: { label: "Unreachable", tone: "neutral" },
  connecting: { label: "Connecting", tone: "neutral" },
  disabled: { label: "Disabled", tone: "neutral" },
  error: { label: "Connection error", tone: "danger" },
};

function statusBadge(node: PaseoNodeEntry): { label: string; tone: Tone } {
  if (node.linkKind === "daemon-linked" && !node.enabled && node.status === "online") {
    return nodeStatus.disabled;
  }
  return nodeStatus[node.status];
}

function NodeCapabilities({
  capabilities,
  theme,
}: {
  capabilities: PaseoNodeCapabilities;
  theme: Theme;
}) {
  const { colors, fontSize } = theme;
  const sm = fontSize?.sm ?? 12;
  const detail = { color: colors.foregroundMuted, fontSize: sm };
  const chipText = { color: colors.foreground, fontSize: Math.max(10, sm - 1), fontWeight: "600" as const };
  const platform = [capabilities.os, capabilities.arch].filter(Boolean).join("/");
  const readyProviders = capabilities.providers.filter(provider => provider.ready);

  return <View style={{ gap: 6 }}>
    {platform ? <Text style={detail}>{platform}</Text> : null}
    {capabilities.error ? (
      <Text style={detail}>{capabilities.error}</Text>
    ) : readyProviders.length > 0 ? (
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
        {readyProviders.map(provider => {
          const count = provider.models.length;
          return <View key={provider.id} style={{
            paddingHorizontal: 8,
            paddingVertical: 3,
            borderRadius: 999,
            backgroundColor: colors.surface1,
            borderWidth: 1,
            borderColor: colors.border,
          }}>
            <Text style={chipText}>
              {provider.id} ({count} {count === 1 ? "model" : "models"})
            </Text>
          </View>;
        })}
      </View>
    ) : (
      <Text style={detail}>No ready providers</Text>
    )}
    {!capabilities.error && <Text style={detail}>
      {capabilities.projectCount} {capabilities.projectCount === 1 ? "project" : "projects"}
    </Text>}
  </View>;
}

function AppCapabilities({ hostId, serverId, theme }: { hostId: string; serverId: string; theme: Theme }) {
  const query = useQuery({
    queryKey: ["agentmesh", hostId, "app-capabilities", serverId],
    queryFn: ({ signal }) => readAppCapabilities(serverId, signal),
    retry: false,
    gcTime: 0,
    refetchInterval: 10_000,
  });
  if (query.isError || query.isPaused || !query.data) {
    return <Text style={{ color: theme.colors.foregroundMuted, fontSize: theme.fontSize?.sm ?? 12 }}>
      {query.isError || query.isPaused ? "Capabilities unavailable" : "Reading capabilities…"}
    </Text>;
  }
  return <NodeCapabilities capabilities={query.data} theme={theme} />;
}

function remoteKey(node: PaseoNodeEntry, index: number): string {
  return node.serverId ?? node.registrationId ?? node.hostId ?? `${node.linkKind}-${node.name}-${index}`;
}

export function PaseoNodesView({
  host,
  theme,
  layout,
}: Pick<PluginScreenProps, "host" | "theme" | "layout">) {
  const read = useRpc(paseoNodesRpc);
  const client = useQueryClient();
  const query = useQuery({
    queryKey: ["agentmesh", host.id, paseoNodesRpc.name],
    queryFn: () => read({ includeCapabilities: true }),
    retry: false,
    gcTime: 0,
    refetchInterval: 10_000,
  });
  const unavailable = query.isError || query.isPaused;
  const snapshot = unavailable ? undefined : query.data;
  const appNodes = useAppNodes();
  const onlineAppNames = new Map(
    appNodes
      .filter(node => node.serverId !== null && node.status === "online" && node.enabled)
      .map(node => [node.serverId, node.name]),
  );
  const merged = snapshot
    ? mergeClientPaseoNodes({
        self: { ...snapshot.self, hostId: host.id },
        daemonHosts: snapshot.nodes.filter(node => node.linkKind !== "self"),
        appHosts: appNodes,
      })
    : [];
  const selfEntry = merged[0];
  // Keep every selected daemon route within the existing host limit.
  const appLimit = Math.max(0, paseoHostLimit - merged.filter(node => node.linkKind === "daemon-linked").length);
  let appCount = 0;
  const remoteNodes = merged.slice(1).filter(node => node.linkKind !== "app-only" || ++appCount <= appLimit);
  const onlineCount = 1 + remoteNodes.filter(node => node.status === "online" && node.enabled).length;
  const source = sanitizeClientPaseoHostName(host.label, "Selected Paseo daemon");

  const { colors, fontSize } = theme;
  const detail = { color: colors.foregroundMuted, fontSize: fontSize?.sm ?? 12 };
  const text = { color: colors.foreground, fontSize: fontSize?.base ?? 14 };
  const row = { flexDirection: "row" as const, alignItems: "center" as const, flexWrap: "wrap" as const, gap: 8 };
  const nodeCard = {
    backgroundColor: colors.surface2,
    borderColor: colors.border,
    borderWidth: 1,
    borderRadius: 10,
    padding: 12,
    gap: 6,
  };

  return <View style={{
    backgroundColor: colors.surface1,
    borderColor: colors.border,
    borderWidth: 1,
    borderRadius: 12,
    padding: layout.compact ? 12 : 14,
    gap: 10,
  }}>
    <View style={{ ...row, justifyContent: "space-between" }}>
      <View style={row}>
        <Text accessibilityRole="header" style={{ ...text, fontWeight: "600" }}>Paseo hosts</Text>
        {snapshot && (
          <StatusPill
            theme={theme}
            dot
            tone={onlineCount > 0 ? "success" : "neutral"}
            label={`${onlineCount} online`}
          />
        )}
      </View>
      <PulseButton
        theme={theme}
        compact
        label="Refresh hosts"
        disabled={query.isFetching}
        onPress={() => {
          void query.refetch();
          void client.refetchQueries({ queryKey: ["agentmesh", host.id, "app-capabilities"], type: "active" });
        }}
      />
    </View>

    {unavailable && (
      <Text style={detail}>Paseo host status unknown. Refresh to check again.</Text>
    )}
    {!unavailable && !snapshot && (
      <Text style={detail}>Reading Paseo hosts…</Text>
    )}
    {snapshot && selfEntry && <>
      <Text style={detail}>
        {source} · Checked {new Date(snapshot.observedAt).toLocaleString()}
      </Text>
      {snapshot.total !== undefined && snapshot.total > paseoHostLimit && (
        <Text style={detail}>
          Showing the first {paseoHostLimit} of {snapshot.total} saved hosts.
        </Text>
      )}
      {appCount > appLimit && (
        <Text style={detail}>Showing {appLimit} of {appCount} additional app hosts.</Text>
      )}

      <View style={nodeCard}>
        <View style={{ ...row, justifyContent: "space-between" }}>
          <Text style={{ ...text, fontWeight: "600", flexGrow: 1, flexShrink: 1 }} numberOfLines={2}>
            {selfEntry.name}
          </Text>
          <View style={row}>
            <StatusPill theme={theme} tone="accent" label="This machine" />
            <StatusPill theme={theme} dot tone="success" label="Online" />
          </View>
        </View>
        {selfEntry.capabilities && (
          <NodeCapabilities capabilities={selfEntry.capabilities} theme={theme} />
        )}
      </View>

      {remoteNodes.length === 0 ? (
        <Text style={detail}>No Paseo hosts saved on this daemon.</Text>
      ) : (
        <View style={{
          flexDirection: layout.compact ? "column" : "row",
          flexWrap: "wrap",
          gap: 8,
        }}>
          {remoteNodes.map((node, index) => {
            const daemonRouteUnavailable =
              node.linkKind === "daemon-linked" && (node.status !== "online" || !node.enabled);
            const appName = onlineAppNames.get(node.serverId);
            const appOnly = node.linkKind === "app-only";
            const appOnline = appOnly && node.status === "online" && node.enabled;
            return (
              <View
                key={remoteKey(node, index)}
                style={{
                  ...nodeCard,
                  ...(layout.compact ? {} : { flexGrow: 1, flexBasis: 280, minWidth: 0 }),
                }}
              >
                <View style={{ ...row, justifyContent: "space-between" }}>
                  <Text style={{ ...text, fontWeight: "600", flexGrow: 1, flexShrink: 1 }} numberOfLines={2}>
                    {node.name}
                  </Text>
                  <View style={row}>
                    <StatusPill theme={theme} dot {...statusBadge(node)} />
                    <StatusPill
                      theme={theme}
                      tone={node.linkKind === "daemon-linked" ? "accent" : "neutral"}
                      label={appOnly ? (appOnline ? "App connected" : "App host") : "Daemon linked"}
                    />
                  </View>
                </View>
                {!appOnly && !daemonRouteUnavailable && appName && appName !== node.name && (
                  <Text style={detail}>In Paseo · {appName}</Text>
                )}
                {node.capabilities && (
                  <NodeCapabilities capabilities={node.capabilities} theme={theme} />
                )}
                {appOnline && node.serverId && (
                  <AppCapabilities hostId={host.id} serverId={node.serverId} theme={theme} />
                )}
                {daemonRouteUnavailable && appName && (
                  <Text style={detail}>App connected · Background route unavailable</Text>
                )}
                {appOnly && (
                  <Text style={detail}>App only · No background connection from this daemon</Text>
                )}
              </View>
            );
          })}
        </View>
      )}
    </>}
  </View>;
}
