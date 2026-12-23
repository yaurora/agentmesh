import { ScrollView } from "@getpaseo/plugin/client/ui";
import { Text, View } from "react-native";
import { AccentCard, MicroLabel, type Theme } from "./pulse";

export function MeshSettingsContent({ theme }: { theme: Theme }) {
  const { colors, fontSize } = theme;
  const sm = fontSize?.sm ?? 12;
  const title = { color: colors.foreground, fontSize: fontSize?.base ?? 14, fontWeight: "600" as const };
  const detail = { color: colors.foregroundMuted, fontSize: sm };
  const mono = { color: colors.foreground, fontFamily: "monospace", fontSize: Math.max(10, sm - 1) };

  return <View style={{ gap: 14 }}>
    <AccentCard theme={theme} tone="accent">
      <MicroLabel theme={theme} tone="accent">Pure Paseo full-mesh</MicroLabel>
      <Text style={detail}>
        This plugin verifies direct daemon-to-daemon links across your Paseo Connected Hosts and flags single points of failure. It runs no extra hub, node binary, bridge port, or container.
      </Text>
    </AccentCard>

    <View style={{
      backgroundColor: colors.surface1,
      borderWidth: 1,
      borderColor: colors.border,
      borderRadius: 12,
      padding: 14,
      gap: 8,
    }}>
      <Text accessibilityRole="header" style={title}>Eliminating single points of failure</Text>
      <Text style={detail}>
        Paseo plugins cannot export daemon credentials to auto-pair machines. For a real full mesh across N machines, link every pair once on the daemon layer (prefer Tailscale addresses over relay):
      </Text>
      <Text selectable style={mono}>1. On target machine: paseo pair</Text>
      <Text selectable style={mono}>2. On source machine: paseo host add &lt;url&gt; --label &lt;name&gt;</Text>
      <Text selectable style={mono}>3. On any machine: open Machines and confirm "Full mesh"</Text>
      <Text style={detail}>
        For 4 machines, that is 6 unordered pairs (12 directed links). After linking, shutting down any single machine leaves the remaining 3 connected.
      </Text>
    </View>

    <View style={{
      backgroundColor: colors.surface1,
      borderWidth: 1,
      borderColor: colors.border,
      borderRadius: 12,
      padding: 14,
      gap: 6,
    }}>
      <Text accessibilityRole="header" style={title}>Saved data & boundaries</Text>
      <Text style={detail}>
        Device machine aliases are kept locally. Legacy files from earlier versions (Google AgentMesh, Teams, or Delivery Anchor) are left untouched on disk and are no longer loaded.
      </Text>
      <Text style={detail}>
        Topology checks never return target URLs, IP addresses, or credentials. Seeing a machine online grants no execution access beyond Paseo&apos;s own host permissions.
      </Text>
    </View>
  </View>;
}

export function MeshSettingsScreen({ theme }: { theme: Theme }) {
  return <ScrollView contentContainerStyle={{ padding: 16, gap: 14 }}>
    <MeshSettingsContent theme={theme} />
  </ScrollView>;
}
