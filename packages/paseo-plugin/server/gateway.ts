import { lstat } from "node:fs/promises";
import { join } from "node:path";
import { executable } from "./executable";
import { execCommand, type PluginSessionOpenRequest } from "@getpaseo/plugin/server";
import type { PaseoApi } from "@getpaseo/client";
import type { MeshSettings } from "../shared/settings";
import { nodeDirectory } from "./discovery";

export class Gateway {
  #command?: Promise<string | null>;
  #supported = new Set<string>();
  #loading = false;
  #unsubscribe?: () => void;

  configure(values: MeshSettings) {
    this.#command = executable("agentmesh-node", values.nodePath);
  }

  warm(api: PaseoApi) {
    if (this.#loading || this.#unsubscribe || !api.providers?.snapshot) return;
    this.#loading = true;
    const apply = ({ entries }: { entries: { provider: string; launchWrap?: boolean }[] }) => {
      this.#supported = new Set(entries.filter(row => row.launchWrap === true).map(row => row.provider));
    };
    // Do not hold an agent open waiting for provider discovery.
    void api.providers.snapshot().then(snapshot => {
      if (!this.#loading) return;
      apply(snapshot);
      this.#unsubscribe = api.providers.subscribe?.(apply) ?? (() => {});
    }).catch(() => this.#supported.clear()).finally(() => { this.#loading = false; });
  }

  dispose() {
    this.#loading = false;
    this.#unsubscribe?.();
  }

  async launch(request: PluginSessionOpenRequest, values: MeshSettings | undefined) {
    const wrap = values?.enableGatewayWrap || request.metadata["agentmesh.wrap"] === true;
    // mcp-stdio otherwise falls back to a standalone HTTP gateway, not the plugin's mTLS transport.
    const raw = !wrap && !request.wrap && request.purpose !== "history" && values?.exposeRawMeshMcp &&
      request.capabilities.mcpServers && !Object.hasOwn(request.mcpServers, "agentmesh") &&
      values.nodeTransport !== "tcp" && process.platform !== "win32";
    const dir = values?.nodeDataDir ?? nodeDirectory();
    if (raw) {
      const socket = await lstat(join(dir, "agentmesh.sock")).catch(() => undefined);
      if (!socket?.isSocket() || socket.uid !== process.geteuid!() || (socket.mode & 0o777) !== 0o600) return request;
    }
    if (!wrap && !raw) return request;
    if (wrap && request.wrap) throw new Error("Mesh launch wrap conflicts with another plugin.");
    if (wrap && !this.#supported.has(request.provider)) {
      throw new Error("No confirmed launchWrap support. Check the provider and retry once its snapshot is available.");
    }
    const command = values && await this.#command;
    if (!command) throw new Error("Check the absolute agentmesh-node executable path in Mesh settings.");
    const launch = { ...request };
    if (wrap) {
      if (request.provider === "codex") {
        // A stock wrapper sets OPENAI_BASE_URL, which the built-in Codex provider can ignore.
        const version = await execCommand(command, ["wrap", "--version"], { timeout: 2000 })
          .then(({ stdout }) => stdout.trim(), () => "");
        if (version !== "wrap version codex-responses-v1") {
          throw new Error("Codex gateway routing requires the agentmesh-node Codex patch. Check the node executable in Mesh settings.");
        }
        launch.env = { ...request.env, AGENTMESH_EXPECTED_CLIENT: "codex",
          AGENTMESH_DATA_DIR: dir };
      }
      launch.wrap = [command, "wrap", "--"];
    }
    if (raw) launch.mcpServers = {
      ...request.mcpServers, agentmesh: { type: "stdio", command, args: ["mcp-stdio", "--data-dir", dir, "--auto-start=false"] },
    };
    return launch;
  }
}
