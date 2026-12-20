import { join } from "node:path";
import { z } from "zod";
import { MeshError, raftHandoffSchema, readOwnerBytes, readOwnerFile } from "@agentmesh/core";
import { EtcdRaftRegister, raftClusterSchema } from "./raft.js";

const binding = z.strictObject({ cluster: raftClusterSchema, assignment: raftHandoffSchema });

/** Each authority process owns its own credentials. A worker cannot redirect the client to another cluster. */
export async function readRaftBinding(dataDir: string) {
  const pins = await readOwnerFile(join(dataDir, "raft.json"), binding, 65536);
  if (!pins) return undefined;
  const [ca, cert, key] = await Promise.all(["raft-ca.crt", "raft-client.crt", "raft-client.key"].map(
    name => readOwnerBytes(join(dataDir, name), 65536)));
  if (!ca || !cert || !key) throw new MeshError("UNREADY", "Missing Raft client credentials.", 503);
  return { assignment: { ...pins.assignment, dataDir: join(dataDir, "replica") },
    register: new EtcdRaftRegister(pins.cluster, { ca, cert, key }) };
}
