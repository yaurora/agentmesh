import { useState } from "react";
import { Icon } from "@getpaseo/plugin/client/ui";
import { Pressable, Text, View, type LayoutChangeEvent } from "react-native";
import type {
  FleetLiveEvent,
  PaseoMeshEdge,
  PaseoMeshTopology,
  PaseoNodeEntry,
} from "../shared/paseo-nodes";
import { toneColor, type Theme, type Tone } from "./pulse";

export type RouteFilter = "all" | "direct" | "relay" | "issues";

interface Point {
  x: number;
  y: number;
}

interface ArcMeta {
  key: string;
  from: string;
  to: string;
  p0: Point;
  cp: Point;
  p2: Point;
  labelPoint: Point;
  color: string;
  dashed: boolean;
  dotted: boolean;
  thickness: number;
  label: string;
  category: "direct" | "relay" | "issues";
  oneWay?: boolean;
}

function quadPoint(p0: Point, cp: Point, p2: Point, t: number): Point {
  const u = 1 - t;
  return {
    x: u * u * p0.x + 2 * u * t * cp.x + t * t * p2.x,
    y: u * u * p0.y + 2 * u * t * cp.y + t * t * p2.y,
  };
}

function constellationPositions(
  vertices: readonly string[],
  nodesById: ReadonlyMap<string, PaseoNodeEntry>,
  width: number,
  height: number,
): Point[] {
  const n = vertices.length;
  const cx = width / 2;
  const cy = height / 2;
  if (n <= 1) return [{ x: cx, y: cy }];
  const padX = Math.min(82, width * 0.16);
  const padY = Math.min(68, height * 0.17);
  if (n === 2) {
    return [
      { x: width * 0.28, y: cy - 10 },
      { x: width * 0.72, y: cy + 10 },
    ];
  }
  if (n === 4) {
    // Asymmetric constellation: self top-left, compute peer right, peer bottom-left, 4th/storage inner-right.
    const selfIdx = vertices.findIndex(id => nodesById.get(id)?.linkKind === "self");
    const storageIdx = vertices.findIndex(id => {
      const node = nodesById.get(id);
      return node?.capabilities && !node.capabilities.error && node.capabilities.providers.every(p => !p.ready);
    });
    const order: string[] = [];
    if (selfIdx >= 0) order.push(vertices[selfIdx]!);
    const others = vertices.filter((_, i) => i !== selfIdx);
    const storageId = storageIdx >= 0 && storageIdx !== selfIdx ? vertices[storageIdx]! : undefined;
    const computeOthers = others.filter(id => id !== storageId);
    const slotById = new Map<string, Point>();
    const slots: Point[] = [
      { x: width * 0.27, y: height * 0.17 },
      { x: width * 0.80, y: height * 0.25 },
      { x: width * 0.18, y: height * 0.72 },
      { x: width * 0.65, y: height * 0.76 },
    ];
    if (order[0]) slotById.set(order[0], slots[0]!);
    let si = order[0] ? 1 : 0;
    for (const id of computeOthers) {
      if (si === 3 && storageId) break;
      slotById.set(id, slots[si++]!);
    }
    if (storageId) slotById.set(storageId, slots[3]!);
    for (const id of vertices) {
      if (!slotById.has(id)) slotById.set(id, slots[si++ % slots.length]!);
    }
    return vertices.map(id => slotById.get(id)!);
  }
  const rx = Math.max(60, width / 2 - padX);
  const ry = Math.max(58, height / 2 - padY);
  return Array.from({ length: n }, (_, i) => {
    const angle = -Math.PI * 0.62 + (2 * Math.PI * i) / n + (i % 2 === 0 ? 0 : 0.08);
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
): { color: string; dashed: boolean; dotted: boolean; thickness: number; label: string; category: "direct" | "relay" | "issues"; oneWay?: boolean } {
  const aOnline = ab?.status === "online";
  const bOnline = ba?.status === "online";
  if (aOnline && bOnline) {
    const usesRelay = ab.routeKind === "relay" || ba.routeKind === "relay";
    const bothTailscale = ab.routeKind === "tailscale" && ba.routeKind === "tailscale";
    return {
      color: usesRelay ? theme.colors.accent : theme.colors.statusSuccess,
      dashed: false,
      dotted: false,
      thickness: 2,
      label: usesRelay ? "RL" : bothTailscale ? "TS" : "OK",
      category: usesRelay ? "relay" : "direct",
    };
  }
  if (aOnline || bOnline) {
    return {
      color: theme.colors.statusWarning,
      dashed: false,
      dotted: false,
      thickness: 2,
      label: "1-way",
      category: "issues",
      oneWay: true,
    };
  }
  const statuses = [ab?.status, ba?.status];
  if (statuses.includes("error")) {
    return { color: theme.colors.statusDanger, dashed: true, dotted: false, thickness: 1.75, label: "ERR", category: "issues" };
  }
  if (statuses.includes("offline")) {
    return { color: theme.colors.statusDanger, dashed: true, dotted: false, thickness: 1.75, label: "OFF", category: "issues" };
  }
  if (statuses.includes("disabled")) {
    return { color: theme.colors.foregroundMuted, dashed: true, dotted: false, thickness: 1.5, label: "DIS", category: "issues" };
  }
  if (statuses.includes("connecting")) {
    return { color: theme.colors.statusWarning, dashed: true, dotted: false, thickness: 1.5, label: "...", category: "issues" };
  }
  if (statuses.includes("unknown")) {
    return { color: theme.colors.statusWarning, dashed: true, dotted: false, thickness: 1.5, label: "?", category: "issues" };
  }
  return { color: theme.colors.statusDanger, dashed: false, dotted: true, thickness: 1.5, label: "MIS", category: "issues" };
}

function CurvedArc({
  p0,
  cp,
  p2,
  color,
  dashed,
  dotted,
  thickness,
  opacity,
}: {
  p0: Point;
  cp: Point;
  p2: Point;
  color: string;
  dashed: boolean;
  dotted: boolean;
  thickness: number;
  opacity: number;
}) {
  const segments = 16;
  const items = [];
  for (let i = 0; i < segments; i++) {
    if (dotted && i % 2 === 1) continue;
    const t1 = i / segments;
    const t2 = dashed ? Math.min((i + 0.65) / segments, 1) : (i + 1) / segments;
    const a = quadPoint(p0, cp, p2, t1);
    const b = quadPoint(p0, cp, p2, t2);
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const len = Math.hypot(dx, dy);
    if (len < 0.5) continue;
    const angle = (Math.atan2(dy, dx) * 180) / Math.PI;
    const mx = (a.x + b.x) / 2;
    const my = (a.y + b.y) / 2;
    items.push(
      <View
        key={i}
        pointerEvents="none"
        style={{
          position: "absolute",
          left: mx - len / 2,
          top: my - thickness / 2,
          width: len + 0.8,
          height: thickness,
          borderRadius: thickness / 2,
          backgroundColor: color,
          opacity,
          transform: [{ rotate: `${angle}deg` }],
        }}
      />,
    );
  }
  return <>{items}</>;
}

function iconForNode(node: PaseoNodeEntry | undefined): string {
  if (!node) return "Server";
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

function isSamePair(pair: { a: string; b: string } | undefined, x: string, y: string): boolean {
  return Boolean(pair && ((pair.a === x && pair.b === y) || (pair.a === y && pair.b === x)));
}

function shortText(raw: string, max: number): string {
  return raw.length <= max ? raw : raw.slice(0, max - 1) + "…";
}

export function MeshGraph({
  theme,
  compact,
  topology,
  edges,
  nodes,
  fleetByHost,
  nowMs,
  routeFilter,
  split = false,
  selectedId,
  selectedPair,
  onSelect,
  onSelectPair,
  nameFor,
}: {
  theme: Theme;
  compact: boolean;
  topology: PaseoMeshTopology;
  edges: readonly PaseoMeshEdge[];
  nodes: readonly PaseoNodeEntry[];
  fleetByHost: ReadonlyMap<string, FleetLiveEvent>;
  nowMs: number;
  routeFilter: RouteFilter;
  split?: boolean;
  selectedId?: string;
  selectedPair?: { a: string; b: string };
  onSelect: (serverId: string) => void;
  onSelectPair: (a: string, b: string) => void;
  nameFor: (serverId: string) => string;
}) {
  const defaultWidth = compact ? 350 : split ? 760 : 1100;
  const [canvasWidth, setCanvasWidth] = useState(defaultWidth);
  const { colors, fontSize } = theme;
  const sm = fontSize?.sm ?? 12;
  const xs = Math.max(10, sm - 2);

  const vertices = topology.vertices;
  const canvasHeight = compact ? (vertices.length <= 2 ? 220 : 430) : (vertices.length <= 2 ? 260 : 490);
  const medallion = compact ? 48 : 68;
  const ringSize = medallion + (compact ? 12 : 18);

  function handleLayout(event: LayoutChangeEvent) {
    const next = Math.round(event.nativeEvent.layout.width);
    if (next > 160 && Math.abs(next - canvasWidth) > 4) setCanvasWidth(next);
  }

  const width = Math.max(280, canvasWidth);
  const nodeById = new Map(
    nodes
      .filter((n): n is PaseoNodeEntry & { serverId: string } => n.serverId !== null)
      .map(n => [n.serverId, n]),
  );
  const positions = constellationPositions(vertices, nodeById, width, canvasHeight);
  const posById = new Map(vertices.map((id, i) => [id, positions[i]!]));
  const edgeMap = new Map(edges.map(edge => [`${edge.from}\0${edge.to}`, edge]));
  const spofSet = new Set(topology.singlePointsOfFailure);
  const unverifiedSet = new Set(topology.unverifiedSources);
  const appOnlySet = new Set(topology.appOnlyNodes);
  const activeNode = selectedId && posById.has(selectedId) ? selectedId : undefined;
  const activePair = selectedPair && posById.has(selectedPair.a) && posById.has(selectedPair.b) ? selectedPair : undefined;
  const hasFocus = Boolean(activeNode || activePair);

  const cx = width / 2;
  const cy = canvasHeight / 2;
  const arcs: ArcMeta[] = [];
  for (let i = 0; i < vertices.length; i++) {
    for (let j = i + 1; j < vertices.length; j++) {
      const from = vertices[i]!;
      const to = vertices[j]!;
      const p0 = posById.get(from)!;
      const p2 = posById.get(to)!;
      const mx = (p0.x + p2.x) / 2;
      const my = (p0.y + p2.y) / 2;
      const dx = p2.x - p0.x;
      const dy = p2.y - p0.y;
      const dist = Math.max(1, Math.hypot(dx, dy));
      // Normal vector bowing outward away from constellation center so arcs separate cleanly.
      let nx = -dy / dist;
      let ny = dx / dist;
      const toCenter = (mx - cx) * nx + (my - cy) * ny;
      if (toCenter < 0) {
        nx = -nx;
        ny = -ny;
      }
      const bow = compact
        ? Math.min(52, dist * 0.18)
        : Math.min(76, dist * (dist < 260 ? 0.26 : 0.24));
      const cp = { x: mx + nx * bow, y: my + ny * bow };
      const style = classifyPair(edgeMap.get(`${from}\0${to}`), edgeMap.get(`${to}\0${from}`), theme);
      // Shift capsules toward the lower node on steep arcs so they stay clear of upper-tier label stacks.
      const dyTier = p2.y - p0.y;
      const baseT = Math.abs(dyTier) > (compact ? 70 : 110) ? (dyTier > 0 ? 0.62 : 0.38) : 0.5;
      const labelPoint = quadPoint(p0, cp, p2, baseT);
      arcs.push({ key: `${from}\0${to}`, from, to, p0, cp, p2, labelPoint, ...style });
    }
  }
  // Nudge any colliding midpoint capsules along their arc so labels stay distinct at every viewport width.
  const minPillGap = compact ? 38 : 50;
  for (let i = 0; i < arcs.length; i++) {
    for (let j = 0; j < i; j++) {
      const a = arcs[i]!;
      const b = arcs[j]!;
      if (Math.hypot(a.labelPoint.x - b.labelPoint.x, a.labelPoint.y - b.labelPoint.y) < minPillGap) {
        const alt = [0.34, 0.66, 0.28, 0.72].map(t => quadPoint(a.p0, a.cp, a.p2, t));
        const best = alt.find(pt =>
          arcs.slice(0, i).every(other => Math.hypot(pt.x - other.labelPoint.x, pt.y - other.labelPoint.y) >= minPillGap),
        );
        if (best) a.labelPoint = best;
      }
    }
  }

  return (
    <View
      onLayout={handleLayout}
      style={{
        position: "relative",
        width: "100%",
        height: canvasHeight,
        borderRadius: 18,
        backgroundColor: colors.surface0,
        borderWidth: 1,
        borderColor: colors.border,
        overflow: "hidden",
      }}
    >
      {/* Subtle atmospheric dot field using spaced pure-RN dots */}
      {!compact && (
        <View pointerEvents="none" style={{ position: "absolute", left: 0, top: 0, right: 0, bottom: 0, opacity: 0.32 }}>
          {Array.from({ length: 7 }, (_, r) =>
            Array.from({ length: 12 }, (_, c) => (
              <View
                key={`${r}-${c}`}
                style={{
                  position: "absolute",
                  left: ((c + 0.5) / 12) * width - 1,
                  top: ((r + 0.5) / 7) * canvasHeight - 1,
                  width: 2,
                  height: 2,
                  borderRadius: 1,
                  backgroundColor: colors.border,
                }}
              />
            )),
          )}
        </View>
      )}

      {/* Curved Bézier arcs */}
      {arcs.map(arc => {
        if (routeFilter !== "all" && arc.category !== routeFilter) return null;
        const isPairSelected = isSamePair(activePair, arc.from, arc.to);
        const focused = !hasFocus || isPairSelected || Boolean(activeNode && (arc.from === activeNode || arc.to === activeNode));
        const opacity = isPairSelected ? 1 : focused ? (arc.dotted ? 0.72 : 0.85) : 0.14;
        return (
          <View key={arc.key} pointerEvents="none" style={{ position: "absolute", left: 0, top: 0, right: 0, bottom: 0, zIndex: 1 }}>
            <CurvedArc
              p0={arc.p0}
              cp={arc.cp}
              p2={arc.p2}
              color={arc.color}
              dashed={arc.dashed}
              dotted={arc.dotted}
              thickness={isPairSelected ? 3 : arc.thickness}
              opacity={opacity}
            />
          </View>
        );
      })}

      {/* Clickable midpoint route capsules */}
      {arcs.map(arc => {
        if (routeFilter !== "all" && arc.category !== routeFilter) return null;
        const isPairSelected = isSamePair(activePair, arc.from, arc.to);
        const focused = !hasFocus || isPairSelected || Boolean(activeNode && (arc.from === activeNode || arc.to === activeNode));
        const pw = compact ? 30 : 38;
        const ph = compact ? 19 : 22;
        return (
          <Pressable
            key={`pill-${arc.key}`}
            accessibilityRole="button"
            accessibilityLabel={`Inspect link ${nameFor(arc.from)} and ${nameFor(arc.to)}`}
            accessibilityState={{ selected: isPairSelected }}
            onPress={() => onSelectPair(arc.from, arc.to)}
            style={{
              position: "absolute",
              left: arc.labelPoint.x - pw / 2,
              top: arc.labelPoint.y - ph / 2,
              width: pw,
              height: ph,
              zIndex: 2,
              borderRadius: 999,
              alignItems: "center",
              justifyContent: "center",
              backgroundColor: isPairSelected ? arc.color : colors.surface1,
              borderWidth: 1,
              borderColor: isPairSelected ? arc.color : colors.border,
              opacity: focused ? 1 : 0.35,
            }}
          >
            <Text style={{
              fontFamily: "monospace",
              fontSize: compact ? 9 : 10,
              fontWeight: "700",
              color: isPairSelected ? colors.surface0 : arc.color,
            }}>
              {arc.label}
            </Text>
          </Pressable>
        );
      })}

      {/* Sculpted medallion nodes with radial readiness ring + live work ticker */}
      {vertices.map(id => {
        const pos = posById.get(id)!;
        const node = nodeById.get(id);
        const isSelected = activeNode === id;
        const isEndpoint = Boolean(activePair && (activePair.a === id || activePair.b === id));
        const isSpof = spofSet.has(id);
        const isAppOnly = appOnlySet.has(id);
        const isUnverified = unverifiedSet.has(id);
        const caps = node?.capabilities;
        const readyProviders = caps && !caps.error ? caps.providers.filter(p => p.ready).length : undefined;
        const isStorageOnly = readyProviders === 0 && node?.status === "online" && node.enabled;
        const projectCount = caps && !caps.error ? caps.projectCount : undefined;

        const liveHost = fleetByHost.get(id);
        const activeAgent = liveHost?.agents.find(a => a.status === "running" || a.status === "initializing");
        const waitingCount = liveHost?.waitingCount ?? 0;

        const ringTone: Tone = isSpof
          ? "danger"
          : isStorageOnly || isAppOnly || isUnverified
            ? "warning"
            : activeAgent
              ? "accent"
              : "success";
        const ringColor = isSelected || isEndpoint ? colors.accent : toneColor(theme, ringTone);
        const dimmed = hasFocus && !isSelected && !isEndpoint &&
          !(activeNode && (edgeMap.get(`${activeNode}\0${id}`)?.status === "online" || edgeMap.get(`${id}\0${activeNode}`)?.status === "online"));

        const nodeLabelW = compact ? 116 : 168;
        const subText = isSpof
          ? "SPOF"
          : isAppOnly
            ? `App only${projectCount !== undefined ? ` · ${projectCount}p` : ""}`
            : isStorageOnly
              ? "Storage only · 0 providers"
              : node?.linkKind === "self"
                ? `This machine${projectCount !== undefined ? ` · ${projectCount} projects` : ""}`
                : projectCount !== undefined
                  ? `${projectCount} ${projectCount === 1 ? "project" : "projects"}`
                  : `${readyProviders ?? 0} ready`;

        return (
          <View
            key={id}
            style={{
              position: "absolute",
              left: pos.x - nodeLabelW / 2,
              top: pos.y - ringSize / 2,
              width: nodeLabelW,
              zIndex: 3,
              alignItems: "center",
              gap: 6,
            }}
          >
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={`Mesh node ${nameFor(id)}`}
              accessibilityState={{ selected: isSelected }}
              onPress={() => onSelect(id)}
              style={{
                width: ringSize,
                height: ringSize,
                borderRadius: ringSize / 2,
                alignItems: "center",
                justifyContent: "center",
                backgroundColor: colors.surface0,
                borderWidth: isSelected || isEndpoint || isSpof ? 2 : 1.5,
                borderStyle: isStorageOnly || isAppOnly ? "dashed" : "solid",
                borderColor: ringColor,
              }}
            >
              {/* Inner sculpted medallion */}
              <View style={{
                width: medallion,
                height: medallion,
                borderRadius: medallion / 2,
                backgroundColor: isSelected || isEndpoint ? colors.surface2 : colors.surface1,
                borderWidth: 1,
                borderColor: colors.border,
                alignItems: "center",
                justifyContent: "center",
                opacity: dimmed ? 0.65 : 1,
              }}>
                <Icon
                  name={iconForNode(node)}
                  size={compact ? 20 : 24}
                  color={isSelected || isEndpoint ? colors.accent : isStorageOnly ? colors.statusWarning : colors.foreground}
                />
              </View>
            </Pressable>

            <Pressable
              accessibilityRole="button"
              accessibilityLabel={`Inspect ${nameFor(id)} live activity`}
              onPress={() => onSelect(id)}
              style={{
                alignItems: "center",
                gap: 2,
                opacity: dimmed ? 0.6 : 1,
                backgroundColor: colors.surface0,
                borderRadius: 6,
                paddingHorizontal: 5,
                paddingVertical: 1,
              }}
            >
              <Text numberOfLines={1} style={{ color: colors.foreground, fontSize: compact ? xs : sm, fontWeight: "700" }}>
                {shortText(nameFor(id), compact ? 13 : 18)}
              </Text>
              {activeAgent ? (
                <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
                  <View style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: colors.accent }} />
                  <Text numberOfLines={1} style={{ color: colors.foregroundMuted, fontSize: xs }}>
                    {shortText(activeAgent.title, compact ? 12 : 18)}
                    {activeAgent.startedAt ? ` · ${formatElapsed(activeAgent.startedAt, nowMs)}` : ""}
                  </Text>
                </View>
              ) : waitingCount > 0 ? (
                <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
                  <View style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: colors.statusWarning }} />
                  <Text style={{ color: colors.statusWarning, fontSize: xs, fontWeight: "600" }}>
                    {waitingCount} waiting
                  </Text>
                </View>
              ) : null}
              {waitingCount > 0 && activeAgent && (
                <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
                  <View style={{ width: 5, height: 5, borderRadius: 3, backgroundColor: colors.statusWarning }} />
                  <Text style={{ color: colors.statusWarning, fontSize: xs, fontWeight: "600" }}>
                    {waitingCount} waiting
                  </Text>
                </View>
              )}
              <Text numberOfLines={1} style={{ color: isSpof ? colors.statusDanger : isStorageOnly ? colors.statusWarning : colors.foregroundMuted, fontSize: xs }}>
                {subText}
              </Text>
            </Pressable>
          </View>
        );
      })}
    </View>
  );
}
