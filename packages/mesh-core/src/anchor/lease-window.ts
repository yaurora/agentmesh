import type { LeaseToken } from "./envelope.js";

/** A signed wall-clock expiry may shorten, but never lengthen, the local lease. */
export class LeaseWindow {
  private deadline: number;
  private expiresAt: number;

  constructor(token: LeaseToken, private readonly clock: { now(): number; monotonicNow(): number }) {
    this.expiresAt = token.expiresAt;
    this.deadline = this.bound(token);
  }

  private bound(token: LeaseToken) {
    return this.clock.monotonicNow() + token.expiresAt - Math.max(this.clock.now(), token.issuedAt);
  }

  remaining() {
    return Math.min(this.expiresAt - this.clock.now(), this.deadline - this.clock.monotonicNow());
  }

  renew(token: LeaseToken) {
    if (token.expiresAt <= this.expiresAt || this.remaining() <= 0) return;
    this.deadline = this.bound(token);
    this.expiresAt = token.expiresAt;
  }
}
