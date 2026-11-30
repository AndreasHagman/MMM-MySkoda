"use strict";

/*
 * One controller per VIN. Owns the API client, the rate budget, the polling
 * timer and the state that is broadcast to every connected mirror client.
 * Secrets (API key, S-PIN) live only here and never appear in emitted state.
 */

const { SkodaApiError } = require("./skoda-api");
const { RateBudget } = require("./rate-budget");
const { shapeVehicle, activeClimate, planStart, planStop, errorKey } = require("./skoda-shape");

const MIN_UPDATE_INTERVAL_MS = 5 * 60 * 1000;

class VehicleController {
  /**
   * @param {object} deps
   * @param {object} deps.client from createClient()
   * @param {object} deps.options { spin, updateInterval, commandRefreshDelays, reserveForCommands, limitPerHour }
   * @param {(state:object)=>void} deps.emit
   * @param {object} [deps.timers] { setTimeout, clearTimeout } for tests
   * @param {()=>number} [deps.now]
   * @param {{info:Function, warn:Function, error:Function}} [deps.log]
   */
  constructor({ client, options = {}, emit, timers = globalThis, now = Date.now, log = console }) {
    this.client = client;
    this.vin = client.vin;
    this.spin = options.spin ? String(options.spin) : null;
    this.updateInterval = Math.max(MIN_UPDATE_INTERVAL_MS, Number(options.updateInterval) || 15 * 60 * 1000);
    this.commandRefreshDelays = Array.isArray(options.commandRefreshDelays) && options.commandRefreshDelays.length ? options.commandRefreshDelays : [75 * 1000, 180 * 1000];
    this.emit = emit;
    this.timers = timers;
    this.now = now;
    this.log = log;
    this.budget = new RateBudget({ limitPerHour: options.limitPerHour || 20, reserveForCommands: options.reserveForCommands ?? 4, now });

    this.model = null;
    this.fetchedAt = null;
    this.keyExpiresAt = null;
    this.pending = null; // { action: "start"|"stop", operation, mode, durationMinutes, at }
    this.lastCommand = null; // { operation, mode, durationMinutes, startedAt }
    this.error = null; // { key, detail, at, retryAt }
    this.notice = null; // { key, at, retryAt }
    this.loading = false;

    this._pollTimer = null;
    this._followUpTimers = [];
    this._stopped = false;
  }

  start() {
    this._stopped = false;
    this.refresh({ reason: "initial" });
  }

  stop() {
    this._stopped = true;
    this._clearPoll();
    this._clearFollowUps();
  }

  state() {
    return {
      vin: this.vin,
      model: this.model,
      fetchedAt: this.fetchedAt,
      keyExpiresAt: this.keyExpiresAt,
      budget: this.budget.snapshot(),
      pending: this.pending,
      lastCommand: this.lastCommand,
      error: this.error,
      notice: this.notice,
      loading: this.loading,
      hasSpin: Boolean(this.spin)
    };
  }

  broadcast() {
    this.emit(this.state());
  }

  // ---------- status ----------

  /**
   * @param {{reason?: "initial"|"poll"|"manual"|"followup", kind?: "status"|"command"}} [opts]
   */
  async refresh({ reason = "poll", kind = "status" } = {}) {
    if (this._stopped) return;
    if (this.loading) return;
    if (!this.budget.canSpend(kind)) {
      const retryAt = this.budget.nextAllowedAt(kind);
      if (reason === "manual") {
        this.notice = { key: "NOTICE_REFRESH_LATER", at: this.now(), retryAt };
        this.broadcast();
      }
      if (reason !== "followup") this._schedulePoll(Math.max(retryAt - this.now(), 1000));
      return;
    }

    this.loading = true;
    if (reason === "manual") this.notice = null;
    this.broadcast();
    try {
      const res = await this._call(() => this.client.getVehicle());
      this.model = shapeVehicle(res.data);
      this.fetchedAt = new Date(this.now()).toISOString();
      if (this.error && this.error.source === "status") this.error = null;
      this._reconcilePending();
    } catch (err) {
      this._setError(err, "status");
    } finally {
      this.loading = false;
      if (reason !== "followup") this._schedulePoll(this.updateInterval);
      this.broadcast();
    }
  }

  // ---------- commands ----------

  /** @param {{mode:"HEATING"|"VENTILATION", durationMinutes:number}} request */
  async startClimate(request = {}) {
    const capabilities = this.model ? this.model.capabilities : null;
    const plan = planStart(capabilities, request);
    if (!plan) return this._fail("ERROR_OPERATION_NOT_SUPPORTED");
    if (plan.operation === "startAuxiliaryHeating" && !this.spin) return this._fail("ERROR_NO_SPIN");

    return this._command("start", plan.operation, () => {
      switch (plan.operation) {
        case "startAuxiliaryHeating":
          return this.client.startAuxiliaryHeating({ ...plan.body, spin: this.spin });
        case "startActiveVentilation":
          return this.client.startActiveVentilation();
        case "startAirConditioning":
          return this.client.startAirConditioning(plan.body);
        default:
          throw new Error(`unknown operation ${plan.operation}`);
      }
    }, request);
  }

  async stopClimate() {
    const plan = planStop(this.model, this.lastCommand && this.lastCommand.operation);
    if (!plan) return this._fail("ERROR_OPERATION_NOT_SUPPORTED");
    return this._command("stop", plan.operation, () => this.client[plan.operation](), {});
  }

  async _command(action, operation, fn, request) {
    if (this._stopped) return false;
    if (this.pending) return this._fail("NOTICE_BUSY", { notice: true });
    if (!this.budget.canSpend("command")) {
      return this._fail("ERROR_RATE_LIMIT", { retryAt: this.budget.nextAllowedAt("command") });
    }

    this.pending = { action, operation, mode: request.mode || null, durationMinutes: request.durationMinutes || null, at: this.now() };
    this.error = null;
    this.notice = null;
    this.broadcast();

    try {
      await this._call(fn);
      if (action === "start") {
        this.lastCommand = { operation, mode: request.mode || null, durationMinutes: Number.isFinite(request.durationMinutes) ? request.durationMinutes : null, startedAt: this.now() };
      } else {
        this.lastCommand = null;
      }
      this._scheduleFollowUps();
      this.broadcast();
      return true;
    } catch (err) {
      this.pending = null;
      this._setError(err, "command");
      this.broadcast();
      return false;
    }
  }

  /** Clears `pending` once the car reports the state the command asked for. */
  _reconcilePending() {
    if (!this.pending) return;
    const active = activeClimate(this.model);
    const done = this.pending.action === "start" ? Boolean(active) : !active;
    if (done) {
      this.pending = null;
      this._clearFollowUps();
    }
  }

  _scheduleFollowUps() {
    this._clearFollowUps();
    const delays = this.commandRefreshDelays;
    delays.forEach((delay, i) => {
      const isLast = i === delays.length - 1;
      const handle = this.timers.setTimeout(async () => {
        if (!this.pending) return;
        // The first check right after a command may dip into the command reserve.
        await this.refresh({ reason: "followup", kind: i === 0 ? "command" : "status" });
        if (isLast && this.pending) {
          // Accepted by the API but never confirmed by the car: tell the user, don't block the UI.
          this.pending = null;
          this.notice = { key: "NOTICE_NOT_CONFIRMED", at: this.now(), retryAt: null };
          this.broadcast();
        }
      }, delay);
      this._followUpTimers.push(handle);
    });
  }

  // ---------- plumbing ----------

  async _call(fn) {
    try {
      const res = await fn();
      this.budget.record();
      this.budget.update(res.meta);
      if (res.meta && res.meta.keyExpiresAt) this.keyExpiresAt = res.meta.keyExpiresAt;
      return res;
    } catch (err) {
      if (err instanceof SkodaApiError) {
        if (err.status !== null && err.status !== 401 && err.status !== 403) this.budget.record();
        this.budget.update(err.meta);
        if (err.status === 429 && !(err.retryAfterMs > 0)) this.budget.blockFor(60 * 1000);
        if (err.meta && err.meta.keyExpiresAt) this.keyExpiresAt = err.meta.keyExpiresAt;
      }
      throw err;
    }
  }

  _setError(err, source) {
    const key = errorKey(err);
    const level = key === "ERROR_VEHICLE_BUSY" || key === "ERROR_NETWORK" ? "warn" : "error";
    this.log[level](`[MMM-MySkoda] ${source} failed: ${key}${err && err.message ? ` (${err.message})` : ""}`);
    this.error = {
      key,
      source,
      detail: err && err.detail ? err.detail : null,
      at: this.now(),
      retryAt: err && err.retryAfterMs ? this.now() + err.retryAfterMs : null
    };
  }

  _fail(key, { retryAt = null, notice = false } = {}) {
    const entry = { key, source: "command", detail: null, at: this.now(), retryAt };
    if (notice) this.notice = entry;
    else this.error = entry;
    this.broadcast();
    return false;
  }

  _schedulePoll(delay) {
    if (this._stopped) return;
    this._clearPoll();
    this._pollTimer = this.timers.setTimeout(() => this.refresh({ reason: "poll" }), delay);
  }

  _clearPoll() {
    if (this._pollTimer) this.timers.clearTimeout(this._pollTimer);
    this._pollTimer = null;
  }

  _clearFollowUps() {
    for (const handle of this._followUpTimers) this.timers.clearTimeout(handle);
    this._followUpTimers = [];
  }
}

module.exports = { VehicleController, MIN_UPDATE_INTERVAL_MS };
