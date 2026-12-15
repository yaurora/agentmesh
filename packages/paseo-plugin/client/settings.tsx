import { useState } from "react";
import { Text } from "react-native";
import { useRpc, useSettings, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import {
  ScrollView, SettingsAction, SettingsCard, SettingsInput, SettingsRow, SettingsSection,
  SettingsSelect, SettingsSwitch, copyText, useToast,
} from "@getpaseo/plugin/client/ui";
import { configRpc, doctorRpc, meshSettings, type MeshSettings } from "../shared/settings";

function draftOf(values: MeshSettings, revision: string) {
  return {
    revision, values,
    grants: (values.recovery ?? []).map(g => [g.peerId, g.projectId, g.repositoryId, g.mode].join(":")).join(", "),
    approved: values.pairing.approvedPeerIds.join(", "),
    roles: values.pairing.trustedRoles.join(", "),
    projects: values.allowedProjectIds.join(", "),
    tools: values.toolPolicy.preapproved.map(ref => ref.kind === "tool" ? ref.name : ref.server + ":" + ref.tool).join(", "),
  };
}
type Draft = ReturnType<typeof draftOf>;
const list = (text: string) => text.split(",").map(item => item.trim()).filter(Boolean);

export function MeshSettingsScreen(props: PluginSurfaceProps) {
  return <Editor key={props.host.id} {...props} />;
}

function Editor({ layout, theme }: PluginSurfaceProps) {
  const settings = useSettings(meshSettings);
  const generate = useRpc(configRpc);
  const doctor = useRpc(doctorRpc);
  const toast = useToast();
  const [draft, edit] = useState<Draft>();
  const [error, setError] = useState("");
  const [checks, showChecks] = useState<{ check: string; ok: boolean; detail: string }[]>([]);
  const [checking, setChecking] = useState(false);
  const text = { color: theme.colors.foreground, padding: 16 };
  if (settings.status === "loading") return <Text style={text}>Loading mesh settings…</Text>;
  if (settings.status !== "ready") {
    const reset = settings.status === "invalid";
    return <SettingsCard><SettingsAction label={reset ? "Invalid host settings" : "Host unavailable"}
      actionLabel={reset ? "Reset" : "Retry"} disabled={settings.saving}
      onPress={() => { if (reset) void settings.reset(); else void settings.reload(); }} /></SettingsCard>;
  }
  const current = draft ?? draftOf(settings.values, settings.revision);
  const { values, revision } = current;
  const change = (patch: Partial<MeshSettings>) => edit({ ...current, values: { ...values, ...patch } });
  const stale = revision !== settings.revision;
  const save = async () => {
    const parsed = meshSettings.schema.safeParse({
      ...values, recovery: list(current.grants).map(entry => {
        const [peerId, projectId, repositoryId, mode, ...extra] = entry.split(":");
        return { peerId, projectId, repositoryId, mode: extra.length ? "" : mode };
      }),
      allowedProjectIds: list(current.projects),
      pairing: { ...values.pairing, approvedPeerIds: list(current.approved), trustedRoles: list(current.roles) },
      toolPolicy: { ...values.toolPolicy, preapproved: list(current.tools).map(name => {
        const index = name.indexOf(":");
        return index === -1 ? { kind: "tool", name } :
          { kind: "mcp", server: name.slice(0, index), tool: name.slice(index + 1) };
      }) },
    });
    if (!parsed.success) {
      setError("Check " + (parsed.error.issues[0]?.path.join(".") || "the two service names. They must differ."));
      return;
    }
    if (await settings.save(parsed.data, revision)) {
      edit(undefined);
      setError("");
      showChecks([]);
    } else setError("Save failed. Your draft is still here. Check the revision before saving again.");
  };
  const input = (label: string, key: keyof MeshSettings, placeholder?: string) =>
    <SettingsInput label={label} placeholder={placeholder} initialValue={String(values[key] ?? "")}
      disabled={settings.saving} onChangeText={value => change({
        [key]: key.endsWith("Port") ? (value ? Number(value) : null) : value.trim() || null,
      })} />;
  return <ScrollView contentContainerStyle={{ padding: layout.compact ? 12 : 24, gap: 20 }}>
    <SettingsSection title="Local endpoints" key={"endpoints-" + revision}>
      <SettingsCard>
        <SettingsSelect label="Node transport" value={values.nodeTransport}
          options={[{ label: "Platform default", value: "auto" }, { label: "Unix socket", value: "unix" },
            { label: "Loopback mTLS", value: "tcp" }]} onValueChange={nodeTransport => change({ nodeTransport })} />
        {input("Node data directory", "nodeDataDir", "Platform default")}
        {input("Node TCP port", "nodePort")}
        {input("Bridge port", "bridgePort")}
        {input("Paseo port", "paseoPort", "Detect local listener")}
        {input("Node executable", "nodePath", "Search PATH")}
        {input("Paseo executable", "paseoPath", "Search PATH")}
        {input("Node config path", "nodeConfigPath", "Absolute path to --config file")}
        <SettingsRow label="Credentials" hint="Keep bridge.token private. For TCP, install mesh-ca.pem, mesh-client.pem, mesh-client-key.pem and api-token in the node data directory. Replace files to rotate credentials. Restrict secrets to the owner." />
      </SettingsCard>
    </SettingsSection>
    <SettingsSection title="Checkpoint recovery" key={"recovery-" + revision}>
      <SettingsCard>
        <SettingsInput label="Approved recovery mappings" initialValue={current.grants}
          hint="Off when empty. Comma-separated peer:project:repository:local or peer:project:repository:portable on both hosts. Portable permits source transfer to the peer."
          onChangeText={grants => edit({ ...current, grants })} />
      </SettingsCard>
    </SettingsSection>
    <SettingsSection title="Native pairing" key={"pairing-" + revision}>
      <SettingsCard>
        <SettingsSelect label="Approve requests" value={values.pairing.mode}
          options={[{ label: "Off", value: "off" }, { label: "Manually approved peers", value: "manual-approval" },
            { label: "Trusted roles via Tailscale", value: "tailscale-trusted-roles" }]}
          onValueChange={mode => change({ pairing: { ...values.pairing, mode } })} />
        {values.pairing.mode !== "off" && <>
          <SettingsInput label="Tailscale endpoint" hint="Use ws://100.x.y.z:6767 or wss://name.tailnet.ts.net:443. Takes priority over relay."
            initialValue={values.pairing.tailscaleUrl ?? ""}
            onChangeText={text => change({ pairing: { ...values.pairing, tailscaleUrl: text.trim() || null } })} />
          {values.pairing.mode === "manual-approval" ? <>
            <SettingsInput label="Approved peer IDs" hint="Comma-separated. These peers can request native access until removed."
              initialValue={current.approved} onChangeText={approved => edit({ ...current, approved })} />
            <SettingsSwitch label="Allow Paseo relay" hint="An approved request can enable the daemon relay and receive a fresh link."
              value={values.pairing.relay} onValueChange={relay => change({ pairing: { ...values.pairing, relay } })} />
          </> : <SettingsInput label="Trusted roles" hint="Require at least one role from verified peer evidence."
            initialValue={current.roles} onChangeText={roles => edit({ ...current, roles })} />}
        </>}
      </SettingsCard>
    </SettingsSection>
    <SettingsSection title="Agent launch">
      <SettingsCard>
        <SettingsSwitch label="Wrap through the mesh gateway" hint="Requires a provider with launchWrap support."
          value={values.enableGatewayWrap} onValueChange={enableGatewayWrap => change({ enableGatewayWrap })} />
        <SettingsSwitch label="Expose raw mesh MCP" hint="Add agentmesh-node mcp-stdio for interactive agents."
          value={values.exposeRawMeshMcp} onValueChange={exposeRawMeshMcp => change({ exposeRawMeshMcp })} />
      </SettingsCard>
    </SettingsSection>
    <SettingsSection title="Inbound access" key={"access-" + revision}>
      <SettingsCard>
        {input("MCP service", "mcpServiceName")}
        {input("A2A service", "a2aServiceName")}
        <SettingsInput label="Allowed project IDs" hint="Comma-separated. Empty denies all projects."
          initialValue={current.projects} onChangeText={projects => edit({ ...current, projects })} />
        {input("Default provider", "defaultProvider")}
        {input("Default model", "defaultModel", "Provider default")}
        <SettingsInput label="Preapproved tools" hint="Comma-separated tool names or server:tool pairs."
          initialValue={current.tools} onChangeText={tools => edit({ ...current, tools })} />
        <SettingsSwitch label="Deny unmatched tools" hint="When off, ask for human approval."
          value={values.toolPolicy.unmatched === "deny"} onValueChange={deny => change({
            toolPolicy: { ...values.toolPolicy, unmatched: deny ? "deny" : "ask" },
          })} />
      </SettingsCard>
    </SettingsSection>
    <SettingsCard>
      <SettingsAction label="Host settings" actionLabel="Save" disabled={!draft || stale || settings.saving}
        error={stale ? "Settings changed elsewhere. Your draft has been kept." : error || null} onPress={save} />
      {draft && <SettingsAction label="Discard draft" actionLabel="Reload" onPress={() => {
        edit(undefined); setError(""); void settings.reload();
      }} />}
    </SettingsCard>
    <SettingsSection title="Saved configuration">
      <SettingsCard>
        <SettingsAction label="agentmesh-node.yaml" hint="Merge these services with your config and restart the node."
          actionLabel="Copy YAML" onPress={async () => {
            try { await copyText((await generate({})).yaml); toast.show("Node config copied", { variant: "success" }); }
            catch { toast.error("Could not copy the configuration."); }
          }} />
        <SettingsAction label="Doctor" actionLabel={checking ? "Checking…" : "Run checks"} disabled={checking}
          onPress={async () => {
            setChecking(true); showChecks([]);
            try { showChecks((await doctor({})).checks); }
            catch { toast.error("Check the Paseo host and saved settings."); }
            finally { setChecking(false); }
          }} />
        {checks.map(row => <SettingsRow key={row.check} label={row.check}
          hint={row.ok ? row.detail : undefined} error={row.ok ? null : row.detail} />)}
      </SettingsCard>
    </SettingsSection>
  </ScrollView>;
}
