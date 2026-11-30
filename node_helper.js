"use strict";

const NodeHelper = require("node_helper");
const Log = require("logger");
const { createClient } = require("./skoda-api");
const { VehicleController } = require("./vehicle-controller");
const { PinGate } = require("./pin-gate");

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
    this.controllers = new Map(); // vin -> { controller, fingerprint, gate }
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
      case "MYSKODA_UNLOCK":
        this._unlock(data);
        break;
      case "MYSKODA_LOCK": {
        const entry = this._entry(data.identifier);
        if (entry) entry.gate.revoke(data.token);
        break;
      }
      case "MYSKODA_REFRESH":
        this._with(data, (c) => c.refresh({ reason: "manual" }));
        break;
      case "MYSKODA_START":
        this._with(data, (c) => c.startClimate({ mode: data.mode === "VENTILATION" ? "VENTILATION" : "HEATING", durationMinutes: Number(data.durationMinutes) }));
        break;
      case "MYSKODA_STOP":
        this._with(data, (c) => c.stopClimate());
        break;
      default:
        break;
    }
  },

  _entry(identifier) {
    return this.controllers.get(this.bindings.get(identifier)) || null;
  },

  /** Runs a panel action, but only for a client holding a valid PIN session when the lock is on. */
  _with({ identifier, token }, fn) {
    const entry = this._entry(identifier);
    if (!entry) {
      Log.warn(`[MMM-MySkoda] no vehicle configured for ${identifier || "(unknown module)"}`);
      return;
    }
    if (!entry.gate.check(token)) {
      this.sendSocketNotification("MYSKODA_SESSION_EXPIRED", { identifier, token: token || null });
      return;
    }
    Promise.resolve(fn(entry.controller)).catch((err) => Log.error(`[MMM-MySkoda] ${err && err.stack ? err.stack : err}`));
  },

  _unlock({ identifier, pin, requestId }) {
    const entry = this._entry(identifier);
    if (!entry) return;
    const result = entry.gate.verify(typeof pin === "string" ? pin : "");
    if (!result.ok) Log.warn(`[MMM-MySkoda] wrong panel PIN${result.lockedUntil ? " — locked out for a while" : ""}`);
    this.sendSocketNotification("MYSKODA_UNLOCK_RESULT", { identifier, requestId, ...result });
  },

  _emit(vin, state) {
    const identifiers = [...this.bindings].filter(([, v]) => v === vin).map(([id]) => id);
    const entry = this.controllers.get(vin);
    const pinLength = entry && entry.gate.enabled ? entry.gate.length : 0;
    this.sendSocketNotification("MYSKODA_STATE", { ...state, pinLength, identifiers });
  },

  _configure({ identifier, config = {} }) {
    const apiKey = typeof config.apiKey === "string" ? config.apiKey.trim() : "";
    const vin = typeof config.vin === "string" ? config.vin.trim().toUpperCase() : "";
    const spin = config.spin === undefined || config.spin === null ? "" : String(config.spin).trim();

    const pinCode = config.pinCode === undefined || config.pinCode === null ? "" : String(config.pinCode).trim();
    const panelPin = config.pinLock === true ? pinCode || spin : "";

    const problem = !apiKey || UNRESOLVED_SECRET.test(apiKey)
      ? "ERROR_CONFIG_API_KEY"
      : vin.length !== 17
        ? "ERROR_CONFIG_VIN"
        : UNRESOLVED_SECRET.test(spin)
          ? "ERROR_CONFIG_SPIN"
          : config.pinLock === true && !/^\d{4,8}$/.test(panelPin)
            ? "ERROR_CONFIG_PIN"
            : null;
    if (problem) {
      Log.error(`[MMM-MySkoda] configuration problem: ${problem}`);
      this.sendSocketNotification("MYSKODA_CONFIG_ERROR", { identifier, key: problem });
      return;
    }

    this.bindings.set(identifier, vin);

    const fingerprint = JSON.stringify([apiKey, spin, config.updateInterval, config.reserveForCommands, config.commandRefreshDelays, panelPin, config.autoClose, config.controlsAutoClose]);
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
    const autoClose = Number(config.controlsAutoClose ?? config.autoClose ?? 60000);
    // A session outlives the panel's auto-close a little, so a tap just before it folds still works.
    const sessionMs = autoClose > 0 ? Math.max(2 * 60 * 1000, autoClose + 60 * 1000) : 10 * 60 * 1000;
    const gate = new PinGate({ pin: panelPin, sessionMs });
    this.controllers.set(vin, { controller, fingerprint, gate });
    Log.info(`[MMM-MySkoda] tracking vehicle …${vin.slice(-4)}`);
    controller.start();
  }
});
