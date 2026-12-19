import { createHash } from "node:crypto";
import { arch, platform } from "node:os";
import { isAbsolute } from "node:path";
import { execCommand, type PluginServerContext } from "@getpaseo/plugin/server";
import { capabilityManifestSchema, normalizeRepositoryId } from "@agentmesh/core";
import {
  configureMachineRpc, acceptIntroRpc, introduceMachineRpc, machinesRpc, paseoHostsRpc, manifestRpc, removeMachineRpc, requestIntroRpc,
} from "../shared/machines";
import type { registerBridge } from "./bridge";

type Runtime = ReturnType<typeof registerBridge>;

export function registerMachines(server: PluginServerContext, runtime: Runtime) {
  server.handle(paseoHostsRpc, async (_, { paseo }) => {
    // Use only this caller's daemon context, even when a previous RPC captured another API.
    try {
      const { hosts } = await paseo.hosts.list();
      return paseoHostsRpc.output.parse({
        observedAt: Date.now(),
        hosts: hosts.map(host => {
          const key = createHash("sha256").update(host.registrationId).digest("hex");
          const label = host.label?.trim();
          // Labels can be pasted endpoints. Never fall back to the target description.
          const name = label && /^[\p{L}\p{M}\p{N} _()-]{1,80}$/u.test(label)
            ? label : "Paseo host " + key.slice(0, 6);
          return { key, name, status: host.status };
        }),
      });
    } catch {
      throw new Error("Paseo host directory unavailable.");
    }
  });
  server.handle(manifestRpc, async (_, { paseo }) => {
    runtime.host.capture(paseo);
    const localPeerId = runtime.client?.status().ready ? runtime.client.status().localPeerId : "local";
    const projects = await runtime.host.listProjects().catch(() => []);
    const repoSet = new Set<string>();
    await Promise.all(projects.map(async proj => {
      if (!proj.rootPath || !isAbsolute(proj.rootPath)) return;
      const out = await execCommand("git", ["config", "--get", "remote.origin.url"], { cwd: proj.rootPath, timeout: 4000 })
        .then(r => r.stdout.trim(), () => "");
      const norm = normalizeRepositoryId(out);
      if (norm) repoSet.add(norm);
    }));
    const available = await paseo.providers?.listAvailable?.().catch(() => ({ providers: [] })) ?? { providers: [] };
    const providers = await Promise.all(available.providers.map(async row => {
      const modelsRes = row.available ? await paseo.providers?.listModels?.(row.provider).catch(() => ({ models: [] })) : { models: [] };
      const modesRes = row.available ? await paseo.providers?.listModes?.(row.provider).catch(() => ({ modes: [] })) : { modes: [] };
      const models = (modelsRes?.models ?? []).filter(m => m.isSelectable !== false).map(m => m.id).slice(0, 64);
      const defaultModel = (modelsRes?.models ?? []).find(m => m.isDefault && m.isSelectable !== false)?.id;
      const modes = (modesRes?.modes ?? []).map(m => m.id).slice(0, 16);
      return { id: row.provider, ready: row.available === true, models, modes, ...(defaultModel ? { defaultModel } : {}) };
    }));
    const active = runtime.tasks?.store.list().filter(t => ["submitted", "working", "input_required"].includes(t.state)).length ?? 0;
    return capabilityManifestSchema.parse({
      peerId: localPeerId || "local",
      os: platform(),
      arch: arch(),
      hardware: [],
      providers,
      tools: (runtime.values?.toolPolicy.preapproved ?? []).map(t => t.kind === "tool" ? t.name : `${t.server}:${t.tool}`),
      skills: [],
      repositories: [...repoSet].sort(),
      load: { active, max: Math.max(4, active + 2) },
      allowClone: runtime.values?.allowCloneMissingRepos ?? false,
      updatedAt: Date.now(),
    });
  });
  server.handle(machinesRpc, ({ local }, { paseo }) => {
    runtime.host.capture(paseo);
    const store = runtime.machines;
    if (!store) throw new Error("Wait for the mesh bridge.");
    return {
      localPeerId: local,
      machines: store.list(local),
      removed: store.removed(local),
      pendingIntros: store.pendingIntros(local),
    };
  });

  server.handle(introduceMachineRpc, async (input, { paseo }) => {
    runtime.host.capture(paseo);
    const store = runtime.machines;
    if (!store) throw new Error("Wait for the mesh bridge.");
    return store.introduce(input);
  });

  server.handle(requestIntroRpc, async (input, { paseo }) => {
    runtime.host.capture(paseo);
    const store = runtime.machines;
    if (!store) throw new Error("Wait for the mesh bridge.");
    return store.requestNotificationIntro(input);
  });

  server.handle(acceptIntroRpc, async (input, { paseo }) => {
    runtime.host.capture(paseo);
    const store = runtime.machines;
    if (!store) throw new Error("Wait for the mesh bridge.");
    return store.acceptNotificationIntro(input);
  });

  server.handle(configureMachineRpc, async (input, { paseo }) => {
    runtime.host.capture(paseo);
    const store = runtime.machines;
    if (!store) throw new Error("Wait for the mesh bridge.");
    await store.configure(input);
    return { saved: true as const };
  });

  server.handle(removeMachineRpc, async (input, { paseo }) => {
    runtime.host.capture(paseo);
    const store = runtime.machines;
    if (!store) throw new Error("Wait for the mesh bridge.");
    return store.remove(input);
  });

  return runtime.subscribeIntroNotifications(note => {
    if (runtime.values?.notifications === false) return;
    const params = { view: "machines", peerId: note.peerId, introRequestId: note.requestId };
    void server.notifications.send({
      key: ["intro", note.peerId, note.requestId].join(":"),
      title: `Add ${note.name} to your mesh`,
      body: "Open to confirm introducing this host from your Paseo app.",
      open: { type: "screen", screenId: "mesh", params },
      data: params,
    }).catch(() => console.warn("Could not send mesh introduction notification."));
  });
}
