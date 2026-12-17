import { request as http, type IncomingMessage } from "node:http";
import { request as https, type RequestOptions } from "node:https";
import { httpError, invalidResponse, MeshError } from "./errors.js";

export type CredentialMode = "peer-bound-tar" | "stock-v04";

const lifetime = 300;
const biscuit = "urn:agentmesh:params:oauth:token-type:biscuit";

async function post(options: RequestOptions, path: string, form: Record<string, string>) {
  try {
    const send = options.socketPath ? http : https;
    const res = await new Promise<IncomingMessage>((resolve, reject) => {
      send({ ...options, path, method: "POST", signal: AbortSignal.timeout(5000), agent: false,
        headers: { ...options.headers, "content-type": "application/x-www-form-urlencoded" },
      }, resolve).on("error", reject).end(new URLSearchParams(form).toString());
    });
    if (res.statusCode !== 200) {
      res.destroy();
      if (path === "/oauth/token" && res.statusCode === 400) {
        throw new MeshError("INVALID_TOKEN", "Task exchange rejected. Check target peer ID and node support for peer-bound task credentials.", 400);
      }
      throw httpError(path, res.statusCode!);
    }
    let body = "";
    res.setEncoding("utf8");
    for await (const chunk of res) {
      body += chunk;
      if (body.length > 65_536) invalidResponse();
    }
    if (path === "/oauth/revoke") return;
    const data = JSON.parse(body);
    if (data?.issued_token_type !== biscuit || data.token_type !== "Bearer" ||
        !Number.isSafeInteger(data.expires_in) || data.expires_in < 1 || data.expires_in > lifetime ||
        typeof data.access_token !== "string" || !/^[A-Za-z0-9+/]+={0,2}$/.test(data.access_token)) invalidResponse();
    return { value: data.access_token as string, seconds: data.expires_in as number, peer: data.target_peer_id as unknown };
  } catch (error) {
    if (error instanceof MeshError) throw error;
    if (error instanceof SyntaxError) invalidResponse();
    throw new MeshError("UNREACHABLE", "Check agentmesh-node task credential access.");
  }
}

// Only explicit stock callers may omit peer binding. Both modes enforce the local route.
// Keep the token only for this RPC or stream, never in the durable task record.
export class TaskAccess {
  #active: { value: string; until: number; options: RequestOptions } | undefined;
  constructor(private readonly peer: string, private readonly protocol: "mcp" | "a2a",
              private readonly service: string, private readonly tool?: string,
              private readonly mode: CredentialMode = "peer-bound-tar") {
    if (mode !== "peer-bound-tar" && mode !== "stock-v04") invalidResponse();
    if (tool !== undefined && (typeof tool !== "string" || !/^[\w-][\w.-]{0,127}$/.test(tool))) invalidResponse();
    if (!/^[\w-]+$/.test(peer) || !/^[\w-][\w.-]*$/.test(service)) invalidResponse();
  }

  async authorize(options: RequestOptions, path: string): Promise<RequestOptions> {
    const root = `/mesh/${this.peer}/${this.protocol}/${this.service}`;
    if (/\.\.|[\\#\x00-\x1f\x7f]|%(?:2e|2f|5c)/i.test(path)) invalidResponse();
    if (path !== root && !path.startsWith(root + "/") && !path.startsWith(root + "?")) invalidResponse();
    if (!this.#active || this.#active.until <= Date.now()) {
      await this.revoke();
      const start = Date.now();
      const token = await post(options, "/oauth/token", {
        grant_type: "urn:ietf:params:oauth:grant-type:token-exchange", seal: "true",
        options: JSON.stringify({
          name: "agentmesh-task",
          ...(this.mode === "peer-bound-tar" ? { target_peer_id: this.peer } : {}),
          expire_time: new Date(start + lifetime * 1000).toISOString(),
          rules: [{ allowed_services: [this.protocol + "://" + this.service],
            operation: this.tool ? { allowed_tools: [this.tool] } : { allowed_methods: ["GET", "POST"] } }],
        }),
      });
      if (!token) invalidResponse();
      if (Buffer.from(token.value, "base64").toString("base64") !== token.value) invalidResponse();
      if ((this.mode === "peer-bound-tar" || token.peer !== undefined) && token.peer !== this.peer) {
        await post(options, "/oauth/revoke", { token: token.value });
        throw new MeshError("INVALID_TOKEN", "The node did not confirm the target peer. Check peer-bound task credential support.");
      }
      this.#active = { options, value: token.value, until: start + (token.seconds - 1) * 1000 };
    }
    return { ...options, headers: { ...options.headers, "X-Mesh-Authentication": "Bearer " + this.#active.value } };
  }

  async revoke() {
    const active = this.#active;
    if (!active) return;
    this.#active = undefined;
    await post(active.options, "/oauth/revoke", { token: active.value });
  }
}
