import { useEffect, useState } from "react";
import { Icon, ScrollView } from "@getpaseo/plugin/client/ui";
import { useRpc, useSubscription, type PluginScreenProps } from "@getpaseo/plugin/client";
import { useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import { Pressable, Text, View } from "react-native";
import {
  analyzeClientMeshTopology,
  fleetLiveSub,
  mergeClientPaseoNodes,
  nodeTagsRpc,
  paseoHostLimit,
  paseoNodesRpc,
  type FleetLiveEvent,
  type PaseoDirectoryObservation,
  type PaseoNodeEntry,
} from "../shared/paseo-nodes";
import { dispatchReceiptsRpc, reposListRpc } from "../shared/repos";
import { routingPolicyRpc } from "../shared/routing";
import { isActiveTransferState, transferLiveSub, type TransferReceiptView } from "../shared/transfer";
import { readAppHostSnapshot, useAppNodes } from "./app-nodes";
import { FleetDrawer } from "./fleet-drawer";
import { MachineInspector } from "./machine-inspector";
import { NewProjectModal, PairHostPopover, QuickDispatchModal } from "./modals";
import { MeshGraph, type RouteFilter } from "./mesh-graph";
import { usePaseoNames } from "./names";
import { ProjectsTab } from "./repos";
import { TransfersDrawer } from "./transfer-drawer";
import { TransferFileModal } from "./transfer-modal";
import { toneColor } from "./pulse";

type Tab = "canvas" | "projects";
const EMPTY_INPUT = {};

function displayName(node: PaseoNodeEntry, aliases: ReadonlyMap<string, string>): string {
  return node.serverId ? aliases.get(node.serverId) ?? node.name : node.name;
}

export function MeshScreen({ host, layout, theme }: PluginScreenProps) {
  const names = usePaseoNames();
  const read = useRpc(paseoNodesRpc);
  const saveTagsRpc = useRpc(nodeTagsRpc);
  const routingPolicyCall = useRpc(routingPolicyRpc);
  const listRepos = useRpc(reposListRpc);
  const queryClient = useQueryClient();
  const appHosts = useAppNodes();

  const [tab, setTab] = useState<Tab>("canvas");
  const [selectedId, setSelectedId] = useState("");
  const [selectedPair, setSelectedPair] = useState<{ a: string; b: string } | undefined>();
  const [expandedAgentId, setExpandedAgentId] = useState<string | undefined>();
  const [routeFilter, setRouteFilter] = useState<RouteFilter>("all");
  const [showPair, setShowPair] = useState(false);
  const [fleetOpen, setFleetOpen] = useState(false);
  const [transfersOpen, setTransfersOpen] = useState(false);
  const [projectHostFilter, setProjectHostFilter] = useState("");
  const [dispatchState, setDispatchState] = useState<{ open: boolean; serverId?: string; project?: string }>({ open: false });
  const [transferState, setTransferState] = useState<{ open: boolean; sourceServerId?: string; destServerId?: string }>({ open: false });
  const [newProjectState, setNewProjectState] = useState<{ open: boolean; serverId?: string }>({ open: false });
  const [fleetByHost, setFleetByHost] = useState<Map<string, FleetLiveEvent>>(() => new Map());
  const [transfersById, setTransfersById] = useState<Map<string, TransferReceiptView>>(() => new Map());
  const [nowMs, setNowMs] = useState(() => Date.now());

  const query = useQuery({
    queryKey: ["agentmesh", host.id, paseoNodesRpc.name],
    queryFn: () => read({ includeCapabilities: true }),
    retry: false,
    gcTime: 0,
    refetchInterval: 20_000,
  });

  const policyQuery = useQuery({
    queryKey: ["agentmesh", host.id, routingPolicyRpc.name],
    queryFn: () => routingPolicyCall({ action: "get" }),
    retry: false,
    gcTime: 0,
  });

  const reposQuery = useQuery({
    queryKey: ["agentmesh", host.id, reposListRpc.name],
    queryFn: () => listRepos({}),
    retry: false,
    gcTime: 0,
    enabled: dispatchState.open || transferState.open || newProjectState.open,
  });

  useSubscription(fleetLiveSub, EMPTY_INPUT, event => {
    setFleetByHost(prev => {
      const next = new Map(prev);
      next.set(event.serverId, event);
      return next;
    });
  });

  useSubscription(transferLiveSub, EMPTY_INPUT, event => {
    setTransfersById(prev => {
      if (event.type === "snapshot") {
        const next = new Map<string, TransferReceiptView>();
        for (const r of event.receipts) next.set(r.transferId, r);
        return next;
      }
      const next = new Map(prev);
      next.set(event.receipt.transferId, event.receipt);
      return next;
    });
  });

  const transferReceipts = [...transfersById.values()].sort((a, b) => b.updatedAt - a.updatedAt);
  const activeTransferCount = transferReceipts.filter(r => isActiveTransferState(r.state)).length;

  const activeTotal = [...fleetByHost.values()].reduce((acc, ev) => acc + ev.runningCount, 0);
  const waitingTotal = [...fleetByHost.values()].reduce((acc, ev) => acc + ev.waitingCount, 0);
  const liveCount = activeTotal + waitingTotal;

  // Tick elapsed clocks only while at least one agent is actively running.
  useEffect(() => {
    if (activeTotal === 0) return;
    const timer = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [activeTotal]);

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

  const appObservations: PaseoDirectoryObservation[] = [];
  const appSnapshots = new Map(appToInspect.map((item, idx) => [item.serverId!, appResults[idx]] as const));
  const appHostsWithCaps = appHosts.map(item => {
    if (!item.serverId) return item;
    const res = appSnapshots.get(item.serverId);
    if (res?.data?.observation) appObservations.push(res.data.observation);
    if (res?.data?.capabilities) return { ...item, capabilities: res.data.capabilities };
    if (res && (res.isError || res.isPaused)) {
      return {
        ...item,
        capabilities: { providers: [], projectCount: 0, observedAt: Date.now(), error: "Capabilities unavailable" },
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
    if (node.serverId) nameMap.set(node.serverId, displayName(node, names.aliases));
  }
  for (const obs of [...(snapshot?.observations ?? []), ...appObservations]) {
    for (const link of obs.links) {
      if (link.targetServerId && !nameMap.has(link.targetServerId)) {
        nameMap.set(link.targetServerId, names.aliases.get(link.targetServerId) ?? link.label);
      }
    }
  }
  const nameFor = (id: string) => nameMap.get(id) ?? id.slice(0, 12);

  const selectedNode = selectedId
    ? mergedNodes.find(n => (n.serverId ?? n.registrationId ?? n.name) === selectedId)
    : undefined;
  const inspectorOpen = Boolean(selectedNode || selectedPair);

  function selectMachine(id: string, agentId?: string) {
    setSelectedPair(undefined);
    setShowPair(false);
    setExpandedAgentId(agentId);
    if (agentId) {
      setSelectedId(id);
    } else {
      setSelectedId(selectedId === id ? "" : id);
    }
    setTab("canvas");
  }

  function selectPair(a: string, b: string) {
    const same = selectedPair && ((selectedPair.a === a && selectedPair.b === b) || (selectedPair.a === b && selectedPair.b === a));
    setSelectedId("");
    setExpandedAgentId(undefined);
    setShowPair(false);
    setSelectedPair(same ? undefined : { a, b });
  }

  const { colors, fontSize } = theme;
  const sm = fontSize?.sm ?? 12;
  const xs = Math.max(10, sm - 1);
  const compact = layout.compact;
  const topology = combinedTopology?.topology;
  const issues = snapshot?.issues ?? [];
  const isSpof = Boolean(topology && topology.singlePointsOfFailure.length > 0);
  const baseDotTone = !topology ? "neutral" : topology.fullMesh ? "success" : isSpof ? "danger" : "warning";
  const pillDotTone = issues.length > 0 && baseDotTone === "success" ? "warning" : baseDotTone;
  const basePillLabel = !topology
    ? "Reading mesh…"
    : topology.fullMesh
      ? `Full mesh · ${mergedNodes.length} online`
      : isSpof
        ? compact
          ? "SPOF · Degraded"
          : `SPOF: ${topology.singlePointsOfFailure.map(nameFor).join(", ")} · Degraded`
        : `Incomplete · ${mergedNodes.length} nodes`;
  const pillLabel = issues.length > 0 ? `${basePillLabel} · ${issues.length} stale` : basePillLabel;

  return (
    <ScrollView contentContainerStyle={{ padding: compact ? 12 : 16, gap: 12 }}>
      {/* Floating minimal topbar: status + Pair | Canvas/Projects | Dispatch & Refresh */}
      <View style={{
        flexDirection: "row",
        flexWrap: "wrap",
        alignItems: "center",
        justifyContent: "space-between",
        gap: 8,
      }}>
        <View style={{
          flexDirection: "row",
          alignItems: "center",
          gap: 8,
          paddingHorizontal: 12,
          minHeight: 38,
          borderRadius: 999,
          backgroundColor: colors.surface1,
          borderWidth: 1,
          borderColor: colors.border,
          maxWidth: "100%",
        }}>
          <View style={{ width: 7, height: 7, borderRadius: 4, backgroundColor: toneColor(theme, pillDotTone) }} />
          <Text numberOfLines={1} style={{ color: colors.foreground, fontSize: xs, fontWeight: "600", flexShrink: 1 }}>
            {pillLabel}
          </Text>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Pair host"
            onPress={() => setShowPair(!showPair)}
            style={{ paddingLeft: 4 }}
          >
            <Text style={{ color: colors.accent, fontSize: xs, fontWeight: "700" }}>+ Pair host</Text>
          </Pressable>
        </View>

        <View style={{
          flexDirection: "row",
          gap: 3,
          padding: 3,
          borderRadius: 999,
          backgroundColor: colors.surface1,
          borderWidth: 1,
          borderColor: colors.border,
        }}>
          {([
            ["canvas", "Canvas"],
            ["projects", "Projects"],
          ] as const).map(([id, label]) => {
            const active = tab === id;
            return (
              <Pressable
                key={id}
                accessibilityRole="tab"
                accessibilityLabel={label}
                accessibilityState={{ selected: active }}
                onPress={() => setTab(id)}
                style={{
                  minHeight: 32,
                  paddingHorizontal: 14,
                  borderRadius: 999,
                  justifyContent: "center",
                  backgroundColor: active ? colors.surface2 : "transparent",
                }}
              >
                <Text style={{ color: active ? colors.foreground : colors.foregroundMuted, fontSize: sm, fontWeight: active ? "700" : "500" }}>
                  {label}
                </Text>
              </Pressable>
            );
          })}
        </View>

        <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Refresh"
            disabled={query.isFetching}
            onPress={() => {
              void query.refetch();
              void queryClient.invalidateQueries({ queryKey: ["agentmesh", host.id, "app-host"] });
              void queryClient.invalidateQueries({ queryKey: ["agentmesh", host.id, dispatchReceiptsRpc.name] });
            }}
            style={{
              width: 36,
              height: 36,
              borderRadius: 999,
              alignItems: "center",
              justifyContent: "center",
              backgroundColor: colors.surface1,
              borderWidth: 1,
              borderColor: colors.border,
              opacity: query.isFetching ? 0.5 : 1,
            }}
          >
            <Icon name="RefreshCw" size={14} color={colors.foregroundMuted} />
          </Pressable>
        </View>
      </View>

      {showPair && topology && (
        <PairHostPopover
          theme={theme}
          topology={topology}
          nodes={mergedNodes}
          issues={issues}
          nameFor={nameFor}
          onClose={() => setShowPair(false)}
        />
      )}

      {unavailable && (
        <Text style={{ color: colors.statusDanger, fontSize: sm }}>
          Paseo host directory unavailable. Reconnect to this daemon and tap Refresh.
        </Text>
      )}

      {tab === "canvas" ? (
        !unavailable && snapshot && combinedTopology && (
          <View style={{ gap: 12 }}>
            {/* Spatial master-detail: constellation shifts left smoothly inside flex row when inspector opens */}
            <View style={{
              flexDirection: compact ? "column" : "row",
              alignItems: compact ? "stretch" : "flex-start",
              gap: 12,
            }}>
              <View style={{ flex: compact ? undefined : 1, minWidth: 0, gap: 10 }}>
                <MeshGraph
                  key={inspectorOpen ? "split" : "full"}
                  theme={theme}
                  compact={compact}
                  topology={combinedTopology.topology}
                  edges={combinedTopology.edges}
                  nodes={mergedNodes}
                  fleetByHost={fleetByHost}
                  nowMs={nowMs}
                  routeFilter={routeFilter}
                  split={inspectorOpen && !compact}
                  selectedId={selectedNode?.serverId ?? undefined}
                  selectedPair={selectedPair}
                  onSelect={id => selectMachine(id)}
                  onSelectPair={selectPair}
                  nameFor={nameFor}
                />

                {/* Bottom floating controls: Live pill + route filters + Dispatch task */}
                <View style={{
                  flexDirection: "row",
                  flexWrap: "wrap",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: 8,
                }}>
                  <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 6 }}>
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel="Toggle fleet live activity"
                      accessibilityState={{ selected: fleetOpen }}
                      onPress={() => setFleetOpen(!fleetOpen)}
                      style={{
                        flexDirection: "row",
                        alignItems: "center",
                        gap: 6,
                        minHeight: 34,
                        paddingHorizontal: 12,
                        borderRadius: 999,
                        backgroundColor: fleetOpen ? colors.surface2 : colors.surface1,
                        borderWidth: 1,
                        borderColor: fleetOpen ? colors.accent : colors.border,
                      }}
                    >
                      <View style={{
                        width: 6,
                        height: 6,
                        borderRadius: 3,
                        backgroundColor: waitingTotal > 0 ? colors.statusWarning : activeTotal > 0 ? colors.statusSuccess : colors.foregroundMuted,
                      }} />
                      <Text style={{ fontSize: xs, fontWeight: "700", color: colors.foreground }}>
                        {liveCount} Live
                      </Text>
                    </Pressable>

                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel="Toggle mesh transfers"
                      accessibilityState={{ selected: transfersOpen }}
                      onPress={() => setTransfersOpen(!transfersOpen)}
                      style={{
                        flexDirection: "row",
                        alignItems: "center",
                        gap: 6,
                        minHeight: 34,
                        paddingHorizontal: 12,
                        borderRadius: 999,
                        backgroundColor: transfersOpen ? colors.surface2 : colors.surface1,
                        borderWidth: 1,
                        borderColor: transfersOpen ? colors.accent : colors.border,
                      }}
                    >
                      <Icon name="ArrowLeftRight" size={11} color={activeTransferCount > 0 ? colors.accent : colors.foregroundMuted} />
                      <Text style={{ fontSize: xs, fontWeight: "700", color: colors.foreground }}>
                        {activeTransferCount > 0 ? `${activeTransferCount} Transfers` : "Transfers"}
                      </Text>
                    </Pressable>

                    <View style={{
                      flexDirection: "row",
                      gap: 2,
                      padding: 2,
                      borderRadius: 999,
                      backgroundColor: colors.surface1,
                      borderWidth: 1,
                      borderColor: colors.border,
                    }}>
                      {([
                        ["all", "All"],
                        ["direct", "Direct"],
                        ["relay", "Relay"],
                        ["issues", "Issues"],
                      ] as const).map(([id, label]) => {
                        const active = routeFilter === id;
                        return (
                          <Pressable
                            key={id}
                            accessibilityRole="button"
                            accessibilityLabel={`Route filter ${label}`}
                            accessibilityState={{ selected: active }}
                            onPress={() => setRouteFilter(id)}
                            style={{
                              minHeight: 28,
                              paddingHorizontal: 10,
                              borderRadius: 999,
                              justifyContent: "center",
                              backgroundColor: active ? colors.surface2 : "transparent",
                            }}
                          >
                            <Text style={{ fontSize: xs, fontWeight: active ? "700" : "500", color: active ? colors.foreground : colors.foregroundMuted }}>
                              {label}
                            </Text>
                          </Pressable>
                        );
                      })}
                    </View>
                  </View>

                  <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 6 }}>
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel="Transfer file"
                      onPress={() => setTransferState({ open: true })}
                      style={{
                        flexDirection: "row",
                        alignItems: "center",
                        gap: 6,
                        minHeight: 34,
                        paddingHorizontal: 12,
                        borderRadius: 999,
                        backgroundColor: colors.surface1,
                        borderWidth: 1,
                        borderColor: colors.border,
                      }}
                    >
                      <Icon name="ArrowLeftRight" size={12} color={colors.accent} />
                      <Text style={{ fontSize: xs, fontWeight: "600", color: colors.foreground }}>
                        Transfer file
                      </Text>
                    </Pressable>
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel="Quick Dispatch"
                      onPress={() => setDispatchState({ open: true })}
                      style={{
                        flexDirection: "row",
                        alignItems: "center",
                        gap: 7,
                        minHeight: 34,
                        paddingHorizontal: 14,
                        borderRadius: 999,
                        backgroundColor: colors.surface1,
                        borderWidth: 1,
                        borderColor: colors.border,
                      }}
                    >
                      <Icon name="Terminal" size={12} color={colors.accent} />
                      <Text style={{ fontSize: xs, fontWeight: "600", color: colors.foreground }}>
                        Dispatch task to any machine…
                      </Text>
                    </Pressable>
                  </View>
                </View>

                {transfersOpen && (
                  <TransfersDrawer
                    theme={theme}
                    receipts={transferReceipts}
                    nameFor={nameFor}
                    onOpenNewTransfer={() => setTransferState({ open: true })}
                    onClose={() => setTransfersOpen(false)}
                  />
                )}

                {fleetOpen && (
                  <FleetDrawer
                    theme={theme}
                    fleetByHost={fleetByHost}
                    nameFor={nameFor}
                    nowMs={nowMs}
                    onSelectAgent={(serverId, agentId) => {
                      selectMachine(serverId, agentId);
                      setFleetOpen(false);
                    }}
                    onClose={() => setFleetOpen(false)}
                  />
                )}
              </View>

              {inspectorOpen && (
                <View style={{
                  width: compact ? "100%" : 372,
                  flexShrink: 0,
                }}>
                  <MachineInspector
                    host={host}
                    nodes={mergedNodes}
                    edges={combinedTopology.edges}
                    fleetByHost={fleetByHost}
                    nowMs={nowMs}
                    theme={theme}
                    names={names}
                    selectedNode={selectedNode}
                    selectedPair={selectedPair}
                    initialExpandedAgentId={expandedAgentId}
                    nameFor={nameFor}
                    onSelectMachine={id => selectMachine(id)}
                    onSelectPair={selectPair}
                    onClearSelection={() => { setSelectedId(""); setSelectedPair(undefined); setExpandedAgentId(undefined); }}
                    onOpenProjectsForHost={id => { setProjectHostFilter(id); setTab("projects"); }}
                    onOpenDispatch={serverId => setDispatchState({ open: true, serverId })}
                    onOpenTransfer={serverId => {
                      const isSelfHost = serverId === daemonSelfId;
                      setTransferState({
                        open: true,
                        sourceServerId: isSelfHost ? serverId : (daemonSelfId ?? undefined),
                        destServerId: isSelfHost ? undefined : serverId,
                      });
                    }}
                    onOpenNewProject={serverId => setNewProjectState({ open: true, serverId })}
                    onSaveTags={async (serverId, tags) => {
                      await saveTagsRpc({ serverId, tags });
                      await Promise.all([
                        queryClient.invalidateQueries({ queryKey: ["agentmesh", host.id, paseoNodesRpc.name] }),
                        queryClient.invalidateQueries({ queryKey: ["agentmesh", host.id, routingPolicyRpc.name] }),
                      ]);
                    }}
                    routingPolicyByServerId={policyQuery.data?.policy.hostsByServerId}
                    routingDefaults={policyQuery.data?.policy.defaults}
                    onUpdateRouting={async (serverId, patch) => {
                      await routingPolicyCall({ action: "setHost", serverId, patch });
                      await Promise.all([
                        queryClient.invalidateQueries({ queryKey: ["agentmesh", host.id, routingPolicyRpc.name] }),
                        queryClient.invalidateQueries({ queryKey: ["agentmesh", host.id, paseoNodesRpc.name] }),
                      ]);
                    }}
                  />
                </View>
              )}
            </View>
          </View>
        )
      ) : (
        <ProjectsTab
          host={host}
          compact={compact}
          theme={theme}
          aliases={names.aliases}
          hostFilter={projectHostFilter}
          onChangeHostFilter={setProjectHostFilter}
          onOpenMachine={id => selectMachine(id)}
          onOpenDispatch={(serverId, project) => setDispatchState({ open: true, serverId, project })}
          onOpenNewProject={serverId => setNewProjectState({ open: true, serverId })}
        />
      )}

      {dispatchState.open && (
        <QuickDispatchModal
          open={dispatchState.open}
          onOpenChange={open => setDispatchState(cur => ({ ...cur, open }))}
          theme={theme}
          nodes={mergedNodes}
          projects={reposQuery.data?.projects ?? []}
          initialServerId={dispatchState.serverId}
          initialProject={dispatchState.project}
          nameFor={nameFor}
          onDispatched={() => {
            void queryClient.invalidateQueries({ queryKey: ["agentmesh", host.id, dispatchReceiptsRpc.name] });
          }}
        />
      )}

      {transferState.open && (
        <TransferFileModal
          open={transferState.open}
          onOpenChange={open => setTransferState(cur => ({ ...cur, open }))}
          theme={theme}
          nodes={mergedNodes}
          projects={reposQuery.data?.projects ?? []}
          initialSourceServerId={transferState.sourceServerId}
          initialDestServerId={transferState.destServerId}
          nameFor={nameFor}
          onStarted={() => setTransfersOpen(true)}
        />
      )}

      {newProjectState.open && (
        <NewProjectModal
          open={newProjectState.open}
          onOpenChange={open => setNewProjectState(cur => ({ ...cur, open }))}
          theme={theme}
          nodes={mergedNodes}
          projects={reposQuery.data?.projects ?? []}
          initialServerId={newProjectState.serverId}
          nameFor={nameFor}
        />
      )}
    </ScrollView>
  );
}
