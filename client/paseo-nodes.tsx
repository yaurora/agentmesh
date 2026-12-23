import { useState } from "react";
import { Pressable, Text, View } from "react-native";
import { Icon, TextInput } from "@getpaseo/plugin/client/ui";
import { useRpc, type PluginScreenProps } from "@getpaseo/plugin/client";
import { useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  analyzeClientMeshTopology,
  mergeClientPaseoNodes,
  nodeTagSchema,
  nodeTagsRpc,
  paseoHostLimit,
  paseoNodesRpc,
  sanitizeClientPaseoHostName,
  type PaseoDirectoryObservation,
  type PaseoNodeCapabilities,
  type PaseoNodeEntry,
  type PaseoNodeLinkKind,
  type PaseoNodeStatus,
} from "../shared/paseo-nodes";
import { readAppHostSnapshot, useAppNodes } from "./app-nodes";
import { RenameMachine, usePaseoNames } from "./names";
import { PulseButton, StatusPill, type Theme, type Tone } from "./pulse";
import { ReposSection } from "./repos";
import { TopologyView } from "./topology-view";

const nodeStatus: Record<PaseoNodeStatus, { label: string; tone: Tone }> = {
  online: { label: "Online", tone: "success" },
  offline: { label: "Unreachable", tone: "danger" },
  connecting: { label: "Connecting", tone: "warning" },
  disabled: { label: "Disabled", tone: "neutral" },
  error: { label: "Connection error", tone: "danger" },
};

const linkBadges: Record<PaseoNodeLinkKind, { label: string; tone: Tone }> = {
  self: { label: "This host", tone: "accent" },
  "daemon-linked": { label: "Daemon linked", tone: "accent" },
  "peer-observed": { label: "Peer observed", tone: "warning" },
  "app-only": { label: "App only", tone: "warning" },
};

function statusBadge(node: PaseoNodeEntry): { label: string; tone: Tone } {
  if ((node.linkKind === "daemon-linked" || node.linkKind === "peer-observed") && !node.enabled && node.status === "online") {
    return nodeStatus.disabled;
  }
  return nodeStatus[node.status];
}

function NodeCapabilities({ capabilities, theme }: { capabilities: PaseoNodeCapabilities; theme: Theme }) {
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
    {!capabilities.error && (
      <Text style={detail}>
        {capabilities.projectCount} {capabilities.projectCount === 1 ? "project" : "projects"}
      </Text>
    )}
  </View>;
}

type Names = ReturnType<typeof usePaseoNames>;

function displayName(node: PaseoNodeEntry, names: Names): string {
  return node.serverId ? names.aliases.get(node.serverId) ?? node.name : node.name;
}

function MachineDetails({
  node,
  theme,
  names,
  onSaveTags,
}: {
  node: PaseoNodeEntry;
  theme: Theme;
  names: Names;
  onSaveTags: (serverId: string, tags: string[]) => Promise<void>;
}) {
  const [open, expand] = useState("");
  const [tagDraft, setTagDraft] = useState((node.tags ?? []).join(", "));
  const [tagError, setTagError] = useState("");
  const { colors, fontSize } = theme;
  const title = { color: colors.foreground, fontSize: fontSize?.base ?? 14, fontWeight: "600" as const };
  const detail = { color: colors.foregroundMuted, fontSize: fontSize?.sm ?? 12 };
  const row = { flexDirection: "row" as const, flexWrap: "wrap" as const, alignItems: "center" as const, gap: 8 };
  const ready = node.status === "online" && node.enabled;
  const info = ready ? node.capabilities : undefined;
  const providers = info?.providers.filter(p => p.ready) ?? [];

  async function saveTags() {
    if (!node.serverId) return;
    const raw = tagDraft.split(",").map(s => s.trim()).filter(Boolean);
    const invalid = raw.find(tag => !nodeTagSchema.safeParse(tag).success);
    if (invalid || raw.length > 12) {
      setTagError("Use up to 12 tags matching [A-Za-z0-9_.:-] (max 32 chars each).");
      return;
    }
    setTagError("");
    await onSaveTags(node.serverId, raw);
  }

  return <View style={{
    backgroundColor: colors.surface2,
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: 12,
    padding: 14,
    gap: 10,
  }}>
    <View style={row}>
      <Text accessibilityRole="header" style={{ ...title, flexGrow: 1, flexShrink: 1 }}>{displayName(node, names)}</Text>
      <StatusPill theme={theme} dot {...statusBadge(node)} />
      <StatusPill theme={theme} {...linkBadges[node.linkKind]} />
    </View>
    <Text selectable style={detail}>{node.serverId ?? "Server ID unavailable"}</Text>
    {node.routeKind && node.routeKind !== "unknown" && (
      <Text style={detail}>Route · {node.routeKind}</Text>
    )}
    {node.linkKind === "app-only" && (
      <Text style={detail}>Visible only while the Paseo app is open. No background link from this daemon.</Text>
    )}
    {node.linkKind === "peer-observed" && (
      <Text style={detail}>Reported by another daemon. Not directly linked from this daemon.</Text>
    )}
    {node.serverId && <RenameMachine machineId={node.serverId} reported={node.name} theme={theme} preferences={names} />}
    {node.serverId && (
      <View style={{ gap: 6 }}>
        <Text style={detail}>Routing tags (e.g. linux, always-on, windows, macos)</Text>
        <TextInput
          accessibilityLabel={`Routing tags for ${displayName(node, names)}`}
          placeholder="linux, docker, always-on"
          value={tagDraft}
          onChangeText={setTagDraft}
          style={{
            color: colors.foreground,
            fontSize: fontSize?.sm ?? 12,
            padding: 10,
            backgroundColor: colors.surface1,
            borderRadius: 8,
            borderWidth: 1,
            borderColor: colors.border,
          }}
        />
        {tagError ? <Text style={{ ...detail, color: colors.statusDanger }}>{tagError}</Text> : null}
        <PulseButton theme={theme} compact label="Save tags" onPress={() => void saveTags()} />
      </View>
    )}
    {ready && (info && !info.error ? <>
      <Text style={detail}>
        {[info.os, info.arch, info.projectCount + (info.projectCount === 1 ? " project" : " projects")].filter(Boolean).join(" · ")}
      </Text>
      <Text style={title}>{providers.length ? "Providers" : "No ready providers"}</Text>
      {providers.map(p => (
        <View key={p.id} style={{ borderTopWidth: 1, borderColor: colors.border, gap: 6 }}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={"Inspect provider · " + p.id}
            accessibilityState={{ expanded: open === p.id }}
            onPress={() => expand(open === p.id ? "" : p.id)}
            style={{ ...row, minHeight: 44 }}
          >
            <Text style={{ ...title, flexGrow: 1, flexShrink: 1 }}>{p.id}</Text>
            <Text style={detail}>{p.models.length} {p.models.length === 1 ? "model" : "models"}</Text>
            <Icon name={open === p.id ? "ChevronUp" : "ChevronDown"} size={16} color={colors.foregroundMuted} />
          </Pressable>
          {open === p.id && <>
            {p.defaultModel && <Text selectable style={detail}>Default · {p.defaultModel}</Text>}
            {!!p.modes.length && <Text selectable style={detail}>Modes · {p.modes.join(", ")}</Text>}
            <Text selectable style={detail}>{p.models.join(" · ") || "No selectable models reported"}</Text>
          </>}
        </View>
      ))}
    </> : <Text style={detail}>{info?.error ?? "Reading capabilities…"}</Text>)}
  </View>;
}

export function PaseoNodesView({
  host,
  layout,
  theme,
}: Pick<PluginScreenProps, "host" | "layout" | "theme">) {
  const names = usePaseoNames();
  const read = useRpc(paseoNodesRpc);
  const saveTagsRpc = useRpc(nodeTagsRpc);
  const queryClient = useQueryClient();
  const appHosts = useAppNodes();
  const [selectedId, select] = useState("");

  const query = useQuery({
    queryKey: ["agentmesh", host.id, paseoNodesRpc.name],
    queryFn: () => read({ includeCapabilities: true }),
    retry: false,
    gcTime: 0,
    refetchInterval: 15_000,
  });

  const unavailable = query.isError || query.isPaused;
  const snapshot = unavailable ? undefined : query.data;
  const daemonNodes = snapshot?.nodes ?? [];
  const daemonIds = new Set(
    daemonNodes
      .filter(n => n.linkKind === "self" || n.linkKind === "daemon-linked")
      .map(n => n.serverId)
      .filter((id): id is string => id !== null),
  );
  const daemonSelfId = snapshot?.self.serverId ?? null;
  const daemonLabels = new Map(daemonNodes.filter(n => n.serverId).map(n => [n.serverId!, n.name]));

  const appToInspect = appHosts
    .filter(item =>
      item.status === "online" &&
      item.serverId !== null &&
      item.serverId !== daemonSelfId &&
      !daemonIds.has(item.serverId),
    )
    .slice(0, paseoHostLimit);

  const appResults = useQueries({
    queries: appToInspect.map(item => ({
      queryKey: ["agentmesh", host.id, "app-host", item.serverId!],
      queryFn: ({ signal }: { signal: AbortSignal }) => readAppHostSnapshot(item.serverId!, signal),
      retry: false,
      gcTime: 0,
      staleTime: 10_000,
    })),
  });

  const appSnapshots = new Map(
    appToInspect.map((item, idx) => [item.serverId!, appResults[idx]] as const),
  );
  const appObservations: PaseoDirectoryObservation[] = [];
  const appById = new Map(appHosts.filter(item => item.serverId).map(item => [item.serverId!, item]));

  const appHostsWithCaps = appHosts.map(item => {
    if (!item.serverId) return item;
    const res = appSnapshots.get(item.serverId);
    if (res?.data?.observation) appObservations.push(res.data.observation);
    if (res?.data?.capabilities) return { ...item, capabilities: res.data.capabilities };
    if (res && (res.isError || res.isPaused)) {
      return {
        ...item,
        capabilities: {
          providers: [],
          projectCount: 0,
          observedAt: Date.now(),
          error: "Capabilities unavailable",
        },
      };
    }
    return item;
  });

  const mergedNodes = snapshot
    ? mergeClientPaseoNodes({
        self: snapshot.self,
        daemonHosts: daemonNodes.filter(n => n.linkKind === "daemon-linked"),
        peerObservedHosts: daemonNodes.filter(n => n.linkKind === "peer-observed"),
        appHosts: appHostsWithCaps,
      })
    : [];

  const appOnlyNodeIds = appHosts
    .map(n => n.serverId)
    .filter((id): id is string => id !== null && id !== daemonSelfId && !daemonIds.has(id));

  const combinedTopology = snapshot
    ? analyzeClientMeshTopology({
        selfServerId: snapshot.self.serverId,
        observations: [...snapshot.observations, ...appObservations],
        knownNodes: mergedNodes.map(n => n.serverId).filter((id): id is string => id !== null),
        appOnlyNodes: appOnlyNodeIds,
      })
    : undefined;

  const nameMap = new Map<string, string>();
  for (const node of mergedNodes) {
    if (node.serverId) nameMap.set(node.serverId, displayName(node, names));
  }
  for (const obs of [...(snapshot?.observations ?? []), ...appObservations]) {
    for (const link of obs.links) {
      if (link.targetServerId && !nameMap.has(link.targetServerId)) {
        nameMap.set(link.targetServerId, names.aliases.get(link.targetServerId) ?? link.label);
      }
    }
  }
  const nameFor = (id: string) => nameMap.get(id) ?? id.slice(0, 12);

  const selected = mergedNodes.find(n => (n.serverId ?? n.registrationId ?? n.name) === selectedId) ?? mergedNodes[0];

  const { colors, fontSize } = theme;
  const sm = fontSize?.sm ?? 12;
  const title = { color: colors.foreground, fontSize: fontSize?.base ?? 14, fontWeight: "600" as const };
  const detail = { color: colors.foregroundMuted, fontSize: sm };
  const row = { flexDirection: "row" as const, flexWrap: "wrap" as const, alignItems: "center" as const, gap: 8 };
  const source = sanitizeClientPaseoHostName(host.label, "Selected Paseo host");

  return <View style={{ gap: 14 }}>
    <View style={{ ...row, justifyContent: "space-between" }}>
      <View style={{ gap: 2, flexShrink: 1 }}>
        <Text accessibilityRole="header" style={title}>Machines</Text>
        <Text style={detail}>
          {source} · {snapshot ? `Checked ${new Date(snapshot.observedAt).toLocaleTimeString()}` : "Reading host directory…"}
        </Text>
      </View>
      <PulseButton
        theme={theme}
        compact
        icon="RefreshCw"
        label="Refresh"
        disabled={query.isFetching}
        onPress={() => {
          void query.refetch();
          void queryClient.invalidateQueries({ queryKey: ["agentmesh", host.id, "app-host"] });
        }}
      />
    </View>

    {unavailable && (
      <Text style={{ ...detail, color: colors.statusDanger }}>
        Paseo host directory unavailable. Reconnect to this daemon and tap Refresh.
      </Text>
    )}

    {!unavailable && snapshot && combinedTopology && <>
      <TopologyView
        theme={theme}
        compact={layout.compact}
        topology={combinedTopology.topology}
        edges={combinedTopology.edges}
        nodes={mergedNodes}
        issues={snapshot.issues ?? []}
        selectedId={selected?.serverId ?? undefined}
        onSelect={select}
        nameFor={nameFor}
      />

      <Text accessibilityRole="header" style={title}>Hosts ({mergedNodes.length})</Text>
      <View style={{ gap: 8 }}>
        {mergedNodes.map(node => {
          const key = node.serverId ?? node.registrationId ?? node.name;
          const isSelected = selected === node;
          const appName = node.serverId ? appById.get(node.serverId)?.name : undefined;
          const appOnline = node.linkKind === "app-only" && node.status === "online";
          const daemonName = node.serverId ? daemonLabels.get(node.serverId) : undefined;
          const daemonRouteUnavailable =
            node.linkKind === "daemon-linked" &&
            (!node.enabled || node.status !== "online") &&
            node.serverId !== null &&
            appById.get(node.serverId)?.status === "online";

          return <Pressable
            key={key}
            accessibilityRole="button"
            accessibilityLabel={`Select machine ${displayName(node, names)}`}
            accessibilityState={{ selected: isSelected }}
            onPress={() => select(key)}
            style={{
              backgroundColor: isSelected ? colors.surface2 : colors.surface1,
              borderColor: isSelected ? colors.accent : colors.border,
              borderWidth: 1,
              borderRadius: 12,
              padding: 14,
              gap: 8,
            }}
          >
            <View style={{ ...row, justifyContent: "space-between" }}>
              <Text style={{ ...title, flexGrow: 1, flexShrink: 1 }} numberOfLines={2}>
                {displayName(node, names)}
              </Text>
              <View style={row}>
                <StatusPill theme={theme} dot {...statusBadge(node)} />
                <StatusPill theme={theme} {...linkBadges[node.linkKind]} />
              </View>
            </View>
            {daemonName && appName && appName !== daemonName && !daemonRouteUnavailable && (
              <Text style={detail}>In Paseo · {appName}</Text>
            )}
            {node.tags && node.tags.length > 0 && (
              <View style={row}>
                {node.tags.map(tag => (
                  <StatusPill key={tag} theme={theme} mono label={tag} />
                ))}
              </View>
            )}
            {node.capabilities && <NodeCapabilities capabilities={node.capabilities} theme={theme} />}
            {appOnline && node.serverId && !node.capabilities && (
              <Text style={detail}>Reading capabilities…</Text>
            )}
            {daemonRouteUnavailable && (
              <Text style={detail}>App connected · Background route unavailable</Text>
            )}
            {node.linkKind === "app-only" && (
              <Text style={detail}>App only · No daemon link from this host</Text>
            )}
            {node.linkKind === "peer-observed" && (
              <Text style={detail}>Peer observed · Link this host directly to remove indirection</Text>
            )}
          </Pressable>;
        })}
      </View>

      {selected && (
        <MachineDetails
          key={`${selected.serverId ?? selected.name}:${(selected.tags ?? []).join(",")}`}
          node={selected}
          theme={theme}
          names={names}
          onSaveTags={async (serverId, tags) => {
            await saveTagsRpc({ serverId, tags });
            await queryClient.invalidateQueries({ queryKey: ["agentmesh", host.id, paseoNodesRpc.name] });
          }}
        />
      )}

      <ReposSection host={host} theme={theme} nodes={mergedNodes} nameFor={nameFor} />
    </>}
  </View>;
}
