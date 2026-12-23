import { useState } from "react";
import { useRpc, type PluginScreenProps } from "@getpaseo/plugin/client";
import { TextInput } from "@getpaseo/plugin/client/ui";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Text, View } from "react-native";
import type { PaseoNodeEntry } from "../shared/paseo-nodes";
import {
  dispatchReceiptsRpc,
  repoGrantRpc,
  repoRegisterRpc,
  repoRemoveRpc,
  reposListRpc,
} from "../shared/repos";
import { AccentCard, MicroLabel, PulseButton, StatusPill, type Theme } from "./pulse";

export function ReposSection({
  host,
  theme,
  nodes,
  nameFor,
}: Pick<PluginScreenProps, "host" | "theme"> & {
  nodes: readonly PaseoNodeEntry[];
  nameFor: (serverId: string) => string;
}) {
  const listRepos = useRpc(reposListRpc);
  const registerRepo = useRpc(repoRegisterRpc);
  const grantRepo = useRpc(repoGrantRpc);
  const removeRepo = useRpc(repoRemoveRpc);
  const listReceipts = useRpc(dispatchReceiptsRpc);
  const queryClient = useQueryClient();

  const [displayName, setDisplayName] = useState("");
  const [gitRemoteUrl, setGitRemoteUrl] = useState("");
  const [localPath, setLocalPath] = useState("");
  const [targetPathDraft, setTargetPathDraft] = useState<Record<string, string>>({});
  const [feedback, setFeedback] = useState("");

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
  const inputStyle = {
    color: colors.foreground,
    fontSize: sm,
    padding: 10,
    backgroundColor: colors.surface2,
    borderRadius: 8,
    borderWidth: 1,
    borderColor: colors.border,
  };
  const row = { flexDirection: "row" as const, flexWrap: "wrap" as const, alignItems: "center" as const, gap: 6 };

  const eligibleNodes = nodes.filter(
    (node): node is PaseoNodeEntry & { serverId: string } =>
      node.serverId !== null && (node.linkKind === "self" || node.linkKind === "daemon-linked"),
  );

  async function refresh() {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: ["agentmesh", host.id, reposListRpc.name] }),
      queryClient.invalidateQueries({ queryKey: ["agentmesh", host.id, dispatchReceiptsRpc.name] }),
    ]);
  }

  async function handleRegister() {
    setFeedback("");
    const res = await registerRepo({
      displayName: displayName.trim(),
      gitRemoteUrl: gitRemoteUrl.trim() || null,
      ...(localPath.trim() ? { localPath: localPath.trim() } : {}),
    });
    if (!res.ok) {
      setFeedback(`${res.errorCode}: ${res.reason}`);
      return;
    }
    setDisplayName("");
    setGitRemoteUrl("");
    setLocalPath("");
    await refresh();
  }

  return <View style={{ gap: 12 }}>
    <Text accessibilityRole="header" style={title}>Repositories & dispatch guardrails</Text>
    <AccentCard theme={theme} tone="warning">
      <MicroLabel theme={theme} tone="warning">Host-level trust boundary</MicroLabel>
      <Text style={detail}>
        These read/execute toggles only guard dispatches initiated by this plugin. Any peer holding Paseo host-level workspace.write permission can still access repositories directly through Paseo.
      </Text>
    </AccentCard>

    <View style={{ backgroundColor: colors.surface1, borderWidth: 1, borderColor: colors.border, borderRadius: 12, padding: 14, gap: 8 }}>
      <Text style={title}>Register repository</Text>
      <TextInput accessibilityLabel="Repository display name" placeholder="Display name (e.g. agentmesh)" value={displayName} onChangeText={setDisplayName} style={inputStyle} />
      <TextInput accessibilityLabel="Git remote URL" placeholder="https:// or git@host:owner/repo.git (no tokens)" value={gitRemoteUrl} onChangeText={setGitRemoteUrl} style={inputStyle} />
      <TextInput accessibilityLabel="Local checkout path" placeholder="Optional local absolute path on this host" value={localPath} onChangeText={setLocalPath} style={inputStyle} />
      {feedback ? <Text style={{ ...detail, color: colors.statusDanger }}>{feedback}</Text> : null}
      <View style={row}>
        <PulseButton theme={theme} compact primary label="Register repo" disabled={!displayName.trim()} onPress={() => void handleRegister()} />
        <PulseButton theme={theme} compact label="Refresh repos" onPress={() => void refresh()} />
      </View>
    </View>

    {(reposQuery.data?.repos ?? []).map(repo => (
      <View key={repo.repoId} style={{ backgroundColor: colors.surface1, borderWidth: 1, borderColor: colors.border, borderRadius: 12, padding: 14, gap: 8 }}>
        <View style={{ ...row, justifyContent: "space-between" }}>
          <View style={{ gap: 2, flexShrink: 1 }}>
            <Text style={title}>{repo.displayName}</Text>
            <Text selectable style={detail}>{repo.repoId}</Text>
          </View>
          <PulseButton theme={theme} compact label="Remove" onPress={() => void removeRepo({ repoId: repo.repoId }).then(refresh)} />
        </View>
        {repo.localPath && <Text selectable style={detail}>Local · {repo.localPath}</Text>}
        {eligibleNodes.map(node => {
          const grant = Object.hasOwn(repo.authorizedNodes, node.serverId) ? repo.authorizedNodes[node.serverId]! : { read: false, execute: false };
          const pathKey = `${repo.repoId}\0${node.serverId}`;
          const savedPath = Object.hasOwn(repo.targetPaths, node.serverId) ? repo.targetPaths[node.serverId]! : "";
          const draft = targetPathDraft[pathKey] ?? savedPath;
          return <View key={node.serverId} style={{ borderTopWidth: 1, borderColor: colors.border, paddingTop: 8, gap: 6 }}>
            <View style={{ ...row, justifyContent: "space-between" }}>
              <Text style={{ color: colors.foreground, fontSize: sm, fontWeight: "600" }}>{nameFor(node.serverId)}</Text>
              <View style={row}>
                <StatusPill theme={theme} tone={grant.read ? "success" : "neutral"} label={grant.read ? "Read on" : "Read off"} />
                <StatusPill theme={theme} tone={grant.execute ? "accent" : "neutral"} label={grant.execute ? "Execute on" : "Execute off"} />
              </View>
            </View>
            <View style={row}>
              <PulseButton
                theme={theme}
                compact
                label={grant.read ? "Revoke read" : "Allow read"}
                onPress={() => void grantRepo({ repoId: repo.repoId, serverId: node.serverId, read: !grant.read }).then(res => {
                  if (!res.ok) setFeedback(`${res.errorCode}: ${res.reason}`);
                  return refresh();
                })}
              />
              <PulseButton
                theme={theme}
                compact
                disabled={!grant.read && !grant.execute}
                label={grant.execute ? "Revoke execute" : "Allow execute"}
                onPress={() => void grantRepo({ repoId: repo.repoId, serverId: node.serverId, execute: !grant.execute }).then(res => {
                  if (!res.ok) setFeedback(`${res.errorCode}: ${res.reason}`);
                  return refresh();
                })}
              />
            </View>
            {node.linkKind === "daemon-linked" && (
              <View style={{ gap: 4 }}>
                <TextInput
                  accessibilityLabel={`Target path for ${nameFor(node.serverId)}`}
                  placeholder="Checkout path on target host"
                  value={draft}
                  onChangeText={val => setTargetPathDraft(prev => ({ ...prev, [pathKey]: val }))}
                  style={inputStyle}
                />
                <PulseButton
                  theme={theme}
                  compact
                  label="Save target path"
                  onPress={() => void grantRepo({
                    repoId: repo.repoId,
                    serverId: node.serverId,
                    targetPath: draft.trim() || null,
                  }).then(refresh)}
                />
              </View>
            )}
          </View>;
        })}
      </View>
    ))}

    {(receiptsQuery.data?.receipts.length ?? 0) > 0 && (
      <View style={{ backgroundColor: colors.surface1, borderWidth: 1, borderColor: colors.border, borderRadius: 12, padding: 14, gap: 6 }}>
        <Text accessibilityRole="header" style={title}>Recent dispatch receipts</Text>
        {(receiptsQuery.data?.receipts ?? []).slice(0, 10).map(r => (
          <View key={r.idempotencyKey} style={{ ...row, justifyContent: "space-between", borderTopWidth: 1, borderColor: colors.border, paddingTop: 6 }}>
            <Text style={detail}>{r.repoId} → {nameFor(r.targetServerId)} ({r.taskId}/{r.attemptId})</Text>
            <StatusPill theme={theme} tone={r.status === "confirmed" ? "success" : r.status === "unknown" ? "danger" : "warning"} label={r.status} />
          </View>
        ))}
      </View>
    )}
  </View>;
}
