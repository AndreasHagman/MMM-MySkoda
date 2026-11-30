"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const root = path.join(__dirname, "..");
const en = require("../translations/en.json");
const nb = require("../translations/nb.json");

function staticKeysUsed() {
  const sources = ["MMM-MySkoda.js", "skoda-shape.js", "vehicle-controller.js", "node_helper.js"].map((f) => fs.readFileSync(path.join(root, f), "utf8")).join("\n");
  const keys = new Set();
  for (const [, key] of sources.matchAll(/translate\("([A-Z0-9_]+)"/g)) keys.add(key);
  for (const [, key] of sources.matchAll(/"((?:ERROR|NOTICE)_[A-Z0-9_]+)"/g)) keys.add(key);
  return keys;
}

describe("translations", () => {
  it("en and nb have exactly the same keys", () => {
    assert.deepStrictEqual(Object.keys(nb).sort(), Object.keys(en).sort());
  });

  it("every static key used in the code exists", () => {
    const missing = [...staticKeysUsed()].filter((k) => !(k in en));
    assert.deepStrictEqual(missing, []);
  });

  it("covers every state value the API documents", () => {
    for (const s of ["OFF", "PREHEATING", "HEATING_AUXILIARY", "VENTILATION", "COOLING", "HEATING", "COMPLETED"]) assert.ok(`STATE_${s}` in en, s);
    for (const s of ["CONNECT_CABLE", "CHARGING", "CONSERVING", "READY_FOR_CHARGING", "DISCHARGING", "CHARGING_INTERRUPTED", "CHARGING_ERROR"]) assert.ok(`CHARGING_${s}` in en, s);
    for (const w of ["DOORS_OPEN", "WINDOWS_OPEN", "TRUNK_OPEN", "BONNET_OPEN", "SUNROOF_OPEN", "LIGHTS_ON"]) assert.ok(`WARN_${w}` in en, w);
  });
});
