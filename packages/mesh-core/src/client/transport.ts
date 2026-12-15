import { execFile } from "node:child_process";
import { X509Certificate } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open } from "node:fs/promises";
import { get as httpGet, type IncomingMessage } from "node:http";
import { get as httpsGet, type RequestOptions } from "node:https";
import { join } from "node:path";
import { promisify } from "node:util";
import { httpError, invalidResponse, MeshError } from "./errors.js";

export type MeshConnection = { dataDir: string } & (
  | { transport?: "unix"; port?: never }
  | { transport: "tcp"; port?: number }
);

const credentials = {
  token: "api-token", key: "mesh-client-key.pem", cert: "mesh-client.pem", ca: "mesh-ca.pem",
} as const;

// Windows stat mode bits don't represent access by other SIDs.
const checkAcl = `
$ErrorActionPreference = 'Stop'
$sid = [System.Security.Principal.SecurityIdentifier]
$user = [System.Security.Principal.WindowsIdentity]::GetCurrent().User
foreach ($name in @('${Object.values(credentials).join("', '")}')) {
  $acl = Get-Acl -LiteralPath (Join-Path $env:MESH_DATA_DIR $name)
  if ($acl.GetOwner($sid) -ne $user) { exit 1 }
  $allowed = $acl.GetAccessRules($true, $true, $sid) | Where-Object { $_.AccessControlType -eq 'Allow' }
  if (!$allowed -or ($allowed | Where-Object { $_.IdentityReference -ne $user })) { exit 1 }
}
`;

async function credential(dir: string, kind: keyof typeof credentials): Promise<string> {
  const name = credentials[kind];
  const path = join(dir, name);
  try {
    if (!(await lstat(path)).isFile()) throw new Error();
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = await file.stat();
      const secret = kind === "token" || kind === "key";
      if (!stat.isFile() || stat.size > (secret ? 8192 : 65536)) throw new Error();
      if (process.platform !== "win32") {
        const unsafe = secret ? (stat.mode & 0o777) !== 0o600 : (stat.mode & 0o022) !== 0;
        if (stat.uid !== process.geteuid!() || unsafe) throw new Error();
      }
      return await file.readFile("utf8");
    } finally {
      await file.close();
    }
  } catch {
    throw new MeshError("PERMISSIONS", `Check ${name} in the node data directory, its owner and permissions (0600 for secrets).`);
  }
}

export async function connect(config: MeshConnection): Promise<RequestOptions> {
  const transport = config.transport ?? (process.platform === "win32" ? "tcp" : "unix");
  if (transport === "unix") {
    const socketPath = join(config.dataDir, "agentmesh.sock");
    try {
      const stat = await lstat(socketPath);
      if (!stat.isSocket() || stat.uid !== process.geteuid!() || (stat.mode & 0o777) !== 0o600) throw new Error();
      return { socketPath };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        throw new MeshError("UNREACHABLE", "Start agentmesh-node and check the agentmesh.sock location.");
      }
      throw new MeshError("PERMISSIONS", "Check agentmesh.sock ownership and mode 0600.");
    }
  }

  if (process.platform === "win32") {
    try {
      await promisify(execFile)("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", checkAcl], {
        env: { ...process.env, MESH_DATA_DIR: config.dataDir }, timeout: 5000, windowsHide: true,
      });
    } catch {
      throw new MeshError("PERMISSIONS", "Check PowerShell and owner-only ACLs on api-token and the mesh certificate and key files.");
    }
  }
  const token = (await credential(config.dataDir, "token")).trim();
  if (!/^[!-~]+$/.test(token)) {
    throw new MeshError("INVALID_TOKEN", "Replace the empty or invalid agentmesh-node api-token.");
  }
  const ca = await credential(config.dataDir, "ca");
  const cert = await credential(config.dataDir, "cert");
  const key = await credential(config.dataDir, "key");
  try {
    // RFC 5280: an explicit EKU must allow client authentication or any usage.
    const usages = new X509Certificate(cert).keyUsage;
    if (usages && !usages.includes("1.3.6.1.5.5.7.3.2") && !usages.includes("2.5.29.37.0")) throw new Error();
    if (!ca.trim() || !key.trim()) throw new Error();
  } catch {
    throw new MeshError("TLS_ERROR", "Check the mesh CA and matching client certificate and private key.");
  }
  return {
    hostname: "127.0.0.1", port: config.port ?? 8080,
    ca, cert, key, minVersion: "TLSv1.2", rejectUnauthorized: true,
    headers: { "X-Mesh-Authentication": `Bearer ${token}` },
  };
}

export async function request(options: RequestOptions, path: string, refreshSignal: AbortSignal): Promise<unknown> {
  const route = path.startsWith("/mesh/peer/") ? "/mesh/peer/{peer-id}/evidence" : path.split("?")[0]!;
  try {
    const response = await new Promise<IncomingMessage>((resolve, reject) => {
      const get = options.socketPath ? httpGet : httpsGet;
      const signal = AbortSignal.any([refreshSignal, AbortSignal.timeout(15_000)]);
      get({ ...options, path, agent: false, signal }, resolve).on("error", reject);
    });
    if (response.statusCode !== 200) {
      response.destroy();
      throw httpError(route, response.statusCode!);
    }
    if (route === "/healthz" || route === "/readyz") {
      response.destroy();
      return;
    }
    const chunks: Buffer[] = [];
    let bytes = 0;
    for await (const chunk of response) {
      bytes += chunk.length;
      if (bytes > 1_048_576) invalidResponse();
      chunks.push(chunk);
    }
    return JSON.parse(Buffer.concat(chunks, bytes).toString("utf8"));
  } catch (error) {
    // Never forward response bodies, request headers, or platform error details.
    if (error instanceof MeshError) throw error;
    if (error instanceof SyntaxError) invalidResponse();
    const code = (error as NodeJS.ErrnoException).code;
    if (options.cert && code && /^(ERR_(TLS|SSL|OSSL)|CERT_|UNABLE_|DEPTH_|SELF_SIGNED)/.test(code)) {
      throw new MeshError("TLS_ERROR", "Check mutual TLS, the trusted CA and the server certificate for 127.0.0.1.");
    }
    if (options.cert && code === "ECONNRESET") {
      throw new MeshError("UNREACHABLE", "Connection reset. Check agentmesh-node availability and client certificate trust.");
    }
    throw new MeshError("UNREACHABLE", `Cannot reach ${route}. Check agentmesh-node and its listener.`);
  }
}
