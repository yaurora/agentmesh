import { useState } from "react";
import { ScrollView } from "@getpaseo/plugin/client/ui";
import { Pressable, Text, View } from "react-native";
import type {
  PaseoHostIssue,
  PaseoMeshEdge,
  PaseoMeshTopology,
  PaseoMeshVerdict,
  PaseoNodeEntry,
} from "../shared/paseo-nodes";
import { MeshGraph } from "./mesh-graph";
import { AccentCard, MicroLabel, StatusPill, type Theme, type Tone } from "./pulse";

const verdictMeta: Record<PaseoMeshVerdict, { label: string; tone: Tone; summary: string }> = {
  "full-mesh": {
    label: "Full mesh",
    tone: "success",
    summary: "Every daemon has a verified online link to every other daemon. Losing any one machine keeps the rest connected.",
  },
  redundant: {
    label: "Redundant (no SPOF)",
    tone: "success",
    summary: "No single machine loss disconnects the remaining daemons, though some direct links are still missing.",
  },
  "two-node-link": {
    label: "Two-node link",
    tone: "warning",
    summary: "Both daemons link to each other. Add a third machine to survive a single-host outage.",
  },
  "partial-spof": {
    label: "Single point of failure",
    tone: "danger",
    summary: "Losing the highlighted machine disconnects surviving peers. Add the missing daemon links below.",
  },
  disconnected: {
    label: "Disconnected",
    tone: "danger",
    summary: "No verified online daemon-to-daemon links were found.",
  },
  "single-node": {
    label: "Single node",
    tone: "neutral",
    summary: "Only this Paseo host is known. Link another daemon to form a mesh.",
  },
  incomplete: {
    label: "Incomplete",
    tone: "warning",
    summary: "Some daemon links are missing, inactive, app-only, or unverified.",
  },
};

function edgeCell(edge: PaseoMeshEdge | undefined, same: boolean): { text: string; tone: Tone } {
  if (same) return { text: "—", tone: "neutral" };
  if (!edge || edge.status === "unknown") return { text: "?", tone: "warning" };
  if (edge.status === "online") {
    if (edge.routeKind === "tailscale") return { text: "TS", tone: "success" };
    if (edge.routeKind === "relay") return { text: "RL", tone: "accent" };
    return { text: "OK", tone: "success" };
  }
  if (edge.status === "missing") return { text: "MIS", tone: "danger" };
  if (edge.status === "disabled") return { text: "DIS", tone: "neutral" };
  if (edge.status === "connecting") return { text: "...", tone: "warning" };
  if (edge.status === "error") return { text: "ERR", tone: "danger" };
  return { text: "OFF", tone: "danger" };
}

function shortLabel(name: string): string {
  return name.length <= 12 ? name : name.slice(0, 11) + "…";
}

function colorForTone(theme: Theme, tone: Tone): string {
  const { colors } = theme;
  if (tone === "success") return colors.statusSuccess;
  if (tone === "accent") return colors.accent;
  if (tone === "warning") return colors.statusWarning;
  if (tone === "danger") return colors.statusDanger;
  return colors.foregroundMuted;
}

export function TopologyView({
  theme,
  compact,
  topology,
  edges,
  nodes,
  issues,
  selectedId,
  onSelect,
  nameFor,
}: {
  theme: Theme;
  compact: boolean;
  topology: PaseoMeshTopology;
  edges: readonly PaseoMeshEdge[];
  nodes: readonly PaseoNodeEntry[];
  issues: readonly PaseoHostIssue[];
  selectedId?: string;
  onSelect: (serverId: string) => void;
  nameFor: (serverId: string) => string;
}) {
  const [viewMode, setViewMode] = useState<"mesh" | "matrix">("mesh");
  const { colors, fontSize } = theme;
  const sm = fontSize?.sm ?? 12;
  const xs = Math.max(10, sm - 1);
  const title = { color: colors.foreground, fontSize: fontSize?.base ?? 14, fontWeight: "600" as const };
  const detail = { color: colors.foregroundMuted, fontSize: sm };
  const mono = { fontFamily: "monospace", fontSize: xs };
  const row = { flexDirection: "row" as const, flexWrap: "wrap" as const, alignItems: "center" as const, gap: 6 };

  const meta = verdictMeta[topology.verdict];
  const edgeMap = new Map(edges.map(edge => [`${edge.from}\0${edge.to}`, edge]));
  const totalDirected = topology.vertices.length * Math.max(0, topology.vertices.length - 1);
  const onlineDirected = edges.filter(edge => edge.status === "online").length;
  const vertices = topology.vertices;

  return <View style={{ gap: 12 }}>
    <AccentCard theme={theme} tone={meta.tone}>
      <View style={{ ...row, justifyContent: "space-between" }}>
        <MicroLabel theme={theme} tone={meta.tone}>Topology verdict</MicroLabel>
        <StatusPill theme={theme} dot tone={meta.tone} label={meta.label} />
      </View>
      <Text style={detail}>{meta.summary}</Text>
      <View style={row}>
        <StatusPill theme={theme} label={`${vertices.length} ${vertices.length === 1 ? "node" : "nodes"}`} />
        {totalDirected > 0 && (
          <StatusPill theme={theme} label={`${onlineDirected}/${totalDirected} online links`} />
        )}
        {topology.missingLinks.length > 0 && (
          <StatusPill theme={theme} tone="danger" label={`${topology.missingLinks.length} missing`} />
        )}
        {topology.inactiveLinks.length > 0 && (
          <StatusPill theme={theme} tone="warning" label={`${topology.inactiveLinks.length} inactive`} />
        )}
        {topology.unverifiedSources.length > 0 && (
          <StatusPill theme={theme} tone="warning" label={`${topology.unverifiedSources.length} unverified`} />
        )}
        {topology.appOnlyNodes.length > 0 && (
          <StatusPill theme={theme} tone="warning" label={`${topology.appOnlyNodes.length} app-only`} />
        )}
        {topology.relayEdgeCount > 0 && (
          <StatusPill theme={theme} tone="accent" label={`${topology.relayEdgeCount} via relay`} />
        )}
        {issues.length > 0 && (
          <StatusPill theme={theme} tone="warning" label={`${issues.length} stale ${issues.length === 1 ? "entry" : "entries"}`} />
        )}
      </View>
      {topology.singlePointsOfFailure.length > 0 && (
        <Text style={{ ...detail, color: colors.statusDanger }}>
          Single point of failure: {topology.singlePointsOfFailure.map(nameFor).join(", ")}
        </Text>
      )}
      {topology.appOnlyNodes.length > 0 && (
        <Text style={detail}>
          App-only (no daemon link from this host): {topology.appOnlyNodes.map(nameFor).join(", ")}
        </Text>
      )}
      {topology.unverifiedSources.length > 0 && (
        <Text style={detail}>
          Unverified host directories: {topology.unverifiedSources.map(nameFor).join(", ")}
        </Text>
      )}
    </AccentCard>

    {vertices.length >= 2 && (
      <View style={{
        backgroundColor: colors.surface1,
        borderWidth: 1,
        borderColor: colors.border,
        borderRadius: 12,
        padding: 14,
        gap: 10,
      }}>
        <View style={{ ...row, justifyContent: "space-between" }}>
          <Text accessibilityRole="header" style={title}>
            {viewMode === "mesh" ? "Peer-to-peer mesh" : "Directed link matrix (from → to)"}
          </Text>
          <View style={{ flexDirection: "row", gap: 4 }}>
            {(["mesh", "matrix"] as const).map(mode => {
              const active = viewMode === mode;
              return (
                <Pressable
                  key={mode}
                  accessibilityRole="button"
                  accessibilityLabel={mode === "mesh" ? "Mesh view" : "Matrix view"}
                  accessibilityState={{ selected: active }}
                  onPress={() => setViewMode(mode)}
                  style={{
                    minHeight: 36,
                    paddingHorizontal: 12,
                    borderRadius: 999,
                    justifyContent: "center",
                    backgroundColor: active ? colors.accent : colors.surface2,
                    borderWidth: active ? 0 : 1,
                    borderColor: colors.border,
                  }}
                >
                  <Text style={{
                    fontSize: xs,
                    fontWeight: "600",
                    color: active ? (colors.accentForeground ?? colors.surface0) : colors.foreground,
                  }}>
                    {mode === "mesh" ? "Mesh" : "Matrix"}
                  </Text>
                </Pressable>
              );
            })}
          </View>
        </View>

        {viewMode === "mesh" ? (
          <MeshGraph
            theme={theme}
            compact={compact}
            topology={topology}
            edges={edges}
            nodes={nodes}
            selectedId={selectedId}
            onSelect={onSelect}
            nameFor={nameFor}
          />
        ) : (
          <>
            <ScrollView horizontal>
              <View style={{ gap: 4 }}>
                <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
                  <View style={{ width: 96 }} />
                  {vertices.map(col => (
                    <View key={col} style={{ width: 72, alignItems: "center", paddingVertical: 4 }}>
                      <Text numberOfLines={1} style={{ ...mono, color: colors.foregroundMuted }}>
                        {shortLabel(nameFor(col))}
                      </Text>
                    </View>
                  ))}
                </View>
                {vertices.map(from => (
                  <View key={from} style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
                    <View style={{ width: 96, paddingVertical: 6 }}>
                      <Text numberOfLines={1} style={{ ...mono, color: colors.foreground }}>
                        {shortLabel(nameFor(from))}
                      </Text>
                    </View>
                    {vertices.map(to => {
                      const same = from === to;
                      const cell = edgeCell(edgeMap.get(`${from}\0${to}`), same);
                      const fg = colorForTone(theme, cell.tone);
                      return (
                        <View
                          key={to}
                          accessibilityLabel={same ? `${nameFor(from)} self` : `${nameFor(from)} to ${nameFor(to)} ${cell.text}`}
                          style={{
                            width: 72,
                            paddingVertical: 6,
                            borderRadius: 6,
                            alignItems: "center",
                            backgroundColor: colors.surface2,
                            borderWidth: 1,
                            borderColor: same ? colors.border : fg,
                          }}
                        >
                          <Text style={{ ...mono, color: fg, fontWeight: "700" }}>{cell.text}</Text>
                        </View>
                      );
                    })}
                  </View>
                ))}
              </View>
            </ScrollView>
            <Text style={detail}>TS = Tailscale · OK = direct · RL = relay · MIS = missing · OFF/DIS/ERR = inactive · ? = unverified</Text>
          </>
        )}
      </View>
    )}

    {issues.length > 0 && (
      <View style={{
        backgroundColor: colors.surface1,
        borderWidth: 1,
        borderColor: colors.statusWarning,
        borderRadius: 12,
        padding: 14,
        gap: 8,
      }}>
        <Text accessibilityRole="header" style={title}>
          Stale host registrations ({issues.length})
        </Text>
        <Text style={detail}>
          Duplicate registrations are ignored when an active owning link exists, but removing stale entries keeps every daemon clean.
        </Text>
        {issues.slice(0, 12).map((issue, idx) => (
          <View
            key={`${issue.sourceServerId}\0${issue.registrationId ?? idx}`}
            style={{ borderTopWidth: 1, borderColor: colors.border, paddingTop: 8, gap: 2 }}
          >
            <Text style={{ color: colors.foreground, fontSize: sm, fontWeight: "600" }}>
              {nameFor(issue.sourceServerId)} → {issue.label} ({issue.errorCode})
            </Text>
            {issue.registrationId && (
              <Text selectable style={{ ...mono, color: colors.foregroundMuted }}>
                On {nameFor(issue.sourceServerId)}: paseo host rm {issue.registrationId}
              </Text>
            )}
          </View>
        ))}
      </View>
    )}

    {topology.missingLinks.length > 0 && (
      <View style={{
        backgroundColor: colors.surface1,
        borderWidth: 1,
        borderColor: colors.border,
        borderRadius: 12,
        padding: 14,
        gap: 8,
      }}>
        <Text accessibilityRole="header" style={title}>
          Missing links ({topology.missingLinks.length})
        </Text>
        <Text style={detail}>
          Run `paseo pair` on the target host (or use its Tailscale address), then run `paseo host add &lt;url&gt; --label &lt;name&gt;` on the source host.
        </Text>
        {topology.missingLinks.slice(0, 12).map(pair => (
          <View
            key={`${pair.from}\0${pair.to}`}
            style={{
              borderTopWidth: 1,
              borderColor: colors.border,
              paddingTop: 8,
              gap: 2,
            }}
          >
            <Text style={{ color: colors.foreground, fontSize: sm, fontWeight: "600" }}>
              {nameFor(pair.from)} → {nameFor(pair.to)}
            </Text>
            <Text selectable style={{ ...mono, color: colors.foregroundMuted }}>
              On {nameFor(pair.from)}: paseo host add &lt;url-of-{shortLabel(nameFor(pair.to))}&gt; --label "{nameFor(pair.to)}"
            </Text>
          </View>
        ))}
        {topology.missingLinks.length > 12 && (
          <Text style={detail}>Showing the first 12 of {topology.missingLinks.length} missing links.</Text>
        )}
      </View>
    )}
  </View>;
}
