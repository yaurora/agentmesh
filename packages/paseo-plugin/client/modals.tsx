import { useEffect, useState } from "react";
import { Icon, Modal, TextInput, copyText } from "@getpaseo/plugin/client/ui";
import { useRpc } from "@getpaseo/plugin/client";
import { Pressable, Text, View } from "react-native";
import type { PaseoHostIssue, PaseoMeshTopology, PaseoNodeEntry } from "../shared/paseo-nodes";
import { dispatchRpc, type DiscoveredHostProject } from "../shared/repos";
import { planRouteRpc, type RoutePlanOutput } from "../shared/routing";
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
  const readyNodes = nodes.filter(n =>
    n.serverId && n.status === "online" && n.enabled &&
    (n.linkKind === "self" || n.linkKind === "daemon-linked") &&
    n.capabilities && !n.capabilities.error && n.capabilities.providers.some(p => p.ready));
  const [selectedHost, setSelectedHost] = useState(initialServerId ?? "recommend");
  const isRecommend = selectedHost === "recommend";
  const explicitHostId = !isRecommend && readyNodes.some(n => n.serverId === selectedHost)
    ? selectedHost
    : (!isRecommend ? (readyNodes[0]?.serverId ?? "") : "");
  const readyIds = new Set(readyNodes.map(n => n.serverId!));
  const availableProjects = isRecommend
    ? Array.from(
        new Map(
          projects
            .filter(p => !p.blocked && readyIds.has(p.serverId))
            .map(p => [p.name, p]),
        ).values(),
      ).sort((a, b) => a.name.localeCompare(b.name))
    : projects.filter(p => p.serverId === explicitHostId && !p.blocked);
  const [selectedProject, setSelectedProject] = useState(initialProject ?? "");
  const [showAllProjects, setShowAllProjects] = useState(false);
  const nameCounts = new Map<string, number>();
  for (const p of availableProjects) {
    const key = p.name.toLowerCase();
    nameCounts.set(key, (nameCounts.get(key) ?? 0) + 1);
  }
  const projectLabel = (p: DiscoveredHostProject) => {
    if (!isRecommend && (nameCounts.get(p.name.toLowerCase()) ?? 0) > 1) {
      const parent = parentFolderName(p.rootPath);
      if (parent) return `${p.name} (${parent})`;
    }
    return p.name;
  };
  const selectedProjectItem = isRecommend
    ? availableProjects.find(p => p.name === selectedProject)
      ?? (initialProject ? availableProjects.find(p => p.name === initialProject) : undefined)
      ?? availableProjects[0]
    : availableProjects.find(p => p.projectId === selectedProject || p.name === selectedProject)
      ?? (initialProject ? availableProjects.find(p => p.projectId === initialProject || p.name === initialProject) : undefined)
      ?? availableProjects[0];
  const projectRef = selectedProjectItem
    ? (isRecommend ? selectedProjectItem.name : selectedProjectItem.projectId)
    : "";
  const visibleProjects = showAllProjects ? availableProjects : availableProjects.slice(0, 12);
  const [prompt, setPrompt] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [pendingAttempt, setPendingAttempt] = useState<{ signature: string; idempotencyKey: string } | null>(null);
  const [resultMsg, setResultMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [planState, setPlanState] = useState<{ loading: boolean; result?: RoutePlanOutput; error?: string }>({ loading: false });
  const [showWhy, setShowWhy] = useState(false);

  useEffect(() => {
    if (!open || !projectRef) {
      setPlanState({ loading: false });
      return;
    }
    let cancelled = false;
    setPlanState(cur => ({ ...cur, loading: true, error: undefined }));
    void planRouteCall({
      project: projectRef,
      ...(!isRecommend && explicitHostId ? { targetServerId: explicitHostId } : {}),
    })
      .then(result => {
        if (!cancelled) setPlanState({ loading: false, result });
      })
      .catch(() => {
        if (!cancelled) setPlanState({ loading: false, error: "Route preview unavailable." });
      });
    return () => { cancelled = true; };
  }, [open, projectRef, isRecommend, explicitHostId]);

  const effectiveHostId = isRecommend
    ? (planState.result?.action === "dispatch" ? planState.result.selectedServerId : "")
    : explicitHostId;
  const planBlocked = planState.loading || Boolean(planState.error) || planState.result?.action !== "dispatch";
  const submitDisabled = submitting || !effectiveHostId || !projectRef || !prompt.trim() || planBlocked;

  const { colors, fontSize } = theme;
  const sm = fontSize?.sm ?? 12;
  const xs = Math.max(10, sm - 1);

  async function submit() {
    if (submitDisabled) return;
    setSubmitting(true);
    setResultMsg(null);
    const trimmedPrompt = prompt.trim();
    const targetServerId = isRecommend ? "auto" : effectiveHostId;
    const signature = JSON.stringify([targetServerId, projectRef, trimmedPrompt]);
    const idempotencyKey = pendingAttempt?.signature === signature
      ? pendingAttempt.idempotencyKey
      : makeUiIdempotencyKey();
    setPendingAttempt({ signature, idempotencyKey });
    try {
      const res = await dispatch({ targetServerId, project: projectRef, prompt: trimmedPrompt, idempotencyKey });
      if (res.ok) {
        const hostLabel = nameFor(res.receipt.targetServerId);
        setResultMsg({ ok: true, text: `Dispatched to ${hostLabel} (${res.receipt.idempotencyKey}) · ${res.receipt.status}` });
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

  const plan = planState.result;
  const verdictTone = !plan
    ? "neutral"
    : plan.action === "dispatch"
      ? "success"
      : plan.action === "stay_in_session"
        ? "accent"
        : "danger";
  const verdictLine = planState.loading
    ? "Planning route…"
    : planState.error
      ? planState.error
      : !plan
        ? ""
        : plan.action === "dispatch"
          ? `${isRecommend ? "Recommended" : "Target"}: ${nameFor(plan.selectedServerId)} · ${plan.matchedRules.join(" · ")}`
          : plan.action === "stay_in_session"
            ? `Stay in session · ${plan.reason}`
            : `Blocked (${plan.reasonCode}) · ${plan.reason}`;

  return (
    <Modal title="Quick Dispatch" open={open} onOpenChange={onOpenChange}>
      <Modal.Content>
        <View style={{ gap: 12 }}>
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
                    onPress={() => { setSelectedHost("recommend"); setResultMsg(null); }}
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
                        onPress={() => { setSelectedHost(n.serverId!); setResultMsg(null); }}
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

          <View style={{ gap: 6 }}>
            <Text style={{ color: colors.foregroundMuted, fontSize: xs, fontWeight: "600" }}>Auto-discovered project</Text>
            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
              {availableProjects.length === 0 ? (
                <Text style={{ color: colors.foregroundMuted, fontSize: sm }}>
                  {isRecommend ? "No unblocked projects across ready hosts." : "No unblocked projects on this host."}
                </Text>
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
                        onPress={() => setSelectedProject(keyValue)}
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
                      onPress={() => setShowAllProjects(!showAllProjects)}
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

          {verdictLine ? (
            <View style={{
              borderWidth: 1,
              borderColor: verdictTone === "neutral" ? colors.border : toneColor(theme, verdictTone),
              borderRadius: 10,
              paddingHorizontal: 10,
              paddingVertical: 8,
              backgroundColor: colors.surface0,
              gap: 6,
            }}>
              <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                <Text numberOfLines={2} style={{ color: verdictTone === "neutral" ? colors.foregroundMuted : toneColor(theme, verdictTone), fontSize: xs, fontWeight: "600", flex: 1 }}>
                  {verdictLine}
                </Text>
                {plan && plan.candidates.length > 0 && (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={showWhy ? "Hide route explanation" : "Show route explanation"}
                    accessibilityState={{ expanded: showWhy }}
                    onPress={() => setShowWhy(!showWhy)}
                    style={{ paddingHorizontal: 6, paddingVertical: 2 }}
                  >
                    <Text style={{ color: colors.accent, fontSize: xs, fontWeight: "700" }}>
                      {showWhy ? "Hide" : "Why?"}
                    </Text>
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
                        <Text numberOfLines={1} style={{
                          fontFamily: "monospace",
                          fontSize: xs,
                          color: c.eligible ? colors.statusSuccess : colors.statusDanger,
                          flexShrink: 1,
                        }}>
                          {c.eligible ? (isWinner ? "selected" : "eligible") : c.disqualifications.join(", ")}
                        </Text>
                      </View>
                    );
                  })}
                </View>
              )}
            </View>
          ) : null}

          <View style={{ gap: 6 }}>
            <Text style={{ color: colors.foregroundMuted, fontSize: xs, fontWeight: "600" }}>Task prompt</Text>
            <TextInput
              accessibilityLabel="Task prompt"
              multiline
              placeholder="Describe what the agent should do…"
              placeholderTextColor={colors.foregroundMuted}
              value={prompt}
              onChangeText={setPrompt}
              style={{
                minHeight: 84,
                color: colors.foreground,
                fontSize: sm,
                padding: 10,
                backgroundColor: colors.surface0,
                borderRadius: 10,
                borderWidth: 1,
                borderColor: colors.border,
              }}
            />
          </View>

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
              onPress={() => void submit()}
              style={{
                minHeight: 40,
                paddingHorizontal: 16,
                borderRadius: 9,
                justifyContent: "center",
                backgroundColor: colors.accent,
                opacity: submitDisabled ? 0.45 : 1,
              }}
            >
              <Text style={{ color: colors.accentForeground ?? colors.surface0, fontSize: sm, fontWeight: "700" }}>
                {submitting
                  ? "Dispatching…"
                  : effectiveHostId
                    ? `Dispatch to ${nameFor(effectiveHostId)}`
                    : "Dispatch"}
              </Text>
            </Pressable>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Cancel dispatch"
              onPress={() => onOpenChange(false)}
              style={{
                minHeight: 40,
                paddingHorizontal: 14,
                borderRadius: 9,
                justifyContent: "center",
                backgroundColor: colors.surface2,
                borderWidth: 1,
                borderColor: colors.border,
              }}
            >
              <Text style={{ color: colors.foreground, fontSize: sm, fontWeight: "600" }}>Close</Text>
            </Pressable>
          </View>
        </View>
      </Modal.Content>
    </Modal>
  );
}

type NewProjectMode = "existing" | "new" | "clone";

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
  const command = mode === "existing"
    ? `paseo project create "${effectiveExisting}"`
    : mode === "new"
      ? activeNode?.capabilities?.os?.toLowerCase() === "win32"
        ? `mkdir "${effectiveNewPath}" && paseo project create "${effectiveNewPath}"`
        : `mkdir -p "${effectiveNewPath}" && paseo project create "${effectiveNewPath}"`
      : `paseo clone ${repoSpec.trim() || "owner/repo"}`;

  const { colors, fontSize } = theme;
  const sm = fontSize?.sm ?? 12;
  const xs = Math.max(10, sm - 1);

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
                  style={{
                    paddingHorizontal: 10,
                    paddingVertical: 6,
                    borderRadius: 7,
                    backgroundColor: active ? colors.surface2 : "transparent",
                  }}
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
                    onPress={() => {
                      setHostId(n.serverId!);
                      setExistingPath("");
                      setParentPath("");
                    }}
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

          {mode === "existing" && (
            <View style={{ gap: 4 }}>
              <Text style={{ color: colors.foregroundMuted, fontSize: xs }}>Folder path</Text>
              <TextInput
                accessibilityLabel="Existing folder path"
                placeholder={examplePath}
                placeholderTextColor={colors.foregroundMuted}
                value={existingPath}
                onChangeText={setExistingPath}
                style={{ color: colors.foreground, fontSize: sm, padding: 10, borderRadius: 8, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface0 }}
              />
            </View>
          )}
          {mode === "new" && (
            <View style={{ gap: 8 }}>
              <View style={{ gap: 4 }}>
                <Text style={{ color: colors.foregroundMuted, fontSize: xs }}>Parent directory</Text>
                <TextInput
                  accessibilityLabel="Parent directory"
                  placeholder={parentDirFromExample(examplePath)}
                  placeholderTextColor={colors.foregroundMuted}
                  value={parentPath}
                  onChangeText={setParentPath}
                  style={{ color: colors.foreground, fontSize: sm, padding: 10, borderRadius: 8, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface0 }}
                />
              </View>
              <View style={{ gap: 4 }}>
                <Text style={{ color: colors.foregroundMuted, fontSize: xs }}>Project name</Text>
                <TextInput
                  accessibilityLabel="Project folder name"
                  placeholder="demo"
                  placeholderTextColor={colors.foregroundMuted}
                  value={folderName}
                  onChangeText={setFolderName}
                  style={{ color: colors.foreground, fontSize: sm, padding: 10, borderRadius: 8, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface0 }}
                />
              </View>
            </View>
          )}
          {mode === "clone" && (
            <View style={{ gap: 4 }}>
              <Text style={{ color: colors.foregroundMuted, fontSize: xs }}>Git repository</Text>
              <TextInput
                accessibilityLabel="Git repository"
                placeholder="owner/repo"
                placeholderTextColor={colors.foregroundMuted}
                value={repoSpec}
                onChangeText={setRepoSpec}
                style={{ color: colors.foreground, fontSize: sm, padding: 10, borderRadius: 8, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface0 }}
              />
            </View>
          )}

          <View style={{ gap: 4 }}>
            <Text style={{ color: colors.foregroundMuted, fontSize: xs, fontWeight: "700", letterSpacing: 0.5 }}>
              RUN ON {activeNode?.serverId ? nameFor(activeNode.serverId).toUpperCase() : "TARGET HOST"}
            </Text>
            <View style={{
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 8,
              backgroundColor: colors.surface0,
              borderWidth: 1,
              borderColor: colors.border,
              borderRadius: 8,
              padding: 10,
            }}>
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
