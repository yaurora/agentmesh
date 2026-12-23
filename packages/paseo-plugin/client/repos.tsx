import { useState } from "react";
import { Icon, TextInput, copyText } from "@getpaseo/plugin/client/ui";
import { useRpc, type PluginScreenProps } from "@getpaseo/plugin/client";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Pressable, Text, View } from "react-native";
import {
  dispatchReceiptsRpc,
  projectBlockRpc,
  reposListRpc,
  type DiscoveredHostProject,
} from "../shared/repos";
import { toneColor, type Tone } from "./pulse";

type ScopeFilter = "all" | "shared" | "blocked" | "git" | "folder";

function receiptTone(status: string): Tone {
  if (status === "confirmed") return "success";
  if (status === "unknown") return "danger";
  return "warning";
}

export function ProjectsTab({
  host,
  compact,
  theme,
  aliases,
  hostFilter,
  onChangeHostFilter,
  onOpenMachine,
  onOpenDispatch,
  onOpenNewProject,
}: Pick<PluginScreenProps, "host" | "theme"> & {
  compact: boolean;
  aliases: ReadonlyMap<string, string>;
  hostFilter: string;
  onChangeHostFilter: (serverId: string) => void;
  onOpenMachine: (serverId: string) => void;
  onOpenDispatch: (serverId: string, project: string) => void;
  onOpenNewProject: (serverId?: string) => void;
}) {
  const listRepos = useRpc(reposListRpc);
  const toggleBlock = useRpc(projectBlockRpc);
  const listReceipts = useRpc(dispatchReceiptsRpc);
  const queryClient = useQueryClient();

  const [search, setSearch] = useState("");
  const [scope, setScope] = useState<ScopeFilter>("all");
  const [expandedCell, setExpandedCell] = useState<{ projectKey: string; serverId: string } | null>(null);
  const [copiedKey, setCopiedKey] = useState("");
  const [showReceipts, setShowReceipts] = useState(false);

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
  const xs = Math.max(10, sm - 1);
  const base = fontSize?.base ?? 14;
  const mono = { color: colors.foregroundMuted, fontSize: xs, fontFamily: "monospace" };

  const allProjects = reposQuery.data?.projects ?? [];
  const hostMap = new Map<string, string>();
  for (const item of allProjects) {
    if (!hostMap.has(item.serverId)) {
      hostMap.set(item.serverId, aliases.get(item.serverId) ?? item.hostName);
    }
  }
  const nameFor = (serverId: string) => aliases.get(serverId) ?? hostMap.get(serverId) ?? serverId.slice(0, 12);
  const columns = [...hostMap.entries()].sort((a, b) => a[1].localeCompare(b[1]));

  const grouped = new Map<string, {
    key: string;
    displayName: string;
    items: DiscoveredHostProject[];
    byHost: Map<string, DiscoveredHostProject>;
    hasGit: boolean;
    hasFolder: boolean;
    anyBlocked: boolean;
  }>();
  for (const item of allProjects) {
    const key = item.name.toLowerCase();
    const existing = grouped.get(key);
    if (existing) {
      existing.items.push(item);
      existing.byHost.set(item.serverId, item);
      if (item.kind === "git") existing.hasGit = true;
      else existing.hasFolder = true;
      if (item.blocked) existing.anyBlocked = true;
    } else {
      grouped.set(key, {
        key,
        displayName: item.name,
        items: [item],
        byHost: new Map([[item.serverId, item]]),
        hasGit: item.kind === "git",
        hasFolder: item.kind !== "git",
        anyBlocked: item.blocked,
      });
    }
  }
  const allGroups = [...grouped.values()].sort((a, b) => {
    if ((b.items.length > 1 ? 1 : 0) !== (a.items.length > 1 ? 1 : 0)) return b.items.length > 1 ? 1 : -1;
    return a.displayName.localeCompare(b.displayName);
  });

  const sharedCount = allGroups.filter(g => g.items.length > 1).length;
  const blockedCount = allProjects.filter(p => p.blocked).length;
  const q = search.trim().toLowerCase();
  const visibleGroups = allGroups.filter(group => {
    if (hostFilter && !group.byHost.has(hostFilter)) return false;
    if (scope === "shared" && group.items.length < 2) return false;
    if (scope === "blocked" && !group.anyBlocked) return false;
    if (scope === "git" && !group.hasGit) return false;
    if (scope === "folder" && !group.hasFolder) return false;
    if (!q) return true;
    return group.displayName.toLowerCase().includes(q) ||
      group.items.some(item => nameFor(item.serverId).toLowerCase().includes(q) || item.rootPath.toLowerCase().includes(q));
  });

  const receipts = receiptsQuery.data?.receipts ?? [];

  async function refresh() {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: ["agentmesh", host.id, reposListRpc.name] }),
      queryClient.invalidateQueries({ queryKey: ["agentmesh", host.id, dispatchReceiptsRpc.name] }),
    ]);
  }

  async function copyPath(key: string, path: string) {
    try {
      await copyText(path);
      setCopiedKey(key);
      setTimeout(() => setCopiedKey(cur => (cur === key ? "" : cur)), 1400);
    } catch {
      // Clipboard unavailable.
    }
  }

  const scopeItems: { id: ScopeFilter; label: string }[] = [
    { id: "all", label: `All ${allGroups.length}` },
    { id: "shared", label: `Shared ${sharedCount}` },
    { id: "blocked", label: `Blocked ${blockedCount}` },
    { id: "git", label: "Git" },
    { id: "folder", label: "Folder" },
  ];

  return (
    <View style={{
      backgroundColor: colors.surface1,
      borderWidth: 1,
      borderColor: colors.border,
      borderRadius: 18,
      padding: compact ? 14 : 20,
      gap: 14,
      maxWidth: 1080,
      width: "100%",
      alignSelf: "center",
    }}>
      <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "flex-start", justifyContent: "space-between", gap: 10 }}>
        <View style={{ gap: 3, flexShrink: 1 }}>
          <Text style={{ fontSize: 10, fontWeight: "700", letterSpacing: 0.7, color: colors.foregroundMuted }}>
            DISCOVERED CHECKOUTS
          </Text>
          <Text accessibilityRole="header" style={{ color: colors.foreground, fontSize: fontSize?.lg ?? 20, fontWeight: "700" }}>
            Projects
          </Text>
          <Text style={{ color: colors.foregroundMuted, fontSize: xs }}>
            host-level-guardrail applies to dispatch eligibility. Workspace writes may still occur through workspace.write.
          </Text>
        </View>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Refresh projects"
            onPress={() => void refresh()}
            style={{
              width: 36,
              height: 36,
              borderRadius: 9,
              alignItems: "center",
              justifyContent: "center",
              backgroundColor: colors.surface2,
              borderWidth: 1,
              borderColor: colors.border,
            }}
          >
            <Icon name="RefreshCw" size={14} color={colors.foregroundMuted} />
          </Pressable>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="New project"
            onPress={() => onOpenNewProject(hostFilter || undefined)}
            style={{
              minHeight: 36,
              paddingHorizontal: 14,
              borderRadius: 9,
              justifyContent: "center",
              backgroundColor: colors.accent,
            }}
          >
            <Text style={{ color: colors.accentForeground ?? colors.surface0, fontSize: sm, fontWeight: "700" }}>
              + New project
            </Text>
          </Pressable>
        </View>
      </View>

      <View style={{
        flexDirection: "row",
        alignItems: "center",
        gap: 8,
        paddingHorizontal: 12,
        borderRadius: 10,
        backgroundColor: colors.surface0,
        borderWidth: 1,
        borderColor: colors.border,
      }}>
        <Icon name="Search" size={14} color={colors.foregroundMuted} />
        <TextInput
          accessibilityLabel="Search projects"
          placeholder="Search project names, hosts, or paths…"
          placeholderTextColor={colors.foregroundMuted}
          value={search}
          onChangeText={setSearch}
          style={{ flex: 1, minHeight: 40, color: colors.foreground, fontSize: sm, paddingVertical: 8 }}
        />
        {search.length > 0 && (
          <Pressable accessibilityRole="button" accessibilityLabel="Clear search" onPress={() => setSearch("")} style={{ padding: 6 }}>
            <Icon name="X" size={14} color={colors.foregroundMuted} />
          </Pressable>
        )}
      </View>

      <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 14, borderBottomWidth: 1, borderColor: colors.border }}>
        {scopeItems.map(item => {
          const active = scope === item.id;
          return (
            <Pressable
              key={item.id}
              accessibilityRole="button"
              accessibilityLabel={`Filter ${item.label.split(" ")[0]}`}
              accessibilityState={{ selected: active }}
              onPress={() => setScope(item.id)}
              style={{
                paddingVertical: 8,
                borderBottomWidth: 2,
                borderBottomColor: active ? colors.accent : "transparent",
              }}
            >
              <Text style={{ fontSize: sm, fontWeight: active ? "700" : "500", color: active ? colors.foreground : colors.foregroundMuted }}>
                {item.label}
              </Text>
            </Pressable>
          );
        })}
        {hostFilter && (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Clear host filter"
            onPress={() => onChangeHostFilter("")}
            style={{ marginLeft: "auto", paddingVertical: 6 }}
          >
            <Text style={{ fontSize: xs, color: colors.accent, fontWeight: "600" }}>
              Host: {nameFor(hostFilter)} ×
            </Text>
          </Pressable>
        )}
      </View>

      {reposQuery.isError && (
        <Text style={{ color: colors.statusDanger, fontSize: sm }}>
          Could not load projects from online hosts. Tap refresh to retry.
        </Text>
      )}

      {/* Wide dot-matrix header */}
      {!compact && columns.length > 0 && (
        <View style={{ flexDirection: "row", alignItems: "center", paddingHorizontal: 6, paddingBottom: 4 }}>
          <Text style={{ flex: 2.2, fontSize: xs, color: colors.foregroundMuted, fontWeight: "600" }}>Project</Text>
          {columns.map(([id, label]) => (
            <Pressable
              key={id}
              accessibilityRole="button"
              accessibilityLabel={`Inspect host ${label}`}
              onPress={() => onOpenMachine(id)}
              style={{ flex: 1, alignItems: "center", paddingVertical: 2 }}
            >
              <Text numberOfLines={1} style={{ fontSize: xs, color: hostFilter === id ? colors.accent : colors.foregroundMuted, fontWeight: "600" }}>
                {label}
              </Text>
            </Pressable>
          ))}
        </View>
      )}

      <View>
        {visibleGroups.length === 0 ? (
          <Text style={{ paddingVertical: 16, fontSize: sm, color: colors.foregroundMuted }}>
            {reposQuery.isFetching
              ? "Discovering projects across online hosts…"
              : allProjects.length === 0
                ? "No projects reported on online hosts yet."
                : "No projects match your current search or filter."}
          </Text>
        ) : visibleGroups.map((group, idx) => {
          const activeItem = expandedCell?.projectKey === group.key
            ? group.byHost.get(expandedCell.serverId)
            : undefined;
          const isShared = group.items.length > 1;
          return (
            <View key={group.key} style={{ borderTopWidth: idx === 0 ? 1 : 1, borderColor: colors.border }}>
              <View style={{
                flexDirection: compact ? "column" : "row",
                alignItems: compact ? "stretch" : "center",
                paddingHorizontal: 6,
                paddingVertical: 11,
                gap: 8,
              }}>
                <View style={{ flex: compact ? undefined : 2.2, flexDirection: "row", alignItems: "center", gap: 8, minWidth: 0 }}>
                  <Icon
                    name={group.hasGit ? "GitBranch" : "Folder"}
                    size={14}
                    color={group.anyBlocked ? colors.statusDanger : colors.foregroundMuted}
                  />
                  <Text numberOfLines={1} style={{ color: colors.foreground, fontSize: sm, fontWeight: "600", flexShrink: 1 }}>
                    {group.displayName}
                  </Text>
                  {isShared && (
                    <Text style={{ fontSize: xs, color: colors.foregroundMuted }}>shared</Text>
                  )}
                </View>

                {compact ? (
                  <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
                    {group.items.map(item => {
                      const active = activeItem?.serverId === item.serverId;
                      return (
                        <Pressable
                          key={item.serverId}
                          accessibilityRole="button"
                          accessibilityLabel={`Inspect ${group.displayName} on ${nameFor(item.serverId)}`}
                          accessibilityState={{ selected: active }}
                          onPress={() => setExpandedCell(active ? null : { projectKey: group.key, serverId: item.serverId })}
                          style={{
                            flexDirection: "row",
                            alignItems: "center",
                            gap: 5,
                            paddingHorizontal: 9,
                            paddingVertical: 4,
                            borderRadius: 999,
                            backgroundColor: colors.surface0,
                            borderWidth: 1,
                            borderColor: active ? colors.accent : item.blocked ? colors.statusDanger : colors.border,
                          }}
                        >
                          <View style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: item.blocked ? colors.statusDanger : colors.statusSuccess }} />
                          <Text style={{ fontSize: xs, color: colors.foreground }}>{nameFor(item.serverId)}</Text>
                        </Pressable>
                      );
                    })}
                  </View>
                ) : (
                  columns.map(([id]) => {
                    const item = group.byHost.get(id);
                    if (!item) {
                      return (
                        <View key={id} style={{ flex: 1, alignItems: "center", justifyContent: "center" }}>
                          <Text style={{ fontSize: sm, color: colors.border }}>·</Text>
                        </View>
                      );
                    }
                    const active = activeItem?.serverId === id;
                    return (
                      <View key={id} style={{ flex: 1, alignItems: "center", justifyContent: "center" }}>
                        <Pressable
                          accessibilityRole="button"
                          accessibilityLabel={`Inspect ${group.displayName} on ${nameFor(id)}`}
                          accessibilityState={{ selected: active }}
                          onPress={() => setExpandedCell(active ? null : { projectKey: group.key, serverId: id })}
                          style={{
                            width: 34,
                            height: 30,
                            borderRadius: 8,
                            alignItems: "center",
                            justifyContent: "center",
                            borderWidth: active ? 1.5 : 0,
                            borderColor: colors.accent,
                            backgroundColor: active ? colors.surface0 : "transparent",
                          }}
                        >
                          <View style={{
                            width: item.blocked ? 11 : 9,
                            height: item.blocked ? 11 : 9,
                            borderRadius: 6,
                            backgroundColor: item.blocked ? colors.surface0 : colors.statusSuccess,
                            borderWidth: item.blocked ? 2 : 0,
                            borderStyle: "solid",
                            borderColor: colors.statusDanger,
                          }} />
                        </Pressable>
                      </View>
                    );
                  })
                )}
              </View>

              {activeItem && (
                <View style={{
                  marginBottom: 10,
                  marginHorizontal: 6,
                  padding: 12,
                  borderRadius: 12,
                  backgroundColor: colors.surface0,
                  borderWidth: 1,
                  borderColor: colors.border,
                  gap: 8,
                }}>
                  <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 6 }}>
                    <Text style={{ fontSize: xs, color: colors.foregroundMuted, fontWeight: "600" }}>
                      {activeItem.kind === "git" ? "git" : "folder"} · {nameFor(activeItem.serverId)}
                    </Text>
                    <Text selectable style={{ ...mono, color: colors.foreground, flexShrink: 1 }}>{activeItem.rootPath}</Text>
                  </View>
                  <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 8 }}>
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel={`Copy path for ${activeItem.name} on ${nameFor(activeItem.serverId)}`}
                      onPress={() => void copyPath(`${activeItem.serverId}\0${activeItem.projectId}`, activeItem.rootPath)}
                      style={{
                        minHeight: 32,
                        paddingHorizontal: 11,
                        borderRadius: 8,
                        justifyContent: "center",
                        borderWidth: 1,
                        borderColor: colors.border,
                        backgroundColor: colors.surface1,
                      }}
                    >
                      <Text style={{ fontSize: xs, color: colors.foreground, fontWeight: "600" }}>
                        {copiedKey === `${activeItem.serverId}\0${activeItem.projectId}` ? "Copied" : "Copy path"}
                      </Text>
                    </Pressable>
                    {!activeItem.blocked && (
                      <Pressable
                        accessibilityRole="button"
                        accessibilityLabel={`Dispatch here ${activeItem.name} on ${nameFor(activeItem.serverId)}`}
                        onPress={() => onOpenDispatch(activeItem.serverId, activeItem.name)}
                        style={{
                          minHeight: 32,
                          paddingHorizontal: 12,
                          borderRadius: 8,
                          justifyContent: "center",
                          backgroundColor: colors.accent,
                        }}
                      >
                        <Text style={{ fontSize: xs, color: colors.accentForeground ?? colors.surface0, fontWeight: "700" }}>
                          Dispatch here
                        </Text>
                      </Pressable>
                    )}
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel={`${activeItem.blocked ? "Unblock" : "Block"} ${activeItem.name} on ${nameFor(activeItem.serverId)}`}
                      onPress={() => void toggleBlock({
                        serverId: activeItem.serverId,
                        project: activeItem.name,
                        blocked: !activeItem.blocked,
                      }).then(refresh)}
                      style={{
                        minHeight: 32,
                        paddingHorizontal: 11,
                        borderRadius: 8,
                        justifyContent: "center",
                        borderWidth: 1,
                        borderColor: activeItem.blocked ? colors.statusDanger : colors.border,
                        backgroundColor: colors.surface1,
                      }}
                    >
                      <Text style={{ fontSize: xs, fontWeight: "600", color: activeItem.blocked ? colors.statusDanger : colors.foregroundMuted }}>
                        {activeItem.blocked ? "Unblock" : "Block"}
                      </Text>
                    </Pressable>
                  </View>
                </View>
              )}
            </View>
          );
        })}
      </View>

      {receipts.length > 0 && (
        <View style={{ borderTopWidth: 1, borderColor: colors.border, paddingTop: 10, gap: 6 }}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Toggle recent dispatch receipts"
            accessibilityState={{ expanded: showReceipts }}
            onPress={() => setShowReceipts(!showReceipts)}
            style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", paddingVertical: 4 }}
          >
            <Text style={{ color: colors.foregroundMuted, fontSize: sm, fontWeight: "600" }}>
              Recent dispatches ({receipts.length})
            </Text>
            <Icon name={showReceipts ? "ChevronUp" : "ChevronDown"} size={14} color={colors.foregroundMuted} />
          </Pressable>
          {showReceipts && receipts.slice(0, 10).map(r => (
            <View key={r.idempotencyKey} style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8, paddingVertical: 4 }}>
              <View style={{ flexDirection: "row", alignItems: "center", gap: 7, flexShrink: 1 }}>
                <View style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: toneColor(theme, receiptTone(r.status)) }} />
                <Text numberOfLines={1} style={{ color: colors.foreground, fontSize: xs, flexShrink: 1 }}>
                  {r.project} → {nameFor(r.targetServerId)}
                </Text>
              </View>
              <Text style={{ fontSize: xs, fontWeight: "600", color: toneColor(theme, receiptTone(r.status)) }}>{r.status}</Text>
            </View>
          ))}
        </View>
      )}
    </View>
  );
}
