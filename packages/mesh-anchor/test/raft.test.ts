import assert from "node:assert/strict";
import { test } from "node:test";
import { raftClusterSchema } from "../src/index.js";

const voters = ["macbook", "windows", "nas"].map((domain, i) => ({
  domain, memberId: String(i + 1), endpoint: "https://" + domain + ":2379",
}));

test("MS08 only accepts three distinct pinned HTTPS voters", () => {
  const config = { clusterId: "18446744073709551613", voters };
  assert.deepEqual(raftClusterSchema.parse(config), config);
  for (const invalid of [voters.slice(1), [...voters, voters[0]], ...["domain", "memberId", "endpoint"].map(k =>
    [{ ...voters[0], [k]: voters[1]![k as keyof typeof voters[number]] }, ...voters.slice(1)]),
    ...["http://nas", "https://user@nas", "https://nas/redirect", "https://NAS:2379/"].map(endpoint =>
      [{ ...voters[0], endpoint }, ...voters.slice(1)])]) {
    assert.equal(raftClusterSchema.safeParse({ ...config, voters: invalid }).success, false);
  }
  assert.equal(raftClusterSchema.safeParse({ ...config, clusterId: "18446744073709551616" }).success, false);
});

test("MS08 authority configuration excludes local fixture ports and duplicate hosts", () => {
  for (const endpoint of ["https://nas:2380", "https://nas.:2380", "https://localhost:2379", "https://127.0.0.1:2379",
    "https://[::1]:2379", "https://0.0.0.0:2379"]) {
    assert.equal(raftClusterSchema.safeParse({ clusterId: "123", voters: [{ ...voters[0], endpoint }, ...voters.slice(1)] }).success, false);
  }
});
