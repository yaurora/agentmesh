import type { ReactNode } from "react";
import { Pressable, Text, View, type ViewStyle } from "react-native";
import type { PluginSurfaceProps } from "@getpaseo/plugin/client";
import { Icon, Modal } from "@getpaseo/plugin/client/ui";

export type Theme = PluginSurfaceProps["theme"];
export type Tone = "neutral" | "accent" | "success" | "warning" | "danger";

export function toneColor(theme: Theme, tone: Tone) {
  const { colors } = theme;
  if (tone === "accent") return colors.accent;
  if (tone === "success") return colors.statusSuccess;
  if (tone === "warning") return colors.statusWarning;
  if (tone === "danger") return colors.statusDanger;
  return colors.foregroundMuted;
}

export function MicroLabel({ theme, children, tone = "neutral" }: {
  theme: Theme; children: string; tone?: Tone;
}) {
  return <Text style={{
    color: toneColor(theme, tone),
    fontSize: Math.max(10, (theme.fontSize?.sm ?? 12) - 1),
    fontWeight: "700",
    letterSpacing: 0.8,
    textTransform: "uppercase",
    fontFamily: "monospace",
  }}>{children}</Text>;
}

export function StatusPill({ theme, label, tone = "neutral", dot = false, mono = false }: {
  theme: Theme; label: string; tone?: Tone; dot?: boolean; mono?: boolean;
}) {
  const { colors, fontSize } = theme;
  const fg = tone === "neutral" ? colors.foreground : toneColor(theme, tone);
  const border = tone === "neutral" ? colors.border : fg;
  return <View style={{
    flexDirection: "row", alignItems: "center", gap: 6,
    paddingHorizontal: 9, paddingVertical: 4, borderRadius: 999,
    backgroundColor: colors.surface2, borderWidth: 1, borderColor: border,
  }}>
    {dot && <View style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: fg }} />}
    <Text numberOfLines={1} style={{
      color: fg,
      fontSize: Math.max(10, (fontSize?.sm ?? 12) - 1),
      fontWeight: "600",
      ...(mono ? { fontFamily: "monospace" } : {}),
    }}>{label}</Text>
  </View>;
}

export function PulseButton({ theme, label, onPress, primary = false, danger = false, disabled = false, icon, compact = false, fill = false, selected }: {
  theme: Theme; label: string; onPress: () => void; primary?: boolean; danger?: boolean;
  disabled?: boolean; icon?: string; compact?: boolean; fill?: boolean; selected?: boolean;
}) {
  const { colors, fontSize } = theme;
  const textColor = primary
    ? (colors.accentForeground ?? colors.surface0)
    : danger ? colors.statusDanger : colors.foreground;
  return <Pressable
    accessibilityRole="button"
    accessibilityLabel={label}
    accessibilityState={{ disabled, ...(selected !== undefined ? { selected } : {}) }}
    disabled={disabled}
    onPress={onPress}
    style={{
      flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 6,
      minHeight: 44, paddingVertical: compact ? 8 : 10, paddingHorizontal: compact ? 10 : 14,
      borderRadius: 9,
      backgroundColor: primary ? colors.accent : colors.surface2,
      borderWidth: primary ? 0 : 1,
      borderColor: danger ? colors.statusDanger : colors.border,
      opacity: disabled ? 0.45 : 1,
      ...(fill ? { flexGrow: 1, flexShrink: 1 } : {}),
    }}
  >
    {icon && <Icon name={icon} size={14} color={textColor} />}
    <Text style={{
      color: textColor,
      fontSize: compact ? (fontSize?.sm ?? 12) : (fontSize?.base ?? 14),
      fontWeight: "600",
    }}>{label}</Text>
  </Pressable>;
}

export function KpiTile({ theme, label, value, note, tone = "neutral", compact = false }: {
  theme: Theme; label: string; value: string; note: string; tone?: Tone; compact?: boolean;
}) {
  const { colors, fontSize } = theme;
  return <View style={{
    flexGrow: 1, flexShrink: 1, flexBasis: compact ? 140 : 190,
    backgroundColor: colors.surface1, borderWidth: 1, borderColor: colors.border,
    borderRadius: 12, padding: compact ? 12 : 14, gap: 5,
  }}>
    <MicroLabel theme={theme}>{label}</MicroLabel>
    <Text style={{
      color: tone === "neutral" ? colors.foreground : toneColor(theme, tone),
      fontSize: compact ? (fontSize?.xl ?? 20) : (fontSize?.["2xl"] ?? 24),
      fontWeight: "700",
      fontFamily: "monospace",
    }}>{value}</Text>
    <Text numberOfLines={2} style={{ color: colors.foregroundMuted, fontSize: fontSize?.sm ?? 12 }}>
      {note}
    </Text>
  </View>;
}

export function AccentCard({ theme, tone = "neutral", selected = false, children, style }: {
  theme: Theme; tone?: Tone; selected?: boolean; children: ReactNode; style?: ViewStyle;
}) {
  const { colors } = theme;
  const accent = tone === "neutral" ? colors.border : toneColor(theme, tone);
  return <View style={{
    backgroundColor: selected ? colors.surface2 : colors.surface1,
    borderWidth: 1,
    borderColor: selected ? colors.accent : colors.border,
    borderLeftWidth: 3,
    borderLeftColor: accent,
    borderRadius: 12,
    padding: 14,
    gap: 8,
    ...style,
  }}>
    {children}
  </View>;
}

export function ProgressBar({ theme, percent, tone = "accent" }: {
  theme: Theme; percent: number; tone?: Tone;
}) {
  const clamped = Math.max(0, Math.min(100, Math.round(percent)));
  return <View style={{
    height: 5, borderRadius: 999, backgroundColor: theme.colors.surface2, overflow: "hidden",
  }}>
    <View style={{
      height: 5, borderRadius: 999, width: `${clamped}%`,
      backgroundColor: toneColor(theme, tone),
    }} />
  </View>;
}

export function StaleLockBanner({ theme, lastConfirmed, detail, onRetry }: {
  theme: Theme; lastConfirmed?: string; detail?: string; onRetry?: () => void;
}) {
  const { colors, fontSize } = theme;
  return <View style={{
    backgroundColor: colors.surface1,
    borderWidth: 1, borderColor: colors.statusWarning, borderLeftWidth: 3, borderLeftColor: colors.statusWarning,
    borderRadius: 12, padding: 13, gap: 8,
  }}>
    <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: 8 }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 8, flexShrink: 1 }}>
        <Icon name="TriangleAlert" size={16} color={colors.statusWarning} />
        <Text style={{ color: colors.statusWarning, fontSize: fontSize?.base ?? 14, fontWeight: "700", flexShrink: 1 }}>
          Disconnected · Last confirmed status{lastConfirmed ? " · " + lastConfirmed : ""}
        </Text>
      </View>
      {onRetry && <PulseButton theme={theme} label="Retry Connection" onPress={onRetry} compact icon="RefreshCw" />}
    </View>
    <Text style={{ color: colors.foregroundMuted, fontSize: fontSize?.sm ?? 12 }}>
      {detail ?? "Approvals, dispatch, cancellation and recovery controls are locked until reconnection is verified."}
    </Text>
  </View>;
}

export function BottomSheet({ open, title, onClose, theme, children }: {
  open: boolean; title: string; onClose: () => void; theme: Theme; children: ReactNode;
}) {
  if (!open) return null;
  if (typeof Modal === "function" && Modal.Content) {
    return <Modal title={title} open={open} onOpenChange={next => { if (!next) onClose(); }}>
      <Modal.Content>
        <View style={{ gap: 12, backgroundColor: theme.colors.surface0 }}>{children}</View>
      </Modal.Content>
    </Modal>;
  }
  return <View style={{
    backgroundColor: theme.colors.surface1, borderWidth: 1, borderColor: theme.colors.accent,
    borderRadius: 16, padding: 14, gap: 12,
  }}>
    {children}
  </View>;
}

const tabIcons: Record<string, string> = {
  Cockpit: "Activity",
  Overview: "LayoutDashboard",
  Teams: "GitBranch",
  Machines: "Server",
  Settings: "Settings",
};

export function PulseShell<T extends string>({
  theme, compact, tabs, activeTab, onSelectTab, hostLabel, statusLabel, statusTone, primaryAction, children,
}: {
  theme: Theme; compact: boolean; tabs: readonly T[]; activeTab: T; onSelectTab: (tab: T) => void;
  hostLabel: string; statusLabel: string; statusTone: Tone;
  primaryAction?: { label: string; onPress: () => void; disabled?: boolean } | undefined;
  children: ReactNode;
}) {
  const { colors, fontSize } = theme;
  const padding = compact ? 12 : 20;
  return <View style={{ flex: 1, backgroundColor: colors.surface0 }}>
    <View style={{
      flexDirection: "row", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: 8,
      paddingHorizontal: padding, paddingVertical: 10,
      backgroundColor: colors.surface1, borderBottomWidth: 1, borderColor: colors.border,
    }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 8, flexShrink: 1 }}>
        <View style={{
          width: 26, height: 26, borderRadius: 7, backgroundColor: colors.surface2,
          borderWidth: 1, borderColor: colors.accent, alignItems: "center", justifyContent: "center",
        }}>
          <Icon name={statusTone === "danger" ? "WifiOff" : "Network"} size={14}
            color={statusTone === "danger" ? colors.statusDanger : colors.accent} />
        </View>
        <Text style={{ color: colors.foreground, fontSize: fontSize?.base ?? 14, fontWeight: "700", letterSpacing: 0.4 }}>
          AGENT MESH
        </Text>
        {!compact && <StatusPill theme={theme} label={hostLabel} tone="accent" mono />}
      </View>

      {!compact && <View style={{
        flexDirection: "row", alignItems: "center", gap: 4, padding: 3, borderRadius: 10,
        backgroundColor: colors.surface0, borderWidth: 1, borderColor: colors.border,
      }}>
        {tabs.map(name => {
          const active = activeTab === name;
          return <Pressable key={name} accessibilityRole="button" accessibilityLabel={name}
            accessibilityState={{ selected: active }} onPress={() => onSelectTab(name)}
            style={{
              minHeight: 38, paddingHorizontal: 12, paddingVertical: 6, borderRadius: 7,
              justifyContent: "center", alignItems: "center",
              backgroundColor: active ? colors.surface2 : colors.surface0,
              borderWidth: active ? 1 : 0, borderColor: colors.border,
            }}>
            <Text style={{
              color: active ? colors.foreground : colors.foregroundMuted,
              fontSize: fontSize?.sm ?? 13, fontWeight: "600",
            }}>{name}</Text>
          </Pressable>;
        })}
      </View>}

      <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
        <StatusPill theme={theme} label={statusLabel} tone={statusTone} dot mono />
        {primaryAction && <PulseButton theme={theme} label={primaryAction.label}
          onPress={primaryAction.onPress} primary compact disabled={primaryAction.disabled} icon="Plus" />}
      </View>
    </View>

    <View style={{ flex: 1 }}>{children}</View>

    {compact && <View style={{
      flexDirection: "row", alignItems: "center", justifyContent: "space-around",
      backgroundColor: colors.surface1, borderTopWidth: 1, borderColor: colors.border,
      paddingHorizontal: 6, paddingVertical: 6,
    }}>
      {tabs.map(name => {
        const active = activeTab === name;
        const color = active ? colors.accent : colors.foregroundMuted;
        return <Pressable key={name} accessibilityRole="button" accessibilityLabel={name}
          accessibilityState={{ selected: active }} onPress={() => onSelectTab(name)}
          style={{
            flex: 1, minHeight: 44, alignItems: "center", justifyContent: "center", gap: 3, borderRadius: 8,
          }}>
          <Icon name={tabIcons[name] ?? "Circle"} size={16} color={color} />
          <Text style={{ color, fontSize: Math.max(10, (fontSize?.sm ?? 12) - 1), fontWeight: active ? "700" : "500" }}>
            {name}
          </Text>
        </Pressable>;
      })}
    </View>}
  </View>;
}
