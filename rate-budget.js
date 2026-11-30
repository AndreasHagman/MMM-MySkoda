"use strict";

/*
 * Local request budget for the MyŠkoda API (documented as 20 requests/hour,
 * "not final"). We keep a sliding one-hour window of our own requests and
 * also trust the server's RateLimit-* headers when present, using whichever
 * is stricter. A few requests are reserved for commands so that automatic
 * status refreshes can never use up the quota you need to start the heater.
 */

const HOUR_MS = 60 * 60 * 1000;

class RateBudget {
  constructor({ limitPerHour = 20, reserveForCommands = 4, now = Date.now } = {}) {
    this.limit = limitPerHour;
    this.reserve = Math.max(0, Math.min(reserveForCommands, limitPerHour - 1));
    this.now = now;
    this.requests = [];
    this.server = null; // { remaining, resetAt }
    this.blockedUntil = 0;
  }

  _prune(t) {
    while (this.requests.length && this.requests[0] <= t - HOUR_MS) this.requests.shift();
    if (this.server && this.server.resetAt !== null && t >= this.server.resetAt) this.server = null;
  }

  /** Call for every request that reached the API and counts toward the quota (not 401/403). */
  record() {
    const t = this.now();
    this._prune(t);
    this.requests.push(t);
  }

  /** Feed `meta` from a response or an error ({ rateLimit, retryAfterMs }). */
  update(meta) {
    if (!meta) return;
    const t = this.now();
    const rl = meta.rateLimit;
    if (rl && Number.isFinite(rl.limit) && rl.limit > 0) {
      this.limit = rl.limit;
      this.reserve = Math.min(this.reserve, rl.limit - 1);
    }
    if (rl && Number.isFinite(rl.remaining)) {
      this.server = { remaining: rl.remaining, resetAt: Number.isFinite(rl.resetSeconds) ? t + rl.resetSeconds * 1000 : null };
    }
    if (Number.isFinite(meta.retryAfterMs) && meta.retryAfterMs > 0) this.blockFor(meta.retryAfterMs);
  }

  blockFor(ms) {
    this.blockedUntil = Math.max(this.blockedUntil, this.now() + ms);
  }

  remaining() {
    const t = this.now();
    this._prune(t);
    const local = this.limit - this.requests.length;
    const server = this.server ? this.server.remaining : Infinity;
    return Math.max(0, Math.min(local, server));
  }

  /** @param {"status"|"command"} kind */
  canSpend(kind) {
    if (this.now() < this.blockedUntil) return false;
    const rem = this.remaining();
    return kind === "command" ? rem >= 1 : rem > this.reserve;
  }

  /** Earliest time (ms epoch) a request of this kind is allowed. */
  nextAllowedAt(kind) {
    const t = this.now();
    if (this.canSpend(kind)) return t;
    const floor = kind === "command" ? 1 : this.reserve + 1;
    let at = Math.max(t, this.blockedUntil);

    const localNeedsToDrop = this.requests.length - (this.limit - floor);
    if (localNeedsToDrop > 0) at = Math.max(at, this.requests[localNeedsToDrop - 1] + HOUR_MS);

    if (this.server && this.server.remaining < floor) {
      at = Math.max(at, this.server.resetAt !== null ? this.server.resetAt : t + HOUR_MS);
    }
    return at;
  }

  snapshot() {
    return { limit: this.limit, remaining: this.remaining(), reserve: this.reserve, blockedUntil: this.blockedUntil > this.now() ? this.blockedUntil : null };
  }
}

module.exports = { RateBudget, HOUR_MS };
