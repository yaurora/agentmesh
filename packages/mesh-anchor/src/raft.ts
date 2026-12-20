import { request } from "node:https";
import { MeshError, type RaftRegister } from "@agentmesh/core";
import { z } from "zod";

// Never coerce an etcd uint64 to a JavaScript number.
const id = z.string().regex(/^[1-9][0-9]{0,19}$/).refine(s => BigInt(s) <= 0xffffffffffffffffn);
const voter = z.strictObject({
  domain: z.string().regex(/^[a-z0-9_-]{1,128}$/),
  memberId: id,
  endpoint: z.string().max(512).refine(value => {
    try {
      const url = new URL(value);
      return url.protocol === "https:" && url.origin === value;
    } catch { return false; }
  }),
});
const cluster = z.strictObject({
  clusterId: id,
  voters: z.array(voter).length(3).refine(rows =>
    (["domain", "memberId", "endpoint"] as const).every(k => new Set(rows.map(row => row[k])).size === 3)),
});
export const raftClusterSchema = cluster.refine(({ voters }) => {
  const hosts = voters.map(v => new URL(v.endpoint).hostname.replace(/\.$/, ""));
  return new Set(hosts).size === 3 && hosts.every(host =>
    !/^(?:127\.|0\.|localhost$|\[::(?:1|ffff:.*)?\]$)/.test(host) && !host.endsWith(".localhost"));
});
const loopback = cluster.refine(c => c.voters.every(v => new URL(v.endpoint).hostname === "127.0.0.1"));
export type RaftCluster = z.infer<typeof raftClusterSchema>;

type Voter = RaftCluster["voters"][number];
type Credentials = { ca: Buffer; cert: Buffer; key: Buffer };
const header = z.object({ cluster_id: id, member_id: id });
const membership = z.object({
  members: z.array(z.object({ ID: id, isLearner: z.boolean().optional() })).length(3),
});
const range = z.object({
  count: z.enum(["0", "1"]).optional(),
  kvs: z.array(z.object({ key: z.string(), value: z.string(), mod_revision: id })).max(1).optional(),
});
const grant = z.object({ ID: id, TTL: id });
const transaction = z.object({
  succeeded: z.boolean().optional(), header: header.extend({ revision: id }),
  responses: z.array(z.union([z.object({ response_put: z.object({}) }), z.object({ response_range: range })])).optional(),
});

function unavailable(): never {
  throw new MeshError("UNREADY", "Cannot verify the configured three-voter Raft majority.", 503);
}

function encoded(text: string) { return Buffer.from(text).toString("base64"); }

/** The cluster is dedicated to mutually trusted authority processes. No worker receives these credentials. */
export class EtcdRaftRegister implements RaftRegister {
  readonly clusterId: string;
  readonly voters: RaftRegister["voters"];
  readonly #peers: readonly Voter[];
  readonly #credentials: Credentials;
  constructor(config: RaftCluster, tls: Credentials, mode?: "loopback-fixture") {
    const pins = (mode === "loopback-fixture" ? loopback : raftClusterSchema).parse(config);
    this.clusterId = pins.clusterId;
    this.#peers = pins.voters;
    this.voters = Object.freeze(pins.voters.map(({ domain, memberId }) => Object.freeze({ domain, memberId })));
    this.#credentials = { ca: Buffer.from(tls.ca), cert: Buffer.from(tls.cert), key: Buffer.from(tls.key) };
    if (Object.values(this.#credentials).some(bytes => !bytes.length)) unavailable();
  }

  private async post(peer: Voter, route: string, body: object): Promise<unknown> {
    const result = await new Promise<unknown>((resolve, reject) => {
      const req = request(peer.endpoint + "/v3/" + route, {
        ...this.#credentials, rejectUnauthorized: true, agent: false, signal: AbortSignal.timeout(2500),
        method: "POST", headers: { "content-type": "application/json" },
      }, res => {
        const chunks: Buffer[] = [];
        let bytes = 0;
        res.on("error", reject);
        res.on("data", (chunk: Buffer) => {
          bytes += chunk.length;
          if (bytes > 1024 * 1024) res.destroy(new Error("Oversize Raft response"));
          else chunks.push(chunk);
        });
        res.on("end", () => {
          try {
            if (res.statusCode !== 200) throw new Error("Raft request failed");
            resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
          } catch (error) { reject(error); }
        });
      });
      req.on("error", reject);
      req.end(JSON.stringify(body));
    });
    const h = z.object({ header }).safeParse(result);
    if (!h.success || h.data.header.cluster_id !== this.clusterId || h.data.header.member_id !== peer.memberId) unavailable();
    return result;
  }

  private async member() {
    for (const peer of this.#peers) {
      let result;
      try { result = await this.post(peer, "cluster/member/list", { linearizable: true }); }
      catch (error) {
        if (error instanceof MeshError) throw error;
        continue;
      }
      const parsed = membership.safeParse(result);
      if (!parsed.success || this.voters.some(v => !parsed.data.members.some(m => m.ID === v.memberId && !m.isLearner))) unavailable();
      return peer;
    }
    unavailable();
  }

  private key(name: string) {
    if (!name || name.length > 512) unavailable();
    return encoded("/agentmesh/authority/v1/" + this.clusterId + "/" + encoded(name));
  }

  async read(name: string) {
    const key = this.key(name);
    const peer = await this.member();
    const response = await this.post(peer, "kv/range", { key, serializable: false }).catch(unavailable);
    const parsed = range.safeParse(response);
    if (!parsed.success) unavailable();
    const row = parsed.data.kvs?.[0];
    if (!row && parsed.data.count !== "1") return null;
    if (!row || row.key !== key || parsed.data.count !== "1") unavailable();
    const value = Buffer.from(row.value, "base64").toString("utf8");
    if (encoded(value) !== row.value) unavailable();
    return { value, revision: row.mod_revision };
  }

  async compareAndSet(name: string, revision: string | null, value: string,
    guard?: { protectMs: number } | { requireExpired: true }) {
    const key = this.key(name);
    if ((revision !== null && !id.safeParse(revision).success) ||
        !value || Buffer.byteLength(value) > 512 * 1024) unavailable();
    const peer = await this.member();
    const target = revision === null ? { target: "VERSION", version: "0" } : { target: "MOD", mod_revision: revision };
    const leaseKey = encoded("/agentmesh/lease/v1/" + this.clusterId + "/" + encoded(name));
    const checkExpiry = guard && "requireExpired" in guard;
    let protection;
    if (guard && "protectMs" in guard) {
      if (!Number.isSafeInteger(guard.protectMs) || guard.protectMs <= 0 || guard.protectMs > 360_000) unavailable();
      const seconds = Math.ceil(guard.protectMs / 1000);
      const lease = grant.safeParse(await this.post(peer, "lease/grant", { TTL: String(seconds) }).catch(unavailable));
      if (!lease.success || Number(lease.data.TTL) < seconds) unavailable();
      // Only this auxiliary key expires. The authority and its consumed decision are permanent.
      protection = { request_put: { key: leaseKey, value: encoded("active"), lease: lease.data.ID } };
    }
    // A lost response is ambiguous. Never submit a new operation on another voter.
    const response = await this.post(peer, "kv/txn", {
      compare: [{ key, result: "EQUAL", ...target },
        ...(checkExpiry ? [{ key: leaseKey, result: "EQUAL", target: "VERSION", version: "0" }] : [])],
      success: [{ request_put: { key, value: encoded(value) } }, ...(protection ? [protection] : [])],
      failure: [{ request_range: { key } }],
    }).catch(unavailable);
    const parsed = transaction.safeParse(response);
    if (!parsed.success) unavailable();
    const { responses } = parsed.data;
    if (!parsed.data.succeeded) {
      const first = responses?.[0];
      if (!first || !("response_range" in first)) unavailable();
      const current = first.response_range.kvs?.[0];
      if (checkExpiry && current?.key === key && current.mod_revision === revision) {
        throw new MeshError("UNREADY", "The previous Raft lease is still protected.", 425);
      }
      throw new MeshError("EPOCH_FENCED", "Raft authority revision has changed.", 409);
    }
    if (responses?.length !== (protection ? 2 : 1) || !responses.every(r => "response_put" in r)) unavailable();
    return parsed.data.header.revision;
  }
}
