import { readFile, stat } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { parse, stringify } from "yaml";
import type { AgentMeshClient } from "../client/discovery.js";

interface NodeConfig {
  bridgePort: number;
  tokenPath: string;
  mcpServiceName: string;
  a2aServiceName: string;
}

export interface Diagnostic {
  check: string;
  ok: boolean;
  detail: string;
}

function services(config: NodeConfig) {
  if (config.mcpServiceName === config.a2aServiceName || !Number.isInteger(config.bridgePort) ||
      config.bridgePort < 1 || config.bridgePort > 65535 || !isAbsolute(config.tokenPath)) {
    throw new Error("Use distinct service names, a valid bridge port and an absolute token path.");
  }
  return (["mcp", "a2a"] as const).map(type => {
    const name = config[`${type}ServiceName`];
    if (name.split(".").some(label => !/^[a-zA-Z0-9_][a-zA-Z0-9_-]{0,62}$/.test(label))) {
      throw new Error("Invalid service name.");
    }
    return { type, name, target_url: `http://127.0.0.1:${config.bridgePort}/${type}`, target_auth_path: config.tokenPath };
  });
}

export function generateNodeConfig(config: NodeConfig) {
  return stringify({ version: "v1alpha1", services: services(config) });
}

// Only display recognized local targets. YAML can contain unrelated secrets.
function observed(value: unknown) {
  if (value === undefined) return "missing";
  return typeof value === "string" && (/^http:\/\/127\.0\.0\.1:\d+\/(mcp|a2a)$/.test(value)
    || /^(?:[A-Za-z]:)?[\\/][\w .\\/-]+[\\/]bridge\.token$/.test(value)) ? value : "unrecognized value";
}

export async function diagnoseNode(client: AgentMeshClient, config: NodeConfig, path: string): Promise<Diagnostic[]> {
  const checks: Diagnostic[] = [];
  await client.refresh().catch(() => {});
  const state = client.status();
  checks.push({ check: "Node connection", ok: state.ready, detail: state.ready
    ? "Transport, /healthz, /readyz, /mesh/identity and peer evidence verified."
    : [state.error?.code, state.error?.status, state.error?.message].filter(Boolean).join(" ") });
  try {
    const file = await stat(path);
    if (!file.isFile() || file.size > 1_048_576) throw new Error();
    const doc = parse(await readFile(path, "utf8"), { maxAliasCount: 0, logLevel: "silent" });
    if (!Array.isArray(doc?.services) || (doc.version !== undefined && doc.version !== "v1alpha1")) throw new Error();
    for (const expected of services(config)) {
      const rows = doc.services.filter((s: unknown) => typeof s === "object" && s && "name" in s && s.name === expected.name);
      const row = rows.at(-1);
      const diff = [];
      if (row?.type !== expected.type || rows.some((s: { type: unknown }) => s.type !== expected.type)) {
        diff.push(`Declare ${expected.name} only as ${expected.type}.`);
      }
      for (const key of ["target_url", "target_auth_path"] as const) {
        if (row?.[key] !== expected[key]) diff.push(`${key}: ${observed(row?.[key])} → ${expected[key]}`);
      }
      checks.push({ check: `${expected.type}://${expected.name}`, ok: !diff.length,
        detail: diff.length ? diff.join("\n") + "\nUpdate the static service and restart the node." : "Static target and token path match." });
    }
  } catch {
    checks.push({ check: "agentmesh-node.yaml", ok: false, detail: "Check the node --config file path, permissions and v1alpha1 services list." });
  }
  return checks;
}
