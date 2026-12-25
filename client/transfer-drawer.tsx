import { useState } from "react";
import { Icon } from "@getpaseo/plugin/client/ui";
import { useRpc } from "@getpaseo/plugin/client";
import { Pressable, Text, View } from "react-native";
import {
  isActiveTransferState,
  transferCancelRpc,
  type TransferReceiptView,
} from "../shared/transfer";
import { toneColor, type Theme } from "./pulse";
import { TransportTunnelSettingsPanel } from "./transport-settings";

function formatBytes(bytes: number | undefined): string {
  if (bytes === undefined || !Number.isFinite(bytes)) return "—";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function transportBadgeLabel(receipt: TransferReceiptView): string {
  if (!receipt.transportKind) return receipt.transportMode;
  if (receipt.transportKind === "tailscale") return "Tailscale";
  if (receipt.transportKind === "direct") return "Direct";
  if (receipt.transportKind === "tunnel") {
    if (receipt.fallbackReason === "POLICY_TUNNEL_ONLY") return "Tunnel (cloudflared)";
    if (receipt.fallbackReason === "PEER_TO_PEER_TUNNEL") return "Tunnel (P2P)";
    return receipt.fallbackReason ? "Tunnel (fallback)" : "Tunnel";
  }
  if (receipt.fallbackReason === "POLICY_RELAY_ONLY") return "Relay";
  if (receipt.fallbackReason === "PEER_TO_PEER_RELAY_ONLY") return "Relay (P2P)";
  return receipt.fallbackReason ? "Relay (fallback)" : "Relay";
}

function endpointLabel(ep: TransferReceiptView["source"]): string {
  return ep.scope === "project" ? `${ep.project}:${ep.relativePath}` : `inbox:${ep.relativePath}`;
}

export function TransfersDrawer({
  theme,
  receipts,
  nameFor,
  onOpenNewTransfer,
  onClose,
}: {
  theme: Theme;
  receipts: readonly TransferReceiptView[];
  nameFor: (serverId: string) => string;
  onOpenNewTransfer: () => void;
  onClose: () => void;
}) {
  const cancelCall = useRpc(transferCancelRpc);
  const [showConfig, setShowConfig] = useState(false);

  const { colors, fontSize } = theme;
  const sm = fontSize?.sm ?? 12;
  const xs = Math.max(10, sm - 1);
  const base = fontSize?.base ?? 14;
  const activeCount = receipts.filter(r => isActiveTransferState(r.state)).length;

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
            Mesh Transfers
          </Text>
          <Text style={{ color: colors.foregroundMuted, fontSize: xs }}>
            {activeCount} active · {receipts.length} recent
          </Text>
        </View>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="New transfer"
            onPress={onOpenNewTransfer}
            style={{
              minHeight: 30,
              paddingHorizontal: 10,
              borderRadius: 8,
              justifyContent: "center",
              backgroundColor: colors.surface2,
              borderWidth: 1,
              borderColor: colors.border,
            }}
          >
            <Text style={{ color: colors.foreground, fontSize: xs, fontWeight: "600" }}>+ Transfer</Text>
          </Pressable>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Toggle transport settings"
            accessibilityState={{ expanded: showConfig }}
            onPress={() => setShowConfig(!showConfig)}
            style={{
              minHeight: 30,
              paddingHorizontal: 10,
              borderRadius: 8,
              justifyContent: "center",
              backgroundColor: showConfig ? colors.surface2 : colors.surface0,
              borderWidth: 1,
              borderColor: showConfig ? colors.accent : colors.border,
            }}
          >
            <Text style={{ color: colors.foregroundMuted, fontSize: xs, fontWeight: "600" }}>Transport & Tunnel</Text>
          </Pressable>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Close transfers drawer"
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
      </View>

      {showConfig && (
        <TransportTunnelSettingsPanel theme={theme} />
      )}

      {receipts.length === 0 ? (
        <Text style={{ color: colors.foregroundMuted, fontSize: sm }}>
          No file transfers recorded yet.
        </Text>
      ) : (
        <View style={{ gap: 6 }}>
          {receipts.slice(0, 20).map(r => {
            const active = isActiveTransferState(r.state);
            const pct = r.totalBytes && r.totalBytes > 0
              ? Math.min(100, Math.round((r.bytesTransferred / r.totalBytes) * 100))
              : (r.state === "completed" ? 100 : 0);
            const tone = r.state === "completed"
              ? "success"
              : r.state === "failed"
                ? "danger"
                : r.state === "cancelled"
                  ? "neutral"
                  : "accent";
            return (
              <View
                key={r.transferId}
                style={{
                  borderWidth: 1,
                  borderColor: colors.border,
                  borderRadius: 10,
                  backgroundColor: colors.surface0,
                  paddingHorizontal: 11,
                  paddingVertical: 9,
                  gap: 4,
                }}
              >
                <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                  <Text numberOfLines={1} style={{ color: colors.foreground, fontSize: sm, fontWeight: "600", flexShrink: 1 }}>
                    {nameFor(r.source.serverId)} → {nameFor(r.destination.serverId)}
                  </Text>
                  <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                    <Text style={{ fontSize: xs, color: colors.foregroundMuted, fontWeight: "600" }}>
                      {transportBadgeLabel(r)}
                    </Text>
                    <Text style={{ fontSize: xs, color: toneColor(theme, tone), fontWeight: "700" }}>
                      {r.state}
                    </Text>
                  </View>
                </View>

                <Text numberOfLines={1} style={{ fontFamily: "monospace", fontSize: xs, color: colors.foregroundMuted }}>
                  {endpointLabel(r.source)} → {endpointLabel(r.destination)}
                </Text>

                <View style={{ height: 4, borderRadius: 2, backgroundColor: colors.surface2, overflow: "hidden" }}>
                  <View style={{ height: 4, width: `${pct}%`, backgroundColor: toneColor(theme, tone) }} />
                </View>

                <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                  <Text style={{ fontFamily: "monospace", fontSize: xs, color: colors.foregroundMuted }}>
                    {formatBytes(r.bytesTransferred)}{r.totalBytes !== undefined ? ` / ${formatBytes(r.totalBytes)} (${pct}%)` : ""}
                    {r.bytesPerSec && r.bytesPerSec > 0 ? ` · ${formatBytes(r.bytesPerSec)}/s` : ""}
                    {r.sha256 ? ` · ${r.sha256.slice(0, 10)}` : ""}
                  </Text>
                  {active && (
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel={`Cancel transfer ${r.transferId}`}
                      onPress={() => void cancelCall({ transferId: r.transferId })}
                      style={{ paddingHorizontal: 8, paddingVertical: 2, borderRadius: 6, borderWidth: 1, borderColor: colors.border }}
                    >
                      <Text style={{ fontSize: xs, color: colors.statusDanger, fontWeight: "600" }}>Cancel</Text>
                    </Pressable>
                  )}
                </View>

                {r.errorSummary && (
                  <Text numberOfLines={2} style={{ fontSize: xs, color: colors.statusDanger }}>
                    {r.errorCode ? `${r.errorCode}: ` : ""}{r.errorSummary}
                  </Text>
                )}
              </View>
            );
          })}
        </View>
      )}
    </View>
  );
}
