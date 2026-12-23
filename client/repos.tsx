import { useRpc, type PluginScreenProps } from "@getpaseo/plugin/client";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Text, View } from "react-native";
import {
  dispatchReceiptsRpc,
  projectBlockRpc,
  reposListRpc,
  type DiscoveredHostProject,
} from "../shared/repos";
import { AccentCard, MicroLabel, PulseButton, StatusPill } from "./pulse";

export function ProjectsSection({
  host,
  theme,
  nameFor,
}: Pick<PluginScreenProps, "host" | "theme"> & {
  nameFor: (serverId: string) => string;
}) {
  const listRepos = useRpc(reposListRpc);
  const toggleBlock = useRpc(projectBlockRpc);
  const listReceipts = useRpc(dispatchReceiptsRpc);
  const queryClient = useQueryClient();

  const reposQuery = useQuery({
    queryKey: ["agentmesh", host.id, reposListRpc.name],
    queryFn: () => listRepos({}),
    retry: false,
    gcTime: 0,
  });
  const receiptsQuery = useQuery({
    queryKey: ["agentmesh", host.id, dispatchReceiptsRpc.name],
    queryFn: () => listReceipts({}),
    retry: false,
    gcTime: 0,
  });

  const { colors, fontSize } = theme;
  const sm = fontSize?.sm ?? 12;
  const title = { color: colors.foreground, fontSize: fontSize?.base ?? 14, fontWeight: "600" as const };
  const detail = { color: colors.foregroundMuted, fontSize: sm };
  const row = { flexDirection: "row" as const, flexWrap: "wrap" as const, alignItems: "center" as const, gap: 6 };

  const grouped = new Map<string, { displayName: string; kind: DiscoveredHostProject["kind"]; items: DiscoveredHostProject[] }>();
  for (const item of reposQuery.data?.projects ?? []) {
    const key = item.name.toLowerCase();
    const existing = grouped.get(key);
    if (existing) existing.items.push(item);
    else grouped.set(key, { displayName: item.name, kind: item.kind, items: [item] });
  }
  const projectGroups = [...grouped.values()].sort((a, b) => a.displayName.localeCompare(b.displayName));

  async function refresh() {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: ["agentmesh", host.id, reposListRpc.name] }),
      queryClient.invalidateQueries({ queryKey: ["agentmesh", host.id, dispatchReceiptsRpc.name] }),
    ]);
  }

  return <View style={{ gap: 12 }}>
    <View style={{ ...row, justifyContent: "space-between" }}>
      <Text accessibilityRole="header" style={title}>Projects across hosts ({projectGroups.length})</Text>
      <PulseButton theme={theme} compact label="Refresh projects" onPress={() => void refresh()} />
    </View>
    <AccentCard theme={theme} tone="accent">
      <MicroLabel theme={theme} tone="accent">Default-allow · Host-level guardrail</MicroLabel>
      <Text style={detail}>
        Projects are discovered live from every online daemon — no registration or manual paths needed. Tap Block to guard against plugin-initiated dispatches for a specific project/host. Paseo host-level workspace.write remains authoritative.
      </Text>
    </AccentCard>

    {projectGroups.length === 0 && (
      <Text style={detail}>
        {reposQuery.isFetching ? "Discovering projects across online hosts…" : "No projects reported on online hosts yet."}
      </Text>
    )}

    {projectGroups.map(group => (
      <View
        key={group.displayName.toLowerCase()}
        style={{
          backgroundColor: colors.surface1,
          borderWidth: 1,
          borderColor: colors.border,
          borderRadius: 12,
          padding: 14,
          gap: 8,
        }}
      >
        <View style={{ ...row, justifyContent: "space-between" }}>
          <Text style={title}>{group.displayName}</Text>
          <StatusPill theme={theme} label={group.kind === "git" ? "git" : "folder"} />
        </View>
        {group.items.map(item => (
          <View
            key={`${item.serverId}\0${item.projectId}`}
            style={{
              borderTopWidth: 1,
              borderColor: colors.border,
              paddingTop: 8,
              gap: 4,
            }}
          >
            <View style={{ ...row, justifyContent: "space-between" }}>
              <View style={{ gap: 2, flexShrink: 1 }}>
                <Text style={{ color: colors.foreground, fontSize: sm, fontWeight: "600" }}>{nameFor(item.serverId)}</Text>
                <Text selectable style={{ ...detail, fontFamily: "monospace" }}>{item.rootPath}</Text>
              </View>
              <View style={row}>
                <StatusPill theme={theme} tone={item.blocked ? "danger" : "success"} label={item.blocked ? "Blocked" : "Ready"} />
                <PulseButton
                  theme={theme}
                  compact
                  label={item.blocked ? "Unblock" : "Block"}
                  onPress={() => void toggleBlock({
                    serverId: item.serverId,
                    project: item.name,
                    blocked: !item.blocked,
                  }).then(refresh)}
                />
              </View>
            </View>
          </View>
        ))}
      </View>
    ))}

    {(receiptsQuery.data?.receipts.length ?? 0) > 0 && (
      <View style={{ backgroundColor: colors.surface1, borderWidth: 1, borderColor: colors.border, borderRadius: 12, padding: 14, gap: 6 }}>
        <Text accessibilityRole="header" style={title}>Recent dispatch receipts</Text>
        {(receiptsQuery.data?.receipts ?? []).slice(0, 10).map(r => (
          <View key={r.idempotencyKey} style={{ ...row, justifyContent: "space-between", borderTopWidth: 1, borderColor: colors.border, paddingTop: 6 }}>
            <Text style={detail}>{r.project} → {nameFor(r.targetServerId)} ({r.taskId}/{r.attemptId})</Text>
            <StatusPill theme={theme} tone={r.status === "confirmed" ? "success" : r.status === "unknown" ? "danger" : "warning"} label={r.status} />
          </View>
        ))}
      </View>
    )}
  </View>;
}
