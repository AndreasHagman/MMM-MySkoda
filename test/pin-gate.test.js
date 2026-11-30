"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");

const { PinGate } = require("../pin-gate");

function clock(start = 1_000_000) {
  let t = start;
  return { now: () => t, advance: (ms) => (t += ms) };
}

describe("PinGate", () => {
  it("is disabled without a PIN", () => {
    const gate = new PinGate({ pin: "" });
    assert.equal(gate.enabled, false);
    assert.equal(gate.check(undefined), true);
  });

  it("rejects non-digit PINs as configuration", () => {
    assert.equal(new PinGate({ pin: "12a4" }).enabled, false);
  });

  it("hands out a token for the right PIN and accepts it", () => {
    const gate = new PinGate({ pin: "4321" });
    const result = gate.verify("4321");
    assert.equal(result.ok, true);
    assert.match(result.token, /^[0-9a-f]{32}$/);
    assert.equal(gate.check(result.token), true);
    assert.equal(gate.check("nope"), false);
    assert.equal(gate.check(undefined), false);
  });

  it("counts wrong attempts and locks out after the limit", () => {
    const c = clock();
    const gate = new PinGate({ pin: "4321", maxAttempts: 3, lockoutMs: 60_000, now: c.now });
    assert.deepEqual(gate.verify("0000"), { ok: false, attemptsLeft: 2, lockedUntil: null });
    assert.deepEqual(gate.verify("1111"), { ok: false, attemptsLeft: 1, lockedUntil: null });
    const third = gate.verify("2222");
    assert.equal(third.ok, false);
    assert.equal(third.lockedUntil, c.now() + 60_000);
    // Even the right PIN is refused while locked out.
    assert.equal(gate.verify("4321").ok, false);
    c.advance(60_001);
    assert.equal(gate.verify("4321").ok, true);
  });

  it("resets the wrong-attempt count after a success", () => {
    const gate = new PinGate({ pin: "4321", maxAttempts: 3 });
    gate.verify("0000");
    gate.verify("0000");
    gate.verify("4321");
    assert.equal(gate.verify("0000").attemptsLeft, 2);
  });

  it("expires idle sessions and slides on use", () => {
    const c = clock();
    const gate = new PinGate({ pin: "4321", sessionMs: 10_000, now: c.now });
    const { token } = gate.verify("4321");
    c.advance(8_000);
    assert.equal(gate.check(token), true); // slides the expiry
    c.advance(8_000);
    assert.equal(gate.check(token), true);
    c.advance(10_001);
    assert.equal(gate.check(token), false);
  });

  it("revokes a token", () => {
    const gate = new PinGate({ pin: "4321" });
    const { token } = gate.verify("4321");
    gate.revoke(token);
    assert.equal(gate.check(token), false);
  });

  it("treats non-string input as wrong", () => {
    const gate = new PinGate({ pin: "4321" });
    assert.equal(gate.verify(4321).ok, false);
    assert.equal(gate.verify(null).ok, false);
  });
});
