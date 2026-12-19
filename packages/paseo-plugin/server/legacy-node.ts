import { MeshError, requireExternalNodeBinding, startLegacyNode, type NodeConfig } from "@agentmesh/core";
import { execFile } from "node:child_process";
import { lstat } from "node:fs/promises";
import { createConnection } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { lastAddressRejection } from "./discovery";
import { acquireRuntime } from "./managed-runtime";

export type LegacyNodeFailure = "LEGACY_HUB_UNAVAILABLE" | "LEGACY_NODE_NOT_READY" | "EXTERNAL_PROFILE_UNVERIFIED" | "INSTALL_FAILED";

const LABEL = "io.github.yaurora.agentmesh.node";
const RETRY_DELAYS_MS = [1_500, 3_000, 5_000, 10_000, 30_000];
const COOLDOWN_MS = 1_000;

type Session = Awaited<ReturnType<typeof startLegacyNode>>;

export interface LegacyNodeOptions {
  dir: string;
  pluginDir: string;
  config: NodeConfig;
  onChange: () => void;
}

const runExecFile = promisify(execFile);

function errorCode(error: unknown): unknown {
  return typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
}

function isMissingLaunchAgent(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const code = "code" in error ? error.code : undefined;
  const stderr = "stderr" in error ? error.stderr : undefined;
  return code === 113 && typeof stderr === "string" && stderr.includes(`Could not find service "${LABEL}"`);
}

async function noLocalHub(): Promise<boolean> {
  try {
    await lstat(join(homedir(), "Library", "Application Support", "agentmesh-one"));
    return false;
  } catch (error) {
    return errorCode(error) === "ENOENT";
  }
}

async function pinnedCertificate(dir: string): Promise<boolean> {
  const owner = process.geteuid?.();
  if (owner === undefined) return false;
  try {
    const stat = await lstat(join(dir, "hub.crt"));
    return stat.isFile() && stat.uid === owner && stat.nlink === 1 &&
      !(stat.mode & 0o022) && stat.size > 0 && stat.size <= 65_536;
  } catch {
    return false;
  }
}

async function socketInactive(dir: string, signal: AbortSignal): Promise<boolean> {
  const owner = process.geteuid?.();
  if (owner === undefined || signal.aborted) return false;
  const socketPath = join(dir, "agentmesh.sock");
  let stat;
  try {
    stat = await lstat(socketPath);
  } catch (error) {
    return errorCode(error) === "ENOENT";
  }
  if (!stat.isSocket() || stat.uid !== owner || (stat.mode & 0o777) !== 0o600) return false;

  return new Promise<boolean>(resolve => {
    let settled = false;
    const socket = createConnection(socketPath);
    const finish = (result: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      socket.destroy();
      resolve(result);
    };
    const onAbort = () => finish(false);
    const timer = setTimeout(() => finish(false), 1_500);
    timer.unref?.();
    signal.addEventListener("abort", onAbort, { once: true });
    socket.once("connect", () => finish(false));
    socket.once("error", (error: unknown) => {
      const code = errorCode(error);
      finish(code === "ECONNREFUSED" || code === "ENOENT");
    });
  });
}

async function launchAgentMissing(signal: AbortSignal): Promise<boolean> {
  const plist = join(homedir(), "Library", "LaunchAgents", `${LABEL}.plist`);
  try {
    await lstat(plist);
    return false;
  } catch (error) {
    if (errorCode(error) !== "ENOENT") return false;
  }
  const uid = process.getuid?.();
  if (uid === undefined || signal.aborted) return false;
  try {
    await runExecFile("/bin/launchctl", ["print", `gui/${uid}/${LABEL}`], {
      encoding: "utf8",
      timeout: 3_000,
      maxBuffer: 65_536,
      env: { PATH: "/usr/bin:/bin" },
      signal,
    });
    return false;
  } catch (error) {
    if (signal.aborted) return false;
    return isMissingLaunchAgent(error);
  }
}

async function eligible(dir: string, config: NodeConfig, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted || process.platform !== "darwin" || process.arch !== "arm64") return false;
  try {
    await requireExternalNodeBinding(dir, config);
  } catch {
    return false;
  }
  return inactiveFollower(dir, signal);
}

export async function inactiveFollower(dir: string, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted || process.platform !== "darwin" || process.arch !== "arm64") return false;
  if (!(await pinnedCertificate(dir))) return false;
  if (signal.aborted || (await lastAddressRejection(dir))) return false;
  if (signal.aborted || !(await noLocalHub())) return false;
  if (signal.aborted || !(await socketInactive(dir, signal))) return false;
  if (signal.aborted || !(await launchAgentMissing(signal))) return false;
  return !signal.aborted;
}

export class LegacyNode {
  private controller?: AbortController;
  private job?: Promise<void>;
  private session?: Session;
  private peer?: string;
  private stateFailure?: LegacyNodeFailure;
  private isBlocked = false;
  private attempt = 0;
  private retryTimer?: ReturnType<typeof setTimeout>;
  private lastAttemptEndedAt = 0;
  private lastOptions?: LegacyNodeOptions;
  private stopping: Promise<void> = Promise.resolve();

  get peerId(): string | undefined { return this.peer; }
  get failure(): LegacyNodeFailure | undefined { return this.stateFailure; }
  get running(): boolean { return !!this.session; }
  get blocked(): boolean { return this.isBlocked; }

  private clearTimer() {
    if (!this.retryTimer) return;
    clearTimeout(this.retryTimer);
    this.retryTimer = undefined;
  }

  noteReady() {
    if (this.isBlocked) return;
    this.clearTimer();
    this.attempt = 0;
    if (!this.session) this.stateFailure = undefined;
  }

  retry() {
    if ((this.stateFailure === "LEGACY_HUB_UNAVAILABLE" || this.stateFailure === "LEGACY_NODE_NOT_READY" ||
        this.stateFailure === "INSTALL_FAILED") &&
        !this.job && !this.session && !this.isBlocked && this.lastOptions) {
      this.clearTimer();
      this.ensure(this.lastOptions, true);
    }
  }

  cancel(): Promise<void> {
    this.clearTimer();
    const controller = this.controller;
    this.controller = undefined;
    controller?.abort();
    const running = this.job;
    this.job = undefined;
    const active = this.session;
    this.session = undefined;
    this.peer = undefined;
    this.stateFailure = undefined;
    this.isBlocked = false;
    this.attempt = 0;
    this.lastAttemptEndedAt = 0;
    this.lastOptions = undefined;
    this.stopping = this.stopping.then(async () => {
      await running?.catch(() => {});
      await active?.stop().catch(() => {});
    });
    return this.stopping;
  }

  ensure(options: LegacyNodeOptions, force = false) {
    this.lastOptions = options;
    if (process.platform !== "darwin" || process.arch !== "arm64") return;
    if (this.job || this.session || this.isBlocked) return;
    if (!force && (this.retryTimer || Date.now() - this.lastAttemptEndedAt < COOLDOWN_MS)) return;
    this.clearTimer();

    const controller = new AbortController();
    this.controller = controller;
    const { signal } = controller;

    const done = (async () => {
      await this.stopping;
      if (signal.aborted || this.controller !== controller || this.session) return;

      if (!(await eligible(options.dir, options.config, signal))) {
        if (!signal.aborted && this.controller === controller && this.stateFailure) {
          this.stateFailure = undefined;
          options.onChange();
        }
        return;
      }

      let nodePath: string;
      try {
        ({ nodePath } = await acquireRuntime(join(options.pluginDir, "runtime"), signal));
      } catch {
        if (signal.aborted || this.controller !== controller) return;
        this.stateFailure = "INSTALL_FAILED";
        this.scheduleRetry(options, controller);
        options.onChange();
        return;
      }

      if (signal.aborted || this.controller !== controller) return;
      if (!(await eligible(options.dir, options.config, signal))) {
        if (!signal.aborted && this.controller === controller && this.stateFailure) {
          this.stateFailure = undefined;
          options.onChange();
        }
        return;
      }

      let session: Session;
      try {
        session = await startLegacyNode({
          dataDir: options.dir,
          nodePath,
          signal,
          config: options.config,
          canStart: checkSignal => eligible(options.dir, options.config, checkSignal),
        });
      } catch (error) {
        if (signal.aborted || this.controller !== controller) return;
        if (error instanceof MeshError && (error.code === "UNREACHABLE" || error.code === "UNREADY")) {
          this.stateFailure = error.code === "UNREADY" ? "LEGACY_NODE_NOT_READY" : "LEGACY_HUB_UNAVAILABLE";
          this.scheduleRetry(options, controller);
        } else {
          this.stateFailure = "EXTERNAL_PROFILE_UNVERIFIED";
          this.isBlocked = true;
        }
        options.onChange();
        return;
      }

      if (signal.aborted || this.controller !== controller) {
        await session.stop().catch(() => {});
        return;
      }
      this.session = session;
      this.peer = session.peerId;
      this.stateFailure = undefined;
      this.attempt = 0;
      const onExit = () => {
        if (signal.aborted || this.controller !== controller || this.session !== session) return;
        this.clearTimer();
        this.session = undefined;
        this.peer = undefined;
        this.isBlocked = true;
        this.stateFailure = "EXTERNAL_PROFILE_UNVERIFIED";
        options.onChange();
      };
      void session.done.then(onExit, onExit);
      options.onChange();
    })().finally(() => {
      if (this.job === done) this.job = undefined;
      this.lastAttemptEndedAt = Date.now();
    });

    this.job = done;
  }

  private scheduleRetry(options: LegacyNodeOptions, controller: AbortController) {
    const delay = RETRY_DELAYS_MS[Math.min(this.attempt, RETRY_DELAYS_MS.length - 1)]!;
    this.attempt += 1;
    this.clearTimer();
    this.retryTimer = setTimeout(() => {
      this.retryTimer = undefined;
      if (this.controller === controller && !controller.signal.aborted) {
        this.ensure(options, true);
      }
    }, delay);
    this.retryTimer.unref?.();
  }
}
