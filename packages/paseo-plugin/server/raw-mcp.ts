import { lstat } from "node:fs/promises";
import { join } from "node:path";
import { executable } from "./executable";
import type { PluginSessionOpenRequest } from "@getpaseo/plugin/server";
import type { MeshSettings } from "../shared/settings";
import { nodeDirectory } from "./discovery";

/** Optional raw MCP stdio to the local node for unwrapped interactive sessions on Unix sockets. */
export class RawMeshMcp {
  #command?: Promise<string | null>;

  configure(values: MeshSettings) {
    this.#command = executable("agentmesh-node", values.nodePath);
  }

  async attach(request: PluginSessionOpenRequest, values: MeshSettings | undefined) {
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
