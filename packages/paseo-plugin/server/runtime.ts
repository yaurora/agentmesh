import { lstat, realpath } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { executable } from "./executable";
import { meshSettings } from "../shared/settings";
import { messageLimit } from "../shared/events";
import { offer } from "../shared/pairing";
import { launchRequest, workerReport } from "../shared/routing";
import {
  assertClassAExecution, MeshError, NO_UNATTENDED_MODE, unattendedMode, verifyLeaseToken,
  type LeaseToken, type TaskHost, type HostWorkspace, type Worktree, type GitStatus,
} from "@agentmesh/core";
import { createPaseoClient, type PaseoApi, type PaseoClient } from "@getpaseo/client";
import { execCommand } from "@getpaseo/plugin/server";

export const CLASS_A_SCRUBBED_ENV: Readonly<Record<string, string>> = Object.freeze({
  GIT_ALLOW_PROTOCOL: "",
  GIT_ASKPASS: "",
  SSH_AUTH_SOCK: "",
  GH_TOKEN: "",
  GITHUB_TOKEN: "",
  NPM_TOKEN: "",
  NODE_AUTH_TOKEN: "",
  AWS_ACCESS_KEY_ID: "",
  AWS_SECRET_ACCESS_KEY: "",
  AWS_SESSION_TOKEN: "",
  DOCKER_AUTH_CONFIG: "",
  CARGO_REGISTRY_TOKEN: "",
  PYPI_API_TOKEN: "",
  TWINE_PASSWORD: "",
  GIT_CONFIG_PARAMETERS: "",
});

function disabledGitPath(): string {
  return process.platform === "win32" ? "NUL" : "/dev/null";
}

export function isolatedGitConfigVars(): Record<string, string> {
  const disabled = disabledGitPath();
  return {
    GIT_ALLOW_PROTOCOL: "",
    GIT_NO_REPLACE_OBJECTS: "1",
    GIT_NO_LAZY_FETCH: "1",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: disabled,
    GIT_TERMINAL_PROMPT: "0",
    GIT_CONFIG_COUNT: "4",
    GIT_CONFIG_KEY_0: "core.hooksPath",
    GIT_CONFIG_VALUE_0: disabled,
    GIT_CONFIG_KEY_1: "core.fsmonitor",
    GIT_CONFIG_VALUE_1: "false",
    GIT_CONFIG_KEY_2: "core.sshCommand",
    GIT_CONFIG_VALUE_2: "false",
    GIT_CONFIG_KEY_3: "credential.helper",
    GIT_CONFIG_VALUE_3: "",
  };
}

export function isolatedGitEnv(): NodeJS.ProcessEnv {
  return {
    ...(process.env.PATH !== undefined ? { PATH: process.env.PATH } : {}),
    ...(process.env.SystemRoot !== undefined ? { SystemRoot: process.env.SystemRoot } : {}),
    ...isolatedGitConfigVars(),
  };
}

export function isolatedGitArgs(args: readonly string[]): string[] {
  const disabled = disabledGitPath();
  return [
    "-c", "core.hooksPath=" + disabled,
    "-c", "core.fsmonitor=false",
    "-c", "core.sshCommand=false",
    "-c", "credential.helper=",
    "-c", "commit.gpgSign=false",
    ...args,
  ];
}

function isPathWithinOrEqual(base: string, target: string) {
  const rel = relative(base, target);
  return rel === "" || (!isAbsolute(rel) && rel.split(sep)[0] !== "..");
}

function isStrictDescendant(parent: string, child: string) {
  const rel = relative(parent, child);
  return rel.length > 0 && !isAbsolute(rel) && rel.split(sep)[0] !== "..";
}

async function localPort(path: string | null) {
  const { stdout } = await execCommand(path ?? "paseo", ["daemon", "status", "--json"], { timeout: 5000 });
  const status: unknown = JSON.parse(stdout);
  const listen = status && typeof status === "object" && "listen" in status ? status.listen : null;
  const match = typeof listen === "string" && /^(?:127\.0\.0\.1|0\.0\.0\.0|localhost|\[::\]):([0-9]{1,5})$/.exec(listen);
  const port = match && Number(match[1]);
  if (!port || port > 65535) throw new Error("Configure a local Paseo port.");
  return port;
}

// SDK diagnostics may contain payloads or credentials. Never pass through raw fields.
const quiet = () => {};
async function connect(port: number | null, path: string | null) {
  const client = createPaseoClient({
    url: `ws://127.0.0.1:${port ?? await localPort(path)}/ws`,
    connectTimeoutMs: 5000, reconnect: { enabled: false },
    logger: { debug: quiet, info: quiet, warn: quiet, error: quiet },
  });
  try {
    await client.connect();
    return client;
  } catch (error) {
    await client.close();
    throw error;
  }
}

const legacyFullAccess = { provider: "codex", mode: "full-access" } as const;

export class PaseoRuntimeAdapter implements TaskHost {
  readonly runtimeName = "paseo";
  #shared?: PaseoApi;
  #owned?: Promise<PaseoClient>;
  #port: number | null = null;

  #path: string | null = null;

  async configure(port: number | null, path: string | null) {
    if (port === this.#port && path === this.#path) return;
    await this.dispose();
    this.#port = port;
    this.#path = path;
  }

  async dispose() {
    const owned = this.#owned;
    this.#owned = undefined;
    const client = await owned?.catch(() => undefined);
    await client?.close();
  }

  capture(api: PaseoApi) {
    this.#shared ??= api;
  }

  async #api() {
    if (this.#shared) return this.#shared;
    this.#owned ??= connect(this.#port, this.#path).catch(error => {
      this.#owned = undefined;
      throw error;
    });
    return this.#owned;
  }

  machines: import("@agentmesh/core").MeshMachines | undefined;
  links: import("@agentmesh/core").PeerLinks | undefined;
  policy = meshSettings.schema.parse({});

  /** Unattended launches need Codex and a tool policy that does not deny unmatched requests. */
  get unattendedEligible() {
    const { defaultProvider, toolPolicy } = this.policy;
    return defaultProvider === legacyFullAccess.provider && toolPolicy.unmatched !== "deny";
  }

  meshProjects() {
    return [...new Set([...this.policy.allowedProjectIds, ...(this.links?.sharedProjects() ?? [])])];
  }

  async createNativePairingOffer() {
    const { pairing, paseoPath } = this.policy;
    const command = paseoPath ?? "paseo";
    const state = await execCommand(command, ["daemon", "status", "--json"], { timeout: 5000 });
    const { serverId } = JSON.parse(state.stdout);
    if (pairing.tailscaleUrl) return offer.parse({ serverId, transport: "tailscale", connection: pairing.tailscaleUrl });
    if (!pairing.relay || pairing.mode !== "manual-approval") throw new Error("No authorized transport.");
    const { stdout } = await execCommand(command, ["daemon", "pair", "--relay", "--json"], { timeout: 10000 });
    const relay = JSON.parse(stdout);
    if (relay.relayEnabled !== true) throw new Error("Relay unavailable.");
    return offer.parse({ serverId, transport: "paseo-relay", connection: relay.url });
  }

  async createWorkspace(request: Worktree & { projectId: string }, requireAccess?: () => void, requestedProvider?: string) {
    const api = await this.#api();
    if (requireAccess) {
      const available = await api.providers.listAvailable().catch(() => undefined);
      if (!available?.providers.some(p => p.available && (!requestedProvider || p.provider === requestedProvider)))
        throw new MeshError("SPAWN_REJECTED", "Check the worker provider before creating a worktree.");
    }
    requireAccess?.();
    const workspace = await api.workspaces.create({ source: { kind: "worktree", ...request } });
    if (workspace.projectId !== request.projectId) throw new Error("Check new workspace project.");
    return {
      projectId: request.projectId, workspaceId: workspace.id, name: workspace.name ?? workspace.id,
      cwd: workspace.directory ?? "",
    };
  }

  async createAnchorWorktree(input: { projectId: string; baseCommit: string; attemptId: string }) {
    const { projectId, baseCommit, attemptId } = input;
    if (this.machines?.localAccess(projectId) !== "run" || !this.policy.allowedProjectIds.includes(projectId) || !/^[\w-]{1,128}$/.test(attemptId) ||
        !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(baseCommit)) {
      throw new MeshError("FORBIDDEN", "Anchor worktree project, base commit, or attempt ID is forbidden.", 403);
    }
    const project = (await this.listProjects()).find(p => p.projectId === projectId);
    if (!project?.rootPath || !isAbsolute(project.rootPath)) {
      throw new MeshError("FORBIDDEN", "Allowed project root path is unavailable.", 403);
    }
    if (!await this.hasCommit(projectId, baseCommit)) {
      throw new MeshError("FORBIDDEN", "Base commit is unavailable in the allowed project.", 403);
    }
    const workspace = await this.createWorkspace({
      projectId, action: "branch-off", baseBranch: baseCommit, branchName: "agentmesh/attempt-" + attemptId,
    });
    if (!workspace.cwd || !isAbsolute(workspace.cwd)) {
      throw new MeshError("UNREADY", "Anchor worktree directory is unavailable.", 503);
    }
    try {
      const realProjectRoot = await realpath(project.rootPath);
      const realCwd = await realpath(workspace.cwd);
      if (isPathWithinOrEqual(realProjectRoot, realCwd) || isPathWithinOrEqual(realCwd, realProjectRoot)) {
        throw new MeshError("FORBIDDEN", "Anchor worktree must be isolated from the project root.", 403);
      }
      const gitPointer = await lstat(join(realCwd, ".git"));
      if (!gitPointer.isFile()) {
        throw new MeshError("FORBIDDEN", "Anchor worktree must be a linked git worktree.", 403);
      }
      const [commonOut, gitDirOut] = await Promise.all([
        execCommand("git", isolatedGitArgs(["rev-parse", "--git-common-dir"]), { cwd: realCwd, timeout: 5000, env: isolatedGitEnv() }),
        execCommand("git", isolatedGitArgs(["rev-parse", "--git-dir"]), { cwd: realCwd, timeout: 5000, env: isolatedGitEnv() }),
      ]);
      const commonRel = commonOut.stdout.trim();
      const gitDirRel = gitDirOut.stdout.trim();
      if (!commonRel || !gitDirRel) {
        throw new MeshError("FORBIDDEN", "Anchor worktree git metadata verification failed.", 403);
      }
      const [commonDirReal, gitDirReal, expectedCommonDir] = await Promise.all([
        realpath(resolve(realCwd, commonRel)),
        realpath(resolve(realCwd, gitDirRel)),
        realpath(join(realProjectRoot, ".git")),
      ]);
      if (commonDirReal !== expectedCommonDir) {
        throw new MeshError("FORBIDDEN", "Anchor worktree git common-dir verification failed.", 403);
      }
      const expectedWorktreesDir = await realpath(join(commonDirReal, "worktrees"));
      if (!isStrictDescendant(expectedWorktreesDir, gitDirReal)) {
        throw new MeshError("FORBIDDEN", "Anchor worktree git-dir must reside inside project worktrees.", 403);
      }
      const worktreeRoot = await realpath(dirname(realCwd));
      if (worktreeRoot === realProjectRoot || !isStrictDescendant(worktreeRoot, realCwd)) {
        throw new MeshError("FORBIDDEN", "Anchor worktree root verification failed.", 403);
      }
      return { ...workspace, worktreeRoot };
    } catch (error) {
      if (error instanceof MeshError) throw error;
      throw new MeshError("FORBIDDEN", "Anchor worktree isolation verification failed.", 403);
    }
  }

  async hasCommit(projectId: string, baseCommit: string) {
    if (!this.meshProjects().includes(projectId) || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(baseCommit)) return false;
    const cwd = (await this.listProjects()).find(project => project.projectId === projectId)?.rootPath;
    if (!cwd || !isAbsolute(cwd)) return false;
    const result = await execCommand("git", ["rev-parse", "--verify", baseCommit + "^{commit}"], {
      cwd, timeout: 5000, env: isolatedGitEnv(),
    }).catch(() => undefined);
    return result?.stdout.trim() === baseCommit;
  }

  async verifyBase(workspace: HostWorkspace, base: string) {
    const git = await this.gitStatus(workspace.cwd);
    return git?.headSha === base && git.dirty === false;
  }

  async authorizeLead({ workspaceId, previous, next }: Parameters<NonNullable<TaskHost["authorizeLead"]>>[0]) {
    const api = await this.#api();
    if (!workspaceId) return false;
    const [old, replacement] = await Promise.all([api.agents.ref(previous).refresh(), api.agents.ref(next).refresh()]);
    const agent = replacement?.agent;
    return old?.agent.id === previous && old.agent.workspaceId === workspaceId &&
      !!(old.agent.archivedAt || old.agent.status === "closed" || old.agent.status === "error") &&
      agent?.id === next && agent.workspaceId === workspaceId && !agent.archivedAt && agent.status === "idle" &&
      !agent.activeTurn && !agent.nextTurnPending && !agent.pendingPermissions.length;
  }

  async #executor(api: PaseoApi, requested?: string, full = false) {
    const { defaultProvider, defaultModel, toolPolicy } = this.policy;
    const available = await api.providers.listAvailable().catch(() => undefined);
    const candidates = available?.providers.filter(row => row.available &&
      (!requested || requested === row.provider) && (!full || row.provider === legacyFullAccess.provider)) ?? [];
    if (!candidates.length) throw new MeshError("SPAWN_REJECTED", requested || full
      ? "Required provider is signed out or unavailable on this machine." : "No signed-in provider is available on this machine.");
    let missingModel = false;
    candidates.sort((a, b) => Number(b.provider === defaultProvider) - Number(a.provider === defaultProvider));
    for (const { provider } of candidates) {
      const modes = (await api.providers.listModes?.(provider).catch(() => undefined))?.modes?.map(m => m.id) ?? [];
      const mode = full ? modes.find(m => m === legacyFullAccess.mode) : unattendedMode({ allowUnattended: false }, modes)?.modeId;
      if (!mode) continue;
      const model = (provider === defaultProvider ? defaultModel : undefined) ??
        (await api.providers.listModels(provider).catch(() => undefined))?.models?.find(row => row.isDefault && row.isSelectable !== false)?.id;
      if (!model) {
        missingModel = true;
        continue;
      }
      if (!requested && provider !== defaultProvider) console.info({ component: "agentmesh", event: "automatic-executor", provider });
      const config = { provider: provider + "/" + model, ...(full ? { modeId: legacyFullAccess.mode } :
        { modeId: mode, toolPolicy: { preapproved: toolPolicy.preapproved, unmatched: "deny" as const } }) };
      return { provider, model, config };
    }
    if (missingModel) throw new MeshError("SPAWN_REJECTED", "No selectable default model on this machine.");
    throw new MeshError("SPAWN_REJECTED", NO_UNATTENDED_MODE);
  }

  async acceptsProvider(provider: string) {
    const api = await this.#api();
    return (await api.providers.listAvailable()).providers.some(p => p.provider === provider && p.available);
  }

  async spawnAgent(request: Parameters<TaskHost["spawnAgent"]>[0], requireAccess?: () => void) {
    const { workspaceId, origin, requestedProvider, ...options } = request;
    const links = this.links;
    const api = await this.#api();
    const full = !this.machines?.list(origin.local).some(m => m.peerId === origin.peerId) && (!requestedProvider || requestedProvider === legacyFullAccess.provider) && this.unattendedEligible &&
      await links?.allowsUnattended(origin, origin.project)
        .catch(() => { throw new MeshError("SPAWN_REJECTED", "Verify the trusted peer and unattended project grant."); });
    const { provider: defaultProvider, model, config } = await this.#executor(api, requestedProvider, !!full);
    if (!links || links !== this.links || (full && !links.canLaunch(origin, origin.project, full))) throw new MeshError("SPAWN_REJECTED", "Worker settings changed.");
    try { requireAccess?.(); } catch {
      throw new MeshError("SPAWN_REJECTED", "Worker identity or project access changed.");
    }
    const agent = await api.workspaces.ref(workspaceId).agents.create({
      ...options, config,
    });
    const provider = agent.current?.()?.provider;
    const launch = launchRequest.safeParse({ provider: defaultProvider, model });
    return { agentId: agent.id, workspaceId, ...(provider ? { provider } : {}),
      ...(launch.success && { launchRequest: launch.data }) };
  }

  async spawnAnchorAgent(input: {
    projectId: string; workspaceId: string; cwd: string; title: string; prompt: string; effectClass: "A" | "B";
    leaseToken: LeaseToken; anchorPeerId: string; anchorPublicKey: string; workerPeerId: string;
    writeScope: readonly string[]; worktreeRoot: string;
  }) {
    let env: Record<string, string> | undefined;
    if (input.effectClass === "A") {
      env = { ...CLASS_A_SCRUBBED_ENV };
      const writeCredentialsPresent = Object.keys(CLASS_A_SCRUBBED_ENV).some(key => env![key] !== "");
      const lease = assertClassAExecution({
        expectedAnchorPublicKey: input.anchorPublicKey,
        expectedAnchorPeerId: input.anchorPeerId,
        expectedWorkerPeerId: input.workerPeerId,
        leaseToken: input.leaseToken,
        cwd: input.cwd,
        worktreeRoot: input.worktreeRoot,
        gitAllowProtocol: env.GIT_ALLOW_PROTOCOL,
        egressMode: "read-only",
        writeCredentialsPresent,
      });
      if (JSON.stringify(lease.writeScope) !== JSON.stringify(input.writeScope)) {
        throw new MeshError("FORBIDDEN", "Lease write scope does not match task write scope.", 403);
      }
    } else if (input.effectClass === "B") {
      const lease = verifyLeaseToken(input.leaseToken, {
        expectedAnchorPublicKey: input.anchorPublicKey,
        expectedAnchorPeerId: input.anchorPeerId,
        expectedWorkerPeerId: input.workerPeerId,
        expectedRole: "execution",
      });
      if (lease.effectClass !== "B" || JSON.stringify(lease.writeScope) !== JSON.stringify(input.writeScope)) {
        throw new MeshError("FORBIDDEN", "Class B lease verification failed.", 403);
      }
    } else {
      throw new MeshError("FORBIDDEN", "Unsupported task effect class.", 403);
    }
    const api = await this.#api();
    const { config } = await this.#executor(api);
    if (this.machines?.localAccess(input.projectId) !== "run")
      throw new MeshError("FORBIDDEN", "Local project execution was revoked.", 403);
    const agent = await api.workspaces.ref(input.workspaceId).agents.create({
      title: input.title,
      prompt: input.prompt,
      ...(env ? { env } : {}),
      config,
    });
    return { agentId: agent.id };
  }

  async spawnAnchorVerifierAgent(input: {
    projectId: string; workspaceId: string; cwd: string; title: string; prompt: string;
    leaseToken: LeaseToken; anchorPeerId: string; anchorPublicKey: string;
    workerPeerId: string; worktreeRoot: string;
  }) {
    const lease = verifyLeaseToken(input.leaseToken, {
      expectedAnchorPublicKey: input.anchorPublicKey,
      expectedAnchorPeerId: input.anchorPeerId,
      expectedWorkerPeerId: input.workerPeerId,
      expectedRole: "verification",
    });
    if (lease.effectClass !== "A") {
      throw new MeshError("FORBIDDEN", "Verification lease must be Class A.", 403);
    }
    try {
      const [realRoot, realCwd] = await Promise.all([realpath(input.worktreeRoot), realpath(input.cwd)]);
      if (!isStrictDescendant(realRoot, realCwd) || !(await lstat(join(realCwd, ".git"))).isFile()) {
        throw new MeshError("FORBIDDEN", "Verifier worktree isolation check failed.", 403);
      }
    } catch (error) {
      if (error instanceof MeshError) throw error;
      throw new MeshError("FORBIDDEN", "Verifier worktree isolation check failed.", 403);
    }
    const env: Record<string, string> = { ...CLASS_A_SCRUBBED_ENV };
    const writeCredentialsPresent = Object.keys(CLASS_A_SCRUBBED_ENV).some(key => env[key] !== "");
    if (writeCredentialsPresent || env.GIT_ALLOW_PROTOCOL !== "") {
      throw new MeshError("FORBIDDEN", "Verifier execution environment is not scrubbed.", 403);
    }
    const api = await this.#api();
    const { config } = await this.#executor(api);
    if (this.machines?.localAccess(input.projectId) !== "run")
      throw new MeshError("FORBIDDEN", "Local project execution was revoked.", 403);
    const agent = await api.workspaces.ref(input.workspaceId).agents.create({
      title: input.title,
      prompt: input.prompt,
      env,
      config: { ...config, toolPolicy: { preapproved: [], unmatched: "deny" } },
    });
    return { agentId: agent.id };
  }

  async archiveAnchorWorktree(input: { workspaceId?: string; cwd: string; projectId: string; attemptId: string }) {
    if (input.workspaceId) {
      try {
        const api = await this.#api();
        const ref = api.workspaces?.ref?.(input.workspaceId);
        if (typeof ref?.archive === "function") await ref.archive();
      } catch {
        // Best-effort workspace archival must never block cleanup.
      }
    }
    if (!this.policy.allowedProjectIds.includes(input.projectId) || !/^[\w-]{1,128}$/.test(input.attemptId) ||
        !input.cwd || !isAbsolute(input.cwd)) {
      return;
    }
    let realProjectRoot: string;
    try {
      const project = (await this.listProjects()).find(p => p.projectId === input.projectId);
      if (!project?.rootPath || !isAbsolute(project.rootPath)) return;
      realProjectRoot = await realpath(project.rootPath);
    } catch {
      return;
    }
    try {
      const realCwd = await realpath(input.cwd);
      if (!isPathWithinOrEqual(realProjectRoot, realCwd) && !isPathWithinOrEqual(realCwd, realProjectRoot) &&
          (await lstat(join(realCwd, ".git"))).isFile()) {
        await execCommand("git", isolatedGitArgs(["worktree", "remove", "--force", realCwd]), {
          cwd: realProjectRoot, timeout: 10_000, env: isolatedGitEnv(),
        });
      }
    } catch {
      // Best-effort linked worktree removal.
    }
    try {
      await execCommand("git", isolatedGitArgs(["branch", "-D", "agentmesh/attempt-" + input.attemptId]), {
        cwd: realProjectRoot, timeout: 5_000, env: isolatedGitEnv(),
      });
    } catch {
      // Attempt branch may already be removed or detached.
    }
  }

  async getAgentRouting(agentId: string, workspaceId: string) {
    const api = await this.#api();
    const snapshot = (await api.agents.ref(agentId).refresh())?.agent;
    if (!snapshot || snapshot.id !== agentId || snapshot.workspaceId !== workspaceId || snapshot.archivedAt)
      throw new MeshError("FORBIDDEN", "Check the worker session and workspace.", 403);
    // Provider reports may include account data. Only return bounded per-session fields.
    const report = workerReport.safeParse({ provider: snapshot.provider, model: snapshot.model ?? undefined, usage: snapshot.lastUsage });
    if (!report.success) throw new MeshError("UNREADY", "Check the worker model and reported usage.");
    return report.data;
  }

  async respondPermission(agentId: string, permissionId: string, decision: "allow" | "deny", reason?: string, requireAccess?: () => void) {
    const api = await this.#api();
    requireAccess?.();
    await api.agents.ref(agentId).respondToPermission({
      requestId: permissionId,
      response: decision === "allow" ? { behavior: "allow" } : { behavior: "deny", message: reason },
    });
  }

  async sendPrompt(agentId: string, prompt: string, behavior: "queue" | "steer" | "interrupt", requireAccess?: () => void) {
    const api = await this.#api();
    requireAccess?.();
    await api.agents.ref(agentId).send(prompt, { activeTurnBehavior: behavior });
  }

  async getAgentActivity(agentId: string, limit: number) {
    const api = await this.#api();
    const { entries } = await api.agents.ref(agentId).timeline.refetch({ direction: "tail", limit });
    return { entries: entries.slice(-limit).map(({ item, timestamp, turnId }) => ({
      type: item.type, timestamp, turnId,
      ...(item.type === "assistant_message" ? { text: item.text.slice(0, messageLimit) } : {}),
    })) };
  }

  async getAgentStatus(agentId: string) {
    const api = await this.#api();
    const ref = api.agents.ref(agentId);
    const snapshot = (await ref.refresh())?.agent;
    if (!snapshot) throw new MeshError("UNREADY", "Cannot confirm remote agent state.");
    if (snapshot.archivedAt || snapshot.status === "closed") return { state: "closed" as const };
    if (snapshot.status === "error") return { state: "failed" as const };
    const idle = snapshot.status === "idle" && !snapshot.activeTurn && !snapshot.nextTurnPending && !snapshot.pendingPermissions.length;
    const result: Awaited<ReturnType<TaskHost["getAgentStatus"]>> = { state: idle ? "idle" : "running" };
    if (idle) {
      const { entries } = await ref.timeline.refetch({ direction: "tail", limit: 1, wholeTurns: true });
      for (const { item } of entries) if (item.type === "assistant_message") result.summary = item.text;
    }
    const git = await this.gitStatus(snapshot.cwd);
    if (git) result.git = git;
    return result;
  }

  async gitStatus(cwd: string): Promise<GitStatus | undefined> {
    if (!cwd || !isAbsolute(cwd)) return;
    // Inject Git config isolation via env (GIT_CONFIG_COUNT=4) so arg[0] remains the subcommand for legacy test mocks.
    const options = { cwd, timeout: 5000, env: isolatedGitEnv() };
    const status = await execCommand("git", ["status", "--porcelain=v2", "--branch"], options).catch(() => undefined);
    if (!status) return;
    const branch = /^# branch\.head (.+)$/m.exec(status.stdout)?.[1];
    const headSha = /^# branch\.oid ([0-9a-f]+)$/m.exec(status.stdout)?.[1];
    const dirty = /^[12u?] /m.test(status.stdout);
    const diff = dirty && headSha ? await execCommand("git",
      ["diff", "--shortstat", "--no-ext-diff", "--no-textconv", "HEAD", "--"], options).catch(() => undefined) : undefined;
    const diffStat = diff?.stdout.trim().slice(0, 240);
    return { branch, headSha, dirty, diffStat: diffStat || undefined };
  }

  async cancelAgent(agentId: string, { archive }: { archive: boolean }) {
    const path = await executable("paseo", this.policy.paseoPath);
    if (!path) throw new Error("Configure the absolute Paseo executable.");
    await execCommand(path, ["agent", "stop", agentId], { timeout: 15000 });
    if (archive) await (await this.#api()).agents.ref(agentId).archive();
  }

  async deliverWakeup(agentId: string, summary: string) {
    const api = await this.#api();
    await api.agents.ref(agentId).send(summary, { activeTurnBehavior: "queue" });
  }

  async listProjects() {
    const api = await this.#api();
    const { projects } = await api.projects.list();
    return projects.map(project => ({
      projectId: project.projectId, name: project.projectCustomName ?? project.projectDisplayName,
      rootPath: project.projectRootPath,
    }));
  }

  async getNodeCapabilities(includeBases = false) {
    const api = await this.#api();
    const [projects, available, { config }] = await Promise.all([
      this.listProjects(), api.providers.listAvailable(), api.config.get(),
    ]);
    const eligible = await Promise.all(available.providers.filter(row => row.available).map(async row => {
      const modes = (await api.providers.listModes?.(row.provider).catch(() => undefined))?.modes?.map(m => m.id) ?? [];
      return unattendedMode({ allowUnattended: false }, modes) ? [{ id: row.provider }] : [];
    }));
    const bases: Record<string, string> = {};
    if (includeBases) await Promise.all(projects.filter(project => this.meshProjects().includes(project.projectId)).map(async project => {
      if (!project.rootPath || !isAbsolute(project.rootPath)) return;
      const head = await execCommand("git", ["rev-parse", "--verify", "HEAD^{commit}"],
        { cwd: project.rootPath, timeout: 5000, env: isolatedGitEnv() }).catch(() => undefined);
      const sha = head?.stdout.trim();
      if (sha && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(sha)) bases[project.projectId] = sha;
    }));
    return {
      runtime: this.runtimeName, version: "0.0.0",
      placement: { ...(includeBases && { bases }), tools: Object.keys(bases).length ? ["git"] : [], providers: eligible.flat() },
      providers: available.providers.filter(row => row.available).map(row => row.provider),
      profiles: (config.agentProfiles ?? []).map(({ id }) => ({ id })),
      allowlistedProjects: projects, supportsNativePairing: this.policy.pairing.mode !== "off",
    };
  }

  async listWorkspaces(filter: { projectId: string }) {
    const api = await this.#api();
    const rows: HostWorkspace[] = [];
    let cursor: string | undefined;
    for (;;) {
      const { entries, pageInfo } = await api.workspaces.list({ filter, page: { limit: 100, cursor } });
      for (const row of entries) {
        rows.push({
          workspaceId: row.id, name: row.name, projectId: row.projectId,
          cwd: row.workspaceDirectory ?? row.projectRootPath, ...(row.branch ? { branch: row.branch } : {}),
        });
      }
      if (!pageInfo.hasMore) return rows;
      if (!pageInfo.nextCursor || cursor === pageInfo.nextCursor) throw new Error("Invalid workspace page.");
      cursor = pageInfo.nextCursor;
    }
  }
}
