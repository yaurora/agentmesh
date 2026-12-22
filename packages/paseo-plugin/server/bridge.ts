import { isDeepStrictEqual } from "node:util";
import {
  PeerLinks, MeshMachines, TeamStateReplica, ArtifactStore, MeshError,
  type Diagnostic, type IntroNotification, type LinkChange, A2AClient, AgentMeshClient,
  diagnoseExternalNodeBinding, externalNodeBindingStatus, restoreLegacyBridgeToken, startPrivateMesh, startInspectionBridge, MeshTaskStore, TaskCoordinator, type MeshTaskRecord,
} from "@agentmesh/core";
import type { PluginServerContext, PluginSettingsState } from "@getpaseo/plugin/server";
import { lstat } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { meshSettings, usesGoogleAgentMesh, type MeshSettings, type RepairState } from "../shared/settings";
import { RawMeshMcp } from "./raw-mcp";
import { NodeRepair } from "./node-repair";
import { diagnoseLegacyTokenRecovery, LegacyNode } from "./legacy-node";
import { acquireRuntime } from "./managed-runtime";
import { discoveryStatus, lastAddressRejection, nodeDirectory } from "./discovery";
import { PaseoRuntimeAdapter } from "./runtime";

async function exists(path: string) {
  try { await lstat(path); return true; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

export function registerBridge(server: PluginServerContext) {
  const settings = server.registerSettings(meshSettings);
  const paseoHome = process.env.PASEO_HOME || join(homedir(), ".paseo");
  const dataDir = join(paseoHome, "plugins", "agentmesh");
  const defaultDir = nodeDirectory();
  const privateRoot = join(dataDir, "private");
  const legacyDir = process.platform === "darwin" ? join(homedir(), "Library", "Application Support", "agentmesh-paseo") : undefined;
  const useDefaults = !process.env.AGENTMESH_DATA_DIR?.trim();
  let selectedDir: string | undefined;
  let checkedLegacyDir: string | undefined;
  const repair = new NodeRepair();
  const legacyNode = new LegacyNode();
  let rejectedAddress = false;
  let install: AbortController | undefined;
  let managed: Awaited<ReturnType<typeof startPrivateMesh>> | undefined;
  type Failure = "BRIDGE_TOKEN_MISSING" | "BRIDGE_UNAVAILABLE" | "EXTERNAL_PROFILE_UNVERIFIED" | "INSTALL_FAILED" | "PRIVATE_UNAVAILABLE";
  let failure: Failure | undefined;
  const host = new PaseoRuntimeAdapter();
  const rawMcp = new RawMeshMcp();
  let values: MeshSettings | undefined;
  let a2a: A2AClient | undefined;
  let tasks: TaskCoordinator | undefined;
  let links: PeerLinks | undefined;
  let machines: MeshMachines | undefined;
  let teamState: TeamStateReplica | undefined;
  let artifacts: ArtifactStore | undefined;
  let store: MeshTaskStore | undefined;
  const listeners = new Set<(record?: MeshTaskRecord) => void>();
  const linkListeners = new Set<(change: LinkChange) => void>();
  const introListeners = new Set<(note: IntroNotification) => void>();
  const stateListeners = new Set<() => void>();
  const notifyState = () => {
    for (const listener of stateListeners) {
      try { listener(); } catch { /* Listeners cannot break bridge updates. */ }
    }
  };
  let client: AgentMeshClient | null | undefined;
  let bridge: Awaited<ReturnType<typeof startInspectionBridge>> | undefined;
  let generation = 0;
  let bindingCheck: AbortController | undefined;
  let pending = Promise.resolve();

  function detachActive() {
    a2a?.dispose();
    a2a = undefined;
    tasks?.stop();
    tasks = undefined;
    const stopped = links?.stop();
    const stoppedMachines = machines?.stop();
    links = host.links = undefined;
    machines = host.machines = undefined;
    teamState = undefined;
    for (const listener of listeners) listener();
    client?.stop();
    const closing = bridge?.close();
    bridge = undefined;
    client = undefined;
    return Promise.all([closing, stopped, stoppedMachines]);
  }

  function update(state?: PluginSettingsState<typeof meshSettings.schema>, action?: "restore-token") {
    bindingCheck?.abort();
    bindingCheck = undefined;
    let restored = false;
    const current = ++generation;
    failure = undefined;
    selectedDir = undefined;
    checkedLegacyDir = undefined;
    rejectedAddress = false;
    install?.abort();
    install = undefined;
    const retiring = managed;
    const repairing = repair.cancel();
    const retiringLegacy = legacyNode.cancel();
    managed = undefined;
    const detached = detachActive();
    values = state?.status === "ready" ? state.values : undefined;
    if (values?.exposeRawMeshMcp && usesGoogleAgentMesh(values, !useDefaults)) rawMcp.configure(values);
    notifyState();
    let stage: Failure = "BRIDGE_UNAVAILABLE";
    pending = pending.then(async () => {
      await repairing;
      await retiringLegacy;
      await retiring?.stop();
      await detached;
      if (current !== generation) return;
      if (state?.status !== "ready") {
        if (state) client = null;
        notifyState();
        return host.dispose();
      }
      const { nodeDataDir, nodeTransport, nodePort, bridgePort } = state.values;
      await host.configure(state.values.paseoPort, state.values.paseoPath);
      if (current !== generation) return;
      // PN-01 uses the calling Paseo daemon directly. Do not probe old profiles,
      // touch credentials, open the task store or bind a bridge on this path.
      if (!usesGoogleAgentMesh(state.values, !useDefaults)) return;
      let dir = nodeDataDir ?? defaultDir;
      let autoLegacy = false;
      // Explicit settings always win. A default directory created after enrollment
      // must not silently replace a private identity. Core verifies the entire binding.
      const automatic = useDefaults && nodeTransport === "auto" && !nodeDataDir && !state.values.nodeConfigPath && !state.values.nodePath;
      if (action) {
        stage = "EXTERNAL_PROFILE_UNVERIFIED";
        if (!legacyDir || !automatic) throw new Error();
      }
      if (legacyDir && automatic) {
        const owned = await exists(join(privateRoot, "profile.json"));
        const platformNode = !owned && await exists(defaultDir);
        const previous = !owned && !platformNode && await exists(legacyDir);
        if (current !== generation) return;
        if (action && !previous) throw new Error();
        if (previous) {
          // A directory name alone never authorizes a connection. Only reuse a
          // static binding to this Paseo home, without editing host settings.
          checkedLegacyDir = legacyDir;
          stage = "EXTERNAL_PROFILE_UNVERIFIED";
          const config = { ...state.values, tokenPath: join(dataDir, "bridge.token") };
          let recoveryMode: "follower" | "managed-launch-agent" | undefined;
          if (await externalNodeBindingStatus(legacyDir, config) === "missing-token") {
            if (current !== generation) return;
            bindingCheck = new AbortController();
            const { signal } = bindingCheck;
            const recovery = await diagnoseLegacyTokenRecovery(legacyDir, signal);
            if (!recovery.eligible) throw new Error();
            recoveryMode = recovery.mode;
            // The stopped node reads the plugin-owned bearer at launch. Recover it
            // before discovery, without changing enrollment or replacing an existing file.
            try {
              await restoreLegacyBridgeToken(legacyDir, config, signal);
              restored = true;
            } catch (error) {
              if (error instanceof MeshError && error.code === "PERMISSIONS") stage = "BRIDGE_TOKEN_MISSING";
              throw error;
            }
          }
          if (current !== generation) return;
          stage = "BRIDGE_UNAVAILABLE";
          dir = legacyDir;
          autoLegacy = process.arch === "arm64" && recoveryMode !== "managed-launch-agent";
        } else if (!platformNode && process.arch === "arm64") {
          install = new AbortController();
          const { signal } = install;
          stage = "INSTALL_FAILED";
          const binaries = await acquireRuntime(join(dataDir, "runtime"), signal);
          if (signal.aborted) return;
          stage = "PRIVATE_UNAVAILABLE";
          const session = await startPrivateMesh({ root: privateRoot, ...binaries, signal });
          if (current !== generation) return session.stop();
          managed = session;
          dir = session.dataDir;
        }
      }
      if (!isAbsolute(dir)) {
        client = null;
        notifyState();
        return host.dispose();
      }
      const tcp = nodeTransport === "tcp" || (nodeTransport === "auto" && process.platform === "win32");
      const legacy = !tcp && dir === legacyDir;
      if (legacy) {
        const rejected = await lastAddressRejection(dir);
        if (current !== generation) return;
        rejectedAddress = rejected;
      }
      selectedDir = dir;
      client = new AgentMeshClient(tcp
        ? { dataDir: dir, transport: "tcp", port: nodePort }
        : { dataDir: dir, transport: "unix" });
      host.policy = state.values;
      if (!store) {
        store = await MeshTaskStore.open(dataDir);
        store.registry.subscribe(() => { for (const listener of listeners) listener(); });
        store.runs.subscribe(() => { for (const listener of listeners) listener(); });
        store.subscribe((row, previousSeq) => {
          // Git-only refreshes update subscribers without issuing another task notification.
          for (const listener of listeners) listener(row.lastSeq === previousSeq ? undefined : row);
        });
      }
      if (current !== generation) return;
      const nextLinks = await PeerLinks.open(client, state.values.mcpServiceName, dataDir);
      if (current !== generation) return;
      nextLinks.subscribe(change => { for (const listener of linkListeners) listener(change); });
      const settingsProjects = state.values.allowedProjectIds;
      // Remote callers see only their own shares. Local lead functions use every project in mesh use.
      const scope = () => [...new Set([...settingsProjects, ...nextLinks.sharedProjects()])];
      const nextMachines = await MeshMachines.open(client, state.values.mcpServiceName, dataDir, {
        legacyLinks: nextLinks,
        scopedProjects: state.values.projectBindings.filter(p => !p.existingScope).map(p => p.id),
        getLocalProjects: () => settingsProjects,
      });
      if (current !== generation) return;
      nextMachines.onNotificationIntro(note => { for (const listener of introListeners) listener(note); });
      nextMachines.subscribe(() => { for (const listener of listeners) listener(); });
      if (!artifacts) artifacts = await ArtifactStore.open(dataDir);
      if (current !== generation) return;
      const localPeer = managed?.peerId ?? (client.status().ready ? client.status().localPeerId : "local");
      // A settings reload replaces the admission store even when the node identity is unchanged.
      const nextTeamState = await TeamStateReplica.open({
        localPeerId: localPeer || "local",
        dataDir,
        access: nextMachines,
        scopes: ["scope:teams", ...scope().map(id => `project:${id}`)],
      });
      if (current !== generation) return;
      teamState = nextTeamState;
      const coordinator = new TaskCoordinator({ client, host, store, get allowedProjectIds() { return scope(); }, access: nextMachines,
        coordination: state.values.coordination, recovery: state.values.recovery, serviceName: state.values.mcpServiceName });
      links = host.links = nextLinks;
      machines = host.machines = nextMachines;
      const next = managed ? undefined : await startInspectionBridge({
        links, machines, teamState, artifacts, access: nextMachines,
        client, host, tasks: coordinator, dataDir, port: bridgePort, get allowedProjectIds() { return scope(); }, pairing: state.values.pairing,
      });
      if (current !== generation) return next?.close();
      bridge = next;
      const legacyConfig = {
        bridgePort,
        tokenPath: join(dataDir, "bridge.token"),
        mcpServiceName: state.values.mcpServiceName,
        a2aServiceName: state.values.a2aServiceName,
      };
      const onLegacyChange = () => {
        if (current !== generation) return;
        if (legacyNode.blocked) {
          failure = "EXTERNAL_PROFILE_UNVERIFIED";
          const detached = detachActive();
          pending = pending.then(() => detached.then(() => {}, () => {}));
          notifyState();
          return;
        }
        if (legacyNode.running) void client?.refresh().catch(() => {});
        notifyState();
      };
      client.start(async () => {
        if (current !== generation || legacyNode.blocked || !client) return;
        if (legacy) {
          const rejected = client.status().ready ? false : await lastAddressRejection(dir);
          if (current !== generation || legacyNode.blocked || !client) return;
          rejectedAddress = rejected;
        }
        if (autoLegacy) {
          if (client.status().ready) {
            legacyNode.noteReady();
          } else if (rejectedAddress || repair.renewed) {
            void legacyNode.cancel();
          } else if (client.status().error?.code === "UNREACHABLE") {
            legacyNode.ensure({ dir, pluginDir: dataDir, config: legacyConfig, onChange: onLegacyChange });
          }
        }
        if (current === generation && !legacyNode.blocked) {
          for (const listener of listeners) listener();
          notifyState();
        }
      });
      tasks = coordinator;
      const outbound = new A2AClient(client, tasks, { unattended: true });
      a2a = outbound;
      tasks.start(() => outbound.reconcile());
      for (const listener of listeners) listener();
      notifyState();
      if (autoLegacy && !rejectedAddress && !repair.renewed) {
        legacyNode.ensure({ dir, pluginDir: dataDir, config: legacyConfig, onChange: onLegacyChange });
      }
    }).catch(async () => {
      if (current !== generation) return;
      const detached = detachActive();
      failure = stage;
      install?.abort();
      const failed = managed;
      managed = undefined;
      notifyState();
      console.error({ component: "agentmesh", code: stage });
      await Promise.all([detached, failed?.stop()]);
    });
    return pending.then(() => restored);
  }

  const unsubscribe = settings.subscribe(async state => {
    if (!failure && state.status === "ready" && values && values.notifications !== state.values.notifications &&
      isDeepStrictEqual({ ...values, notifications: state.values.notifications }, state.values)) {
      values = state.values;
      return;
    }
    await update(state);
  });
  const settingsLoaded = settings.read().then(state => {
    if (!generation) void update(state);
  }).catch(() => {
    if (!generation) {
      client = null;
      notifyState();
    }
  });
  const runtime = {
    host, paseoHome, dataDir, rawMcp, settingsLoaded,
    whenReady() {
      return settingsLoaded.then(() => pending).catch(() => {});
    },
    get values() { return values; },
    get nativeOnly() { return !!values && !usesGoogleAgentMesh(values, !useDefaults); },
    get nodeDir() { return selectedDir ?? values?.nodeDataDir ?? defaultDir; },
    get privateMode() { return !!install; },
    get privatePeer() { return managed?.peerId; },
    retryLegacy() {
      legacyNode.retry();
    },
    retrySetup() {
      if (!install || (!failure && !managed)) return;
      const previous = generation;
      void settings.read().then(state => {
        if (generation === previous) return update(state);
      }).catch(() => { /* Keep the original setup failure visible. */ });
    },
    get a2a() { return a2a; },
    get links() { return links; },
    get machines() { return machines; },
    get teamState() { return teamState; },
    get artifacts() { return artifacts; },
    async ensureTeamState() {
      await settingsLoaded;
      await pending;
      const livePeer = client?.status().ready ? client.status().localPeerId : undefined;
      if (teamState && (!livePeer || teamState.localPeerId === livePeer)) return teamState;
      const fallbackAccess = machines ?? { admits: () => false, projectsFor: () => [] };
      const projectIds = [...new Set([...(values?.allowedProjectIds ?? []), ...(links?.sharedProjects() ?? [])])];
      teamState = await TeamStateReplica.open({
        localPeerId: livePeer || "local",
        dataDir,
        access: fallbackAccess,
        scopes: ["scope:teams", ...projectIds.map(id => `project:${id}`)],
      });
      return teamState;
    },
    /** Projects this host uses with the mesh: host settings plus every per-machine share. */
    get meshProjects(): string[] { return [...new Set([...(values?.allowedProjectIds ?? []), ...(links?.sharedProjects() ?? [])])]; },
    get tasks() { return tasks; },
    subscribeTasks(listener: (record?: MeshTaskRecord) => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    subscribeLinks(listener: (change: LinkChange) => void) {
      linkListeners.add(listener);
      return () => { linkListeners.delete(listener); };
    },
    subscribeIntroNotifications(listener: (note: IntroNotification) => void) {
      introListeners.add(listener);
      return () => { introListeners.delete(listener); };
    },
    subscribeState(listener: () => void) {
      stateListeners.add(listener);
      return () => { stateListeners.delete(listener); };
    },
    get client() { return client; },
    async diagnoseProfile(): Promise<Diagnostic[]> {
      if (!values || !checkedLegacyDir) return [];
      const binding = await diagnoseExternalNodeBinding(checkedLegacyDir, { ...values, tokenPath: join(dataDir, "bridge.token") });
      const rows = [...binding.checks];
      const currentStatus = discoveryStatus(runtime.discoveryClient);
      if (binding.status === "missing-token" && !currentStatus.ready && currentStatus.error.code === "EXTERNAL_PROFILE_UNVERIFIED") {
        const recovery = await diagnoseLegacyTokenRecovery(checkedLegacyDir, new AbortController().signal);
        rows.push({ check: "Token recovery eligibility", ok: recovery.eligible, detail: recovery.detail });
      }
      if (legacyNode.blocked) {
        rows.push({ check: "Managed follower", ok: false,
          detail: "The managed node exited unexpectedly; automatic restart is paused to preserve identity." });
      } else if (client && legacyNode.peerId && client.status().ready && client.status().localPeerId !== legacyNode.peerId) {
        rows.push({ check: "Managed follower", ok: false,
          detail: "The active node reported a different peer identity than the managed follower." });
      }
      return rows;
    },
    async repairNode(action: "status" | "repair" | "restore-token"): Promise<RepairState> {
      if (runtime.nativeOnly) return "unavailable";
      if (action === "restore-token") {
        if (failure !== "BRIDGE_TOKEN_MISSING") return "unavailable";
        const previous = generation;
        const state = await settings.read();
        if (previous !== generation || state.status !== "ready") return "unavailable";
        return await update(state, action) ? "token-restored" : "unavailable";
      }
      if (failure === "BRIDGE_TOKEN_MISSING") return action === "status" ? "missing-token" : "unavailable";
      return repair.check(action === "repair", client, values, selectedDir ?? defaultDir, dataDir,
        rejectedAddress && client?.status().error?.code === "UNREACHABLE");
    },
    get discoveryClient() {
      if (!repair.renewed && rejectedAddress && client?.status().error?.code === "UNREACHABLE") return "NODE_ADDRESS_MISMATCH" as const;
      if (legacyNode.blocked && legacyNode.failure) return legacyNode.failure;
      if (managed && client) {
        const status = client.status();
        if (status.ready ? status.localPeerId !== managed.peerId : status.error?.code === "UNREACHABLE") {
          return "PRIVATE_UNAVAILABLE" as const;
        }
      }
      if (client) {
        const status = client.status();
        if (legacyNode.peerId && status.ready && status.localPeerId !== legacyNode.peerId) {
          return "EXTERNAL_PROFILE_UNVERIFIED" as const;
        }
        if (!status.ready && legacyNode.failure) {
          return legacyNode.failure;
        }
      }
      return failure ?? client;
    },
    async dispose() {
      install?.abort();
      await unsubscribe();
      await update();
    },
  };
  return runtime;
}
