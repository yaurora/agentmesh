import { executable } from "./executable";
import type { PluginSessionOpenRequest } from "@getpaseo/plugin/server";
import type { PaseoApi } from "@getpaseo/client";
import type { MeshSettings } from "../shared/settings";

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
    const raw = request.purpose !== "history" && values?.exposeRawMeshMcp &&
      request.capabilities.mcpServers && !Object.hasOwn(request.mcpServers, "agentmesh");
    if (!wrap && !raw) return request;
    if (wrap && request.wrap) throw new Error("Mesh launch wrap conflicts with another plugin.");
    if (wrap && !this.#supported.has(request.provider)) {
      throw new Error("No confirmed launchWrap support. Check the provider and retry once its snapshot is available.");
    }
    const command = values && await this.#command;
    if (!command) throw new Error("Check the absolute agentmesh-node executable path in Mesh settings.");
    const launch = { ...request };
    if (wrap) launch.wrap = [command, "wrap", "--"];
    if (raw) launch.mcpServers = {
      ...request.mcpServers, agentmesh: { type: "stdio", command, args: ["mcp-stdio"] },
    };
    return launch;
  }
}
