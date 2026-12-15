import type { HostRuntimeAdapter, HostWorkspace } from "@agentmesh/core";
import { createPaseoClient, type PaseoApi, type PaseoClient } from "@getpaseo/client";
import { execCommand } from "@getpaseo/plugin/server";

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

export class PaseoRuntimeAdapter implements HostRuntimeAdapter {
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

  async listProjects() {
    const api = await this.#api();
    const { projects } = await api.projects.list();
    return projects.map(project => ({
      projectId: project.projectId, name: project.projectCustomName ?? project.projectDisplayName,
      rootPath: project.projectRootPath,
    }));
  }

  async getNodeCapabilities() {
    const api = await this.#api();
    const [projects, available, { config }] = await Promise.all([
      this.listProjects(), api.providers.listAvailable(), api.config.get(),
    ]);
    return {
      runtime: this.runtimeName, version: "0.0.0",
      providers: available.providers.filter(row => row.available).map(row => row.provider),
      profiles: (config.agentProfiles ?? []).map(({ id }) => ({ id })),
      allowlistedProjects: projects, supportsNativePairing: false,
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
