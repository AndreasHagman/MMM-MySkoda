"use strict";

Module.register("MMM-MySkoda", {
  defaults: {
    apiKey: null, // use "**SECRET_SKODA_API_KEY**" together with hideConfigSecrets: true
    vin: null,
    spin: null, // S-PIN, required for the parking heater; prefer "**SECRET_SKODA_SPIN**"
    mode: "touch", // "touch" | "display"
    sections: ["fuel", "locks", "climate", "odometer", "position", "charging"],
    showImage: false,
    showLocation: true,
    showPlate: true,
    defaultDuration: 20, // minutes
    minDuration: 10,
    maxDuration: 60,
    durationStep: 10,
    defaultClimateMode: "HEATING", // "HEATING" | "VENTILATION"
    confirmStart: true,
    confirmTimeout: 4000,
    updateInterval: 15 * 60 * 1000, // min 5 minutes — the API allows ~20 requests/hour
    reserveForCommands: 4,
    commandRefreshDelays: [75 * 1000, 180 * 1000],
    keyExpiryWarningDays: 14,
    staleAfter: 6 * 60 * 60 * 1000 // grey out data the car captured longer ago than this
  },

  start() {
    this.state = null;
    this.configError = null;
    this.duration = this._clampDuration(this.config.defaultDuration);
    this.climateMode = this.config.defaultClimateMode === "VENTILATION" ? "VENTILATION" : "HEATING";
    this.confirmUntil = 0;
    this._confirmTimer = null;
    this._tickTimer = null;
    this.sendSocketNotification("MYSKODA_CONFIG", { identifier: this.identifier, config: this.config });
  },

  getStyles() {
    return ["font-awesome.css", this.file("css/MMM-MySkoda.css")];
  },

  getTranslations() {
    return {
      en: "translations/en.json",
      nb: "translations/nb.json"
    };
  },

  socketNotificationReceived(notification, payload) {
    if (notification === "MYSKODA_STATE") {
      if (!payload || !Array.isArray(payload.identifiers) || !payload.identifiers.includes(this.identifier)) return;
      this.state = payload;
      this.configError = null;
      this._syncTick();
      this.updateDom(0);
    } else if (notification === "MYSKODA_CONFIG_ERROR") {
      if (!payload || payload.identifier !== this.identifier) return;
      this.configError = payload.key;
      this.updateDom(0);
    }
  },

  suspend() {
    this._stopTick();
  },

  resume() {
    this._syncTick();
    this.updateDom(0);
  },

  // ------------------------------------------------------------------ DOM

  getDom() {
    const root = el("div", `mmm-myskoda mode-${this.config.mode === "display" ? "display" : "touch"}`);

    if (this.configError) {
      root.appendChild(this._message("error", this.translate(this.configError)));
      return root;
    }
    if (!this.state || (!this.state.model && !this.state.error)) {
      root.appendChild(el("div", "myskoda-loading dimmed", this.translate("LOADING")));
      return root;
    }

    const model = this.state.model;
    if (model) {
      root.appendChild(this._header(model));
      const grid = el("div", "myskoda-sections");
      for (const name of this.config.sections) {
        const section = this._section(name, model);
        if (section) grid.appendChild(section);
      }
      root.appendChild(grid);
      if (this.config.mode !== "display") {
        const panel = this._climatePanel(model);
        if (panel) root.appendChild(panel);
      }
    }

    const banner = this._banner();
    if (banner) root.appendChild(banner);
    return root;
  },

  _header(model) {
    const header = el("div", "myskoda-header");
    if (this.config.showImage && model.renderUrl) {
      const img = el("img", "myskoda-render");
      img.src = model.renderUrl;
      img.alt = "";
      header.appendChild(img);
    }
    const titles = el("div", "myskoda-titles");
    titles.appendChild(el("div", "myskoda-name bright", model.name || "Škoda"));
    const sub = [];
    if (this.config.showPlate && model.licensePlate) sub.push(model.licensePlate);
    const updated = model.capturedAt || this.state.fetchedAt;
    if (updated) sub.push(this.translate("UPDATED", { time: this._formatWhen(updated) }));
    const subEl = el("div", "myskoda-sub dimmed xsmall", sub.join(" · "));
    if (this._isStale(model.capturedAt)) subEl.classList.add("myskoda-stale");
    titles.appendChild(subEl);
    header.appendChild(titles);

    if (this.config.mode !== "display") {
      const refresh = el("button", "myskoda-icon-button myskoda-refresh");
      refresh.type = "button";
      refresh.setAttribute("aria-label", this.translate("REFRESH"));
      refresh.appendChild(icon(this.state.loading ? "fa-rotate fa-spin" : "fa-rotate"));
      refresh.disabled = Boolean(this.state.loading);
      refresh.addEventListener("click", () => this.sendSocketNotification("MYSKODA_REFRESH", { identifier: this.identifier }));
      header.appendChild(refresh);
    }
    return header;
  },

  _section(name, model) {
    switch (name) {
      case "fuel":
        return this._fuelSection(model.fuel);
      case "locks":
        return this._locksSection(model.locks);
      case "climate":
        return this._climateSection(model);
      case "odometer":
        return model.odometerKm === null ? null : this._row("fa-road", this.translate("ODOMETER"), `${this._num(model.odometerKm)} km`);
      case "position":
        return this.config.showLocation ? this._positionSection(model.position) : null;
      case "charging":
        return this._chargingSection(model.charging);
      default:
        return null;
    }
  },

  _fuelSection(fuel) {
    if (!fuel || (fuel.totalRangeKm === null && fuel.fuelLevelPercent === null)) return null;
    const section = el("div", "myskoda-section myskoda-fuel");
    const top = el("div", "myskoda-row");
    top.appendChild(icon("fa-gas-pump"));
    top.appendChild(el("span", "myskoda-label", this.translate("RANGE")));
    top.appendChild(el("span", "myskoda-value bright", fuel.totalRangeKm === null ? "–" : `${this._num(fuel.totalRangeKm)} km`));
    section.appendChild(top);
    if (fuel.fuelLevelPercent !== null) section.appendChild(bar(fuel.fuelLevelPercent, `${fuel.fuelLevelPercent} %`, fuel.fuelLevelPercent <= 15 ? "low" : ""));
    const secondary = fuel.engines[1];
    if (secondary && (secondary.socPercent !== null || secondary.rangeKm !== null)) {
      const parts = [];
      if (secondary.socPercent !== null) parts.push(`${secondary.socPercent} %`);
      if (secondary.rangeKm !== null) parts.push(`${this._num(secondary.rangeKm)} km`);
      section.appendChild(this._row("fa-bolt", this.translate("ELECTRIC"), parts.join(" · "), "small"));
    }
    if (fuel.adBlueRangeKm !== null) section.appendChild(this._row("fa-droplet", "AdBlue", `${this._num(fuel.adBlueRangeKm)} km`, "small"));
    return section;
  },

  _locksSection(locks) {
    if (!locks) return null;
    const section = el("div", "myskoda-section myskoda-locks");
    const lockedText = locks.locked === true ? this.translate("LOCKED") : locks.locked === false ? this.translate("UNLOCKED") : this.translate("UNKNOWN");
    const row = this._row(locks.locked === false ? "fa-lock-open" : "fa-lock", this.translate("DOORS_LOCK"), lockedText);
    if (locks.locked === false) row.classList.add("myskoda-warn");
    if (locks.locked === true) row.classList.add("myskoda-ok");
    section.appendChild(row);

    const warnings = locks.warnings.filter((w) => w !== "UNLOCKED");
    const chips = el("div", "myskoda-chips");
    if (warnings.length) {
      for (const w of warnings) chips.appendChild(chip(this.translate(`WARN_${w}`, w), "warn"));
    } else if (locks.doors || locks.windows) {
      chips.appendChild(chip(this.translate("ALL_CLOSED"), "ok"));
    }
    if (chips.childNodes.length) section.appendChild(chips);
    return section;
  },

  _climateSection(model) {
    const c = model.climate;
    const rows = [];
    if (c.auxiliaryHeating && c.auxiliaryHeating.state) {
      rows.push(this._climateRow(c.auxiliaryHeating.active ? (c.auxiliaryHeating.state === "VENTILATION" ? "fa-fan" : "fa-fire") : "fa-fire", this.translate("AUX_HEATER"), c.auxiliaryHeating, "startAuxiliaryHeating"));
    }
    if (c.activeVentilation && c.activeVentilation.state) {
      rows.push(this._climateRow("fa-fan", this.translate("VENTILATION"), c.activeVentilation, "startActiveVentilation"));
    }
    if (c.airConditioning && c.airConditioning.state) {
      rows.push(this._climateRow(c.airConditioning.state === "COOLING" ? "fa-snowflake" : "fa-temperature-half", this.translate("AIR_CONDITIONING"), c.airConditioning, "startAirConditioning"));
      const wh = c.airConditioning.windowHeating;
      if (wh && (wh.front === "ON" || wh.rear === "ON")) {
        const which = [wh.front === "ON" ? this.translate("FRONT") : null, wh.rear === "ON" ? this.translate("REAR") : null].filter(Boolean).join(" + ");
        rows.push(this._row("fa-temperature-arrow-up", this.translate("WINDOW_HEATING"), which, "small"));
      }
    }
    if (!rows.length) return null;
    const section = el("div", "myskoda-section myskoda-climate");
    rows.forEach((r) => section.appendChild(r));
    return section;
  },

  _climateRow(iconName, label, part, operation) {
    let text = this.translate(`STATE_${part.state}`, part.state);
    const remaining = part.active ? this._remainingMinutes(operation) : null;
    if (remaining !== null) text += ` · ${this.translate("MINUTES_LEFT", { min: remaining })}`;
    else if (part.active && part.estimatedReadyAt) text += ` · ${this.translate("READY_AT", { time: this._formatTime(part.estimatedReadyAt) })}`;
    if (part.targetTemperature) text += ` · ${this._temp(part.targetTemperature)}`;
    const row = this._row(iconName, label, text);
    if (part.active) row.classList.add("myskoda-active");
    return row;
  },

  _positionSection(position) {
    if (!position) return null;
    const text = position.state === "IN_MOTION" ? this.translate("IN_MOTION") : position.address;
    if (!text) return null;
    const row = this._row("fa-location-dot", this.translate("PARKED_AT"), text, "small");
    row.classList.add("myskoda-position");
    return row;
  },

  _chargingSection(ch) {
    if (!ch || (ch.socPercent === null && ch.state === null)) return null;
    const section = el("div", "myskoda-section myskoda-charging");
    const parts = [];
    if (ch.rangeKm !== null) parts.push(`${this._num(ch.rangeKm)} km`);
    if (ch.state) parts.push(this.translate(`CHARGING_${ch.state}`, ch.state));
    section.appendChild(this._row(ch.state === "CHARGING" ? "fa-bolt" : "fa-battery-half", this.translate("BATTERY"), parts.join(" · ") || "–"));
    if (ch.socPercent !== null) section.appendChild(bar(ch.socPercent, `${ch.socPercent} %${ch.targetPercent !== null ? ` / ${ch.targetPercent} %` : ""}`, ch.socPercent <= 15 ? "low" : ""));
    if (ch.state === "CHARGING") {
      const extra = [];
      if (ch.powerKw !== null) extra.push(`${ch.powerKw} kW`);
      if (ch.minutesToFull !== null) extra.push(this.translate("FULL_IN", { time: this._duration(ch.minutesToFull) }));
      if (extra.length) section.appendChild(el("div", "myskoda-detail xsmall dimmed", extra.join(" · ")));
    } else if (ch.plugConnected !== null) {
      section.appendChild(el("div", "myskoda-detail xsmall dimmed", this.translate(ch.plugConnected ? "PLUG_CONNECTED" : "PLUG_DISCONNECTED")));
    }
    return section;
  },

  // ------------------------------------------------------------------ touch panel

  _climatePanel(model) {
    const caps = model.capabilities;
    const heater = caps.auxiliaryHeating;
    const canVentilate = (heater && caps.auxiliaryHeatingStartMode) || caps.activeVentilation;
    const ac = !heater && caps.airConditioning;
    if (!heater && !canVentilate && !ac) return null;
    if (!canVentilate && this.climateMode === "VENTILATION") this.climateMode = "HEATING";
    if (!heater && !ac && canVentilate) this.climateMode = "VENTILATION";

    const pending = this.state.pending;
    const active = this._activeKind(model);
    const running = Boolean(active);
    const usesDuration = heater && !(this.climateMode === "VENTILATION" && !caps.auxiliaryHeatingStartMode);

    const panel = el("div", "myskoda-panel");
    panel.appendChild(el("div", "myskoda-panel-title", this.translate(heater ? "AUX_HEATER" : ac ? "AIR_CONDITIONING" : "VENTILATION")));

    if (usesDuration && !running) panel.appendChild(this._durationDial());
    if (running) panel.appendChild(this._runningDial(model, active));

    if (canVentilate && (heater || ac) && !running) {
      const toggle = el("div", "myskoda-toggle");
      toggle.appendChild(el("div", "myskoda-toggle-label xsmall dimmed", this.translate("CHOOSE_OPTION")));
      const pills = el("div", "myskoda-pills");
      for (const mode of ["HEATING", "VENTILATION"]) {
        const pill = el("button", `myskoda-pill${this.climateMode === mode ? " selected" : ""}`, this.translate(mode === "HEATING" ? (ac ? "MODE_CLIMATE" : "MODE_HEATING") : "MODE_VENTILATION"));
        pill.type = "button";
        pill.disabled = Boolean(pending);
        pill.addEventListener("click", () => {
          this.climateMode = mode;
          this._resetConfirm();
          this.updateDom(0);
        });
        pills.appendChild(pill);
      }
      toggle.appendChild(pills);
      panel.appendChild(toggle);
    }

    if (heater && !running && !caps.auxiliaryHeatingTargetTemperature && this.climateMode === "HEATING") {
      panel.appendChild(el("div", "myskoda-hint xsmall dimmed", this.translate("TEMP_HINT")));
    }

    panel.appendChild(this._actionButton(running, pending));
    if (heater && !this.state.hasSpin) panel.appendChild(el("div", "myskoda-hint xsmall myskoda-warn-text", this.translate("ERROR_NO_SPIN")));
    return panel;
  },

  _durationDial() {
    const { minDuration, maxDuration, durationStep } = this.config;
    const wrap = el("div", "myskoda-dial");
    wrap.appendChild(ring((this.duration - 0) / maxDuration));
    const center = el("div", "myskoda-dial-center");
    center.appendChild(el("div", "myskoda-dial-caption xsmall", this.translate("SET_DURATION")));
    const controls = el("div", "myskoda-dial-controls");
    const minus = el("button", "myskoda-step", "−");
    minus.type = "button";
    minus.setAttribute("aria-label", this.translate("LESS"));
    minus.disabled = this.duration <= minDuration || Boolean(this.state.pending);
    minus.addEventListener("click", () => this._setDuration(this.duration - durationStep));
    const plus = el("button", "myskoda-step", "+");
    plus.type = "button";
    plus.setAttribute("aria-label", this.translate("MORE"));
    plus.disabled = this.duration >= maxDuration || Boolean(this.state.pending);
    plus.addEventListener("click", () => this._setDuration(this.duration + durationStep));
    controls.appendChild(minus);
    controls.appendChild(el("div", "myskoda-dial-value bright", `${this.duration} min`));
    controls.appendChild(plus);
    center.appendChild(controls);
    wrap.appendChild(center);
    return wrap;
  },

  _runningDial(model, active) {
    const wrap = el("div", "myskoda-dial running");
    const remaining = this._remainingMinutes(active.operation);
    const total = this.state.lastCommand && this.state.lastCommand.durationMinutes;
    wrap.appendChild(ring(remaining !== null && total ? remaining / total : 1, true));
    const center = el("div", "myskoda-dial-center");
    center.appendChild(icon(active.state === "VENTILATION" ? "fa-fan fa-spin myskoda-dial-icon" : active.kind === "airConditioning" && active.state === "COOLING" ? "fa-snowflake myskoda-dial-icon" : "fa-fire myskoda-dial-icon"));
    center.appendChild(el("div", "myskoda-dial-value bright", remaining !== null ? `${remaining} min` : this.translate(`STATE_${active.state}`, active.state)));
    center.appendChild(el("div", "myskoda-dial-caption xsmall", remaining !== null ? this.translate(`STATE_${active.state}`, active.state) : this.translate("RUNNING")));
    wrap.appendChild(center);
    return wrap;
  },

  _actionButton(running, pending) {
    const button = el("button", "myskoda-action");
    button.type = "button";
    if (pending) {
      button.disabled = true;
      button.classList.add("pending");
      button.appendChild(icon("fa-circle-notch fa-spin"));
      button.appendChild(document.createTextNode(` ${this.translate(pending.action === "start" ? "STARTING" : "STOPPING")}`));
      return button;
    }
    if (running) {
      button.classList.add("stop");
      button.textContent = this.translate("STOP");
      button.addEventListener("click", () => this.sendSocketNotification("MYSKODA_STOP", { identifier: this.identifier }));
      return button;
    }
    const confirming = this.config.confirmStart && Date.now() < this.confirmUntil;
    button.textContent = this.translate(confirming ? "CONFIRM_START" : "START");
    if (confirming) button.classList.add("confirm");
    button.addEventListener("click", () => {
      if (this.config.confirmStart && Date.now() >= this.confirmUntil) {
        this.confirmUntil = Date.now() + this.config.confirmTimeout;
        clearTimeout(this._confirmTimer);
        this._confirmTimer = setTimeout(() => this._resetConfirm(true), this.config.confirmTimeout);
        this.updateDom(0);
        return;
      }
      this._resetConfirm();
      this.sendSocketNotification("MYSKODA_START", { identifier: this.identifier, mode: this.climateMode, durationMinutes: this.duration });
    });
    return button;
  },

  _banner() {
    const s = this.state;
    if (s.error) {
      const text = this.translate(s.error.key) + (s.error.retryAt ? ` ${this.translate("RETRY_AT", { time: this._formatTime(s.error.retryAt) })}` : "");
      return this._message(s.error.key === "ERROR_VEHICLE_BUSY" || s.error.key === "ERROR_NETWORK" ? "warn" : "error", text);
    }
    if (s.notice) {
      const text = this.translate(s.notice.key) + (s.notice.retryAt ? ` ${this.translate("RETRY_AT", { time: this._formatTime(s.notice.retryAt) })}` : "");
      return this._message("info", text);
    }
    if (s.keyExpiresAt) {
      const days = Math.floor((Date.parse(s.keyExpiresAt) - Date.now()) / 86400000);
      if (days <= this.config.keyExpiryWarningDays) {
        return this._message("warn", days < 0 ? this.translate("ERROR_KEY_EXPIRED") : this.translate("KEY_EXPIRES_SOON", { days: Math.max(days, 0), date: new Date(s.keyExpiresAt).toLocaleDateString(this._locale()) }));
      }
    }
    return null;
  },

  // ------------------------------------------------------------------ helpers

  _row(iconName, label, value, size) {
    const row = el("div", `myskoda-row${size ? ` ${size}` : ""}`);
    row.appendChild(icon(iconName));
    row.appendChild(el("span", "myskoda-label", label));
    row.appendChild(el("span", "myskoda-value", value));
    return row;
  },

  _message(level, text) {
    const box = el("div", `myskoda-message ${level} small`);
    box.appendChild(icon(level === "info" ? "fa-circle-info" : "fa-triangle-exclamation"));
    box.appendChild(el("span", "", text));
    return box;
  },

  _activeKind(model) {
    const c = model.climate;
    if (c.auxiliaryHeating && c.auxiliaryHeating.active) return { kind: "auxiliaryHeating", operation: "startAuxiliaryHeating", state: c.auxiliaryHeating.state };
    if (c.activeVentilation && c.activeVentilation.active) return { kind: "activeVentilation", operation: "startActiveVentilation", state: c.activeVentilation.state };
    if (c.airConditioning && c.airConditioning.active) return { kind: "airConditioning", operation: "startAirConditioning", state: c.airConditioning.state };
    return null;
  },

  /** Minutes left, but only when we started it ourselves and know the duration. */
  _remainingMinutes(operation) {
    const lc = this.state && this.state.lastCommand;
    if (!lc || lc.operation !== operation || !lc.durationMinutes) return null;
    const left = Math.ceil((lc.startedAt + lc.durationMinutes * 60000 - Date.now()) / 60000);
    return left > 0 ? left : null;
  },

  _syncTick() {
    const needsTick = Boolean(this.state && this.state.model && this._activeKind(this.state.model));
    if (needsTick && !this._tickTimer) this._tickTimer = setInterval(() => this.updateDom(0), 30000);
    if (!needsTick) this._stopTick();
  },

  _stopTick() {
    if (this._tickTimer) clearInterval(this._tickTimer);
    this._tickTimer = null;
  },

  _resetConfirm(render) {
    this.confirmUntil = 0;
    clearTimeout(this._confirmTimer);
    this._confirmTimer = null;
    if (render) this.updateDom(0);
  },

  _setDuration(value) {
    this.duration = this._clampDuration(value);
    this._resetConfirm();
    this.updateDom(0);
  },

  _clampDuration(value) {
    const { minDuration, maxDuration } = this.config;
    const n = Number(value);
    if (!Number.isFinite(n)) return minDuration;
    return Math.min(maxDuration, Math.max(minDuration, Math.round(n)));
  },

  _isStale(iso) {
    if (!iso) return false;
    return Date.now() - Date.parse(iso) > this.config.staleAfter;
  },

  _locale() {
    return config && config.language ? config.language : undefined;
  },

  _num(n) {
    return Number(n).toLocaleString(this._locale());
  },

  _temp(t) {
    return `${Number(t.value).toLocaleString(this._locale(), { maximumFractionDigits: 1 })} °${t.unit === "FAHRENHEIT" ? "F" : "C"}`;
  },

  _formatTime(value) {
    const d = new Date(value);
    if (Number.isNaN(d.getTime())) return "";
    return d.toLocaleTimeString(this._locale(), { hour: "2-digit", minute: "2-digit" });
  },

  _formatWhen(value) {
    const d = new Date(value);
    if (Number.isNaN(d.getTime())) return "";
    const sameDay = d.toDateString() === new Date().toDateString();
    return sameDay ? this._formatTime(d) : `${d.toLocaleDateString(this._locale(), { day: "numeric", month: "short" })} ${this._formatTime(d)}`;
  },

  _duration(minutes) {
    const h = Math.floor(minutes / 60);
    const m = minutes % 60;
    return h ? `${h} t ${m} min` : `${m} min`;
  }
});

// ---------------------------------------------------------------------- tiny DOM helpers

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = text;
  return node;
}

function icon(name) {
  const i = document.createElement("i");
  i.className = `fa-solid ${name} myskoda-icon`;
  i.setAttribute("aria-hidden", "true");
  return i;
}

function chip(text, level) {
  return el("span", `myskoda-chip ${level}`, text);
}

function bar(percent, label, modifier) {
  const wrap = el("div", `myskoda-bar${modifier ? ` ${modifier}` : ""}`);
  const fill = el("div", "myskoda-bar-fill");
  fill.style.width = `${Math.max(0, Math.min(100, percent))}%`;
  wrap.appendChild(fill);
  wrap.appendChild(el("span", "myskoda-bar-label xsmall", label));
  return wrap;
}

/** 270° arc gauge, like the MyŠkoda app's duration ring. */
function ring(fraction, running) {
  const NS = "http://www.w3.org/2000/svg";
  const r = 88;
  const circumference = 2 * Math.PI * r;
  const sweep = circumference * 0.75;
  const svg = document.createElementNS(NS, "svg");
  svg.setAttribute("viewBox", "0 0 200 200");
  svg.setAttribute("class", `myskoda-ring${running ? " running" : ""}`);
  svg.setAttribute("aria-hidden", "true");
  const make = (cls, length) => {
    const c = document.createElementNS(NS, "circle");
    c.setAttribute("cx", "100");
    c.setAttribute("cy", "100");
    c.setAttribute("r", String(r));
    c.setAttribute("class", cls);
    c.setAttribute("stroke-dasharray", `${length} ${circumference}`);
    c.setAttribute("transform", "rotate(135 100 100)");
    return c;
  };
  svg.appendChild(make("myskoda-ring-track", sweep));
  svg.appendChild(make("myskoda-ring-value", sweep * Math.max(0, Math.min(1, fraction))));
  return svg;
}
