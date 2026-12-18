import { isAbsolute, join } from "node:path";
import { stringify } from "yaml";
import { z } from "zod";
import { anchorPeerIdSchema, publicKeySchema } from "@agentmesh/core";

export const configSchema = z.strictObject({
  anchorPeerId: anchorPeerIdSchema, port: z.int().min(1).max(65535),
  operators: z.array(z.tuple([anchorPeerIdSchema, publicKeySchema])).min(1).max(256),
}).refine(c => new Set([c.anchorPeerId, ...c.operators.map(([peer]) => peer)]).size === c.operators.length + 1);
export type AnchorConfig = z.infer<typeof configSchema>;

export function generateAnchorNodeConfig(dataDir: string, port: number) {
  if (!isAbsolute(dataDir)) throw new Error("Use an absolute data directory.");
  return stringify({ version: "v1alpha1", services: [{
    type: "mcp", name: "anchor", target_url: "http://127.0.0.1:" + configSchema.shape.port.parse(port) + "/mcp",
    target_auth_path: join(dataDir, "bridge.token"),
  }] });
}

function posixQuote(value: string) {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

export function deploymentTemplates(dataDir: string, executable = "/usr/local/bin/agentmesh-anchor") {
  const args = [executable, "start", "--data-dir", dataDir];
  if (![dataDir, executable].every(path => isAbsolute(path) && !path.split(/[\\/]/).includes("..") &&
      /^(?:[a-zA-Z]:)?[\w./\\ -]+$/.test(path))) {
    throw new Error("Use absolute deployment paths without special characters.");
  }
  return {
    "agentmesh-anchor.service": [
      "[Unit]", "Description=AgentMesh Delivery Anchor", "[Service]", "Type=simple", "UMask=0077",
      "ExecStart=" + args.map(arg => JSON.stringify(arg)).join(" "), "Restart=on-failure", "[Install]", "WantedBy=default.target", "",
    ].join("\n"),
    "org.agentmesh.anchor.plist": [
      '<?xml version="1.0" encoding="UTF-8"?>', '<plist version="1.0"><dict>',
      "<key>Label</key><string>org.agentmesh.anchor</string>", "<key>ProgramArguments</key><array>",
      ...args.map(arg => "<string>" + arg + "</string>"), "</array><key>RunAtLoad</key><true/>",
      "<key>KeepAlive</key><true/></dict></plist>", "",
    ].join("\n"),
    "cloudflare.sh": "#!/bin/sh\nexec agentmesh-one --tunnel cloudflare --no-join-token\n",
    "node-resilient.sh": [
      "#!/bin/sh",
      "exec agentmesh-node run \\",
      `  --config ${posixQuote(join(dataDir, "agentmesh-node.yaml"))} \\`,
      '  --bind-addr "" \\',
      "  --listen /ip4/0.0.0.0/udp/0/quic-v1 \\",
      "  --listen /ip4/0.0.0.0/tcp/0 \\",
      "  --reachability private \\",
      "  --announce-private=false \\",
      '  --monitor-interval 15s "$@"',
      "",
    ].join("\n"),
  };
}
