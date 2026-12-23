import { Icon } from "@getpaseo/plugin/client/ui";
import { Pressable, Text, View } from "react-native";
import type { FleetLiveAgent, FleetLiveEvent } from "../shared/paseo-nodes";
import { toneColor, type Theme } from "./pulse";

interface FleetRow {
  serverId: string;
  hostName: string;
  agent: FleetLiveAgent;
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

export function FleetDrawer({
  theme,
  fleetByHost,
  nameFor,
  nowMs,
  onSelectAgent,
  onClose,
}: {
  theme: Theme;
  fleetByHost: ReadonlyMap<string, FleetLiveEvent>;
  nameFor: (serverId: string) => string;
  nowMs: number;
  onSelectAgent: (serverId: string, agentId: string) => void;
  onClose: () => void;
}) {
  const { colors, fontSize } = theme;
  const sm = fontSize?.sm ?? 12;
  const xs = Math.max(10, sm - 1);
  const base = fontSize?.base ?? 14;

  const rows: FleetRow[] = [];
  for (const [serverId, hostEv] of fleetByHost.entries()) {
    for (const agent of hostEv.agents) {
      if (agent.status === "running" || agent.status === "initializing" || agent.attentionReason === "permission" || agent.status === "error") {
        rows.push({ serverId, hostName: nameFor(serverId), agent });
      }
    }
  }
  rows.sort((a, b) => {
    const pa = a.agent.attentionReason === "permission" ? 2 : a.agent.status === "running" ? 1 : 0;
    const pb = b.agent.attentionReason === "permission" ? 2 : b.agent.status === "running" ? 1 : 0;
    if (pa !== pb) return pb - pa;
    return (b.agent.updatedAt ?? "").localeCompare(a.agent.updatedAt ?? "");
  });

  const running = rows.filter(r => r.agent.status === "running" || r.agent.status === "initializing").length;
  const waiting = rows.filter(r => r.agent.attentionReason === "permission").length;

  return (
    <View style={{
      backgroundColor: colors.surface1,
      borderWidth: 1,
      borderColor: colors.border,
      borderRadius: 16,
      padding: 14,
      gap: 10,
    }}>
      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
        <View style={{ gap: 2 }}>
          <Text accessibilityRole="header" style={{ color: colors.foreground, fontSize: base, fontWeight: "700" }}>
            Fleet Live Activity
          </Text>
          <Text style={{ color: colors.foregroundMuted, fontSize: xs }}>
            {running} running · {waiting} waiting
          </Text>
        </View>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Close fleet live drawer"
          onPress={onClose}
          style={{
            width: 30,
            height: 30,
            borderRadius: 8,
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

      {rows.length === 0 ? (
        <Text style={{ color: colors.foregroundMuted, fontSize: sm }}>
          All online machines are idle right now.
        </Text>
      ) : (
        <View style={{ gap: 6 }}>
          {rows.map(({ serverId, hostName, agent }) => {
            const isWait = agent.attentionReason === "permission";
            const isErr = agent.status === "error";
            const tone = isErr ? "danger" : isWait ? "warning" : "accent";
            return (
              <Pressable
                key={`${serverId}\0${agent.id}`}
                accessibilityRole="button"
                accessibilityLabel={`Open live stream for ${agent.title} on ${hostName}`}
                onPress={() => onSelectAgent(serverId, agent.id)}
                style={{
                  borderWidth: 1,
                  borderColor: colors.border,
                  borderRadius: 10,
                  backgroundColor: colors.surface0,
                  paddingHorizontal: 11,
                  paddingVertical: 9,
                  gap: 3,
                }}
              >
                <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 6 }}>
                  <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flexShrink: 1 }}>
                    <View style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: toneColor(theme, tone) }} />
                    <Text numberOfLines={1} style={{ color: colors.foreground, fontSize: sm, fontWeight: "600", flexShrink: 1 }}>
                      {agent.title}
                    </Text>
                  </View>
                  <Text style={{ fontFamily: "monospace", fontSize: xs, color: colors.foregroundMuted }}>
                    {formatElapsed(agent.startedAt ?? agent.updatedAt, nowMs)}
                  </Text>
                </View>
                <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                  <Text style={{ fontSize: xs, color: colors.foregroundMuted, fontWeight: "600" }}>{hostName}</Text>
                  <Text style={{ fontSize: xs, color: toneColor(theme, tone), fontWeight: "600" }}>
                    {isWait ? "Waiting permission" : isErr ? "Error" : "Running"}
                  </Text>
                </View>
                {agent.lastStep && (
                  <Text numberOfLines={1} style={{ fontSize: xs, color: colors.foregroundMuted }}>
                    {agent.lastStep}
                  </Text>
                )}
              </Pressable>
            );
          })}
        </View>
      )}
    </View>
  );
}
