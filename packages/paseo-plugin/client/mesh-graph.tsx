import { useState } from "react";
import { Pressable, Text, View, type LayoutChangeEvent } from "react-native";
import { Icon } from "@getpaseo/plugin/client/ui";
import type {
  PaseoMeshEdge,
  PaseoMeshTopology,
  PaseoNodeEntry,
} from "../shared/paseo-nodes";
import type { Theme, Tone } from "./pulse";

interface Point {
  x: number;
  y: number;
}

interface ChordMeta {
  key: string;
  from: string;
  to: string;
  p1: Point;
  p2: Point;
  color: string;
  dashed: boolean;
  dotted: boolean;
  thickness: number;
  label: string;
  oneWay?: boolean;
  labelT: number;
}

function toneColor(theme: Theme, tone: Tone): string {
  const { colors } = theme;
  if (tone === "success") return colors.statusSuccess;
  if (tone === "accent") return colors.accent;
  if (tone === "warning") return colors.statusWarning;
  if (tone === "danger") return colors.statusDanger;
  return colors.foregroundMuted;
}

function shortName(name: string, max: number): string {
  return name.length <= max ? name : name.slice(0, max - 1) + "…";
}

function layoutPositions(count: number, width: number, height: number, nodeW: number, nodeH: number): Point[] {
  const cx = width / 2;
  const cy = height / 2;
  if (count <= 1) return [{ x: cx, y: cy }];
  const rx = Math.max(56, width / 2 - nodeW / 2 - 12);
  const ry = Math.max(54, height / 2 - nodeH / 2 - 14);
  if (count === 2) {
    return [
      { x: cx - rx * 0.72, y: cy },
      { x: cx + rx * 0.72, y: cy },
    ];
  }
  const startAngle = count === 4 ? -Math.PI * 0.75 : -Math.PI / 2;
  return Array.from({ length: count }, (_, idx) => {
    const angle = startAngle + (2 * Math.PI * idx) / count;
    return {
      x: cx + rx * Math.cos(angle),
      y: cy + ry * Math.sin(angle),
    };
  });
}

function classifyPair(
  ab: PaseoMeshEdge | undefined,
  ba: PaseoMeshEdge | undefined,
  theme: Theme,
): { color: string; dashed: boolean; dotted: boolean; thickness: number; label: string; oneWay?: boolean } {
  const aOnline = ab?.status === "online";
  const bOnline = ba?.status === "online";
  if (aOnline && bOnline) {
    const usesRelay = ab.routeKind === "relay" || ba.routeKind === "relay";
    const bothTailscale = ab.routeKind === "tailscale" && ba.routeKind === "tailscale";
    return {
      color: usesRelay ? theme.colors.accent : theme.colors.statusSuccess,
      dashed: false,
      dotted: false,
      thickness: 3,
      label: usesRelay ? "RL" : bothTailscale ? "TS" : "OK",
    };
  }
  if (aOnline || bOnline) {
    const live = aOnline ? ab : ba;
    return {
      color: theme.colors.statusWarning,
      dashed: false,
      dotted: false,
      thickness: 2,
      label: live?.routeKind === "relay" ? "1w·RL" : "1-way",
      oneWay: true,
    };
  }
  const statuses = [ab?.status, ba?.status];
  if (statuses.includes("error")) {
    return { color: theme.colors.statusDanger, dashed: true, dotted: false, thickness: 2, label: "ERR" };
  }
  if (statuses.includes("offline")) {
    return { color: theme.colors.statusDanger, dashed: true, dotted: false, thickness: 2, label: "OFF" };
  }
  if (statuses.includes("disabled")) {
    return { color: theme.colors.foregroundMuted, dashed: true, dotted: false, thickness: 1.5, label: "DIS" };
  }
  if (statuses.includes("connecting")) {
    return { color: theme.colors.statusWarning, dashed: true, dotted: false, thickness: 1.5, label: "..." };
  }
  if (statuses.includes("unknown")) {
    return { color: theme.colors.statusWarning, dashed: true, dotted: false, thickness: 1.5, label: "?" };
  }
  return { color: theme.colors.statusDanger, dashed: false, dotted: true, thickness: 1.5, label: "MIS" };
}

function EdgeLine({
  p1,
  p2,
  color,
  dashed,
  dotted,
  thickness,
  opacity,
  perpOffset = 0,
}: {
  p1: Point;
  p2: Point;
  color: string;
  dashed: boolean;
  dotted: boolean;
  thickness: number;
  opacity: number;
  perpOffset?: number;
}) {
  const dx = p2.x - p1.x;
  const dy = p2.y - p1.y;
  const len = Math.hypot(dx, dy);
  if (len < 1) return null;
  const angle = (Math.atan2(dy, dx) * 180) / Math.PI;
  const nx = -dy / len;
  const ny = dx / len;
  const mx = (p1.x + p2.x) / 2 + nx * perpOffset;
  const my = (p1.y + p2.y) / 2 + ny * perpOffset;

  return (
    <View
      pointerEvents="none"
      style={{
        position: "absolute",
        left: mx - len / 2,
        top: my - thickness / 2,
        width: len,
        height: dashed || dotted ? 0 : thickness,
        borderTopWidth: dashed || dotted ? thickness : 0,
        borderStyle: dotted ? "dotted" : dashed ? "dashed" : "solid",
        borderColor: color,
        backgroundColor: dashed || dotted ? undefined : color,
        opacity,
        transform: [{ rotate: `${angle}deg` }],
      }}
    />
  );
}

function iconForNode(node: PaseoNodeEntry | undefined): string {
  if (!node) return "Server";
  if (node.linkKind === "self") return "Laptop";
  if (node.linkKind === "app-only") return "Smartphone";
  if (node.linkKind === "peer-observed") return "Eye";
  return "Server";
}

export function MeshGraph({
  theme,
  compact,
  topology,
  edges,
  nodes,
  selectedId,
  onSelect,
  nameFor,
}: {
  theme: Theme;
  compact: boolean;
  topology: PaseoMeshTopology;
  edges: readonly PaseoMeshEdge[];
  nodes: readonly PaseoNodeEntry[];
  selectedId?: string;
  onSelect: (serverId: string) => void;
  nameFor: (serverId: string) => string;
}) {
  const defaultWidth = compact ? 320 : 620;
  const [canvasWidth, setCanvasWidth] = useState(defaultWidth);
  const { colors, fontSize } = theme;
  const sm = fontSize?.sm ?? 12;
  const xs = Math.max(9, sm - 2);

  const vertices = topology.vertices;
  const showGraph = vertices.length <= 8;
  const canvasHeight = compact ? (vertices.length <= 2 ? 150 : 288) : (vertices.length <= 2 ? 170 : 340);
  const nodeW = compact ? 98 : 132;
  const nodeH = compact ? 58 : 66;

  function handleLayout(event: LayoutChangeEvent) {
    const next = Math.round(event.nativeEvent.layout.width);
    if (next > 120 && Math.abs(next - canvasWidth) > 4) setCanvasWidth(next);
  }

  if (!showGraph) {
    return (
      <View style={{ paddingVertical: 14 }}>
        <Text style={{ color: colors.foregroundMuted, fontSize: sm }}>
          {vertices.length} nodes detected. Switch to Matrix view to inspect every directed link clearly.
        </Text>
      </View>
    );
  }

  const width = Math.max(260, canvasWidth);
  const positions = layoutPositions(vertices.length, width, canvasHeight, nodeW, nodeH);
  const posById = new Map(vertices.map((id, i) => [id, positions[i]!]));
  const nodeById = new Map(
    nodes
      .filter((n): n is PaseoNodeEntry & { serverId: string } => n.serverId !== null)
      .map(n => [n.serverId, n]),
  );
  const edgeMap = new Map(edges.map(edge => [`${edge.from}\0${edge.to}`, edge]));
  const spofSet = new Set(topology.singlePointsOfFailure);
  const unverifiedSet = new Set(topology.unverifiedSources);
  const appOnlySet = new Set(topology.appOnlyNodes);
  const activeSelection = selectedId && posById.has(selectedId) ? selectedId : undefined;

  const chords: ChordMeta[] = [];
  for (let i = 0; i < vertices.length; i++) {
    for (let j = i + 1; j < vertices.length; j++) {
      const from = vertices[i]!;
      const to = vertices[j]!;
      const p1 = posById.get(from)!;
      const p2 = posById.get(to)!;
      const style = classifyPair(edgeMap.get(`${from}\0${to}`), edgeMap.get(`${to}\0${from}`), theme);
      // Stagger midpoint pills on diagonals so 4-node crossing chords never overlap in the center.
      const isDiagonal = vertices.length === 4 && Math.abs(i - j) === 2;
      const labelT = isDiagonal ? (i === 0 ? 0.31 : 0.69) : 0.5;
      chords.push({
        key: `${from}\0${to}`,
        from,
        to,
        p1,
        p2,
        ...style,
        labelT,
      });
    }
  }

  const peerTotal = Math.max(0, vertices.length - 1);

  return (
    <View style={{ gap: 10 }}>
      <View
        onLayout={handleLayout}
        style={{
          position: "relative",
          width: "100%",
          height: canvasHeight,
          borderRadius: 12,
          backgroundColor: colors.surface0,
          borderWidth: 1,
          borderColor: colors.border,
          overflow: "hidden",
        }}
      >
        {chords.map(chord => {
          const focused = !activeSelection || chord.from === activeSelection || chord.to === activeSelection;
          const opacity = focused ? (chord.dotted ? 0.85 : 1) : 0.2;
          return (
            <View key={chord.key} pointerEvents="none" style={{ position: "absolute", left: 0, top: 0, right: 0, bottom: 0 }}>
              <EdgeLine
                p1={chord.p1}
                p2={chord.p2}
                color={chord.color}
                dashed={chord.dashed}
                dotted={chord.dotted}
                thickness={chord.thickness}
                opacity={opacity}
                perpOffset={chord.oneWay ? -3 : 0}
              />
              {chord.oneWay && (
                <EdgeLine
                  p1={chord.p1}
                  p2={chord.p2}
                  color={colors.statusDanger}
                  dashed
                  dotted={false}
                  thickness={1.5}
                  opacity={opacity}
                  perpOffset={3}
                />
              )}
            </View>
          );
        })}

        {chords.map(chord => {
          const focused = !activeSelection || chord.from === activeSelection || chord.to === activeSelection;
          if (!focused && vertices.length > 4) return null;
          const lx = chord.p1.x + (chord.p2.x - chord.p1.x) * chord.labelT;
          const ly = chord.p1.y + (chord.p2.y - chord.p1.y) * chord.labelT;
          return (
            <View
              key={`lbl-${chord.key}`}
              pointerEvents="none"
              style={{
                position: "absolute",
                left: lx - 22,
                top: ly - 10,
                width: 44,
                height: 20,
                borderRadius: 999,
                alignItems: "center",
                justifyContent: "center",
                backgroundColor: colors.surface1,
                borderWidth: 1,
                borderColor: chord.color,
                opacity: focused ? 1 : 0.35,
              }}
            >
              <Text style={{ fontSize: xs, fontWeight: "700", fontFamily: "monospace", color: chord.color }}>
                {chord.label}
              </Text>
            </View>
          );
        })}

        {vertices.map(id => {
          const pos = posById.get(id)!;
          const node = nodeById.get(id);
          const isSelected = activeSelection === id;
          const isSpof = spofSet.has(id);
          const isAppOnly = appOnlySet.has(id);
          const isUnverified = unverifiedSet.has(id);
          const outOnline = edges.filter(e => e.from === id && e.status === "online").length;
          const inOnline = edges.filter(e => e.to === id && e.status === "online").length;

          const tone: Tone = isSpof
            ? "danger"
            : isAppOnly || isUnverified
              ? "warning"
              : peerTotal > 0 && outOnline === peerTotal && inOnline === peerTotal
                ? "success"
                : node?.linkKind === "self"
                  ? "accent"
                  : "neutral";
          const borderColor = isSelected ? colors.accent : toneColor(theme, tone);

          return (
            <Pressable
              key={id}
              accessibilityRole="button"
              accessibilityLabel={`Mesh node ${nameFor(id)}`}
              accessibilityState={{ selected: isSelected }}
              onPress={() => onSelect(id)}
              style={{
                position: "absolute",
                left: pos.x - nodeW / 2,
                top: pos.y - nodeH / 2,
                width: nodeW,
                minHeight: nodeH,
                paddingHorizontal: 8,
                paddingVertical: 7,
                borderRadius: 12,
                backgroundColor: isSelected ? colors.surface2 : colors.surface1,
                borderWidth: isSelected || isSpof ? 2 : 1.5,
                borderStyle: isAppOnly ? "dashed" : "solid",
                borderColor,
                alignItems: "center",
                justifyContent: "center",
                gap: 3,
              }}
            >
              <View style={{ flexDirection: "row", alignItems: "center", gap: 4, maxWidth: nodeW - 14 }}>
                <Icon name={iconForNode(node)} size={13} color={borderColor} />
                <Text numberOfLines={1} style={{ color: colors.foreground, fontSize: compact ? xs : sm, fontWeight: "700", flexShrink: 1 }}>
                  {shortName(nameFor(id), compact ? 9 : 13)}
                </Text>
              </View>
              <View style={{ flexDirection: "row", alignItems: "center", gap: 5 }}>
                <View style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: toneColor(theme, tone) }} />
                <Text style={{ fontFamily: "monospace", fontSize: xs, fontWeight: "600", color: colors.foregroundMuted }}>
                  {isSpof ? "SPOF" : isAppOnly ? "App" : isUnverified ? `${inOnline}in·?` : `${outOnline}/${peerTotal}`}
                </Text>
              </View>
            </Pressable>
          );
        })}
      </View>

      <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 10 }}>
        {[
          { label: "TS/OK direct", color: colors.statusSuccess },
          { label: "RL relay", color: colors.accent },
          { label: "1-way / ? unverified", color: colors.statusWarning },
          { label: "MIS / ERR / OFF", color: colors.statusDanger },
        ].map(item => (
          <View key={item.label} style={{ flexDirection: "row", alignItems: "center", gap: 5 }}>
            <View style={{ width: 12, height: 3, borderRadius: 2, backgroundColor: item.color }} />
            <Text style={{ color: colors.foregroundMuted, fontSize: xs }}>{item.label}</Text>
          </View>
        ))}
      </View>
    </View>
  );
}
