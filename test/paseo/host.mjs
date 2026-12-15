import { buildSync } from "esbuild";
import { createRequire } from "node:module";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Like Paseo, bundle local modules and supply SDK/runtime modules at the boundary.
const require = createRequire(import.meta.url);
export function entry(file, modules) {
  const result = buildSync({
    entryPoints: ["packages/paseo-plugin/" + file],
    bundle: true, packages: "external", platform: "node", format: "cjs",
    jsx: "automatic", write: false, logLevel: "silent",
  });
  const module = { exports: {} };
  const load = name => Object.hasOwn(modules, name) ? modules[name] : require(name);
  new Function("module", "require", result.outputFiles[0].text)(module, load);
  return module.exports.default;
}

const denied = () => { throw new Error("Discovery must not launch commands or touch an agent"); };
const paseo = { agents: { ref: denied } };
export async function serverHost(t, dataDir) {
  if (!dataDir) {
    dataDir = await mkdtemp(join(tmpdir(), "mesh-host-"));
    t.after(() => rm(dataDir, { recursive: true, force: true }));
  }
  const contribute = entry("index.server.ts", {
    "@getpaseo/plugin/server": { ...require("@getpaseo/plugin/server"), execCommand: denied },
  });
  const hooks = new Map();
  const rpcs = new Map();
  const previous = process.env.AGENTMESH_DATA_DIR;
  process.env.AGENTMESH_DATA_DIR = dataDir;
  try {
    const cleanup = contribute({
      addHook(name, handler) {
        hooks.set(name, handler);
        return () => hooks.delete(name);
      },
      handle(contract, handler) { rpcs.set(contract.name, { contract, handler }); },
    });
    t.after(cleanup);
  } finally {
    if (previous === undefined) delete process.env.AGENTMESH_DATA_DIR;
    else process.env.AGENTMESH_DATA_DIR = previous;
  }
  return {
    async open(overrides = {}, capabilities = {}) {
      const request = {
        purpose: "interactive", reason: "create", agentId: "local-agent",
        workspaceId: null, cwd: "/work", provider: "codex", title: null,
        background: false, labels: {}, metadata: {}, env: {}, tools: [], mcpServers: {},
        capabilities: { tools: true, disabledTools: [], appendSystemPrompt: true, mcpServers: true, ...capabilities },
        ...overrides,
      };
      return (await hooks.get("agent.open.before")({ request }, { paseo })) ?? request;
    },
    async rpc(name, input = {}) {
      const { contract, handler } = rpcs.get(name);
      const output = await handler(contract.input.parse(input), { paseo });
      return contract.output.parse(JSON.parse(JSON.stringify(output)));
    },
    execute(tool, input = {}) {
      return tool.execute(tool.input.parse(input), { paseo, agent: { id: "local-agent" } });
    },
  };
}
