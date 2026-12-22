import { useState } from "react";
import { Pressable, Text, View } from "react-native";
import { Icon } from "@getpaseo/plugin/client/ui";
import { useRpc, type PluginScreenProps } from "@getpaseo/plugin/client";
import { useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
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
import { MachineNetwork, pageSize } from "./machine-map";
import { RenameMachine, usePaseoNames } from "./names";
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

type Names = ReturnType<typeof usePaseoNames>;
function displayName(node: PaseoNodeEntry, names: Names) {
  return node.serverId ? names.aliases.get(node.serverId) ?? node.name : node.name;
}

function MachineDetails({ node, theme, names }: { node: PaseoNodeEntry; theme: Theme; names: Names }) {
  const [open, expand] = useState("");
  const { colors, fontSize } = theme;
  const title = { color: colors.foreground, fontSize: fontSize?.base ?? 14, fontWeight: "600" as const };
  const detail = { color: colors.foregroundMuted, fontSize: fontSize?.sm ?? 12 };
  const row = { flexDirection: "row" as const, alignItems: "center" as const, gap: 8 };
  const ready = node.status === "online" && node.enabled;
  const info = ready ? node.capabilities : undefined;
  const providers = info?.providers.filter(p => p.ready) ?? [];
  return <View style={{ backgroundColor: colors.surface2, borderRadius: 14, padding: 16, gap: 12 }}>
    <View style={row}>
      <Text accessibilityRole="header" style={{ ...title, flex: 1 }}>{displayName(node, names)}</Text>
      <StatusPill theme={theme} dot {...statusBadge(node)} />
    </View>
    {(!node.serverId || !names.aliases.has(node.serverId)) &&
      <Text selectable style={detail}>{node.serverId ?? "Server ID unavailable"}</Text>}
    {node.serverId && <RenameMachine machineId={node.serverId} reported={node.name} theme={theme} preferences={names} />}
    <Text style={detail}>{node.linkKind === "self" ? "Selected Paseo host" :
      node.linkKind === "app-only" ? "App only · No background route" : "Saved on the selected daemon"}</Text>
    {ready && (info && !info.error ? <>
      <Text style={detail}>{[info.os, info.arch, info.projectCount + (info.projectCount === 1 ? " project" : " projects")].filter(Boolean).join(" · ")}</Text>
      <Text style={title}>{providers.length ? "Providers" : "No ready providers"}</Text>
      {providers.map(p => <View key={p.id} style={{ borderTopWidth: 1, borderColor: colors.border, gap: 6 }}>
        <Pressable accessibilityRole="button" accessibilityLabel={"Inspect provider · " + p.id}
          accessibilityState={{ expanded: open === p.id }} onPress={() => expand(open === p.id ? "" : p.id)}
          style={{ ...row, minHeight: 44 }}>
          <Text style={{ ...title, flex: 1 }}>{p.id}</Text>
          <Text style={detail}>{p.models.length} {p.models.length === 1 ? "model" : "models"}</Text>
          <Icon name={open === p.id ? "ChevronUp" : "ChevronDown"} size={16} color={colors.foregroundMuted} />
        </Pressable>
        {open === p.id && <>
          {p.defaultModel && <Text selectable style={detail}>Default · {p.defaultModel}</Text>}
          {!!p.modes.length && <Text selectable style={detail}>Modes · {p.modes.join(", ")}</Text>}
          <Text selectable style={detail}>{p.models.join(" · ") || "No selectable models reported"}</Text>
        </>}
      </View>)}
    </> : <Text style={detail}>{info?.error ?? "Reading capabilities…"}</Text>)}
    <Text style={detail}>Host visibility grants no repository or execution access.</Text>
  </View>;
}

function PaseoMap({ theme, nodes, compact, selected, inspect, names }: {
  names: Names;
  theme: Theme; nodes: PaseoNodeEntry[]; compact: boolean; selected: string; inspect: (id: string) => void;
}) {
  const [width, resize] = useState(0);
  const side = !compact && width >= 820;
  const self = nodes[0]!;
  const peers = nodes.slice(1).filter(n => n.serverId !== null);
  const index = peers.findIndex(n => n.serverId === selected);
  const node = peers[index] ?? self;
  const start = Math.floor(Math.max(0, index) / pageSize) * pageSize;
  return <View onLayout={event => resize(event.nativeEvent.layout.width)}
    style={{ flexDirection: side ? "row" : "column", gap: 12 }}>
    <View style={{ ...(side && { flex: 2 }), gap: 8 }}>
      <MachineNetwork native theme={theme} label={displayName(self, names)} selected={selected} inspect={inspect}
        points={peers.slice(start, start + pageSize).map(n => {
          const active = n.status === "online" && n.enabled;
          const app = n.linkKind === "app-only";
          return { id: n.serverId!, name: displayName(n, names), icon: "Server", tone: statusBadge(n).tone,
            caption: active ? app ? "Via app" : "Via daemon" : statusBadge(n).label,
            edge: active ? app ? "dotted" : "solid" : undefined };
        })} />
      {peers.length > pageSize && <View style={{ flexDirection: "row", justifyContent: "space-between" }}>
        <PulseButton theme={theme} compact label="Previous machines" disabled={!start}
          onPress={() => inspect(peers[start - pageSize]!.serverId!)} />
        <PulseButton theme={theme} compact label="Next machines" disabled={start + pageSize >= peers.length}
          onPress={() => inspect(peers[start + pageSize]!.serverId!)} />
      </View>}
    </View>
    <View style={side ? { flex: 1 } : undefined}>
      {selected && index < 0
        ? <Text style={{ color: theme.colors.foregroundMuted, fontSize: theme.fontSize?.sm ?? 12 }}>Host no longer listed. Select another machine.</Text>
        : <MachineDetails key={node.serverId} theme={theme} node={node} names={names} />}
    </View>
  </View>;
}

function remoteKey(node: PaseoNodeEntry, index: number): string {
  return node.serverId ?? node.registrationId ?? node.hostId ?? `${node.linkKind}-${node.name}-${index}`;
}

export function PaseoNodesView({
  host,
  theme,
  layout,
  map,
  inspect,
  selected = "",
}: Pick<PluginScreenProps, "host" | "theme" | "layout"> & {
  map?: boolean; inspect?: (id: string) => void; selected?: string;
}) {
  const read = useRpc(paseoNodesRpc);
  const names = usePaseoNames();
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
  const routes = merged.slice(1).filter(node => node.linkKind !== "app-only" || ++appCount <= appLimit);
  // Cards and the inspector share the same probe and expire together on disconnect.
  const appIds = routes.flatMap(n => n.linkKind === "app-only" && n.enabled && n.status === "online" && n.serverId ? [n.serverId] : []);
  const probes = useQueries({ queries: appIds.map(serverId => ({
    queryKey: ["agentmesh", host.id, "app-capabilities", serverId],
    queryFn: ({ signal }: { signal: AbortSignal }) => readAppCapabilities(serverId, signal),
    retry: false, gcTime: 0, refetchInterval: 10_000,
  })) });
  const byId = new Map(appIds.map((id, index) => [id, probes[index]!]));
  const remoteNodes = routes.map(node => {
    const probe = node.serverId && byId.get(node.serverId);
    if (!probe) return node;
    if (probe.isError || probe.isPaused) return { ...node, capabilities: {
      error: "Capabilities unavailable", providers: [], projectCount: 0, observedAt: 0,
    } };
    return { ...node, capabilities: probe.data };
  });
  const onlineCount = 1 + remoteNodes.filter(node => node.status === "online" && node.enabled).length;
  const source = sanitizeClientPaseoHostName(host.label, "Selected Paseo daemon");

  const { colors, fontSize } = theme;
  const detail = { color: colors.foregroundMuted, fontSize: fontSize?.sm ?? 12 };
  const text = { color: colors.foreground, fontSize: fontSize?.base ?? 14 };
  const row = { flexDirection: "row" as const, alignItems: "center" as const, flexWrap: "wrap" as const, gap: 8 };
  function inspectAction(node: PaseoNodeEntry) {
    if (!inspect || !node.serverId || map) return null;
    const id = node.linkKind === "self" ? "" : node.serverId;
    return <Pressable accessibilityRole="button" accessibilityLabel={"View machine · " + displayName(node, names)}
      style={{ ...row, minHeight: 44, alignSelf: "flex-start" }} onPress={() => inspect(id)}>
      <Text style={{ ...detail, color: colors.foreground, fontWeight: "600" }}>View machine</Text>
      <Icon name="ArrowUpRight" size={14} color={colors.accent} />
    </Pressable>;
  }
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
        <Text accessibilityRole="header" style={{ ...text, fontWeight: "600", fontSize: fontSize?.xl ?? 20 }}>{map ? "Machines" : "Paseo hosts"}</Text>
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

      {map && inspect && <PaseoMap names={names} theme={theme} nodes={[selfEntry, ...remoteNodes]}
        selected={selected} inspect={inspect} compact={layout.compact} />}
      <View style={nodeCard}>
        <View style={{ ...row, justifyContent: "space-between" }}>
          <Text style={{ ...text, fontWeight: "600", flexGrow: 1, flexShrink: 1 }} numberOfLines={2}>
            {displayName(selfEntry, names)}
          </Text>
          <View style={row}>
            <StatusPill theme={theme} tone="accent" label="This machine" />
            <StatusPill theme={theme} dot tone="success" label="Online" />
          </View>
        </View>
        {selfEntry.capabilities && (
          <NodeCapabilities capabilities={selfEntry.capabilities} theme={theme} />
        )}
        {inspectAction(selfEntry)}
      </View>

      {remoteNodes.length === 0 ? (
        <Text style={detail}>No Paseo hosts saved on this daemon.</Text>
      ) : (
        <View style={{
          flexDirection: layout.compact ? "column" : "row",
          flexWrap: layout.compact ? "nowrap" : "wrap",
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
                    {displayName(node, names)}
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
                {appOnline && node.serverId && !node.capabilities && <Text style={detail}>Reading capabilities…</Text>}
                {daemonRouteUnavailable && appName && (
                  <Text style={detail}>App connected · Background route unavailable</Text>
                )}
                {appOnly && (
                  <Text style={detail}>App only · No background connection from this daemon</Text>
                )}
                {inspectAction(node)}
              </View>
            );
          })}
        </View>
      )}
    </>}
  </View>;
}
