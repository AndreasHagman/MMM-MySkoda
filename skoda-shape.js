"use strict";

/*
 * Pure functions turning a MyŠkoda `VehicleResponse` into the small view model
 * the frontend renders. No I/O here, so everything is unit-testable.
 *
 * Rule from the API docs: a missing field means "unknown", never a specific
 * value. Every section therefore is `null` when its part is absent, and every
 * field inside it is `null` when the car did not report it.
 */

const HEATER_ACTIVE_STATES = new Set(["PREHEATING", "HEATING_AUXILIARY", "VENTILATION"]);
const AC_ACTIVE_STATES = new Set(["COOLING", "HEATING", "HEATING_AUXILIARY", "VENTILATION"]);
const VENTILATION_ACTIVE_STATES = new Set(["PREHEATING", "VENTILATION"]);

function num(value) {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function str(value) {
  return typeof value === "string" && value.length ? value : null;
}

function known(value) {
  const s = str(value);
  return s && s !== "UNKNOWN" && s !== "UNSUPPORTED" ? s : null;
}

function minutes(seconds) {
  const n = num(seconds);
  return n === null ? null : Math.round(n / 60);
}

function temperature(t) {
  if (!t || typeof t !== "object") return null;
  const value = num(t.value);
  if (value === null) return null;
  return { value, unit: t.unit === "FAHRENHEIT" ? "FAHRENHEIT" : "CELSIUS" };
}

function shapeFuel(fuelStatus) {
  if (!fuelStatus || typeof fuelStatus !== "object") return null;
  const engines = [fuelStatus.primaryEngineRange, fuelStatus.secondaryEngineRange]
    .filter((e) => e && typeof e === "object")
    .map((e) => ({
      type: str(e.engineType),
      rangeKm: num(e.remainingRangeInKm),
      fuelLevelPercent: num(e.currentFuelLevelInPercent),
      socPercent: num(e.currentSoCInPercent)
    }));
  const primary = engines[0] || null;
  return {
    carType: str(fuelStatus.carType),
    totalRangeKm: num(fuelStatus.totalRangeInKm) ?? (primary ? primary.rangeKm : null),
    fuelLevelPercent: primary ? primary.fuelLevelPercent : null,
    adBlueRangeKm: num(fuelStatus.adBlueRange),
    engines
  };
}

/** true = locked, false = unlocked, null = unknown. */
function lockState(overall) {
  if (overall.reliableLockStatus === "LOCKED" || overall.locked === "YES" || overall.doorsLocked === "YES") return true;
  if (overall.reliableLockStatus === "UNLOCKED" || overall.locked === "NO" || overall.doorsLocked === "NO") return false;
  if (overall.doorsLocked === "OPENED" || overall.doorsLocked === "TRUNK_OPENED") return false;
  return null;
}

function shapeLocks(status) {
  if (!status || typeof status !== "object" || !status.overall) return null;
  const overall = status.overall;
  const detail = status.detail || {};
  const locks = {
    locked: lockState(overall),
    doors: known(overall.doors),
    windows: known(overall.windows),
    lights: known(overall.lights),
    trunk: known(detail.trunk) ?? (overall.doorsLocked === "TRUNK_OPENED" ? "OPEN" : null),
    bonnet: known(detail.bonnet),
    sunroof: known(detail.sunroof)
  };
  const warnings = [];
  if (locks.locked === false) warnings.push("UNLOCKED");
  if (locks.doors === "OPEN") warnings.push("DOORS_OPEN");
  if (locks.windows === "OPEN") warnings.push("WINDOWS_OPEN");
  if (locks.trunk === "OPEN") warnings.push("TRUNK_OPEN");
  if (locks.bonnet === "OPEN") warnings.push("BONNET_OPEN");
  if (locks.sunroof === "OPEN") warnings.push("SUNROOF_OPEN");
  if (locks.lights === "ON") warnings.push("LIGHTS_ON");
  locks.warnings = warnings;
  return locks;
}

function shapeAuxHeating(aux) {
  if (!aux || typeof aux !== "object") return null;
  const state = known(aux.state);
  return {
    state,
    active: state ? HEATER_ACTIVE_STATES.has(state) : null,
    startMode: known(aux.startMode),
    durationMinutes: minutes(aux.durationInSeconds),
    targetTemperature: temperature(aux.targetTemperature),
    estimatedReadyAt: str(aux.estimatedReachOfTargetTemperatureAt)
  };
}

function shapeAirConditioning(ac) {
  if (!ac || typeof ac !== "object") return null;
  const state = known(ac.state);
  const wh = ac.windowHeating && typeof ac.windowHeating === "object" ? ac.windowHeating : null;
  return {
    state,
    active: state ? AC_ACTIVE_STATES.has(state) : null,
    targetTemperature: temperature(ac.targetTemperature),
    estimatedReadyAt: str(ac.estimatedReachOfTargetTemperatureAt),
    withoutExternalPower: typeof ac.airConditioningWithoutExternalPower === "boolean" ? ac.airConditioningWithoutExternalPower : null,
    windowHeating: wh ? { front: known(wh.front), rear: known(wh.rear) } : null
  };
}

function shapeActiveVentilation(v) {
  if (!v || typeof v !== "object") return null;
  const state = known(v.state);
  return {
    state,
    active: state ? VENTILATION_ACTIVE_STATES.has(state) : null,
    durationMinutes: minutes(v.durationInSeconds)
  };
}

function shapePosition(p) {
  if (!p || typeof p !== "object") return null;
  const gps = p.gpsCoordinates && typeof p.gpsCoordinates === "object" ? p.gpsCoordinates : null;
  return {
    state: str(p.state),
    address: str(p.formattedAddress),
    latitude: gps ? num(gps.latitude) : null,
    longitude: gps ? num(gps.longitude) : null
  };
}

function shapeCharging(c) {
  if (!c || typeof c !== "object") return null;
  const status = c.status || {};
  const battery = status.battery || {};
  const settings = c.settings || {};
  const rangeMeters = num(battery.remainingCruisingRangeInMeters);
  return {
    state: str(status.state),
    errorReason: str(status.chargingErrorReason),
    socPercent: num(battery.stateOfChargeInPercent),
    rangeKm: rangeMeters === null ? null : Math.round(rangeMeters / 1000),
    powerKw: num(status.chargePowerInKw),
    minutesToFull: num(status.remainingTimeToFullyChargedInMinutes),
    fullyChargedAt: str(status.fullyChargedAt),
    chargeType: known(status.chargeType),
    plugConnected: status.plugConnectionState === "CONNECTED" ? true : status.plugConnectionState === "DISCONNECTED" ? false : null,
    plugLocked: status.plugLockState === "LOCKED" ? true : status.plugLockState === "UNLOCKED" ? false : null,
    targetPercent: num(settings.targetStateOfChargeInPercent)
  };
}

/**
 * What the touch panel may offer, derived from `operations`. When the car did
 * not report its operations (OPERATIONS_UNAVAILABLE) we fall back to what the
 * status parts imply, so the panel does not vanish on a transient error.
 */
function shapeCapabilities(vehicle, operationsKnown) {
  const ops = new Map();
  for (const op of Array.isArray(vehicle.operations) ? vehicle.operations : []) {
    if (op && typeof op.name === "string") {
      const params = Array.isArray(op.vehicleDependentParameters) ? op.vehicleDependentParameters.map((p) => p && p.name).filter(Boolean) : [];
      ops.set(op.name, params);
    }
  }
  const has = (name, fallbackPart) => (operationsKnown ? ops.has(name) : Boolean(vehicle[fallbackPart]));
  const auxParams = ops.get("startAuxiliaryHeating") || [];
  return {
    operationsKnown,
    auxiliaryHeating: has("startAuxiliaryHeating", "auxiliaryHeating"),
    auxiliaryHeatingStartMode: auxParams.includes("startMode"),
    auxiliaryHeatingTargetTemperature: auxParams.includes("targetTemperature"),
    activeVentilation: has("startActiveVentilation", "activeVentilation"),
    airConditioning: has("startAirConditioning", "airConditioning"),
    charging: has("startCharging", "charging")
  };
}

function latestTimestamp(parts) {
  let best = null;
  for (const part of parts) {
    const ts = part && typeof part === "object" ? Date.parse(part.carCapturedTimestamp) : NaN;
    if (!Number.isNaN(ts) && (best === null || ts > best)) best = ts;
  }
  return best === null ? null : new Date(best).toISOString();
}

function shapeVehicle(response) {
  const vehicle = response && typeof response.vehicle === "object" && response.vehicle ? response.vehicle : {};
  const errors = Array.isArray(response && response.errors) ? response.errors.filter((e) => e && typeof e.type === "string").map((e) => ({ type: e.type, description: str(e.description) })) : [];
  const operationsKnown = Array.isArray(vehicle.operations);

  return {
    vin: str(vehicle.vin),
    name: str(vehicle.name),
    licensePlate: str(vehicle.licensePlate),
    renderUrl: str(vehicle.renderUrl),
    capturedAt: latestTimestamp([vehicle.status, vehicle.fuelStatus, vehicle.odometer, vehicle.airConditioning, vehicle.auxiliaryHeating, vehicle.activeVentilation, vehicle.charging]),
    fuel: shapeFuel(vehicle.fuelStatus),
    locks: shapeLocks(vehicle.status),
    climate: {
      auxiliaryHeating: shapeAuxHeating(vehicle.auxiliaryHeating),
      airConditioning: shapeAirConditioning(vehicle.airConditioning),
      activeVentilation: shapeActiveVentilation(vehicle.activeVentilation)
    },
    odometerKm: vehicle.odometer ? num(vehicle.odometer.mileageInKm) : null,
    position: shapePosition(vehicle.parkingPosition),
    charging: shapeCharging(vehicle.charging),
    capabilities: shapeCapabilities(vehicle, operationsKnown),
    errors
  };
}

/** Which climate function, if any, is running right now. */
function activeClimate(model) {
  const c = model && model.climate;
  if (!c) return null;
  if (c.auxiliaryHeating && c.auxiliaryHeating.active) return { kind: "auxiliaryHeating", state: c.auxiliaryHeating.state };
  if (c.activeVentilation && c.activeVentilation.active) return { kind: "activeVentilation", state: c.activeVentilation.state };
  if (c.airConditioning && c.airConditioning.active) return { kind: "airConditioning", state: c.airConditioning.state };
  return null;
}

/**
 * Builds the API call for a "start" press in the touch panel.
 * @param {object} capabilities from shapeVehicle
 * @param {{mode:"HEATING"|"VENTILATION", durationMinutes:number, targetTemperature?:object}} request
 * @returns {{operation:string, body:object}|null} null when the car cannot do it.
 */
function planStart(capabilities, { mode, durationMinutes, targetTemperature } = {}) {
  if (!capabilities) return null;
  const durationInSeconds = Number.isFinite(durationMinutes) && durationMinutes > 0 ? Math.round(durationMinutes * 60) : undefined;

  if (mode === "VENTILATION") {
    if (capabilities.auxiliaryHeating && capabilities.auxiliaryHeatingStartMode) {
      return { operation: "startAuxiliaryHeating", body: { durationInSeconds, startMode: "VENTILATION" } };
    }
    if (capabilities.activeVentilation) return { operation: "startActiveVentilation", body: {} };
    return null;
  }

  if (capabilities.auxiliaryHeating) {
    const body = { durationInSeconds };
    if (capabilities.auxiliaryHeatingStartMode) body.startMode = "HEATING";
    if (targetTemperature && capabilities.auxiliaryHeatingTargetTemperature) body.targetTemperature = targetTemperature;
    return { operation: "startAuxiliaryHeating", body };
  }
  if (capabilities.airConditioning) {
    return { operation: "startAirConditioning", body: targetTemperature ? { targetTemperature } : {} };
  }
  return null;
}

/** The stop call matching whatever is running (or the last thing we started). */
function planStop(model, lastStartedOperation) {
  const active = activeClimate(model);
  const kind = active ? active.kind : null;
  if (kind === "auxiliaryHeating" || (!kind && lastStartedOperation === "startAuxiliaryHeating")) return { operation: "stopAuxiliaryHeating" };
  if (kind === "activeVentilation" || (!kind && lastStartedOperation === "startActiveVentilation")) return { operation: "stopActiveVentilation" };
  if (kind === "airConditioning" || (!kind && lastStartedOperation === "startAirConditioning")) return { operation: "stopAirConditioning" };
  if (model && model.capabilities && model.capabilities.auxiliaryHeating) return { operation: "stopAuxiliaryHeating" };
  return null;
}

/** Maps a SkodaApiError (or anything thrown) to a translation key the frontend shows. */
function errorKey(err) {
  if (!err) return "ERROR_UNKNOWN";
  switch (err.problemType) {
    case "api-key-expired":
      return "ERROR_KEY_EXPIRED";
    case "api-key-not-authorized":
      return "ERROR_KEY_NOT_AUTHORIZED";
    case "operation-not-authorized":
      return "ERROR_OPERATION_NOT_AUTHORIZED";
    case "operation-not-supported":
      return "ERROR_OPERATION_NOT_SUPPORTED";
    case "operation-disabled":
      return "ERROR_OPERATION_DISABLED";
    case "rate-limit-exceeded":
      return "ERROR_RATE_LIMIT";
    case "vehicle-not-accepting-requests":
      return "ERROR_VEHICLE_BUSY";
    case "network":
      return "ERROR_NETWORK";
    default:
      break;
  }
  if (err.status === 401) return "ERROR_KEY_INVALID";
  if (err.status === 403) return "ERROR_KEY_NOT_AUTHORIZED";
  if (err.status === 404) return "ERROR_VEHICLE_NOT_FOUND";
  if (err.status === 429) return "ERROR_RATE_LIMIT";
  if (err.status >= 500) return "ERROR_SERVER";
  return "ERROR_UNKNOWN";
}

module.exports = { shapeVehicle, activeClimate, planStart, planStop, errorKey };
