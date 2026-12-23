import type { ReactNode } from "react";
import { Pressable, Text, View, type ViewStyle } from "react-native";
import type { PluginSurfaceProps } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";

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

export function PulseButton({ theme, label, onPress, primary = false, disabled = false, icon, compact = false, selected }: {
  theme: Theme; label: string; onPress: () => void; primary?: boolean;
  disabled?: boolean; icon?: string; compact?: boolean; selected?: boolean;
}) {
  const { colors, fontSize } = theme;
  const border = selected ? colors.accent : colors.border;
  const textColor = primary ? (colors.accentForeground ?? colors.surface0) : colors.foreground;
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
      borderColor: border,
      opacity: disabled ? 0.45 : 1,
    }}
  >
    {icon && <Icon name={icon} size={14} color={textColor} />}
    <Text style={{
      color: textColor, flexShrink: 1,
      fontSize: compact ? (fontSize?.sm ?? 12) : (fontSize?.base ?? 14),
      fontWeight: "600",
    }}>{label}</Text>
  </Pressable>;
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
