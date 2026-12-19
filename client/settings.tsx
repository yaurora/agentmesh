import { useState } from "react";
import { Text, View } from "react-native";
import { usePaseo, useRpc, useSettings, useSubscription, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import {
  ScrollView, SettingsAction, SettingsCard, SettingsInput, SettingsRow, SettingsSection,
  SettingsSelect, SettingsSwitch, copyText, useToast,
} from "@getpaseo/plugin/client/ui";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  DEFAULT_ALLOWED_VERIFICATION_BINARIES, configRpc, doctorRpc, repairNodeRpc, isAllowedVerificationBinaryName,
  meshSettings, pluginUpdateRpc, rolesRpc, type MeshSettings,
} from "../shared/settings";
import { anchorIdentityRpc } from "../shared/anchor";
import { events } from "../shared/events";
import { peersRpc } from "../shared/discovery";
import { CoordinationRules, MultiChoice, RecoveryRules, options, withSaved, type Option } from "./choices";

type SettingsProps = PluginSurfaceProps & { showDiagnostics?: boolean };

export function MeshSettingsScreen(props: SettingsProps) {
  return <Editor key={props.host.id} {...props} />;
}

function revisionLabel(revision: string | null) {
  if (!revision) return "Unknown";
  if (revision === "current") return "No newer revision offered";
  return revision.slice(0, 12) + (revision.endsWith("-dirty") ? " (modified)" : "");
}

function PluginUpdates() {
  const check = useRpc(pluginUpdateRpc);
  const [checking, setChecking] = useState(false);
  const [result, setResult] = useState<Awaited<ReturnType<typeof check>> | null>();
  const git = result?.git;
  const running = result?.running;
  return <SettingsCard>
    <SettingsAction label="Agent Mesh updates"
      hint="Check this host’s GitHub installation. Review and approve updates in Settings → Plugins."
      actionLabel={checking ? "Checking…" : "Check for updates"} disabled={checking}
      onPress={async () => {
        setChecking(true);
        setResult(undefined);
        try { setResult(await check({})); }
        catch { setResult(null); }
        finally { setChecking(false); }
      }} />
    {result !== undefined && <>
      {(!git?.offered || !running) && <SettingsRow label="Update status unknown"
        hint="Reconnect to this host and check its Git source in Settings → Plugins." />}
      {git && <>
        <SettingsRow label="Installed Git revision" hint={revisionLabel(git.installed)} />
        <SettingsRow label="Offered at last check" hint={revisionLabel(git.offered)} />
      </>}
      <SettingsRow label="Running build" hint={running
        ? `v${running.version} · source ${revisionLabel(running.revision)}`
        : "Unknown"} />
    </>}
  </SettingsCard>;
}

export function Diagnostics({ hostId }: { hostId: string }) {
  const repair = useRpc(repairNodeRpc);
  const queries = useQueryClient();
  const [starting, setStarting] = useState(false);
  const recovery = useQuery({
    queryKey: ["agentmesh", hostId, "repair-node"], gcTime: 0, retry: false,
    queryFn: () => repair({ action: "status" }),
    refetchInterval: query => {
      const state = query.state.data?.state;
      return state === "repairing" || state === "waiting" ? 2000 : false;
    },
  });
  const state = recovery.isError ? undefined : recovery.data?.state;
  const missingToken = state === "missing-token";
  const busy = starting || state === "repairing" || state === "waiting";
  const doctor = useRpc(doctorRpc);
  const [checks, showChecks] = useState<{ check: string; ok: boolean; detail: string; optional?: true }[]>([]);
  const [checking, setChecking] = useState(false);
  const toast = useToast();
  return <SettingsCard>
    {(missingToken || state === "available" || state === "failed") && <SettingsAction
      label={missingToken ? "Missing local bridge token" : "Restore the original network"}
      hint={missingToken
        ? "Create a token on this Mac and retry discovery with the saved node. Your identity and project access stay the same."
        : "Verify this Mac’s local hub, renew this node’s credential and save the new address. Your identity and access stay the same."}
      actionLabel={missingToken ? "Restore bridge token" : "Repair connection"} disabled={starting || checking}
      onPress={async () => {
        setStarting(true);
        showChecks([]);
        try {
          if (missingToken) {
            const result = await repair({ action: "restore-token", confirm: true });
            if (result.state === "token-restored") toast.show("Bridge token restored. Check Machines for connection status.");
            else toast.error("Couldn’t restore the bridge token. Run checks to see the current status.");
            await queries.invalidateQueries({ queryKey: ["agentmesh", hostId, peersRpc.name] });
            await queries.invalidateQueries({ queryKey: ["agentmesh", hostId, "settings", "peers"] });
          } else await repair({ action: "repair", confirm: true });
          await recovery.refetch();
        } catch { toast.error("Couldn’t reach the plugin. Run checks to see the current repair status."); }
        finally { setStarting(false); }
      }} />}
    {state === "failed" && <SettingsRow label="Repair stopped"
      error="Couldn’t verify and renew the original connection. Check that the original local hub is running." />}
    {busy && <SettingsRow label="Repairing connection" hint={missingToken ? "Checking the saved node and restoring the local bridge token…" : state === "waiting"
      ? "Credential renewed. Waiting for the same node to restart and attach to a router."
      : "Verifying the local hub and renewing the existing identity…"} />}
    {state === "unverified" && <SettingsRow label="Connection not verified"
      error="The credential was renewed, but the original node and router could not be verified. Use Run checks to retry verification." />}
    {state === "connected" && <SettingsRow label="Connection restored"
      hint="The original node is online and connected to a router." />}
    <SettingsAction label="Check connection" hint="Check the local node and its network connection."
      actionLabel={checking ? "Checking…" : "Run checks"} disabled={checking || busy}
      onPress={async () => {
        setChecking(true);
        showChecks([]);
        try {
          showChecks((await doctor({})).checks);
          await recovery.refetch();
        }
        catch { toast.error("Couldn’t reach the Agent Mesh plugin on this host. Try again when Paseo reconnects."); }
        finally { setChecking(false); }
      }} />
    {checks.filter(row => row.check !== "Node connection" || (!busy && state !== "connected")).map(row =>
      <SettingsRow key={row.check} label={row.check}
        hint={row.optional ? "Optional · MCP only on this node." : row.ok ? row.detail : undefined}
        error={row.ok || row.optional ? null : row.detail} />)}
  </SettingsCard>;
}

type AnchorConfig = NonNullable<MeshSettings["anchor"]>;

const PUBLIC_KEY_RE = /^[A-Za-z0-9_-]{59}$/;
const ANCHOR_REPO_ID_RE = /^[a-z0-9_-][a-z0-9_.-]*(?:\/[a-z0-9_-][a-z0-9_.-]*)*$/;
const PROJECT_ID_RE = /^[A-Za-z0-9_-]+$/;

function defaultAnchorConfig(): AnchorConfig {
  return {
    enabled: true,
    peerId: null,
    serviceName: "anchor",
    publicKey: null,
    credentialMode: "stock-v04",
    role: "cockpit",
    heartbeatMs: 30_000,
    milestoneIntervalMs: 180_000,
    maxConcurrentAttempts: 2,
    maxConcurrentVerifications: 2,
    allowedVerificationBinaries: [...DEFAULT_ALLOWED_VERIFICATION_BINARIES],
    repoMap: {},
  };
}

const FORBIDDEN_REPO_SEGMENTS = new Set(["__proto__", "constructor", "prototype"]);

function hasForbiddenRepoSegment(value: string): boolean {
  return value.split("/").some(segment => FORBIDDEN_REPO_SEGMENTS.has(segment.toLowerCase()));
}

function isValidAnchorRepoId(value: string): boolean {
  return value.length >= 1 && value.length <= 256 &&
    !hasForbiddenRepoSegment(value) &&
    ANCHOR_REPO_ID_RE.test(value) && !value.includes("..") && !value.endsWith(".git");
}

function AnchorRepoMapEditor({
  repoMap,
  projects,
  disabled,
  onChange,
}: {
  repoMap: Record<string, string>;
  projects: Option[];
  disabled: boolean;
  onChange: (nextMap: Record<string, string>, hasInvalidKey: boolean) => void;
}) {
  const [rows, setRows] = useState(() =>
    Object.entries(repoMap).map(([repoId, projectId], index) => ({ id: index + 1, repoId, projectId })),
  );
  const [nextId, setNextId] = useState(() => Object.keys(repoMap).length + 1);

  const commitRows = (nextRows: Array<{ id: number; repoId: string; projectId: string }>) => {
    setRows(nextRows);
    const seen = new Set<string>();
    let hasInvalidKey = nextRows.length > 256;
    const entries: Array<[string, string]> = [];
    for (const row of nextRows) {
      if (row.repoId && hasForbiddenRepoSegment(row.repoId)) {
        hasInvalidKey = true;
        continue;
      }
      if (row.repoId) {
        if (seen.has(row.repoId)) hasInvalidKey = true;
        seen.add(row.repoId);
      }
      entries.push([row.repoId, row.projectId]);
    }
    const nextMap = Object.fromEntries(entries);
    onChange(nextMap, hasInvalidKey);
  };

  const updateRow = (id: number, patch: Partial<{ repoId: string; projectId: string }>) => {
    commitRows(rows.map(row => (row.id === id ? { ...row, ...patch } : row)));
  };

  const removeRow = (id: number) => {
    commitRows(rows.filter(row => row.id !== id));
  };

  const addRow = () => {
    const id = nextId;
    setNextId(id + 1);
    commitRows([...rows, { id, repoId: "", projectId: "" }]);
  };

  return (
    <View style={{ gap: 8 }}>
      <SettingsRow
        label="Repository map"
        hint="Map each Anchor repository ID to a local Paseo allowedProjectId."
      />
      {rows.map(row => {
        const forbidden = Boolean(row.repoId) && hasForbiddenRepoSegment(row.repoId);
        const duplicate = Boolean(row.repoId) && rows.filter(other => other.repoId === row.repoId).length > 1;
        const repoError = forbidden
          ? "Reserved key name is not allowed."
          : duplicate
            ? "Duplicate repository ID."
            : !isValidAnchorRepoId(row.repoId)
              ? "Use a valid Anchor repository ID (lowercase segments separated by /)."
              : null;
        const projectError = !PROJECT_ID_RE.test(row.projectId)
          ? "Choose or enter a valid project ID."
          : null;
        return (
          <View key={row.id} style={{ gap: 6 }}>
            <SettingsInput
              label="Anchor repository ID"
              initialValue={row.repoId}
              placeholder="org/repo"
              disabled={disabled}
              error={repoError}
              onChangeText={value => updateRow(row.id, { repoId: value.trim() })}
            />
            {projects.length > 0 ? (
              <SettingsSelect
                label="Mapped local project"
                value={row.projectId}
                disabled={disabled}
                options={[{ label: "Choose project", value: "" }, ...withSaved(projects, [row.projectId])]}
                error={projectError}
                onValueChange={projectId => updateRow(row.id, { projectId })}
              />
            ) : (
              <SettingsInput
                label="Mapped local project ID"
                initialValue={row.projectId}
                placeholder="project-id"
                disabled={disabled}
                error={projectError}
                onChangeText={value => updateRow(row.id, { projectId: value.trim() })}
              />
            )}
            <SettingsAction
              label="Repository mapping"
              actionLabel="Remove mapping"
              disabled={disabled}
              onPress={() => removeRow(row.id)}
            />
          </View>
        );
      })}
      <SettingsAction
        label="Add repository mapping"
        actionLabel="Add mapping"
        disabled={disabled || rows.length >= 256}
        onPress={addRow}
      />
    </View>
  );
}

type Draft = { revision: string; values: MeshSettings };
function Editor({ host, layout, theme, showDiagnostics }: SettingsProps) {
  const settings = useSettings(meshSettings);
  const generate = useRpc(configRpc);
  const readIdentity = useRpc(anchorIdentityRpc);
  const toast = useToast();
  const [draft, edit] = useState<Draft>();
  const [error, setError] = useState("");
  const [repoMapInvalid, setRepoMapInvalid] = useState(false);
  const [advanced, expand] = useState(!!showDiagnostics);
  const [agentOpen, showAgent] = useState(false);
  const [integrations, showIntegrations] = useState(false);
  const [recovery, showRecovery] = useState(false);
  const [source, chooseSource] = useState("");
  const [reset, remount] = useState(0);
  const text = { color: theme.colors.foreground, padding: 16 };
  const [requestedTools, suggest] = useState<string[]>([]);
  useSubscription(events, {}, ({ tasks }) => suggest(tasks.flatMap(task =>
    task.direction === "inbound" && task.pendingPermission?.kind === "tool" &&
    /^[\w.-]+(:[\w.-]+)?$/.test(task.pendingPermission.toolName) ? [task.pendingPermission.toolName] : [])));
  const api = usePaseo();
  const discover = useRpc(peersRpc);
  const verify = useRpc(rolesRpc);
  const provider = draft?.values.defaultProvider ?? (settings.status === "ready" ? settings.values.defaultProvider : "");
  const key = ["agentmesh", host.id, "settings"];
  const projects = useQuery({ queryKey: [...key, "projects"], queryFn: async () =>
    (await api.projects.list()).projects.map(p => ({ label: p.projectCustomName ?? p.projectDisplayName, value: p.projectId })), retry: false });
  const providers = useQuery({ queryKey: [...key, "providers"], queryFn: async () =>
    options((await api.providers.listAvailable()).providers.filter(row => row.available).map(row => row.provider)), retry: false });
  const models = useQuery({ queryKey: [...key, "models", provider], enabled: !!provider, retry: false,
    queryFn: async () => options((await api.providers.listModels(provider)).models?.filter(m => m.isSelectable !== false).map(m => m.id) ?? []) });
  const discovery = useQuery({ queryKey: [...key, "peers"], queryFn: () => discover({}), retry: false,
    enabled: !!(draft?.values.coordination || (settings.status === "ready" && settings.values.coordination)) || recovery || (settings.status === "ready" && (draft?.values ?? settings.values).pairing.mode !== "off") });
  const identity = useQuery({
    queryKey: [...key, "anchor-identity"],
    queryFn: () => readIdentity({}),
    retry: false,
  });
  const identityPublicKey = typeof identity.data?.publicKey === "string" && PUBLIC_KEY_RE.test(identity.data.publicKey)
    ? identity.data.publicKey
    : null;
  const identityPeerId = typeof identity.data?.peerId === "string" && identity.data.peerId.length > 0
    ? identity.data.peerId
    : null;
  const peers = options(discovery.data?.ready && !discovery.isError ? discovery.data.peers.map(p => p.peerId) : []);
  const roles = useQuery({ queryKey: [...key, "roles", source], enabled: !!source && peers.some(p => p.value === source),
    queryFn: () => verify({ peerId: source }), retry: false, gcTime: 0 });

  if (settings.status === "loading") return <Text style={text}>Loading mesh settings…</Text>;
  if (settings.status !== "ready") {
    const invalid = settings.status === "invalid";
    return <SettingsCard><SettingsAction label={invalid ? "Invalid host settings" : "Host unavailable"}
      actionLabel={invalid ? "Reset" : "Retry"} disabled={settings.saving}
      onPress={() => { if (invalid) void settings.reset(); else void settings.reload(); }} /></SettingsCard>;
  }
  const { values, revision } = draft ?? settings;
  const change = (patch: Partial<MeshSettings>) => {
    setError("");
    edit({ revision, values: { ...values, ...patch } });
  };
  const pairing = values.pairing;
  const policy = values.toolPolicy;
  const stale = revision !== settings.revision;
  const parsed = meshSettings.schema.safeParse(values);
  const issues = parsed.error?.issues ?? [];
  const invalid = (name: string) => issues.some(issue => issue.path[0] === name);
  const anchorInvalid = (field: string) => issues.some(issue => issue.path[0] === "anchor" && issue.path[1] === field);
  const anchor = values.anchor;
  const changeAnchor = (patch: Partial<AnchorConfig>) => {
    const base = anchor ?? defaultAnchorConfig();
    change({ anchor: { ...base, ...patch } });
  };
  const save = async () => {
    if (!parsed.success || repoMapInvalid) return;
    if (await settings.save(parsed.data, revision)) {
      edit(undefined);
      setError("");
      setRepoMapInvalid(false);
    } else setError("Save failed. Your draft is still here. Check the revision before saving again.");
  };
  const input = (label: string, name: keyof MeshSettings, placeholder?: string) => {
    const port = name.endsWith("Port");
    const message = port ? "Enter a whole number from 1 to 65535." : name.endsWith("ServiceName")
      ? "Use a valid service name without spaces." : "Enter an absolute path on this host.";
    return <SettingsInput label={label} placeholder={placeholder} initialValue={String(values[name] ?? "")}
      error={invalid(name) ? message : null} disabled={settings.saving} onChangeText={value => change({
        [name]: port ? (value ? (/^\d+$/.test(value) ? Number(value) : NaN) : null) : value.trim() || null,
      })} />;
  };
  const saveError = () => {
    if (stale) return "Settings changed elsewhere. Your draft has been kept.";
    if (invalid("coordination")) return "Choose an authority and unique worker project mappings.";
    if (invalid("recovery")) return "Complete each recovery rule.";
    if (invalid("anchor") || repoMapInvalid) return "Review the Delivery Anchor settings.";
    if (!parsed.success) return "Review the highlighted settings before saving.";
    return error || null;
  };
  const toolNames = policy.preapproved.map(ref => ref.kind === "tool" ? ref.name : ref.server + ":" + ref.tool);
  return <ScrollView contentContainerStyle={{ padding: layout.compact ? 12 : 24, gap: 16, width: "100%", maxWidth: 880, alignSelf: "center" }}>
    <View style={{ gap: 4 }}>
      <Text accessibilityRole="header" style={{ color: theme.colors.foreground, fontSize: theme.fontSize?.xl ?? 20, fontWeight: "600" }}>Settings</Text>
      <Text style={{ color: theme.colors.foregroundMuted, fontSize: theme.fontSize?.sm ?? 13 }}>Defaults for work on this machine.</Text>
    </View>
    <SettingsCard>
        <SettingsAction label="Agent" hint={[provider, values.defaultModel].filter(Boolean).join(" · ") || "Use machine default"}
          actionLabel={agentOpen ? "Done" : "Edit agent"} onPress={() => showAgent(!agentOpen)} />
        {agentOpen && <>
        <SettingsSelect label="Agent provider" value={provider} options={withSaved(providers.data ?? [], [provider])}
          error={providers.isError ? "Could not load available providers." : null}
          onValueChange={defaultProvider => { if (provider !== defaultProvider) change({ defaultProvider, defaultModel: null }); }} />
        <SettingsSelect label="Model" value={values.defaultModel ?? ""} disabled={models.isPending}
          options={[{ label: "Provider default", value: "" }, ...withSaved(models.data ?? [], [values.defaultModel ?? ""])]}
          error={models.isError ? "Could not load models for this provider." : null}
          onValueChange={model => change({ defaultModel: model || null })} />
        </>}
        <SettingsSelect label="Tool requests" value={policy.unmatched} options={[
          { value: "ask", label: "Ask for approval" }, { value: "deny", label: "Deny" }]}
          onValueChange={unmatched => change({ toolPolicy: { ...policy, unmatched } })} />
        <SettingsSwitch label="Notifications" hint="Send updates about tasks, approvals and machine requests."
          value={values.notifications !== false} onValueChange={notifications => change({ notifications })} />
    </SettingsCard>
    <SettingsCard>
      <SettingsAction label="Advanced settings" actionLabel={advanced ? "Hide advanced" : "Advanced"} onPress={() => expand(!advanced)} />
    </SettingsCard>
    {advanced && <>
    <Diagnostics key={settings.revision} hostId={host.id} />
    <PluginUpdates />
    <SettingsSection title="Remote access" key={"access-" + revision + reset}>
      <SettingsCard>
        {projects.isError && <SettingsAction label="Projects unavailable" actionLabel="Retry" onPress={() => void projects.refetch()} />}
        <MultiChoice label="Projects for team results" hint="Team runs on this machine can review and combine results for these projects. To let another machine run tasks here, select it in Machines and choose Share projects."
          items={projects.data ?? []} selected={values.allowedProjectIds} onChange={allowedProjectIds => change({ allowedProjectIds })} />
        <SettingsSelect label="Native Paseo access" hint="Optional access to the host beyond individual tasks."
          value={pairing.mode} options={[{ label: "Off", value: "off" }, { label: "Approved machines", value: "manual-approval" },
            { label: "Trusted Tailscale roles", value: "tailscale-trusted-roles" }]}
          onValueChange={mode => change({ pairing: { ...pairing, mode } })} />
        {pairing.mode !== "off" && <>
          <SettingsInput label="Tailscale address" hint="For example, wss://name.tailnet.ts.net:443. Takes priority over relay."
            error={issues.some(i => i.path[1] === "tailscaleUrl") ? "Use a Tailscale WebSocket address with a port." : null}
            initialValue={pairing.tailscaleUrl ?? ""}
            onChangeText={value => change({ pairing: { ...pairing, tailscaleUrl: value.trim() || null } })} />
          {!peers.length && <SettingsAction label="No machines discovered" actionLabel="Refresh" onPress={() => void discovery.refetch()} />}
          {pairing.mode === "manual-approval" ? <>
            <MultiChoice label="Approved machines" items={peers} selected={pairing.approvedPeerIds}
              hint="Only selected peers can request native access." custom={/^[\w-]+$/}
              onChange={approvedPeerIds => change({ pairing: { ...pairing, approvedPeerIds } })} />
            <SettingsSwitch label="Allow Paseo relay" hint="An approved request can enable the daemon relay and receive a fresh link."
              value={pairing.relay} onValueChange={relay => change({ pairing: { ...pairing, relay } })} />
          </> : <>
            <SettingsSelect label="Look up verified roles" value={source} onValueChange={chooseSource}
              options={[{ label: "Choose machine", value: "" }, ...peers]} error={roles.isError ? "Could not verify roles." : null} />
            <MultiChoice label="Trusted roles" hint="Any peer with a selected verified role can request access."
              items={options(roles.isSuccess && peers.some(p => p.value === source) ? roles.data.roles : [])} selected={pairing.trustedRoles}
              onChange={trustedRoles => change({ pairing: { ...pairing, trustedRoles } })} />
          </>}
        </>}
      </SettingsCard>
    </SettingsSection>
    <SettingsSection title="Launch and tool permissions">
      <SettingsCard>
        <SettingsRow label="Launch mode precedence"
          hint="Reviewed automatic modes (Codex Auto-review, Claude Auto) run first, then provider default. Full Access requires explicit team-member consent." />
        <MultiChoice label="Preapproved tools" hint="Add a tool name or server:tool to allow it without asking."
          items={options([...toolNames, ...requestedTools])} custom={/^[\w.-]+(:[\w.-]+)?$/} selected={toolNames}
          onChange={names => change({ toolPolicy: { ...policy, preapproved: names.map(name => {
            const [server, tool] = name.split(":");
            return tool ? { kind: "mcp", server: server!, tool } : { kind: "tool", name };
          }) } })} />
      </SettingsCard>
    </SettingsSection>
    <SettingsSection title="Repositories, worktrees & file exchange">
      <SettingsCard>
        <SettingsSwitch label="Allow cloning missing repositories"
          hint="Clone assigned team repositories on demand using this machine's own Git credentials."
          value={values.allowCloneMissingRepos}
          onValueChange={allowCloneMissingRepos => change({ allowCloneMissingRepos })} />
        <SettingsSwitch label="Push task commits to shared remote"
          hint="Off by default: code returns as verified Git bundles over the mesh."
          value={values.pushToSharedRemote}
          onValueChange={pushToSharedRemote => change({ pushToSharedRemote })} />
      </SettingsCard>
    </SettingsSection>
    <SettingsSection title="Delivery Anchor" key={"anchor-" + revision + reset}>
      <SettingsCard>
        {identityPublicKey ? (
          <>
            {identityPeerId ? (
              <SettingsAction
                label="Local Peer ID"
                hint={identityPeerId}
                actionLabel="Copy Peer ID"
                onPress={async () => {
                  try {
                    await copyText(identityPeerId);
                    toast.show("Local Peer ID copied", { variant: "success" });
                  } catch {
                    toast.error("Could not copy the Local Peer ID.");
                  }
                }}
              />
            ) : (
              <SettingsRow
                label="Local Peer ID"
                hint="Available once local mesh discovery is online."
              />
            )}
            <SettingsAction
              label="Local Anchor Public Key"
              hint={identityPublicKey}
              actionLabel="Copy Public Key"
              onPress={async () => {
                try {
                  await copyText(identityPublicKey);
                  toast.show("Local Anchor Public Key copied", { variant: "success" });
                } catch {
                  toast.error("Could not copy the Local Anchor Public Key.");
                }
              }}
            />
          </>
        ) : (
          <SettingsRow
            label="Local Anchor Identity"
            hint="Not generated yet. Local installation identity appears once initialized on this host."
          />
        )}
        <SettingsSwitch
          label="Enable Delivery Anchor"
          hint="Connect this host as a Cockpit or Worker node to an Always-On Delivery Anchor."
          value={Boolean(anchor?.enabled)}
          disabled={settings.saving}
          onValueChange={enabled => {
            if (enabled) {
              change({ anchor: anchor ? { ...anchor, enabled: true } : defaultAnchorConfig() });
            } else if (anchor) {
              change({ anchor: { ...anchor, enabled: false } });
            }
          }}
        />
        {anchor && (
          <>
            <SettingsSelect
              label="Role"
              value={anchor.role}
              disabled={settings.saving}
              options={[
                { label: "Cockpit (operator control plane)", value: "cockpit" },
                { label: "Worker (execution & verification)", value: "worker" },
              ]}
              onValueChange={role => changeAnchor({ role })}
            />
            <SettingsInput
              label="Anchor Peer ID"
              initialValue={anchor.peerId ?? ""}
              placeholder="Peer ID of the Delivery Anchor"
              disabled={settings.saving}
              error={anchorInvalid("peerId") ? "Enter a valid Anchor Peer ID." : null}
              onChangeText={value => changeAnchor({ peerId: value.trim() || null })}
            />
            <SettingsInput
              label="Anchor Public Key"
              initialValue={anchor.publicKey ?? ""}
              placeholder="59-character Ed25519 public key"
              disabled={settings.saving}
              error={anchorInvalid("publicKey") ? "Enter a 59-character Ed25519 public key." : null}
              onChangeText={value => changeAnchor({ publicKey: value.trim() || null })}
            />
            <SettingsInput
              label="Anchor Service Name"
              initialValue={anchor.serviceName}
              placeholder="anchor"
              disabled={settings.saving}
              error={anchorInvalid("serviceName") ? "Use a valid service name without spaces." : null}
              onChangeText={value => changeAnchor({ serviceName: value.trim() })}
            />
            <SettingsSelect
              label="Credential Mode"
              value={anchor.credentialMode}
              disabled={settings.saving}
              options={[
                { label: "Stock v0.4.0", value: "stock-v04" },
                { label: "Peer-bound TAR", value: "peer-bound-tar" },
              ]}
              onValueChange={credentialMode => changeAnchor({ credentialMode })}
            />
            <SettingsInput
              label="Heartbeat interval (ms)"
              initialValue={String(anchor.heartbeatMs)}
              disabled={settings.saving}
              error={anchorInvalid("heartbeatMs") ? "Enter a whole number from 5000 to 60000." : null}
              onChangeText={value => {
                const trimmed = value.trim();
                changeAnchor({ heartbeatMs: /^\d+$/.test(trimmed) ? Number(trimmed) : Number.NaN });
              }}
            />
            <SettingsInput
              label="Milestone interval (ms)"
              initialValue={String(anchor.milestoneIntervalMs)}
              disabled={settings.saving}
              error={anchorInvalid("milestoneIntervalMs") ? "Enter a whole number from 30000 to 900000." : null}
              onChangeText={value => {
                const trimmed = value.trim();
                changeAnchor({ milestoneIntervalMs: /^\d+$/.test(trimmed) ? Number(trimmed) : Number.NaN });
              }}
            />
            <SettingsInput
              label="Max concurrent attempts"
              initialValue={String(anchor.maxConcurrentAttempts)}
              disabled={settings.saving}
              error={anchorInvalid("maxConcurrentAttempts") ? "Enter a whole number from 1 to 8." : null}
              onChangeText={value => {
                const trimmed = value.trim();
                changeAnchor({ maxConcurrentAttempts: /^\d+$/.test(trimmed) ? Number(trimmed) : Number.NaN });
              }}
            />
            <SettingsInput
              label="Max concurrent verifications"
              initialValue={String(anchor.maxConcurrentVerifications)}
              disabled={settings.saving}
              error={anchorInvalid("maxConcurrentVerifications") ? "Enter a whole number from 0 to 8." : null}
              onChangeText={value => {
                const trimmed = value.trim();
                changeAnchor({ maxConcurrentVerifications: /^\d+$/.test(trimmed) ? Number(trimmed) : Number.NaN });
              }}
            />
            <MultiChoice
              label="Allowed verification binaries"
              hint="Bare executable names allowed for verification command checks."
              items={options([...DEFAULT_ALLOWED_VERIFICATION_BINARIES, ...anchor.allowedVerificationBinaries])}
              selected={anchor.allowedVerificationBinaries}
              custom={isAllowedVerificationBinaryName}
              customError="Enter an allowed bare executable name (shells and script extensions are blocked)."
              onChange={allowedVerificationBinaries => changeAnchor({ allowedVerificationBinaries })}
            />
            {anchorInvalid("allowedVerificationBinaries") && (
              <SettingsRow
                label="Verification binaries"
                error="One or more verification binary names are disallowed."
              />
            )}
            <AnchorRepoMapEditor
              repoMap={anchor.repoMap}
              projects={projects.data ?? []}
              disabled={settings.saving}
              onChange={(repoMap, hasInvalidKey) => {
                setRepoMapInvalid(hasInvalidKey);
                changeAnchor({ repoMap });
              }}
            />
          </>
        )}
      </SettingsCard>
    </SettingsSection>
    <SettingsCard>
      <SettingsAction label="Integrations" actionLabel={integrations ? "Hide" : "Show"} onPress={() => showIntegrations(!integrations)} />
      {integrations && <>
        <SettingsSwitch label="Give interactive agents direct Mesh tools" hint="Adds the node’s MCP server to agent sessions."
          value={values.exposeRawMeshMcp} onValueChange={exposeRawMeshMcp => change({ exposeRawMeshMcp })} />
      </>}
      {!values.coordination ? <SettingsAction label="Cross-session coordination" actionLabel="Set up coordination"
        hint="Reserve shared work before dispatch. Does not grant project access."
        onPress={() => change({ coordination: { authority: "", projects: [{ peerId: "", projectId: "", repositoryId: "" }] } })} /> :
        <>
          <CoordinationRules key={revision + reset} policy={values.coordination} peers={peers} projects={projects.data ?? []}
            local={discovery.data?.ready ? discovery.data.localPeerId : ""} change={coordination => change({ coordination })} />
          {!settings.values.coordination && <SettingsAction label="Coordination draft" actionLabel="Discard setup"
            onPress={() => change({ coordination: undefined })} />}
        </>}
      <SettingsAction label="Checkpoint recovery" hint={values.recovery.length ? values.recovery.length + " rules" : "Off"}
        actionLabel={recovery ? "Hide" : "Manage"} onPress={() => showRecovery(!recovery)} />
      {recovery && <RecoveryRules key={revision + reset} rules={values.recovery} projects={projects.data ?? []} peers={peers}
        change={rules => change({ recovery: rules })} />}
    </SettingsCard>
    <SettingsCard key={"advanced-" + revision + reset}>
      <SettingsSelect label="Node connection" value={values.nodeTransport}
        options={[{ label: "Platform default", value: "auto" }, { label: "Unix socket", value: "unix" },
          { label: "Local TCP with mutual TLS", value: "tcp" }]} onValueChange={nodeTransport => change({ nodeTransport })} />
      {(values.nodeTransport === "tcp" || invalid("nodePort")) && input("Node TCP port", "nodePort")}
      {input("Bridge port", "bridgePort")}
      {input("Paseo port", "paseoPort", "Detect local listener")}
      {input("Node data directory", "nodeDataDir", "Platform default")}
      {input("Node executable", "nodePath", "Search PATH")}
      {input("Paseo executable", "paseoPath", "Search PATH")}
      {input("Node config path", "nodeConfigPath", "Absolute path to --config file")}
      {input("MCP service", "mcpServiceName")}
      {input("A2A service", "a2aServiceName")}
      {values.mcpServiceName === values.a2aServiceName && <SettingsRow label="Service names" error="Choose different MCP and A2A names." />}
      <SettingsRow label="Credentials" hint="Keep credentials private. For TCP, install mesh-ca.pem, mesh-client.pem, mesh-client-key.pem and the API credential in the node data directory. Restrict secrets to the owner." />
      <SettingsAction label="agentmesh-node.yaml" hint="Merge saved services with your config and restart the node."
        actionLabel="Copy YAML" onPress={async () => {
          try { await copyText((await generate({})).yaml); toast.show("Node config copied", { variant: "success" }); }
          catch { toast.error("Could not copy the configuration."); }
        }} />
    </SettingsCard>
    </>}
    {draft && <SettingsCard>
      <SettingsAction label="Host settings" actionLabel="Save" disabled={!draft || stale || settings.saving || !parsed.success || repoMapInvalid}
        error={saveError()} onPress={save} />
      {draft && <SettingsAction label="Discard draft" actionLabel="Reload" onPress={() => {
        edit(undefined); remount(reset + 1); setError(""); setRepoMapInvalid(false); void settings.reload();
      }} />}
    </SettingsCard>}
  </ScrollView>;
}
