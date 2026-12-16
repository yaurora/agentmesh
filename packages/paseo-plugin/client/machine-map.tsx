import { useEffect, useRef, useState } from "react";
import { AccessibilityInfo, Animated, Pressable, Text, View, type GestureResponderEvent } from "react-native";
import { useQuery } from "@tanstack/react-query";
import { useRpc } from "@getpaseo/plugin/client";
import { linksRpc, type Link } from "../shared/trust";
import type { Run } from "../shared/events";
import { coverage, matches as taskMatches } from "./graph";
import { relationship, linkLabel } from "./trust";
import { Icon } from "@getpaseo/plugin/client/ui";
import type { Peer } from "../shared/discovery";
import { MachineCard, machineName, type MachineProps } from "./machines";
import { MicroLabel, ProgressBar, StatusPill } from "./pulse";

type Props = Omit<MachineProps, "peer"> & { local: () => void; connection: React.ReactNode; focus?: string | undefined;
  runs: Run[]; stale: boolean; openTeam: (run: string, task: string) => void;
};
const pageSize = 6;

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
  const peers = [...props.peers];
  for (const link of links) {
    if (!peers.some(p => p.peerId === link.peerId)) peers.push({ peerId: link.peerId, labels: { host: link.name }, services: [] });
  }
  peers.sort((a, b) => a.peerId.localeCompare(b.peerId));
  const [mode, view] = useState("Map");
  const [state, filterState] = useState("All states");
  const [layer, overlay] = useState("Status");
  const assignments = props.runs.flatMap(run => run.tasks.map(task => ({
    run: run.id, task, peerId: task.currentPeer ?? run.members.find(m => m.id === task.memberId)?.peerId,
  })));
  const workload = (id: string) => assignments.filter(a => a.peerId === id);
  const caption = (peer: Peer) => {
    const link = relationship(peer, links);
    if (layer === "Status") return linkLabel(link);
    if (layer === "Services") return peer.services.map(s => s.type.toUpperCase()).join(" · ") || "Unavailable";
    const work = workload(peer.peerId);
    if (props.stale) return "Stale";
    if (layer === "Recovery") return work.length ? work.filter(a => coverage(a.task) === "Verified off machine").length + "/" + work.length + " portable" : "No tasks";
    return work.filter(a => taskMatches(a.task, "Working")).length + " active";
  };
  const { colors, fontSize } = theme;
  const [{ id: selected, open }, select] = useState({ id: props.focus ?? "", open: false });
  const [filter, choose] = useState("");
  const [page, move] = useState(0);
  const [width, resize] = useState(0);
  const types = [...new Set(peers.flatMap(peer => peer.services.map(s => s.type)))].sort();
  const active = types.find(type => type === filter);
  const states = [...new Set(peers.map(peer => linkLabel(relationship(peer, links))))];
  const matches = peers.filter(peer => (!active || peer.services.some(s => s.type === active)) &&
    (state === "All states" || linkLabel(relationship(peer, links)) === state));
  const index = matches.findIndex(p => p.peerId === selected);
  const last = Math.max(0, Math.ceil(matches.length / pageSize) - 1);
  const current = index >= 0 ? Math.floor(index / pageSize) : Math.min(page, last);
  const shown = matches.slice(current * pageSize, (current + 1) * pageSize);
  const peer = selected === props.caller ? undefined : matches[index] ?? shown[0];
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
    selectService(service);
    move(current);
    select({ id: id || props.caller, open: !!id });
    if (!id) props.local();
  }
  function chips(items: string[], value: string, change: (s: string) => void) {
    return <View style={row}>{items.map(item => <Pressable key={item} accessibilityRole="button"
      accessibilityState={{ selected: value === item }} onPress={() => change(item)}
      style={{ paddingHorizontal: 10, minHeight: 44, borderRadius: 10, justifyContent: "center",
        backgroundColor: value === item ? colors.surface2 : colors.surface1 }}>
      <Text style={{ ...detail, color: value === item ? colors.foreground : colors.foregroundMuted, fontWeight: "600" }}>{item}</Text>
    </Pressable>)}</View>;
  }
  return <View onLayout={event => resize(event.nativeEvent.layout.width)} style={{ gap: 12 }}>
    <View style={{ ...row, justifyContent: "space-between" }}>
      {chips(["Map", "Matrix", "List"], mode, view)}
      {chips(["Status", "Services", "Workload", "Recovery"], layer, overlay)}
    </View>
    {!props.peers.length && peers.length > 0 && <Text style={detail}>No other machines are online. Showing machines you connected before.</Text>}
    {query.isError && <Text style={detail}>Couldn't check connections. Refresh to try again.</Text>}
    {links.filter(l => l.phase === "incoming" && l.peerId !== peer?.peerId).map(l => <Pressable key={l.peerId + ":" + l.service}
      accessibilityRole="button" accessibilityLabel={"Review request from " + l.name}
      onPress={() => { choose(""); filterState("All states"); inspect(l.peerId, l.service); }}
      style={{ ...row, minHeight: 52, padding: 12, borderRadius: 12, backgroundColor: colors.surface1, borderLeftWidth: 3, borderColor: colors.accent }}>
      <Text style={{ ...detail, color: colors.foreground, fontWeight: "600", flexGrow: 1 }}>{l.name} wants to connect</Text>
      <Text style={{ ...detail, color: colors.accent, fontWeight: "600" }}>Review</Text>
    </Pressable>)}
    {(states.length > 1 || state !== "All states") && chips(["All states", ...states], state, s => { filterState(s); step(0); })}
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
        {mode === "Map" ? <Network theme={theme} label={host.label || "This machine"} peers={shown} selected={peer?.peerId ?? ""}
          connection={props.connection} inspect={inspect} links={links} caption={caption} />
          : mode === "Matrix" ? <View style={{
            backgroundColor: colors.surface1, borderWidth: 1, borderColor: colors.border,
            borderRadius: 14, padding: 14, gap: 10,
          }}>
            <MicroLabel theme={theme} tone="accent">Fleet Capability Matrix · App-Introduced Machines</MicroLabel>
            {shown.map(item => {
              const work = workload(item.peerId);
              const activeCount = work.filter(a => taskMatches(a.task, "Working")).length;
              const hw = [item.labels.os, item.labels.arch, item.labels.gpu].filter(Boolean).join(" · ") || "Hardware unreported";
              const st = linkLabel(relationship(item, links));
              return <Pressable key={item.peerId} accessibilityRole="button"
                accessibilityLabel={"Inspect machine · " + machineName(item)}
                onPress={() => inspect(item.peerId)}
                style={{
                  backgroundColor: peer?.peerId === item.peerId ? colors.surface2 : colors.surface0,
                  borderWidth: 1, borderColor: peer?.peerId === item.peerId ? colors.accent : colors.border,
                  borderRadius: 11, padding: 12, gap: 6,
                }}>
                <View style={{ ...row, justifyContent: "space-between" }}>
                  <Text style={{ color: colors.foreground, fontSize: fontSize?.base ?? 14, fontWeight: "700" }}>{machineName(item)}</Text>
                  <StatusPill theme={theme} label={st} dot tone={st === "Connected" ? "success" : st === "Offline" ? "danger" : "accent"} />
                </View>
                <Text style={{ ...detail, fontFamily: "monospace" }}>{hw}</Text>
                <View style={{ ...row, justifyContent: "space-between" }}>
                  <Text style={detail}>{item.services.map(s => `${s.type}://${s.name}`).join(" · ") || "No advertised services"}</Text>
                  <Text style={{ ...detail, fontFamily: "monospace" }}>{activeCount} active</Text>
                </View>
                <ProgressBar theme={theme} percent={Math.min(100, activeCount * 25)} tone={activeCount ? "success" : "accent"} />
              </Pressable>;
            })}
            {!shown.length && <Text style={detail}>No machines match these filters.</Text>}
            {props.connection}
          </View> : <>
          {shown.map(item => <Pressable key={item.peerId} accessibilityRole="button" accessibilityLabel={"Inspect machine · " + machineName(item)}
            onPress={() => inspect(item.peerId)} style={{ ...row, borderRadius: 12, backgroundColor: colors.surface1, borderWidth: 1, borderColor: colors.border, minHeight: 56, padding: 12 }}>
            <Text style={{ ...detail, color: colors.foreground, flexGrow: 1 }}>{machineName(item)}</Text>
            <Text style={detail}>{caption(item)}</Text>
          </Pressable>)}
          {!shown.length && <Text style={detail}>No machines match these filters.</Text>}
          {props.connection}
        </>}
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
      {peer && <View style={side ? { width: Math.min(384, width * 0.36) } : {}}>
        {peers.some(p => p.peerId !== peer.peerId && machineName(p) === machineName(peer)) &&
          <Text style={{ ...detail, color: colors.statusWarning }}>Another ID uses this name. Verify the full peer ID. Trust does not transfer.</Text>}
        <MachineCard {...props} links={links} projects={query.isSuccess ? query.data.projects : []} refreshLinks={query.refetch}
          projectsUnavailable={query.isSuccess && query.data.projectsUnavailable} unattended={query.isSuccess && query.data.unattended}
          initialService={requestedService} key={JSON.stringify([peer.peerId, details, requestedService])} peer={peer} details={details}
          expand={open => { move(current); select({ id: peer.peerId, open }); }} />
        {details && workload(peer.peerId).map(({ run, task }) => <Pressable key={run + ":" + task.id} accessibilityRole="button"
          onPress={() => props.openTeam(run, task.id)} style={{ padding: 12, minHeight: 44, gap: 4 }}>
          <Text style={{ ...detail, color: colors.foreground }}>Open task · {task.title}</Text>
          <Text style={detail}>{props.stale || task.stale ? "Stale" : task.state} · {coverage(task)}</Text>
        </Pressable>)}
      </View>}
    </View>
  </View>;
}

type NetworkProps = Pick<Props, "theme" | "connection"> & {
  links: Link[]; caption: (peer: Peer) => string; label: string; peers: Peer[]; selected: string; inspect: (id: string) => void;
};

function Network({ theme: { colors, fontSize }, label, peers, selected, inspect, connection, links, caption }: NetworkProps) {
  const [width, resize] = useState(320);
  const [zoom, scale] = useState(1);
  const pinch = useRef(0);
  const distance = (event: GestureResponderEvent) => {
    const [a, b] = event.nativeEvent.touches;
    return a && b ? Math.hypot(a.pageX - b.pageX, a.pageY - b.pageY) : 0;
  };
  const adjust = (n: number) => scale(Math.min(1.5, Math.max(0.8, n)));
  const count = peers.length;
  const compact = width < 460;
  const height = (count < 2 ? (compact ? 226 : 364) : (compact ? 408 : 456)) * zoom;
  const radius = Math.min(width / 8, (compact ? 26 : count === 1 ? 39 : 32) * zoom);
  const center = { x: width * (count === 1 ? 0.25 : 0.5), y: height / 2 - 20 };
  const detail = { color: colors.foregroundMuted, fontSize: fontSize?.sm ?? 12 };
  const points = peers.map((peer, i) => {
    const selectedPeer = peer.peerId === selected;
    const service = peer.services[0]?.type;
    const link = relationship(peer, links);
    const icon = service === "inference" ? "Cpu" : service === "egress" ? "Globe" : service === "acp" ? "Terminal" : "Server";
    const top = Math.ceil(count / 2);
    const columns = i < top ? top : count - top;
    const column = i < top ? i : i - top;
    const x = count === 1 ? width * 0.75 : width * (column + 0.5) / columns;
    const y = count === 1 ? center.y : i < top ? radius + 20 : height - radius - 60;
    return { x, y, name: machineName(peer), id: peer.peerId, icon, caption: caption(peer), link, active: !!peer.services.length, selected: selectedPeer };
  });
  const nodes = [{ ...center, id: "", name: label, icon: "Laptop", caption: "This machine", link: undefined, active: true, selected: !selected }, ...points];
  const span = Math.floor(Math.min(184, width / Math.max(2, Math.ceil(count / 2))) - 6);
  return <View style={{ backgroundColor: colors.surface1, borderWidth: 1, borderColor: colors.border, borderRadius: 18, overflow: "hidden" }}>
    <View onLayout={event => resize(event.nativeEvent.layout.width)} style={{ height, overflow: "hidden" }}
      onTouchStart={e => { pinch.current = distance(e) / zoom; }}
      onTouchMove={e => { const d = distance(e); if (d && pinch.current) adjust(d / pinch.current); }}
      onTouchEnd={() => { pinch.current = 0; }}>
      {Array.from({ length: Math.floor(width / 44) }, (_, i) => <View key={i} pointerEvents="none"
        style={{ position: "absolute", top: 0, bottom: 0, left: i * 44 + 22, width: 1, backgroundColor: colors.border, opacity: 0.26 }} />)}
      {Array.from({ length: Math.floor(height / 44) }, (_, i) => <View key={i} pointerEvents="none"
        style={{ position: "absolute", left: 0, right: 0, top: i * 44 + 22, height: 1, backgroundColor: colors.border, opacity: 0.26 }} />)}
      {[1, 2, 3, 4].map(i => {
        const r = radius + i * (compact ? 34 : 50);
        return <View key={i} pointerEvents="none" style={{ position: "absolute", left: center.x - r, top: center.y - r,
          width: r * 2, height: r * 2, borderRadius: r, borderWidth: 1, borderColor: colors.accent, opacity: 0.14 }} />;
      })}
      {points.map(point => {
        const x = point.x - center.x, y = point.y - center.y;
        const length = Math.hypot(x, y);
        const trusted = point.link?.state === "trusted";
        if (!point.active || (!trusted && point.link?.state !== "connected")) return null;
        const color = trusted ? colors.statusSuccess : colors.statusWarning;
        const span = Math.max(0, length - radius * 2);
        return <Pressable key={point.id} accessibilityRole="button" onPress={() => inspect(point.id)}
          accessibilityLabel={"Inspect connection · " + point.name + " · " + linkLabel(point.link)}
          style={{ position: "absolute", height: 44, width: span, justifyContent: "center",
            left: center.x + (x - span) / 2, top: center.y + y / 2 - 22, transform: [{ rotate: Math.atan2(y, x) + "rad" }] }}>
          {trusted ? <View style={{ height: 3, backgroundColor: color }} /> :
            <View style={{ flexDirection: "row", justifyContent: "space-evenly" }}>
              {Array.from({ length: Math.max(2, Math.floor(span / 10)) }, (_, i) =>
                <View key={i} style={{ width: 4, height: 4, borderRadius: 2, backgroundColor: color }} />)}
            </View>}
        </Pressable>;
      })}
      {nodes.map(node => {
        const local = !node.id;
        const accent = node.selected || local;
        const candidate = !local && !node.link;
        const light = local || node.link?.state === "trusted" ? colors.statusSuccess : candidate ? colors.accent :
          node.link?.state === "connected" ? colors.statusWarning : node.link?.state === "denied" ? colors.statusDanger : colors.foregroundMuted;
        const nodeWidth = local && count !== 1 ? Math.min(width - 10, 194) : span;
        return <Pressable key={node.id} accessibilityRole="button" accessibilityState={{ selected: node.selected }}
          accessibilityLabel={local ? "Inspect this machine" : "Inspect machine · " + node.name}
          onPress={() => inspect(node.id)} style={{ position: "absolute", left: node.x - nodeWidth / 2, top: node.y - radius,
            width: nodeWidth, alignItems: "center", gap: 6, opacity: node.active ? 1 : 0.65 }}>
          {candidate && <Beacon radius={radius} colors={colors} />}
          {accent && <View style={{ position: "absolute", width: 2 * radius + 20, height: 2 * radius + 20,
            top: -10, borderRadius: radius + 10, backgroundColor: colors.accent, opacity: 0.15 }} />}
          <View style={{ width: radius * 2, height: radius * 2, borderRadius: radius, alignItems: "center", justifyContent: "center",
            borderWidth: 2, borderColor: accent ? colors.accent : colors.border, backgroundColor: local ? colors.accent : colors.surface2 }}>
            <Icon name={node.icon} size={compact ? 22 : 28}
              color={local ? colors.accentForeground ?? colors.surface0 : colors.foreground} />
            <View style={{ position: "absolute", right: -1, bottom: 0, width: 15, height: 15, borderRadius: 8,
              backgroundColor: light, borderColor: colors.surface1, borderWidth: 3 }} />
          </View>
          <View style={{ maxWidth: "100%", alignItems: "center", paddingHorizontal: 4, borderRadius: 6, backgroundColor: colors.surface1 }}>
            <Text numberOfLines={1} ellipsizeMode="middle" style={{ color: colors.foreground, fontSize: fontSize?.base ?? 14,
              fontWeight: "600" }}>{node.name}</Text>
            <Text numberOfLines={1} style={detail}>{node.caption}</Text>
          </View>
        </Pressable>;
      })}
    </View>
    <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 8, padding: 12,
      borderColor: colors.border, borderTopWidth: 1 }}>
      {count ? <>
        <Text style={{ ...detail, color: colors.accent }}>◉ Available</Text>
        <Text style={{ ...detail, color: colors.statusWarning }}>··· Reachable</Text>
        <Text style={{ ...detail, color: colors.statusSuccess }}>━━ Connected</Text>
        {[-1, 1].map(d => <Pressable key={d} accessibilityRole="button" accessibilityLabel={d < 0 ? "Zoom out" : "Zoom in"}
          onPress={() => adjust(zoom + d * 0.15)} style={{ width: 44, minHeight: 44, justifyContent: "center", alignItems: "center" }}>
          <Text style={{ color: colors.foreground, fontSize: 18 }}>{d < 0 ? "−" : "+"}</Text>
        </Pressable>)}
      </> : <Text style={detail}>No other machines yet. Choose Add a machine to get started.</Text>}
      {connection}
    </View>
  </View>;
}

function Beacon({ radius, colors }: { radius: number; colors: Props["theme"]["colors"] }) {
  const [pulse] = useState(() => Animated && new Animated.Value(0));
  useEffect(() => {
    if (!pulse || !AccessibilityInfo?.isReduceMotionEnabled) return;
    let active = true;
    const animation = Animated.loop(Animated.sequence([1, 0].map(toValue =>
      Animated.timing(pulse, { toValue, duration: 1600, useNativeDriver: false }))));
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
  return <Animated.View pointerEvents="none" style={{ position: "absolute", top: -7, width: 2 * radius + 14,
    height: 2 * radius + 14, borderRadius: radius + 7, borderWidth: 2,
    borderColor: pulse.interpolate({ inputRange: [0, 1], outputRange: [colors.accent, colors.statusWarning] }),
    opacity: pulse.interpolate({ inputRange: [0, 1], outputRange: [0.4, 0.85] }),
    transform: [{ scale: pulse.interpolate({ inputRange: [0, 1], outputRange: [1, 1.2] }) }] }} />;
}
