import { diagnoseNode, generateNodeConfig, type Diagnostic } from "@agentmesh/core";
import { execCommand, type PluginServerContext } from "@getpaseo/plugin/server";
import { isAbsolute, join } from "node:path";
import { z } from "zod";
import { discoveryStatus } from "./discovery";
import { nativeDiscovery } from "./paseo-nodes";
import { pairingChecks } from "./pairing";
import { configRpc, doctorRpc, gitRevision, pluginGitUrl, pluginUpdateRpc, repairNodeRpc, rolesRpc } from "../shared/settings";
import type { registerBridge } from "./bridge";

async function binary(check: string, path: string | null): Promise<Diagnostic> {
  try {
    const { stdout } = await execCommand(path ?? check, ["--version"], { timeout: 5000 });
    if (check === "agentmesh-node") {
      const build = /^agentmesh-node version (devel(?:-[a-f0-9]{12}(?:-dirty)?)?|v\d+\.\d+\.\d+-\d{14}-[a-f0-9]{12}(?:\+dirty)?)$/.exec(stdout.trim());
      if (build?.[1]) return { check, ok: true, detail: build[1] };
    }
    const version = /\bv?(\d+)\.(\d+)\.(\d+)\b/.exec(stdout);
    if (!version) throw new Error();
    const [, major, minor, patch] = version;
    const ok = check !== "paseo" || Number(major) > 0 || Number(minor) > 21 ||
      (Number(minor) === 21 && Number(patch) >= 3);
    return { check, ok, detail: ok ? version[0] : `${version[0]} — upgrade Paseo to at least 0.21.3.` };
  } catch {
    return { check, ok: false, detail: `Couldn’t confirm the installed ${check} version on this host.` };
  }
}

// Embedded by the standalone build. Source checkouts have no release identity.
declare const __AGENTMESH_BUILD__: { version: string; revision: string };

const pluginId = z.literal("agentmesh");
// Paseo 0.21.3 filters both commands by the requested plugin ID. Reject ambiguous responses.
const installation = z.tuple([z.object({
  id: pluginId, status: z.literal("running"), source: z.literal("git"),
  remote: z.literal(pluginGitUrl), commit: gitRevision,
})]);
const preview = z.tuple([z.union([z.object({ id: pluginId, outcome: z.literal("error") }), z.object({
  id: pluginId, outcome: z.enum(["current", "update"]),
  current: z.object({
    currentRevision: gitRevision,
    identity: z.object({ kind: z.literal("git"), remote: z.literal(pluginGitUrl), pluginPath: z.literal(".") }),
  }),
  target: z.object({ kind: z.literal("git"), commit: gitRevision }),
})])]);

async function checkUpdate(command: string, home: string) {
  if (!isAbsolute(home)) return null;
  const query = async (...args: string[]) => {
    const { stdout } = await execCommand(command, ["plugin", ...args, "--home", home, "--json"],
      { timeout: 15000, maxBuffer: 128 * 1024 });
    return JSON.parse(stdout) as unknown;
  };
  let installed: string | undefined;
  try {
    const [{ commit }] = installation.parse(await query("ls", "agentmesh"));
    installed = commit;
    const [offer] = preview.parse(await query("update", "agentmesh", "--check"));
    if (offer.outcome === "error") {
      console.warn({ component: "agentmesh", step: "preview", code: "PREVIEW_FAILED" });
      return { installed, offered: null };
    }
    if (offer.current.currentRevision !== commit ||
        (offer.outcome === "current") !== (offer.target.commit === commit)) return null;
    return { installed: commit, offered: offer.outcome === "update" ? offer.target.commit : "current" };
  } catch (error) {
    // Never log CLI output, command arguments or validation issues containing user data.
    const code = error instanceof z.ZodError || error instanceof SyntaxError ? "INVALID_RESPONSE" : "COMMAND_FAILED";
    console.warn({ component: "agentmesh", step: installed ? "preview" : "installation", code });
    // A failed GitHub preview need not hide a verified local installation.
    return installed ? { installed, offered: null } : null;
  }
}

export function registerSetup(server: PluginServerContext, runtime: ReturnType<typeof registerBridge>) {
  server.handle(pluginUpdateRpc, async () => ({
    running: typeof __AGENTMESH_BUILD__ === "undefined" ? null : __AGENTMESH_BUILD__,
    git: await checkUpdate(runtime.values?.paseoPath ?? "paseo", runtime.paseoHome),
  }));
  server.handle(repairNodeRpc, async input => ({
    state: await runtime.repairNode(input.action),
  }));
  server.handle(rolesRpc, async ({ peerId }) => {
    const { client } = runtime;
    if (!client?.snapshot({}).peers.some(peer => peer.peerId === peerId)) throw new Error("Refresh discovery.");
    const roles = await client.verifiedRoles(peerId);
    if (client !== runtime.client) throw new Error("Refresh discovery.");
    return { roles };
  });
  const tokenPath = join(runtime.dataDir, "bridge.token");
  server.handle(configRpc, (_, { paseo }) => {
    runtime.host.capture(paseo);
    if (!runtime.values || runtime.nativeOnly) throw new Error("Check saved Google AgentMesh settings.");
    return { yaml: generateNodeConfig({ ...runtime.values, tokenPath }) };
  });
  server.handle(doctorRpc, async (_, { paseo }) => {
    runtime.host.capture(paseo);
    await runtime.settingsLoaded;
    if (runtime.nativeOnly) {
      const directory = await nativeDiscovery(paseo);
      return { checks: [{ check: "Paseo Connected Hosts", ok: directory.ready,
        detail: directory.ready
          ? `Paseo Native connected. ${directory.total} saved ${directory.total === 1 ? "host" : "hosts"} on this daemon.`
          : directory.error.message }] };
    }
    const { values, client } = runtime;
    if (runtime.privateMode) {
      await client?.refresh().catch(() => {});
      const status = discoveryStatus(runtime.discoveryClient);
      const ok = client === runtime.client && status.ready && status.localPeerId === runtime.privatePeer;
      if (!ok && (status.ready || status.error.code !== "STARTING")) runtime.retrySetup();
      return { checks: [
        { check: "Private network", ok, detail: ok ? "Agent Mesh v0.4.0 · local only. No services published."
          : status.ready ? "The local identity could not be verified." : status.error.message },
        { check: "Node connection", ok, detail: ok ? "Local node and identity verified." : "Waiting for the private network." },
      ] };
    }
    if (!values || !client) {
      const state = discoveryStatus(runtime.discoveryClient);
      const checks: Diagnostic[] = [{ check: "Node connection", ok: false, detail: state.ready ? "Checking the node…" : state.error.message }];
      if (values && !state.ready && (state.error.code === "EXTERNAL_PROFILE_UNVERIFIED" || state.error.code === "BRIDGE_TOKEN_MISSING")) {
        checks.push(...await runtime.diagnoseProfile());
      }
      return { checks };
    }
    const [node, host, pairing, diagnostics] = await Promise.all([
      binary("agentmesh-node", values.nodePath), binary("paseo", values.paseoPath),
      pairingChecks(values),
      diagnoseNode(client, { ...values, tokenPath }, values.nodeConfigPath ?? join(runtime.nodeDir, "agentmesh-node.yaml")),
    ]);
    const connection = diagnostics.find(row => row.check === "Node connection");
    const status = discoveryStatus(runtime.discoveryClient);
    if (!status.ready && (status.error.code === "LEGACY_HUB_UNAVAILABLE" ||
      status.error.code === "LEGACY_NODE_NOT_READY" || status.error.code === "INSTALL_FAILED")) {
      runtime.retryLegacy();
    }
    if (connection && !status.ready && (
      status.error.code === "NODE_ADDRESS_MISMATCH" ||
      status.error.code === "LEGACY_HUB_UNAVAILABLE" ||
      status.error.code === "LEGACY_NODE_NOT_READY" ||
      status.error.code === "EXTERNAL_PROFILE_UNVERIFIED" ||
      status.error.code === "INSTALL_FAILED"
    )) {
      connection.ok = false;
      connection.detail = status.error.message;
    } else if (connection?.detail.startsWith("UNREACHABLE")) {
      connection.detail = "The selected external node is offline. Automatic reconnection is active. Your saved network and identity are unchanged.";
    }
    const mcp = diagnostics.some(row => row.check === "mcp://" + values.mcpServiceName && row.ok);
    const checks = diagnostics.map(row =>
      mcp && row.check === "a2a://" + values.a2aServiceName && !row.ok &&
      row.detail === "A2A is unavailable on this node. MCP is checked separately."
        ? { ...row, optional: true as const } : row);
    const seen = new Set([node.check, host.check, ...checks.map(row => row.check), ...pairing.map(row => row.check)]);
    const extra = !status.ready && status.error.code === "EXTERNAL_PROFILE_UNVERIFIED"
      ? (await runtime.diagnoseProfile()).filter(row => !seen.has(row.check))
      : [];
    return { checks: [node, host, ...checks, ...pairing, ...extra] };
  });
}
