"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");

const { RateBudget, HOUR_MS } = require("../rate-budget");

function clock(start = 0) {
  const c = { t: start, now: () => c.t, advance: (ms) => (c.t += ms) };
  return c;
}

describe("RateBudget", () => {
  it("keeps a reserve for commands that status refreshes cannot touch", () => {
    const c = clock();
    const b = new RateBudget({ limitPerHour: 5, reserveForCommands: 2, now: c.now });
    b.record();
    b.record();
    assert.strictEqual(b.canSpend("status"), true);
    b.record();
    assert.strictEqual(b.remaining(), 2);
    assert.strictEqual(b.canSpend("status"), false);
    assert.strictEqual(b.canSpend("command"), true);
    b.record();
    b.record();
    assert.strictEqual(b.canSpend("command"), false);
  });

  it("frees requests after one hour (sliding window)", () => {
    const c = clock();
    const b = new RateBudget({ limitPerHour: 3, reserveForCommands: 0, now: c.now });
    b.record();
    c.advance(10 * 60 * 1000);
    b.record();
    b.record();
    assert.strictEqual(b.canSpend("command"), false);
    assert.strictEqual(b.nextAllowedAt("command"), HOUR_MS);
    c.advance(HOUR_MS - 10 * 60 * 1000);
    assert.strictEqual(b.remaining(), 1);
    assert.strictEqual(b.canSpend("command"), true);
  });

  it("uses the stricter of local count and RateLimit-Remaining, until the server reset", () => {
    const c = clock();
    const b = new RateBudget({ limitPerHour: 20, reserveForCommands: 4, now: c.now });
    b.record();
    b.update({ rateLimit: { limit: 20, remaining: 3, resetSeconds: 600 } });
    assert.strictEqual(b.remaining(), 3);
    assert.strictEqual(b.canSpend("status"), false);
    assert.strictEqual(b.nextAllowedAt("status"), 600 * 1000);
    c.advance(600 * 1000);
    assert.strictEqual(b.remaining(), 19);
  });

  it("adopts a different server limit", () => {
    const b = new RateBudget({ limitPerHour: 20, reserveForCommands: 4, now: () => 0 });
    b.update({ rateLimit: { limit: 50, remaining: 50, resetSeconds: 3600 } });
    assert.strictEqual(b.snapshot().limit, 50);
  });

  it("blocks everything during Retry-After", () => {
    const c = clock(1000);
    const b = new RateBudget({ now: c.now });
    b.update({ retryAfterMs: 10000 });
    assert.strictEqual(b.canSpend("command"), false);
    assert.strictEqual(b.nextAllowedAt("command"), 11000);
    assert.strictEqual(b.snapshot().blockedUntil, 11000);
    c.advance(10000);
    assert.strictEqual(b.canSpend("command"), true);
    assert.strictEqual(b.snapshot().blockedUntil, null);
  });
});
