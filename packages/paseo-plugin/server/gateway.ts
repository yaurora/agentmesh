import { lstat } from "node:fs/promises";
import { join } from "node:path";
import { executable } from "./executable";
import type { PluginSessionOpenRequest } from "@getpaseo/plugin/server";
import type { PaseoApi } from "@getpaseo/client";
import type { MeshSettings } from "../shared/settings";
import { nodeDirectory } from "./discovery";

/**
 * ADR-0010: Sessions run directly on each machine's own signed-in Paseo providers.
 * Legacy gateway wrap settings are ignored with a one-time non-blocking notice and never fail a launch.
 */
export class Gateway {
  #command?: Promise<string | null>;
  #retiredNoticed = false;

  configure(values: MeshSettings) {
    this.#command = executable("agentmesh-node", values.nodePath);
  }

  /** Retained as a no-op so host startup hooks never block on gateway capabilities. */
  warm(_api: PaseoApi) {}

  dispose() {}

  get retiredNoticeShown() {
    return this.#retiredNoticed;
  }

  async launch(request: PluginSessionOpenRequest, values: MeshSettings | undefined) {
    const legacyWrap = values?.enableGatewayWrap || request.metadata["agentmesh.wrap"] === true;
    if (legacyWrap && !this.#retiredNoticed) {
      this.#retiredNoticed = true;
      console.info({
        component: "agentmesh",
        message: "Legacy LLM gateway wrap settings are retired under ADR-0010 and ignored; launching on machine-native providers.",
      });
    }
    // Optional raw MCP stdio remains available for unwrapped interactive sessions on Unix sockets.
    const raw = !request.wrap && request.purpose !== "history" && values?.exposeRawMeshMcp &&
      request.capabilities.mcpServers && !Object.hasOwn(request.mcpServers, "agentmesh") &&
      values.nodeTransport !== "tcp" && process.platform !== "win32";
    if (!raw) return request;
    const dir = values?.nodeDataDir ?? nodeDirectory();
    const socket = await lstat(join(dir, "agentmesh.sock")).catch(() => undefined);
    if (!socket?.isSocket() || socket.uid !== process.geteuid!() || (socket.mode & 0o777) !== 0o600) return request;
    const command = values && await this.#command;
    if (!command) return request;
    return {
      ...request,
      mcpServers: {
        ...request.mcpServers,
        agentmesh: { type: "stdio" as const, command, args: ["mcp-stdio", "--data-dir", dir, "--auto-start=false"] },
      },
    };
  }
}
