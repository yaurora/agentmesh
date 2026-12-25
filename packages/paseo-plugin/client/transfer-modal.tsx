import { useEffect, useState } from "react";
import { Icon, Modal, TextInput } from "@getpaseo/plugin/client/ui";
import { useRpc } from "@getpaseo/plugin/client";
import { Pressable, Text, View } from "react-native";
import type { PaseoNodeEntry } from "../shared/paseo-nodes";
import type { DiscoveredHostProject } from "../shared/repos";
import {
  transferStartRpc,
  type TransferEndpoint,
  type TransferEndpointScope,
  type TransferTransportMode,
} from "../shared/transfer";
import type { Theme } from "./pulse";

const TRANSPORT_OPTIONS: ReadonlyArray<{ id: TransferTransportMode; label: string }> = [
  { id: "auto", label: "Auto (Direct → Tunnel → Relay)" },
  { id: "tunnel-only", label: "Tunnel only (cloudflared)" },
  { id: "relay-only", label: "Relay only" },
  { id: "direct-only", label: "Direct only" },
];

export function TransferFileModal({
  open,
  onOpenChange,
  theme,
  nodes,
  projects,
  initialSourceServerId,
  initialDestServerId,
  nameFor,
  onStarted,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  theme: Theme;
  nodes: readonly PaseoNodeEntry[];
  projects: readonly DiscoveredHostProject[];
  initialSourceServerId?: string;
  initialDestServerId?: string;
  nameFor: (id: string) => string;
  onStarted: () => void;
}) {
  const startCall = useRpc(transferStartRpc);
  const onlineHosts = nodes.filter(
    n => n.serverId !== null && n.status === "online" && n.enabled && (n.linkKind === "self" || n.linkKind === "daemon-linked"),
  );
  const selfId = onlineHosts.find(n => n.linkKind === "self")?.serverId ?? onlineHosts[0]?.serverId ?? "";

  const [sourceServerId, setSourceServerId] = useState(initialSourceServerId ?? selfId);
  const [sourceScope, setSourceScope] = useState<TransferEndpointScope>("inbox");
  const [sourceProject, setSourceProject] = useState("");
  const [sourcePath, setSourcePath] = useState("");

  const [destServerId, setDestServerId] = useState(
    initialDestServerId ?? onlineHosts.find(n => n.serverId !== (initialSourceServerId ?? selfId))?.serverId ?? "",
  );
  const [destScope, setDestScope] = useState<TransferEndpointScope>("inbox");
  const [destProject, setDestProject] = useState("");
  const [destPath, setDestPath] = useState("");

  const [overwrite, setOverwrite] = useState(false);
  const [transportMode, setTransportMode] = useState<TransferTransportMode>("auto");
  const [submitting, setSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState("");

  useEffect(() => {
    if (!open) return;
    const src = initialSourceServerId || selfId;
    setSourceServerId(src);
    const dst = initialDestServerId && initialDestServerId !== src
      ? initialDestServerId
      : (onlineHosts.find(n => n.serverId !== src)?.serverId ?? "");
    setDestServerId(dst);
    setErrorMsg("");
  }, [open, initialSourceServerId, initialDestServerId, selfId]);

  const srcProjects = projects.filter(p => p.serverId === sourceServerId && !p.blocked);
  const dstProjects = projects.filter(p => p.serverId === destServerId && !p.blocked);

  useEffect(() => {
    if (sourceScope === "project" && (!sourceProject || !srcProjects.some(p => p.name === sourceProject || p.projectId === sourceProject))) {
      setSourceProject(srcProjects[0]?.name ?? "");
    }
  }, [sourceScope, sourceServerId, srcProjects.length]);

  useEffect(() => {
    if (destScope === "project" && (!destProject || !dstProjects.some(p => p.name === destProject || p.projectId === destProject))) {
      setDestProject(dstProjects[0]?.name ?? "");
    }
  }, [destScope, destServerId, dstProjects.length]);

  function buildEndpoint(
    serverId: string,
    scope: TransferEndpointScope,
    project: string,
    relativePath: string,
  ): TransferEndpoint | null {
    const rel = relativePath.trim();
    if (!serverId || !rel) return null;
    if (scope === "project") {
      const proj = project.trim();
      if (!proj) return null;
      return { scope: "project", serverId, project: proj, relativePath: rel };
    }
    return { scope: "inbox", serverId, relativePath: rel };
  }

  async function submit() {
    setErrorMsg("");
    const source = buildEndpoint(sourceServerId, sourceScope, sourceProject, sourcePath);
    const destination = buildEndpoint(destServerId, destScope, destProject, destPath);
    if (!source || !destination) {
      setErrorMsg("Select hosts, scopes, and relative file paths for both sides.");
      return;
    }
    if (source.serverId === destination.serverId) {
      setErrorMsg("Source and destination must be different hosts.");
      return;
    }
    setSubmitting(true);
    try {
      const res = await startCall({
        source,
        destination,
        overwrite,
        transportMode,
        waitForCompletion: false,
      });
      if (!res.ok) {
        setErrorMsg(`${res.errorCode}: ${res.reason}`);
        return;
      }
      setSourcePath("");
      setDestPath("");
      onStarted();
      onOpenChange(false);
    } catch {
      setErrorMsg("Failed to start transfer. Check host connectivity and retry.");
    } finally {
      setSubmitting(false);
    }
  }

  const { colors, fontSize } = theme;
  const sm = fontSize?.sm ?? 12;
  const xs = Math.max(10, sm - 1);
  const base = fontSize?.base ?? 14;

  const chipStyle = (active: boolean) => ({
    minHeight: 28,
    paddingHorizontal: 10,
    borderRadius: 999,
    justifyContent: "center" as const,
    backgroundColor: active ? colors.surface2 : colors.surface0,
    borderWidth: 1,
    borderColor: active ? colors.accent : colors.border,
  });

  function renderEndpointSection(
    label: string,
    serverId: string,
    onServerId: (id: string) => void,
    scope: TransferEndpointScope,
    onScope: (s: TransferEndpointScope) => void,
    project: string,
    onProject: (p: string) => void,
    relativePath: string,
    onRelativePath: (p: string) => void,
    hostProjects: readonly DiscoveredHostProject[],
    testPrefix: string,
  ) {
    return (
      <View style={{
        gap: 8,
        padding: 10,
        borderRadius: 12,
        backgroundColor: colors.surface0,
        borderWidth: 1,
        borderColor: colors.border,
      }}>
        <Text style={{ fontSize: xs, fontWeight: "700", color: colors.foregroundMuted, letterSpacing: 0.5 }}>
          {label}
        </Text>
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
          {onlineHosts.map(node => {
            const id = node.serverId!;
            const active = serverId === id;
            return (
              <Pressable
                key={id}
                accessibilityRole="button"
                accessibilityLabel={`${testPrefix} host ${nameFor(id)}`}
                accessibilityState={{ selected: active }}
                onPress={() => onServerId(id)}
                style={chipStyle(active)}
              >
                <Text style={{ fontSize: xs, color: active ? colors.foreground : colors.foregroundMuted, fontWeight: active ? "700" : "500" }}>
                  {nameFor(id)}
                </Text>
              </Pressable>
            );
          })}
        </View>

        <View style={{ flexDirection: "row", gap: 6 }}>
          {(["inbox", "project"] as const).map(s => {
            const active = scope === s;
            return (
              <Pressable
                key={s}
                accessibilityRole="button"
                accessibilityLabel={`${testPrefix} scope ${s}`}
                accessibilityState={{ selected: active }}
                onPress={() => onScope(s)}
                style={chipStyle(active)}
              >
                <Text style={{ fontSize: xs, color: active ? colors.foreground : colors.foregroundMuted, fontWeight: active ? "700" : "500" }}>
                  {s === "inbox" ? "Inbox" : "Project"}
                </Text>
              </Pressable>
            );
          })}
        </View>

        {scope === "project" && (
          hostProjects.length > 0 ? (
            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
              {hostProjects.slice(0, 12).map(p => {
                const active = project === p.name || project === p.projectId;
                return (
                  <Pressable
                    key={p.projectId}
                    accessibilityRole="button"
                    accessibilityLabel={`${testPrefix} project ${p.name}`}
                    accessibilityState={{ selected: active }}
                    onPress={() => onProject(p.name)}
                    style={chipStyle(active)}
                  >
                    <Text style={{ fontSize: xs, color: active ? colors.foreground : colors.foregroundMuted }}>
                      {p.name}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
          ) : (
            <Text style={{ fontSize: xs, color: colors.foregroundMuted }}>
              No unblocked Paseo projects on this host — switch to Inbox.
            </Text>
          )
        )}

        <TextInput
          accessibilityLabel={`${testPrefix} relative path`}
          value={relativePath}
          onChangeText={onRelativePath}
          placeholder={scope === "inbox" ? "releases/app.dmg" : "dist/app.dmg"}
          placeholderTextColor={colors.foregroundMuted}
          autoCapitalize="none"
          autoCorrect={false}
          style={{
            borderWidth: 1,
            borderColor: colors.border,
            borderRadius: 8,
            paddingHorizontal: 10,
            paddingVertical: 7,
            color: colors.foreground,
            fontSize: sm,
            backgroundColor: colors.surface1,
          }}
        />
      </View>
    );
  }

  return (
    <Modal open={open} onOpenChange={onOpenChange} title="Transfer file">
      <Modal.Content>
        <View style={{ padding: 16, gap: 12, maxWidth: 480 }}>
          <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
            <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
              <Icon name="ArrowLeftRight" size={16} color={colors.accent} />
              <Text accessibilityRole="header" style={{ color: colors.foreground, fontSize: base + 1, fontWeight: "700" }}>
                Transfer file
              </Text>
            </View>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Close transfer modal"
              onPress={() => onOpenChange(false)}
              style={{ width: 28, height: 28, borderRadius: 8, alignItems: "center", justifyContent: "center", backgroundColor: colors.surface2 }}
            >
              <Icon name="X" size={14} color={colors.foregroundMuted} />
            </Pressable>
          </View>

          {renderEndpointSection(
            "SOURCE",
            sourceServerId,
            setSourceServerId,
            sourceScope,
            setSourceScope,
            sourceProject,
            setSourceProject,
            sourcePath,
            setSourcePath,
            srcProjects,
            "Source",
          )}

          {renderEndpointSection(
            "DESTINATION",
            destServerId,
            setDestServerId,
            destScope,
            setDestScope,
            destProject,
            setDestProject,
            destPath,
            setDestPath,
            dstProjects,
            "Destination",
          )}

          <View style={{ gap: 6 }}>
            <Text style={{ fontSize: xs, fontWeight: "700", color: colors.foregroundMuted, letterSpacing: 0.5 }}>
              TRANSPORT
            </Text>
            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
              {TRANSPORT_OPTIONS.map(opt => {
                const active = transportMode === opt.id;
                return (
                  <Pressable
                    key={opt.id}
                    accessibilityRole="button"
                    accessibilityLabel={`Transport ${opt.label}`}
                    accessibilityState={{ selected: active }}
                    onPress={() => setTransportMode(opt.id)}
                    style={chipStyle(active)}
                  >
                    <Text style={{ fontSize: xs, color: active ? colors.foreground : colors.foregroundMuted, fontWeight: active ? "700" : "500" }}>
                      {opt.label}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
          </View>

          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Overwrite existing file"
            accessibilityState={{ checked: overwrite }}
            onPress={() => setOverwrite(!overwrite)}
            style={{ flexDirection: "row", alignItems: "center", gap: 8 }}
          >
            <View style={{
              width: 16,
              height: 16,
              borderRadius: 4,
              borderWidth: 1,
              borderColor: overwrite ? colors.accent : colors.border,
              backgroundColor: overwrite ? colors.accent : colors.surface0,
              alignItems: "center",
              justifyContent: "center",
            }}>
              {overwrite && <Icon name="Check" size={11} color={colors.surface0} />}
            </View>
            <Text style={{ fontSize: sm, color: colors.foreground }}>
              Overwrite existing file
            </Text>
          </Pressable>

          <Text style={{ fontSize: xs, color: colors.foregroundMuted }}>
            E2EE hybrid transfer (Direct → Tunnel → Relay) · SHA-256 verified · host-level-guardrail
          </Text>

          {errorMsg ? (
            <Text style={{ fontSize: xs, color: colors.statusDanger }}>{errorMsg}</Text>
          ) : null}

          <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: 8 }}>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Cancel transfer modal"
              onPress={() => onOpenChange(false)}
              style={{
                minHeight: 34,
                paddingHorizontal: 14,
                borderRadius: 8,
                justifyContent: "center",
                borderWidth: 1,
                borderColor: colors.border,
                backgroundColor: colors.surface1,
              }}
            >
              <Text style={{ fontSize: sm, color: colors.foregroundMuted }}>Cancel</Text>
            </Pressable>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Start transfer"
              disabled={submitting}
              onPress={() => void submit()}
              style={{
                minHeight: 34,
                paddingHorizontal: 14,
                borderRadius: 8,
                justifyContent: "center",
                backgroundColor: colors.accent,
                opacity: submitting ? 0.6 : 1,
              }}
            >
              <Text style={{ fontSize: sm, fontWeight: "700", color: colors.surface0 }}>
                {submitting ? "Starting…" : "Start transfer"}
              </Text>
            </Pressable>
          </View>
        </View>
      </Modal.Content>
    </Modal>
  );
}
