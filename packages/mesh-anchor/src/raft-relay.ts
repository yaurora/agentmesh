import { setTimeout as delay } from "node:timers/promises";
import {
  type CheckpointOffer, type ClassAHandoff, type RaftHandoffConfig, type RaftRegister,
  MeshError, payloadDigest, raftHandoffSchema, sha256Schema,
} from "@agentmesh/core";
import { z } from "zod";

type Receiver = Parameters<ClassAHandoff["receiveCheckpoint"]>[1];
const notice = z.strictObject({ digest: sha256Schema, revision: sha256Schema });

function busyRead(error: unknown) {
  if (error instanceof MeshError && error.code === "UNREADY" && error.status === 425) return undefined;
  throw error;
}

/**
 * Only two digests travel via the trusted coordinators. The receiver still downloads
 * through its own signed Mesh RPC and verifies the complete checkpoint before ack.
 */
export class RaftCheckpointRelay {
  private readonly key: string;
  constructor(config: RaftHandoffConfig, private register: RaftRegister, private handoff: ClassAHandoff) {
    const { dataDir, now, ...pins } = config;
    this.key = "/agentmesh/checkpoint-offer/v1/" + payloadDigest(raftHandoffSchema.parse(pins));
  }

  private async current() {
    const row = await this.register.read(this.key);
    if (!row) return null;
    try { return { offer: notice.parse(JSON.parse(row.value)), revision: row.revision }; }
    catch { throw new MeshError("INVALID_RESPONSE", "Invalid checkpoint notification.", 400); }
  }

  /** Caller owns the deadline. Never publish twice after an ambiguous write. */
  async send(input: CheckpointOffer, signal: AbortSignal) {
    signal.throwIfAborted();
    const offer = notice.parse(input);
    const prior = await this.current();
    signal.throwIfAborted();
    if (prior?.offer.revision === offer.revision) {
      if (prior.offer.digest !== offer.digest) throw new MeshError("CONFLICT", "Checkpoint digest changed.", 409);
    } else {
      await this.register.compareAndSet(this.key, prior?.revision ?? null, JSON.stringify(offer));
    }
    for (;;) {
      signal.throwIfAborted();
      const receipt = await this.handoff.latest().catch(busyRead);
      if (receipt?.revision === offer.revision) return receipt;
      await delay(500, undefined, { signal });
    }
  }

  async receivePending(receiver: Receiver, signal?: AbortSignal) {
    signal?.throwIfAborted();
    const current = await this.current();
    // The current milestone may already have advanced while the old notification is
    // still visible. A previous receipt suppresses that notification only.
    if (!current) return null;
    const previous = await this.handoff.previousReceiptRevision().catch(busyRead);
    if (previous === undefined || previous === current.offer.revision) return null;
    signal?.throwIfAborted();
    return this.handoff.receiveCheckpoint(current.offer, receiver);
  }

  async receiveNext(receiver: Receiver, signal: AbortSignal) {
    for (;;) {
      const receipt = await this.receivePending(receiver, signal);
      if (receipt) return receipt;
      await delay(500, undefined, { signal });
    }
  }
}
