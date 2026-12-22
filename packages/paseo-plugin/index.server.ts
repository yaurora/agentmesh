import { registerAnchor } from "./server/anchor";
import { placementTool } from "./server/placement";
import { registerLead } from "./server/lead";
import { registerRecovery } from "./server/recovery";
import { registerQuality } from "./server/quality";
import { registerEvents } from "./server/events";
import { registerPairing } from "./server/pairing";
import { registerSetup } from "./server/doctor";
import { registerTasks } from "./server/tasks";
import { registerBridge } from "./server/bridge";
import {
  defineAgentTool, type PluginHookContext, type PluginHooks, type PluginServerContext,
} from "@getpaseo/plugin/server";
import { discovery, discoveryStatus } from "./server/discovery";
import { registerTrust } from "./server/trust";
import { registerMachines } from "./server/machines";
import { nativeDiscovery, registerPaseoNodes } from "./server/paseo-nodes";
import { registerProjects } from "./server/projects";
import { registerTeams } from "./server/teams";
import { peersRpc, statusRpc } from "./shared/discovery";

const REQUEST_HOOKS = new Set<keyof PluginHooks>([
  "agent.open.before",
  "agent.create.before",
  "workspace.create.before",
  "worktree.create.before",
  "terminal.create.before",
  "command.run.before",
]);

function multiplexEventHooks(server: PluginServerContext): PluginServerContext {
  const groups = new Map<string, {
    handlers: Set<(payload: never, context: PluginHookContext) => Promise<unknown>>;
    remove: () => void;
  }>();
  return new Proxy(server, {
    get(target, prop) {
      if (prop === "addHook") {
        return ((name: keyof PluginHooks, handler: (payload: never, context: PluginHookContext) => Promise<unknown>) => {
          if (REQUEST_HOOKS.has(name)) return target.addHook(name, handler as never);
          let group = groups.get(name);
          if (!group) {
            const handlers = new Set<(payload: never, context: PluginHookContext) => Promise<unknown>>();
            const remove = target.addHook(name, (async (payload: never, context: PluginHookContext) => {
              const results = await Promise.allSettled(
                [...handlers].map(fn => Promise.resolve().then(() => fn(payload, context))),
              );
              for (const result of results) {
                if (result.status === "rejected") {
                  console.warn(`Mesh lifecycle hook handler failed for ${String(name)}.`);
                }
              }
            }) as never);
            group = { handlers, remove };
            groups.set(name, group);
          }
          group.handlers.add(handler);
          return () => {
            group.handlers.delete(handler);
            if (group.handlers.size === 0) {
              groups.delete(name);
              group.remove();
            }
          };
        }) as PluginServerContext["addHook"];
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

export default function contribute(server: PluginServerContext) {
  const hookedServer = multiplexEventHooks(server);
  const runtime = registerBridge(server);
  const stopTrust = registerTrust(server, runtime);
  const stopMachines = registerMachines(server, runtime);
  registerPaseoNodes(server);
  registerProjects(server, runtime);
  registerTeams(server, runtime);
  registerQuality(server, runtime);
  registerRecovery(server, runtime);
  registerLead(server, runtime);
  registerSetup(server, runtime);
  const stopEvents = registerEvents(server, runtime);
  registerPairing(server, runtime);
  const stopAnchor = registerAnchor(hookedServer, runtime);
  server.handle(statusRpc, async (_, { paseo }) => {
    runtime.host.capture(paseo);
    await runtime.settingsLoaded;
    if (runtime.nativeOnly) {
      const status = await nativeDiscovery(paseo);
      return status.ready ? { ready: true as const, runtime: status.runtime, self: status.self } : status;
    }
    const result = discoveryStatus(runtime.discoveryClient);
    return runtime.privateMode && result.ready ? { ...result, runtime: "private" as const } : result;
  });
  server.handle(peersRpc, async (filter, { paseo }) => {
    runtime.host.capture(paseo);
    await runtime.settingsLoaded;
    if (runtime.nativeOnly) return nativeDiscovery(paseo, filter);
    const result = discovery(runtime.discoveryClient, filter);
    return runtime.privateMode && result.ready ? { ...result, runtime: "private" as const } : result;
  });
  const tool = defineAgentTool({
    name: "mesh_discover_peers",
    description: "Paseo MCP (mcp__paseo): call with {} to find a named machine before remote work. Check Paseo nodes by host name and server ID, or optional Google AgentMesh peers by peer ID and service. Do not run agentmesh-node. Discovery alone grants no access.",
    input: peersRpc.input,
    async execute(filter, { paseo }) {
      runtime.host.capture(paseo);
      await runtime.settingsLoaded;
      const result = runtime.nativeOnly ? await nativeDiscovery(paseo, filter) : discovery(runtime.discoveryClient, filter);
      return {
        isError: !result.ready,
        text: result.ready ? JSON.stringify(result) : result.error.message,
        structuredContent: result,
      };
    },
  });
  const tasks = registerTasks(hookedServer, runtime);
  const placement = placementTool(runtime);
  const remove = server.addHook("agent.open.before", async ({ request }, { paseo }) => {
    runtime.host.capture(paseo);
    await runtime.settingsLoaded;
    const opened = runtime.client && !runtime.privateMode
      ? await runtime.rawMcp.attach(request, runtime.values, runtime.nodeDir)
      : request;
    const { capabilities } = request;
    // Paseo 0.21.3 Pi reports no general MCP server support, but its built-in
    // Paseo MCP still delivers attached tools and enforces provider policy.
    if (request.purpose === "history" || (!capabilities.tools && request.provider !== "pi")) {
      return opened === request ? undefined : opened;
    }
    const additions = (runtime.nativeOnly ? [tool] : [tool, placement, ...tasks.tools]).filter(candidate =>
      !capabilities.disabledTools.includes(candidate.name) && !request.tools.some(existing => existing.name === candidate.name));
    if (!additions.length) return opened === request ? undefined : opened;
    const launch = { ...opened, tools: [...request.tools, ...additions] };
    if (capabilities.appendSystemPrompt && additions.includes(tool)) {
      const snapshot = discoveryStatus(runtime.discoveryClient);
      const node = runtime.nativeOnly ? "Paseo Native discovery lists Connected Hosts in nodes. Check the serverId, enabled flag and online status. Discovery grants no repository or execution access."
        : snapshot.ready ? `Local mesh peer: ${snapshot.localPeerId}.` : "Mesh discovery is not ready yet.";
      const available = additions.map(candidate => candidate.name).filter(name =>
        ["mesh_recommend_workers", "mesh_spawn_task", "mesh_task_status"].includes(name));
      launch.appendSystemPrompt = [...(request.appendSystemPrompt ?? []),
        `${node} For a named machine, call mesh_discover_peers first with {} via the Paseo MCP server. ` +
        "In codemode, inspect api(\"mcp__paseo\") and use its mesh tools. If discovery is unavailable, report it and stop. " +
        (available.length ? `Related tools when enabled: ${available.join(", ")}. ` : "") +
        "Do not run agentmesh-node from the shell. " +
        "Match the verified host label and any supplied exact peer ID before selecting a service. " +
        "DNS and SSH do not establish mesh availability. On access denial, report the blocked operation and stop. Do not infer trust mode or recommend widening access. Never substitute local execution."];
    }
    return launch;
  });
  return async () => {
    await stopAnchor();
    stopEvents();
    stopMachines();
    stopTrust();
    await remove();
    await tasks.dispose();
    await runtime.dispose();
  };
}
