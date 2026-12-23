import { useState } from "react";
import { ScrollView } from "@getpaseo/plugin/client/ui";
import type { PluginScreenProps } from "@getpaseo/plugin/client";
import { Pressable, Text, View } from "react-native";
import { PaseoNodesView } from "./paseo-nodes";
import { MeshSettingsContent } from "./settings";

const tabs = ["Machines", "Settings"] as const;
type Tab = typeof tabs[number];

export function MeshScreen({ host, layout, theme }: PluginScreenProps) {
  const [tab, setTab] = useState<Tab>("Machines");
  const { colors, fontSize } = theme;

  return <ScrollView contentContainerStyle={{ padding: 16, gap: 16 }}>
    <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
      {tabs.map(item => {
        const active = tab === item;
        return <Pressable
          key={item}
          accessibilityRole="tab"
          accessibilityLabel={item}
          accessibilityState={{ selected: active }}
          onPress={() => setTab(item)}
          style={{
            minHeight: 44,
            paddingHorizontal: 16,
            paddingVertical: 10,
            borderRadius: 999,
            justifyContent: "center",
            backgroundColor: active ? colors.accent : colors.surface1,
            borderWidth: active ? 0 : 1,
            borderColor: colors.border,
          }}
        >
          <Text style={{
            color: active ? (colors.accentForeground ?? colors.surface0) : colors.foreground,
            fontSize: fontSize?.base ?? 14,
            fontWeight: "600",
          }}>
            {item}
          </Text>
        </Pressable>;
      })}
    </View>

    {tab === "Machines" ? (
      <PaseoNodesView host={host} layout={layout} theme={theme} />
    ) : (
      <MeshSettingsContent theme={theme} />
    )}
  </ScrollView>;
}
