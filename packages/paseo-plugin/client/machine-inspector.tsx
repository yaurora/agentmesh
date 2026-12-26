import { useState } from "react";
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

function agentStatusMeta(agent: FleetLiveAgent): { dotTone: Tone; statusLabel: string } {
  if (agent.status === "error") return { dotTone: "danger", statusLabel: "Error" };
  if (agent.attentionReason === "permission") return { dotTone: "warning", statusLabel: "Waiting permission" };
  if (agent.status === "running" || agent.status === "initializing") return { dotTone: "accent", statusLabel: "Running" };
  return { dotTone: "success", statusLabel: "Idle" };
}

function formatStreamUsage(usage: { inputTokens?: number; outputTokens?: number } | undefined, paused: boolean): string {
  if (!usage) return paused ? "Paused" : "Live · Paseo timeline stream";
  const parts: string[] = [];
  if (usage.inputTokens) parts.push(`${(usage.inputTokens / 1000).toFixed(1)}k in`);
  if (usage.outputTokens) parts.push(`${(usage.outputTokens / 1000).toFixed(1)}k out`);
  return parts.join(" · ");
}

function AgentStreamBody({
  theme,
  entries,
  unavailable,
  paused,
  usage,
}: {
  theme: Theme;
  entries: readonly TimelineEventEntry[];
  unavailable: boolean;
  paused: boolean;
  usage?: { inputTokens?: number; outputTokens?: number };
}) {
  const { colors, fontSize } = theme;
  const xs = Math.max(10, (fontSize?.sm ?? 12) - 1);
  return (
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
          {formatStreamUsage(usage, paused)}
        </Text>
        {usage && (
          <Text style={{ fontSize: xs, color: colors.foregroundMuted }}>
            {paused ? "Paused" : "Paseo stream"}
          </Text>
        )}
      </View>
    </View>
  );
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
  const { dotTone, statusLabel } = agentStatusMeta(agent);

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
            {statusLabel}
          </Text>
        </View>
      </Pressable>

      {expanded && (
        <AgentStreamBody theme={theme} entries={entries} unavailable={unavailable} paused={paused} usage={usage} />
      )}
    </View>
  );
}

function parseReposRootDraft(draft: string): { ok: true; value: string | null } | { ok: false; error: string } {
  const trimmed = draft.trim();
  if (!trimmed) return { ok: true, value: null };
  const parsed = reposRootSchema.safeParse(trimmed);
  if (!parsed.success) return { ok: false, error: "Invalid path (no '..' traversal, leading '-', or control chars)." };
  return { ok: true, value: parsed.data };
}

function AutoRegisterProvisionSwitch({
  theme,
  autoRegister,
  savingPolicy,
  onToggle,
}: {
  theme: Theme;
  autoRegister: boolean;
  savingPolicy: boolean;
  onToggle: () => void;
}) {
  const { colors, fontSize } = theme;
  const xs = Math.max(10, (fontSize?.sm ?? 12) - 1);
  return (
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
        onPress={onToggle}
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
  const savedRoot = routingPolicy?.reposRoot ?? "";
  const [draftRoot, setDraftRoot] = useState(savedRoot);
  const [dirty, setDirty] = useState(false);
  const [prevSavedRoot, setPrevSavedRoot] = useState(savedRoot);
  const [rootErr, setRootErr] = useState("");
  if (savedRoot !== prevSavedRoot) {
    setPrevSavedRoot(savedRoot);
    if (!dirty) setDraftRoot(savedRoot);
  }
  const { colors, fontSize } = theme;
  const xs = Math.max(10, (fontSize?.sm ?? 12) - 1);
  const autoRegister = routingPolicy?.registerProvisionedRepos === true;

  async function saveRoot() {
    const res = parseReposRootDraft(draftRoot);
    if (!res.ok) {
      setRootErr(res.error);
      return;
    }
    setRootErr("");
    await onSavePatch({ reposRoot: res.value });
    setDirty(false);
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
            onChangeText={v => { setDraftRoot(v); setDirty(true); setRootErr(""); }}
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

      <AutoRegisterProvisionSwitch
        theme={theme}
        autoRegister={autoRegister}
        savingPolicy={savingPolicy}
        onToggle={() => void onSavePatch({ registerProvisionedRepos: !autoRegister })}
      />
    </View>
  );
}

function MachineHeaderBlock({
  theme,
  node,
  names,
  platform,
  copiedId,
  onCopyServerId,
  onClose,
}: {
  theme: Theme;
  node: PaseoNodeEntry;
  names: Names;
  platform: string;
  copiedId: boolean;
  onCopyServerId: () => void;
  onClose: () => void;
}) {
  const { colors, fontSize } = theme;
  const sm = fontSize?.sm ?? 12;
  const xs = Math.max(10, sm - 1);
  const base = fontSize?.base ?? 14;
  const badge = statusBadge(node);
  const routeSuffix = node.routeKind && node.routeKind !== "unknown" ? ` · ${node.routeKind}` : "";
  return (
    <>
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
              {badge.label}{platform ? ` · ${platform}` : ""}{routeSuffix}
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
          onPress={onCopyServerId}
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
          <Text selectable style={{ color: colors.foregroundMuted, fontSize: xs, fontFamily: "monospace" }}>{node.serverId}</Text>
          <Icon name={copiedId ? "Check" : "Copy"} size={11} color={copiedId ? colors.statusSuccess : colors.foregroundMuted} />
        </Pressable>
      )}
    </>
  );
}

function MachineActionsRow({
  theme,
  node,
  names,
  canInspectLive,
  hasReadyProviders,
  projectCount,
  onOpenDispatch,
  onOpenTransfer,
  onOpenProjectsForHost,
  onOpenNewProject,
}: {
  theme: Theme;
  node: PaseoNodeEntry;
  names: Names;
  canInspectLive: boolean;
  hasReadyProviders: boolean;
  projectCount?: number;
  onOpenDispatch: (serverId: string) => void;
  onOpenTransfer?: (serverId: string) => void;
  onOpenProjectsForHost: (serverId: string) => void;
  onOpenNewProject: (serverId: string) => void;
}) {
  if (!node.serverId) return null;
  const { colors, fontSize } = theme;
  const sm = fontSize?.sm ?? 12;
  const xs = Math.max(10, sm - 1);
  const label = displayName(node, names);
  return (
    <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 8 }}>
      {hasReadyProviders && canInspectLive && (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`Dispatch task to ${label}`}
          onPress={() => onOpenDispatch(node.serverId!)}
          style={{ minHeight: 36, paddingHorizontal: 14, borderRadius: 9, justifyContent: "center", backgroundColor: colors.accent }}
        >
          <Text style={{ color: colors.accentForeground ?? colors.surface0, fontSize: sm, fontWeight: "700" }}>Dispatch task</Text>
        </Pressable>
      )}
      {onOpenTransfer && canInspectLive && (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`Transfer file with ${label}`}
          onPress={() => onOpenTransfer(node.serverId!)}
          style={{ minHeight: 36, paddingHorizontal: 12, borderRadius: 9, justifyContent: "center", backgroundColor: colors.surface2, borderWidth: 1, borderColor: colors.border }}
        >
          <Text style={{ color: colors.foreground, fontSize: sm, fontWeight: "600" }}>Transfer file</Text>
        </Pressable>
      )}
      {projectCount !== undefined && (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`View projects on ${label}`}
          onPress={() => onOpenProjectsForHost(node.serverId!)}
          style={{ minHeight: 36, paddingHorizontal: 12, borderRadius: 9, justifyContent: "center", backgroundColor: colors.surface2, borderWidth: 1, borderColor: colors.border }}
        >
          <Text style={{ color: colors.foreground, fontSize: sm, fontWeight: "600" }}>
            {projectCount} {projectCount === 1 ? "project" : "projects"}
          </Text>
        </Pressable>
      )}
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`Add project on ${label}`}
        onPress={() => onOpenNewProject(node.serverId!)}
        style={{ minHeight: 34, paddingHorizontal: 6, justifyContent: "center" }}
      >
        <Text style={{ color: colors.foregroundMuted, fontSize: xs, fontWeight: "600" }}>+ Add project</Text>
      </Pressable>
    </View>
  );
}

function MachineWorkspacesList({ theme, workspaces }: { theme: Theme; workspaces: readonly HostWorkspaceSummary[] }) {
  if (workspaces.length === 0) return null;
  const { colors, fontSize } = theme;
  const sm = fontSize?.sm ?? 12;
  const xs = Math.max(10, sm - 1);
  const mono = { color: colors.foregroundMuted, fontSize: xs, fontFamily: "monospace" };
  return (
    <View style={{ gap: 6, paddingTop: 4 }}>
      <Text style={{ color: colors.foreground, fontSize: sm, fontWeight: "700" }}>Workspaces</Text>
      {workspaces.slice(0, 5).map(ws => {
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
  );
}

function MachineProvidersList({
  theme,
  readyProviders,
  openProvider,
  onToggleProvider,
}: {
  theme: Theme;
  readyProviders: readonly { id: string; defaultModel?: string; modes: string[]; models: string[] }[];
  openProvider: string;
  onToggleProvider: (id: string) => void;
}) {
  const { colors, fontSize } = theme;
  const sm = fontSize?.sm ?? 12;
  const xs = Math.max(10, sm - 1);
  const mono = { color: colors.foregroundMuted, fontSize: xs, fontFamily: "monospace" };
  return (
    <View style={{ gap: 4, paddingTop: 4 }}>
      <Text style={{ color: colors.foreground, fontSize: sm, fontWeight: "700" }}>
        {readyProviders.length > 0 ? "Ready Providers" : "No ready providers"}
      </Text>
      {readyProviders.map(p => {
        const isOpen = openProvider === p.id;
        return (
          <View key={p.id} style={{ borderTopWidth: 1, borderColor: colors.border }}>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={`Inspect provider · ${p.id}`}
              accessibilityState={{ expanded: isOpen }}
              onPress={() => onToggleProvider(isOpen ? "" : p.id)}
              style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", minHeight: 36, gap: 6 }}
            >
              <Text style={{ color: colors.foreground, fontSize: sm, fontWeight: "600" }}>
                {isOpen ? "▾ " : "▸ "}{p.id}
              </Text>
              <Text style={{ fontSize: xs, color: colors.statusSuccess, fontWeight: "600" }}>
                {p.defaultModel ?? "Ready"}
              </Text>
            </Pressable>
            {isOpen && (
              <View style={{ paddingBottom: 8, gap: 3 }}>
                {p.modes.length > 0 && <Text selectable style={mono}>Modes · {p.modes.join(", ")}</Text>}
                <Text selectable style={mono}>{p.models.join(" · ") || "No selectable models"}</Text>
              </View>
            )}
          </View>
        );
      })}
    </View>
  );
}

function StreamStatusHeader({
  theme,
  paused,
  onTogglePaused,
}: {
  theme: Theme;
  paused: boolean;
  onTogglePaused: () => void;
}) {
  const { colors, fontSize } = theme;
  const xs = Math.max(10, (fontSize?.sm ?? 12) - 1);
  const statusColor = paused ? colors.foregroundMuted : colors.statusSuccess;
  return (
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
        <View style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: statusColor }} />
        <Text style={{ fontSize: xs, fontWeight: "600", color: statusColor }}>
          {paused ? "Stream paused" : "Live stream"}
        </Text>
      </View>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={paused ? "Resume live stream" : "Pause live stream"}
        onPress={onTogglePaused}
        style={{ minHeight: 30, paddingHorizontal: 11, borderRadius: 8, justifyContent: "center", backgroundColor: colors.surface2, borderWidth: 1, borderColor: colors.border }}
      >
        <Text style={{ fontSize: xs, color: colors.foreground, fontWeight: "600" }}>{paused ? "Resume" : "Pause"}</Text>
      </Pressable>
    </View>
  );
}

function MachineLiveTab({
  theme,
  node,
  canInspectLive,
  paused,
  onTogglePaused,
  liveAgents,
  isLoadingInspect,
  defaultOpenId,
  nowMs,
  onToggleAgent,
  workspaces,
  showProviders,
  readyProviders,
  openProvider,
  onToggleProvider,
}: {
  theme: Theme;
  node: PaseoNodeEntry;
  canInspectLive: boolean;
  paused: boolean;
  onTogglePaused: () => void;
  liveAgents: readonly FleetLiveAgent[];
  isLoadingInspect: boolean;
  defaultOpenId: string;
  nowMs: number;
  onToggleAgent: (id: string) => void;
  workspaces: readonly HostWorkspaceSummary[];
  showProviders: boolean;
  readyProviders: readonly { id: string; defaultModel?: string; modes: string[]; models: string[] }[];
  openProvider: string;
  onToggleProvider: (id: string) => void;
}) {
  const { colors, fontSize } = theme;
  const sm = fontSize?.sm ?? 12;
  return (
    <View style={{ gap: 10 }}>
      {canInspectLive && <StreamStatusHeader theme={theme} paused={paused} onTogglePaused={onTogglePaused} />}
      {node.linkKind === "app-only" && (
        <Text style={{ fontSize: sm, color: colors.foregroundMuted }}>
          Visible only while the Paseo app is open. No background daemon link to stream live work.
        </Text>
      )}
      {canInspectLive && node.serverId && (
        liveAgents.length === 0 ? (
          <Text style={{ fontSize: sm, color: colors.foregroundMuted }}>
            {isLoadingInspect ? "Loading active sessions…" : "No active agents on this node right now."}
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
                onToggle={() => onToggleAgent(defaultOpenId === agent.id ? "__none__" : agent.id)}
              />
            ))}
          </View>
        )
      )}
      <MachineWorkspacesList theme={theme} workspaces={workspaces} />
      {showProviders && (
        <MachineProvidersList
          theme={theme}
          readyProviders={readyProviders}
          openProvider={openProvider}
          onToggleProvider={onToggleProvider}
        />
      )}
    </View>
  );
}

function MachineRoutesTab({
  theme,
  node,
  peers,
  edgeMap,
  names,
  onSelectMachine,
  onSelectPair,
}: {
  theme: Theme;
  node: PaseoNodeEntry;
  peers: readonly PaseoNodeEntry[];
  edgeMap: ReadonlyMap<string, PaseoMeshEdge>;
  names: Names;
  onSelectMachine: (serverId: string) => void;
  onSelectPair: (a: string, b: string) => void;
}) {
  const { colors, fontSize } = theme;
  const sm = fontSize?.sm ?? 12;
  const xs = Math.max(10, sm - 1);
  return (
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
  );
}

function PlatformOptionRow<T extends string>({
  theme,
  title,
  isSelf,
  currentValue,
  options,
  savingPolicy,
  onSelect,
}: {
  theme: Theme;
  title: string;
  isSelf: boolean;
  currentValue: T | undefined;
  options: ReadonlyArray<readonly [T | null, string]>;
  savingPolicy: boolean;
  onSelect: (value: T | null) => void;
}) {
  const { colors, fontSize } = theme;
  const xs = Math.max(10, (fontSize?.sm ?? 12) - 1);
  return (
    <View style={{ gap: 5 }}>
      <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center" }}>
        <Text style={{ color: colors.foregroundMuted, fontSize: xs, fontWeight: "600" }}>{title}</Text>
        <Text style={{ color: colors.foregroundMuted, fontSize: xs, fontFamily: "monospace" }}>
          {isSelf ? "auto · node:os" : (currentValue ? "explicit" : "unset")}
        </Text>
      </View>
      {isSelf ? (
        <Text style={{ color: colors.foreground, fontSize: xs, fontFamily: "monospace" }}>{currentValue ?? "unknown"}</Text>
      ) : (
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 5 }}>
          {options.map(([optVal, label]) => {
            const active = (currentValue ?? null) === optVal;
            return (
              <Pressable
                key={label}
                accessibilityRole="button"
                accessibilityLabel={`Set ${title} ${label}`}
                accessibilityState={{ selected: active }}
                disabled={savingPolicy}
                onPress={() => onSelect(optVal)}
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
                <Text style={{ fontSize: xs, fontWeight: "600", color: active ? colors.accent : colors.foreground }}>{label}</Text>
              </Pressable>
            );
          })}
        </View>
      )}
    </View>
  );
}

function MachineRoutingPolicySection({
  theme,
  serverId,
  isSelf,
  effectiveRole,
  effectiveCap,
  effectiveOs,
  effectiveArch,
  isDraining,
  routingPolicy,
  savingPolicy,
  policyError,
  onSavePatch,
}: {
  theme: Theme;
  serverId: string;
  isSelf: boolean;
  effectiveRole: HostRole;
  effectiveCap: number;
  effectiveOs?: string;
  effectiveArch?: string;
  isDraining: boolean;
  routingPolicy?: HostRoutingPolicy;
  savingPolicy: boolean;
  policyError: string;
  onSavePatch: (patch: HostRoutingPatch) => Promise<void>;
}) {
  const { colors, fontSize } = theme;
  const sm = fontSize?.sm ?? 12;
  const xs = Math.max(10, sm - 1);
  return (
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
          {([["coordinator", "Coordinator"], ["worker", "Worker"], ["reserved", "Reserved"]] as const).map(([roleId, label]) => {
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
                  void onSavePatch(patch);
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
                <Text style={{ fontSize: xs, fontWeight: "600", color: active ? colors.accent : colors.foreground }}>{label}</Text>
              </Pressable>
            );
          })}
        </View>
      </View>

      <PlatformOptionRow<HostOs>
        theme={theme}
        title="OS"
        isSelf={isSelf}
        currentValue={effectiveOs as HostOs | undefined}
        options={[[null, "Unset"], ["darwin", "macOS"], ["win32", "Windows"], ["linux", "Linux"]]}
        savingPolicy={savingPolicy}
        onSelect={osVal => void onSavePatch({ os: osVal })}
      />

      <PlatformOptionRow<HostArch>
        theme={theme}
        title="Arch"
        isSelf={isSelf}
        currentValue={effectiveArch as HostArch | undefined}
        options={[[null, "Unset"], ["arm64", "arm64"], ["x64", "x64"]]}
        savingPolicy={savingPolicy}
        onSelect={archVal => void onSavePatch({ arch: archVal })}
      />

      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
        <View style={{ flexShrink: 1 }}>
          <Text style={{ color: colors.foreground, fontSize: xs, fontWeight: "600" }}>Max concurrent</Text>
          <Text style={{ color: colors.foregroundMuted, fontSize: xs }}>Running + initializing + waiting permission</Text>
        </View>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Decrease max concurrent"
            disabled={savingPolicy || effectiveCap <= 0}
            onPress={() => void onSavePatch({ maxConcurrent: Math.max(0, effectiveCap - 1) })}
            style={{ width: 30, height: 30, borderRadius: 8, alignItems: "center", justifyContent: "center", borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface0, opacity: savingPolicy || effectiveCap <= 0 ? 0.45 : 1 }}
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
            onPress={() => void onSavePatch({ maxConcurrent: Math.min(16, effectiveCap + 1) })}
            style={{ width: 30, height: 30, borderRadius: 8, alignItems: "center", justifyContent: "center", borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface0, opacity: savingPolicy || effectiveCap >= 16 ? 0.45 : 1 }}
          >
            <Text style={{ color: colors.foreground, fontSize: sm, fontWeight: "700" }}>+</Text>
          </Pressable>
        </View>
      </View>

      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
        <View style={{ flexShrink: 1 }}>
          <Text style={{ color: colors.foreground, fontSize: xs, fontWeight: "600" }}>Drain host</Text>
          <Text style={{ color: colors.foregroundMuted, fontSize: xs }}>Pause new dispatches without disconnecting</Text>
        </View>
        <Pressable
          accessibilityRole="switch"
          accessibilityLabel="Drain host"
          accessibilityState={{ checked: isDraining }}
          disabled={savingPolicy}
          onPress={() => void onSavePatch({ drain: !isDraining })}
          style={{ paddingHorizontal: 10, paddingVertical: 5, borderRadius: 999, borderWidth: 1, borderColor: isDraining ? colors.statusWarning : colors.border, backgroundColor: isDraining ? colors.surface2 : colors.surface0, opacity: savingPolicy ? 0.6 : 1 }}
        >
          <Text style={{ fontSize: xs, fontWeight: "700", color: isDraining ? colors.statusWarning : colors.foregroundMuted }}>
            {isDraining ? "Draining" : "Active"}
          </Text>
        </Pressable>
      </View>

      <RepoProvisionPolicyControls
        key={serverId}
        theme={theme}
        routingPolicy={routingPolicy}
        savingPolicy={savingPolicy}
        onSavePatch={onSavePatch}
      />

      {policyError ? <Text style={{ fontSize: xs, color: colors.statusDanger }}>{policyError}</Text> : null}
    </View>
  );
}

function MachineTagsSection({
  theme,
  node,
  names,
  newTag,
  tagError,
  savingTags,
  onNewTagChange,
  onAddTag,
  onRemoveTag,
}: {
  theme: Theme;
  node: PaseoNodeEntry;
  names: Names;
  newTag: string;
  tagError: string;
  savingTags: boolean;
  onNewTagChange: (v: string) => void;
  onAddTag: () => void;
  onRemoveTag: (tag: string) => void;
}) {
  const { colors, fontSize } = theme;
  const sm = fontSize?.sm ?? 12;
  const xs = Math.max(10, sm - 1);
  return (
    <View style={{ borderTopWidth: 1, borderColor: colors.border, paddingTop: 10, gap: 8 }}>
      <Text style={{ color: colors.foreground, fontSize: sm, fontWeight: "600" }}>Routing tags</Text>
      <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 6 }}>
        {(node.tags ?? []).map(tag => (
          <Pressable
            key={tag}
            accessibilityRole="button"
            accessibilityLabel={`Remove tag ${tag}`}
            disabled={savingTags}
            onPress={() => onRemoveTag(tag)}
            style={{ flexDirection: "row", alignItems: "center", gap: 4, paddingHorizontal: 9, paddingVertical: 4, borderRadius: 999, backgroundColor: colors.surface0, borderWidth: 1, borderColor: colors.border }}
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
          onChangeText={onNewTagChange}
          style={{ flex: 1, color: colors.foreground, fontSize: sm, paddingHorizontal: 10, paddingVertical: 7, backgroundColor: colors.surface0, borderRadius: 8, borderWidth: 1, borderColor: colors.border }}
        />
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Add tag"
          disabled={savingTags || !newTag.trim()}
          onPress={onAddTag}
          style={{ paddingHorizontal: 12, borderRadius: 8, justifyContent: "center", backgroundColor: colors.surface2, borderWidth: 1, borderColor: colors.border, opacity: savingTags || !newTag.trim() ? 0.5 : 1 }}
        >
          <Text style={{ fontSize: xs, color: colors.foreground, fontWeight: "600" }}>+ Add</Text>
        </Pressable>
      </View>
      {tagError ? <Text style={{ fontSize: xs, color: colors.statusDanger }}>{tagError}</Text> : null}
    </View>
  );
}

function resolveDefaultCap(role: HostRole, defaults: RoutingPolicyDefaults | undefined): number {
  if (role === "reserved") return 0;
  return role === "coordinator" ? (defaults?.coordinatorMaxConcurrent ?? 2) : (defaults?.workerMaxConcurrent ?? 3);
}

function MachineSubTabBar({
  theme,
  subTab,
  onSelect,
}: {
  theme: Theme;
  subTab: MachineSubTab;
  onSelect: (tab: MachineSubTab) => void;
}) {
  const { colors, fontSize } = theme;
  const sm = fontSize?.sm ?? 12;
  return (
    <View style={{ flexDirection: "row", gap: 6, borderBottomWidth: 1, borderColor: colors.border }}>
      {([["live", "Live"], ["routes", "Routes"], ["config", "Config"]] as const).map(([id, label]) => {
        const active = subTab === id;
        return (
          <Pressable
            key={id}
            accessibilityRole="tab"
            accessibilityLabel={`Inspector tab ${label}`}
            accessibilityState={{ selected: active }}
            onPress={() => onSelect(id)}
            style={{ paddingHorizontal: 4, paddingVertical: 8, marginRight: 10, borderBottomWidth: 2, borderBottomColor: active ? colors.accent : "transparent" }}
          >
            <Text style={{ fontSize: sm, fontWeight: active ? "700" : "500", color: active ? colors.foreground : colors.foregroundMuted }}>
              {label}
            </Text>
          </Pressable>
        );
      })}
    </View>
  );
}

function MachineConfigTab({
  theme,
  node,
  names,
  isSelf,
  effectiveRole,
  effectiveCap,
  effectiveOs,
  effectiveArch,
  routingPolicy,
  onSaveTags,
  onUpdateRouting,
}: {
  theme: Theme;
  node: PaseoNodeEntry;
  names: Names;
  isSelf: boolean;
  effectiveRole: HostRole;
  effectiveCap: number;
  effectiveOs?: string;
  effectiveArch?: string;
  routingPolicy?: HostRoutingPolicy;
  onSaveTags: (serverId: string, tags: string[]) => Promise<void>;
  onUpdateRouting?: (serverId: string, patch: HostRoutingPatch) => Promise<void>;
}) {
  const [newTag, setNewTag] = useState("");
  const [tagError, setTagError] = useState("");
  const [savingTags, setSavingTags] = useState(false);
  const [savingPolicy, setSavingPolicy] = useState(false);
  const [policyError, setPolicyError] = useState("");
  const { colors, fontSize } = theme;
  const sm = fontSize?.sm ?? 12;

  async function addTag() {
    if (!node.serverId) return;
    const candidate = newTag.trim();
    if (!nodeTagSchema.safeParse(candidate).success) {
      setTagError("Use [A-Za-z0-9_.:-], max 32 chars.");
      return;
    }
    const existing = node.tags ?? [];
    if (existing.includes(candidate)) { setNewTag(""); setTagError(""); return; }
    if (existing.length >= 12) { setTagError("Max 12 tags per host."); return; }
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

  if (!node.serverId) {
    return <Text style={{ fontSize: sm, color: colors.foregroundMuted }}>Server ID unavailable.</Text>;
  }
  return (
    <View style={{ gap: 12 }}>
      <RenameMachine machineId={node.serverId} reported={node.name} theme={theme} preferences={names} />
      {onUpdateRouting && (
        <MachineRoutingPolicySection
          theme={theme}
          serverId={node.serverId}
          isSelf={isSelf}
          effectiveRole={effectiveRole}
          effectiveCap={effectiveCap}
          effectiveOs={effectiveOs}
          effectiveArch={effectiveArch}
          isDraining={routingPolicy?.drain === true}
          routingPolicy={routingPolicy}
          savingPolicy={savingPolicy}
          policyError={policyError}
          onSavePatch={saveRoutingPatch}
        />
      )}
      <MachineTagsSection
        theme={theme}
        node={node}
        names={names}
        newTag={newTag}
        tagError={tagError}
        savingTags={savingTags}
        onNewTagChange={setNewTag}
        onAddTag={() => void addTag()}
        onRemoveTag={tag => void removeTag(tag)}
      />
    </View>
  );
}

function buildFallbackAgents(agents: readonly FleetLiveAgent[] | undefined): FleetLiveAgent[] {
  return (agents ?? []).map(a => ({
    ...a,
    lastStep: a.attentionReason === "permission" ? "Waiting for permission" : a.status === "running" ? "Working…" : undefined,
  }));
}

function canInspectNodeLive(node: PaseoNodeEntry): boolean {
  if (!node.serverId || node.status !== "online" || !node.enabled) return false;
  return node.linkKind === "self" || node.linkKind === "daemon-linked";
}

function deriveEffectivePlatform(
  isSelf: boolean,
  routingPolicy: HostRoutingPolicy | undefined,
  info: PaseoNodeEntry["capabilities"],
) {
  const effectiveOs = isSelf ? (routingPolicy?.os ?? info?.os) : routingPolicy?.os;
  const effectiveArch = isSelf ? (routingPolicy?.arch ?? info?.arch) : routingPolicy?.arch;
  return {
    effectiveOs,
    effectiveArch,
    platform: [effectiveOs, effectiveArch].filter(Boolean).join("/"),
  };
}

function deriveMachineMeta(
  node: PaseoNodeEntry,
  routingPolicy: HostRoutingPolicy | undefined,
  routingDefaults: RoutingPolicyDefaults | undefined,
) {
  const canInspectLive = canInspectNodeLive(node);
  const info = node.status === "online" && node.enabled ? node.capabilities : undefined;
  const readyProviders = info?.providers.filter(p => p.ready) ?? [];
  const isSelf = node.linkKind === "self";
  const effectiveRole: HostRole = routingPolicy?.role ?? (isSelf ? "coordinator" : "worker");
  const effectiveCap = routingPolicy?.maxConcurrent ?? resolveDefaultCap(effectiveRole, routingDefaults);
  const hasCapabilities = Boolean(info && !info.error);
  return {
    canInspectLive,
    readyProviders,
    hasCapabilities,
    projectCount: hasCapabilities ? info!.projectCount : undefined,
    isSelf,
    effectiveRole,
    effectiveCap,
    ...deriveEffectivePlatform(isSelf, routingPolicy, info),
  };
}

function resolveDefaultOpenAgent(
  liveAgents: readonly FleetLiveAgent[],
  expandedState: { propId?: string; picked: string },
  initialExpandedAgentId: string | undefined,
): string {
  const expandedAgentId = expandedState.propId === initialExpandedAgentId
    ? expandedState.picked
    : (initialExpandedAgentId ?? "");
  if (expandedAgentId && liveAgents.some(a => a.id === expandedAgentId)) return expandedAgentId;
  return liveAgents[0]?.id ?? "";
}

function resolveLiveAgents(
  liveEvent: FleetLiveEvent | undefined,
  inspectAgents: readonly FleetLiveAgent[] | undefined,
): readonly FleetLiveAgent[] {
  if (liveEvent && !liveEvent.unavailable) return liveEvent.agents;
  return buildFallbackAgents(inspectAgents);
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
  const [expandedState, setExpandedState] = useState<{ propId?: string; picked: string }>({
    propId: initialExpandedAgentId,
    picked: initialExpandedAgentId ?? "",
  });
  const [openProvider, setOpenProvider] = useState("");
  const [copiedId, setCopiedId] = useState(false);

  const meta = deriveMachineMeta(node, routingPolicy, routingDefaults);
  const inspectQuery = useQuery({
    queryKey: ["agentmesh", host.id, inspectHostRpc.name, node.serverId ?? ""],
    queryFn: () => inspectRpc({ serverId: node.serverId! }),
    enabled: meta.canInspectLive,
    retry: false,
    staleTime: 10_000,
    gcTime: 30_000,
  });

  const inspectOk = inspectQuery.data?.ok ? inspectQuery.data : undefined;
  const liveAgents = resolveLiveAgents(liveEvent, inspectOk?.agents);
  const defaultOpenId = resolveDefaultOpenAgent(liveAgents, expandedState, initialExpandedAgentId);
  const edgeMap = new Map(edges.map(e => [`${e.from}\0${e.to}`, e]));
  const peers = nodes.filter(n => n.serverId !== null && n.serverId !== node.serverId);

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

  return (
    <View style={{ gap: 12 }}>
      <MachineHeaderBlock
        theme={theme}
        node={node}
        names={names}
        platform={meta.platform}
        copiedId={copiedId}
        onCopyServerId={() => void copyServerId()}
        onClose={onClose}
      />
      <MachineActionsRow
        theme={theme}
        node={node}
        names={names}
        canInspectLive={meta.canInspectLive}
        hasReadyProviders={meta.readyProviders.length > 0}
        projectCount={meta.projectCount}
        onOpenDispatch={onOpenDispatch}
        onOpenTransfer={onOpenTransfer}
        onOpenProjectsForHost={onOpenProjectsForHost}
        onOpenNewProject={onOpenNewProject}
      />
      <MachineSubTabBar theme={theme} subTab={subTab} onSelect={setSubTab} />

      {subTab === "live" && (
        <MachineLiveTab
          theme={theme}
          node={node}
          canInspectLive={meta.canInspectLive}
          paused={paused}
          onTogglePaused={() => setPaused(!paused)}
          liveAgents={liveAgents}
          isLoadingInspect={inspectQuery.isLoading}
          defaultOpenId={defaultOpenId}
          nowMs={nowMs}
          onToggleAgent={picked => setExpandedState({ propId: initialExpandedAgentId, picked })}
          workspaces={inspectOk?.workspaces ?? []}
          showProviders={meta.hasCapabilities}
          readyProviders={meta.readyProviders}
          openProvider={openProvider}
          onToggleProvider={setOpenProvider}
        />
      )}

      {subTab === "routes" && (
        <MachineRoutesTab
          theme={theme}
          node={node}
          peers={peers}
          edgeMap={edgeMap}
          names={names}
          onSelectMachine={onSelectMachine}
          onSelectPair={onSelectPair}
        />
      )}

      {subTab === "config" && (
        <MachineConfigTab
          theme={theme}
          node={node}
          names={names}
          isSelf={meta.isSelf}
          effectiveRole={meta.effectiveRole}
          effectiveCap={meta.effectiveCap}
          effectiveOs={meta.effectiveOs}
          effectiveArch={meta.effectiveArch}
          routingPolicy={routingPolicy}
          onSaveTags={onSaveTags}
          onUpdateRouting={onUpdateRouting}
        />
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
