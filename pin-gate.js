"use strict";

/*
 * Server-side PIN lock for the touch panel. The PIN never leaves node_helper:
 * the browser sends the typed digits, gets back a random session token on a
 * match, and must present that token for refresh/start/stop. Wrong attempts
 * are counted per vehicle and lead to a lockout.
 */

const nodeCrypto = require("node:crypto");

class PinGate {
  /**
   * @param {object} opts
   * @param {string} opts.pin digits; empty or invalid disables the gate
   * @param {number} [opts.maxAttempts] wrong tries before a lockout
   * @param {number} [opts.lockoutMs]
   * @param {number} [opts.sessionMs] idle time before a token expires (slides on use)
   * @param {()=>number} [opts.now]
   */
  constructor({ pin, maxAttempts = 5, lockoutMs = 5 * 60 * 1000, sessionMs = 2 * 60 * 1000, now = Date.now } = {}) {
    const p = pin === undefined || pin === null ? "" : String(pin).trim();
    this.pin = /^\d{4,8}$/.test(p) ? p : null;
    this.maxAttempts = maxAttempts;
    this.lockoutMs = lockoutMs;
    this.sessionMs = sessionMs;
    this.now = now;
    this.failures = 0;
    this.lockedUntil = 0;
    this.sessions = new Map(); // token -> expiresAt
  }

  get enabled() {
    return Boolean(this.pin);
  }

  get length() {
    return this.pin ? this.pin.length : 0;
  }

  /** @returns {{ok:true, token:string} | {ok:false, attemptsLeft:number, lockedUntil:number|null}} */
  verify(input) {
    if (!this.enabled) return { ok: true, token: this._issue() };
    const now = this.now();
    if (now < this.lockedUntil) return { ok: false, attemptsLeft: 0, lockedUntil: this.lockedUntil };
    if (typeof input === "string" && safeEqual(input, this.pin)) {
      this.failures = 0;
      return { ok: true, token: this._issue() };
    }
    this.failures += 1;
    if (this.failures >= this.maxAttempts) {
      this.failures = 0;
      this.lockedUntil = now + this.lockoutMs;
      return { ok: false, attemptsLeft: 0, lockedUntil: this.lockedUntil };
    }
    return { ok: false, attemptsLeft: this.maxAttempts - this.failures, lockedUntil: null };
  }

  /** True when the token is valid; also extends it. Always true when the gate is off. */
  check(token) {
    if (!this.enabled) return true;
    if (typeof token !== "string") return false;
    const expires = this.sessions.get(token);
    const now = this.now();
    if (!expires || expires <= now) {
      this.sessions.delete(token);
      return false;
    }
    this.sessions.set(token, now + this.sessionMs);
    return true;
  }

  revoke(token) {
    this.sessions.delete(token);
  }

  _issue() {
    const now = this.now();
    for (const [t, exp] of this.sessions) if (exp <= now) this.sessions.delete(t);
    const token = nodeCrypto.randomBytes(16).toString("hex");
    this.sessions.set(token, now + this.sessionMs);
    return token;
  }
}

function safeEqual(a, b) {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && nodeCrypto.timingSafeEqual(x, y);
}

module.exports = { PinGate };
