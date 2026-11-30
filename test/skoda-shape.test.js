"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");

const { shapeVehicle, activeClimate, planStart, planStop, errorKey } = require("../skoda-shape");
const combustion = require("./fixtures/combustion-heater.json");
const ev = require("./fixtures/ev-partial.json");

describe("shapeVehicle() — combustion car with parking heater", () => {
  const model = shapeVehicle(combustion);

  it("maps basic info and the newest capture timestamp", () => {
    assert.strictEqual(model.name, "Octavia");
    assert.strictEqual(model.licensePlate, "EL 12345");
    assert.strictEqual(model.capturedAt, "2026-11-30T07:02:00.000Z");
  });

  it("maps fuel and range", () => {
    assert.strictEqual(model.fuel.totalRangeKm, 520);
    assert.strictEqual(model.fuel.fuelLevelPercent, 64);
    assert.strictEqual(model.fuel.carType, "GASOLINE");
    assert.strictEqual(model.fuel.adBlueRangeKm, null);
  });

  it("maps locks with no warnings when everything is closed", () => {
    assert.strictEqual(model.locks.locked, true);
    assert.strictEqual(model.locks.sunroof, null, "UNSUPPORTED becomes null");
    assert.deepStrictEqual(model.locks.warnings, []);
  });

  it("maps the running parking heater", () => {
    assert.deepStrictEqual(model.climate.auxiliaryHeating, {
      state: "HEATING_AUXILIARY",
      active: true,
      startMode: "HEATING",
      durationMinutes: 20,
      targetTemperature: null,
      estimatedReadyAt: null
    });
    assert.strictEqual(model.climate.airConditioning, null);
    assert.deepStrictEqual(activeClimate(model), { kind: "auxiliaryHeating", state: "HEATING_AUXILIARY" });
  });

  it("maps odometer and position", () => {
    assert.strictEqual(model.odometerKm, 48213);
    assert.strictEqual(model.position.address, "Storgata 1, 0155 Oslo, Norway");
  });

  it("derives capabilities from operations", () => {
    assert.deepStrictEqual(model.capabilities, {
      operationsKnown: true,
      auxiliaryHeating: true,
      auxiliaryHeatingStartMode: true,
      auxiliaryHeatingTargetTemperature: false,
      activeVentilation: false,
      airConditioning: false,
      charging: false
    });
  });
});

describe("shapeVehicle() — EV with partial data", () => {
  const model = shapeVehicle(ev);

  it("flags open trunk, unlocked doors and lights on", () => {
    assert.strictEqual(model.locks.locked, false);
    assert.strictEqual(model.locks.windows, null);
    assert.deepStrictEqual(model.locks.warnings, ["UNLOCKED", "TRUNK_OPEN", "LIGHTS_ON"]);
  });

  it("maps air conditioning with window heating", () => {
    const ac = model.climate.airConditioning;
    assert.strictEqual(ac.active, true);
    assert.deepStrictEqual(ac.targetTemperature, { value: 21.5, unit: "CELSIUS" });
    assert.deepStrictEqual(ac.windowHeating, { front: "ON", rear: "OFF" });
  });

  it("maps charging and converts range to km", () => {
    assert.strictEqual(model.charging.socPercent, 56);
    assert.strictEqual(model.charging.rangeKm, 231);
    assert.strictEqual(model.charging.plugConnected, true);
    assert.strictEqual(model.charging.targetPercent, 80);
  });

  it("keeps missing parts as null and passes errors through", () => {
    assert.strictEqual(model.fuel, null);
    assert.strictEqual(model.odometerKm, null);
    assert.strictEqual(model.position.state, "IN_MOTION");
    assert.strictEqual(model.position.address, null);
    assert.deepStrictEqual(model.errors, [{ type: "ODOMETER_UNAVAILABLE", description: "Odometer reading could not be retrieved." }]);
  });
});

describe("shapeVehicle() — robustness", () => {
  it("survives an empty response", () => {
    const model = shapeVehicle(null);
    assert.strictEqual(model.fuel, null);
    assert.strictEqual(model.locks, null);
    assert.strictEqual(model.capabilities.operationsKnown, false);
    assert.deepStrictEqual(model.errors, []);
  });

  it("treats UNKNOWN heater state as unknown, not off", () => {
    const model = shapeVehicle({ vehicle: { auxiliaryHeating: { state: "UNKNOWN" } } });
    assert.strictEqual(model.climate.auxiliaryHeating.state, null);
    assert.strictEqual(model.climate.auxiliaryHeating.active, null);
  });

  it("falls back to status parts when operations are unavailable", () => {
    const model = shapeVehicle({ vehicle: { auxiliaryHeating: { state: "OFF" } }, errors: [{ type: "OPERATIONS_UNAVAILABLE" }] });
    assert.strictEqual(model.capabilities.operationsKnown, false);
    assert.strictEqual(model.capabilities.auxiliaryHeating, true);
    assert.strictEqual(model.capabilities.auxiliaryHeatingStartMode, false);
  });
});

describe("planStart()", () => {
  const heaterWithMode = { auxiliaryHeating: true, auxiliaryHeatingStartMode: true, auxiliaryHeatingTargetTemperature: false, activeVentilation: false, airConditioning: false };
  const heaterNoMode = { ...heaterWithMode, auxiliaryHeatingStartMode: false };

  it("starts heating with duration and startMode when supported", () => {
    assert.deepStrictEqual(planStart(heaterWithMode, { mode: "HEATING", durationMinutes: 20 }), {
      operation: "startAuxiliaryHeating",
      body: { durationInSeconds: 1200, startMode: "HEATING" }
    });
  });

  it("omits startMode and targetTemperature when the car does not list them", () => {
    assert.deepStrictEqual(planStart(heaterNoMode, { mode: "HEATING", durationMinutes: 30, targetTemperature: { value: 22, unit: "CELSIUS" } }), {
      operation: "startAuxiliaryHeating",
      body: { durationInSeconds: 1800 }
    });
  });

  it("uses the heater's VENTILATION mode, else active ventilation, else nothing", () => {
    assert.deepStrictEqual(planStart(heaterWithMode, { mode: "VENTILATION", durationMinutes: 10 }), {
      operation: "startAuxiliaryHeating",
      body: { durationInSeconds: 600, startMode: "VENTILATION" }
    });
    assert.deepStrictEqual(planStart({ ...heaterNoMode, activeVentilation: true }, { mode: "VENTILATION", durationMinutes: 10 }), { operation: "startActiveVentilation", body: {} });
    assert.strictEqual(planStart(heaterNoMode, { mode: "VENTILATION", durationMinutes: 10 }), null);
  });

  it("falls back to air conditioning for cars without a heater", () => {
    assert.deepStrictEqual(planStart({ airConditioning: true }, { mode: "HEATING", durationMinutes: 20, targetTemperature: { value: 21, unit: "CELSIUS" } }), {
      operation: "startAirConditioning",
      body: { targetTemperature: { value: 21, unit: "CELSIUS" } }
    });
    assert.strictEqual(planStart({}, { mode: "HEATING" }), null);
  });
});

describe("planStop()", () => {
  it("stops whatever is running", () => {
    assert.deepStrictEqual(planStop(shapeVehicle(combustion)), { operation: "stopAuxiliaryHeating" });
    assert.deepStrictEqual(planStop(shapeVehicle(ev)), { operation: "stopAirConditioning" });
  });

  it("uses the last started operation when the state is not known yet", () => {
    const model = shapeVehicle({ vehicle: { activeVentilation: { state: "UNKNOWN" } } });
    assert.deepStrictEqual(planStop(model, "startActiveVentilation"), { operation: "stopActiveVentilation" });
  });
});

describe("errorKey()", () => {
  it("maps problem types and status codes to translation keys", () => {
    assert.strictEqual(errorKey({ problemType: "api-key-expired", status: 401 }), "ERROR_KEY_EXPIRED");
    assert.strictEqual(errorKey({ problemType: "vehicle-not-accepting-requests", status: 429 }), "ERROR_VEHICLE_BUSY");
    assert.strictEqual(errorKey({ problemType: "rate-limit-exceeded", status: 429 }), "ERROR_RATE_LIMIT");
    assert.strictEqual(errorKey({ problemType: null, status: 401 }), "ERROR_KEY_INVALID");
    assert.strictEqual(errorKey({ problemType: null, status: 503 }), "ERROR_SERVER");
    assert.strictEqual(errorKey({ problemType: null, status: 404 }), "ERROR_VEHICLE_NOT_FOUND");
    assert.strictEqual(errorKey(new Error("x")), "ERROR_UNKNOWN");
  });
});
