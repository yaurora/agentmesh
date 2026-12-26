import { useEffect, useRef, useState } from "react";
import { Icon, Modal, TextInput, copyText } from "@getpaseo/plugin/client/ui";
import { useRpc } from "@getpaseo/plugin/client";
import { Pressable, Text, View } from "react-native";
import type { PaseoHostIssue, PaseoMeshTopology, PaseoNodeEntry } from "../shared/paseo-nodes";
import { dispatchRpc, type DiscoveredHostProject } from "../shared/repos";
import {
  planRouteRpc,
  type RepoProvisionMode,
  type RoutePlanOutput,
  type WorkspaceMode,
} from "../shared/routing";
import { toneColor, type Theme } from "./pulse";

function exampleRootForHost(
  node: PaseoNodeEntry | undefined,
  hostProjects: readonly DiscoveredHostProject[],
): string {
  const samplePath = hostProjects.find(p => p.rootPath)?.rootPath;
  if (samplePath) {
    const parent = parentDirFromExample(samplePath);
    if (parent && parent !== samplePath) return joinExample(parent, "demo");
  }
  const os = node?.capabilities?.os?.toLowerCase() ?? "";
  if (os === "win32" || os === "windows") return "C:\\repo\\demo";
  return "/path/to/repos/demo";
}

function parentDirFromExample(examplePath: string): string {
  if (examplePath.includes("\\")) return examplePath.replace(/\\[^\\]+$/, "");
  return examplePath.replace(/\/[^/]+$/, "");
}

function joinExample(parent: string, name: string): string {
  const cleanName = name.trim() || "demo";
  const sep = parent.includes("\\") ? "\\" : "/";
  return `${parent.replace(/[\\/]+$/, "")}${sep}${cleanName}`;
}

function parentFolderName(rootPath: string): string {
  const segs = parentDirFromExample(rootPath).split(/[\\/]+/).filter(Boolean);
  return segs[segs.length - 1] ?? "";
}

function makeUiIdempotencyKey(): string {
  return "ui-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 10);
}

export function PairHostPopover({
  theme,
  topology,
  nodes,
  issues = [],
  nameFor,
  onClose,
}: {
  theme: Theme;
  topology: PaseoMeshTopology;
  nodes: readonly PaseoNodeEntry[];
  issues?: readonly PaseoHostIssue[];
  nameFor: (id: string) => string;
  onClose: () => void;
}) {
  const [copied, setCopied] = useState("");
  const { colors, fontSize } = theme;
  const sm = fontSize?.sm ?? 12;
  const xs = Math.max(10, sm - 1);
  const mono = { fontFamily: "monospace", fontSize: xs, color: colors.foreground };
  const computeReady = nodes.filter(n => n.status === "online" && n.enabled && n.capabilities && !n.capabilities.error && n.capabilities.providers.some(p => p.ready)).length;
  const totalOnline = topology.vertices.length * Math.max(0, topology.vertices.length - 1);
  const directCount = Math.max(0, totalOnline - topology.relayEdgeCount - topology.missingLinks.length - topology.inactiveLinks.length);

  async function copy(key: string, value: string) {
    try {
      await copyText(value);
      setCopied(key);
      setTimeout(() => setCopied(cur => (cur === key ? "" : cur)), 1400);
    } catch {
      // Clipboard unavailable; commands remain selectable.
    }
  }

  return (
    <View style={{
      backgroundColor: colors.surface1,
      borderWidth: 1,
      borderColor: colors.border,
      borderRadius: 16,
      padding: 14,
      gap: 10,
      maxWidth: 380,
    }}>
      <View style={{ flexDirection: "row", alignItems: "flex-start", justifyContent: "space-between", gap: 8 }}>
        <View style={{ gap: 2 }}>
          <Text style={{ fontSize: xs, color: colors.foregroundMuted, fontWeight: "700", letterSpacing: 0.6 }}>NETWORK HEALTH</Text>
          <Text style={{ color: colors.foreground, fontSize: fontSize?.base ?? 14, fontWeight: "700" }}>
            {topology.fullMesh ? "Full mesh" : topology.singlePointsOfFailure.length > 0 ? "Degraded mesh" : "Incomplete mesh"}
          </Text>
          <Text style={{ color: colors.foregroundMuted, fontSize: xs }}>
            {topology.relayEdgeCount} relay · {directCount} direct · {computeReady}/{nodes.length} compute ready
          </Text>
          {topology.singlePointsOfFailure.length > 0 && (
            <Text style={{ color: colors.statusDanger, fontSize: xs, fontWeight: "600" }}>
              Single point of failure: {topology.singlePointsOfFailure.map(nameFor).join(", ")}
            </Text>
          )}
        </View>
        <Pressable accessibilityRole="button" accessibilityLabel="Close pairing popover" onPress={onClose} style={{ padding: 4 }}>
          <Icon name="X" size={14} color={colors.foregroundMuted} />
        </Pressable>
      </View>

      <View style={{ borderTopWidth: 1, borderColor: colors.border, paddingTop: 10, gap: 8 }}>
        <Text style={{ color: colors.foreground, fontSize: sm, fontWeight: "700" }}>Pair a peer</Text>
        {[
          { key: "pair", step: "1. Run on the target machine.", cmd: "paseo pair" },
          { key: "add", step: "2. Run on the source machine.", cmd: "paseo host add <url> --label <name>" },
        ].map(item => (
          <View key={item.key} style={{ gap: 4 }}>
            <Text style={{ color: colors.foregroundMuted, fontSize: xs }}>{item.step}</Text>
            <View style={{
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 8,
              backgroundColor: colors.surface0,
              borderWidth: 1,
              borderColor: colors.border,
              borderRadius: 8,
              paddingHorizontal: 10,
              paddingVertical: 7,
            }}>
              <Text selectable style={{ ...mono, flexShrink: 1 }}>{item.cmd}</Text>
              <Pressable accessibilityRole="button" accessibilityLabel={`Copy ${item.key} command`} onPress={() => void copy(item.key, item.cmd)}>
                <Text style={{ fontSize: xs, color: colors.accent, fontWeight: "600" }}>
                  {copied === item.key ? "Copied" : "Copy"}
                </Text>
              </Pressable>
            </View>
          </View>
        ))}
        <Text style={{ color: colors.foregroundMuted, fontSize: xs }}>
          3. Confirm all peers return to “Full mesh”. Never exposes raw URLs, IPs, tokens, or raw error strings.
        </Text>
      </View>

      {issues.length > 0 && (
        <View style={{ borderTopWidth: 1, borderColor: colors.border, paddingTop: 10, gap: 6 }}>
          <Text style={{ color: colors.statusWarning, fontSize: sm, fontWeight: "700" }}>
            Stale host registrations ({issues.length})
          </Text>
          {issues.slice(0, 12).map((issue, idx) => (
            <View key={`${issue.sourceServerId}\0${issue.registrationId ?? idx}`} style={{ gap: 2 }}>
              <Text style={{ color: colors.foreground, fontSize: xs, fontWeight: "600" }}>
                {nameFor(issue.sourceServerId)} → {issue.label} ({issue.errorCode})
              </Text>
              {issue.registrationId && (
                <View style={{
                  flexDirection: "row",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: 8,
                  backgroundColor: colors.surface0,
                  borderWidth: 1,
                  borderColor: colors.border,
                  borderRadius: 8,
                  paddingHorizontal: 10,
                  paddingVertical: 6,
                }}>
                  <Text selectable style={{ ...mono, flexShrink: 1 }}>
                    On {nameFor(issue.sourceServerId)}: paseo host rm {issue.registrationId}
                  </Text>
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={`Copy remove ${issue.registrationId}`}
                    onPress={() => void copy(`rm-${issue.registrationId}`, `paseo host rm ${issue.registrationId}`)}
                  >
                    <Text style={{ fontSize: xs, color: colors.accent, fontWeight: "600" }}>
                      {copied === `rm-${issue.registrationId}` ? "Copied" : "Copy"}
                    </Text>
                  </Pressable>
                </View>
              )}
            </View>
          ))}
        </View>
      )}
    </View>
  );
}

function getReadyNodes(nodes: readonly PaseoNodeEntry[]): PaseoNodeEntry[] {
  return nodes.filter(n =>
    n.serverId && n.status === "online" && n.enabled &&
    (n.linkKind === "self" || n.linkKind === "daemon-linked") &&
    n.capabilities && !n.capabilities.error && n.capabilities.providers.some(p => p.ready));
}

function resolveAvailableProjects(
  useFleetProjects: boolean,
  explicitHostId: string,
  readyNodes: readonly PaseoNodeEntry[],
  projects: readonly DiscoveredHostProject[],
): DiscoveredHostProject[] {
  if (!useFleetProjects) return projects.filter(p => p.serverId === explicitHostId && !p.blocked);
  const readyIds = new Set(readyNodes.map(n => n.serverId!));
  return Array.from(
    new Map(projects.filter(p => !p.blocked && readyIds.has(p.serverId)).map(p => [p.name, p])).values(),
  ).sort((a, b) => a.name.localeCompare(b.name));
}

function resolveSelectedProject(
  availableProjects: readonly DiscoveredHostProject[],
  isRecommend: boolean,
  selectedProject: string,
  initialProject: string | undefined,
): DiscoveredHostProject | undefined {
  const matches = (p: DiscoveredHostProject, ref: string) =>
    isRecommend ? p.name === ref : (p.projectId === ref || p.name === ref);
  return availableProjects.find(p => matches(p, selectedProject))
    ?? (initialProject ? availableProjects.find(p => matches(p, initialProject)) : undefined)
    ?? availableProjects[0];
}

function buildProjectLabeler(
  isRecommend: boolean,
  availableProjects: readonly DiscoveredHostProject[],
): (p: DiscoveredHostProject) => string {
  const nameCounts = new Map<string, number>();
  for (const p of availableProjects) {
    const key = p.name.toLowerCase();
    nameCounts.set(key, (nameCounts.get(key) ?? 0) + 1);
  }
  return p => {
    if (!isRecommend && (nameCounts.get(p.name.toLowerCase()) ?? 0) > 1) {
      const parent = parentFolderName(p.rootPath);
      if (parent) return `${p.name} (${parent})`;
    }
    return p.name;
  };
}

function resolveQuickDispatchSelection(params: {
  nodes: readonly PaseoNodeEntry[];
  projects: readonly DiscoveredHostProject[];
  selectedHost: string;
  selectedProject: string;
  initialProject: string | undefined;
  allowProvision: boolean;
}) {
  const readyNodes = getReadyNodes(params.nodes);
  const isRecommend = params.selectedHost === "recommend";
  const explicitHostId = isRecommend
    ? ""
    : readyNodes.some(n => n.serverId === params.selectedHost)
      ? params.selectedHost
      : (readyNodes[0]?.serverId ?? "");
  const useFleetProjects = isRecommend || params.allowProvision;
  const availableProjects = resolveAvailableProjects(useFleetProjects, explicitHostId, readyNodes, params.projects);
  const selectedProjectItem = resolveSelectedProject(availableProjects, useFleetProjects, params.selectedProject, params.initialProject);
  const projectRef = selectedProjectItem ? (useFleetProjects ? selectedProjectItem.name : selectedProjectItem.projectId) : "";
  const projectLabel = buildProjectLabeler(useFleetProjects, availableProjects);
  return { readyNodes, isRecommend, useFleetProjects, explicitHostId, availableProjects, selectedProjectItem, projectRef, projectLabel };
}

function provisionBadgeLabel(mode: RepoProvisionMode): string {
  if (mode === "clone") return "Will clone repo";
  if (mode === "auto") return "Will provision repo (auto)";
  return "Will transfer repo (bundle)";
}

function formatPlanVerdict(
  planLoading: boolean,
  planError: string | undefined,
  plan: RoutePlanOutput | undefined,
  isRecommend: boolean,
  provisionRepo: RepoProvisionMode,
  nameFor: (id: string) => string,
): { verdictTone: "neutral" | "success" | "accent" | "danger"; verdictLine: string; provisionBadge?: string } {
  if (planLoading) return { verdictTone: "neutral", verdictLine: "Planning route…" };
  if (planError) return { verdictTone: "neutral", verdictLine: planError };
  if (!plan) return { verdictTone: "neutral", verdictLine: "" };
  if (plan.action === "dispatch") {
    const prefix = isRecommend ? "Recommended" : "Target";
    const winner = plan.candidates.find(c => c.serverId === plan.selectedServerId);
    const provisionBadge = winner?.requiresRepoProvision && provisionRepo !== "never"
      ? provisionBadgeLabel(provisionRepo)
      : undefined;
    return {
      verdictTone: "success",
      verdictLine: `${prefix}: ${nameFor(plan.selectedServerId)} · ${plan.matchedRules.join(" · ")}`,
      ...(provisionBadge ? { provisionBadge } : {}),
    };
  }
  if (plan.action === "stay_in_session") {
    return { verdictTone: "accent", verdictLine: `Stay in session · ${plan.reason}` };
  }
  return { verdictTone: "danger", verdictLine: `Blocked (${plan.reasonCode}) · ${plan.reason}` };
}

function TargetMachinePicker({
  theme,
  readyNodes,
  isRecommend,
  explicitHostId,
  nameFor,
  onSelect,
}: {
  theme: Theme;
  readyNodes: readonly PaseoNodeEntry[];
  isRecommend: boolean;
  explicitHostId: string;
  nameFor: (id: string) => string;
  onSelect: (hostId: string) => void;
}) {
  const { colors, fontSize } = theme;
  const sm = fontSize?.sm ?? 12;
  const xs = Math.max(10, sm - 1);
  return (
    <View style={{ gap: 6 }}>
      <Text style={{ color: colors.foregroundMuted, fontSize: xs, fontWeight: "600" }}>Target machine</Text>
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
        {readyNodes.length === 0 ? (
          <Text style={{ color: colors.statusWarning, fontSize: sm }}>No compute-ready online hosts.</Text>
        ) : (
          <>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Recommend target machine"
              accessibilityState={{ selected: isRecommend }}
              onPress={() => onSelect("recommend")}
              style={{
                paddingHorizontal: 10,
                paddingVertical: 7,
                borderRadius: 8,
                borderWidth: 1,
                borderColor: isRecommend ? colors.accent : colors.border,
                backgroundColor: isRecommend ? colors.surface2 : colors.surface0,
              }}
            >
              <Text style={{ fontSize: xs, fontWeight: "700", color: isRecommend ? colors.accent : colors.foreground }}>
                ✦ Recommend
              </Text>
            </Pressable>
            {readyNodes.map(n => {
              const active = !isRecommend && n.serverId === explicitHostId;
              return (
                <Pressable
                  key={n.serverId}
                  accessibilityRole="button"
                  accessibilityLabel={`Dispatch host ${nameFor(n.serverId!)}`}
                  accessibilityState={{ selected: active }}
                  onPress={() => onSelect(n.serverId!)}
                  style={{
                    paddingHorizontal: 10,
                    paddingVertical: 7,
                    borderRadius: 8,
                    borderWidth: 1,
                    borderColor: active ? colors.accent : colors.border,
                    backgroundColor: active ? colors.surface2 : colors.surface0,
                  }}
                >
                  <Text style={{ fontSize: xs, fontWeight: "600", color: active ? colors.accent : colors.foreground }}>
                    {nameFor(n.serverId!)}
                  </Text>
                </Pressable>
              );
            })}
          </>
        )}
      </View>
    </View>
  );
}

function ProjectChipsPicker({
  theme,
  isRecommend,
  availableProjects,
  selectedProjectItem,
  showAllProjects,
  projectLabel,
  onSelectProject,
  onToggleShowAll,
}: {
  theme: Theme;
  isRecommend: boolean;
  availableProjects: readonly DiscoveredHostProject[];
  selectedProjectItem: DiscoveredHostProject | undefined;
  showAllProjects: boolean;
  projectLabel: (p: DiscoveredHostProject) => string;
  onSelectProject: (keyValue: string) => void;
  onToggleShowAll: () => void;
}) {
  const { colors, fontSize } = theme;
  const sm = fontSize?.sm ?? 12;
  const xs = Math.max(10, sm - 1);
  const visibleProjects = showAllProjects ? availableProjects : availableProjects.slice(0, 12);
  const emptyText = isRecommend ? "No unblocked projects across ready hosts." : "No unblocked projects on this host.";
  return (
    <View style={{ gap: 6 }}>
      <Text style={{ color: colors.foregroundMuted, fontSize: xs, fontWeight: "600" }}>Auto-discovered project</Text>
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
        {availableProjects.length === 0 ? (
          <Text style={{ color: colors.foregroundMuted, fontSize: sm }}>{emptyText}</Text>
        ) : (
          <>
            {visibleProjects.map(p => {
              const keyValue = isRecommend ? p.name : p.projectId;
              const active = selectedProjectItem ? (isRecommend ? selectedProjectItem.name === p.name : selectedProjectItem.projectId === p.projectId) : false;
              const label = projectLabel(p);
              return (
                <Pressable
                  key={`${p.serverId}\0${p.projectId}`}
                  accessibilityRole="button"
                  accessibilityLabel={`Dispatch project ${label}`}
                  accessibilityState={{ selected: active }}
                  onPress={() => onSelectProject(keyValue)}
                  style={{
                    paddingHorizontal: 10,
                    paddingVertical: 6,
                    borderRadius: 999,
                    borderWidth: 1,
                    borderColor: active ? colors.accent : colors.border,
                    backgroundColor: active ? colors.surface2 : colors.surface0,
                  }}
                >
                  <Text style={{ fontSize: xs, fontWeight: "600", color: active ? colors.accent : colors.foregroundMuted }}>
                    {label}
                  </Text>
                </Pressable>
              );
            })}
            {availableProjects.length > 12 && (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={showAllProjects ? "Show fewer projects" : "Show all projects"}
                onPress={onToggleShowAll}
                style={{
                  paddingHorizontal: 10,
                  paddingVertical: 6,
                  borderRadius: 999,
                  borderWidth: 1,
                  borderColor: colors.border,
                  backgroundColor: colors.surface1,
                }}
              >
                <Text style={{ fontSize: xs, fontWeight: "600", color: colors.accent }}>
                  {showAllProjects ? "Show less" : `Show all (${availableProjects.length})`}
                </Text>
              </Pressable>
            )}
          </>
        )}
      </View>
    </View>
  );
}

function RouteVerdictCard({
  theme,
  verdictTone,
  verdictLine,
  provisionBadge,
  plan,
  showWhy,
  nameFor,
  onToggleWhy,
}: {
  theme: Theme;
  verdictTone: "neutral" | "success" | "accent" | "danger";
  verdictLine: string;
  provisionBadge?: string;
  plan: RoutePlanOutput | undefined;
  showWhy: boolean;
  nameFor: (id: string) => string;
  onToggleWhy: () => void;
}) {
  if (!verdictLine) return null;
  const { colors, fontSize } = theme;
  const xs = Math.max(10, (fontSize?.sm ?? 12) - 1);
  const toneHex = verdictTone === "neutral" ? colors.border : toneColor(theme, verdictTone);
  const textHex = verdictTone === "neutral" ? colors.foregroundMuted : toneColor(theme, verdictTone);
  return (
    <View style={{ borderWidth: 1, borderColor: toneHex, borderRadius: 10, paddingHorizontal: 10, paddingVertical: 8, backgroundColor: colors.surface0, gap: 6 }}>
      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
        <View style={{ flex: 1, gap: 3 }}>
          <Text numberOfLines={2} style={{ color: textHex, fontSize: xs, fontWeight: "600" }}>
            {verdictLine}
          </Text>
          {provisionBadge && (
            <Text style={{ color: colors.accent, fontSize: xs, fontWeight: "700" }}>
              {provisionBadge}
            </Text>
          )}
        </View>
        {plan && plan.candidates.length > 0 && (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={showWhy ? "Hide route explanation" : "Show route explanation"}
            accessibilityState={{ expanded: showWhy }}
            onPress={onToggleWhy}
            style={{ paddingHorizontal: 6, paddingVertical: 2 }}
          >
            <Text style={{ color: colors.accent, fontSize: xs, fontWeight: "700" }}>{showWhy ? "Hide" : "Why?"}</Text>
          </Pressable>
        )}
      </View>
      {showWhy && plan && (
        <View style={{ borderTopWidth: 1, borderColor: colors.border, paddingTop: 6, gap: 5 }}>
          {plan.candidates.map(c => {
            const isWinner = plan.action === "dispatch" && plan.selectedServerId === c.serverId;
            const loadText = c.activeCount !== undefined ? `${c.activeCount}/${c.maxConcurrent}` : "load:?";
            return (
              <View key={c.serverId} style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 6 }}>
                <Text numberOfLines={1} style={{ color: isWinner ? colors.foreground : colors.foregroundMuted, fontSize: xs, fontWeight: isWinner ? "700" : "500", flexShrink: 1 }}>
                  {isWinner ? "★ " : ""}{nameFor(c.serverId)} · {c.effectiveRole}{c.effectiveOs ? ` · ${c.effectiveOs}` : ""} · {loadText}
                </Text>
                <Text numberOfLines={1} style={{ fontFamily: "monospace", fontSize: xs, color: c.eligible ? colors.statusSuccess : colors.statusDanger, flexShrink: 1 }}>
                  {c.eligible ? (isWinner ? "selected" : "eligible") : c.disqualifications.join(", ")}
                </Text>
              </View>
            );
          })}
        </View>
      )}
    </View>
  );
}

function WorkspaceModeToggle({
  theme,
  workspaceMode,
  onSelect,
}: {
  theme: Theme;
  workspaceMode: WorkspaceMode;
  onSelect: (mode: WorkspaceMode) => void;
}) {
  const { colors, fontSize } = theme;
  const xs = Math.max(10, (fontSize?.sm ?? 12) - 1);
  const options: { value: WorkspaceMode; label: string }[] = [
    { value: "project", label: "Project" },
    { value: "ephemeral", label: "Ephemeral (no project)" },
  ];
  return (
    <View style={{ gap: 6 }}>
      <Text style={{ color: colors.foregroundMuted, fontSize: xs, fontWeight: "600" }}>Workspace mode</Text>
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
        {options.map(opt => {
          const active = workspaceMode === opt.value;
          return (
            <Pressable
              key={opt.value}
              accessibilityRole="button"
              accessibilityLabel={`Workspace mode ${opt.label}`}
              accessibilityState={{ selected: active }}
              onPress={() => onSelect(opt.value)}
              style={{
                paddingHorizontal: 10,
                paddingVertical: 6,
                borderRadius: 8,
                borderWidth: 1,
                borderColor: active ? colors.accent : colors.border,
                backgroundColor: active ? colors.surface2 : colors.surface0,
              }}
            >
              <Text style={{ fontSize: xs, fontWeight: "600", color: active ? colors.accent : colors.foreground }}>
                {opt.label}
              </Text>
            </Pressable>
          );
        })}
      </View>
    </View>
  );
}

function RepoProvisionPicker({
  theme,
  provisionRepo,
  registerAsProject,
  onSelectMode,
  onToggleRegister,
}: {
  theme: Theme;
  provisionRepo: RepoProvisionMode;
  registerAsProject: boolean;
  onSelectMode: (mode: RepoProvisionMode) => void;
  onToggleRegister: () => void;
}) {
  const { colors, fontSize } = theme;
  const xs = Math.max(10, (fontSize?.sm ?? 12) - 1);
  const options: { value: RepoProvisionMode; label: string }[] = [
    { value: "never", label: "Off" },
    { value: "bundle", label: "Bundle (E2EE)" },
    { value: "clone", label: "Clone" },
    { value: "auto", label: "Auto" },
  ];
  return (
    <View style={{ gap: 6 }}>
      <Text style={{ color: colors.foregroundMuted, fontSize: xs, fontWeight: "600" }}>Provision missing repo</Text>
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
        {options.map(opt => {
          const active = provisionRepo === opt.value;
          return (
            <Pressable
              key={opt.value}
              accessibilityRole="button"
              accessibilityLabel={`Provision repo ${opt.label}`}
              accessibilityState={{ selected: active }}
              onPress={() => onSelectMode(opt.value)}
              style={{
                paddingHorizontal: 9,
                paddingVertical: 5,
                borderRadius: 8,
                borderWidth: 1,
                borderColor: active ? colors.accent : colors.border,
                backgroundColor: active ? colors.surface2 : colors.surface0,
              }}
            >
              <Text style={{ fontSize: xs, fontWeight: "600", color: active ? colors.accent : colors.foreground }}>
                {opt.label}
              </Text>
            </Pressable>
          );
        })}
      </View>
      {provisionRepo !== "never" && (
        <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
          <Text style={{ color: colors.foregroundMuted, fontSize: xs, flex: 1 }}>
            Register as permanent project (default uses isolated managed directory)
          </Text>
          <Pressable
            accessibilityRole="switch"
            accessibilityLabel="Register as permanent project"
            accessibilityState={{ checked: registerAsProject }}
            onPress={onToggleRegister}
            style={{
              paddingHorizontal: 9,
              paddingVertical: 4,
              borderRadius: 999,
              borderWidth: 1,
              borderColor: registerAsProject ? colors.accent : colors.border,
              backgroundColor: registerAsProject ? colors.surface2 : colors.surface0,
            }}
          >
            <Text style={{ fontSize: xs, fontWeight: "700", color: registerAsProject ? colors.accent : colors.foregroundMuted }}>
              {registerAsProject ? "On" : "Off"}
            </Text>
          </Pressable>
        </View>
      )}
    </View>
  );
}

function useRoutePlanPreview(
  open: boolean,
  workspaceMode: WorkspaceMode,
  provisionRepo: RepoProvisionMode,
  registerAsProject: boolean,
  projectRef: string,
  isRecommend: boolean,
  explicitHostId: string,
  planRouteCall: (input: {
    workspaceMode?: WorkspaceMode;
    project?: string;
    targetServerId?: string;
    provisionRepo?: RepoProvisionMode;
    provisionOptions?: { registerAsProject?: boolean };
  }) => Promise<RoutePlanOutput>,
) {
  const planRouteRef = useRef(planRouteCall);
  useEffect(() => { planRouteRef.current = planRouteCall; });
  const [planState, setPlanState] = useState<{ key: string; result?: RoutePlanOutput; error?: string }>({ key: "" });
  const isEphemeral = workspaceMode === "ephemeral";
  const effectiveProv = isEphemeral ? "never" : provisionRepo;
  const ready = open && (isEphemeral || Boolean(projectRef));
  const requestKey = ready
    ? `${workspaceMode}\0${effectiveProv}\0${registerAsProject ? "1" : "0"}\0${isRecommend ? "auto" : explicitHostId}\0${isEphemeral ? "" : projectRef}`
    : "";

  useEffect(() => {
    if (!requestKey) return;
    let cancelled = false;
    void planRouteRef.current({
      ...(isEphemeral ? { workspaceMode: "ephemeral" } : { project: projectRef }),
      ...(!isRecommend && explicitHostId ? { targetServerId: explicitHostId } : {}),
      ...(effectiveProv !== "never" ? { provisionRepo: effectiveProv } : {}),
      ...(effectiveProv !== "never" && registerAsProject ? { provisionOptions: { registerAsProject: true } } : {}),
    })
      .then(result => {
        if (!cancelled) setPlanState({ key: requestKey, result });
      })
      .catch(() => {
        if (!cancelled) setPlanState({ key: requestKey, error: "Route preview unavailable." });
      });
    return () => { cancelled = true; };
  }, [requestKey, isEphemeral, effectiveProv, registerAsProject, projectRef, isRecommend, explicitHostId]);

  const currentMatch = Boolean(requestKey) && planState.key === requestKey;
  return {
    planLoading: Boolean(requestKey) && !currentMatch,
    plan: currentMatch ? planState.result : undefined,
    planError: currentMatch ? planState.error : undefined,
  };
}

function deriveDispatchViewState(params: {
  isRecommend: boolean;
  isEphemeral: boolean;
  provisionRepo: RepoProvisionMode;
  explicitHostId: string;
  projectRef: string;
  prompt: string;
  submitting: boolean;
  planLoading: boolean;
  planError: string | undefined;
  plan: RoutePlanOutput | undefined;
  nameFor: (id: string) => string;
}) {
  const { isRecommend, isEphemeral, provisionRepo, explicitHostId, projectRef, prompt, submitting, planLoading, planError, plan, nameFor } = params;
  const recommendedId = plan?.action === "dispatch" ? plan.selectedServerId : "";
  const effectiveHostId = isRecommend ? recommendedId : explicitHostId;
  const planBlocked = planLoading || Boolean(planError) || plan?.action !== "dispatch";
  const submitDisabled = submitting || !effectiveHostId || (!isEphemeral && !projectRef) || !prompt.trim() || planBlocked;
  const idleLabel = effectiveHostId ? `Dispatch to ${nameFor(effectiveHostId)}` : "Dispatch";
  return {
    effectiveHostId,
    submitDisabled,
    buttonLabel: submitting ? "Dispatching…" : idleLabel,
    ...formatPlanVerdict(planLoading, planError, plan, isRecommend, isEphemeral ? "never" : provisionRepo, nameFor),
  };
}

function DispatchFooter({
  theme,
  resultMsg,
  submitDisabled,
  buttonLabel,
  onSubmit,
  onClose,
}: {
  theme: Theme;
  resultMsg: { ok: boolean; text: string } | null;
  submitDisabled: boolean;
  buttonLabel: string;
  onSubmit: () => void;
  onClose: () => void;
}) {
  const { colors, fontSize } = theme;
  const sm = fontSize?.sm ?? 12;
  const xs = Math.max(10, sm - 1);
  return (
    <>
      <Text style={{ color: colors.foregroundMuted, fontSize: xs }}>
        Safe defaults: first ready provider & model, auto-generated idempotencyKey. host-level-guardrail is not hard isolation against Paseo workspace.write.
      </Text>
      {resultMsg && (
        <Text style={{ fontSize: xs, fontWeight: "600", color: toneColor(theme, resultMsg.ok ? "success" : "danger") }}>
          {resultMsg.text}
        </Text>
      )}
      <View style={{ flexDirection: "row", gap: 8 }}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Send dispatch"
          disabled={submitDisabled}
          onPress={onSubmit}
          style={{ minHeight: 40, paddingHorizontal: 16, borderRadius: 9, justifyContent: "center", backgroundColor: colors.accent, opacity: submitDisabled ? 0.45 : 1 }}
        >
          <Text style={{ color: colors.accentForeground ?? colors.surface0, fontSize: sm, fontWeight: "700" }}>
            {buttonLabel}
          </Text>
        </Pressable>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Cancel dispatch"
          onPress={onClose}
          style={{ minHeight: 40, paddingHorizontal: 14, borderRadius: 9, justifyContent: "center", backgroundColor: colors.surface2, borderWidth: 1, borderColor: colors.border }}
        >
          <Text style={{ color: colors.foreground, fontSize: sm, fontWeight: "600" }}>Close</Text>
        </Pressable>
      </View>
    </>
  );
}

export function QuickDispatchModal({
  open,
  onOpenChange,
  theme,
  nodes,
  projects,
  initialServerId,
  initialProject,
  nameFor,
  onDispatched,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  theme: Theme;
  nodes: readonly PaseoNodeEntry[];
  projects: readonly DiscoveredHostProject[];
  initialServerId?: string;
  initialProject?: string;
  nameFor: (id: string) => string;
  onDispatched: (serverId: string) => void;
}) {
  const dispatch = useRpc(dispatchRpc);
  const planRouteCall = useRpc(planRouteRpc);
  const [workspaceMode, setWorkspaceMode] = useState<WorkspaceMode>("project");
  const [provisionRepo, setProvisionRepo] = useState<RepoProvisionMode>("never");
  const [registerAsProject, setRegisterAsProject] = useState(false);
  const [selectedHost, setSelectedHost] = useState(initialServerId ?? "recommend");
  const [selectedProject, setSelectedProject] = useState(initialProject ?? "");
  const [showAllProjects, setShowAllProjects] = useState(false);
  const [prompt, setPrompt] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [pendingAttempt, setPendingAttempt] = useState<{ signature: string; idempotencyKey: string } | null>(null);
  const [resultMsg, setResultMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [showWhy, setShowWhy] = useState(false);

  const isEphemeral = workspaceMode === "ephemeral";
  const effectiveProvision: RepoProvisionMode = isEphemeral ? "never" : provisionRepo;
  const selection = resolveQuickDispatchSelection({
    nodes,
    projects,
    selectedHost,
    selectedProject,
    initialProject,
    allowProvision: effectiveProvision !== "never",
  });
  const { isRecommend, useFleetProjects, explicitHostId, projectRef } = selection;
  const preview = useRoutePlanPreview(open, workspaceMode, effectiveProvision, registerAsProject, projectRef, isRecommend, explicitHostId, planRouteCall);
  const vm = deriveDispatchViewState({ isRecommend, isEphemeral, provisionRepo: effectiveProvision, explicitHostId, projectRef, prompt, submitting, ...preview, nameFor });
  const { colors, fontSize } = theme;
  const sm = fontSize?.sm ?? 12;
  const xs = Math.max(10, sm - 1);

  async function submit() {
    if (vm.submitDisabled) return;
    setSubmitting(true);
    setResultMsg(null);
    const trimmedPrompt = prompt.trim();
    const targetServerId = isRecommend ? "auto" : vm.effectiveHostId;
    const signature = JSON.stringify([workspaceMode, effectiveProvision, registerAsProject, targetServerId, isEphemeral ? "" : projectRef, trimmedPrompt]);
    const idempotencyKey = pendingAttempt?.signature === signature ? pendingAttempt.idempotencyKey : makeUiIdempotencyKey();
    setPendingAttempt({ signature, idempotencyKey });
    try {
      const res = await dispatch({
        targetServerId,
        ...(isEphemeral ? { workspaceMode: "ephemeral" } : { project: projectRef }),
        ...(effectiveProvision !== "never" ? { provisionRepo: effectiveProvision } : {}),
        ...(effectiveProvision !== "never" && registerAsProject ? { provisionOptions: { registerAsProject: true } } : {}),
        prompt: trimmedPrompt,
        idempotencyKey,
      });
      if (res.ok) {
        setResultMsg({ ok: true, text: `Dispatched to ${nameFor(res.receipt.targetServerId)} (${res.receipt.idempotencyKey}) · ${res.receipt.status}` });
        setPrompt("");
        setPendingAttempt(null);
        onDispatched(res.receipt.targetServerId);
      } else {
        if (res.errorCode === "DISPATCH_CONFLICT") setPendingAttempt(null);
        setResultMsg({ ok: false, text: `${res.errorCode}: ${res.reason}` });
      }
    } catch {
      setResultMsg({ ok: false, text: "Dispatch failed — verify the host is online and retry." });
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <Modal title="Quick Dispatch" open={open} onOpenChange={onOpenChange}>
      <Modal.Content>
        <View style={{ gap: 12 }}>
          <WorkspaceModeToggle
            theme={theme}
            workspaceMode={workspaceMode}
            onSelect={mode => { setWorkspaceMode(mode); setResultMsg(null); }}
          />
          <TargetMachinePicker
            theme={theme}
            readyNodes={selection.readyNodes}
            isRecommend={isRecommend}
            explicitHostId={explicitHostId}
            nameFor={nameFor}
            onSelect={hostId => { setSelectedHost(hostId); setResultMsg(null); }}
          />
          {isEphemeral ? (
            <Text style={{ color: colors.foregroundMuted, fontSize: xs }}>
              Runs in an isolated Paseo managed directory (no project registered).
            </Text>
          ) : (
            <>
              <ProjectChipsPicker
                theme={theme}
                isRecommend={useFleetProjects}
                availableProjects={selection.availableProjects}
                selectedProjectItem={selection.selectedProjectItem}
                showAllProjects={showAllProjects}
                projectLabel={selection.projectLabel}
                onSelectProject={setSelectedProject}
                onToggleShowAll={() => setShowAllProjects(!showAllProjects)}
              />
              <RepoProvisionPicker
                theme={theme}
                provisionRepo={provisionRepo}
                registerAsProject={registerAsProject}
                onSelectMode={mode => { setProvisionRepo(mode); setResultMsg(null); }}
                onToggleRegister={() => setRegisterAsProject(!registerAsProject)}
              />
            </>
          )}
          <RouteVerdictCard
            theme={theme}
            verdictTone={vm.verdictTone}
            verdictLine={vm.verdictLine}
            provisionBadge={vm.provisionBadge}
            plan={preview.plan}
            showWhy={showWhy}
            nameFor={nameFor}
            onToggleWhy={() => setShowWhy(!showWhy)}
          />
          <View style={{ gap: 6 }}>
            <Text style={{ color: colors.foregroundMuted, fontSize: xs, fontWeight: "600" }}>Task prompt</Text>
            <TextInput
              accessibilityLabel="Task prompt"
              multiline
              placeholder="Describe what the agent should do…"
              placeholderTextColor={colors.foregroundMuted}
              value={prompt}
              onChangeText={setPrompt}
              style={{ minHeight: 84, color: colors.foreground, fontSize: sm, padding: 10, backgroundColor: colors.surface0, borderRadius: 10, borderWidth: 1, borderColor: colors.border }}
            />
          </View>
          <DispatchFooter
            theme={theme}
            resultMsg={resultMsg}
            submitDisabled={vm.submitDisabled}
            buttonLabel={vm.buttonLabel}
            onSubmit={() => void submit()}
            onClose={() => onOpenChange(false)}
          />
        </View>
      </Modal.Content>
    </Modal>
  );
}

type NewProjectMode = "existing" | "new" | "clone";

function buildNewProjectCommand(
  mode: NewProjectMode,
  effectiveExisting: string,
  effectiveNewPath: string,
  repoSpec: string,
  os: string | undefined,
): string {
  if (mode === "existing") return `paseo project create "${effectiveExisting}"`;
  if (mode === "new") {
    const mkdir = os?.toLowerCase() === "win32" ? "mkdir" : "mkdir -p";
    return `${mkdir} "${effectiveNewPath}" && paseo project create "${effectiveNewPath}"`;
  }
  return `paseo clone ${repoSpec.trim() || "owner/repo"}`;
}

function NewProjectModeInputs({
  theme,
  mode,
  examplePath,
  existingPath,
  parentPath,
  folderName,
  repoSpec,
  onExistingPathChange,
  onParentPathChange,
  onFolderNameChange,
  onRepoSpecChange,
}: {
  theme: Theme;
  mode: NewProjectMode;
  examplePath: string;
  existingPath: string;
  parentPath: string;
  folderName: string;
  repoSpec: string;
  onExistingPathChange: (v: string) => void;
  onParentPathChange: (v: string) => void;
  onFolderNameChange: (v: string) => void;
  onRepoSpecChange: (v: string) => void;
}) {
  const { colors, fontSize } = theme;
  const sm = fontSize?.sm ?? 12;
  const xs = Math.max(10, sm - 1);
  const inputStyle = { color: colors.foreground, fontSize: sm, padding: 10, borderRadius: 8, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface0 };
  if (mode === "existing") {
    return (
      <View style={{ gap: 4 }}>
        <Text style={{ color: colors.foregroundMuted, fontSize: xs }}>Folder path</Text>
        <TextInput accessibilityLabel="Existing folder path" placeholder={examplePath} placeholderTextColor={colors.foregroundMuted} value={existingPath} onChangeText={onExistingPathChange} style={inputStyle} />
      </View>
    );
  }
  if (mode === "new") {
    return (
      <View style={{ gap: 8 }}>
        <View style={{ gap: 4 }}>
          <Text style={{ color: colors.foregroundMuted, fontSize: xs }}>Parent directory</Text>
          <TextInput accessibilityLabel="Parent directory" placeholder={parentDirFromExample(examplePath)} placeholderTextColor={colors.foregroundMuted} value={parentPath} onChangeText={onParentPathChange} style={inputStyle} />
        </View>
        <View style={{ gap: 4 }}>
          <Text style={{ color: colors.foregroundMuted, fontSize: xs }}>Project name</Text>
          <TextInput accessibilityLabel="Project folder name" placeholder="demo" placeholderTextColor={colors.foregroundMuted} value={folderName} onChangeText={onFolderNameChange} style={inputStyle} />
        </View>
      </View>
    );
  }
  return (
    <View style={{ gap: 4 }}>
      <Text style={{ color: colors.foregroundMuted, fontSize: xs }}>Git repository</Text>
      <TextInput accessibilityLabel="Git repository" placeholder="owner/repo" placeholderTextColor={colors.foregroundMuted} value={repoSpec} onChangeText={onRepoSpecChange} style={inputStyle} />
    </View>
  );
}

export function NewProjectModal({
  open,
  onOpenChange,
  theme,
  nodes,
  projects,
  initialServerId,
  nameFor,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  theme: Theme;
  nodes: readonly PaseoNodeEntry[];
  projects: readonly DiscoveredHostProject[];
  initialServerId?: string;
  nameFor: (id: string) => string;
}) {
  const selectable = nodes.filter(n => n.serverId);
  const [mode, setMode] = useState<NewProjectMode>("existing");
  const [hostId, setHostId] = useState(initialServerId ?? selectable[0]?.serverId ?? "");
  const activeNode = selectable.find(n => n.serverId === hostId) ?? selectable[0];
  const hostProjects = projects.filter(p => p.serverId === activeNode?.serverId);
  const examplePath = exampleRootForHost(activeNode, hostProjects);
  const [existingPath, setExistingPath] = useState("");
  const [parentPath, setParentPath] = useState("");
  const [folderName, setFolderName] = useState("demo");
  const [repoSpec, setRepoSpec] = useState("owner/repo");
  const [copied, setCopied] = useState(false);

  const effectiveExisting = existingPath.trim() || examplePath;
  const effectiveParent = parentPath.trim() || parentDirFromExample(examplePath);
  const effectiveNewPath = joinExample(effectiveParent, folderName);
  const command = buildNewProjectCommand(mode, effectiveExisting, effectiveNewPath, repoSpec, activeNode?.capabilities?.os);
  const hostHeading = activeNode?.serverId ? nameFor(activeNode.serverId).toUpperCase() : "TARGET HOST";

  const { colors, fontSize } = theme;
  const xs = Math.max(10, (fontSize?.sm ?? 12) - 1);

  async function copyCmd() {
    try {
      await copyText(command);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      // Clipboard unavailable; command text remains selectable.
    }
  }

  return (
    <Modal title="New project" open={open} onOpenChange={onOpenChange}>
      <Modal.Content>
        <View style={{ gap: 12 }}>
          <View style={{ flexDirection: "row", gap: 4, borderBottomWidth: 1, borderColor: colors.border, paddingBottom: 6 }}>
            {([
              ["existing", "Existing folder"],
              ["new", "New folder"],
              ["clone", "Clone Git"],
            ] as const).map(([id, label]) => {
              const active = mode === id;
              return (
                <Pressable
                  key={id}
                  accessibilityRole="tab"
                  accessibilityLabel={`New project mode ${label}`}
                  accessibilityState={{ selected: active }}
                  onPress={() => setMode(id)}
                  style={{ paddingHorizontal: 10, paddingVertical: 6, borderRadius: 7, backgroundColor: active ? colors.surface2 : "transparent" }}
                >
                  <Text style={{ fontSize: xs, fontWeight: active ? "700" : "500", color: active ? colors.foreground : colors.foregroundMuted }}>
                    {label}
                  </Text>
                </Pressable>
              );
            })}
          </View>

          <View style={{ gap: 6 }}>
            <Text style={{ color: colors.foregroundMuted, fontSize: xs, fontWeight: "600" }}>Target host</Text>
            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
              {selectable.map(n => {
                const active = n.serverId === activeNode?.serverId;
                return (
                  <Pressable
                    key={n.serverId}
                    accessibilityRole="button"
                    accessibilityLabel={`New project host ${nameFor(n.serverId!)}`}
                    accessibilityState={{ selected: active }}
                    onPress={() => { setHostId(n.serverId!); setExistingPath(""); setParentPath(""); }}
                    style={{
                      paddingHorizontal: 10,
                      paddingVertical: 6,
                      borderRadius: 8,
                      borderWidth: 1,
                      borderColor: active ? colors.accent : colors.border,
                      backgroundColor: active ? colors.surface2 : colors.surface0,
                    }}
                  >
                    <Text style={{ fontSize: xs, fontWeight: "600", color: active ? colors.accent : colors.foreground }}>
                      {nameFor(n.serverId!)}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
          </View>

          <NewProjectModeInputs
            theme={theme}
            mode={mode}
            examplePath={examplePath}
            existingPath={existingPath}
            parentPath={parentPath}
            folderName={folderName}
            repoSpec={repoSpec}
            onExistingPathChange={setExistingPath}
            onParentPathChange={setParentPath}
            onFolderNameChange={setFolderName}
            onRepoSpecChange={setRepoSpec}
          />

          <View style={{ gap: 4 }}>
            <Text style={{ color: colors.foregroundMuted, fontSize: xs, fontWeight: "700", letterSpacing: 0.5 }}>
              RUN ON {hostHeading}
            </Text>
            <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8, backgroundColor: colors.surface0, borderWidth: 1, borderColor: colors.border, borderRadius: 8, padding: 10 }}>
              <Text selectable style={{ fontFamily: "monospace", fontSize: xs, color: colors.foreground, flexShrink: 1 }}>
                {command}
              </Text>
              <Pressable accessibilityRole="button" accessibilityLabel="Copy project command" onPress={() => void copyCmd()}>
                <Text style={{ fontSize: xs, color: colors.accent, fontWeight: "700" }}>{copied ? "Copied" : "Copy"}</Text>
              </Pressable>
            </View>
          </View>

          <Text style={{ color: colors.foregroundMuted, fontSize: xs }}>
            PaseoApi.projects exposes list() / subscribe() only. Copy and run this command on the target host; the project appears automatically once registered.
          </Text>
        </View>
      </Modal.Content>
    </Modal>
  );
}
