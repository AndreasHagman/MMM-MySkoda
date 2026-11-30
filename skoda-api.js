"use strict";

/*
 * Thin client for the official MyŠkoda Public API
 * (https://public.api.connect.skoda-auto.cz/docs, contract 1.2.0).
 *
 * Every call resolves to { status, data, meta } on 2xx and throws a
 * SkodaApiError otherwise. `meta` carries the quota and key-expiry headers so
 * callers can keep a local rate budget and warn before the key lapses.
 */

const DEFAULT_BASE_URL = "https://public.api.connect.skoda-auto.cz";
const DEFAULT_TIMEOUT_MS = 30000;

const INCLUDE_PARTS = ["info", "status", "fuelStatus", "odometer", "parkingPosition", "airConditioning", "auxiliaryHeating", "activeVentilation", "charging", "chargingProfiles", "operations"];

class SkodaApiError extends Error {
  constructor({ status, problemType = null, title = null, detail = null, retryAfterMs = null, meta = null, cause = null }) {
    super(detail || title || (status ? `HTTP ${status}` : "Network error"), cause ? { cause } : undefined);
    this.name = "SkodaApiError";
    this.status = status;
    this.problemType = problemType;
    this.title = title;
    this.detail = detail;
    this.retryAfterMs = retryAfterMs;
    this.meta = meta;
  }
}

function headerValue(headers, name) {
  if (!headers || typeof headers.get !== "function") return null;
  const value = headers.get(name);
  return value === undefined ? null : value;
}

function toInt(raw) {
  if (raw === null || raw === undefined || raw === "") return null;
  const n = Number.parseInt(String(raw).split(",")[0].trim(), 10);
  return Number.isFinite(n) ? n : null;
}

/**
 * Retry-After may be delta-seconds or an HTTP date.
 * @returns {number|null} milliseconds to wait, or null when absent/invalid.
 */
function parseRetryAfterMs(headers, now = Date.now()) {
  const raw = headerValue(headers, "retry-after");
  if (raw === null) return null;
  const seconds = Number(raw);
  if (Number.isFinite(seconds)) return seconds >= 0 ? seconds * 1000 : null;
  const at = Date.parse(raw);
  if (Number.isNaN(at)) return null;
  return Math.max(0, at - now);
}

function parseRateLimit(headers) {
  const limit = toInt(headerValue(headers, "ratelimit-limit"));
  const remaining = toInt(headerValue(headers, "ratelimit-remaining"));
  const resetSeconds = toInt(headerValue(headers, "ratelimit-reset"));
  if (limit === null && remaining === null && resetSeconds === null) return null;
  return { limit, remaining, resetSeconds };
}

function parseKeyExpiresAt(headers) {
  const raw = headerValue(headers, "x-api-key-expires-at");
  if (!raw) return null;
  const ms = Date.parse(raw);
  return Number.isNaN(ms) ? null : new Date(ms).toISOString();
}

function parseMeta(headers, now) {
  return {
    rateLimit: parseRateLimit(headers),
    keyExpiresAt: parseKeyExpiresAt(headers),
    retryAfterMs: parseRetryAfterMs(headers, now)
  };
}

/** "https://…/problems/api-key-expired" → "api-key-expired"; "about:blank" → null. */
function problemTypeSlug(type) {
  if (!type || typeof type !== "string" || type === "about:blank") return null;
  const parts = type.split("/").filter(Boolean);
  return parts.length ? parts[parts.length - 1] : null;
}

async function readJson(response) {
  try {
    const text = await response.text();
    return text ? JSON.parse(text) : null;
  } catch {
    return null;
  }
}

function createClient({ apiKey, vin, fetchImpl = globalThis.fetch, baseUrl = DEFAULT_BASE_URL, timeoutMs = DEFAULT_TIMEOUT_MS, now = Date.now } = {}) {
  if (!apiKey) throw new Error("MMM-MySkoda: apiKey is missing");
  if (!vin) throw new Error("MMM-MySkoda: vin is missing");
  if (typeof fetchImpl !== "function") throw new Error("MMM-MySkoda: no fetch implementation available (Node 20+ required)");

  const vehiclePath = `/api/v1/vehicles/${encodeURIComponent(vin)}`;

  async function request(method, path, body) {
    const options = {
      method,
      headers: { "X-API-Key": apiKey, Accept: "application/json, application/problem+json" }
    };
    if (body !== undefined) {
      options.headers["Content-Type"] = "application/json";
      options.body = JSON.stringify(body);
    }
    if (typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function") {
      options.signal = AbortSignal.timeout(timeoutMs);
    }

    let response;
    try {
      response = await fetchImpl(`${baseUrl}${path}`, options);
    } catch (err) {
      throw new SkodaApiError({ status: null, problemType: "network", detail: err && err.message ? err.message : String(err), cause: err });
    }

    const meta = parseMeta(response.headers, now());
    const data = await readJson(response);

    if (response.status >= 200 && response.status < 300) {
      return { status: response.status, data, meta };
    }

    const problem = data && typeof data === "object" ? data : {};
    throw new SkodaApiError({
      status: response.status,
      problemType: problemTypeSlug(problem.type),
      title: problem.title || null,
      detail: problem.detail || null,
      retryAfterMs: meta.retryAfterMs,
      meta
    });
  }

  return {
    vin,

    /** @param {string[]} [include] parts to fetch; omitted = everything the car supports. */
    getVehicle(include) {
      let query = "";
      if (Array.isArray(include) && include.length) {
        const unknown = include.filter((p) => !INCLUDE_PARTS.includes(p));
        if (unknown.length) throw new Error(`MMM-MySkoda: unknown include part(s): ${unknown.join(", ")}`);
        query = `?include=${include.map(encodeURIComponent).join(",")}`;
      }
      return request("GET", `${vehiclePath}${query}`);
    },

    /**
     * @param {object} opts
     * @param {string} opts.spin S-PIN (required by the API)
     * @param {number} [opts.durationInSeconds]
     * @param {"HEATING"|"VENTILATION"} [opts.startMode] only when the car lists it
     * @param {{value:number, unit:"CELSIUS"|"FAHRENHEIT"}} [opts.targetTemperature] only when the car lists it
     */
    startAuxiliaryHeating({ spin, durationInSeconds, startMode, targetTemperature } = {}) {
      if (!spin) throw new Error("MMM-MySkoda: spin (S-PIN) is required to start the parking heater");
      const body = { spin: String(spin) };
      if (Number.isFinite(durationInSeconds)) body.durationInSeconds = Math.round(durationInSeconds);
      if (startMode) body.startMode = startMode;
      if (targetTemperature) body.targetTemperature = targetTemperature;
      return request("POST", `${vehiclePath}/auxiliary-heating/start`, body);
    },

    stopAuxiliaryHeating() {
      return request("POST", `${vehiclePath}/auxiliary-heating/stop`);
    },

    startActiveVentilation() {
      return request("POST", `${vehiclePath}/active-ventilation/start`);
    },

    stopActiveVentilation() {
      return request("POST", `${vehiclePath}/active-ventilation/stop`);
    },

    /** @param {{targetTemperature?:{value:number,unit:string}, airConditioningWithoutExternalPower?:boolean}} [opts] */
    startAirConditioning({ targetTemperature, airConditioningWithoutExternalPower } = {}) {
      const body = {};
      if (targetTemperature) body.targetTemperature = targetTemperature;
      if (typeof airConditioningWithoutExternalPower === "boolean") body.airConditioningWithoutExternalPower = airConditioningWithoutExternalPower;
      return request("POST", `${vehiclePath}/air-conditioning/start`, body);
    },

    stopAirConditioning() {
      return request("POST", `${vehiclePath}/air-conditioning/stop`);
    }
  };
}

module.exports = {
  DEFAULT_BASE_URL,
  INCLUDE_PARTS,
  SkodaApiError,
  createClient,
  parseRetryAfterMs,
  parseRateLimit,
  parseKeyExpiresAt,
  problemTypeSlug
};
