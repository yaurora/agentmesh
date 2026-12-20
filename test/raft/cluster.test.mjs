import assert from "node:assert/strict";
import { request } from "node:https";
import { test } from "node:test";
import { startCluster } from "./cluster.mjs";

function call(cluster, index, method, body) {
  const { voters, tls } = cluster;
  return new Promise((resolve, reject) => {
    const req = request(voters[index].endpoint + "/v3/kv/" + method, {
      ...tls, agent: false, method: "POST", signal: AbortSignal.timeout(3000),
      headers: { "content-type": "application/json" },
    }, res => {
      let text = "";
      res.on("data", chunk => { text += chunk; });
      res.on("error", reject);
      res.on("end", () => {
        try {
          assert.equal(res.statusCode, 200);
          const value = JSON.parse(text);
          assert.equal(value.header.cluster_id, cluster.clusterId);
          assert.equal(value.header.member_id, voters[index].memberId);
          resolve(value);
        } catch (error) { reject(error); }
      });
    });
    req.on("error", reject);
    req.end(JSON.stringify(body));
  });
}

test("three mTLS voters preserve quorum writes and identities across loss and restart", { timeout: 120_000 }, async t => {
  const cluster = await startCluster();
  t.after(() => cluster.close());
  const { voters, tls } = cluster;
  assert.match(cluster.clusterId, /^[1-9]\d*$/);
  assert.deepEqual(voters.map(v => v.domain), ["macbook", "windows", "nas"]);
  assert.equal(new Set(voters.map(v => v.memberId)).size, 3);
  for (const voter of voters) {
    assert.match(voter.memberId, /^[1-9]\d*$/);
    assert.match(voter.endpoint, /^https:\/\/127\.0\.0\.1:\d+$/);
  }
  const key = Buffer.from("probe").toString("base64");
  const value = Buffer.from("committed").toString("base64");
  await assert.rejects(call({ ...cluster, tls: { ca: tls.ca } }, 0, "range", { key }),
    error => /certificate required|handshake failure|ECONNRESET|socket hang up/i.test(error.message));
  await cluster.stop(0);
  await call(cluster, 1, "put", { key, value });
  await cluster.stop(1);
  await assert.rejects(call(cluster, 2, "range", { key }), error =>
    error.name === "AbortError" || error.code === "ERR_ASSERTION" && error.actual >= 500);
  await cluster.restart(0);
  await cluster.restart(1);
  for (const i of [0, 1, 2]) {
    const result = await call(cluster, i, "range", { key });
    assert.equal(result.kvs[0].value, value);
  }
  await cluster.close();
  for (const i of [0, 1, 2]) {
    await assert.rejects(call(cluster, i, "range", { key }), { code: "ECONNREFUSED" });
  }
});
