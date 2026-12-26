import { useEffect, useState } from "react";
import { Icon, TextInput, copyText } from "@getpaseo/plugin/client/ui";
import { useRpc, useSubscription, type PluginScreenProps } from "@getpaseo/plugin/client";
import { useQuery } from "@tanstack/react-query";
import { Pressable, Text, View } from "react-native";
import {
  agentStreamSub,
  inspectHostRpc,
  nodeTagSchema,
  type AgentStreamEvent,
  type FleetLiveAgent,
  type FleetLiveEvent,
  type HostWorkspaceSummary,
  type PaseoMeshEdge,
  type PaseoNodeEntry,
  type PaseoNodeLinkKind,
  type PaseoNodeStatus,
  type TimelineEventEntry,
} from "../shared/paseo-nodes";
import {
  reposRootSchema,
  type HostArch,
  type HostOs,
  type HostRole,
  type HostRoutingPatch,
  type HostRoutingPolicy,
  type RoutingPolicyDefaults,
} from "../shared/routing";
import { RenameMachine, type usePaseoNames } from "./names";
import { StatusPill, toneColor, type Theme, type Tone } from "./pulse";

type Names = ReturnType<typeof usePaseoNames>;
type MachineSubTab = "live" | "routes" | "config";

const nodeStatusMeta: Record<PaseoNodeStatus, { label: string; tone: Tone }> = {
  online: { label: "Online", tone: "success" },
  offline: { label: "Unreachable", tone: "danger" },
  connecting: { label: "Connecting", tone: "warning" },
  disabled: { label: "Disabled", tone: "neutral" },
  error: { label: "Connection error", tone: "danger" },
};

const linkBadges: Record<PaseoNodeLinkKind, string> = {
  self: "This host",
  "daemon-linked": "Daemon-linked machine",
  "peer-observed": "Peer observed",
  "app-only": "App only",
};

function statusBadge(node: PaseoNodeEntry): { label: string; tone: Tone } {
  if ((node.linkKind === "daemon-linked" || node.linkKind === "peer-observed") && !node.enabled && node.status === "online") {
    return nodeStatusMeta.disabled;
  }
  return nodeStatusMeta[node.status];
}

function displayName(node: PaseoNodeEntry, names: Names): string {
  return node.serverId ? names.aliases.get(node.serverId) ?? node.name : node.name;
}

function iconForNode(node: PaseoNodeEntry): string {
  if (node.linkKind === "app-only") return "Smartphone";
  if (node.linkKind === "peer-observed") return "Eye";
  const os = node.capabilities?.os?.toLowerCase() ?? "";
  if (os === "win32" || os === "windows") return "Monitor";
  if (os === "linux") return "Server";
  return "Laptop";
}

function formatElapsed(iso: string | undefined, nowMs: number): string {
  if (!iso) return "";
  const start = Date.parse(iso);
  if (!Number.isFinite(start)) return "";
  const secs = Math.max(0, Math.floor((nowMs - start) / 1000));
  const mins = Math.floor(secs / 60);
  const rem = secs % 60;
  if (mins >= 60) return `${Math.floor(mins / 60)}h${String(mins % 60).padStart(2, "0")}m`;
  return `${String(mins).padStart(2, "0")}:${String(rem).padStart(2, "0")}`;
}

function legBadge(edge: PaseoMeshEdge | undefined): { text: string; tone: Tone; detail: string } {
  if (!edge || edge.status === "unknown") return { text: "?", tone: "warning", detail: "Unverified (directory unreadable)" };
  if (edge.status === "online") {
    if (edge.routeKind === "tailscale") return { text: "TS", tone: "success", detail: "Online via Tailscale" };
    if (edge.routeKind === "relay") return { text: "RL", tone: "accent", detail: "Online via relay" };
    return { text: "OK", tone: "success", detail: "Online direct" };
  }
  if (edge.status === "missing") return { text: "MIS", tone: "danger", detail: "Not registered on source daemon" };
  if (edge.status === "disabled") return { text: "DIS", tone: "neutral", detail: "Registered but disabled" };
  if (edge.status === "connecting") return { text: "...", tone: "warning", detail: "Connecting" };
  if (edge.status === "error") return { text: "ERR", tone: "danger", detail: "Connection error" };
  return { text: "OFF", tone: "danger", detail: "Offline / unreachable" };
}

function entryStyle(kind: TimelineEventEntry["kind"], theme: Theme): { tag: string; color: string } {
  if (kind === "edit") return { tag: "Edit", color: theme.colors.accent };
  if (kind === "tool") return { tag: "Tool", color: theme.colors.accent };
  if (kind === "permission") return { tag: "Wait", color: theme.colors.statusWarning };
  if (kind === "error") return { tag: "Err", color: theme.colors.statusDanger };
  if (kind === "done") return { tag: "Done", color: theme.colors.statusSuccess };
  return { tag: "Note", color: theme.colors.foregroundMuted };
}

function workspaceTone(ws: HostWorkspaceSummary): Tone {
  if (ws.status === "failed") return "danger";
  if (ws.status === "needs_input" || ws.status === "attention") return "warning";
  if (ws.status === "running") return "accent";
  if (ws.status === "done") return "success";
  return "neutral";
}

function LiveStreamSubscriber({
  serverId,
  agentId,
  onStreamEvent,
}: {
  serverId: string;
  agentId: string;
  onStreamEvent: (ev: AgentStreamEvent) => void;
}) {
  useSubscription(agentStreamSub, { serverId, agentId }, onStreamEvent);
  return null;
}

function AgentStreamCard({
  theme,
  serverId,
  agent,
  expanded,
  paused,
  nowMs,
  onToggle,
}: {
  theme: Theme;
  serverId: string;
  agent: FleetLiveAgent;
  expanded: boolean;
  paused: boolean;
  nowMs: number;
  onToggle: () => void;
}) {
  const [entries, setEntries] = useState<TimelineEventEntry[]>([]);
  const [unavailable, setUnavailable] = useState(false);
  const [usage, setUsage] = useState<{ inputTokens?: number; outputTokens?: number } | undefined>();
  const { colors, fontSize } = theme;
  const sm = fontSize?.sm ?? 12;
  const xs = Math.max(10, sm - 1);
  const isWait = agent.attentionReason === "permission";
  const isErr = agent.status === "error";
  const isRun = agent.status === "running" || agent.status === "initializing";
  const dotTone: Tone = isErr ? "danger" : isWait ? "warning" : isRun ? "accent" : "success";

  function handleStream(ev: AgentStreamEvent) {
    if (ev.type === "reset") {
      setEntries(ev.entries.slice(-10));
      setUnavailable(Boolean(ev.unavailable));
      setUsage(ev.usage);
      return;
    }
    setEntries(prev => {
      const idx = prev.findIndex(item => item.id === ev.entry.id);
      if (idx >= 0) {
        const next = prev.slice();
        next[idx] = ev.entry;
        return next;
      }
      return [...prev, ev.entry].slice(-10);
    });
  }

  return (
    <View style={{
      borderWidth: 1,
      borderColor: expanded ? colors.accent : colors.border,
      borderRadius: 12,
      backgroundColor: colors.surface0,
      overflow: "hidden",
    }}>
      {expanded && !paused && (
        <LiveStreamSubscriber serverId={serverId} agentId={agent.id} onStreamEvent={handleStream} />
      )}
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`Toggle live stream for ${agent.title}`}
        accessibilityState={{ expanded }}
        onPress={onToggle}
        style={{ paddingHorizontal: 11, paddingVertical: 9, gap: 3 }}
      >
        <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 6 }}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flexShrink: 1 }}>
            <View style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: toneColor(theme, dotTone) }} />
            <Text numberOfLines={1} style={{ color: colors.foreground, fontSize: sm, fontWeight: "600", flexShrink: 1 }}>
              {agent.title}
            </Text>
          </View>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
            <Text style={{ fontFamily: "monospace", fontSize: xs, color: colors.foregroundMuted }}>
              {formatElapsed(agent.startedAt ?? agent.updatedAt, nowMs)}
            </Text>
            <Icon name={expanded ? "Minus" : "Plus"} size={12} color={colors.foregroundMuted} />
          </View>
        </View>
        <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 6 }}>
          <Text style={{ fontFamily: "monospace", fontSize: xs, color: colors.foregroundMuted }}>
            {agent.model ? `${agent.provider} · ${agent.model}` : agent.provider}
          </Text>
          <Text style={{ fontSize: xs, fontWeight: "600", color: toneColor(theme, dotTone) }}>
            {isWait ? "Waiting permission" : isErr ? "Error" : isRun ? "Running" : "Idle"}
          </Text>
        </View>
      </Pressable>

      {expanded && (
        <View style={{ borderTopWidth: 1, borderColor: colors.border, paddingHorizontal: 11, paddingVertical: 8, gap: 5 }}>
          {unavailable ? (
            <Text style={{ fontSize: xs, color: colors.statusWarning }}>Live timeline unavailable for this session.</Text>
          ) : entries.length === 0 ? (
            <Text style={{ fontSize: xs, color: colors.foregroundMuted }}>
              {paused ? "Stream paused." : "Waiting for timeline events…"}
            </Text>
          ) : (
            entries.slice(-7).map(ev => {
              const st = entryStyle(ev.kind, theme);
              return (
                <View key={ev.id} style={{ flexDirection: "row", alignItems: "flex-start", gap: 8 }}>
                  <Text style={{ width: 34, fontFamily: "monospace", fontSize: xs, color: st.color, fontWeight: "700" }}>
                    {st.tag}
                  </Text>
                  <Text numberOfLines={2} style={{ flex: 1, fontSize: xs, color: colors.foreground }}>
                    {ev.label}
                  </Text>
                </View>
              );
            })
          )}
          <View style={{ borderTopWidth: 1, borderColor: colors.border, paddingTop: 6, flexDirection: "row", justifyContent: "space-between", gap: 6 }}>
            <Text style={{ fontFamily: "monospace", fontSize: xs, color: colors.foregroundMuted }}>
              {usage
                ? `${usage.inputTokens ? `${(usage.inputTokens / 1000).toFixed(1)}k in` : ""}${usage.inputTokens && usage.outputTokens ? " · " : ""}${usage.outputTokens ? `${usage.outputTokens} out` : ""}`
                : paused
                  ? "Paused"
                  : "Live · Paseo timeline stream"}
            </Text>
            {usage && (
              <Text style={{ fontSize: xs, color: colors.foregroundMuted }}>
                {paused ? "Paused" : "Paseo stream"}
              </Text>
            )}
          </View>
        </View>
      )}
    </View>
  );
}

function RepoProvisionPolicyControls({
  theme,
  routingPolicy,
  savingPolicy,
  onSavePatch,
}: {
  theme: Theme;
  routingPolicy?: HostRoutingPolicy;
  savingPolicy: boolean;
  onSavePatch: (patch: HostRoutingPatch) => Promise<void>;
}) {
  const [draftRoot, setDraftRoot] = useState(routingPolicy?.reposRoot ?? "");
  const [rootErr, setRootErr] = useState("");
  const { colors, fontSize } = theme;
  const xs = Math.max(10, (fontSize?.sm ?? 12) - 1);
  const autoRegister = routingPolicy?.registerProvisionedRepos === true;

  async function saveRoot() {
    const trimmed = draftRoot.trim();
    if (!trimmed) {
      setRootErr("");
      await onSavePatch({ reposRoot: null });
      return;
    }
    const parsed = reposRootSchema.safeParse(trimmed);
    if (!parsed.success) {
      setRootErr("Invalid path (no '..' traversal, leading '-', or control chars).");
      return;
    }
    setRootErr("");
    await onSavePatch({ reposRoot: parsed.data });
  }

  return (
    <View style={{ gap: 8 }}>
      <View style={{ gap: 5 }}>
        <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center" }}>
          <Text style={{ color: colors.foregroundMuted, fontSize: xs, fontWeight: "600" }}>Repos root</Text>
          <Text style={{ color: colors.foregroundMuted, fontSize: xs, fontFamily: "monospace" }}>
            {routingPolicy?.reposRoot ? "custom" : "OS default"}
          </Text>
        </View>
        <View style={{ flexDirection: "row", gap: 6 }}>
          <TextInput
            accessibilityLabel="Repos root path"
            placeholder="~/repos or C:\\repo"
            placeholderTextColor={colors.foregroundMuted}
            value={draftRoot}
            onChangeText={v => { setDraftRoot(v); setRootErr(""); }}
            style={{
              flex: 1,
              color: colors.foreground,
              fontSize: xs,
              fontFamily: "monospace",
              paddingHorizontal: 9,
              paddingVertical: 6,
              borderRadius: 8,
              borderWidth: 1,
              borderColor: colors.border,
              backgroundColor: colors.surface0,
            }}
          />
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Save repos root"
            disabled={savingPolicy}
            onPress={() => void saveRoot()}
            style={{
              paddingHorizontal: 10,
              borderRadius: 8,
              justifyContent: "center",
              borderWidth: 1,
              borderColor: colors.border,
              backgroundColor: colors.surface2,
              opacity: savingPolicy ? 0.5 : 1,
            }}
          >
            <Text style={{ color: colors.foreground, fontSize: xs, fontWeight: "600" }}>Save</Text>
          </Pressable>
        </View>
        {rootErr ? <Text style={{ fontSize: xs, color: colors.statusDanger }}>{rootErr}</Text> : null}
      </View>

      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
        <View style={{ flexShrink: 1 }}>
          <Text style={{ color: colors.foreground, fontSize: xs, fontWeight: "600" }}>Auto-register provisioned repos</Text>
          <Text style={{ color: colors.foregroundMuted, fontSize: xs }}>
            Off keeps provisioned clones in isolated managed directories
          </Text>
        </View>
        <Pressable
          accessibilityRole="switch"
          accessibilityLabel="Auto-register provisioned repos"
          accessibilityState={{ checked: autoRegister }}
          disabled={savingPolicy}
          onPress={() => void onSavePatch({ registerProvisionedRepos: !autoRegister })}
          style={{
            paddingHorizontal: 10,
            paddingVertical: 5,
            borderRadius: 999,
            borderWidth: 1,
            borderColor: autoRegister ? colors.accent : colors.border,
            backgroundColor: autoRegister ? colors.surface2 : colors.surface0,
            opacity: savingPolicy ? 0.6 : 1,
          }}
        >
          <Text style={{ fontSize: xs, fontWeight: "700", color: autoRegister ? colors.accent : colors.foregroundMuted }}>
            {autoRegister ? "On" : "Off"}
          </Text>
        </Pressable>
      </View>
    </View>
  );
}

function MachineDetailPanel({
  host,
  node,
  nodes,
  edges,
  liveEvent,
  nowMs,
  theme,
  names,
  initialExpandedAgentId,
  onClose,
  onSelectMachine,
  onSelectPair,
  onOpenProjectsForHost,
  onOpenDispatch,
  onOpenTransfer,
  onOpenNewProject,
  onSaveTags,
  routingPolicy,
  routingDefaults,
  onUpdateRouting,
}: Pick<PluginScreenProps, "host" | "theme"> & {
  node: PaseoNodeEntry;
  nodes: readonly PaseoNodeEntry[];
  edges: readonly PaseoMeshEdge[];
  liveEvent?: FleetLiveEvent;
  nowMs: number;
  names: Names;
  initialExpandedAgentId?: string;
  onClose: () => void;
  onSelectMachine: (serverId: string) => void;
  onSelectPair: (a: string, b: string) => void;
  onOpenProjectsForHost: (serverId: string) => void;
  onOpenDispatch: (serverId: string) => void;
  onOpenTransfer?: (serverId: string) => void;
  onOpenNewProject: (serverId: string) => void;
  onSaveTags: (serverId: string, tags: string[]) => Promise<void>;
  routingPolicy?: HostRoutingPolicy;
  routingDefaults?: RoutingPolicyDefaults;
  onUpdateRouting?: (serverId: string, patch: HostRoutingPatch) => Promise<void>;
}) {
  const inspectRpc = useRpc(inspectHostRpc);
  const [subTab, setSubTab] = useState<MachineSubTab>("live");
  const [paused, setPaused] = useState(false);
  const [expandedAgentId, setExpandedAgentId] = useState(initialExpandedAgentId ?? "");
  const [openProvider, setOpenProvider] = useState("");
  const [copiedId, setCopiedId] = useState(false);
  const [newTag, setNewTag] = useState("");
  const [tagError, setTagError] = useState("");
  const [savingTags, setSavingTags] = useState(false);
  const [savingPolicy, setSavingPolicy] = useState(false);
  const [policyError, setPolicyError] = useState("");

  useEffect(() => {
    if (initialExpandedAgentId) setExpandedAgentId(initialExpandedAgentId);
  }, [initialExpandedAgentId]);

  const canInspectLive = Boolean(
    node.serverId &&
    node.status === "online" &&
    node.enabled &&
    (node.linkKind === "self" || node.linkKind === "daemon-linked"),
  );

  // Pull workspaces & fallback agent summary when machine opens.
  const inspectQuery = useQuery({
    queryKey: ["agentmesh", host.id, inspectHostRpc.name, node.serverId ?? ""],
    queryFn: () => inspectRpc({ serverId: node.serverId! }),
    enabled: canInspectLive,
    retry: false,
    staleTime: 10_000,
    gcTime: 30_000,
  });

  const { colors, fontSize } = theme;
  const sm = fontSize?.sm ?? 12;
  const xs = Math.max(10, sm - 1);
  const base = fontSize?.base ?? 14;
  const mono = { color: colors.foregroundMuted, fontSize: xs, fontFamily: "monospace" };
  const row = { flexDirection: "row" as const, flexWrap: "wrap" as const, alignItems: "center" as const, gap: 6 };

  const info = node.status === "online" && node.enabled ? node.capabilities : undefined;
  const readyProviders = info?.providers.filter(p => p.ready) ?? [];
  const edgeMap = new Map(edges.map(e => [`${e.from}\0${e.to}`, e]));
  const peers = nodes.filter(n => n.serverId !== null && n.serverId !== node.serverId);
  const inspectOk = inspectQuery.data?.ok ? inspectQuery.data : undefined;

  const liveAgents: FleetLiveAgent[] = liveEvent && !liveEvent.unavailable
    ? liveEvent.agents
    : (inspectOk?.agents ?? []).map(a => ({
        ...a,
        lastStep: a.attentionReason === "permission" ? "Waiting for permission" : a.status === "running" ? "Working…" : undefined,
      }));
  const defaultOpenId = expandedAgentId && liveAgents.some(a => a.id === expandedAgentId)
    ? expandedAgentId
    : (liveAgents[0]?.id ?? "");

  async function copyServerId() {
    if (!node.serverId) return;
    try {
      await copyText(node.serverId);
      setCopiedId(true);
      setTimeout(() => setCopiedId(false), 1400);
    } catch {
      // Clipboard unavailable.
    }
  }

  async function addTag() {
    if (!node.serverId) return;
    const candidate = newTag.trim();
    if (!nodeTagSchema.safeParse(candidate).success) {
      setTagError("Use [A-Za-z0-9_.:-], max 32 chars.");
      return;
    }
    const existing = node.tags ?? [];
    if (existing.includes(candidate)) {
      setNewTag("");
      setTagError("");
      return;
    }
    if (existing.length >= 12) {
      setTagError("Max 12 tags per host.");
      return;
    }
    setTagError("");
    setSavingTags(true);
    try {
      await onSaveTags(node.serverId, [...existing, candidate]);
      setNewTag("");
    } finally {
      setSavingTags(false);
    }
  }

  async function removeTag(tag: string) {
    if (!node.serverId) return;
    setSavingTags(true);
    try {
      await onSaveTags(node.serverId, (node.tags ?? []).filter(t => t !== tag));
    } finally {
      setSavingTags(false);
    }
  }

  async function saveRoutingPatch(patch: HostRoutingPatch) {
    if (!node.serverId || !onUpdateRouting) return;
    setSavingPolicy(true);
    setPolicyError("");
    try {
      await onUpdateRouting(node.serverId, patch);
    } catch {
      setPolicyError("Could not save routing policy.");
    } finally {
      setSavingPolicy(false);
    }
  }

  const isSelf = node.linkKind === "self";
  const effectiveRole: HostRole = routingPolicy?.role ?? (isSelf ? "coordinator" : "worker");
  const defaultCap = effectiveRole === "reserved"
    ? 0
    : effectiveRole === "coordinator"
      ? (routingDefaults?.coordinatorMaxConcurrent ?? 2)
      : (routingDefaults?.workerMaxConcurrent ?? 3);
  const effectiveCap = routingPolicy?.maxConcurrent ?? defaultCap;
  const effectiveOs = isSelf ? (routingPolicy?.os ?? info?.os) : routingPolicy?.os;
  const effectiveArch = isSelf ? (routingPolicy?.arch ?? info?.arch) : routingPolicy?.arch;
  const isDraining = routingPolicy?.drain === true;

  const badge = statusBadge(node);
  const platform = [effectiveOs, effectiveArch].filter(Boolean).join("/");

  return (
    <View style={{ gap: 12 }}>
      <View style={{ flexDirection: "row", alignItems: "flex-start", justifyContent: "space-between", gap: 10 }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 10, flexShrink: 1 }}>
          <View style={{
            width: 46,
            height: 46,
            borderRadius: 23,
            alignItems: "center",
            justifyContent: "center",
            backgroundColor: colors.surface0,
            borderWidth: 1.5,
            borderColor: toneColor(theme, badge.tone),
          }}>
            <Icon name={iconForNode(node)} size={20} color={colors.foreground} />
          </View>
          <View style={{ gap: 2, flexShrink: 1 }}>
            <Text style={{ fontSize: 10, color: colors.foregroundMuted, fontWeight: "700", letterSpacing: 0.7 }}>
              {linkBadges[node.linkKind].toUpperCase()}
            </Text>
            <Text accessibilityRole="header" numberOfLines={1} style={{ color: colors.foreground, fontSize: base + 2, fontWeight: "700" }}>
              {displayName(node, names)}
            </Text>
            <Text style={{ fontSize: xs, color: colors.foregroundMuted }}>
              {badge.label}{platform ? ` · ${platform}` : ""}{node.routeKind && node.routeKind !== "unknown" ? ` · ${node.routeKind}` : ""}
            </Text>
          </View>
        </View>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Close machine inspector"
          onPress={onClose}
          style={{
            width: 32,
            height: 32,
            borderRadius: 9,
            alignItems: "center",
            justifyContent: "center",
            backgroundColor: colors.surface2,
            borderWidth: 1,
            borderColor: colors.border,
          }}
        >
          <Icon name="X" size={14} color={colors.foregroundMuted} />
        </Pressable>
      </View>

      {node.serverId && (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Copy server ID"
          onPress={() => void copyServerId()}
          style={{
            alignSelf: "flex-start",
            flexDirection: "row",
            alignItems: "center",
            gap: 6,
            paddingHorizontal: 9,
            paddingVertical: 4,
            borderRadius: 7,
            backgroundColor: colors.surface0,
            borderWidth: 1,
            borderColor: colors.border,
          }}
        >
          <Text selectable style={mono}>{node.serverId}</Text>
          <Icon name={copiedId ? "Check" : "Copy"} size={11} color={copiedId ? colors.statusSuccess : colors.foregroundMuted} />
        </Pressable>
      )}

      {node.serverId && (
        <View style={{ ...row, gap: 8 }}>
          {readyProviders.length > 0 && canInspectLive && (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={`Dispatch task to ${displayName(node, names)}`}
              onPress={() => onOpenDispatch(node.serverId!)}
              style={{
                minHeight: 36,
                paddingHorizontal: 14,
                borderRadius: 9,
                justifyContent: "center",
                backgroundColor: colors.accent,
              }}
            >
              <Text style={{ color: colors.accentForeground ?? colors.surface0, fontSize: sm, fontWeight: "700" }}>
                Dispatch task
              </Text>
            </Pressable>
          )}
          {onOpenTransfer && canInspectLive && (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={`Transfer file with ${displayName(node, names)}`}
              onPress={() => onOpenTransfer(node.serverId!)}
              style={{
                minHeight: 36,
                paddingHorizontal: 12,
                borderRadius: 9,
                justifyContent: "center",
                backgroundColor: colors.surface2,
                borderWidth: 1,
                borderColor: colors.border,
              }}
            >
              <Text style={{ color: colors.foreground, fontSize: sm, fontWeight: "600" }}>
                Transfer file
              </Text>
            </Pressable>
          )}
          {info && !info.error && (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={`View projects on ${displayName(node, names)}`}
              onPress={() => onOpenProjectsForHost(node.serverId!)}
              style={{
                minHeight: 36,
                paddingHorizontal: 12,
                borderRadius: 9,
                justifyContent: "center",
                backgroundColor: colors.surface2,
                borderWidth: 1,
                borderColor: colors.border,
              }}
            >
              <Text style={{ color: colors.foreground, fontSize: sm, fontWeight: "600" }}>
                {info.projectCount} {info.projectCount === 1 ? "project" : "projects"}
              </Text>
            </Pressable>
          )}
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={`Add project on ${displayName(node, names)}`}
            onPress={() => onOpenNewProject(node.serverId!)}
            style={{ minHeight: 34, paddingHorizontal: 6, justifyContent: "center" }}
          >
            <Text style={{ color: colors.foregroundMuted, fontSize: xs, fontWeight: "600" }}>+ Add project</Text>
          </Pressable>
        </View>
      )}

      <View style={{ flexDirection: "row", gap: 6, borderBottomWidth: 1, borderColor: colors.border }}>
        {([
          ["live", "Live"],
          ["routes", "Routes"],
          ["config", "Config"],
        ] as const).map(([id, label]) => {
          const active = subTab === id;
          return (
            <Pressable
              key={id}
              accessibilityRole="tab"
              accessibilityLabel={`Inspector tab ${label}`}
              accessibilityState={{ selected: active }}
              onPress={() => setSubTab(id)}
              style={{
                paddingHorizontal: 4,
                paddingVertical: 8,
                marginRight: 10,
                borderBottomWidth: 2,
                borderBottomColor: active ? colors.accent : "transparent",
              }}
            >
              <Text style={{ fontSize: sm, fontWeight: active ? "700" : "500", color: active ? colors.foreground : colors.foregroundMuted }}>
                {label}
              </Text>
            </Pressable>
          );
        })}
      </View>

      {subTab === "live" && (
        <View style={{ gap: 10 }}>
          {canInspectLive && (
            <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
              <View style={{
                flexDirection: "row",
                alignItems: "center",
                gap: 6,
                paddingHorizontal: 9,
                paddingVertical: 4,
                borderRadius: 999,
                backgroundColor: colors.surface0,
                borderWidth: 1,
                borderColor: paused ? colors.border : colors.statusSuccess,
              }}>
                <View style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: paused ? colors.foregroundMuted : colors.statusSuccess }} />
                <Text style={{ fontSize: xs, fontWeight: "600", color: paused ? colors.foregroundMuted : colors.statusSuccess }}>
                  {paused ? "Stream paused" : "Live stream"}
                </Text>
              </View>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={paused ? "Resume live stream" : "Pause live stream"}
                onPress={() => setPaused(!paused)}
                style={{
                  minHeight: 30,
                  paddingHorizontal: 11,
                  borderRadius: 8,
                  justifyContent: "center",
                  backgroundColor: colors.surface2,
                  borderWidth: 1,
                  borderColor: colors.border,
                }}
              >
                <Text style={{ fontSize: xs, color: colors.foreground, fontWeight: "600" }}>
                  {paused ? "Resume" : "Pause"}
                </Text>
              </Pressable>
            </View>
          )}

          {node.linkKind === "app-only" && (
            <Text style={{ fontSize: sm, color: colors.foregroundMuted }}>
              Visible only while the Paseo app is open. No background daemon link to stream live work.
            </Text>
          )}

          {canInspectLive && node.serverId && (
            liveAgents.length === 0 ? (
              <Text style={{ fontSize: sm, color: colors.foregroundMuted }}>
                {inspectQuery.isLoading ? "Loading active sessions…" : "No active agents on this node right now."}
              </Text>
            ) : (
              <View style={{ gap: 8 }}>
                {liveAgents.slice(0, 6).map(agent => (
                  <AgentStreamCard
                    key={agent.id}
                    theme={theme}
                    serverId={node.serverId!}
                    agent={agent}
                    expanded={defaultOpenId === agent.id}
                    paused={paused}
                    nowMs={nowMs}
                    onToggle={() => setExpandedAgentId(defaultOpenId === agent.id ? "__none__" : agent.id)}
                  />
                ))}
              </View>
            )
          )}

          {inspectOk && inspectOk.workspaces.length > 0 && (
            <View style={{ gap: 6, paddingTop: 4 }}>
              <Text style={{ color: colors.foreground, fontSize: sm, fontWeight: "700" }}>Workspaces</Text>
              {inspectOk.workspaces.slice(0, 5).map(ws => {
                const add = ws.diffStat?.additions ?? 0;
                const del = ws.diffStat?.deletions ?? 0;
                const total = add + del;
                const addPct = total > 0 ? Math.round((add / total) * 100) : 0;
                return (
                  <View key={ws.id} style={{ gap: 4, borderTopWidth: 1, borderColor: colors.border, paddingTop: 7 }}>
                    <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 6 }}>
                      <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flexShrink: 1 }}>
                        <View style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: toneColor(theme, workspaceTone(ws)) }} />
                        <Text numberOfLines={1} style={{ color: colors.foreground, fontSize: sm, fontWeight: "600", flexShrink: 1 }}>
                          {ws.projectName}
                        </Text>
                      </View>
                      <Text style={mono}>
                        {ws.branch ? `${ws.branch} ` : ""}
                        {total > 0 ? `+${add} -${del}` : ws.status}
                      </Text>
                    </View>
                    {total > 0 && (
                      <View style={{ height: 3, borderRadius: 2, backgroundColor: colors.statusDanger, overflow: "hidden", flexDirection: "row" }}>
                        <View style={{ width: `${addPct}%`, height: 3, backgroundColor: colors.statusSuccess }} />
                      </View>
                    )}
                  </View>
                );
              })}
            </View>
          )}

          {info && !info.error && (
            <View style={{ gap: 4, paddingTop: 4 }}>
              <Text style={{ color: colors.foreground, fontSize: sm, fontWeight: "700" }}>
                {readyProviders.length > 0 ? "Ready Providers" : "No ready providers"}
              </Text>
              {readyProviders.map(p => {
                const open = openProvider === p.id;
                return (
                  <View key={p.id} style={{ borderTopWidth: 1, borderColor: colors.border }}>
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel={`Inspect provider · ${p.id}`}
                      accessibilityState={{ expanded: open }}
                      onPress={() => setOpenProvider(open ? "" : p.id)}
                      style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", minHeight: 36, gap: 6 }}
                    >
                      <Text style={{ color: colors.foreground, fontSize: sm, fontWeight: "600" }}>
                        {open ? "▾ " : "▸ "}{p.id}
                      </Text>
                      <Text style={{ fontSize: xs, color: colors.statusSuccess, fontWeight: "600" }}>
                        {p.defaultModel ?? "Ready"}
                      </Text>
                    </Pressable>
                    {open && (
                      <View style={{ paddingBottom: 8, gap: 3 }}>
                        {p.modes.length > 0 && <Text selectable style={mono}>Modes · {p.modes.join(", ")}</Text>}
                        <Text selectable style={mono}>{p.models.join(" · ") || "No selectable models"}</Text>
                      </View>
                    )}
                  </View>
                );
              })}
            </View>
          )}
        </View>
      )}

      {subTab === "routes" && (
        <View style={{ gap: 6 }}>
          {peers.length === 0 ? (
            <Text style={{ fontSize: sm, color: colors.foregroundMuted }}>No other peers known yet.</Text>
          ) : peers.map(peer => {
            const peerId = peer.serverId!;
            const out = legBadge(node.serverId ? edgeMap.get(`${node.serverId}\0${peerId}`) : undefined);
            const inc = legBadge(node.serverId ? edgeMap.get(`${peerId}\0${node.serverId}`) : undefined);
            return (
              <View
                key={peerId}
                style={{
                  borderWidth: 1,
                  borderColor: colors.border,
                  borderRadius: 10,
                  backgroundColor: colors.surface0,
                  paddingHorizontal: 11,
                  paddingVertical: 9,
                  flexDirection: "row",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: 6,
                }}
              >
                <Pressable accessibilityRole="button" accessibilityLabel={`Jump to ${displayName(peer, names)}`} onPress={() => onSelectMachine(peerId)} style={{ flexShrink: 1 }}>
                  <Text numberOfLines={1} style={{ color: colors.foreground, fontSize: sm, fontWeight: "600" }}>
                    {displayName(peer, names)}
                  </Text>
                </Pressable>
                {node.serverId && (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={`Inspect link ${displayName(node, names)} and ${displayName(peer, names)}`}
                    onPress={() => onSelectPair(node.serverId!, peerId)}
                    style={{ flexDirection: "row", alignItems: "center", gap: 6 }}
                  >
                    <Text style={{ fontFamily: "monospace", fontSize: xs, fontWeight: "700", color: toneColor(theme, out.tone) }}>→{out.text}</Text>
                    <Text style={{ fontFamily: "monospace", fontSize: xs, fontWeight: "700", color: toneColor(theme, inc.tone) }}>←{inc.text}</Text>
                  </Pressable>
                )}
              </View>
            );
          })}
        </View>
      )}

      {subTab === "config" && (
        <View style={{ gap: 12 }}>
          {node.serverId ? (
            <>
              <RenameMachine machineId={node.serverId} reported={node.name} theme={theme} preferences={names} />
              {onUpdateRouting && (
                <View style={{ borderTopWidth: 1, borderColor: colors.border, paddingTop: 10, gap: 10 }}>
                  <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 6 }}>
                    <Text style={{ color: colors.foreground, fontSize: sm, fontWeight: "600" }}>Host routing policy</Text>
                    <Text style={{ color: colors.foregroundMuted, fontSize: xs }}>Coordinator-local</Text>
                  </View>
                  <Text style={{ color: colors.foregroundMuted, fontSize: xs }}>
                    Saved in local routing.json on this coordinator daemon (not replicated to peers).
                  </Text>

                  <View style={{ gap: 5 }}>
                    <Text style={{ color: colors.foregroundMuted, fontSize: xs, fontWeight: "600" }}>Role</Text>
                    <View style={{ flexDirection: "row", gap: 6 }}>
                      {([
                        ["coordinator", "Coordinator"],
                        ["worker", "Worker"],
                        ["reserved", "Reserved"],
                      ] as const).map(([roleId, label]) => {
                        const active = effectiveRole === roleId;
                        return (
                          <Pressable
                            key={roleId}
                            accessibilityRole="button"
                            accessibilityLabel={`Set role ${label}`}
                            accessibilityState={{ selected: active }}
                            disabled={savingPolicy}
                            onPress={() => {
                              const patch: HostRoutingPatch = { role: roleId };
                              if (roleId === "reserved") patch.maxConcurrent = 0;
                              else if (effectiveCap === 0) patch.maxConcurrent = null;
                              void saveRoutingPatch(patch);
                            }}
                            style={{
                              flex: 1,
                              minHeight: 32,
                              borderRadius: 8,
                              alignItems: "center",
                              justifyContent: "center",
                              borderWidth: 1,
                              borderColor: active ? colors.accent : colors.border,
                              backgroundColor: active ? colors.surface2 : colors.surface0,
                              opacity: savingPolicy ? 0.6 : 1,
                            }}
                          >
                            <Text style={{ fontSize: xs, fontWeight: "600", color: active ? colors.accent : colors.foreground }}>
                              {label}
                            </Text>
                          </Pressable>
                        );
                      })}
                    </View>
                  </View>

                  <View style={{ gap: 5 }}>
                    <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center" }}>
                      <Text style={{ color: colors.foregroundMuted, fontSize: xs, fontWeight: "600" }}>OS</Text>
                      <Text style={{ color: colors.foregroundMuted, fontSize: xs, fontFamily: "monospace" }}>
                        {isSelf ? "auto · node:os" : (effectiveOs ? "explicit" : "unset")}
                      </Text>
                    </View>
                    {isSelf ? (
                      <Text style={{ color: colors.foreground, fontSize: xs, fontFamily: "monospace" }}>
                        {effectiveOs ?? "unknown"}
                      </Text>
                    ) : (
                      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 5 }}>
                        {([
                          [null, "Unset"],
                          ["darwin", "macOS"],
                          ["win32", "Windows"],
                          ["linux", "Linux"],
                        ] as ReadonlyArray<readonly [HostOs | null, string]>).map(([osVal, label]) => {
                          const active = (effectiveOs ?? null) === osVal;
                          return (
                            <Pressable
                              key={label}
                              accessibilityRole="button"
                              accessibilityLabel={`Set OS ${label}`}
                              accessibilityState={{ selected: active }}
                              disabled={savingPolicy}
                              onPress={() => void saveRoutingPatch({ os: osVal })}
                              style={{
                                paddingHorizontal: 9,
                                paddingVertical: 5,
                                borderRadius: 8,
                                borderWidth: 1,
                                borderColor: active ? colors.accent : colors.border,
                                backgroundColor: active ? colors.surface2 : colors.surface0,
                                opacity: savingPolicy ? 0.6 : 1,
                              }}
                            >
                              <Text style={{ fontSize: xs, fontWeight: "600", color: active ? colors.accent : colors.foreground }}>
                                {label}
                              </Text>
                            </Pressable>
                          );
                        })}
                      </View>
                    )}
                  </View>

                  <View style={{ gap: 5 }}>
                    <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center" }}>
                      <Text style={{ color: colors.foregroundMuted, fontSize: xs, fontWeight: "600" }}>Arch</Text>
                      <Text style={{ color: colors.foregroundMuted, fontSize: xs, fontFamily: "monospace" }}>
                        {isSelf ? "auto · node:os" : (effectiveArch ? "explicit" : "unset")}
                      </Text>
                    </View>
                    {isSelf ? (
                      <Text style={{ color: colors.foreground, fontSize: xs, fontFamily: "monospace" }}>
                        {effectiveArch ?? "unknown"}
                      </Text>
                    ) : (
                      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 5 }}>
                        {([
                          [null, "Unset"],
                          ["arm64", "arm64"],
                          ["x64", "x64"],
                        ] as ReadonlyArray<readonly [HostArch | null, string]>).map(([archVal, label]) => {
                          const active = (effectiveArch ?? null) === archVal;
                          return (
                            <Pressable
                              key={label}
                              accessibilityRole="button"
                              accessibilityLabel={`Set Arch ${label}`}
                              accessibilityState={{ selected: active }}
                              disabled={savingPolicy}
                              onPress={() => void saveRoutingPatch({ arch: archVal })}
                              style={{
                                paddingHorizontal: 9,
                                paddingVertical: 5,
                                borderRadius: 8,
                                borderWidth: 1,
                                borderColor: active ? colors.accent : colors.border,
                                backgroundColor: active ? colors.surface2 : colors.surface0,
                                opacity: savingPolicy ? 0.6 : 1,
                              }}
                            >
                              <Text style={{ fontSize: xs, fontWeight: "600", color: active ? colors.accent : colors.foreground }}>
                                {label}
                              </Text>
                            </Pressable>
                          );
                        })}
                      </View>
                    )}
                  </View>

                  <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                    <View style={{ flexShrink: 1 }}>
                      <Text style={{ color: colors.foreground, fontSize: xs, fontWeight: "600" }}>Max concurrent</Text>
                      <Text style={{ color: colors.foregroundMuted, fontSize: xs }}>
                        Running + initializing + waiting permission
                      </Text>
                    </View>
                    <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                      <Pressable
                        accessibilityRole="button"
                        accessibilityLabel="Decrease max concurrent"
                        disabled={savingPolicy || effectiveCap <= 0}
                        onPress={() => void saveRoutingPatch({ maxConcurrent: Math.max(0, effectiveCap - 1) })}
                        style={{
                          width: 30,
                          height: 30,
                          borderRadius: 8,
                          alignItems: "center",
                          justifyContent: "center",
                          borderWidth: 1,
                          borderColor: colors.border,
                          backgroundColor: colors.surface0,
                          opacity: savingPolicy || effectiveCap <= 0 ? 0.45 : 1,
                        }}
                      >
                        <Text style={{ color: colors.foreground, fontSize: sm, fontWeight: "700" }}>−</Text>
                      </Pressable>
                      <Text style={{ minWidth: 24, textAlign: "center", fontFamily: "monospace", fontSize: sm, fontWeight: "700", color: colors.foreground }}>
                        {effectiveCap}
                      </Text>
                      <Pressable
                        accessibilityRole="button"
                        accessibilityLabel="Increase max concurrent"
                        disabled={savingPolicy || effectiveCap >= 16}
                        onPress={() => void saveRoutingPatch({ maxConcurrent: Math.min(16, effectiveCap + 1) })}
                        style={{
                          width: 30,
                          height: 30,
                          borderRadius: 8,
                          alignItems: "center",
                          justifyContent: "center",
                          borderWidth: 1,
                          borderColor: colors.border,
                          backgroundColor: colors.surface0,
                          opacity: savingPolicy || effectiveCap >= 16 ? 0.45 : 1,
                        }}
                      >
                        <Text style={{ color: colors.foreground, fontSize: sm, fontWeight: "700" }}>+</Text>
                      </Pressable>
                    </View>
                  </View>

                  <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                    <View style={{ flexShrink: 1 }}>
                      <Text style={{ color: colors.foreground, fontSize: xs, fontWeight: "600" }}>Drain host</Text>
                      <Text style={{ color: colors.foregroundMuted, fontSize: xs }}>
                        Pause new dispatches without disconnecting
                      </Text>
                    </View>
                    <Pressable
                      accessibilityRole="switch"
                      accessibilityLabel="Drain host"
                      accessibilityState={{ checked: isDraining }}
                      disabled={savingPolicy}
                      onPress={() => void saveRoutingPatch({ drain: !isDraining })}
                      style={{
                        paddingHorizontal: 10,
                        paddingVertical: 5,
                        borderRadius: 999,
                        borderWidth: 1,
                        borderColor: isDraining ? colors.statusWarning : colors.border,
                        backgroundColor: isDraining ? colors.surface2 : colors.surface0,
                        opacity: savingPolicy ? 0.6 : 1,
                      }}
                    >
                      <Text style={{ fontSize: xs, fontWeight: "700", color: isDraining ? colors.statusWarning : colors.foregroundMuted }}>
                        {isDraining ? "Draining" : "Active"}
                      </Text>
                    </Pressable>
                  </View>

                  <RepoProvisionPolicyControls
                    key={node.serverId}
                    theme={theme}
                    routingPolicy={routingPolicy}
                    savingPolicy={savingPolicy}
                    onSavePatch={saveRoutingPatch}
                  />

                  {policyError ? <Text style={{ fontSize: xs, color: colors.statusDanger }}>{policyError}</Text> : null}
                </View>
              )}
              <View style={{ borderTopWidth: 1, borderColor: colors.border, paddingTop: 10, gap: 8 }}>
                <Text style={{ color: colors.foreground, fontSize: sm, fontWeight: "600" }}>Routing tags</Text>
                <View style={row}>
                  {(node.tags ?? []).map(tag => (
                    <Pressable
                      key={tag}
                      accessibilityRole="button"
                      accessibilityLabel={`Remove tag ${tag}`}
                      disabled={savingTags}
                      onPress={() => void removeTag(tag)}
                      style={{
                        flexDirection: "row",
                        alignItems: "center",
                        gap: 4,
                        paddingHorizontal: 9,
                        paddingVertical: 4,
                        borderRadius: 999,
                        backgroundColor: colors.surface0,
                        borderWidth: 1,
                        borderColor: colors.border,
                      }}
                    >
                      <Text style={{ fontFamily: "monospace", fontSize: xs, color: colors.accent }}>#{tag}</Text>
                      <Icon name="X" size={10} color={colors.foregroundMuted} />
                    </Pressable>
                  ))}
                </View>
                <View style={{ flexDirection: "row", gap: 6 }}>
                  <TextInput
                    accessibilityLabel={`New tag for ${displayName(node, names)}`}
                    placeholder="linux, build, gpu"
                    placeholderTextColor={colors.foregroundMuted}
                    value={newTag}
                    onChangeText={setNewTag}
                    style={{
                      flex: 1,
                      color: colors.foreground,
                      fontSize: sm,
                      paddingHorizontal: 10,
                      paddingVertical: 7,
                      backgroundColor: colors.surface0,
                      borderRadius: 8,
                      borderWidth: 1,
                      borderColor: colors.border,
                    }}
                  />
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel="Add tag"
                    disabled={savingTags || !newTag.trim()}
                    onPress={() => void addTag()}
                    style={{
                      paddingHorizontal: 12,
                      borderRadius: 8,
                      justifyContent: "center",
                      backgroundColor: colors.surface2,
                      borderWidth: 1,
                      borderColor: colors.border,
                      opacity: savingTags || !newTag.trim() ? 0.5 : 1,
                    }}
                  >
                    <Text style={{ fontSize: xs, color: colors.foreground, fontWeight: "600" }}>+ Add</Text>
                  </Pressable>
                </View>
                {tagError ? <Text style={{ fontSize: xs, color: colors.statusDanger }}>{tagError}</Text> : null}
              </View>
            </>
          ) : (
            <Text style={{ fontSize: sm, color: colors.foregroundMuted }}>Server ID unavailable.</Text>
          )}
        </View>
      )}
    </View>
  );
}

function LinkDetailPanel({
  pair,
  edges,
  theme,
  nameFor,
  onClose,
  onSelectMachine,
}: {
  pair: { a: string; b: string };
  edges: readonly PaseoMeshEdge[];
  theme: Theme;
  nameFor: (id: string) => string;
  onClose: () => void;
  onSelectMachine: (serverId: string) => void;
}) {
  const { colors, fontSize } = theme;
  const sm = fontSize?.sm ?? 12;
  const xs = Math.max(10, sm - 1);
  const base = fontSize?.base ?? 14;
  const mono = { color: colors.foreground, fontSize: xs, fontFamily: "monospace" };

  const edgeAB = edges.find(e => e.from === pair.a && e.to === pair.b);
  const edgeBA = edges.find(e => e.from === pair.b && e.to === pair.a);
  const ab = legBadge(edgeAB);
  const ba = legBadge(edgeBA);
  const needsPair = edgeAB?.status !== "online" || edgeBA?.status !== "online";
  const usesRelay = edgeAB?.routeKind === "relay" || edgeBA?.routeKind === "relay";

  return (
    <View style={{ gap: 12 }}>
      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
        <Text accessibilityRole="header" numberOfLines={1} style={{ color: colors.foreground, fontSize: base + 1, fontWeight: "700", flexShrink: 1 }}>
          {nameFor(pair.a)} ⇄ {nameFor(pair.b)}
        </Text>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Close link inspector"
          onPress={onClose}
          style={{
            width: 32,
            height: 32,
            borderRadius: 9,
            alignItems: "center",
            justifyContent: "center",
            backgroundColor: colors.surface2,
            borderWidth: 1,
            borderColor: colors.border,
          }}
        >
          <Icon name="X" size={14} color={colors.foregroundMuted} />
        </Pressable>
      </View>

      {([
        { from: pair.a, to: pair.b, edge: edgeAB, info: ab },
        { from: pair.b, to: pair.a, edge: edgeBA, info: ba },
      ] as const).map(leg => (
        <View
          key={`${leg.from}\0${leg.to}`}
          style={{
            borderWidth: 1,
            borderColor: colors.border,
            borderRadius: 10,
            padding: 11,
            gap: 4,
            backgroundColor: colors.surface0,
          }}
        >
          <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 6 }}>
            <Text numberOfLines={1} style={{ color: colors.foreground, fontSize: sm, fontWeight: "600", flexShrink: 1 }}>
              {nameFor(leg.from)} → {nameFor(leg.to)}
            </Text>
            <StatusPill theme={theme} dot tone={leg.info.tone} label={leg.info.text} mono />
          </View>
          <Text style={{ color: colors.foregroundMuted, fontSize: xs }}>
            {leg.info.detail}{leg.edge?.observedVia ? ` · observed via ${leg.edge.observedVia}` : ""}
          </Text>
        </View>
      ))}

      {needsPair ? (
        <View style={{ borderWidth: 1, borderColor: colors.border, borderRadius: 10, padding: 11, gap: 4, backgroundColor: colors.surface0 }}>
          <Text style={{ color: colors.foreground, fontSize: sm, fontWeight: "600" }}>Repair this route</Text>
          <Text selectable style={mono}>paseo pair  # on target</Text>
          <Text selectable style={mono}>paseo host add &lt;url&gt; --label &lt;name&gt;  # on source</Text>
        </View>
      ) : usesRelay ? (
        <Text style={{ color: colors.foregroundMuted, fontSize: xs }}>
          Both directions are online via relay. Re-linking via Tailscale removes relay latency when both hosts share a tailnet.
        </Text>
      ) : null}

      <View style={{ flexDirection: "row", gap: 8 }}>
        {[pair.a, pair.b].map(id => (
          <Pressable
            key={id}
            accessibilityRole="button"
            accessibilityLabel={`Inspect ${nameFor(id)}`}
            onPress={() => onSelectMachine(id)}
            style={{
              flex: 1,
              minHeight: 36,
              borderRadius: 9,
              alignItems: "center",
              justifyContent: "center",
              backgroundColor: colors.surface2,
              borderWidth: 1,
              borderColor: colors.border,
            }}
          >
            <Text numberOfLines={1} style={{ color: colors.foreground, fontSize: xs, fontWeight: "600" }}>
              Inspect {nameFor(id)}
            </Text>
          </Pressable>
        ))}
      </View>
    </View>
  );
}

export function MachineInspector({
  host,
  nodes,
  edges,
  fleetByHost,
  nowMs,
  theme,
  names,
  selectedNode,
  selectedPair,
  initialExpandedAgentId,
  nameFor,
  onSelectMachine,
  onSelectPair,
  onClearSelection,
  onOpenProjectsForHost,
  onOpenDispatch,
  onOpenTransfer,
  onOpenNewProject,
  onSaveTags,
  routingPolicyByServerId,
  routingDefaults,
  onUpdateRouting,
}: Pick<PluginScreenProps, "host" | "theme"> & {
  nodes: readonly PaseoNodeEntry[];
  edges: readonly PaseoMeshEdge[];
  fleetByHost: ReadonlyMap<string, FleetLiveEvent>;
  nowMs: number;
  names: Names;
  selectedNode?: PaseoNodeEntry;
  selectedPair?: { a: string; b: string };
  initialExpandedAgentId?: string;
  nameFor: (id: string) => string;
  onSelectMachine: (serverId: string) => void;
  onSelectPair: (a: string, b: string) => void;
  onClearSelection: () => void;
  onOpenProjectsForHost: (serverId: string) => void;
  onOpenDispatch: (serverId: string) => void;
  onOpenTransfer?: (serverId: string) => void;
  onOpenNewProject: (serverId: string) => void;
  onSaveTags: (serverId: string, tags: string[]) => Promise<void>;
  routingPolicyByServerId?: Readonly<Record<string, HostRoutingPolicy>>;
  routingDefaults?: RoutingPolicyDefaults;
  onUpdateRouting?: (serverId: string, patch: HostRoutingPatch) => Promise<void>;
}) {
  const { colors } = theme;
  return (
    <View style={{
      backgroundColor: colors.surface1,
      borderWidth: 1,
      borderColor: colors.border,
      borderRadius: 18,
      padding: 16,
      gap: 12,
    }}>
      {selectedNode ? (
        <MachineDetailPanel
          key={selectedNode.serverId ?? selectedNode.name}
          host={host}
          node={selectedNode}
          nodes={nodes}
          edges={edges}
          liveEvent={selectedNode.serverId ? fleetByHost.get(selectedNode.serverId) : undefined}
          nowMs={nowMs}
          theme={theme}
          names={names}
          initialExpandedAgentId={initialExpandedAgentId}
          onClose={onClearSelection}
          onSelectMachine={onSelectMachine}
          onSelectPair={onSelectPair}
          onOpenProjectsForHost={onOpenProjectsForHost}
          onOpenDispatch={onOpenDispatch}
          onOpenTransfer={onOpenTransfer}
          onOpenNewProject={onOpenNewProject}
          onSaveTags={onSaveTags}
          routingPolicy={selectedNode.serverId ? routingPolicyByServerId?.[selectedNode.serverId] : undefined}
          routingDefaults={routingDefaults}
          onUpdateRouting={onUpdateRouting}
        />
      ) : selectedPair ? (
        <LinkDetailPanel
          pair={selectedPair}
          edges={edges}
          theme={theme}
          nameFor={nameFor}
          onClose={onClearSelection}
          onSelectMachine={onSelectMachine}
        />
      ) : null}
    </View>
  );
}
