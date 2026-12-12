'use strict';

const crypto = require('crypto');
const http = require('http');
const https = require('https');
const { URL } = require('url');

const PLUGIN_NAME = 'homebridge-ratgdo-forceclose';
const ACCESSORY_NAME = 'RatgdoForceClose';
// Reported to HomeKit as the accessory's FirmwareRevision.
const PLUGIN_VERSION = require('./package.json').version;

// Response timeout for POST /setgdo. ratgdo answers /setgdo straight away —
// also for forceClose, whose button hold runs after the reply — so this
// does not need to scale with forceCloseHoldMs.
const SETGDO_POST_TIMEOUT_MS = 5000;
// Response timeout for the one-shot command POSTs, /reboot and
// /reconnectHomeKit. Longer than a status read's: the command is sent once
// and not repeated, and the device answers it just before it restarts or
// drops WiFi, so a slow reply is worth waiting for.
const COMMAND_POST_TIMEOUT_MS = 5000;
// Response timeout for an ordinary GET /status.json (getStatusJson: the
// status poll, the pre-flight read and the door-state monitoring loops).
const STATUS_READ_TIMEOUT_MS = 3000;
// How often the door state is read while a close is being watched: the
// forceClose monitor, the legacy close-start check and the legacy wait for
// Closed all use this one interval.
const DOOR_STATE_POLL_INTERVAL_MS = 500;
// How often waitForRatgdoReady probes /status.json while ratgdo comes back
// from a flash-write reboot. Faster than the 500ms door-state polls: it is
// waiting for the device to answer at all, not for the door to move.
const READY_PROBE_INTERVAL_MS = 250;
// Response timeout for each of those probes. Shorter than an ordinary
// status read: during the reboot most probes go unanswered, and each one
// that hangs holds up the next.
const READY_PROBE_TIMEOUT_MS = 2000;
// How long after a close request the door may take to report Closing when
// nothing delays it (the opener reacts ~1–2s after a press; the rest is
// margin for slow status reads).
const CLOSE_START_BASE_MS = 10000;
// Largest time-to-close warning delay ratgdo accepts (TTCseconds, 0–30).
// Assumed when the device's current value could not be read.
const MAX_TTC_SECONDS = 30;
// forceClose timing, firmware side: press held forceCloseHoldMs, release,
// this gap, second press held forceCloseHoldMs.
const FORCE_CLOSE_GAP_MS = 1500;
// Full door travel (~12s) plus margin, counted from the moment it starts.
const DOOR_TRAVEL_ALLOWANCE_MS = 17000;
// Floor for the force-close monitoring window (the value used before the
// window was derived from forceCloseHoldMs).
const FORCE_CLOSE_MONITOR_MIN_MS = 30000;
// Pause between seeing Closed and reporting success on the forceClose path.
// Fixed, and deliberately not the configurable postCloseSettleMs (default
// 8s): that one protects the legacy path's restore POST, a flash write, and
// the forceClose path sends nothing after the door has closed.
const FORCE_CLOSE_SETTLE_MS = 1000;
// After a Reconnect HomeKit request the ratgdo cycles its WiFi and is
// unreachable for 5–10s. Status polling stays paused for the configured
// cooldown, but never less than the WiFi-cycle window and never so long
// that the door tile goes stale well after the device is back.
const RECONNECT_HK_MIN_HOLD_MS = 10000;
const RECONNECT_HK_MAX_HOLD_MS = 30000;
// The momentary switches (force close, Reboot, Reconnect HomeKit) flip
// themselves back to Off. A tap that is refused (cooldown, already running,
// no host) resets after the longer delay, so the tile visibly bounces back;
// a tap that ran resets shortly after its request has finished.
const SWITCH_REFUSED_RESET_MS = 800;
const SWITCH_DONE_RESET_MS = 500;
// The door states ratgdo reports as garageDoorState in /status.json, each
// with the name of the HomeKit CurrentDoorState value it is shown as
// (OPEN=0, CLOSED=1, OPENING=2, CLOSING=3, STOPPED=4). This is the one list
// of valid states: anything else — "Unknown" while the device's door
// comms are still starting, a missing field — is not a door state.
// The three momentary triggers. Each has its own busy flag, time of the
// last accepted tap, cooldown and switch service on the accessory (named
// here by property), and its own wording for a refused tap. Used by
// acceptTrigger.
const TRIGGERS = Object.freeze({
  forceClose: {
    busyProp: 'busy',
    lastAtProp: 'lastFiredAt',
    cooldownProp: 'cooldownMs',
    serviceProp: 'switchService',
    cooldownLabel: 'Cooldown',
    busyMessage: 'Force close already in progress. Ignoring.',
    noHostMessage: 'ratgdoHost not configured. Aborting.',
  },
  reboot: {
    busyProp: 'rebootBusy',
    lastAtProp: 'lastRebootAt',
    cooldownProp: 'rebootCooldownMs',
    serviceProp: 'rebootService',
    cooldownLabel: 'Reboot cooldown',
    busyMessage: 'Reboot already in progress. Ignoring.',
    noHostMessage: 'ratgdoHost not configured. Aborting reboot.',
  },
  reconnectHK: {
    busyProp: 'reconnectHKBusy',
    lastAtProp: 'lastReconnectHKAt',
    cooldownProp: 'reconnectHKCooldownMs',
    serviceProp: 'reconnectHKService',
    cooldownLabel: 'Reconnect-HomeKit cooldown',
    busyMessage: 'Reconnect-HomeKit already in progress. Ignoring.',
    noHostMessage: 'ratgdoHost not configured. Aborting reconnect-HomeKit.',
  },
});
const DOOR_STATE_TO_HK = Object.freeze({
  Open: 'OPEN',
  Closed: 'CLOSED',
  Opening: 'OPENING',
  Closing: 'CLOSING',
  Stopped: 'STOPPED',
});

let Service, Characteristic;

module.exports = (api) => {
  Service = api.hap.Service;
  Characteristic = api.hap.Characteristic;
  api.registerAccessory(PLUGIN_NAME, ACCESSORY_NAME, RatgdoForceCloseAccessory);
};

class RatgdoForceCloseAccessory {
  constructor(log, config, api) {
    this.log = log;
    this.config = config || {};

    this.name = this.config.name || 'Force Close Garage';

    // Required: ratgdo base URL
    this.ratgdoHost = normalizeHost(this.config.ratgdoHost, (msg) => this.log.warn(msg));

    // Optional digest auth (only needed if you've enabled "Require Password" on ratgdo)
    this.username = this.config.username || null;
    this.password = this.config.password || null;

    // Which setting to toggle. Default is the one matching the
    // "Get obstruction from GDO status messages" checkbox.
    // Alternative: 'pinBasedObst' (inverted meaning).
    this.settingKey = this.config.settingKey || 'obstFromStatus';

    // Values: bypass = state during the close attempt, normal = state to restore.
    // For obstFromStatus default: bypass=true (use messages, ignore pin),
    //                             normal=false (default, use pin).
    this.bypassValue = this.config.bypassValue !== undefined ? this.config.bypassValue : true;
    this.normalValue = this.config.normalValue !== undefined ? this.config.normalValue : false;

    // Maximum time from Step 2 POST to Step 3 fire. v1.0.5 polls
    // garageDoorState until it reads `Closed`, then waits postCloseSettleMs
    // before Step 3 — so closeWaitMs is now an upper bound, not a fixed
    // sleep. The actual time is door-physical-close (~12s) + settle.
    this.closeWaitMs = clampInt(this.config.closeWaitMs, 1000, 180000, 60000);

    // Small fixed wait after the door is observed Closed but before the
    // Step 3 restore POST. Gives ratgdo a moment to settle before we hit
    // it with another flash-write that may crash/reboot it. 8s default
    // is conservative; lower means a snappier overall sequence.
    this.postCloseSettleMs = clampInt(this.config.postCloseSettleMs, 0, 60000, 8000);

    // Bundle TTCseconds=0 into the same flash POST as the obstFromStatus
    // toggle, then restore the original TTC during the bundled Step 3.
    // ratgdo's TTC is a "warning beep before close" delay (typically
    // 5–10s). When set to 0, the close fires instantly after Step 2,
    // saving the full TTC window per force-close. Bundled into the same
    // flash save so it costs zero extra reboots — one flash for setup,
    // one for restore, identical to the v1.0.4 sequence. Disable only
    // if you want the warning beep during force-close (e.g. for safety
    // when you can't see the door).
    this.bundleTtcZero = this.config.bundleTtcZero !== false;

    // v1.2.0 — forceClose support. When ON and the running ratgdo firmware
    // exposes the forceClose /setgdo handler (custom firmware build, see
    // README), the plugin sends a single POST forceClose=<ms> that
    // simulates wall-button hold-to-close. NO flash write, NO reboot, NO
    // obstFromStatus dance — just one POST and ratgdo holds the button
    // pressed for the configured duration. This is the only software path
    // that closes past a fully-blocked photo-eye. Default OFF for safety
    // and for compatibility with vanilla upstream firmware.
    // v1.2.2: useForceClose defaults to TRUE. With v3.4.4-forceclose.5+
    // firmware doing the auto-double-press internally, the new path is
    // strictly better than the legacy obstFromStatus dance. Set to false
    // explicitly to revert to the v1.0.x behavior (e.g. for vanilla
    // upstream firmware without the forceClose handler).
    this.useForceClose = this.config.useForceClose !== false;
    this.forceCloseHoldMs = clampInt(this.config.forceCloseHoldMs, 1000, 10000, 3500);

    // v1.2.2: present as a HomeKit GarageDoorOpener instead of a Switch.
    // Adds a proper garage-door tile (icon, Open/Closed state, slider).
    // Slider to Closed → triggers force-close. Slider to Open → POSTs
    // garageDoorState=1 (normal open). State driven by status polling
    // (auto-enabled when this is true). Set to false to revert to the
    // v1.0.x momentary-Switch UI.
    this.presentAsGarageDoor = this.config.presentAsGarageDoor !== false;

    // Cooldown to prevent fat-finger re-trigger
    this.cooldownMs = clampInt(this.config.cooldownMs, 0, 120000, 20000);

    // Maximum time to wait for ratgdo to be fully ready after the Step 1
    // obstFromStatus POST. Polls GET /status.json every 250ms and considers
    // ratgdo ready only when (a) HTTP responds AND (b) garageDoorState is a
    // valid state (not "Unknown"). Real serial logs show the HTTP server
    // comes back ~12s after a flash-write reboot but the wall-panel /
    // GDO-comms layer can take ~30s to recover; close commands sent during
    // that window are silently dropped. 45s default covers worst case.
    this.interStepMaxWaitMs = clampInt(this.config.interStepMaxWaitMs, 1000, 90000, 45000);

    this.busy = false;
    this.lastFiredAt = 0;

    // Digest auth nonce cache. After the first 401 challenge, we keep
    // realm / nonce / qop / opaque so subsequent requests
    // can send the Authorization header preemptively (with incrementing
    // nc) instead of doing the unauthed → 401 → authed dance every time.
    // Halves the request count to ratgdo on every force-close sequence,
    // which significantly reduces the load that crashes ratgdo's firmware.
    // Reset on plugin restart or when ratgdo invalidates the nonce (sends
    // 401 to a request that included our cached Authorization header).
    this.cachedAuth = null;

    // v1.1.0 — optional features (all default off, fully additive to v1.0.5).
    // Each toggle gates its own service/behavior; nothing here changes the
    // existing force-close sequence.
    this.enableRebootButton = !!this.config.enableRebootButton;
    this.rebootCooldownMs = clampInt(this.config.rebootCooldownMs, 5000, 600000, 60000);
    // v1.3.0 — Reconnect HomeKit switch. Stateless tile that POSTs
    // /reconnectHomeKit to the device, which cycles WiFi (HomeSpan
    // re-attaches automatically). Hand-recovery for "No Response" without
    // a full reboot. Requires the v3.4.4-forceclose.16+ firmware that
    // ships the /reconnectHomeKit + /refreshHomeKitMDNS endpoints.
    this.enableReconnectHKButton = !!this.config.enableReconnectHKButton;
    this.reconnectHKCooldownMs = clampInt(this.config.reconnectHKCooldownMs, 5000, 600000, 30000);
    this.enableObstructionSensor = !!this.config.enableObstructionSensor;
    this.enableMotionSensor = !!this.config.enableMotionSensor;
    this.statusPollIntervalMs = clampInt(this.config.statusPollIntervalMs, 1000, 60000, 3000);
    this.manageDeviceSettings = !!this.config.manageDeviceSettings;
    this.deviceDefaults = (this.config.deviceDefaults && typeof this.config.deviceDefaults === 'object')
      ? this.config.deviceDefaults
      : {};

    // Reboot state (separate from force-close busy/cooldown).
    this.rebootBusy = false;
    this.lastRebootAt = 0;

    // Reconnect HomeKit state. Cheaper than a reboot — cycles WiFi only,
    // ratgdo stays available within ~5-10s.
    this.reconnectHKBusy = false;
    this.lastReconnectHKAt = 0;

    // Last-observed sensor states — used by the polling loop to diff before
    // calling updateCharacteristic, so HomeKit only sees real edges.
    this.lastObstructed = null;
    this.lastMotion = null;

    // Status polling timer handle.
    this.statusPollTimer = null;
    this._pollTickFn = null;

    this.infoService = new Service.AccessoryInformation()
      .setCharacteristic(Characteristic.Manufacturer, 'DIY')
      .setCharacteristic(Characteristic.Model, 'Ratgdo Force Close')
      .setCharacteristic(Characteristic.SerialNumber, this.name.replace(/\s+/g, '-'))
      .setCharacteristic(Characteristic.FirmwareRevision, PLUGIN_VERSION);

    // Last-known door state (driven by status poll) — used by the
    // GarageDoorOpener service's CurrentDoorState getter and to decide
    // whether to skip the force-close (already Closed).
    this.lastDoorState = null;

    if (this.presentAsGarageDoor) {
      this.garageDoorService = new Service.GarageDoorOpener(this.name);
      setServiceName(this.garageDoorService, this.name);
      this.garageDoorService
        .getCharacteristic(Characteristic.CurrentDoorState)
        .onGet(async () => mapDoorStateToHK(this.lastDoorState));
      this.garageDoorService
        .getCharacteristic(Characteristic.TargetDoorState)
        .onGet(async () => this.targetForDoorState(this.lastDoorState))
        .onSet(this.handleTargetDoorStateSet.bind(this));
      this.garageDoorService
        .getCharacteristic(Characteristic.ObstructionDetected)
        .onGet(async () => !!this.lastObstructed);
    } else {
      this.switchService = new Service.Switch(this.name);
      setServiceName(this.switchService, this.name);
      this.switchService
        .getCharacteristic(Characteristic.On)
        .onGet(async () => false)
        .onSet(this.handleOnSet.bind(this));
    }

    // v1.1.0 — optional Reboot switch. POSTs /reboot to ratgdo. Stateless
    // momentary switch (auto-resets to Off after the request completes).
    // ratgdo's /reboot endpoint is auth-exempt by design but real installs
    // sometimes return 401 — httpRequestWithAuth handles both.
    if (this.enableRebootButton) {
      this.rebootService = new Service.Switch('Reboot', 'reboot');
      setServiceName(this.rebootService, 'Reboot');
      this.rebootService
        .getCharacteristic(Characteristic.On)
        .onGet(async () => false)
        .onSet(this.handleRebootOnSet.bind(this));
    }

    // v1.3.0 — optional Reconnect HomeKit switch. Stateless momentary
    // switch — tap it when iOS shows "No Response" and the firmware
    // cycles WiFi to force HomeSpan to re-attach. Lighter-touch than
    // Reboot (no boot delay; ratgdo stays running). Requires
    // v3.4.4-forceclose.16+ firmware on the ratgdo.
    if (this.enableReconnectHKButton) {
      this.reconnectHKService = new Service.Switch('Reconnect HomeKit', 'reconnect-hk');
      setServiceName(this.reconnectHKService, 'Reconnect HomeKit');
      this.reconnectHKService
        .getCharacteristic(Characteristic.On)
        .onGet(async () => false)
        .onSet(this.handleReconnectHKOnSet.bind(this));
    }

    // v1.1.0 — optional Obstruction ContactSensor. Mirrors status.json's
    // garageObstructed flag. ContactSensorState semantics: NOT_DETECTED
    // (contact open) when obstructed = alarm; DETECTED (contact closed)
    // when clear = normal. iOS Home pushes a phone notification on every
    // state change for ContactSensor when the user enables it in
    // Home → Settings → Notifications for that accessory.
    if (this.enableObstructionSensor) {
      this.obstructionService = new Service.ContactSensor('Obstruction', 'obstruction');
      setServiceName(this.obstructionService, 'Obstruction');
      this.obstructionService
        .getCharacteristic(Characteristic.ContactSensorState)
        .onGet(async () => (this.lastObstructed
          ? Characteristic.ContactSensorState.CONTACT_NOT_DETECTED
          : Characteristic.ContactSensorState.CONTACT_DETECTED));
    }

    // v1.1.0 — optional Motion sensor. Mirrors status.json's garageMotion.
    if (this.enableMotionSensor) {
      this.motionService = new Service.MotionSensor('Motion', 'motion');
      setServiceName(this.motionService, 'Motion');
      this.motionService
        .getCharacteristic(Characteristic.MotionDetected)
        .onGet(async () => !!this.lastMotion);
    }

    if (!this.ratgdoHost) {
      this.log.error('"ratgdoHost" is required (e.g. http://192.168.1.50)');
    }

    if (this.useForceClose) {
      this.log.info(
        `[${this.name}] Mode: useForceClose ON — single POST forceClose=${this.forceCloseHoldMs}ms; firmware does the 2-press hold sequence internally. Requires v3.4.4-forceclose.5+ firmware on ratgdo.`
      );
    } else {
      this.log.info(
        `[${this.name}] Mode: legacy obstFromStatus toggle. POST ${this.settingKey}=${formatVal(this.bypassValue)}${this.bundleTtcZero ? '+TTCseconds=0' : ''} → POST garageDoorState=0 → poll Closed → restore.`
      );
    }
    if (this.presentAsGarageDoor) {
      this.log.info(`[${this.name}] HomeKit accessory: GarageDoorOpener (door tile). Slider→Closed runs force-close, slider→Open runs normal open.`);
    } else {
      this.log.info(`[${this.name}] HomeKit accessory: momentary Switch (legacy v1.0.x style).`);
    }

    // v1.1.0 — async init. Push opted-in device defaults, then start the
    // sensor polling loop if any sensor is enabled. Both are best-effort and
    // log warnings on failure rather than blocking accessory registration.
    if (this.manageDeviceSettings && this.ratgdoHost) {
      this.pushManagedSettings()
        .catch((err) => this.log.warn(`Push managed settings failed: ${err.message}`));
    }
    if ((this.enableObstructionSensor || this.enableMotionSensor || this.presentAsGarageDoor) && this.ratgdoHost) {
      this.startStatusPolling();
    }
  }

  getServices() {
    const services = [this.infoService];
    if (this.garageDoorService) services.push(this.garageDoorService);
    if (this.switchService) services.push(this.switchService);
    if (this.rebootService) services.push(this.rebootService);
    if (this.reconnectHKService) services.push(this.reconnectHKService);
    if (this.obstructionService) services.push(this.obstructionService);
    if (this.motionService) services.push(this.motionService);
    return services;
  }

  // GarageDoorOpener TargetDoorState onSet — slider to Closed runs the
  // force-close path (same as switch tap), slider to Open runs a normal
  // open via /setgdo garageDoorState=1.
  async handleTargetDoorStateSet(value) {
    if (value === Characteristic.TargetDoorState.CLOSED) {
      // Same busy/cooldown/forceClose path as the switch tap — it does the
      // right thing whether useForceClose is on or off.
      this.triggerForceClose();
      return;
    }
    if (value === Characteristic.TargetDoorState.OPEN) {
      try {
        await this.postSetGdoMulti({ garageDoorState: 1 });
        this.log.info('Open requested via HomeKit slider — POST garageDoorState=1');
      } catch (err) {
        this.log.error(`Open POST failed: ${err.message}`);
      }
    }
  }

  // Gate shared by the three momentary triggers (see TRIGGERS). Refuses a
  // tap, in this order, when the trigger's cooldown is still running, when
  // it is already in progress, or when no ratgdoHost is configured: the
  // reason is logged, the switch is reset and false is returned. Otherwise
  // the trigger is marked busy and its cooldown clock started — before
  // returning, so a second tap arriving right behind is refused — and true
  // is returned. Clearing the busy flag afterwards is the caller's job.
  acceptTrigger(trigger) {
    const cooldownMs = this[trigger.cooldownProp];
    const since = Date.now() - this[trigger.lastAtProp];
    if (since < cooldownMs) {
      const remain = Math.ceil((cooldownMs - since) / 1000);
      this.log.warn(`${trigger.cooldownLabel} active, ${remain}s remaining. Ignoring.`);
    } else if (this[trigger.busyProp]) {
      this.log.warn(trigger.busyMessage);
    } else if (!this.ratgdoHost) {
      this.log.error(trigger.noHostMessage);
    } else {
      this[trigger.busyProp] = true;
      this[trigger.lastAtProp] = Date.now();
      return true;
    }
    this.resetMomentarySwitch(this[trigger.serviceProp], SWITCH_REFUSED_RESET_MS);
    return false;
  }

  // Momentary Switch On onSet — switching On runs the force-close.
  async handleOnSet(value) {
    if (!value) return;
    this.triggerForceClose();
  }

  // Start a force-close if the gate allows it. Called by both tiles: the
  // switch (handleOnSet) and the garage-door slider
  // (handleTargetDoorStateSet). Returns at once; the sequence runs in the
  // background and clears the busy flag when it ends.
  triggerForceClose() {
    if (!this.acceptTrigger(TRIGGERS.forceClose)) return;

    // runForceClose resolves for failures it has already logged (POST
    // failed, door never moved, ...), so only announce completion when it
    // reports that the door actually reached Closed.
    this.runForceClose()
      .then((outcome) => {
        if (outcome === 'closed') this.log.info('Force close sequence complete.');
      })
      .catch((err) => this.log.error('Force close error:', err.message))
      .finally(() => {
        this.busy = false;
        this.resetMomentarySwitch(this.switchService, SWITCH_DONE_RESET_MS);
      });
  }

  // Flip a momentary switch back to Off after delayMs. Shared by the
  // force-close, Reboot and Reconnect HomeKit switches. Does nothing when
  // the service does not exist — the force-close switch is absent when the
  // accessory is presented as a garage door.
  resetMomentarySwitch(service, delayMs) {
    if (!service) return;
    setTimeout(() => {
      try {
        service.updateCharacteristic(Characteristic.On, false);
      } catch (e) { /* ignore */ }
    }, delayMs);
  }

  // v1.1.0 — Reboot switch handler. Same shape as handleOnSet: the shared
  // acceptTrigger gate (cooldown, busy, host configured), then async
  // runReboot in the background while the switch auto-resets.
  async handleRebootOnSet(value) {
    if (!value) return;
    if (!this.acceptTrigger(TRIGGERS.reboot)) return;

    this.runReboot()
      .then(() => this.log.info('Reboot command sent. ratgdo will be unavailable for ~30s.'))
      .catch((err) => this.log.error('Reboot error:', err.message))
      .finally(() => {
        this.rebootBusy = false;
        this.resetMomentarySwitch(this.rebootService, SWITCH_DONE_RESET_MS);
      });
  }

  // POST /reboot. Per homekit-ratgdo docs the endpoint is auth-exempt, but
  // some installs return 401 anyway — the existing httpRequestWithAuth
  // handles the digest fallback. After a successful reboot, the cached
  // digest nonce is no longer valid (the device's nonce changes after
  // restart), so clear it; the next request will re-challenge cleanly.
  async runReboot() {
    this.log.info('Sending reboot command to ratgdo');
    const url = `${this.ratgdoHost}/reboot`;
    await this.httpRequestWithAuth(url, {
      method: 'POST',
      headers: { 'Connection': 'close', 'Content-Length': '0' },
      timeoutMs: COMMAND_POST_TIMEOUT_MS,
    });
    this.cachedAuth = null;
  }

  // v1.3.0 — Reconnect HomeKit switch handler. Same shape as
  // handleRebootOnSet: the shared acceptTrigger gate (cooldown, busy, host
  // configured), then async runReconnectHK in the background while the
  // switch auto-resets.
  async handleReconnectHKOnSet(value) {
    if (!value) return;
    if (!this.acceptTrigger(TRIGGERS.reconnectHK)) return;

    this.runReconnectHK()
      .then(() => this.log.info('Reconnect-HomeKit command sent. WiFi will cycle and HomeSpan will re-attach within ~10s.'))
      .catch((err) => this.log.error('Reconnect-HomeKit error:', err.message))
      .finally(() => {
        // v1.4.0: hold reconnectHKBusy for the WiFi-cycle window
        // instead of releasing on POST completion. Firmware sends 200
        // ~500ms after receiving the request (it ACKs THEN cycles
        // WiFi), so without this hold the busy flag would clear within
        // a second and the status-poll loop would resume against a
        // device that's mid-WiFi-cycle, hammering it with retries
        // during the 5–10s outage. Holding until cooldown elapses (or
        // 10s minimum) gives the device time to come back cleanly.
        this.resetMomentarySwitch(this.reconnectHKService, SWITCH_DONE_RESET_MS);
        // Bounded [10s, 30s]: at least 10s for the WiFi-cycle window
        // even if the user picked a short cooldown for re-trigger
        // purposes, but capped at 30s so polling doesn't stay frozen
        // longer than the device actually needs.
        const holdMs = Math.max(RECONNECT_HK_MIN_HOLD_MS, Math.min(this.reconnectHKCooldownMs, RECONNECT_HK_MAX_HOLD_MS));
        setTimeout(() => {
          this.reconnectHKBusy = false;
        }, holdMs);
      });
  }

  // POST /reconnectHomeKit. Firmware cycles WiFi, HomeSpan re-attaches
  // automatically. The endpoint goes through the standard auth path
  // (digest if a www password is configured), unlike /reboot which is
  // auth-exempt. Cached auth nonce remains valid since the device
  // didn't restart — no need to clear cachedAuth.
  async runReconnectHK() {
    this.log.info('Sending reconnect-HomeKit command to ratgdo');
    const url = `${this.ratgdoHost}/reconnectHomeKit`;
    await this.httpRequestWithAuth(url, {
      method: 'POST',
      headers: { 'Connection': 'close', 'Content-Length': '0' },
      timeoutMs: COMMAND_POST_TIMEOUT_MS,
    });
  }

  // v1.1.0 — periodic status polling for the door tile and the Obstruction
  // and Motion sensors. Skips while a force-close, reboot or HomeKit
  // reconnect is busy (no point polling during a flash-write recovery
  // window). A failed read does not slow the loop down: it is logged by
  // getStatusJson and the next read follows at the normal interval. Only a
  // poll that throws unexpectedly is followed by a doubled delay (see
  // scheduleNextPoll).
  startStatusPolling() {
    const polledFor = [
      this.presentAsGarageDoor && 'door tile',
      this.enableObstructionSensor && 'obstruction sensor',
      this.enableMotionSensor && 'motion sensor',
    ].filter(Boolean).join(', ');
    this.log.info(`Starting status polling every ${this.statusPollIntervalMs}ms for: ${polledFor}`);

    const tick = async () => {
      if (this.busy || this.rebootBusy || this.reconnectHKBusy) {
        this.scheduleNextPoll(this.statusPollIntervalMs);
        return;
      }
      const status = await this.getStatusJson('status poll');
      if (status) this.applyStatusToSensors(status);
      this.scheduleNextPoll(this.statusPollIntervalMs);
    };

    this._pollTickFn = tick;
    this.scheduleNextPoll(this.statusPollIntervalMs);
  }

  scheduleNextPoll(delayMs) {
    if (this.statusPollTimer) clearTimeout(this.statusPollTimer);
    // Catch anything the async tick throws — under HB 2.0's stricter Node
    // 22 default an unhandled promise rejection inside a setTimeout
    // callback will crash the child bridge. The tick has no try/catch of
    // its own (a failed status read is not an exception there), so this is
    // the one place an unexpected error in a poll is handled.
    this.statusPollTimer = setTimeout(() => {
      Promise.resolve()
        .then(() => this._pollTickFn())
        .catch((err) => {
          try { this.log.warn(`Status poll tick crashed: ${err && err.message}`); } catch (e) { /* ignore */ }
          // Recurring schedule survives the crash — schedule the next tick
          // at twice the interval so a poll that keeps throwing does not
          // run at full rate.
          this.scheduleNextPoll(this.statusPollIntervalMs * 2);
        });
    }, delayMs);
  }

  // TargetDoorState tracks the direction the door is heading: Open/Opening
  // → OPEN, Closed/Closing → CLOSED. iOS uses it for the slider position.
  // A door Stopped part-way reports target CLOSED, as it always has (so the
  // next tap on the tile asks for Open). Unknown / not-yet-polled states
  // are OPEN, matching mapDoorStateToHK.
  targetForDoorState(state) {
    switch (state) {
      case 'Closed':
      case 'Closing':
      case 'Stopped':
        return Characteristic.TargetDoorState.CLOSED;
      default:
        return Characteristic.TargetDoorState.OPEN;
    }
  }

  // Push a newly observed garageDoorState string to the GarageDoorOpener
  // tile. No-op when there is no tile or the state has not changed.
  applyDoorState(state) {
    if (!this.garageDoorService || typeof state !== 'string') return;
    if (this.lastDoorState === state) return;
    this.log.info(`Door state observed: ${this.lastDoorState || '(initial)'} → ${state}`);
    this.lastDoorState = state;
    const hkCur = mapDoorStateToHK(state);
    try { this.garageDoorService.updateCharacteristic(Characteristic.CurrentDoorState, hkCur); } catch (e) { /* ignore */ }
    const hkTgt = this.targetForDoorState(state);
    try { this.garageDoorService.updateCharacteristic(Characteristic.TargetDoorState, hkTgt); } catch (e) { /* ignore */ }
  }

  applyStatusToSensors(status) {
    // v1.2.2: drive the GarageDoorOpener tile from polled status. iOS Home
    // shows Open/Closed/Opening/Closing on the tile in real time as the
    // door physically moves — no manual refresh needed.
    this.applyDoorState(status.garageDoorState);
    if (this.garageDoorService && typeof status.garageObstructed === 'boolean') {
      if (this.lastObstructed !== status.garageObstructed) {
        // Drive ObstructionDetected on the door tile too (separate update
        // from the optional ContactSensor service below).
        try { this.garageDoorService.updateCharacteristic(Characteristic.ObstructionDetected, !!status.garageObstructed); } catch (e) { /* ignore */ }
      }
    }
    if (this.obstructionService && typeof status.garageObstructed === 'boolean') {
      if (this.lastObstructed !== status.garageObstructed) {
        this.lastObstructed = status.garageObstructed;
        const value = status.garageObstructed
          ? Characteristic.ContactSensorState.CONTACT_NOT_DETECTED
          : Characteristic.ContactSensorState.CONTACT_DETECTED;
        try { this.obstructionService.updateCharacteristic(Characteristic.ContactSensorState, value); } catch (e) { /* ignore */ }
        this.log.info(`Obstruction ${status.garageObstructed ? 'DETECTED' : 'cleared'}`);
      }
    }
    if (this.motionService && typeof status.garageMotion === 'boolean') {
      if (this.lastMotion !== status.garageMotion) {
        this.lastMotion = status.garageMotion;
        try { this.motionService.updateCharacteristic(Characteristic.MotionDetected, status.garageMotion); } catch (e) { /* ignore */ }
        this.log.info(`Motion ${status.garageMotion ? 'detected' : 'cleared'}`);
      }
    }
  }

  // v1.1.0 — push a small allowlisted set of device-side settings to ratgdo
  // on plugin init. Bundled into one /setgdo POST = one flash save (verified
  // in homekit-ratgdo32 web.cpp; same trick the per-tap bundleTtcZero uses).
  // Only keys with non-undefined values are sent, so users can opt in to
  // managing one setting without needing to set them all.
  async pushManagedSettings() {
    const allowed = ['TTCseconds', 'occupancyDuration', 'lightHomeKit', 'motionHomeKit', 'LEDidle'];
    const pairs = {};
    for (const k of allowed) {
      const v = this.deviceDefaults[k];
      if (v !== undefined && v !== null && v !== '') pairs[k] = v;
    }
    if (Object.keys(pairs).length === 0) {
      this.log.info('Manage device settings: enabled but no values set; skipping push.');
      return;
    }
    this.log.info(`Pushing managed device settings to ratgdo: ${describePairs(pairs)}`);
    await this.postSetGdoMulti(pairs);
  }

  // Resolves with the outcome, after logging the details itself:
  //   'closed'         door confirmed Closed
  //   'already-closed' door was Closed before anything was sent
  //   'stopped'        door was opening and was only stopped
  //   'unconfirmed'    close started (or was sent) but Closed was not seen in time
  //   'failed'         POST failed or the door never started closing
  // Rejects only on unexpected errors (legacy path POST failures).
  async runForceClose() {
    // Pre-flight always runs (used by both modes for the early-exit on
    // already-Closed). useForceClose mode then takes a much shorter path
    // that skips the obstFromStatus/TTC dance entirely.
    const status = await this.getStatusJson('pre-flight');
    if (status) {
      const ttcLog = (typeof status.TTCseconds === 'number') ? `, TTCseconds=${status.TTCseconds}` : '';
      // The obstruction-source setting only matters to the legacy path;
      // in forceClose mode it is never read or changed, so leave it out.
      const settingLog = this.useForceClose ? '' : `, ${this.settingKey}=${status[this.settingKey]}`;
      this.log.info(`Pre-flight: door=${status.garageDoorState}${settingLog}${ttcLog}`);
      // The regular status poll is paused while a force-close runs, so
      // feed what we read here to the door tile ourselves.
      this.applyDoorState(status.garageDoorState);
      if (status.garageDoorState === 'Closed') {
        this.log.info('Door already closed. Nothing to do.');
        return 'already-closed';
      }
    }

    return this.useForceClose ? this.runForceCloseDirect(status) : this.runForceCloseLegacy(status);
  }

  // useForceClose mode: single POST, ratgdo simulates wall-button hold.
  // Requires custom firmware that exposes the forceClose /setgdo handler
  // (see README). The plugin sends that POST exactly once and never
  // retries it — the two-press sequence, and any retry when the opener
  // backs out, belong to the firmware (details below).
  // `status` is the pre-flight reading, or null when that read failed.
  async runForceCloseDirect(status) {
    // v1.2.1: forceclose.5+ firmware does the full 2-press override
    // sequence inside a single POST (~8.5s firmware-side: press-hold-
    // release, 1.5s gap, press-hold-release). Plugin sends ONE POST and
    // monitors status until door is Closed. No more retry logic in
    // plugin — it's been moved into the firmware where the timing is
    // tighter and more reliable.
    //
    // Total expected timeline from POST to Closed:
    //   T+0:    POST forceClose
    //   T+0:    firmware press 1
    //   T+3.5s: firmware release 1 (door may start closing if photo eye clear)
    //   T+5s:   firmware press 2 (override engages if photo eye blocked)
    //   T+10s:  motor TTC ends, door begins motion
    //   T+22s:  door fully Closed (~12s close time)
    const t0 = Date.now();
    const startState = status ? status.garageDoorState : 'unknown';
    this.log.info(`Force-close: POST forceClose=${this.forceCloseHoldMs}ms — firmware will run the full 2-press hold sequence (~8.5s). Initial door=${startState}`);
    try {
      await this.postSetGdoMulti({ forceClose: this.forceCloseHoldMs });
      this.log.info(`Force-close: POST returned 200 after ${Date.now() - t0}ms`);
    } catch (err) {
      this.log.error(`Force-close: POST failed — ${err.message}. Is the firmware patched (v3.4.4-forceclose.5+)? See README.`);
      return 'failed';
    }

    // Poll garageDoorState through the whole sequence. Print every state
    // transition so the log shows exactly when each phase happens. The
    // motor's first response usually shows up at ~T+10s (after press 2 +
    // its own TTC); door physically Closed around T+22s.
    const MAX_WAIT_MS = this.forceCloseMonitorWindowMs();
    let lastState = startState;
    let observedClosing = false;
    let doorClosed = false;
    // A forceClose sent while the door is still opening only stops it
    // (current firmware: one press, no second press, door left Stopped).
    // That is the firmware doing what it should, not a failed close, so
    // it gets its own outcome below. When the pre-flight read failed the
    // starting state is taken from the first state seen instead. Only
    // the wording of the result differs: the door is still watched for
    // the whole window, exactly as when a close fails.
    let wasOpening = startState === 'Opening';

    while (Date.now() - t0 < MAX_WAIT_MS) {
      await sleep(DOOR_STATE_POLL_INTERVAL_MS);
      const s = await this.getStatusJson('force-close monitoring');
      if (!s) continue;
      const state = s.garageDoorState;
      // Keep the HomeKit door tile live (Closing → Closed) during the
      // sequence; the regular status poll is paused while busy.
      this.applyDoorState(state);
      const elapsed = ((Date.now() - t0) / 1000).toFixed(1);
      if (state !== lastState) {
        this.log.info(`Force-close: +${elapsed}s — door=${lastState} → ${state}`);
        lastState = state;
        if (state === 'Closing') observedClosing = true;
        if (state === 'Closed') { doorClosed = true; break; }
        if (state === 'Opening' && startState === 'unknown' && !observedClosing) wasOpening = true;
      }
    }

    const totalS = ((Date.now() - t0) / 1000).toFixed(1);
    const stoppedOnly = wasOpening && !observedClosing && lastState === 'Stopped';
    let outcome;
    if (doorClosed) {
      outcome = 'closed';
      await sleep(FORCE_CLOSE_SETTLE_MS);
      this.log.info(`Force-close: SUCCESS — door Closed after ${totalS}s${observedClosing ? '' : ' (no Closing state observed; door may have closed quickly)'}`);
    } else if (stoppedOnly) {
      outcome = 'stopped';
      this.log.warn(`Force-close: the door was still opening, so the firmware only stopped it (door still Stopped after ${totalS}s) — a close request on an opening door does not close it. Request close again to close it.`);
    } else if (observedClosing) {
      outcome = 'unconfirmed';
      this.log.warn(`Force-close: door reached Closing but not yet Closed within ${totalS}s. May still be in motion — check ratgdo state directly.`);
    } else {
      outcome = 'failed';
      this.log.error(`Force-close: FAILED — door state never left ${lastState} within ${totalS}s. Firmware sequence completed but motor refused override. Possible causes: (a) running vanilla firmware without forceClose handler, (b) photo-eye is blocked at the GDO motor's own terminals (independent of ratgdo), (c) hold duration too short — try bumping forceCloseHoldMs.`);
    }
    return outcome;
  }

  // Legacy mode (useForceClose off): flash the obstruction bypass (Step 1),
  // send the close (Step 2), wait for Closed, then restore what Step 1
  // changed (Step 3). `status` is the pre-flight reading, or null when that
  // read failed.
  async runForceCloseLegacy(status) {
    const originalValue = status ? status[this.settingKey] : null;
    const restoreValue = (originalValue !== null && originalValue !== undefined)
      ? originalValue
      : this.normalValue;

    // Bundle TTCseconds=0 into the flash POST when (a) the user opted in
    // (default true) AND (b) we have a pre-flight TTC reading we can
    // restore later AND (c) it's not already 0 (no need to bundle a no-op).
    // /setgdo handles multiple keys in one POST and only flashes ONCE,
    // so adding TTCseconds=0 to the obstFromStatus POST costs zero extra
    // reboots — but skips the ~5–10s warning-beep window that delays
    // every close-confirmation in the v1.0.4 logs.
    const originalTtc = (status && typeof status.TTCseconds === 'number') ? status.TTCseconds : null;
    const willBundleTtc = this.bundleTtcZero && originalTtc !== null && originalTtc !== 0;

    // Skip Step 1 entirely if obstFromStatus already matches bypassValue.
    // No flash, no reboot, no TTC change either — the existing TTC
    // governs how fast the close confirms. Tell the user if the win
    // is being left on the table.
    const skipBypass = originalValue === this.bypassValue;
    let flashApplied = false;

    try {
      if (skipBypass) {
        this.log.info(`Step 1/3 SKIPPED: ${this.settingKey} already ${formatVal(this.bypassValue)}, no flash write needed`);
        if (this.bundleTtcZero && originalTtc !== null && originalTtc !== 0) {
          this.log.info(`  (TTC bundling skipped too — would cost a flash reboot just to disable the ${originalTtc}s warning beep. Set TTCseconds=0 permanently in ratgdo web UI to speed up skip-Step-1 taps.)`);
        }
      } else {
        const pairs = { [this.settingKey]: this.bypassValue };
        if (willBundleTtc) pairs.TTCseconds = 0;
        this.log.info(`Step 1/3: ${describePairs(pairs)} (flash write — ratgdo may briefly become unresponsive)`);
        await this.postSetGdoMulti(pairs);
        flashApplied = true;

        // Wait for ratgdo to be FULLY ready (HTTP up AND GDO-comms back —
        // garageDoorState != "Unknown") before sending the close.
        await this.waitForRatgdoReady();
      }

      this.log.info('Step 2/3: garageDoorState → 0 (close — no flash write)');
      await this.postSetGdoWithRetry({ garageDoorState: 0 });

      // Verify the close actually started — ratgdo's 200 OK only confirms
      // the HTTP request landed; the firmware can crash mid-sequence
      // without the door ever moving. With TTC bundled to 0 this should
      // confirm in <2s instead of ~8s.
      //
      // The window has to outlast the device's time-to-close warning: the
      // door only starts moving once TTCseconds has run. That delay is 0
      // only when this run actually flashed TTCseconds=0 in Step 1;
      // otherwise the device's own value applies (up to 30s), and when it
      // could not be read the maximum is assumed.
      const ttcZeroedThisRun = flashApplied && willBundleTtc;
      const ttcSeconds = ttcZeroedThisRun
        ? 0
        : (originalTtc !== null ? Math.min(Math.max(originalTtc, 0), MAX_TTC_SECONDS) : MAX_TTC_SECONDS);
      const closeStarted = await this.verifyCloseStarted(CLOSE_START_BASE_MS + ttcSeconds * 1000);
      if (!closeStarted) {
        // Returning here runs the finally block below, which puts back
        // whatever Step 1 changed — nothing for the user to restore by hand.
        const restoreNote = flashApplied
          ? 'The settings changed in Step 1 are being restored automatically.'
          : 'No settings were changed, so there is nothing to restore.';
        const waitedS = Math.round((CLOSE_START_BASE_MS + ttcSeconds * 1000) / 1000);
        // An opener stops an opening door on a close request instead of
        // reversing it. That is expected, not a lost close — but only if
        // the door really is Stopped now: the pre-flight reading can be
        // long out of date by this point (Step 1 may have rebooted ratgdo).
        let stoppedWhileOpening = false;
        if (status && status.garageDoorState === 'Opening') {
          const now = await this.getStatusJson('close-start check');
          stoppedWhileOpening = !!now && now.garageDoorState === 'Stopped';
        }
        if (stoppedWhileOpening) {
          this.log.warn(`Door was opening when this sequence began and is now Stopped, not closing (waited ${waitedS}s) — a close request on an opening door only stops it. Request close again to close it. ${restoreNote}`);
          return 'stopped';
        } else {
          this.log.error(`CRITICAL: door did not start closing within ${waitedS}s of the close POST (HTTP 200). The close was lost (likely a ratgdo firmware crash mid-close). ${restoreNote}`);
        }
        return 'failed';
      }

      // Active wait for door to actually finish closing, instead of a
      // fixed sleep. Polls garageDoorState until "Closed" is observed,
      // capped by closeWaitMs. Then a small postCloseSettleMs gives
      // ratgdo a moment before we hit it with the restore flash POST.
      const closedConfirmed = await this.waitForDoorClosed();
      if (closedConfirmed) {
        this.log.info(`  → settling ${this.postCloseSettleMs}ms before restore POST`);
        await sleep(this.postCloseSettleMs);
      } else {
        this.log.warn(`  → door did not confirm Closed within ${this.closeWaitMs}ms; proceeding with restore anyway`);
      }

      // Step 3: bundled restore (only if we actually flashed in Step 1).
      // restoreValue == bypassValue would be a no-op rewrite, so skip.
      if (flashApplied && restoreValue !== this.bypassValue) {
        const pairs = { [this.settingKey]: restoreValue };
        if (willBundleTtc) pairs.TTCseconds = originalTtc;
        this.log.info(`Step 3/3: ${describePairs(pairs)} (bundled flash write — restoring pre-flight values)`);
        await this.postSetGdoWithRetry(pairs);
        flashApplied = false;
      } else {
        this.log.info(`Step 3/3 SKIPPED: nothing changed in this sequence, nothing to restore`);
        flashApplied = false;
      }
      return closedConfirmed ? 'closed' : 'unconfirmed';
    } finally {
      // If Step 1's flash succeeded but we threw before Step 3 finished,
      // restore — using the same bundled pre-flight values.
      if (flashApplied) {
        const pairs = { [this.settingKey]: restoreValue };
        if (willBundleTtc) pairs.TTCseconds = originalTtc;
        this.log.warn(`Restoring ${describePairs(pairs)} after error`);
        try {
          await this.postSetGdoWithRetry(pairs);
        } catch (err) {
          this.log.error(
            `CRITICAL: failed to restore ${describePairs(pairs)}: ${err.message}. ` +
            `Set them manually in the ratgdo web UI.`
          );
        }
      }
    }
  }

  // Active wait for door to reach `Closed` state, capped by closeWaitMs.
  // Replaces the v1.0.4 fixed-sleep approach — fires Step 3 as soon as
  // the door is actually shut, instead of after a worst-case sleep.
  async waitForDoorClosed() {
    const start = Date.now();
    const deadline = start + this.closeWaitMs;
    let lastLoggedState = null;
    while (Date.now() < deadline) {
      // A failed read comes back as null and is simply tried again.
      const status = await this.getStatusJson('waiting for Closed');
      if (status && status.garageDoorState !== lastLoggedState) {
        lastLoggedState = status.garageDoorState;
        this.log.info(`  → ${Math.floor((Date.now() - start) / 1000)}s: door=${status.garageDoorState}`);
      }
      if (status && status.garageDoorState === 'Closed') {
        this.log.info(`  → ratgdo confirms door is Closed (after ${Date.now() - start}ms)`);
        return true;
      }
      await sleep(DOOR_STATE_POLL_INTERVAL_MS);
    }
    return false;
  }

  // How long the useForceClose path watches the door after its POST. The
  // firmware's two presses each last forceCloseHoldMs with a 1.5s gap, the
  // door can take ~2s to report Closing after the second press, and then
  // needs its full travel time. 30s covers the default 3.5s hold; longer
  // holds (up to 10s) need more, or the door would still be moving when
  // the window ends.
  forceCloseMonitorWindowMs() {
    const sequenceMs = 2 * this.forceCloseHoldMs + FORCE_CLOSE_GAP_MS + 2000;
    return Math.max(FORCE_CLOSE_MONITOR_MIN_MS, sequenceMs + DOOR_TRAVEL_ALLOWANCE_MS);
  }

  // After Step 2 (close POST), verify the door actually starts closing by
  // polling garageDoorState for the Open → Closing/Closed transition.
  // ratgdo's 200 OK only confirms the HTTP request was received; the actual
  // close happens later (TTC warning + close cycle), and the firmware can
  // crash between those two events without the door ever moving. Returns
  // true if we observed the transition, false if it never happened within
  // maxWaitMs (the caller adds the TTC delay in effect for this run).
  async verifyCloseStarted(maxWaitMs = CLOSE_START_BASE_MS) {
    const start = Date.now();
    while (Date.now() - start < maxWaitMs) {
      // A failed read comes back as null and is simply tried again.
      const status = await this.getStatusJson('close-start check');
      if (status && (status.garageDoorState === 'Closing' || status.garageDoorState === 'Closed')) {
        this.log.info(`  → ratgdo confirms door is ${status.garageDoorState} (after ${Date.now() - start}ms)`);
        return true;
      }
      await sleep(DOOR_STATE_POLL_INTERVAL_MS);
    }
    return false;
  }

  // Read ratgdo's /status.json. Used by the pre-flight check to decide
  // which steps of the force-close sequence to skip, by the status poll
  // and by the monitoring loops. Never throws: any failure (connection
  // error, timeout, HTTP error, unparseable body) is logged here and comes
  // back as null, so callers test the result and need no try/catch (the
  // pre-flight caller then proceeds with the full sequence as a fallback).
  // `context` names the caller in the failure log.
  async getStatusJson(context = 'status read') {
    try {
      const res = await this.httpRequestWithAuth(`${this.ratgdoHost}/status.json`, {
        method: 'GET',
        headers: { 'Connection': 'close' },
        timeoutMs: STATUS_READ_TIMEOUT_MS,
      });
      return JSON.parse(res.body);
    } catch (err) {
      if (context === 'pre-flight') {
        this.log.warn(`Pre-flight status read failed (${err.code || err.message}); proceeding with full sequence`);
      } else {
        this.log.warn(`Status read failed during ${context} (${err.code || err.message})`);
      }
      return null;
    }
  }

  // POST multiple key=value pairs to /setgdo in a single request. ratgdo's
  // setgdo handler iterates server.args() and only calls ESP8266_SAVE_CONFIG()
  // ONCE at the end of the loop (verified in homekit-ratgdo32 web.cpp), so
  // bundling obstFromStatus and TTCseconds in one POST = one flash save =
  // one reboot, instead of two flashes / two reboots.
  //
  // timeoutMs is optional; callers that expect a slow reply can raise it.
  async postSetGdoMulti(pairs, timeoutMs = SETGDO_POST_TIMEOUT_MS) {
    const url = `${this.ratgdoHost}/setgdo`;
    const body = Object.entries(pairs)
      .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(formatVal(v))}`)
      .join('&');
    return this.httpRequestWithAuth(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        // Force a fresh TCP connection per POST. ratgdo's tiny HTTP server
        // doesn't reliably survive keep-alive reuse across rapid requests.
        'Connection': 'close',
      },
      body,
      timeoutMs,
    });
  }

  // postSetGdoMulti with one retry on transient connection errors. Used
  // for Step 2 (close) and the bundled restore POST. Takes the same `pairs`
  // object as postSetGdoMulti; the retry sends the identical pairs again.
  async postSetGdoWithRetry(pairs) {
    try {
      return await this.postSetGdoMulti(pairs);
    } catch (err) {
      if (!isTransientConnectionError(err)) throw err;
      this.log.warn(`Transient connection error on ${describePairs(pairs)} (${err.code || err.message}); waiting for ratgdo to be ready then retrying once`);
      await this.waitForRatgdoReady();
      return this.postSetGdoMulti(pairs);
    }
  }

  // Probe ratgdo with quick GET /status.json calls until it's FULLY ready
  // (HTTP up AND GDO comms up), or until interStepMaxWaitMs has elapsed.
  //
  // Why "fully ready" matters: the obstFromStatus flash write crashes/reboots
  // ratgdo on some installs. After the reboot, the HTTP server comes back at
  // ~12s but the wall-panel / GDO-comms layer (which actually relays the
  // close to the motor) doesn't recover until ~30s. During that gap,
  // /status.json returns 200 OK with garageDoorState="Unknown" and any
  // /setgdo POST is accepted (200 OK) but silently dropped because the
  // GDO-comms task isn't running yet. We have to wait for a valid door
  // state before sending Step 2 — otherwise Step 2 disappears into a void.
  //
  // Resolves once HTTP + GDO comms are both up, or when interStepMaxWaitMs
  // runs out. A timeout is logged here and deliberately not reported to the
  // caller: both callers go on to send their POST either way (best effort —
  // the close is then checked by verifyCloseStarted, and a restore must be
  // attempted regardless), so there is no return value to act on.
  async waitForRatgdoReady() {
    const start = Date.now();
    const deadline = start + this.interStepMaxWaitMs;
    let attempts = 0;
    let httpUpAt = null;

    while (Date.now() < deadline) {
      attempts++;
      try {
        const res = await this.httpRequestWithAuth(`${this.ratgdoHost}/status.json`, {
          method: 'GET',
          headers: { 'Connection': 'close' },
          timeoutMs: READY_PROBE_TIMEOUT_MS,
        });

        let status = null;
        try { status = JSON.parse(res.body); } catch (e) { /* ignore */ }

        const state = status && status.garageDoorState;

        if (isDoorState(state)) {
          const total = Date.now() - start;
          if (httpUpAt !== null) {
            const commsLag = Date.now() - httpUpAt;
            this.log.info(`  → ratgdo fully ready (door=${state}) after ${total}ms (HTTP-up at ${httpUpAt - start}ms, GDO-comms +${commsLag}ms)`);
          } else if (attempts > 1) {
            this.log.info(`  → ratgdo ready (door=${state}) after ${attempts} probes (${total}ms)`);
          }
          return;
        }

        if (httpUpAt === null) {
          httpUpAt = Date.now();
          this.log.info(`  → HTTP up after ${Date.now() - start}ms but GDO-comms not yet (door=${state || 'no-status'}); continuing to poll`);
        }
      } catch (err) {
        if (!isTransientConnectionError(err)) throw err;
      }
      await sleep(READY_PROBE_INTERVAL_MS);
    }

    this.log.warn(`ratgdo not fully ready after ${this.interStepMaxWaitMs}ms (${attempts} probes); proceeding anyway — close may be lost`);
  }

  // Handles digest auth in case ratgdo's "Require Password" is enabled.
  // Uses a per-accessory nonce cache to avoid the unauthed→401→authed dance
  // on every request. First request gets a fresh challenge; subsequent
  // requests send Authorization preemptively with incrementing nc until
  // ratgdo invalidates the nonce.
  async httpRequestWithAuth(urlStr, opts) {
    const u = new URL(urlStr);
    const uri = u.pathname + u.search;
    const method = opts.method || 'GET';

    // Fast path: reuse cached nonce if we have one.
    if (this.cachedAuth && this.username && this.password) {
      this.cachedAuth.nc++;
      const auth = buildDigestAuthHeaderFromCached(this.cachedAuth, this.username, method, uri);
      const optsAuth = { ...opts, headers: { ...(opts.headers || {}), Authorization: auth } };
      try {
        return await httpRequest(urlStr, optsAuth);
      } catch (err) {
        // Cached nonce was rejected — fall through to fresh challenge.
        if (err.is401) {
          this.cachedAuth = null;
        } else {
          throw err;
        }
      }
    }

    // Slow path: send unauthed, parse the 401 challenge, retry with auth,
    // and cache the params for next time.
    try {
      return await httpRequest(urlStr, opts);
    } catch (err) {
      if (!err.is401 || !err.wwwAuthenticate || !this.username || !this.password) {
        throw err;
      }
      const params = parseAuthHeaderParams(err.wwwAuthenticate);
      const challengeAlgorithm = (params.algorithm || 'MD5').toUpperCase();
      if (challengeAlgorithm !== 'MD5') {
        this.log.warn(`Digest challenge asks for algorithm=${challengeAlgorithm}, but this plugin only implements MD5 (what ratgdo uses); answering with MD5 — authentication will probably be rejected.`);
      }
      const realm = params.realm || '';
      this.cachedAuth = {
        realm,
        nonce: params.nonce || '',
        qop: (params.qop || 'auth').split(',')[0].trim(),
        opaque: params.opaque,
        nc: 1,
        // HA1 depends only on the credentials and the realm, so it is
        // hashed once per challenge and reused for every request that
        // reuses the nonce. Dropped with the rest of the cache.
        ha1: md5(`${this.username}:${realm}:${this.password}`),
      };
      const auth = buildDigestAuthHeaderFromCached(this.cachedAuth, this.username, method, uri);
      const opts2 = { ...opts, headers: { ...(opts.headers || {}), Authorization: auth } };
      return httpRequest(urlStr, opts2);
    }
  }
}

// ---------- helpers ----------

// True for the five door states ratgdo reports (the keys of
// DOOR_STATE_TO_HK). Own keys only, so a string such as "constructor" does
// not pass.
function isDoorState(state) {
  return typeof state === 'string' && Object.prototype.hasOwnProperty.call(DOOR_STATE_TO_HK, state);
}

// Map ratgdo's garageDoorState string to HomeKit CurrentDoorState enum.
function mapDoorStateToHK(state) {
  // Unknown / null / pre-init — assume Open so iOS doesn't show
  // "Closed" prematurely; will get corrected on first poll.
  const hkName = isDoorState(state) ? DOOR_STATE_TO_HK[state] : 'OPEN';
  return Characteristic.CurrentDoorState[hkName];
}

// Set a service's HomeKit-displayed name with maximum compatibility.
// Newer iOS (13+) reads Characteristic.ConfiguredName for service tiles in a
// multi-service accessory; older iOS reads Characteristic.Name. Setting only
// one means iOS may still fall back to the accessory's name (so every tile
// shows "Force Close Garage" instead of the per-service label). Setting both
// is the universally-supported fix. ConfiguredName might not exist in older
// HAP-NodeJS — guard with a presence check instead of crashing.
function setServiceName(service, name) {
  try { service.setCharacteristic(Characteristic.Name, name); } catch (e) { /* ignore */ }
  if (Characteristic.ConfiguredName) {
    try {
      // addOptionalCharacteristic ensures the characteristic exists on the
      // service before we try to set it. ConfiguredName is OPTIONAL on most
      // service types so it may not be pre-added.
      if (typeof service.addOptionalCharacteristic === 'function') {
        service.addOptionalCharacteristic(Characteristic.ConfiguredName);
      }
      service.setCharacteristic(Characteristic.ConfiguredName, name);
    } catch (e) { /* ignore */ }
  }
}

// ratgdo serves /status.json and /setgdo from the root of its web server,
// so anything after the host (a path pasted from the browser's address bar,
// a query string) would make every request miss. Such a tail is dropped,
// with a warning through the optional `warn` callback.
function normalizeHost(host, warn) {
  if (!host) return null;
  let h = String(host).trim();
  if (!/^https?:\/\//i.test(h)) h = 'http://' + h;
  h = h.replace(/\/+$/, '');
  try {
    const u = new URL(h);
    if (u.pathname !== '/' || u.search || u.hash) {
      const base = `${u.protocol}//${u.host}`;
      if (warn) warn(`"ratgdoHost" must be the device address only; ignoring "${u.pathname}${u.search}${u.hash}" and using ${base}`);
      return base;
    }
  } catch (e) { /* not parseable — keep as entered; requests will report "Invalid URL" */ }
  return h;
}

function md5(s) {
  return crypto.createHash('md5').update(s).digest('hex');
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function clampInt(v, min, max, fallback) {
  const n = Number.parseInt(v, 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

// Errors that can be retried once — typically caused by ratgdo's HTTP
// server being briefly unavailable while it writes config to flash, or by
// a TCP connection that ratgdo's tiny stack closed mid-conversation.
function isTransientConnectionError(err) {
  if (!err) return false;
  const code = err.code || '';
  if (code === 'ECONNRESET' || code === 'ECONNREFUSED' || code === 'ETIMEDOUT' || code === 'EPIPE') return true;
  const msg = String(err.message || '');
  // Also catch our own httpRequest's "request timed out after Nms" message
  // for older error paths that throw without a .code.
  return /econnreset|econnrefused|etimedout|epipe|timed.?out/i.test(msg);
}

function formatVal(v) {
  return String(v);
}

function describePairs(pairs) {
  return Object.entries(pairs).map(([k, v]) => `${k}=${formatVal(v)}`).join(', ');
}

function truncate(s, n) {
  if (typeof s !== 'string') return '';
  return s.length > n ? s.slice(0, n) + '…' : s;
}

function httpRequest(urlStr, { method = 'GET', headers = {}, body = null, timeoutMs = 5000 } = {}) {
  return new Promise((resolve, reject) => {
    let u;
    try { u = new URL(urlStr); }
    catch (e) { return reject(new Error(`Invalid URL: ${urlStr}`)); }

    const lib = u.protocol === 'https:' ? https : http;
    // v1.4.1: derive Origin from the request URL so homekit-ratgdo32's
    // enforce_same_origin() CSRF guard accepts our state-changing POSTs.
    // The device exact-matches Origin host against its Host header (port-
    // stripped, lowercased) — `${protocol}//${u.host}` produces the form
    // that always matches. Caller-supplied headers override (spread last)
    // so callers can pass an explicit Origin if a reverse-proxy fronts
    // the device. u.host omits default ports (80/443), matching the Host
    // header form Node sends.
    const opts = {
      method,
      hostname: u.hostname,
      port: u.port || (u.protocol === 'https:' ? 443 : 80),
      path: u.pathname + u.search,
      headers: { 'Origin': `${u.protocol}//${u.host}`, ...headers },
      timeout: timeoutMs,
    };
    if (body != null) opts.headers['Content-Length'] = Buffer.byteLength(body);

    const req = lib.request(opts, (res) => {
      // Keep the raw chunks and decode them once at the end: no string is
      // rebuilt per chunk, and a multi-byte character split across two
      // chunks is decoded whole.
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const data = Buffer.concat(chunks).toString();
        if (res.statusCode === 401) {
          const err = new Error(`HTTP 401 from ${urlStr}`);
          err.is401 = true;
          err.wwwAuthenticate = res.headers['www-authenticate'] || '';
          return reject(err);
        }
        if (res.statusCode >= 200 && res.statusCode < 300) {
          return resolve({ status: res.statusCode, body: data });
        }
        reject(new Error(`HTTP ${res.statusCode} from ${urlStr}: ${truncate(data, 120)}`));
      });
    });
    req.on('error', reject);
    req.on('timeout', () => {
      // Tag with .code = 'ETIMEDOUT' so isTransientConnectionError classifies
      // it as retryable. Without this, plain Error message wasn't matched and
      // the active-poll loop bailed instead of retrying.
      const e = new Error(`request timed out after ${timeoutMs}ms`);
      e.code = 'ETIMEDOUT';
      req.destroy(e);
    });
    if (body != null) req.write(body);
    req.end();
  });
}

// Build a Digest Authorization header from a previously-cached challenge.
// Lets us skip the unauthed→401→authed dance after the first successful
// auth, halving the number of HTTP requests we send to ratgdo per
// force-close sequence. The caller is responsible for incrementing
// cached.nc before calling. cached.ha1 is MD5(username:realm:password),
// worked out when the challenge was cached.
//
// Only MD5 is implemented (it is what ratgdo's web server uses), so the
// header always declares algorithm=MD5 to match the hash actually sent,
// whatever the challenge named.
function buildDigestAuthHeaderFromCached(cached, username, method, uri) {
  const realm = cached.realm || '';
  const nonce = cached.nonce || '';
  const qop = cached.qop || 'auth';
  const opaque = cached.opaque;
  const algorithm = 'MD5';

  const ha1 = cached.ha1;
  const ha2 = md5(`${method}:${uri}`);
  const cnonce = crypto.randomBytes(8).toString('hex');
  const nc = (cached.nc || 1).toString(16).padStart(8, '0');
  const response = md5(`${ha1}:${nonce}:${nc}:${cnonce}:${qop}:${ha2}`);

  const parts = [
    `username="${username}"`,
    `realm="${realm}"`,
    `nonce="${nonce}"`,
    `uri="${uri}"`,
    `algorithm=${algorithm}`,
    `qop=${qop}`,
    `nc=${nc}`,
    `cnonce="${cnonce}"`,
    `response="${response}"`,
  ];
  if (opaque) parts.push(`opaque="${opaque}"`);
  return 'Digest ' + parts.join(', ');
}

// Minimal RFC 2617 / 7616 Digest auth header builder (qop=auth, MD5).
// Sufficient for ratgdo's web auth.
function buildDigestAuthHeader(wwwAuth, username, password, method, uri) {
  const crypto = require('crypto');
  const params = parseAuthHeaderParams(wwwAuth);
  const realm = params.realm || '';
  const nonce = params.nonce || '';
  const qop = (params.qop || 'auth').split(',')[0].trim();
  const opaque = params.opaque;
  const algorithm = (params.algorithm || 'MD5').toUpperCase();

  const md5 = (s) => crypto.createHash('md5').update(s).digest('hex');
  const ha1 = md5(`${username}:${realm}:${password}`);
  const ha2 = md5(`${method}:${uri}`);
  const cnonce = crypto.randomBytes(8).toString('hex');
  const nc = '00000001';
  const response = md5(`${ha1}:${nonce}:${nc}:${cnonce}:${qop}:${ha2}`);

  const parts = [
    `username="${username}"`,
    `realm="${realm}"`,
    `nonce="${nonce}"`,
    `uri="${uri}"`,
    `algorithm=${algorithm}`,
    `qop=${qop}`,
    `nc=${nc}`,
    `cnonce="${cnonce}"`,
    `response="${response}"`,
  ];
  if (opaque) parts.push(`opaque="${opaque}"`);
  return 'Digest ' + parts.join(', ');
}

function parseAuthHeaderParams(header) {
  const out = {};
  const re = /(\w+)\s*=\s*(?:"([^"]*)"|([^,]*))/g;
  let m;
  // strip "Digest " prefix
  const s = header.replace(/^Digest\s+/i, '');
  while ((m = re.exec(s)) !== null) {
    out[m[1].toLowerCase()] = (m[2] !== undefined ? m[2] : m[3]).trim();
  }
  return out;
}
