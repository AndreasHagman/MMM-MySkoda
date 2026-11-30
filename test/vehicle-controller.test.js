"use strict";

const { describe, it, mock } = require("node:test");
const assert = require("node:assert/strict");

const { VehicleController } = require("../vehicle-controller");
const { SkodaApiError } = require("../skoda-api");
const combustion = require("./fixtures/combustion-heater.json");

const VIN = combustion.vehicle.vin;
const META = { rateLimit: { limit: 20, remaining: 19, resetSeconds: 3600 }, keyExpiresAt: "2027-02-01T00:00:00.000Z", retryAfterMs: null };

function heaterResponse(state) {
  const data = structuredClone(combustion);
  data.vehicle.auxiliaryHeating.state = state;
  return { status: 200, data, meta: META };
}

function fakeTimers() {
  const pending = [];
  return {
    pending,
    setTimeout: (fn, delay) => {
      const h = { fn, delay };
      pending.push(h);
      return h;
    },
    clearTimeout: (h) => {
      const i = pending.indexOf(h);
      if (i >= 0) pending.splice(i, 1);
    },
    async fire(predicate) {
      const i = pending.findIndex(predicate);
      assert.ok(i >= 0, "expected a matching timer");
      const [h] = pending.splice(i, 1);
      await h.fn();
    }
  };
}

const silentLog = { info() {}, warn() {}, error() {} };

function setup({ client: overrides = {}, options = {} } = {}) {
  const client = {
    vin: VIN,
    getVehicle: mock.fn(async () => heaterResponse("OFF")),
    startAuxiliaryHeating: mock.fn(async () => ({ status: 202, data: null, meta: META })),
    stopAuxiliaryHeating: mock.fn(async () => ({ status: 202, data: null, meta: META })),
    startActiveVentilation: mock.fn(async () => ({ status: 202, data: null, meta: META })),
    ...overrides
  };
  const timers = fakeTimers();
  const states = [];
  const t = { now: Date.parse("2026-11-30T07:00:00Z") };
  const controller = new VehicleController({
    client,
    options: { spin: "9876", updateInterval: 15 * 60 * 1000, ...options },
    emit: (s) => states.push(s),
    timers,
    now: () => t.now,
    log: silentLog
  });
  return { controller, client, timers, states, t, last: () => states[states.length - 1] };
}

describe("VehicleController status refresh", () => {
  it("loads the vehicle, broadcasts a model without secrets and schedules the next poll", async () => {
    const { controller, client, timers, last } = setup();
    await controller.refresh({ reason: "initial" });
    assert.strictEqual(client.getVehicle.mock.callCount(), 1);
    const state = last();
    assert.strictEqual(state.model.name, "Octavia");
    assert.strictEqual(state.keyExpiresAt, "2027-02-01T00:00:00.000Z");
    assert.strictEqual(state.hasSpin, true);
    assert.ok(!JSON.stringify(state).includes("9876"), "S-PIN must never be broadcast");
    assert.strictEqual(timers.pending.length, 1);
    assert.strictEqual(timers.pending[0].delay, 15 * 60 * 1000);
  });

  it("enforces a minimum poll interval of 5 minutes", () => {
    const { controller } = setup({ options: { updateInterval: 1000 } });
    assert.strictEqual(controller.updateInterval, 5 * 60 * 1000);
  });

  it("keeps the last model when a refresh fails and reports a translated error", async () => {
    const { controller, client, last } = setup();
    await controller.refresh();
    client.getVehicle.mock.mockImplementation(async () => {
      throw new SkodaApiError({ status: 503, meta: { rateLimit: null, keyExpiresAt: null, retryAfterMs: null } });
    });
    await controller.refresh();
    assert.strictEqual(last().model.name, "Octavia");
    assert.strictEqual(last().error.key, "ERROR_SERVER");
  });

  it("does not spend the command reserve on a manual refresh and says when to retry", async () => {
    const noHeaders = { ...META, rateLimit: null };
    const { controller, client, last } = setup({ options: { limitPerHour: 5, reserveForCommands: 4 }, client: { getVehicle: mock.fn(async () => ({ ...heaterResponse("OFF"), meta: noHeaders })) } });
    await controller.refresh();
    await controller.refresh({ reason: "manual" });
    assert.strictEqual(client.getVehicle.mock.callCount(), 1);
    assert.strictEqual(last().notice.key, "NOTICE_REFRESH_LATER");
    assert.ok(last().notice.retryAt > 0);
  });
});

describe("VehicleController commands", () => {
  it("starts the heater with spin, duration and start mode, then confirms via follow-up refresh", async () => {
    const { controller, client, timers, last } = setup();
    await controller.refresh();
    const ok = await controller.startClimate({ mode: "HEATING", durationMinutes: 20 });
    assert.strictEqual(ok, true);
    assert.deepStrictEqual(client.startAuxiliaryHeating.mock.calls[0].arguments[0], { durationInSeconds: 1200, startMode: "HEATING", spin: "9876" });
    assert.strictEqual(last().pending.action, "start");
    assert.strictEqual(last().lastCommand.durationMinutes, 20);

    client.getVehicle.mock.mockImplementation(async () => heaterResponse("HEATING_AUXILIARY"));
    await timers.fire((h) => h.delay === 75 * 1000);
    assert.strictEqual(last().pending, null);
    assert.ok(!timers.pending.some((h) => h.delay === 180 * 1000), "second follow-up cancelled once confirmed");
  });

  it("sends ventilation through the heater's start mode", async () => {
    const { controller, client } = setup();
    await controller.refresh();
    await controller.startClimate({ mode: "VENTILATION", durationMinutes: 10 });
    assert.strictEqual(client.startAuxiliaryHeating.mock.calls[0].arguments[0].startMode, "VENTILATION");
  });

  it("gives up waiting after the last follow-up and shows a notice", async () => {
    const { controller, timers, last } = setup();
    await controller.refresh();
    await controller.startClimate({ mode: "HEATING", durationMinutes: 20 });
    await timers.fire((h) => h.delay === 75 * 1000);
    assert.ok(last().pending);
    await timers.fire((h) => h.delay === 180 * 1000);
    assert.strictEqual(last().pending, null);
    assert.strictEqual(last().notice.key, "NOTICE_NOT_CONFIRMED");
  });

  it("stops the running heater", async () => {
    const { controller, client } = setup({ client: { getVehicle: mock.fn(async () => heaterResponse("HEATING_AUXILIARY")) } });
    await controller.refresh();
    await controller.stopClimate();
    assert.strictEqual(client.stopAuxiliaryHeating.mock.callCount(), 1);
  });

  it("refuses to start the heater without an S-PIN", async () => {
    const { controller, client, last } = setup({ options: { spin: "" } });
    await controller.refresh();
    assert.strictEqual(await controller.startClimate({ mode: "HEATING", durationMinutes: 20 }), false);
    assert.strictEqual(client.startAuxiliaryHeating.mock.callCount(), 0);
    assert.strictEqual(last().error.key, "ERROR_NO_SPIN");
  });

  it("ignores a second press while a command is pending", async () => {
    const { controller, client, last } = setup();
    await controller.refresh();
    await controller.startClimate({ mode: "HEATING", durationMinutes: 20 });
    await controller.startClimate({ mode: "HEATING", durationMinutes: 20 });
    assert.strictEqual(client.startAuxiliaryHeating.mock.callCount(), 1);
    assert.strictEqual(last().notice.key, "NOTICE_BUSY");
  });

  it("reports a busy vehicle and backs off for Retry-After", async () => {
    const busy = new SkodaApiError({ status: 429, problemType: "vehicle-not-accepting-requests", retryAfterMs: 10000, meta: { rateLimit: null, keyExpiresAt: null, retryAfterMs: 10000 } });
    const { controller, last } = setup({ client: { startAuxiliaryHeating: mock.fn(async () => { throw busy; }) } });
    await controller.refresh();
    assert.strictEqual(await controller.startClimate({ mode: "HEATING", durationMinutes: 20 }), false);
    assert.strictEqual(last().error.key, "ERROR_VEHICLE_BUSY");
    assert.strictEqual(last().pending, null);
    assert.ok(last().budget.blockedUntil > 0);
  });

  it("does not count 401/403 against the quota", async () => {
    const denied = new SkodaApiError({ status: 403, problemType: "api-key-not-authorized", meta: { rateLimit: null, keyExpiresAt: null, retryAfterMs: null } });
    const { controller, last } = setup({ client: { getVehicle: mock.fn(async () => { throw denied; }) } });
    await controller.refresh();
    assert.strictEqual(last().budget.remaining, 20);
    assert.strictEqual(last().error.key, "ERROR_KEY_NOT_AUTHORIZED");
  });

  it("stop() clears all timers", async () => {
    const { controller, timers } = setup();
    await controller.refresh();
    await controller.startClimate({ mode: "HEATING", durationMinutes: 20 });
    controller.stop();
    assert.strictEqual(timers.pending.length, 0);
  });
});
