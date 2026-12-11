'use strict';

// Smoke test — exercises the parts of the plugin that don't need a live
// ratgdo or a full HAP runtime. Goal: catch obvious regressions
// (missing exports, broken syntax, JSON schema invalid, schema↔code
// drift) on every PR without requiring Homebridge to be installed.
//
// Runs via `npm test`. Exits non-zero on any assertion failure.

const fs = require('fs');
const path = require('path');
const assert = require('assert');

const REPO_ROOT = path.join(__dirname, '..');

// ---------- 1. package.json sanity ----------

const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
assert.strictEqual(pkg.name, 'homebridge-ratgdo-forceclose', 'package name unchanged');
assert.match(pkg.version, /^\d+\.\d+\.\d+/, 'version is semver');
assert.ok(pkg.engines, 'engines field present');
assert.match(pkg.engines.homebridge, /\^2\.0/, 'engines.homebridge declares HB 2.0 compatibility');
// A pre-release suffix (2.0.0-beta.0, -alpha, -rc) in the range is a leftover
// from before the stable release and admits builds nobody should run.
assert.doesNotMatch(pkg.engines.homebridge, /\d-[0-9A-Za-z]/, 'engines.homebridge has no pre-release suffix');
// Shape check only — no LTS line numbers here, so dropping an EOL release
// from engines.node (or adding a new one) needs no change to this test.
for (const range of pkg.engines.node.split('||')) {
  assert.match(range.trim(), /^\^\d+\.\d+\.\d+$/, `engines.node entry "${range.trim()}" is a caret range on a full version`);
}
// Without a "files" allowlist npm publishes the whole repo (dev tooling,
// tests, queue notes). Everything listed must exist, and the runtime files
// must be listed.
assert.ok(Array.isArray(pkg.files) && pkg.files.length > 0, 'package.json has a files allowlist');
for (const f of pkg.files) {
  assert.ok(fs.existsSync(path.join(REPO_ROOT, f)), `files entry "${f}" exists`);
  assert.doesNotMatch(f, /^(\.claude|\.github|tests|QUEUE|CLAUDE)/, `files entry "${f}" is not dev tooling`);
}
for (const f of ['index.js', 'config.schema.json']) {
  assert.ok(pkg.files.includes(f), `files allowlist includes ${f}`);
}
assert.ok(pkg.main, 'main entry present');
assert.strictEqual(pkg.main, 'index.js', 'main entry is index.js');

// ---------- 2. config.schema.json sanity ----------

const schema = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'config.schema.json'), 'utf8'));
assert.strictEqual(schema.pluginAlias, 'RatgdoForceClose', 'pluginAlias unchanged');
assert.strictEqual(schema.pluginType, 'accessory', 'pluginType is accessory');
assert.ok(schema.schema, 'schema.schema present');
assert.ok(Array.isArray(schema.schema.required), 'schema.required is an array (HB2 stricter validator)');
assert.deepStrictEqual(
  schema.schema.required.sort(),
  ['name', 'ratgdoHost'],
  'schema.required lists name + ratgdoHost'
);
// Verify properties listed as required actually exist.
for (const field of schema.schema.required) {
  assert.ok(schema.schema.properties[field], `required field ${field} has a property definition`);
}
// Properties must NOT use the deprecated 'required: true' boolean.
for (const [name, prop] of Object.entries(schema.schema.properties)) {
  assert.notStrictEqual(prop.required, true, `property ${name} does not use deprecated 'required: true' (use schema.required array instead)`);
}

// ratgdoHost accepts a bare IP/hostname (the plugin adds http://), so the
// schema must not demand a full URI.
assert.strictEqual(schema.schema.properties.ratgdoHost.format, undefined, 'ratgdoHost has no format constraint that rejects a bare IP');

// deviceDefaults is a closed set: a typo'd key must fail validation instead
// of being dropped silently by the plugin's allowlist.
assert.strictEqual(schema.schema.properties.deviceDefaults.additionalProperties, false, 'deviceDefaults rejects unknown keys');

// Every field named in the layout must exist in the schema — a misspelled
// layout item renders as a missing field in the Homebridge UI and nothing
// else would notice. Items are either "name" / "parent.child" strings or
// objects with a "key"; containers nest further items.
function layoutKeys(items, out = []) {
  for (const item of items || []) {
    if (typeof item === 'string') out.push(item);
    else if (item && typeof item === 'object') {
      if (typeof item.key === 'string') out.push(item.key);
      layoutKeys(item.items, out);
    }
  }
  return out;
}
function schemaHasPath(dotPath) {
  let node = schema.schema;
  for (const part of dotPath.split('.')) {
    node = node && node.properties && node.properties[part];
    if (!node) return false;
  }
  return true;
}
assert.ok(Array.isArray(schema.layout), 'schema.layout is an array');
const laidOut = layoutKeys(schema.layout);
assert.ok(laidOut.length >= 20, 'layout lists the config fields');
for (const key of laidOut) {
  assert.ok(schemaHasPath(key), `layout item "${key}" matches a schema property`);
}
assert.strictEqual(new Set(laidOut).size, laidOut.length, 'no field appears twice in the layout');
// And the other way round: every top-level property is reachable in the UI.
for (const name of Object.keys(schema.schema.properties)) {
  assert.ok(
    laidOut.some((key) => key === name || key.startsWith(name + '.')),
    `schema property "${name}" appears in the layout`
  );
}

// forceCloseHoldMs is only meaningful in forceClose mode; its layout entry
// is hidden when useForceClose is turned off (unset counts as on).
{
  const modeItems = schema.layout.find((f) => (f.items || []).includes('useForceClose')).items;
  const hold = modeItems.find((i) => i && i.key === 'forceCloseHoldMs');
  assert.ok(hold && hold.condition && typeof hold.condition.functionBody === 'string', 'forceCloseHoldMs layout entry carries a condition');
  const visible = new Function('model', hold.condition.functionBody);
  assert.strictEqual(visible({}), true, 'hold shown when useForceClose is unset (default on)');
  assert.strictEqual(visible({ useForceClose: true }), true, 'hold shown when useForceClose is on');
  assert.strictEqual(visible({ useForceClose: false }), false, 'hold hidden when useForceClose is off');
}

// ---------- 3. index.js parses ----------

const indexPath = path.join(REPO_ROOT, 'index.js');
const indexSrc = fs.readFileSync(indexPath, 'utf8');
// Parse via Function constructor — catches syntax errors without actually
// executing the module (which would try to register an accessory).
assert.doesNotThrow(() => new Function(indexSrc), 'index.js parses as JS');

// ---------- 4. FirmwareRevision sourced from package.json ----------

// Module-level constant read from package.json, used for FirmwareRevision.
// (Section 6 also checks the value the constructed accessory reports.)
assert.match(
  indexSrc,
  /^const PLUGIN_VERSION = require\(['"]\.\/package\.json['"]\)\.version;/m,
  "PLUGIN_VERSION sourced from require('./package.json').version at module level (not hardcoded)"
);
assert.match(
  indexSrc,
  /FirmwareRevision,\s*PLUGIN_VERSION\)/,
  'FirmwareRevision is set from PLUGIN_VERSION'
);
assert.strictEqual(indexSrc.match(/require\(['"]\.\/package\.json['"]\)/g).length, 1, 'package.json is required exactly once');

// ---------- 5. Mock-API smoke check ----------
// Load index.js with a minimal mock api so we can assert it registers
// itself. Catches "module crashes on load" regressions.
//
// The mock uses the real HAP enum values (so OPEN !== CLOSED !== STOPPED)
// and records every setCharacteristic / updateCharacteristic call, which
// lets the sections below check behaviour and not just "did not throw".

function fakeCharacteristicType(name, enums) {
  return Object.assign({ charName: name }, enums || {});
}

const fakeCharacteristic = {
  Manufacturer: fakeCharacteristicType('Manufacturer'),
  Model: fakeCharacteristicType('Model'),
  SerialNumber: fakeCharacteristicType('SerialNumber'),
  FirmwareRevision: fakeCharacteristicType('FirmwareRevision'),
  Name: fakeCharacteristicType('Name'),
  ConfiguredName: fakeCharacteristicType('ConfiguredName'),
  On: fakeCharacteristicType('On'),
  ObstructionDetected: fakeCharacteristicType('ObstructionDetected'),
  MotionDetected: fakeCharacteristicType('MotionDetected'),
  CurrentDoorState: fakeCharacteristicType('CurrentDoorState', { OPEN: 0, CLOSED: 1, OPENING: 2, CLOSING: 3, STOPPED: 4 }),
  TargetDoorState: fakeCharacteristicType('TargetDoorState', { OPEN: 0, CLOSED: 1 }),
  ContactSensorState: fakeCharacteristicType('ContactSensorState', { CONTACT_DETECTED: 0, CONTACT_NOT_DETECTED: 1 }),
};

class FakeService {
  constructor(displayName, subtype) {
    this.displayName = displayName;
    this.subtype = subtype;
    this.set = {};      // charName -> last value from setCharacteristic
    this.updates = [];  // [charName, value] from updateCharacteristic, in order
    this.handlers = {}; // charName -> { onGet, onSet }
  }
  getCharacteristic(type) {
    const h = this.handlers[type.charName] || (this.handlers[type.charName] = {});
    const chain = {
      onGet: (fn) => { h.onGet = fn; return chain; },
      onSet: (fn) => { h.onSet = fn; return chain; },
    };
    return chain;
  }
  setCharacteristic(type, value) { this.set[type.charName] = value; return this; }
  updateCharacteristic(type, value) { this.updates.push([type.charName, value]); return this; }
  addOptionalCharacteristic() {}
  // Last value pushed to HomeKit for a characteristic, or undefined.
  lastUpdate(type) {
    for (let i = this.updates.length - 1; i >= 0; i--) {
      if (this.updates[i][0] === type.charName) return this.updates[i][1];
    }
    return undefined;
  }
}
const fakeService = {};
for (const kind of ['AccessoryInformation', 'Switch', 'GarageDoorOpener', 'ContactSensor', 'MotionSensor']) {
  fakeService[kind] = class extends FakeService {};
}

const registered = [];
const fakeApi = {
  hap: { Service: fakeService, Characteristic: fakeCharacteristic },
  registerAccessory: (name, alias, ctor) => {
    registered.push({ name, alias, ctor });
  },
};

const plugin = require(indexPath);
assert.strictEqual(typeof plugin, 'function', 'module exports a registration function');
plugin(fakeApi);
assert.strictEqual(registered.length, 1, 'plugin called registerAccessory exactly once');
assert.strictEqual(registered[0].name, 'homebridge-ratgdo-forceclose');
assert.strictEqual(registered[0].alias, 'RatgdoForceClose', 'plugin alias matches schema pluginAlias');
assert.strictEqual(typeof registered[0].ctor, 'function', 'registered ctor is a constructor');

// ---------- 6. Accessory construction ----------
// Build the accessory against the mock HAP runtime. Everything stays
// offline: the host is a loopback address that is never contacted, because
// the status-poll timer the constructor arms is cleared before it can fire.

const Accessory = registered[0].ctor;

function makeLog() {
  const lines = [];
  const log = (...args) => lines.push(['info', args.join(' ')]);
  for (const level of ['info', 'warn', 'error', 'debug']) {
    log[level] = (...args) => lines.push([level, args.join(' ')]);
  }
  log.lines = lines;
  log.has = (level, re) => lines.some(([l, msg]) => l === level && re.test(msg));
  return log;
}

function makeAccessory(config) {
  const log = makeLog();
  const acc = new Accessory(log, Object.assign({ name: 'Test Door', ratgdoHost: 'http://127.0.0.1:9' }, config), fakeApi);
  if (acc.statusPollTimer) clearTimeout(acc.statusPollTimer);
  acc.statusPollTimer = null;
  return { acc, log };
}

{
  // Default config: information service + garage-door tile.
  const { acc, log } = makeAccessory({});
  const services = acc.getServices();
  assert.ok(Array.isArray(services) && services.length === 2, 'default config exposes info + garage door services');
  assert.ok(services[1] instanceof fakeService.GarageDoorOpener, 'default config presents a GarageDoorOpener');
  assert.strictEqual(services[0].set.FirmwareRevision, pkg.version, 'FirmwareRevision is the package.json version');
  assert.strictEqual(acc.ratgdoHost, 'http://127.0.0.1:9', 'ratgdoHost kept as configured');
  assert.ok(!log.has('error', /./), 'default construction logs no errors');
  for (const name of ['CurrentDoorState', 'TargetDoorState', 'ObstructionDetected']) {
    assert.strictEqual(typeof services[1].handlers[name].onGet, 'function', `garage door ${name} has an onGet handler`);
  }
  assert.strictEqual(typeof services[1].handlers.TargetDoorState.onSet, 'function', 'garage door TargetDoorState has an onSet handler');
}

{
  // Legacy switch UI with every optional service turned on.
  const { acc } = makeAccessory({
    presentAsGarageDoor: false,
    enableRebootButton: true,
    enableReconnectHKButton: true,
    enableObstructionSensor: true,
    enableMotionSensor: true,
  });
  const services = acc.getServices();
  assert.strictEqual(services.length, 6, 'switch + reboot + reconnect + obstruction + motion + info services');
  assert.ok(services[1] instanceof fakeService.Switch, 'presentAsGarageDoor=false presents a Switch');
}

{
  // Missing host: constructs, reports the problem, never starts polling.
  const log = makeLog();
  const acc = new Accessory(log, { name: 'No Host' }, fakeApi);
  assert.strictEqual(acc.ratgdoHost, null, 'missing ratgdoHost normalises to null');
  assert.strictEqual(acc.statusPollTimer, null, 'no polling without a host');
  assert.ok(log.has('error', /ratgdoHost/), 'missing ratgdoHost is logged as an error');
  assert.ok(acc.getServices().length >= 2, 'accessory still exposes its services');
}

{
  // ratgdoHost normalisation. No request is made for any of these.
  const hostFor = (ratgdoHost) => {
    const { acc, log } = makeAccessory({ ratgdoHost });
    return { host: acc.ratgdoHost, warned: log.has('warn', /ratgdoHost/) };
  };
  assert.deepStrictEqual(hostFor('192.168.1.50'), { host: 'http://192.168.1.50', warned: false }, 'bare IP gets http://');
  assert.deepStrictEqual(hostFor(' http://192.168.1.50/ '), { host: 'http://192.168.1.50', warned: false }, 'whitespace and trailing slash trimmed quietly');
  assert.deepStrictEqual(hostFor('https://ratgdo.local:8443'), { host: 'https://ratgdo.local:8443', warned: false }, 'scheme and port kept');
  assert.deepStrictEqual(hostFor('http://192.168.1.50/ui'), { host: 'http://192.168.1.50', warned: true }, 'subpath dropped with a warning');
  assert.deepStrictEqual(hostFor('192.168.1.50:8080/settings/?tab=1#x'), { host: 'http://192.168.1.50:8080', warned: true }, 'path, query and fragment dropped with a warning');
}

{
  // Sensor updates: values reach HomeKit, and a throwing HAP call does not
  // escape applyStatusToSensors (which would put the status poll into backoff).
  const S = fakeCharacteristic.ContactSensorState;
  const { acc } = makeAccessory({ enableObstructionSensor: true, enableMotionSensor: true });
  const [, door, obstruction, motion] = acc.getServices();
  acc.applyStatusToSensors({ garageDoorState: 'Open', garageObstructed: true, garageMotion: true });
  assert.strictEqual(obstruction.lastUpdate(S), S.CONTACT_NOT_DETECTED, 'obstructed → contact not detected');
  assert.strictEqual(motion.lastUpdate(fakeCharacteristic.MotionDetected), true, 'motion pushed');
  assert.strictEqual(door.lastUpdate(fakeCharacteristic.ObstructionDetected), true, 'door tile obstruction pushed');
  for (const svc of [door, obstruction, motion]) {
    svc.updateCharacteristic = () => { throw new Error('HAP teardown'); };
  }
  assert.doesNotThrow(
    () => acc.applyStatusToSensors({ garageDoorState: 'Closing', garageObstructed: false, garageMotion: false }),
    'a throwing updateCharacteristic is contained'
  );
  assert.strictEqual(acc.lastObstructed, false, 'state still tracked when the HAP update throws');
  assert.strictEqual(acc.lastMotion, false);
}

// Async checks are collected here and awaited at the bottom of the file.
const asyncTests = [];

// ---------- 7. Door state → HomeKit mapping ----------

{
  const C = fakeCharacteristic.CurrentDoorState;
  const T = fakeCharacteristic.TargetDoorState;
  const feed = (states) => {
    const { acc } = makeAccessory({});
    const door = acc.getServices()[1];
    for (const s of states) acc.applyStatusToSensors({ garageDoorState: s });
    return { acc, door };
  };
  const check = async (states, wantCur, wantTgt, label) => {
    const { door } = feed(states);
    assert.strictEqual(door.lastUpdate(C), wantCur, `${label}: CurrentDoorState pushed`);
    assert.strictEqual(door.lastUpdate(T), wantTgt, `${label}: TargetDoorState pushed`);
    assert.strictEqual(await door.handlers.CurrentDoorState.onGet(), wantCur, `${label}: CurrentDoorState onGet`);
    assert.strictEqual(await door.handlers.TargetDoorState.onGet(), wantTgt, `${label}: TargetDoorState onGet`);
  };
  asyncTests.push(
    () => check(['Open'], C.OPEN, T.OPEN, 'Open'),
    () => check(['Opening'], C.OPENING, T.OPEN, 'Opening'),
    () => check(['Closing'], C.CLOSING, T.CLOSED, 'Closing'),
    () => check(['Closed'], C.CLOSED, T.CLOSED, 'Closed'),
    // A door stopped part-way reports target Closed whichever way it was
    // moving (unchanged from 1.4.1).
    () => check(['Closed', 'Opening', 'Stopped'], C.STOPPED, T.CLOSED, 'stopped while opening'),
    () => check(['Open', 'Closing', 'Stopped'], C.STOPPED, T.CLOSED, 'stopped while closing'),
    () => check(['Stopped'], C.STOPPED, T.CLOSED, 'stopped, nothing seen before'),
  );

  // An unchanged state is not pushed again.
  const { door } = feed(['Open', 'Open', 'Open']);
  assert.strictEqual(door.updates.filter(([n]) => n === 'CurrentDoorState').length, 1, 'repeated state pushed once');

  // Before the first poll the tile reads Open / target Open.
  const fresh = makeAccessory({}).acc.getServices()[1];
  asyncTests.push(async () => {
    assert.strictEqual(await fresh.handlers.CurrentDoorState.onGet(), C.OPEN, 'initial CurrentDoorState is OPEN');
    assert.strictEqual(await fresh.handlers.TargetDoorState.onGet(), T.OPEN, 'initial TargetDoorState is OPEN');
  });
}

// ---------- 8. Behaviour (async, offline) ----------
// These replace the accessory's single HTTP entry point
// (httpRequestWithAuth) with an in-memory fake ratgdo, so nothing here
// opens a socket.

// In-memory stand-in for the ratgdo HTTP API. `status` is what
// GET /status.json returns (null = unreachable); `onSetGdo(pairs, dev)` runs
// on every POST /setgdo so a test can script how the door reacts.
function attachFakeDevice(acc, { status, onSetGdo }) {
  const dev = { status, posts: [], gets: 0 };
  acc.httpRequestWithAuth = async (urlStr, opts) => {
    const u = new URL(urlStr);
    assert.strictEqual(u.host, '127.0.0.1:9', 'request goes to the configured (fake) host');
    if (opts.method === 'GET' && u.pathname === '/status.json') {
      dev.gets++;
      if (!dev.status) {
        const err = new Error('connect ECONNREFUSED');
        err.code = 'ECONNREFUSED';
        throw err;
      }
      return { status: 200, body: JSON.stringify(dev.status) };
    }
    if (opts.method === 'POST' && u.pathname === '/setgdo') {
      const pairs = Object.fromEntries(new URLSearchParams(opts.body));
      dev.posts.push(pairs);
      dev.lastPostOpts = opts;
      if (onSetGdo) onSetGdo(pairs, dev);
      return { status: 200, body: '' };
    }
    throw new Error(`unexpected request ${opts.method} ${u.pathname}`);
  };
  return dev;
}

// --- Legacy path: the close-start window covers the device's TTC delay ---
{
  const run = async (config, status) => {
    const { acc, log } = makeAccessory(Object.assign({ useForceClose: false, postCloseSettleMs: 0 }, config));
    const dev = attachFakeDevice(acc, { status });
    let windowMs = null;
    acc.verifyCloseStarted = async (ms) => { windowMs = ms; return true; };
    acc.waitForDoorClosed = async () => true;
    await acc.runForceClose();
    return { windowMs, dev, log };
  };
  const open = (extra) => Object.assign({ garageDoorState: 'Open', obstFromStatus: false, TTCseconds: 15 }, extra);

  asyncTests.push(async () => {
    // TTC not bundled: the device waits its full 15s before the door moves.
    const r = await run({ bundleTtcZero: false }, open());
    assert.ok(r.windowMs >= 15000 + 10000, `window covers TTC=15 (got ${r.windowMs}ms)`);
    assert.deepStrictEqual(r.dev.posts, [{ obstFromStatus: 'true' }, { garageDoorState: '0' }, { obstFromStatus: 'false' }], 'legacy sequence: bypass, close, restore');
  });
  asyncTests.push(async () => {
    // TTC bundled to 0 in Step 1: no warning delay, short window.
    const r = await run({}, open());
    assert.strictEqual(r.windowMs, 10000, 'TTC zeroed this run → base window');
    assert.deepStrictEqual(r.dev.posts[0], { obstFromStatus: 'true', TTCseconds: '0' }, 'Step 1 bundles TTCseconds=0');
    assert.deepStrictEqual(r.dev.posts[2], { obstFromStatus: 'false', TTCseconds: '15' }, 'Step 3 restores the original TTC');
  });
  asyncTests.push(async () => {
    // Step 1 skipped (bypass already set): TTC is NOT zeroed even though
    // bundleTtcZero is on, so the window must still cover it.
    const r = await run({}, open({ obstFromStatus: true }));
    assert.ok(r.windowMs >= 25000, `skip-Step-1 window covers TTC=15 (got ${r.windowMs}ms)`);
    assert.deepStrictEqual(r.dev.posts, [{ garageDoorState: '0' }], 'only the close POST is sent');
  });
  asyncTests.push(async () => {
    const r = await run({}, open({ TTCseconds: 0 }));
    assert.strictEqual(r.windowMs, 10000, 'device TTC already 0 → base window');
  });
  asyncTests.push(async () => {
    // TTC unknown (status.json has no TTCseconds): assume the 30s maximum.
    const r = await run({}, { garageDoorState: 'Open', obstFromStatus: false });
    assert.strictEqual(r.windowMs, 40000, 'unknown TTC → base + 30s');
  });
}

// --- forceClose happy path: one POST, door tile follows the door ---
asyncTests.push(async () => {
  const C = fakeCharacteristic.CurrentDoorState;
  const T = fakeCharacteristic.TargetDoorState;
  const { acc, log } = makeAccessory({});
  const door = acc.getServices()[1];
  const dev = attachFakeDevice(acc, {
    status: { garageDoorState: 'Open' },
    onSetGdo: (pairs, d) => {
      if (!pairs.forceClose) return;
      setTimeout(() => { d.status = { garageDoorState: 'Closing' }; }, 200);
      setTimeout(() => { d.status = { garageDoorState: 'Closed' }; }, 1300);
    },
  });
  await acc.runForceClose();
  assert.deepStrictEqual(dev.posts, [{ forceClose: '3500' }], 'exactly one forceClose POST with the configured hold');
  const cur = door.updates.filter(([n]) => n === 'CurrentDoorState').map(([, v]) => v);
  assert.deepStrictEqual(cur, [C.OPEN, C.CLOSING, C.CLOSED], 'door tile shows Open → Closing → Closed during the force-close');
  assert.strictEqual(door.lastUpdate(T), T.CLOSED, 'target ends Closed');
  assert.strictEqual(acc.lastDoorState, 'Closed', 'lastDoorState tracks the monitored state');
  assert.strictEqual(await door.handlers.CurrentDoorState.onGet(), C.CLOSED, 'CurrentDoorState getter reads Closed');
  assert.ok(log.has('info', /Force-close: SUCCESS/), 'success is logged');
  assert.ok(!log.has('error', /./) && !log.has('warn', /./), 'clean run logs no warnings or errors');
});

// --- Already closed: nothing is sent ---
asyncTests.push(async () => {
  for (const useForceClose of [true, false]) {
    const { acc, log } = makeAccessory({ useForceClose });
    const dev = attachFakeDevice(acc, { status: { garageDoorState: 'Closed', obstFromStatus: false, TTCseconds: 5 } });
    await acc.runForceClose();
    assert.deepStrictEqual(dev.posts, [], `already-closed door gets no POST (useForceClose=${useForceClose})`);
    assert.ok(log.has('info', /Pre-flight: door=Closed.*TTCseconds=5/), 'pre-flight logs door state and TTC');
    assert.strictEqual(log.has('info', /Pre-flight:.*obstFromStatus=false/), !useForceClose, 'pre-flight logs the obstruction setting only in legacy mode');
    assert.ok(log.has('info', /already closed/i), 'already-closed is logged');
  }
});

// --- handleOnSet: "sequence complete" only after a confirmed close ---
{
  const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));
  const fire = async (deviceOpts, config, windowMs) => {
    const { acc, log } = makeAccessory(config || {});
    if (windowMs) acc.forceCloseMonitorWindowMs = () => windowMs;
    const dev = attachFakeDevice(acc, deviceOpts);
    await acc.handleOnSet(true);
    assert.strictEqual(acc.busy, true, 'busy while the sequence runs');
    while (acc.busy) await sleepMs(25);
    return { acc, log, dev };
  };
  const COMPLETE = /Force close sequence complete/;

  asyncTests.push(async () => {
    const { log } = await fire({
      status: { garageDoorState: 'Open' },
      onSetGdo: (pairs, d) => { setTimeout(() => { d.status = { garageDoorState: 'Closed' }; }, 100); },
    });
    assert.ok(log.has('info', COMPLETE), 'confirmed close logs completion');
  });
  asyncTests.push(async () => {
    // POST rejected by the device.
    const { log, dev } = await fire({
      status: { garageDoorState: 'Open' },
      onSetGdo: () => { throw new Error('HTTP 403 from fake'); },
    });
    assert.ok(log.has('error', /Force-close: POST failed/), 'POST failure is logged');
    assert.ok(!log.has('info', COMPLETE), 'no completion line after a failed POST');
    assert.strictEqual(dev.posts.length, 1, 'failed forceClose POST is not retried');
  });
  asyncTests.push(async () => {
    const { log, dev } = await fire({ status: { garageDoorState: 'Closed' } });
    assert.ok(!log.has('info', COMPLETE), 'no completion line when nothing was done');
    assert.strictEqual(dev.posts.length, 0);
  });
  asyncTests.push(async () => {
    // Opening door: stop-only, not a completed close.
    const { log } = await fire({
      status: { garageDoorState: 'Opening' },
      onSetGdo: (pairs, d) => { d.status = { garageDoorState: 'Stopped' }; },
    }, null, 1200);
    assert.ok(!log.has('info', COMPLETE), 'no completion line when the door was only stopped');
  });
  asyncTests.push(async () => {
    // Legacy path, close never starts.
    const { acc, log } = makeAccessory({ useForceClose: false, postCloseSettleMs: 0 });
    attachFakeDevice(acc, { status: { garageDoorState: 'Open', obstFromStatus: false, TTCseconds: 0 } });
    acc.verifyCloseStarted = async () => false;
    await acc.handleOnSet(true);
    while (acc.busy) await sleepMs(25);
    assert.ok(log.has('error', /CRITICAL/) && !log.has('info', COMPLETE), 'legacy lost close: error only, no completion line');
  });

  // Second trigger while busy / inside the cooldown is ignored.
  asyncTests.push(async () => {
    const { acc, log, dev } = await fire({ status: { garageDoorState: 'Closed' } });
    await acc.handleOnSet(true);
    assert.ok(log.has('warn', /Cooldown active/), 'trigger inside the cooldown is ignored');
    assert.strictEqual(acc.busy, false);
    assert.strictEqual(dev.posts.length, 0);
  });
}

// --- Digest auth against a loopback server (real HTTP path, still offline) ---
asyncTests.push(async () => {
  const http = require('http');
  const crypto = require('crypto');
  const md5 = (s) => crypto.createHash('md5').update(s).digest('hex');
  const seen = [];
  const server = http.createServer((req, res) => {
    const auth = req.headers.authorization;
    seen.push({ method: req.method, url: req.url, auth, origin: req.headers.origin });
    if (!auth) {
      // Challenge names SHA-256; the plugin only does MD5 and must say so.
      res.writeHead(401, { 'WWW-Authenticate': 'Digest realm="ratgdo", qop="auth", nonce="abc123", opaque="xyz", algorithm=SHA-256' });
      return res.end();
    }
    const p = {};
    auth.replace(/^Digest\s+/, '').replace(/(\w+)=(?:"([^"]*)"|([^,\s]*))/g, (m, k, q, b) => { p[k] = q !== undefined ? q : b; });
    const expected = md5(`${md5('admin:ratgdo:secret')}:${p.nonce}:${p.nc}:${p.cnonce}:${p.qop}:${md5(`${req.method}:${p.uri}`)}`);
    if (p.algorithm !== 'MD5' || p.response !== expected) {
      res.writeHead(401, { 'WWW-Authenticate': 'Digest realm="ratgdo", qop="auth", nonce="abc123", opaque="xyz", algorithm=SHA-256' });
      return res.end();
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ garageDoorState: 'Open' }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const host = `http://127.0.0.1:${server.address().port}`;
    const { acc, log } = makeAccessory({ ratgdoHost: host, username: 'admin', password: 'secret' });
    assert.deepStrictEqual(await acc.getStatusJson(), { garageDoorState: 'Open' }, 'authenticated status read succeeds');
    assert.deepStrictEqual(await acc.getStatusJson(), { garageDoorState: 'Open' }, 'second read reuses the cached nonce');
    assert.strictEqual(seen.length, 3, 'challenge + authed request, then one preemptively authed request');
    assert.strictEqual(seen[0].auth, undefined, 'first request is unauthenticated');
    assert.match(seen[1].auth, /algorithm=MD5/, 'header declares the algorithm actually used');
    assert.match(seen[1].auth, /nc=00000001/);
    assert.match(seen[2].auth, /nc=00000002/, 'nonce count increments on reuse');
    assert.match(seen[2].auth, /opaque="xyz"/, 'opaque echoed');
    assert.strictEqual(seen[1].origin, host, 'Origin header matches the device URL');
    assert.ok(log.has('warn', /algorithm=SHA-256.*only implements MD5/), 'non-MD5 challenge is called out in the log');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

// --- Managed device settings: schema keys and the plugin's allowlist agree ---
asyncTests.push(async () => {
  const schemaKeys = Object.keys(schema.schema.properties.deviceDefaults.properties);
  const deviceDefaults = { TTCSeconds: 9 }; // typo'd key: must never be sent
  for (const k of schemaKeys) deviceDefaults[k] = 1;
  const { acc } = makeAccessory({ deviceDefaults });
  const dev = attachFakeDevice(acc, { status: { garageDoorState: 'Closed' } });
  await acc.pushManagedSettings();
  assert.strictEqual(dev.posts.length, 1, 'managed settings go out in one POST');
  assert.deepStrictEqual(Object.keys(dev.posts[0]).sort(), schemaKeys.slice().sort(), 'every schema deviceDefaults key is pushed, and nothing else');
});

// --- /setgdo POSTs carry an explicit timeout ---
asyncTests.push(async () => {
  const { acc } = makeAccessory({});
  const dev = attachFakeDevice(acc, { status: { garageDoorState: 'Open' } });
  await acc.postSetGdoMulti({ garageDoorState: 1 });
  assert.strictEqual(dev.lastPostOpts.timeoutMs, 5000, 'default /setgdo timeout is explicit (5000ms)');
  assert.strictEqual(dev.lastPostOpts.headers['Content-Type'], 'application/x-www-form-urlencoded');
  await acc.postSetGdoMulti({ TTCseconds: 0 }, 8000);
  assert.strictEqual(dev.lastPostOpts.timeoutMs, 8000, 'caller can pass a longer timeout');
  assert.deepStrictEqual(dev.posts, [{ garageDoorState: '1' }, { TTCseconds: '0' }]);
  // Value formatting on the wire: booleans as true/false, numbers as digits.
  await acc.postSetGdoMulti({ obstFromStatus: true, lightHomeKit: false, forceClose: 3500 });
  assert.strictEqual(dev.lastPostOpts.body, 'obstFromStatus=true&lightHomeKit=false&forceClose=3500', 'form body encoding');
});

// --- A close that does not start: what gets logged, what gets restored ---
{
  // afterClose: the door state the fake reports once the close POST lands.
  const runLegacyNoStart = async (doorState, afterClose) => {
    const { acc, log } = makeAccessory({ useForceClose: false, postCloseSettleMs: 0 });
    const dev = attachFakeDevice(acc, {
      status: { garageDoorState: doorState, obstFromStatus: false, TTCseconds: 5 },
      onSetGdo: (pairs, d) => {
        if (pairs.garageDoorState === '0' && afterClose) d.status = Object.assign({}, d.status, { garageDoorState: afterClose });
      },
    });
    acc.verifyCloseStarted = async () => false;
    acc.waitForDoorClosed = async () => { throw new Error('must not wait for Closed when the close never started'); };
    await acc.runForceClose();
    return { dev, log };
  };
  const restore = { obstFromStatus: 'false', TTCseconds: '5' };

  asyncTests.push(async () => {
    const { dev, log } = await runLegacyNoStart('Open');
    assert.ok(log.has('error', /CRITICAL: door did not start closing/), 'lost close on an open door is CRITICAL');
    assert.ok(log.has('error', /restored automatically/), 'CRITICAL log says the restore is automatic');
    assert.ok(!log.has('error', /manual/i), 'no advice to restore manually');
    assert.deepStrictEqual(dev.posts[dev.posts.length - 1], restore, 'settings restored after the lost close');
  });
  asyncTests.push(async () => {
    // Door was opening and the close left it Stopped: the opener only
    // stops an opening door. Not a critical failure.
    const { dev, log } = await runLegacyNoStart('Opening', 'Stopped');
    assert.ok(!log.has('error', /./), 'no error logged when an opening door was only stopped');
    assert.ok(log.has('warn', /now Stopped.*only stops it/), 'explains that an opening door is only stopped');
    assert.deepStrictEqual(dev.posts[dev.posts.length - 1], restore, 'settings still restored');
  });
  asyncTests.push(async () => {
    // Door was opening at pre-flight but is fully Open by the time the
    // close is lost: that is a real lost close and stays CRITICAL.
    const { dev, log } = await runLegacyNoStart('Opening', 'Open');
    assert.ok(log.has('error', /CRITICAL: door did not start closing/), 'lost close on a door that finished opening is CRITICAL');
    assert.ok(!log.has('warn', /only stops it/), 'not explained away as a stop');
    assert.deepStrictEqual(dev.posts[dev.posts.length - 1], restore, 'settings restored');
  });

  // forceClose mode on an opening door: firmware sends one press, door
  // ends up Stopped. The plugin reports that as a stop, not a failure,
  // after watching the door for the whole window (as it does for a failure).
  asyncTests.push(async () => {
    const { acc, log } = makeAccessory({});
    acc.forceCloseMonitorWindowMs = () => 1600;
    const dev = attachFakeDevice(acc, {
      status: { garageDoorState: 'Opening' },
      onSetGdo: (pairs, d) => { if (pairs.forceClose) setTimeout(() => { d.status = { garageDoorState: 'Stopped' }; }, 100); },
    });
    const t0 = Date.now();
    await acc.runForceClose();
    assert.deepStrictEqual(dev.posts, [{ forceClose: '3500' }], 'exactly one forceClose POST, no retry from the plugin');
    assert.ok(!log.has('error', /./), 'stop-only outcome logs no error');
    assert.ok(log.has('warn', /only stopped it/), 'stop-only outcome is explained');
    assert.ok(Date.now() - t0 >= 1600, 'the door is watched for the whole window');
  });

  // Same, but the pre-flight read fails: the starting state is taken from
  // the first state the monitor sees.
  asyncTests.push(async () => {
    const { acc, log } = makeAccessory({});
    acc.forceCloseMonitorWindowMs = () => 1600;
    attachFakeDevice(acc, {
      status: null,
      onSetGdo: (pairs, d) => {
        d.status = { garageDoorState: 'Opening' };
        setTimeout(() => { d.status = { garageDoorState: 'Stopped' }; }, 700);
      },
    });
    await acc.runForceClose();
    assert.ok(!log.has('error', /./), 'stop-only outcome without a pre-flight reading logs no error');
    assert.ok(log.has('warn', /only stopped it/), 'stop-only outcome is still recognised');
  });

  // A door that started Stopped, went up and stopped again was NOT a
  // stop-only request — the force-close failed and must say so.
  asyncTests.push(async () => {
    const { acc, log } = makeAccessory({});
    acc.forceCloseMonitorWindowMs = () => 1600;
    attachFakeDevice(acc, {
      status: { garageDoorState: 'Stopped' },
      onSetGdo: (pairs, d) => {
        setTimeout(() => { d.status = { garageDoorState: 'Opening' }; }, 100);
        setTimeout(() => { d.status = { garageDoorState: 'Stopped' }; }, 700);
      },
    });
    await acc.runForceClose();
    assert.ok(log.has('error', /Force-close: FAILED/), 'a stopped door that never closes is a failure');
    assert.ok(!log.has('warn', /only stopped it/), 'not reported as a stop-only request');
  });
}

// --- forceClose path: monitoring window scales with the hold time ---
{
  const windowFor = (holdMs) => makeAccessory({ forceCloseHoldMs: holdMs }).acc.forceCloseMonitorWindowMs();
  assert.strictEqual(windowFor(3500), 30000, 'default hold keeps the 30s window');
  assert.strictEqual(windowFor(1000), 30000, 'short hold keeps the 30s floor');
  // Two 10s holds + 1.5s gap + ~2s to start + ~12s travel = 35.5s.
  assert.ok(windowFor(10000) >= 35500, 'max hold: window covers both presses and the door travel');
}

Promise.all(asyncTests.map((t) => t())).then(() => {
  console.log('OK — all smoke tests passed (', [
    'package.json',
    'config.schema.json',
    'index.js parse',
    'FirmwareRevision wiring',
    'mock-API registration',
    'accessory construction',
    'door state mapping',
    'close-start windows',
    'close-not-started reporting',
    'force-close door tile updates',
    'completion logging',
    'digest auth',
  ].join(', '), ')');
}).catch((err) => {
  console.error(err);
  process.exit(1);
});
