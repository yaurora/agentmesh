import type { IncomingMessage, ServerResponse } from "node:http";
import type { InspectionConfig } from "../mcp/bridge.js";

export async function handleA2A(req: IncomingMessage, res: ServerResponse, config: InspectionConfig, peerId?: string) {
  res.setHeader("content-type", "application/json");
  if (req.method === "GET" && req.url === "/a2a/.well-known/agent-card.json") {
    // The node rewrites interfaces relative to target_url. Never echo Host or project paths.
    return res.end(JSON.stringify({
      name: "Agent Mesh Bridge", description: "Delegate coding tasks to allowed projects.",
      version: "1.0", supportedInterfaces: [{
        url: `http://127.0.0.1:${req.socket.localPort}/a2a`, protocolBinding: "JSONRPC", protocolVersion: "1.0",
      }],
      capabilities: { streaming: false, pushNotifications: false },
      defaultInputModes: ["text/plain"], defaultOutputModes: ["text/plain", "application/json"],
      skills: config.allowedProjectIds.map(id => ({
        id: "code-task:" + id, name: "Code task for " + id, tags: ["code"],
        description: "Send a prompt with metadata.projectId set to " + id + ".",
      })),
    }));
  }
  res.writeHead(404).end();
}
