"use strict";

/*
 * One-off check of what your car exposes through the MyŠkoda Public API.
 * Uses ONE request of your hourly quota and sends no commands.
 *
 *   MYSKODA_API_KEY=... MYSKODA_VIN=TMB... node scripts/probe.js [--raw]
 *
 * (PowerShell: $env:MYSKODA_API_KEY="..."; $env:MYSKODA_VIN="..."; node scripts/probe.js)
 */

const { createClient } = require("../skoda-api");
const { shapeVehicle } = require("../skoda-shape");

async function main() {
  const apiKey = process.env.MYSKODA_API_KEY;
  const vin = process.env.MYSKODA_VIN;
  if (!apiKey || !vin) {
    console.error("Set MYSKODA_API_KEY and MYSKODA_VIN first.");
    process.exitCode = 2;
    return;
  }

  const client = createClient({ apiKey, vin });
  let res;
  try {
    res = await client.getVehicle();
  } catch (err) {
    console.error(`Request failed: HTTP ${err.status ?? "-"} ${err.problemType ?? ""}\n${err.message}`);
    if (err.meta) console.error("Meta:", JSON.stringify(err.meta));
    process.exitCode = 1;
    return;
  }

  const vehicle = (res.data && res.data.vehicle) || {};
  const model = shapeVehicle(res.data);

  console.log(`Vehicle:        ${model.name ?? "?"} (${model.licensePlate ?? "no plate"})`);
  console.log(`Key expires:    ${res.meta.keyExpiresAt ?? "unknown"}`);
  console.log(`Rate limit:     ${JSON.stringify(res.meta.rateLimit)}`);
  console.log(`Parts returned: ${Object.keys(vehicle).filter((k) => vehicle[k] && typeof vehicle[k] === "object").join(", ") || "(none)"}`);
  console.log("Operations:");
  for (const op of vehicle.operations || []) {
    const params = (op.vehicleDependentParameters || []).map((p) => p.name);
    console.log(`  - ${op.name}${params.length ? `  [${params.join(", ")}]` : ""}`);
  }
  if (!vehicle.operations) console.log("  (not reported)");
  console.log(`Capabilities:   ${JSON.stringify(model.capabilities)}`);
  if (vehicle.auxiliaryHeating) console.log(`Aux heating:    ${JSON.stringify(vehicle.auxiliaryHeating)}`);
  if (vehicle.activeVentilation) console.log(`Ventilation:    ${JSON.stringify(vehicle.activeVentilation)}`);
  if (vehicle.airConditioning) console.log(`Air con:        ${JSON.stringify(vehicle.airConditioning)}`);
  if ((res.data.errors || []).length) console.log(`Errors:         ${JSON.stringify(res.data.errors)}`);

  if (process.argv.includes("--raw")) {
    // Location is left out unless asked for, so the output is safe to paste.
    const copy = structuredClone(res.data);
    if (copy.vehicle && copy.vehicle.parkingPosition && !process.argv.includes("--with-location")) copy.vehicle.parkingPosition = "(hidden, add --with-location)";
    if (copy.vehicle) copy.vehicle.vin = `…${String(copy.vehicle.vin).slice(-4)}`;
    console.log(JSON.stringify(copy, null, 2));
  }
}

main();
