import { diagnoseNode, generateNodeConfig, type Diagnostic } from "@agentmesh/core";
import { execCommand, type PluginServerContext } from "@getpaseo/plugin/server";
import { join } from "node:path";
import { pairingChecks } from "./pairing";
import { configRpc, doctorRpc, rolesRpc } from "../shared/settings";
import type { registerBridge } from "./bridge";

async function binary(check: string, path: string | null): Promise<Diagnostic> {
  try {
    const { stdout } = await execCommand(path ?? check, ["--version"], { timeout: 5000 });
    if (check === "agentmesh-node") {
      const build = /^agentmesh-node version (devel(?:-[a-f0-9]{12}(?:-dirty)?)?)$/.exec(stdout.trim());
      if (build?.[1]) return { check, ok: true, detail: build[1] };
    }
    const version = /\bv?(\d+)\.(\d+)\.(\d+)\b/.exec(stdout);
    if (!version) throw new Error();
    const [, major, minor, patch] = version;
    const ok = check !== "paseo" || Number(major) > 0 || Number(minor) > 21 ||
      (Number(minor) === 21 && Number(patch) >= 3);
    return { check, ok, detail: ok ? version[0] : `${version[0]} — upgrade Paseo to at least 0.21.3.` };
  } catch {
    return { check, ok: false, detail: `Check the executable path and run ${check} --version.` };
  }
}

export function registerSetup(server: PluginServerContext, runtime: ReturnType<typeof registerBridge>) {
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
    if (!runtime.values) throw new Error("Check saved mesh settings.");
    return { yaml: generateNodeConfig({ ...runtime.values, tokenPath }) };
  });
  server.handle(doctorRpc, async (_, { paseo }) => {
    runtime.host.capture(paseo);
    const { values, client } = runtime;
    if (!values || !client) throw new Error("Check saved mesh settings.");
    const [node, host, pairing, diagnostics] = await Promise.all([
      binary("agentmesh-node", values.nodePath), binary("paseo", values.paseoPath),
      pairingChecks(values),
      diagnoseNode(client, { ...values, tokenPath }, values.nodeConfigPath ?? "agentmesh-node.yaml"),
    ]);
    return { checks: [node, host, ...diagnostics, ...pairing] };
  });
}
