import { repairLocalEnrollment, requireExternalNodeBinding, type AgentMeshClient } from "@agentmesh/core";
import { execFile } from "node:child_process";
import { lstat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { MeshSettings, RepairState } from "../shared/settings";
import { lastAddressRejection } from "./discovery";
import { acquireRuntime } from "./managed-runtime";

const label = "io.github.yaurora.agentmesh.node";

function requireBinding(value: unknown): asserts value {
  if (!value) throw new Error("Cannot verify the local node service.");
}

// The node log is only a symptom. Select the destination exclusively from the
// owner's dedicated job, and let Core prove continuity with the local hub.
async function destination(dir: string, values: MeshSettings, pluginDir: string, signal: AbortSignal) {
  const home = homedir();
  const executable = join(home, ".local", "bin", "agentmesh-node");
  const config = join(dir, "agentmesh-node.yaml");
  requireBinding(dir === join(home, "Library", "Application Support", "agentmesh-paseo") &&
    values.nodeTransport !== "tcp" && (!values.nodePath || values.nodePath === executable) &&
    (!values.nodeConfigPath || values.nodeConfigPath === config) && await lastAddressRejection(dir));
  await requireExternalNodeBinding(dir, { ...values, tokenPath: join(pluginDir, "bridge.token") });
  const folder = join(home, "Library", "LaunchAgents");
  const path = join(folder, label + ".plist");
  const parent = await lstat(folder), file = await lstat(path);
  requireBinding(parent.isDirectory() && parent.uid === process.geteuid!() && !(parent.mode & 0o022) &&
    file.isFile() && file.uid === parent.uid && (file.mode & 0o7777) === 0o600 &&
    file.nlink === 1 && file.size > 0 && file.size <= 65536);
  const { stdout } = await promisify(execFile)("/usr/bin/plutil", ["-convert", "json", "-o", "-", "--", path],
    { encoding: "utf8", timeout: 3000, maxBuffer: 131072, env: { PATH: "/usr/bin:/bin" }, signal });
  const after = await lstat(path);
  requireBinding(file.dev === after.dev && file.ino === after.ino && file.ctimeMs === after.ctimeMs);
  const job = JSON.parse(stdout);
  const args = job.ProgramArguments;
  requireBinding(job.Label === label && job.KeepAlive === true && (!job.Program || job.Program === executable) &&
    Array.isArray(args) && args.every(arg => typeof arg === "string") && args[0] === executable && args[1] === "run");
  function flag(name: string): string {
    const matches = (args as string[]).flatMap((arg, i) => {
      const match = /^--?([^=]+)(?:=(.*))?$/.exec(arg);
      return match?.[1] === name ? [match[2] ?? args[i + 1]] : [];
    });
    requireBinding(matches.length === 1 && matches[0]);
    return matches[0];
  }
  requireBinding(flag("data-dir") === dir && flag("config") === config && flag("ca-cert") === join(dir, "hub.crt"));
  const url = flag("control-plane").replace(/\/$/, "");
  requireBinding(/^https:\/\/[a-z0-9][a-z0-9-]{0,62}\.local:\d{1,5}$/i.test(url));
  // Stock compares the saved address case-sensitively, even for mDNS names.
  return url;
}

export class NodeRepair {
  private job?: { controller: AbortController; done: Promise<void> };
  private peer?: string;
  private failed = false;
  private verifyUntil = 0;

  get renewed() { return !!this.peer; }

  cancel() {
    this.job?.controller.abort();
    this.peer = undefined;
    this.failed = false;
    return this.job?.done;
  }

  async check(start: boolean, client: AgentMeshClient | null | undefined, values: MeshSettings | undefined,
    dir: string, pluginDir: string, mismatch: boolean): Promise<RepairState> {
    if (this.job) return "repairing";
    if (!client || !values || process.platform !== "darwin" || process.arch !== "arm64") return "unavailable";
    if (this.peer) {
      const status = client.status();
      const pending = Date.now() < this.verifyUntil ? "waiting" : "unverified";
      if (!status.ready) return pending;
      const info = await client.meshInfo().catch(() => null);
      if (status.localPeerId !== this.peer || (info?.peer_id && info.peer_id !== this.peer)) return "unverified";
      return info?.peer_id === this.peer && info?.attached_routers.length ? "connected" : pending;
    }
    if (!mismatch) return "unavailable";
    if (!start) return this.failed ? "failed" : "available";

    const controller = new AbortController();
    const { signal } = controller;
    const done = (async () => {
      const controlPlaneUrl = await destination(dir, values, pluginDir, signal);
      const { nodePath } = await acquireRuntime(join(pluginDir, "runtime"), signal);
      requireBinding(await destination(dir, values, pluginDir, signal) === controlPlaneUrl &&
        client.status().error?.code === "UNREACHABLE" && !signal.aborted);
      const hubDir = join(homedir(), "Library", "Application Support", "agentmesh-one");
      const { peerId } = await repairLocalEnrollment({ dataDir: dir, hubDir, nodePath, controlPlaneUrl, signal });
      if (!signal.aborted) {
        this.peer = peerId;
        this.verifyUntil = Date.now() + 60_000;
        await client.refresh().catch(() => {});
      }
    })().catch(() => {
      if (!signal.aborted) this.failed = true;
    }).finally(() => { this.job = undefined; });
    this.job = { controller, done };
    return "repairing";
  }
}
