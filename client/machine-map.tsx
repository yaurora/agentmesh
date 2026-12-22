import { useEffect, useRef, useState } from "react";
import { AccessibilityInfo, Animated, Pressable, Text, View, type GestureResponderEvent } from "react-native";
import { useQuery } from "@tanstack/react-query";
import { useRpc } from "@getpaseo/plugin/client";
import { linksRpc, type Link } from "../shared/trust";
import type { Run } from "../shared/events";
import { coverage } from "./graph";
import { relationship, linkLabel } from "./trust";
import { Icon } from "@getpaseo/plugin/client/ui";
import type { Peer } from "../shared/discovery";
import { MachineCard, machineName, type MachineProps } from "./machines";
import { PulseButton, StatusPill, toneColor, type Tone } from "./pulse";
import { RenameMachine, type useNames } from "./names";

type Props = Omit<MachineProps, "peer"> & { focus?: string | undefined; discover: () => Promise<Peer[] | undefined>;
  preferences: ReturnType<typeof useNames>; runs: Run[]; stale: boolean; openRun: (run: string, task: string) => void;
};
export const pageSize = 6;

export function MachineMap(props: Props) {
  const { host, theme, layout } = props;
  const read = useRpc(linksRpc);
  const query = useQuery({ queryKey: ["agentmesh", host.id, linksRpc.name, props.caller],
    queryFn: async () => {
      const started = Date.now();
      const result = await read({ local: props.caller });
      return { ...result, started };
    }, gcTime: 0, retry: false, refetchInterval: 4000 });
  const [, tick] = useState(0);
  const now = Date.now();
  const evidence = query.isSuccess ? query.data : undefined;
  const expiry = (link: Link) => (evidence?.started ?? 0) + link.validFor;
  const deadline = Math.min(...(evidence?.links ?? []).map(expiry).filter(at => at > now));
  useEffect(() => {
    if (!Number.isFinite(deadline)) return;
    const timer = setTimeout(() => tick(n => n + 1), Math.max(0, deadline - Date.now()));
    return () => clearTimeout(timer);
  }, [deadline]);
  const links = (evidence?.links ?? []).map(link =>
    expiry(link) > now && props.peers.some(peer => peer.peerId === link.peerId && peer.services.some(s => s.type === "mcp" && s.name === link.service))
      ? link : { ...link, state: "offline" as const });
  const members = evidence?.members ?? [];
  const peers = props.peers.filter(p => !evidence?.removed?.includes(p.peerId));
  for (const member of members) {
    if (!peers.some(p => p.peerId === member.peerId)) peers.push({ peerId: member.peerId, labels: { host: member.name }, services: [] });
  }
  for (const link of links) {
    if (!evidence?.removed?.includes(link.peerId) && !peers.some(p => p.peerId === link.peerId)) peers.push({ peerId: link.peerId, labels: { host: link.name }, services: [] });
  }
  peers.sort((a, b) => a.peerId.localeCompare(b.peerId));
  const display = (p: Peer) => props.preferences.aliases.get(p.peerId) ?? machineName(p);
  const assignments = props.runs.flatMap(run => run.tasks.map(task => ({
    run: run.id, task, peerId: task.currentPeer ?? run.members.find(m => m.id === task.memberId)?.peerId,
  })));
  const workload = (id: string) => assignments.filter(a => a.peerId === id);
  const caption = (peer: Peer) => {
    if (!evidence) return "Checking";
    const member = members.find(m => m.peerId === peer.peerId);
    const link = relationship(peer, links);
    if (!member && !link && peer.services.length && !peer.services.some(s => s.type === "mcp")) return "Discovery only";
    if (!member) return linkLabel(link);
    if (!peer.services.some(s => s.type === "mcp" && s.name === member.service)) return "Offline";
    return member.disconnected ? "Available" : "Connected";
  };
  const { colors, fontSize } = theme;
  const [{ id: selected, open }, select] = useState({ id: props.focus ?? "", open: false });
  const [filter, choose] = useState("");
  const [page, move] = useState(0);
  const [width, resize] = useState(0);
  const types = [...new Set(peers.flatMap(peer => peer.services.map(s => s.type)))].sort();
  const active = types.find(type => type === filter);
  const matches = peers.filter(peer => !active || peer.services.some(s => s.type === active));
  const index = matches.findIndex(p => p.peerId === selected);
  const last = Math.max(0, Math.ceil(matches.length / pageSize) - 1);
  const current = index >= 0 ? Math.floor(index / pageSize) : Math.min(page, last);
  const shown = matches.slice(current * pageSize, (current + 1) * pageSize);
  const peer = selected ? matches[index] : shown[0];
  const details = open && selected === peer?.peerId;
  const side = !layout.compact && width >= 840;
  const detail = { color: colors.foregroundMuted, fontSize: fontSize?.sm ?? 12 };
  const row = { flexDirection: "row" as const, alignItems: "center" as const, flexWrap: "wrap" as const, gap: 6 };
  function step(next: number) {
    select({ id: "", open: false });
    move(next);
  }
  const [requestedService, selectService] = useState<string>();
  function inspect(id: string, service?: string) {
    report("");
    selectService(service);
    move(current);
    select({ id: id || props.caller, open: !!id && !members.some(m => m.peerId === id) });
  }
  const [scan, scanned] = useState<Peer[]>();
  const [discovering, busy] = useState(false);
  const [feedback, report] = useState("");
  useEffect(() => {
    if (!scan || !evidence) return;
    scanned(undefined);
    const candidate = scan.find(p => !evidence.removed?.includes(p.peerId) && p.services.length && caption(p) === "Available");
    if (candidate) {
      choose("");
      inspect(candidate.peerId);
    } else report("No new machines available to connect.");
  }, [scan, evidence]);
  return <View onLayout={event => resize(event.nativeEvent.layout.width)} style={{ gap: 12 }}>
    <View style={{ ...row, justifyContent: "space-between" }}>
      <View style={{ gap: 5 }}>
        <Text accessibilityRole="header" style={{ color: colors.foreground, fontWeight: "600", fontSize: fontSize?.xl ?? 20 }}>Machines</Text>
        <View style={row}>
          <StatusPill theme={theme} label={`${props.peers.length} other ${props.peers.length === 1 ? "machine" : "machines"} online in Mesh`} tone="success" dot />
        </View>
      </View>
      <PulseButton theme={theme} compact primary disabled={discovering}
        label={discovering ? "Discovering…" : "Discover nodes"} onPress={async () => {
          busy(true);
          try {
            scanned(await props.discover());
          } finally { busy(false); }
        }} />
    </View>
    {!!feedback && <Text accessibilityLiveRegion="polite" style={detail}>{feedback}</Text>}
    {!props.peers.length && peers.length > 0 && <Text style={detail}>No other machines are online in Mesh. Showing machines you connected before.</Text>}
    {query.isError && <Text style={detail}>Couldn't check connections. Refresh to try again.</Text>}
    {links.filter(l => l.phase === "incoming" && l.peerId !== peer?.peerId).map(l => <Pressable key={l.peerId + ":" + l.service}
      accessibilityRole="button" accessibilityLabel={"Review request from " + l.name}
      onPress={() => { choose(""); inspect(l.peerId, l.service); }}
      style={{ ...row, minHeight: 52, padding: 12, borderRadius: 12, backgroundColor: colors.surface1, borderLeftWidth: 3, borderColor: colors.accent }}>
      <Text style={{ ...detail, color: colors.foreground, fontWeight: "600", flexGrow: 1 }}>{l.name} wants to connect</Text>
      <Text style={{ ...detail, color: colors.accent, fontWeight: "600" }}>Review</Text>
    </Pressable>)}
    {types.length > 1 && <View style={row}>
      {["", ...types].map(type => {
        const label = type.toUpperCase() || "All";
        const picked = (active ?? "") === type;
        return <Pressable key={label} accessibilityRole="button" accessibilityLabel={"Filter · " + label}
          accessibilityState={{ selected: picked }} onPress={() => { choose(type); step(0); }}
          style={{ minHeight: 44, borderRadius: 22, paddingHorizontal: 14, justifyContent: "center",
            backgroundColor: picked ? colors.accent : colors.surface1 }}>
          <Text style={{ ...detail, color: picked ? colors.accentForeground ?? colors.surface0 : colors.foreground,
            fontWeight: "600" }}>{label}</Text>
        </Pressable>;
      })}
    </View>}
    <View style={{ flexDirection: side ? "row" : "column", alignItems: "stretch", gap: 14 }}>
      <View style={{ ...(side && { flex: 1 }), gap: 8 }}>
        <Network theme={theme} label={props.preferences.aliases.get(props.caller) ?? host.label ?? "This machine"}
          display={display} peers={shown} selected={peer?.peerId ?? ""}
          inspect={inspect} links={links} caption={caption} />
        {last > 0 && <View style={{ ...row, justifyContent: "space-between" }}>
          {[-1, 1].map(delta => {
            const next = current + delta;
            const disabled = next < 0 || next > last;
            return <Pressable key={delta} accessibilityRole="button" accessibilityLabel={delta < 0 ? "Previous machines" : "Next machines"}
              disabled={disabled} onPress={() => step(next)} style={{ ...row, minHeight: 44, paddingHorizontal: 10, opacity: disabled ? 0.4 : 1 }}>
              <Text style={{ ...detail, color: colors.foreground }}>{delta < 0 ? "‹ Previous" : "Next ›"}</Text>
            </Pressable>;
          })}
          <Text style={detail}>{current + 1} / {last + 1}</Text>
        </View>}
      </View>
      <View style={{ gap: 8, width: side ? Math.min(384, width * 0.36) : undefined }}>
        {!peer && (!selected || selected === props.caller) && <View style={{ padding: 18, backgroundColor: colors.surface1,
          gap: 10, borderRadius: 14, borderWidth: 1, borderColor: colors.border }}>
          <Text style={{ ...detail, color: colors.foreground, fontWeight: "600" }}>{props.preferences.aliases.get(props.caller) ?? host.label ?? "This machine"}</Text>
          <Text selectable style={detail}>Machine ID · {props.caller}</Text>
          <RenameMachine key={props.caller} theme={theme} machineId={props.caller}
            reported={host.label ?? "This machine"} preferences={props.preferences} />
        </View>}
        {!peer && !!selected && selected !== props.caller && <Text style={detail}>Selected machine unavailable</Text>}
        {peer && <>
        {peers.some(p => p.peerId !== peer.peerId && display(p) === display(peer)) &&
          <Text style={{ ...detail, color: colors.statusWarning }}>Another ID uses this name. Verify the full peer ID. Trust does not transfer.</Text>}
        <MachineCard {...props} rename={<RenameMachine key={peer.peerId} theme={theme} machineId={peer.peerId}
          reported={machineName(peer)} preferences={props.preferences} />} displayName={display(peer)} status={caption(peer)} approved={evidence?.approved ?? []}
          member={members.find(m => m.peerId === peer.peerId)} links={links} projects={query.isSuccess ? query.data.projects : []} refreshLinks={query.refetch}
          projectsUnavailable={query.isSuccess && query.data.projectsUnavailable}
          initialService={requestedService} key={JSON.stringify([peer.peerId, details, requestedService])} peer={peer} details={details}
          expand={open => { move(current); select({ id: peer.peerId, open }); }} />
        {details && workload(peer.peerId).map(({ run, task }) => <Pressable key={run + ":" + task.id} accessibilityRole="button"
          onPress={() => props.openRun(run, task.id)} style={{ padding: 12, minHeight: 44, gap: 4 }}>
          <Text style={{ ...detail, color: colors.foreground }}>Open task · {task.title}</Text>
          <Text style={detail}>{props.stale || task.stale ? "Stale" : task.state} · {coverage(task)}</Text>
        </Pressable>)}
        </>}
      </View>
    </View>
  </View>;
}

type NetworkProps = Pick<Props, "theme"> & {
  display: (p: Peer) => string; links: Link[]; caption: (peer: Peer) => string; label: string; peers: Peer[]; selected: string; inspect: (id: string) => void;
};

function Network({ peers, links, display, caption, ...props }: NetworkProps) {
  return <MachineNetwork {...props} points={peers.map(peer => {
    const service = peer.services[0]?.type;
    const link = relationship(peer, links);
    const status = caption(peer);
    const active = !!peer.services.length;
    const pulse = active && status === "Available";
    const connected = status === "Connected";
    const reachable = link?.state === "connected";
    return {
      id: peer.peerId, name: display(peer), caption: status, pulse,
      icon: service === "inference" ? "Cpu" : service === "egress" ? "Globe" : service === "acp" ? "Terminal" : "Server",
      tone: connected ? "success" : pulse ? "accent" : reachable ? "warning" : link?.state === "denied" ? "danger" : "neutral",
      edge: !active ? undefined : connected ? "solid" : reachable ? "dotted" : undefined,
    };
  })} />;
}

type MapPoint = {
  id: string; name: string; icon: string; caption: string; tone: Tone;
  pulse?: boolean; edge?: "solid" | "dotted";
};

// Shared layout only. Each transport supplies its own identities and connection evidence.
export function MachineNetwork({ theme, label, points: entries, selected, inspect, native }:
  Pick<NetworkProps, "theme" | "label" | "selected" | "inspect"> & { points: MapPoint[]; native?: boolean }) {
  const { colors, fontSize } = theme;
  const [width, resize] = useState(320);
  const [zoom, scale] = useState(1);
  const pinch = useRef(0);
  const distance = (event: GestureResponderEvent) => {
    const [a, b] = event.nativeEvent.touches;
    return a && b ? Math.hypot(a.pageX - b.pageX, a.pageY - b.pageY) : 0;
  };
  const adjust = (n: number) => scale(Math.min(1.5, Math.max(0.8, n)));
  const count = entries.length;
  const compact = width < 460;
  const height = (count < 2 ? (compact ? 226 : 364) : (compact ? (native ? 336 : 408) : 456)) * zoom;
  const radius = Math.min(width / 8, (compact ? 26 : count === 1 ? 39 : 32) * zoom);
  const center = { x: width * (count === 1 ? 0.25 : 0.5), y: height / 2 };
  const detail = { color: colors.foregroundMuted, fontSize: fontSize?.sm ?? 12 };
  const inset = height * (native && compact ? 0.17 : 0.21);
  const points = entries.map((point, i) => {
    const top = Math.ceil(count / 2);
    const columns = i < top ? top : count - top;
    const column = i < top ? i : i - top;
    const x = count === 1 ? width * 0.75 : width * (column + 0.5) / columns;
    const y = count === 1 ? center.y : i < top ? inset : height - inset;
    return { ...point, x, y, selected: point.id === selected };
  });
  const nodes = [{ ...center, id: "", name: label, icon: "Laptop", caption: "This machine", tone: "success" as const, pulse: false, selected: !selected }, ...points];
  const span = Math.max(64, Math.floor(Math.min(182 * zoom, width / Math.max(2, Math.ceil(count / 2)) - 14)));
  return <View style={{ backgroundColor: colors.surface1, borderWidth: 1, borderColor: colors.border, borderRadius: 18, overflow: "hidden" }}>
    <View onLayout={event => resize(event.nativeEvent.layout.width)} style={{ height, overflow: "hidden" }}
      onTouchStart={e => { pinch.current = distance(e) / zoom; }}
      onTouchMove={e => { const d = distance(e); if (d && pinch.current) adjust(d / pinch.current); }}
      onTouchEnd={() => { pinch.current = 0; }}>
      {[1, 2, 3, 4].map(i => {
        const r = radius + i * (compact ? 34 : 50);
        return <View key={i} pointerEvents="none" style={{ position: "absolute", left: center.x - r, top: center.y - r,
          width: r * 2, height: r * 2, borderRadius: r, borderWidth: 1, borderColor: colors.accent, opacity: 0.14 }} />;
      })}
      {points.map(point => {
        const x = point.x - center.x, y = point.y - center.y;
        const length = Math.hypot(x, y);
        if (!point.edge) return null;
        const solid = point.edge === "solid";
        const color = solid || native ? colors.accent : colors.statusWarning;
        const span = length;
        return <Pressable key={point.id} accessibilityRole="button" onPress={() => inspect(point.id)}
          accessibilityLabel={"Inspect connection · " + point.name + " · " + point.caption}
          style={{ position: "absolute", height: 44, width: span, justifyContent: "center",
            left: center.x + (x - span) / 2, top: center.y + y / 2 - 22, transform: [{ rotate: Math.atan2(y, x) + "rad" }] }}>
          {solid ? <View style={{ height: 3, backgroundColor: color }} /> :
            <View style={{ flexDirection: "row", justifyContent: "space-evenly" }}>
              {Array.from({ length: Math.max(2, Math.floor(span / 10)) }, (_, i) =>
                <View key={i} style={{ width: 4, height: 4, borderRadius: 2, backgroundColor: color }} />)}
            </View>}
        </Pressable>;
      })}
      {nodes.map(node => {
        const local = !node.id;
        const accent = node.selected || local;
        const candidate = node.pulse;
        const light = toneColor(theme, node.tone);
        const nodeWidth = local && count !== 1 ? Math.min(width - 14, 182 * zoom) : span;
        return <Pressable key={node.id} accessibilityRole="button" accessibilityState={{ selected: node.selected }}
          accessibilityLabel={local ? "Inspect this machine" : "Inspect machine · " + node.name}
          accessibilityHint={node.caption}
          onPress={() => inspect(node.id)} style={{ position: "absolute", left: node.x - nodeWidth / 2, top: node.y - 42,
            width: nodeWidth, minHeight: 84, paddingHorizontal: 6, paddingVertical: 10, justifyContent: "center",
            borderWidth: 1, borderRadius: 13, borderColor: node.selected || candidate ? colors.accent : colors.border,
            backgroundColor: colors.surface2, alignItems: "center", gap: 6 }}>
          {candidate && <Beacon colors={colors} />}
          <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
            <Icon name={node.icon} size={compact ? 16 : 19} color={accent ? colors.accent : light} />
            <Text numberOfLines={1} ellipsizeMode="middle" style={{ flexShrink: 1, color: colors.foreground,
              fontSize: fontSize?.base ?? 14, fontWeight: "600" }}>{node.name}</Text>
          </View>
          <Text numberOfLines={2} style={{ ...detail, color: light, textAlign: "center" }}>● {node.caption}</Text>
        </Pressable>;
      })}
    </View>
    <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 8, padding: 12,
      borderColor: colors.border, borderTopWidth: 1 }}>
      {count ? <>
        {native ? <>
          <Text style={{ ...detail, color: colors.accent }}>━━ Daemon</Text>
          <Text style={{ ...detail, color: colors.accent }}>··· App only</Text>
        </> : <>
          <Text style={{ ...detail, color: colors.accent }}>◉ Available</Text>
          <Text style={{ ...detail, color: colors.statusWarning }}>··· Reachable</Text>
          <Text style={{ ...detail, color: colors.statusSuccess }}>━━ Connected</Text>
        </>}
        <View style={{ flexDirection: "row", marginLeft: "auto" }}>
        {[-1, 1].map(d => <Pressable key={d} accessibilityRole="button" accessibilityLabel={d < 0 ? "Zoom out" : "Zoom in"}
          onPress={() => adjust(zoom + d * 0.15)} style={{ width: 44, minHeight: 44, justifyContent: "center", alignItems: "center" }}>
          <Text style={{ color: colors.foreground, fontSize: 18 }}>{d < 0 ? "−" : "+"}</Text>
        </Pressable>)}
        </View>
      </> : <Text style={detail}>{native ? "No other hosts connected in Paseo." : "No other machines on this Mesh. Choose Discover nodes to get started."}</Text>}
    </View>
  </View>;
}

function Beacon({ colors }: { colors: Props["theme"]["colors"] }) {
  const [pulse] = useState(() => Animated && new Animated.Value(0));
  useEffect(() => {
    if (!pulse || !AccessibilityInfo?.isReduceMotionEnabled) return;
    let active = true;
    const animation = Animated.loop(Animated.timing(pulse, { toValue: 1, duration: 2000, useNativeDriver: false }));
    const update = (reduced: boolean) => {
      if (!active) return;
      animation.stop();
      pulse.setValue(0);
      if (!reduced) { animation.reset(); animation.start(); }
    };
    void AccessibilityInfo.isReduceMotionEnabled().then(update, () => update(true));
    const listener = AccessibilityInfo.addEventListener("reduceMotionChanged", update);
    return () => { active = false; listener?.remove(); animation.stop(); };
  }, [pulse]);
  if (!pulse) return null;
  return <Animated.View pointerEvents="none" style={{ position: "absolute", top: -3, left: -3, right: -3, bottom: -3, borderRadius: 15, borderWidth: 2,
    borderColor: colors.accent,
    opacity: pulse.interpolate({ inputRange: [0, 1], outputRange: [0.8, 0] }),
    transform: [{ scaleX: pulse.interpolate({ inputRange: [0, 1], outputRange: [1, 1.25] }) },
      { scaleY: pulse.interpolate({ inputRange: [0, 1], outputRange: [1, 1.54] }) }] }} />;
}
