import { useState } from "react";
import { Pressable, Text, View } from "react-native";
import { Icon } from "@getpaseo/plugin/client/ui";
import type { Peer } from "../shared/discovery";
import { MachineCard, machineName, type MachineProps } from "./machines";

type Props = Omit<MachineProps, "peer"> & { local: () => void; connection: React.ReactNode };
const pageSize = 6;

export function MachineMap(props: Props) {
  const { peers, host, theme, layout } = props;
  const { colors, fontSize } = theme;
  const [{ id: selected, open }, select] = useState({ id: "", open: false });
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
  const peer = selected === props.caller ? undefined : matches[index] ?? shown[0];
  const details = open && selected === peer?.peerId;
  const side = !layout.compact && width >= 840;
  const detail = { color: colors.foregroundMuted, fontSize: fontSize?.sm ?? 12 };
  const row = { flexDirection: "row" as const, alignItems: "center" as const, flexWrap: "wrap" as const, gap: 6 };
  function step(next: number) {
    select({ id: "", open: false });
    move(next);
  }
  return <View onLayout={event => resize(event.nativeEvent.layout.width)} style={{ gap: 12 }}>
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
        <Network theme={theme} label={host.label || "This machine"} peers={shown} selected={peer?.peerId ?? ""} connection={props.connection}
          inspect={id => { move(current); select({ id: id || props.caller, open: !!id }); if (!id) props.local(); }} />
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
        <MachineCard {...props} key={JSON.stringify([peer.peerId, details])} peer={peer} details={details}
          expand={open => { move(current); select({ id: peer.peerId, open }); }} />
      </View>}
    </View>
  </View>;
}

type NetworkProps = Pick<Props, "theme" | "connection"> & {
  label: string; peers: Peer[]; selected: string; inspect: (id: string) => void;
};

function Network({ theme: { colors, fontSize }, label, peers, selected, inspect, connection }: NetworkProps) {
  const [width, resize] = useState(320);
  const count = peers.length;
  const compact = width < 460;
  const height = count < 2 ? (compact ? 226 : 364) : (compact ? 408 : 456);
  const radius = compact ? 26 : count === 1 ? 39 : 32;
  const center = { x: width * (count === 1 ? 0.25 : 0.5), y: height / 2 - 20 };
  const detail = { color: colors.foregroundMuted, fontSize: fontSize?.sm ?? 12 };
  const points = peers.map((peer, i) => {
    const selectedPeer = peer.peerId === selected;
    const services = [...new Set(peer.services.map(s => s.type.toUpperCase()))];
    const caption = services.length > 1 ? services[0] + " +" + (services.length - 1) : services[0];
    const icon = caption === "INFERENCE" ? "Cpu" : caption === "EGRESS" ? "Globe" : caption === "ACP" ? "Terminal" : "Server";
    const top = Math.ceil(count / 2);
    const columns = i < top ? top : count - top;
    const column = i < top ? i : i - top;
    const x = count === 1 ? width * 0.75 : width * (column + 0.5) / columns;
    const y = count === 1 ? center.y : i < top ? 58 : height - 96;
    return { x, y, name: machineName(peer), id: peer.peerId, icon, caption, selected: selectedPeer };
  });
  const nodes = [{ ...center, id: "", name: label, icon: "Laptop", caption: "This machine", selected: !selected }, ...points];
  const span = Math.floor(Math.min(184, width / Math.max(2, Math.ceil(count / 2))) - 6);
  return <View style={{ backgroundColor: colors.surface1, borderWidth: 1, borderColor: colors.border, borderRadius: 18, overflow: "hidden" }}>
    <View onLayout={event => resize(event.nativeEvent.layout.width)} style={{ height, overflow: "hidden" }}>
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
        const color = point.selected || count === 1 ? colors.accent : colors.foregroundMuted;
        return <View key={point.id} pointerEvents="none" style={{ position: "absolute", height: 2, width: length,
          left: center.x + (x - length) / 2, top: center.y + y / 2 - 1, backgroundColor: color,
          opacity: point.selected || count === 1 ? 1 : 0.45, transform: [{ rotate: Math.atan2(y, x) + "rad" }] }}>
          <View style={{ alignSelf: "center", marginTop: -4, width: 10, height: 10, borderRadius: 5,
            backgroundColor: colors.surface1, borderWidth: 2, borderColor: color }} />
        </View>;
      })}
      {count === 1 && width > 300 && <View pointerEvents="none" style={{ position: "absolute", top: center.y - 15, left: width / 2 - 39,
        width: 78, height: 30, backgroundColor: colors.surface1, borderWidth: 1, borderColor: colors.accent,
        borderRadius: 15, alignItems: "center", justifyContent: "center" }}>
        <Text style={{ ...detail, fontWeight: "600", color: colors.foreground }} numberOfLines={1}>{points[0]?.caption}</Text>
      </View>}
      {nodes.map(node => {
        const local = !node.id;
        const accent = node.selected || local;
        const nodeWidth = local && count !== 1 ? Math.min(width - 10, 194) : span;
        return <Pressable key={node.id} accessibilityRole="button" accessibilityState={{ selected: node.selected }}
          accessibilityLabel={local ? "Inspect this machine" : "Inspect machine · " + node.name}
          onPress={() => inspect(node.id)} style={{ position: "absolute", left: node.x - nodeWidth / 2, top: node.y - radius,
            width: nodeWidth, alignItems: "center", gap: 6 }}>
          {accent && <View style={{ position: "absolute", width: 2 * radius + 20, height: 2 * radius + 20,
            top: -10, borderRadius: radius + 10, backgroundColor: colors.accent, opacity: 0.15 }} />}
          <View style={{ width: radius * 2, height: radius * 2, borderRadius: radius, alignItems: "center", justifyContent: "center",
            borderWidth: 2, borderColor: accent ? colors.accent : colors.border, backgroundColor: local ? colors.accent : colors.surface2 }}>
            <Icon name={node.icon} size={compact ? 22 : 28}
              color={local ? colors.accentForeground ?? colors.surface0 : colors.foreground} />
            <View style={{ position: "absolute", right: -1, bottom: 0, width: 15, height: 15, borderRadius: 8,
              backgroundColor: local ? colors.statusSuccess : colors.accent, borderColor: colors.surface1, borderWidth: 3 }} />
          </View>
          <View style={{ maxWidth: "100%", alignItems: "center", paddingHorizontal: 4, borderRadius: 6, backgroundColor: colors.surface1 }}>
            <Text numberOfLines={1} ellipsizeMode="middle" style={{ color: colors.foreground, fontSize: fontSize?.base ?? 14,
              fontWeight: "600" }}>{node.name}</Text>
            <Text numberOfLines={1} style={detail}>{!local && count === 1 && width > 300 ? "Discovered" : node.caption}</Text>
          </View>
        </Pressable>;
      })}
    </View>
    <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 8, padding: 12,
      borderColor: colors.border, borderTopWidth: 1 }}>
      <Text style={{ ...detail, flexShrink: 1, flexBasis: 152, flexGrow: 1 }}>
        {count ? "Lines show advertised services. Select a machine to check access." : "No peers are advertising services."}
      </Text>
      {connection}
    </View>
  </View>;
}
