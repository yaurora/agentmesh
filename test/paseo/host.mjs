import { buildSync } from "esbuild";
import { createRequire } from "node:module";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { createServer } from "node:net";
import { once } from "node:events";
import { join } from "node:path";

// Like Paseo, bundle local modules and supply SDK/runtime modules at the boundary.
const require = createRequire(import.meta.url);
export function entry(file, modules, platform = process.platform, arch = process.arch) {
  const result = buildSync({
    entryPoints: ["packages/paseo-plugin/" + file],
    define: { "process.platform": JSON.stringify(platform), "process.arch": JSON.stringify(arch) },
    external: Object.keys(modules).filter(id => id.startsWith("./")).map(id => "*" + id.slice(1)),
    bundle: true, packages: "external", platform: "node", format: "cjs",
    jsx: "automatic", write: false, logLevel: "silent",
  });
  const module = { exports: {} };
  const ui = modules["@getpaseo/plugin/client/ui"];
  if (ui) modules = {
    ...modules,
    "@getpaseo/plugin/client/ui": { Icon: "Icon", ProviderIcon: "ProviderIcon", TextInput: "TextInput", copyText: async () => {}, ...ui },
    "@getpaseo/plugin/client": { useWorkspaceLayout: () => ({ open: denied }), useAgent: () => null, useSettings: () => ({ status: "loading" }),
      useHosts: () => [], getPaseoClient: denied, ...modules["@getpaseo/plugin/client"] },
  };
  const load = name => Object.hasOwn(modules, name) ? modules[name] : require(name);
  new Function("module", "require", result.outputFiles[0].text)(module, load);
  return module.exports.default;
}

const denied = () => { throw new Error("Discovery must not launch commands or touch an agent"); };
export async function freePort() {
  const server = createServer().listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address();
  await new Promise(resolve => server.close(resolve));
  return port;
}

// Both sides of a pair derive the same request ID, as after a real connect and accept.
function requestId(a, b) {
  const hex = createHash("sha256").update([a, b].sort().join("\n")).digest("hex");
  return [hex.slice(0, 8), hex.slice(8, 12), "4" + hex.slice(13, 16), "8" + hex.slice(17, 20), hex.slice(20, 32)].join("-");
}

/** Seed accepted machine connections. Remote callers reach only the projects shared with them. */
export async function connect(home, connections) {
  const dir = join(home, "plugins", "agentmesh");
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const rows = connections.map(({ local, peerId, service = "paseo", projects = [], level = "approval", phase = "mutual" }) => ({
    local, peerId, service, localService: "paseo", phase, requestId: requestId(local, peerId), level, projects, name: peerId,
    history: [{ event: "Confirmed", at: Date.now() }],
  }));
  await writeFile(join(dir, "peer-links.json"), JSON.stringify(rows), { mode: 0o600 });
}

/** Change the projects this host shares with one connected machine, as its owner would in Machines. */
export async function share(server, local, peerId, projects) {
  const link = (await server.rpc("mesh.links", { local })).links.find(row => row.peerId === peerId);
  return server.rpc("mesh.trust", { local, peerId, service: link.service, action: "access", requestId: link.requestId, projects });
}

export async function serverHost(t, dataDir, options = {}) {
  const paseo = options.paseo ?? { agents: { ref: denied } };
  const bridgePort = await freePort();
  const home = options.home ?? await mkdtemp(join(tmpdir(), "mesh-paseo-"));
  if (options.connections) await connect(home, options.connections);
  let definition, listener, cleanup;
  t.after(async () => {
    try { await cleanup?.(); }
    finally { if (!options.home) await rm(home, { recursive: true, force: true }); }
  });
  let revision = 0;
  function state(values) {
    const result = definition.schema.safeParse(values);
    return result.success
      ? { status: "ready", revision: String(++revision), values: result.data }
      : { status: "invalid", revision: String(++revision), error: "Invalid settings" };
  }
  // null models a clean installation without an environment override.
  if (dataDir === undefined) {
    dataDir = await mkdtemp(join(tmpdir(), "mesh-host-"));
    t.after(() => rm(dataDir, { recursive: true, force: true }));
  }
  const contribute = entry("index.server.ts", {
    "@getpaseo/plugin/server": { ...require("@getpaseo/plugin/server"), execCommand: options.execCommand ?? denied },
    "@getpaseo/client": { createPaseoClient: options.createPaseoClient ?? denied },
    ...options.modules,
  }, options.platform, options.arch);
  const alerts = [];
  const hooks = new Map();
  const rpcs = new Map();
  const previous = process.env.AGENTMESH_DATA_DIR;
  const previousHome = process.env.PASEO_HOME;
  process.env.PASEO_HOME = home;
  if (dataDir === null) delete process.env.AGENTMESH_DATA_DIR;
  else process.env.AGENTMESH_DATA_DIR = dataDir;
  try {
    cleanup = contribute({
      notifications: { async send(input) {
        alerts.push(input);
        return options.notify?.(input) ?? { status: "sent", notificationId: "alert" };
      } },
      registerSettings(contract) {
        definition = contract;
        return {
          async read() { return state({ bridgePort, ...options.settings }); },
          subscribe(fn) { listener = fn; return () => { listener = undefined; }; },
        };
      },
      addHook(name, handler) {
        hooks.set(name, handler);
        return () => hooks.delete(name);
      },
      handle(contract, handler) { rpcs.set(contract.name, { contract, handler }); },
    });
  } finally {
    if (previousHome === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = previousHome;
    if (previous === undefined) delete process.env.AGENTMESH_DATA_DIR;
    else process.env.AGENTMESH_DATA_DIR = previous;
  }
  return {
    alerts,
    hasRpc: name => rpcs.has(name),
    async subscribe(name, receive) {
      const { contract, handler } = rpcs.get(name);
      const controller = new AbortController();
      const remove = await handler(contract.input.parse({}), {
        signal: controller.signal, paseo, async push(value) { receive(contract.event.parse(value)); },
      });
      return async () => { controller.abort(); await remove(); };
    },
    definition, bridgePort, tokenFile: join(home, "plugins", "agentmesh", "bridge.token"),
    update(values) { return listener(state({ bridgePort, ...values })); },
    async dispose() { await cleanup(); cleanup = undefined; },
    hook(name, event) { return hooks.get(name)(event, { paseo }); },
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
    async rpc(name, input = {}, operator = paseo) {
      const { contract, handler } = rpcs.get(name);
      const output = await handler(contract.input.parse(input), { paseo: operator });
      return contract.output.parse(JSON.parse(JSON.stringify(output)));
    },
    execute(tool, input = {}) {
      return tool.execute(tool.input.parse(input), { paseo, agent: { id: "local-agent" } });
    },
  };
}

/** Seed historical execution records directly in core. No plugin API creates team plans. */
export async function hostWithHistory(t, dataDir, options = {}) {
  const core = await import("@agentmesh/core");
  let coordinator;
  class WithHistory extends core.TaskCoordinator {
    constructor(config) { super(config); coordinator = this; }
  }
  const server = await serverHost(t, dataDir, { ...options, modules: {
    ...options.modules, "@agentmesh/core": { ...core, TaskCoordinator: WithHistory },
  } });
  return {
    ...server,
    seedRun(plan, agent = { id: "local-agent" }) {
      return coordinator.plan(agent.id, core.teamPlan.parse(plan), agent.workspaceId ?? null);
    },
  };
}
