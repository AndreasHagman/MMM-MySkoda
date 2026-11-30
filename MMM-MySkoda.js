"use strict";

Module.register("MMM-MySkoda", {
  defaults: {
    apiKey: null, // use "**SECRET_SKODA_API_KEY**" together with hideConfigSecrets: true
    vin: null,
    spin: null, // S-PIN, required for the parking heater; prefer "**SECRET_SKODA_SPIN**"
    mode: "touch", // "touch" | "display"
    width: 420, // px (number) or any CSS width; the module is laid out for a tablet column
    sections: ["fuel", "locks", "climate", "odometer", "position", "charging"],
    exclude: [], // hide items: any section name above, or "header", "plate", "updated", "fuelBar"
    showImage: false,
    showLocation: true,
    showPlate: true,
    defaultDuration: 20, // minutes
    minDuration: 10,
    maxDuration: 60,
    durationStep: 10,
    defaultClimateMode: "HEATING", // "HEATING" | "VENTILATION"
    collapsed: true, // touch mode: show only the car button until it is tapped
    autoClose: 60 * 1000, // ms without a tap before the module folds back to the button (0 = never)
    pinLock: false, // true = a number pad asks for a PIN before the panel opens (checked on the server)
    pinCode: null, // PIN for the pad; default is the S-PIN. Prefer "${SECRET_SKODA_PANEL_PIN}"
    toggleImage: null, // image for the button, e.g. "modules/MMM-MySkoda/my-logo.png"; default: the car's render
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
    this.open = !this._collapsible();
    this._autoCloseTimer = null;
    this.token = null; // PIN session from node_helper
    this.pinEntry = null; // digits typed so far; null = number pad hidden
    this.pinMessage = null; // { key, vars } after a wrong PIN
    this.pinRequestId = null;
    this._overlayEl = null; // centred modal, appended to <body>
    this._inModal = false;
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
    } else if (notification === "MYSKODA_UNLOCK_RESULT") {
      if (!payload || payload.identifier !== this.identifier || payload.requestId !== this.pinRequestId) return;
      this._pinResult(payload);
    } else if (notification === "MYSKODA_SESSION_EXPIRED") {
      if (!payload || payload.identifier !== this.identifier || payload.token !== this.token) return;
      this.token = null;
      this.open = false;
      this._resetConfirm();
      this.updateDom(0);
    } else if (notification === "MYSKODA_CONFIG_ERROR") {
      if (!payload || payload.identifier !== this.identifier) return;
      this.configError = payload.key;
      this.updateDom(0);
    }
  },

  suspend() {
    this._stopTick();
    this._syncOverlay(null);
  },

  resume() {
    this._syncTick();
    this.updateDom(0);
  },

  // ------------------------------------------------------------------ DOM

  /**
   * Touch mode (collapsible): the module itself is only the car button; the PIN
   * pad and the full panel open as a modal centred on the screen, like the
   * MMM-Spotify-Sonos overlay. Otherwise the full view sits in the region.
   */
  getDom() {
    if (!this._collapsible()) {
      const root = this._fullView(false);
      if (this.config.width) root.style.width = typeof this.config.width === "number" ? `${this.config.width}px` : this.config.width;
      return root;
    }
    const model = this.state && this.state.model;
    // Never show the open view without a PIN session when the lock is on.
    if (this._pinLocked()) this.open = false;
    // A command in flight keeps the panel open so its progress stays visible.
    const held = !this._pinLocked() && Boolean(this.state && this.state.pending);
    const showPad = this.pinEntry !== null;
    const showPanel = !showPad && (this.open || held);

    const root = el("div", "mmm-myskoda mode-touch collapsed");
    root.appendChild(this._toggleButton(model, showPad || showPanel));
    this._syncOverlay(showPad ? this._pinPad() : showPanel ? this._fullView(true) : null);
    return root;
  },

  /** Puts `content` in the centred modal, or removes the modal when null. */
  _syncOverlay(content) {
    if (!content) {
      if (this._overlayEl) this._overlayEl.remove();
      this._overlayEl = null;
      return;
    }
    if (!this._overlayEl) {
      const backdrop = el("div", "myskoda-backdrop");
      // A tap on the dimmed area around the card closes it.
      backdrop.addEventListener("click", (event) => {
        if (event.target === backdrop) this._closeModal();
      });
      document.body.appendChild(backdrop);
      this._overlayEl = backdrop;
    }
    const sheet = el("div", "mmm-myskoda mode-touch myskoda-sheet");
    sheet.appendChild(content);
    this._overlayEl.replaceChildren(sheet);
  },

  _closeModal() {
    if (this.pinEntry !== null) {
      this.pinEntry = null;
      this.pinMessage = null;
      this._touchOpen();
      this.updateDom(0);
    } else {
      this._setOpen(false);
    }
  },

  _closeButton() {
    const close = el("button", "myskoda-icon-button myskoda-close");
    close.type = "button";
    close.setAttribute("aria-label", this.translate("CLOSE"));
    close.appendChild(icon("fa-xmark"));
    close.addEventListener("click", (event) => {
      event.stopPropagation();
      this._closeModal();
    });
    return close;
  },

  /** Status, controls and messages. `inModal` = rendered inside the centred card. */
  _fullView(inModal) {
    const root = el("div", `myskoda-view mmm-myskoda mode-${this.config.mode === "display" ? "display" : "touch"}`);
    const model = this.state && this.state.model;
    this._inModal = inModal;
    // Any tap inside the open card restarts the auto-close countdown.
    if (inModal) root.addEventListener("click", () => this._touchOpen());

    if (!model && inModal) {
      const header = el("div", "myskoda-header");
      header.appendChild(el("div", "myskoda-titles"));
      header.appendChild(this._closeButton());
      root.appendChild(header);
    }
    if (this.configError) {
      root.appendChild(this._message("error", this.translate(this.configError)));
      return root;
    }
    if (!this.state || (!this.state.model && !this.state.error)) {
      root.appendChild(el("div", "myskoda-loading dimmed", this.translate("LOADING")));
      return root;
    }

    if (model) {
      const display = this.config.mode === "display";
      this._controlsShown = !display && Boolean(this._controls(model));
      // The card in the touch modal always keeps its header (close / refresh live there).
      if (inModal || !this._excluded("header")) root.appendChild(this._header(model));
      if (this._controlsShown) {
        const panel = this._climatePanel(model);
        if (panel) root.appendChild(panel);
      }
      if (display) {
        root.appendChild(this._displayBody(model));
      } else {
        const grid = el("div", "myskoda-sections");
        for (const name of this._sectionNames()) {
          const section = this._section(name, model);
          if (section) grid.appendChild(section);
        }
        root.appendChild(grid);
      }
    }

    const banner = this._banner();
    if (banner) root.appendChild(banner);
    return root;
  },

  _header(model) {
    const header = el("div", "myskoda-header");
    if ((this._inModal || this.config.showImage) && model.renderUrl) {
      const img = el("img", "myskoda-render");
      img.src = model.renderUrl;
      img.alt = "";
      header.appendChild(img);
    }
    const titles = el("div", "myskoda-titles");
    titles.appendChild(el("div", "myskoda-name bright", model.name || "Škoda"));
    const sub = [];
    if (this.config.showPlate && !this._excluded("plate") && model.licensePlate) sub.push(model.licensePlate);
    const updated = model.capturedAt || this.state.fetchedAt;
    if (updated && !this._excluded("updated")) sub.push(this.translate("UPDATED", { time: this._formatWhen(updated) }));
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
      refresh.addEventListener("click", () => this._send("MYSKODA_REFRESH"));
      header.appendChild(refresh);
    }
    if (this._inModal) header.appendChild(this._closeButton());
    return header;
  },

  /** Round button with the car (or a custom image) that folds the whole module in and out. */
  _toggleButton(model, open) {
    const active = model ? this._activeKind(model) : null;
    const button = el("button", `myskoda-toggle-button${open ? " open" : ""}${active ? " running" : ""}`);
    button.type = "button";
    button.setAttribute("aria-expanded", String(open));
    button.setAttribute("aria-label", this.translate(open ? "HIDE_DETAILS" : "SHOW_DETAILS"));
    const src = this.config.toggleImage || (model && model.renderUrl);
    if (src) {
      const img = el("img", "myskoda-toggle-image");
      img.src = src;
      img.alt = "";
      img.addEventListener("error", () => img.replaceWith(icon("fa-car-side")));
      button.appendChild(img);
    } else {
      button.appendChild(icon("fa-car-side"));
    }
    if (active) button.appendChild(el("span", "myskoda-toggle-dot"));
    // While folded away, an orange dot tells that the open view has an error or warning.
    if (!open && this._alertLevel()) button.appendChild(el("span", `myskoda-toggle-dot alert ${this._alertLevel()}`));
    button.addEventListener("click", (event) => {
      event.stopPropagation();
      if (!open && this._pinLocked()) this._showPinPad();
      else this._setOpen(!open);
    });
    return button;
  },

  /** Touch mode folds into a single button unless `collapsed: false`. */
  _collapsible() {
    if (this.config.mode === "display") return false;
    const legacy = this.config.controlsCollapsed; // older option name, still honoured
    return (legacy === undefined ? this.config.collapsed : legacy) !== false;
  },

  _autoCloseMs() {
    const legacy = this.config.controlsAutoClose; // older option name, still honoured
    const ms = Number(legacy === undefined ? this.config.autoClose : legacy);
    return ms > 0 ? ms : 0;
  },

  /** "error" | "warn" | null: whether the folded button should flag something. */
  _alertLevel() {
    if (this.configError) return "error";
    if (!this.state) return null;
    const banner = this._bannerInfo();
    return banner && banner.level !== "info" ? banner.level : null;
  },

  _setOpen(open) {
    this.open = open;
    if (!open) {
      this._resetConfirm();
      this._dropSession();
    }
    this._touchOpen();
    this.updateDom(0);
  },

  /** Restart the auto-close countdown after any tap in the open module. */
  _touchOpen() {
    clearTimeout(this._autoCloseTimer);
    this._autoCloseTimer = null;
    const ms = this._autoCloseMs();
    const padShown = this.pinEntry !== null;
    if (!(this.open || padShown) || !this._collapsible() || !(ms || padShown)) return;
    this._autoCloseTimer = setTimeout(() => {
      this._autoCloseTimer = null;
      if (!padShown && this.state && this.state.pending) return this._touchOpen();
      this.open = false;
      this.pinEntry = null;
      this.pinMessage = null;
      this._resetConfirm();
      this._dropSession();
      this.updateDom(0);
    }, padShown ? Math.min(ms || 30000, 30000) : ms);
  },

  // ------------------------------------------------------------------ PIN lock

  /** True when the server wants a PIN and this browser has no session yet. */
  _pinLocked() {
    return Boolean(this.state && this.state.pinLength > 0 && !this.token);
  },

  _send(notification, extra = {}) {
    this.sendSocketNotification(notification, { identifier: this.identifier, token: this.token, ...extra });
  },

  _dropSession() {
    if (!this.token) return;
    this.sendSocketNotification("MYSKODA_LOCK", { identifier: this.identifier, token: this.token });
    this.token = null;
  },

  _showPinPad() {
    this.pinEntry = "";
    this.pinMessage = null;
    this._touchOpen();
    this.updateDom(0);
  },

  _pinKey(key) {
    if (this.pinEntry === null || this.pinRequestId) return;
    const length = (this.state && this.state.pinLength) || 4;
    if (key === "cancel") {
      this.pinEntry = null;
      this.pinMessage = null;
    } else if (key === "back") {
      this.pinEntry = this.pinEntry.slice(0, -1);
    } else if (this.pinEntry.length < length) {
      this.pinEntry += key;
      if (this.pinEntry.length === length) {
        this.pinRequestId = Math.random().toString(36).slice(2) + Date.now().toString(36);
        this.sendSocketNotification("MYSKODA_UNLOCK", { identifier: this.identifier, pin: this.pinEntry, requestId: this.pinRequestId });
      }
    }
    this._touchOpen();
    this.updateDom(0);
  },

  _pinResult(result) {
    this.pinRequestId = null;
    if (result.ok) {
      this.token = result.token;
      this.pinEntry = null;
      this.pinMessage = null;
      this.open = true;
    } else {
      this.pinEntry = "";
      this.pinMessage = result.lockedUntil
        ? { key: "PIN_LOCKED", vars: { time: this._formatTime(result.lockedUntil) } }
        : { key: "PIN_WRONG", vars: { n: result.attemptsLeft } };
      this._pinShake = true;
    }
    this._touchOpen();
    this.updateDom(0);
  },

  _pinPad() {
    const length = (this.state && this.state.pinLength) || 4;
    const pad = el("div", `myskoda-pinpad${this._pinShake ? " shake" : ""}`);
    this._pinShake = false;
    const title = el("div", "myskoda-pin-title");
    title.appendChild(icon("fa-lock"));
    title.appendChild(el("span", "", this.translate("PIN_TITLE")));
    pad.appendChild(title);

    const dots = el("div", "myskoda-pin-dots");
    for (let i = 0; i < length; i++) dots.appendChild(el("span", `myskoda-pin-dot${i < this.pinEntry.length ? " filled" : ""}`));
    pad.appendChild(dots);

    const msg = this.pinMessage;
    pad.appendChild(el("div", `myskoda-pin-message${msg ? " error" : ""}`, msg ? this.translate(msg.key, msg.vars) : this.pinRequestId ? "…" : " "));

    const busy = Boolean(this.pinRequestId);
    const grid = el("div", "myskoda-pin-grid");
    const keys = ["1", "2", "3", "4", "5", "6", "7", "8", "9", "cancel", "0", "back"];
    for (const key of keys) {
      const b = el("button", `myskoda-pin-key${key.length > 1 ? " aux" : ""}`);
      b.type = "button";
      b.disabled = busy;
      if (key === "cancel") {
        b.setAttribute("aria-label", this.translate("PIN_CANCEL"));
        b.appendChild(icon("fa-xmark"));
      } else if (key === "back") {
        b.setAttribute("aria-label", this.translate("PIN_DELETE"));
        b.appendChild(icon("fa-delete-left"));
      } else {
        b.textContent = key;
      }
      b.addEventListener("click", (event) => {
        event.stopPropagation();
        this._pinKey(key);
      });
      grid.appendChild(b);
    }
    pad.appendChild(grid);
    return pad;
  },

  _section(name, model) {
    switch (name) {
      case "fuel":
        return this._fuelTile(model.fuel);
      case "locks":
        return this._locksTile(model.locks);
      case "climate":
        return this._climateTile(model);
      case "odometer":
        return model.odometerKm === null ? null : this._tile("fa-road", this.translate("ODOMETER"), `${this._num(model.odometerKm)} km`);
      case "position":
        return this.config.showLocation ? this._positionTile(model.position) : null;
      case "charging":
        return this._chargingTile(model.charging);
      default:
        return null;
    }
  },

  _excluded(name) {
    return Array.isArray(this.config.exclude) && this.config.exclude.includes(name);
  },

  _sectionNames() {
    return (Array.isArray(this.config.sections) ? this.config.sections : []).filter((name) => !this._excluded(name));
  },

  // ------------------------------------------------------------------ display mode

  /**
   * Mirror-style layout without boxes: the range (or battery) as a big number,
   * a row of small stats underneath, and the parked address as a dim line.
   */
  _displayBody(model) {
    const body = el("div", "myskoda-display");
    const names = this._sectionNames();
    const hasFuel = model.fuel && (model.fuel.totalRangeKm !== null || model.fuel.fuelLevelPercent !== null);
    const hasCharging = model.charging && (model.charging.socPercent !== null || model.charging.state !== null);
    const hero = names.find((n) => (n === "fuel" && hasFuel) || (n === "charging" && hasCharging));
    if (hero) body.appendChild(hero === "fuel" ? this._fuelHero(model.fuel) : this._chargingHero(model.charging));

    const stats = el("div", "myskoda-stats");
    for (const name of names) {
      if (name === hero || name === "position") continue;
      const stat = this._stat(name, model);
      if (stat) stats.appendChild(stat);
    }
    if (stats.childNodes.length) body.appendChild(stats);

    if (names.includes("position") && this.config.showLocation && model.position) {
      const text = model.position.state === "IN_MOTION" ? this.translate("IN_MOTION") : model.position.address;
      if (text) {
        const line = el("div", "myskoda-place");
        line.appendChild(icon("fa-location-dot"));
        line.appendChild(el("span", "", text));
        body.appendChild(line);
      }
    }
    return body;
  },

  _hero({ iconName, value, unit, label, percent, percentText, low, note, cls }) {
    const hero = el("div", `myskoda-hero${cls ? ` ${cls}` : ""}`);
    const top = el("div", "myskoda-hero-top");
    top.appendChild(icon(iconName));
    const big = el("span", "myskoda-hero-value bright", value);
    if (unit) big.appendChild(el("span", "myskoda-hero-unit", unit));
    top.appendChild(big);
    top.appendChild(el("span", "myskoda-hero-label", label));
    hero.appendChild(top);
    if (percent !== null && percent !== undefined && !this._excluded("fuelBar")) {
      const row = el("div", "myskoda-hero-bar");
      row.appendChild(bar(percent, "", low ? "low" : ""));
      row.appendChild(el("span", "myskoda-hero-percent", percentText));
      hero.appendChild(row);
    }
    if (note) hero.appendChild(el("div", "myskoda-hero-note", note));
    return hero;
  },

  _fuelHero(fuel) {
    const notes = [];
    const secondary = fuel.engines[1];
    if (secondary && secondary.socPercent !== null) notes.push(`${this.translate("ELECTRIC")} ${secondary.socPercent} %`);
    if (secondary && secondary.rangeKm !== null) notes.push(`${this._num(secondary.rangeKm)} km`);
    if (fuel.adBlueRangeKm !== null) notes.push(`AdBlue ${this._num(fuel.adBlueRangeKm)} km`);
    return this._hero({
      iconName: "fa-gas-pump",
      value: fuel.totalRangeKm === null ? "–" : this._num(fuel.totalRangeKm),
      unit: fuel.totalRangeKm === null ? "" : " km",
      label: this.translate("RANGE"),
      percent: fuel.fuelLevelPercent,
      percentText: fuel.fuelLevelPercent === null ? "" : `${fuel.fuelLevelPercent} %`,
      low: fuel.fuelLevelPercent !== null && fuel.fuelLevelPercent <= 15,
      note: notes.join(" · ")
    });
  },

  _chargingHero(ch) {
    const notes = [];
    if (ch.rangeKm !== null) notes.push(`${this._num(ch.rangeKm)} km`);
    if (ch.state) notes.push(this.translate(`CHARGING_${ch.state}`, ch.state));
    if (ch.state === "CHARGING") {
      if (ch.powerKw !== null) notes.push(`${ch.powerKw} kW`);
      if (ch.minutesToFull !== null) notes.push(this.translate("FULL_IN", { time: this._duration(ch.minutesToFull) }));
    } else if (ch.plugConnected !== null) {
      notes.push(this.translate(ch.plugConnected ? "PLUG_CONNECTED" : "PLUG_DISCONNECTED"));
    }
    return this._hero({
      iconName: ch.state === "CHARGING" ? "fa-bolt" : "fa-battery-half",
      value: ch.socPercent === null ? "–" : String(ch.socPercent),
      unit: ch.socPercent === null ? "" : " %",
      label: this.translate("BATTERY"),
      percent: ch.socPercent,
      percentText: ch.targetPercent !== null ? `→ ${ch.targetPercent} %` : "",
      low: ch.socPercent !== null && ch.socPercent <= 15,
      note: notes.join(" · "),
      cls: ch.state === "CHARGING" ? "active" : ""
    });
  },

  /** One small icon + value + label column in the display-mode stat row. */
  _stat(name, model) {
    let spec = null;
    if (name === "locks" && model.locks) {
      const locks = model.locks;
      const warnings = locks.warnings.filter((w) => w !== "UNLOCKED");
      spec = {
        iconName: locks.locked === false ? "fa-lock-open" : "fa-lock",
        value: locks.locked === true ? this.translate("LOCKED") : locks.locked === false ? this.translate("UNLOCKED") : this.translate("UNKNOWN"),
        label: warnings.length ? warnings.map((w) => this.translate(`WARN_${w}`, w)).join(" · ") : this.translate("DOORS_LOCK"),
        cls: locks.locked === false || warnings.length ? "warn" : locks.locked === true ? "ok" : ""
      };
    } else if (name === "climate") {
      const pick = this._climatePick(model);
      if (pick) {
        const [labelKey, part, operation] = pick;
        const remaining = part.active ? this._remainingMinutes(operation) : null;
        let value = this.translate(`STATE_${part.state}`, part.state);
        if (remaining !== null) value += ` · ${remaining} min`;
        else if (part.active && part.estimatedReadyAt) value += ` · ${this._formatTime(part.estimatedReadyAt)}`;
        spec = { iconName: this._climateIcon(part.state, part.active), value, label: this.translate(labelKey), cls: part.active ? "active" : "" };
      }
    } else if (name === "odometer" && model.odometerKm !== null) {
      spec = { iconName: "fa-road", value: `${this._num(model.odometerKm)} km`, label: this.translate("ODOMETER") };
    } else if (name === "fuel" && model.fuel && model.fuel.totalRangeKm !== null) {
      spec = { iconName: "fa-gas-pump", value: `${this._num(model.fuel.totalRangeKm)} km`, label: this.translate("RANGE") };
    } else if (name === "charging" && model.charging && model.charging.socPercent !== null) {
      const charging = model.charging.state === "CHARGING";
      spec = { iconName: charging ? "fa-bolt" : "fa-battery-half", value: `${model.charging.socPercent} %`, label: this.translate("BATTERY"), cls: charging ? "active" : "" };
    }
    if (!spec) return null;
    const stat = el("div", `myskoda-stat${spec.cls ? ` ${spec.cls}` : ""}`);
    const value = el("div", "myskoda-stat-value");
    value.appendChild(icon(spec.iconName));
    value.appendChild(el("span", "", spec.value));
    stat.appendChild(value);
    stat.appendChild(el("div", "myskoda-stat-label", spec.label));
    return stat;
  },

  _tile(iconName, label, value, { cls = "", wide = false, extra = [] } = {}) {
    const tile = el("div", `myskoda-tile${wide ? " wide" : ""}${cls ? ` ${cls}` : ""}`);
    const head = el("div", "myskoda-tile-label");
    head.appendChild(icon(iconName));
    head.appendChild(el("span", "", label));
    tile.appendChild(head);
    tile.appendChild(el("div", "myskoda-tile-value", value));
    for (const node of extra) if (node) tile.appendChild(node);
    return tile;
  },

  _note(text, cls) {
    return el("div", `myskoda-tile-note${cls ? ` ${cls}` : ""}`, text);
  },

  _fuelTile(fuel) {
    if (!fuel || (fuel.totalRangeKm === null && fuel.fuelLevelPercent === null)) return null;
    const extra = [];
    if (fuel.fuelLevelPercent !== null && !this._excluded("fuelBar")) extra.push(bar(fuel.fuelLevelPercent, `${fuel.fuelLevelPercent} %`, fuel.fuelLevelPercent <= 15 ? "low" : ""));
    const notes = [];
    const secondary = fuel.engines[1];
    if (secondary && secondary.socPercent !== null) notes.push(`${this.translate("ELECTRIC")} ${secondary.socPercent} %`);
    if (secondary && secondary.rangeKm !== null) notes.push(`${this._num(secondary.rangeKm)} km`);
    if (fuel.adBlueRangeKm !== null) notes.push(`AdBlue ${this._num(fuel.adBlueRangeKm)} km`);
    if (notes.length) extra.push(this._note(notes.join(" · ")));
    return this._tile("fa-gas-pump", this.translate("RANGE"), fuel.totalRangeKm === null ? "–" : `${this._num(fuel.totalRangeKm)} km`, { extra });
  },

  _locksTile(locks) {
    if (!locks) return null;
    const value = locks.locked === true ? this.translate("LOCKED") : locks.locked === false ? this.translate("UNLOCKED") : this.translate("UNKNOWN");
    const warnings = locks.warnings.filter((w) => w !== "UNLOCKED");
    let note = null;
    if (warnings.length) note = this._note(warnings.map((w) => this.translate(`WARN_${w}`, w)).join(" · "), "myskoda-warn-text");
    else if (locks.doors || locks.windows) note = this._note(this.translate("ALL_CLOSED"));
    const cls = locks.locked === false || warnings.length ? "warn" : locks.locked === true ? "ok" : "";
    return this._tile(locks.locked === false ? "fa-lock-open" : "fa-lock", this.translate("DOORS_LOCK"), value, { cls, extra: [note] });
  },

  /** The climate system worth showing: the running one, else the first the car reports. */
  _climatePick(model) {
    const c = model.climate;
    const candidates = [
      c.auxiliaryHeating && c.auxiliaryHeating.state ? ["AUX_HEATER", c.auxiliaryHeating, "startAuxiliaryHeating"] : null,
      c.activeVentilation && c.activeVentilation.state ? ["VENTILATION", c.activeVentilation, "startActiveVentilation"] : null,
      c.airConditioning && c.airConditioning.state ? ["AIR_CONDITIONING", c.airConditioning, "startAirConditioning"] : null
    ].filter(Boolean);
    return candidates.find(([, p]) => p.active) || candidates[0] || null;
  },

  _climateTile(model) {
    // In touch mode the control strip already shows the heater's state.
    if (this._controlsShown) return null;
    const pick = this._climatePick(model);
    if (!pick) return null;
    const [labelKey, part, operation] = pick;
    const c = model.climate;
    const extra = [];
    const wh = c.airConditioning && c.airConditioning.windowHeating;
    if (wh && (wh.front === "ON" || wh.rear === "ON")) {
      const which = [wh.front === "ON" ? this.translate("FRONT") : null, wh.rear === "ON" ? this.translate("REAR") : null].filter(Boolean).join(" + ");
      extra.push(this._note(`${this.translate("WINDOW_HEATING")}: ${which}`));
    }
    return this._tile(this._climateIcon(part.state, part.active), this.translate(labelKey), this._climateText(part, operation), { cls: part.active ? "active" : "", extra });
  },

  _climateText(part, operation) {
    let text = this.translate(`STATE_${part.state}`, part.state);
    const remaining = part.active ? this._remainingMinutes(operation) : null;
    if (remaining !== null) text += ` · ${this.translate("MINUTES_LEFT", { min: remaining })}`;
    else if (part.active && part.estimatedReadyAt) text += ` · ${this.translate("READY_AT", { time: this._formatTime(part.estimatedReadyAt) })}`;
    if (part.targetTemperature) text += ` · ${this._temp(part.targetTemperature)}`;
    return text;
  },

  _climateIcon(state, active) {
    if (state === "VENTILATION") return active ? "fa-fan fa-spin" : "fa-fan";
    if (state === "COOLING") return "fa-snowflake";
    return "fa-fire";
  },

  _positionTile(position) {
    if (!position) return null;
    const text = position.state === "IN_MOTION" ? this.translate("IN_MOTION") : position.address;
    if (!text) return null;
    return this._tile("fa-location-dot", this.translate("PARKED_AT"), text, { wide: true, cls: "position" });
  },

  _chargingTile(ch) {
    if (!ch || (ch.socPercent === null && ch.state === null)) return null;
    const extra = [];
    if (ch.socPercent !== null) extra.push(bar(ch.socPercent, ch.targetPercent !== null ? `→ ${ch.targetPercent} %` : "", ch.socPercent <= 15 ? "low" : ""));
    const notes = [];
    if (ch.rangeKm !== null) notes.push(`${this._num(ch.rangeKm)} km`);
    if (ch.state) notes.push(this.translate(`CHARGING_${ch.state}`, ch.state));
    if (ch.state === "CHARGING") {
      if (ch.powerKw !== null) notes.push(`${ch.powerKw} kW`);
      if (ch.minutesToFull !== null) notes.push(this.translate("FULL_IN", { time: this._duration(ch.minutesToFull) }));
    } else if (ch.plugConnected !== null) {
      notes.push(this.translate(ch.plugConnected ? "PLUG_CONNECTED" : "PLUG_DISCONNECTED"));
    }
    if (notes.length) extra.push(this._note(notes.join(" · ")));
    return this._tile(ch.state === "CHARGING" ? "fa-bolt" : "fa-battery-half", this.translate("BATTERY"), ch.socPercent === null ? "–" : `${ch.socPercent} %`, { extra, cls: ch.state === "CHARGING" ? "active" : "" });
  },

  // ------------------------------------------------------------------ touch controls

  /** What the control strip can offer, or null when the car has nothing to control. */
  _controls(model) {
    const caps = model.capabilities;
    const heater = caps.auxiliaryHeating;
    const canVentilate = (heater && caps.auxiliaryHeatingStartMode) || caps.activeVentilation;
    const ac = !heater && caps.airConditioning;
    if (!heater && !canVentilate && !ac) return null;
    return { caps, heater, canVentilate, ac };
  },

  _climatePanel(model) {
    const ctl = this._controls(model);
    if (!ctl) return null;
    const { caps, heater, canVentilate, ac } = ctl;
    if (!canVentilate && this.climateMode === "VENTILATION") this.climateMode = "HEATING";
    if (!heater && !ac && canVentilate) this.climateMode = "VENTILATION";

    const pending = this.state.pending;
    const active = this._activeKind(model);
    const usesDuration = heater && !(this.climateMode === "VENTILATION" && !caps.auxiliaryHeatingStartMode);

    const panel = el("div", `myskoda-control${active ? " running" : ""}`);

    const top = el("div", "myskoda-control-row");
    const title = el("div", "myskoda-control-title");
    title.appendChild(icon(active ? this._climateIcon(active.state, true) : heater ? "fa-fire" : ac ? "fa-temperature-half" : "fa-fan"));
    title.appendChild(el("span", "", this.translate(heater ? "AUX_HEATER" : ac ? "AIR_CONDITIONING" : "VENTILATION")));
    top.appendChild(title);
    if (active) {
      top.appendChild(el("div", "myskoda-control-status", this._climateText(model.climate[active.kind], active.operation)));
    } else if (canVentilate && (heater || ac)) {
      top.appendChild(this._modeSwitch(ac, pending));
    } else {
      const off = model.climate.auxiliaryHeating || model.climate.airConditioning || model.climate.activeVentilation;
      if (off && off.state) top.appendChild(el("div", "myskoda-control-status dimmed", this.translate(`STATE_${off.state}`, off.state)));
    }
    panel.appendChild(top);

    const bottom = el("div", "myskoda-control-row");
    if (active) {
      const fraction = this._runFraction(active.operation);
      bottom.appendChild(fraction === null ? el("div", "myskoda-control-spacer") : bar(fraction * 100, "", "run"));
    } else if (usesDuration) {
      bottom.appendChild(this._stepper(pending));
    } else {
      bottom.appendChild(el("div", "myskoda-control-spacer"));
    }
    bottom.appendChild(this._actionButton(Boolean(active), pending));
    panel.appendChild(bottom);

    if (heater && !this.state.hasSpin) panel.appendChild(this._note(this.translate("ERROR_NO_SPIN"), "myskoda-warn-text"));
    return panel;
  },

  _modeSwitch(ac, pending) {
    const seg = el("div", "myskoda-segment");
    for (const mode of ["HEATING", "VENTILATION"]) {
      const b = el("button", `myskoda-segment-option${this.climateMode === mode ? " selected" : ""}`, this.translate(mode === "HEATING" ? (ac ? "MODE_CLIMATE" : "MODE_HEATING") : "MODE_VENTILATION"));
      b.type = "button";
      b.disabled = Boolean(pending);
      b.addEventListener("click", () => {
        this.climateMode = mode;
        this._resetConfirm();
        this._touchOpen();
        this.updateDom(0);
      });
      seg.appendChild(b);
    }
    return seg;
  },

  _stepper(pending) {
    const { minDuration, maxDuration, durationStep } = this.config;
    const wrap = el("div", "myskoda-stepper");
    const minus = el("button", "myskoda-step", "−");
    minus.type = "button";
    minus.setAttribute("aria-label", this.translate("LESS"));
    minus.disabled = this.duration <= minDuration || Boolean(pending);
    minus.addEventListener("click", () => this._setDuration(this.duration - durationStep));
    const plus = el("button", "myskoda-step", "+");
    plus.type = "button";
    plus.setAttribute("aria-label", this.translate("MORE"));
    plus.disabled = this.duration >= maxDuration || Boolean(pending);
    plus.addEventListener("click", () => this._setDuration(this.duration + durationStep));
    wrap.appendChild(minus);
    wrap.appendChild(el("div", "myskoda-stepper-value bright", `${this.duration} min`));
    wrap.appendChild(plus);
    return wrap;
  },

  /** Share of the run left (0..1), only for runs started from this mirror. */
  _runFraction(operation) {
    const lc = this.state && this.state.lastCommand;
    if (!lc || lc.operation !== operation || !lc.durationMinutes) return null;
    const total = lc.durationMinutes * 60000;
    const left = lc.startedAt + total - Date.now();
    return left > 0 ? left / total : null;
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
      button.addEventListener("click", () => {
        this._touchOpen();
        this._send("MYSKODA_STOP");
      });
      return button;
    }
    const confirming = this.config.confirmStart && Date.now() < this.confirmUntil;
    button.textContent = this.translate(confirming ? "CONFIRM_START" : "START");
    if (confirming) button.classList.add("confirm");
    button.addEventListener("click", () => {
      this._touchOpen();
      if (this.config.confirmStart && Date.now() >= this.confirmUntil) {
        this.confirmUntil = Date.now() + this.config.confirmTimeout;
        clearTimeout(this._confirmTimer);
        this._confirmTimer = setTimeout(() => this._resetConfirm(true), this.config.confirmTimeout);
        this.updateDom(0);
        return;
      }
      this._resetConfirm();
      this._send("MYSKODA_START", { mode: this.climateMode, durationMinutes: this.duration });
    });
    return button;
  },

  _banner() {
    const info = this._bannerInfo();
    return info ? this._message(info.level, info.text) : null;
  },

  /** The one message worth showing under the tiles, as { level, text }, or null. */
  _bannerInfo() {
    const s = this.state;
    if (s.error) {
      const text = this.translate(s.error.key) + (s.error.retryAt ? ` ${this.translate("RETRY_AT", { time: this._formatTime(s.error.retryAt) })}` : "");
      return { level: s.error.key === "ERROR_VEHICLE_BUSY" || s.error.key === "ERROR_NETWORK" ? "warn" : "error", text };
    }
    if (s.notice) {
      const text = this.translate(s.notice.key) + (s.notice.retryAt ? ` ${this.translate("RETRY_AT", { time: this._formatTime(s.notice.retryAt) })}` : "");
      return { level: "info", text };
    }
    if (s.keyExpiresAt) {
      const days = Math.floor((Date.parse(s.keyExpiresAt) - Date.now()) / 86400000);
      if (days <= this.config.keyExpiryWarningDays) {
        return { level: "warn", text: days < 0 ? this.translate("ERROR_KEY_EXPIRED") : this.translate("KEY_EXPIRES_SOON", { days: Math.max(days, 0), date: new Date(s.keyExpiresAt).toLocaleDateString(this._locale()) }) };
      }
    }
    return null;
  },

  // ------------------------------------------------------------------ helpers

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
    this._touchOpen();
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

  /** Follows MagicMirror's global `timeFormat` (12 or 24); defaults to 24-hour. */
  _hourCycle() {
    return typeof config !== "undefined" && config && Number(config.timeFormat) === 12 ? "h12" : "h23";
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
    return d.toLocaleTimeString(this._locale(), { hour: "2-digit", minute: "2-digit", hourCycle: this._hourCycle() });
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
    return h ? `${h} h ${m} min` : `${m} min`;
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

function bar(percent, label, modifier) {
  const wrap = el("div", `myskoda-bar${modifier ? ` ${modifier}` : ""}`);
  const fill = el("div", "myskoda-bar-fill");
  fill.style.width = `${Math.max(0, Math.min(100, percent))}%`;
  wrap.appendChild(fill);
  wrap.appendChild(el("span", "myskoda-bar-label xsmall", label));
  return wrap;
}
