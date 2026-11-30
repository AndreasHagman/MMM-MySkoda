"use strict";

const NodeHelper = require("node_helper");
const Log = require("logger");
const { createClient } = require("./skoda-api");
const { VehicleController } = require("./vehicle-controller");

/*
 * Wiring only: one VehicleController per VIN, shared by every browser that
 * shows this module (e.g. the mirror itself and a remote touch client), so
 * they also share the single API quota.
 *
 * Frontend instances are addressed by their module identifier, not by VIN:
 * with `hideConfigSecrets: true` the browser only ever sees
 * "**SECRET_SKODA_VIN**", while this helper receives the real value.
 */

// A placeholder MagicMirror could not fill from config/config.env.
const UNRESOLVED_SECRET = /^(\*\*SECRET_[^*]+\*\*|\$\{[^}]+\})$/;

module.exports = NodeHelper.create({
  start() {
    this.controllers = new Map(); // vin -> { controller, fingerprint }
    this.bindings = new Map(); // module identifier -> vin
  },

  stop() {
    for (const entry of this.controllers.values()) entry.controller.stop();
    this.controllers.clear();
    this.bindings.clear();
  },

  socketNotificationReceived(notification, payload) {
    const data = payload || {};
    switch (notification) {
      case "MYSKODA_CONFIG":
        this._configure(data);
        break;
      case "MYSKODA_REFRESH":
        this._with(data.identifier, (c) => c.refresh({ reason: "manual" }));
        break;
      case "MYSKODA_START":
        this._with(data.identifier, (c) => c.startClimate({ mode: data.mode === "VENTILATION" ? "VENTILATION" : "HEATING", durationMinutes: Number(data.durationMinutes) }));
        break;
      case "MYSKODA_STOP":
        this._with(data.identifier, (c) => c.stopClimate());
        break;
      default:
        break;
    }
  },

  _with(identifier, fn) {
    const entry = this.controllers.get(this.bindings.get(identifier));
    if (!entry) {
      Log.warn(`[MMM-MySkoda] no vehicle configured for ${identifier || "(unknown module)"}`);
      return;
    }
    Promise.resolve(fn(entry.controller)).catch((err) => Log.error(`[MMM-MySkoda] ${err && err.stack ? err.stack : err}`));
  },

  _emit(vin, state) {
    const identifiers = [...this.bindings].filter(([, v]) => v === vin).map(([id]) => id);
    this.sendSocketNotification("MYSKODA_STATE", { ...state, identifiers });
  },

  _configure({ identifier, config = {} }) {
    const apiKey = typeof config.apiKey === "string" ? config.apiKey.trim() : "";
    const vin = typeof config.vin === "string" ? config.vin.trim().toUpperCase() : "";
    const spin = config.spin === undefined || config.spin === null ? "" : String(config.spin).trim();

    const problem = !apiKey || UNRESOLVED_SECRET.test(apiKey) ? "ERROR_CONFIG_API_KEY" : vin.length !== 17 ? "ERROR_CONFIG_VIN" : UNRESOLVED_SECRET.test(spin) ? "ERROR_CONFIG_SPIN" : null;
    if (problem) {
      Log.error(`[MMM-MySkoda] configuration problem: ${problem}`);
      this.sendSocketNotification("MYSKODA_CONFIG_ERROR", { identifier, key: problem });
      return;
    }

    this.bindings.set(identifier, vin);

    const fingerprint = JSON.stringify([apiKey, spin, config.updateInterval, config.reserveForCommands, config.commandRefreshDelays]);
    const existing = this.controllers.get(vin);
    if (existing && existing.fingerprint === fingerprint) {
      // Another client (or a browser reload) — just hand it the current state.
      existing.controller.broadcast();
      return;
    }
    if (existing) existing.controller.stop();

    const client = createClient({ apiKey, vin });
    const controller = new VehicleController({
      client,
      options: {
        spin,
        updateInterval: config.updateInterval,
        reserveForCommands: config.reserveForCommands,
        commandRefreshDelays: config.commandRefreshDelays
      },
      emit: (state) => this._emit(vin, state),
      log: { info: (m) => Log.info(m), warn: (m) => Log.warn(m), error: (m) => Log.error(m) }
    });
    this.controllers.set(vin, { controller, fingerprint });
    Log.info(`[MMM-MySkoda] tracking vehicle …${vin.slice(-4)}`);
    controller.start();
  }
});
