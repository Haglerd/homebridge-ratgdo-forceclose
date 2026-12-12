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

  // Anything that is not one of ratgdo's five door states shows as Open —
  // including strings that happen to name built-in object properties.
  for (const odd of ['Unknown', 'constructor', '__proto__', 'toString', 'closed', '']) {
    const { door: oddDoor } = feed([odd]);
    assert.strictEqual(oddDoor.lastUpdate(C), C.OPEN, `unrecognised state "${odd}" shows as Open`);
    assert.strictEqual(oddDoor.lastUpdate(T), T.OPEN, `unrecognised state "${odd}" targets Open`);
  }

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
// GET /status.json returns (null = unreachable, an Error = that error);
// `onSetGdo(pairs, dev)` runs on every POST /setgdo so a test can script how
// the door reacts. `script` is a list of statuses handed out one per GET,
// the last one repeating. `onCommand(path, dev)` runs on POST /reboot and
// POST /reconnectHomeKit.
function attachFakeDevice(acc, { status, onSetGdo, script, onCommand }) {
  const dev = { status, posts: [], bodies: [], gets: 0, commands: [] };
  acc.httpRequestWithAuth = async (urlStr, opts) => {
    const u = new URL(urlStr);
    assert.strictEqual(u.host, '127.0.0.1:9', 'request goes to the configured (fake) host');
    if (opts.method === 'GET' && u.pathname === '/status.json') {
      dev.gets++;
      dev.lastGetOpts = opts;
      if (script && script.length) dev.status = script.length > 1 ? script.shift() : script[0];
      if (dev.status instanceof Error) throw dev.status;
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
      dev.bodies.push(opts.body);
      dev.lastPostOpts = opts;
      if (onSetGdo) onSetGdo(pairs, dev);
      return { status: 200, body: '' };
    }
    if (opts.method === 'POST' && (u.pathname === '/reboot' || u.pathname === '/reconnectHomeKit')) {
      dev.commands.push({ path: u.pathname, opts });
      if (onCommand) onCommand(u.pathname, dev);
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
    const outcome = await acc.runForceClose();
    return { windowMs, dev, log, outcome };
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
    assert.deepStrictEqual(
      r.dev.bodies,
      ['obstFromStatus=true&TTCseconds=0', 'garageDoorState=0', 'obstFromStatus=false&TTCseconds=15'],
      'form bodies on the wire: the setting first, then TTCseconds'
    );
    assert.strictEqual(r.outcome, 'closed', 'confirmed legacy close resolves "closed"');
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
  const t0 = Date.now();
  assert.strictEqual(await acc.runForceClose(), 'closed', 'confirmed close resolves "closed"');
  // Read every 500ms (Closed, set at 1.3s, is seen by the read at 1.5s),
  // then a 1s settle before the result is reported.
  const tookMs = Date.now() - t0;
  assert.ok(tookMs >= 2400 && tookMs < 3400, `Closed seen at ~1.5s plus the 1s settle (took ${tookMs}ms)`);
  assert.strictEqual(dev.gets, 4, 'pre-flight read, then one read every 500ms until Closed');
  assert.deepStrictEqual(dev.bodies, ['forceClose=3500'], 'forceClose form body');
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
    assert.strictEqual(await acc.runForceClose(), 'already-closed', 'resolves "already-closed"');
    assert.deepStrictEqual(dev.posts, [], `already-closed door gets no POST (useForceClose=${useForceClose})`);
    assert.strictEqual(dev.gets, 1, 'only the pre-flight read is made');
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
    assert.strictEqual(acc.cachedAuth.ha1, md5('admin:ratgdo:secret'), 'HA1 is kept with the cached challenge');
    assert.deepStrictEqual(await acc.getStatusJson(), { garageDoorState: 'Open' }, 'third read, again on the cached nonce');
    assert.match(seen[3].auth, /nc=00000003/);
    assert.strictEqual(seen.length, 4, 'no new challenge needed: the server accepted the reused HA1');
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

// --- Managed device settings: bad hand-typed numbers are corrected, good ones untouched ---
asyncTests.push(async () => {
  const good = makeAccessory({ deviceDefaults: { TTCseconds: 5, occupancyDuration: '600', lightHomeKit: true, LEDidle: 2 } });
  const goodDev = attachFakeDevice(good.acc, { status: { garageDoorState: 'Closed' } });
  await good.acc.pushManagedSettings();
  assert.deepStrictEqual(goodDev.posts[0], { TTCseconds: '5', occupancyDuration: '600', lightHomeKit: 'true', LEDidle: '2' }, 'valid managed settings are sent as given');

  const bad = makeAccessory({ deviceDefaults: { TTCseconds: -1, occupancyDuration: 5.7, LEDidle: 5, motionHomeKit: false } });
  const badDev = attachFakeDevice(bad.acc, { status: { garageDoorState: 'Closed' } });
  await bad.acc.pushManagedSettings();
  assert.deepStrictEqual(badDev.posts[0], { TTCseconds: '0', occupancyDuration: '30', motionHomeKit: 'false', LEDidle: '2' }, 'out-of-range and fractional managed settings are pulled into range');

  const junk = makeAccessory({ deviceDefaults: { TTCseconds: 'abc' } });
  const junkDev = attachFakeDevice(junk.acc, { status: { garageDoorState: 'Closed' } });
  await junk.acc.pushManagedSettings();
  assert.strictEqual(junkDev.posts.length, 0, 'a non-numeric managed setting is not sent');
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
    const outcome = await acc.runForceClose();
    return { dev, log, outcome };
  };
  const restore = { obstFromStatus: 'false', TTCseconds: '5' };

  asyncTests.push(async () => {
    const { dev, log, outcome } = await runLegacyNoStart('Open');
    assert.strictEqual(outcome, 'failed', 'lost close resolves "failed"');
    assert.ok(log.has('error', /CRITICAL: door did not start closing/), 'lost close on an open door is CRITICAL');
    assert.ok(log.has('error', /restored automatically/), 'CRITICAL log says the restore is automatic');
    assert.ok(!log.has('error', /manual/i), 'no advice to restore manually');
    assert.deepStrictEqual(dev.posts[dev.posts.length - 1], restore, 'settings restored after the lost close');
    assert.deepStrictEqual(
      dev.bodies,
      ['obstFromStatus=true&TTCseconds=0', 'garageDoorState=0', 'obstFromStatus=false&TTCseconds=5'],
      'bypass, close, then the restore sent from the error path — same form body as a normal restore'
    );
  });
  asyncTests.push(async () => {
    // Door was opening and the close left it Stopped: the opener only
    // stops an opening door. Not a critical failure.
    const { dev, log, outcome } = await runLegacyNoStart('Opening', 'Stopped');
    assert.strictEqual(outcome, 'stopped', 'stop-only resolves "stopped"');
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
    assert.strictEqual(await acc.runForceClose(), 'stopped', 'stop-only resolves "stopped"');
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
    assert.strictEqual(await acc.runForceClose(), 'failed', 'resolves "failed"');
    assert.ok(log.has('error', /Force-close: FAILED/), 'a stopped door that never closes is a failure');
    assert.ok(!log.has('warn', /only stopped it/), 'not reported as a stop-only request');
  });
}

// --- Outcomes not covered above ---
asyncTests.push(async () => {
  // forceClose mode: the door starts closing but Closed is not seen in time.
  const { acc, log } = makeAccessory({});
  acc.forceCloseMonitorWindowMs = () => 1200;
  const dev = attachFakeDevice(acc, {
    status: { garageDoorState: 'Open' },
    onSetGdo: (pairs, d) => { d.status = { garageDoorState: 'Closing' }; },
  });
  assert.strictEqual(await acc.runForceClose(), 'unconfirmed', 'Closing without Closed resolves "unconfirmed"');
  assert.ok(log.has('warn', /door reached Closing but not yet Closed within/), 'unconfirmed close is a warning');
  assert.ok(!log.has('error', /./), 'and not an error');
  assert.strictEqual(dev.posts.length, 1, 'still exactly one POST');
});
asyncTests.push(async () => {
  // forceClose mode: Closed seen without a Closing reading in between.
  const { acc, log } = makeAccessory({});
  attachFakeDevice(acc, {
    status: { garageDoorState: 'Open' },
    onSetGdo: (pairs, d) => { d.status = { garageDoorState: 'Closed' }; },
  });
  assert.strictEqual(await acc.runForceClose(), 'closed');
  assert.ok(log.has('info', /Force-close: SUCCESS — door Closed after [\d.]+s \(no Closing state observed; door may have closed quickly\)/), 'success line notes the missing Closing reading');
});
asyncTests.push(async () => {
  // forceClose mode: the POST is rejected.
  const { acc } = makeAccessory({});
  const dev = attachFakeDevice(acc, {
    status: { garageDoorState: 'Open' },
    onSetGdo: () => { throw new Error('HTTP 404 from fake'); },
  });
  assert.strictEqual(await acc.runForceClose(), 'failed', 'rejected POST resolves "failed"');
  assert.strictEqual(dev.gets, 1, 'the door is not watched after a rejected POST');
});
asyncTests.push(async () => {
  // Legacy mode: the close starts but Closed is not confirmed. The restore
  // is still sent, without the settle wait.
  const { acc, log } = makeAccessory({ useForceClose: false, postCloseSettleMs: 60000 });
  const dev = attachFakeDevice(acc, { status: { garageDoorState: 'Open', obstFromStatus: false, TTCseconds: 0 } });
  acc.verifyCloseStarted = async () => true;
  acc.waitForDoorClosed = async () => false;
  assert.strictEqual(await acc.runForceClose(), 'unconfirmed', 'unconfirmed legacy close resolves "unconfirmed"');
  assert.ok(log.has('warn', /did not confirm Closed within 60000ms; proceeding with restore anyway/));
  assert.deepStrictEqual(dev.bodies, ['obstFromStatus=true', 'garageDoorState=0', 'obstFromStatus=false'], 'bypass, close, restore');
});

// --- Legacy path: one retry of a POST that hit a connection error ---
{
  const connReset = () => Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
  // failOn(pairs) picks the POSTs to fail; `failures` is how many times.
  const runWithFailingPost = async (status, failOn, failures, makeErr) => {
    const { acc, log } = makeAccessory({ useForceClose: false, postCloseSettleMs: 0 });
    const dev = attachFakeDevice(acc, {
      status,
      onSetGdo: (pairs) => { if (failOn(pairs) && failures-- > 0) throw makeErr(); },
    });
    let readyWaits = 0;
    const realWait = acc.waitForRatgdoReady.bind(acc);
    acc.waitForRatgdoReady = async () => { readyWaits++; return realWait(); };
    acc.verifyCloseStarted = async () => true;
    acc.waitForDoorClosed = async () => true;
    let outcome = null;
    let error = null;
    try { outcome = await acc.runForceClose(); } catch (err) { error = err; }
    return { dev, log, outcome, error, readyWaits: () => readyWaits };
  };
  const bypassAlreadySet = { garageDoorState: 'Open', obstFromStatus: true, TTCseconds: 0 };
  const isClose = (pairs) => pairs.garageDoorState === '0';

  asyncTests.push(async () => {
    // Close POST dropped once: wait for the device, send the same POST again.
    const r = await runWithFailingPost(bypassAlreadySet, isClose, 1, connReset);
    assert.strictEqual(r.outcome, 'closed');
    assert.deepStrictEqual(r.dev.bodies, ['garageDoorState=0', 'garageDoorState=0'], 'the close POST is sent again, unchanged');
    assert.strictEqual(r.readyWaits(), 1, 'the retry waits for the device to be ready first');
    assert.ok(r.log.has('warn', /Transient connection error on garageDoorState=0 \(ECONNRESET\); waiting for ratgdo to be ready then retrying once/));
  });
  asyncTests.push(async () => {
    // Dropped twice: one retry only, then the error is reported.
    const r = await runWithFailingPost(bypassAlreadySet, isClose, 2, connReset);
    assert.ok(r.error && r.error.code === 'ECONNRESET', 'second failure is thrown');
    assert.strictEqual(r.dev.bodies.length, 2, 'two attempts, no more');
  });
  asyncTests.push(async () => {
    // An HTTP error is not a connection error: no retry.
    const r = await runWithFailingPost(bypassAlreadySet, isClose, 1, () => new Error('HTTP 500 from fake'));
    assert.ok(r.error && /HTTP 500/.test(r.error.message), 'HTTP error is thrown');
    assert.strictEqual(r.dev.bodies.length, 1, 'no second attempt');
    assert.strictEqual(r.readyWaits(), 0);
  });
  asyncTests.push(async () => {
    // Restore POST dropped once: the retry carries the same bundled pairs,
    // in the same order.
    const r = await runWithFailingPost(
      { garageDoorState: 'Open', obstFromStatus: false, TTCseconds: 7 },
      (pairs) => pairs.obstFromStatus === 'false', 1, connReset
    );
    assert.strictEqual(r.outcome, 'closed');
    assert.deepStrictEqual(
      r.dev.bodies,
      ['obstFromStatus=true&TTCseconds=0', 'garageDoorState=0', 'obstFromStatus=false&TTCseconds=7', 'obstFromStatus=false&TTCseconds=7'],
      'restore POST repeated with the setting and TTCseconds together'
    );
    assert.strictEqual(r.readyWaits(), 2, 'one wait after the Step 1 flash, one before the retry');
  });
}

// --- Status reads: request options ---
asyncTests.push(async () => {
  const { acc } = makeAccessory({});
  const dev = attachFakeDevice(acc, { status: { garageDoorState: 'Open' } });
  await acc.getStatusJson();
  assert.deepStrictEqual(dev.lastGetOpts, { method: 'GET', headers: { Connection: 'close' }, timeoutMs: 3000 }, 'status read: GET, fresh connection, 3s timeout');
});

// --- Legacy path: the close-start check itself (not stubbed) ---
asyncTests.push(async () => {
  const { acc, log } = makeAccessory({ useForceClose: false });
  const dev = attachFakeDevice(acc, { script: [null, null, { garageDoorState: 'Open' }, { garageDoorState: 'Closing' }] });
  const t0 = Date.now();
  assert.strictEqual(await acc.verifyCloseStarted(5000), true, 'Closing counts as started');
  const tookMs = Date.now() - t0;
  assert.strictEqual(dev.gets, 4, 'failed reads are skipped, not fatal');
  assert.ok(tookMs >= 1400 && tookMs < 2900, `500ms between reads (took ${tookMs}ms for 4 reads)`);
  assert.strictEqual(dev.lastGetOpts.timeoutMs, 3000);
  assert.ok(log.has('warn', /Status read failed during close-start check \(ECONNREFUSED\)/), 'failed reads are logged');
  assert.ok(log.has('info', /ratgdo confirms door is Closing/));
});
asyncTests.push(async () => {
  const { acc } = makeAccessory({ useForceClose: false });
  attachFakeDevice(acc, { status: { garageDoorState: 'Closed' } });
  assert.strictEqual(await acc.verifyCloseStarted(5000), true, 'Closed counts as started');
});
asyncTests.push(async () => {
  const { acc } = makeAccessory({ useForceClose: false });
  const dev = attachFakeDevice(acc, { status: { garageDoorState: 'Open' } });
  const t0 = Date.now();
  assert.strictEqual(await acc.verifyCloseStarted(1200), false, 'door still Open when the window ends');
  assert.ok(Date.now() - t0 >= 1150, 'the whole window is used');
  assert.ok(dev.gets >= 2 && dev.gets <= 3, `reads at 0, 0.5s and 1s (got ${dev.gets})`);
});

// --- Legacy path: the wait for Closed itself (not stubbed) ---
asyncTests.push(async () => {
  const { acc, log } = makeAccessory({ useForceClose: false, closeWaitMs: 5000 });
  const dev = attachFakeDevice(acc, { script: [{ garageDoorState: 'Closing' }, null, { garageDoorState: 'Closing' }, { garageDoorState: 'Closed' }] });
  const t0 = Date.now();
  assert.strictEqual(await acc.waitForDoorClosed(), true, 'Closed is confirmed');
  const tookMs = Date.now() - t0;
  assert.strictEqual(dev.gets, 4, 'a failed read in the middle is skipped');
  assert.ok(tookMs >= 1400 && tookMs < 2900, `500ms between reads (took ${tookMs}ms for 4 reads)`);
  assert.strictEqual(log.lines.filter(([, m]) => /s: door=Closing/.test(m)).length, 1, 'each state is logged once');
  assert.ok(log.has('info', /ratgdo confirms door is Closed/));
});
asyncTests.push(async () => {
  const { acc } = makeAccessory({ useForceClose: false, closeWaitMs: 1000 });
  const dev = attachFakeDevice(acc, { status: { garageDoorState: 'Closing' } });
  assert.strictEqual(await acc.waitForDoorClosed(), false, 'not Closed within closeWaitMs');
  assert.ok(dev.gets >= 2 && dev.gets <= 3, `reads at 0 and 0.5s (got ${dev.gets})`);
});

// --- Waiting for ratgdo to come back after a flash write ---
asyncTests.push(async () => {
  // Unreachable, then answering without a usable door state, then ready.
  // "constructor" is a made-up state: it must not pass for a real one.
  const { acc, log } = makeAccessory({ useForceClose: false });
  const dev = attachFakeDevice(acc, {
    script: [null, { garageDoorState: 'Unknown' }, {}, { garageDoorState: 'constructor' }, { garageDoorState: 'Open' }],
  });
  const t0 = Date.now();
  assert.strictEqual(await acc.waitForRatgdoReady(), undefined, 'resolves with no value');
  const tookMs = Date.now() - t0;
  assert.strictEqual(dev.gets, 5, 'probes until a real door state is reported');
  assert.ok(tookMs >= 950 && tookMs < 1900, `250ms between probes (took ${tookMs}ms for 5 probes)`);
  assert.deepStrictEqual(dev.lastGetOpts, { method: 'GET', headers: { Connection: 'close' }, timeoutMs: 2000 }, 'probe: GET, fresh connection, 2s timeout');
  assert.strictEqual(log.lines.filter(([, m]) => /HTTP up after \d+ms but GDO-comms not yet/.test(m)).length, 1, '"HTTP up" is logged once');
  assert.ok(log.has('info', /HTTP up after \d+ms but GDO-comms not yet \(door=Unknown\); continuing to poll/));
  assert.ok(log.has('info', /ratgdo fully ready \(door=Open\) after \d+ms \(HTTP-up at \d+ms, GDO-comms \+\d+ms\)/));
  assert.ok(!log.has('warn', /./), 'no warning when the device comes back');
});
asyncTests.push(async () => {
  // Ready on the first probe: nothing to say.
  const { acc, log } = makeAccessory({ useForceClose: false });
  const dev = attachFakeDevice(acc, { status: { garageDoorState: 'Stopped' } });
  const linesBefore = log.lines.length;
  await acc.waitForRatgdoReady();
  assert.strictEqual(dev.gets, 1);
  assert.strictEqual(log.lines.length, linesBefore, 'ready on the first probe logs nothing');
});
asyncTests.push(async () => {
  // Unreachable once, then ready straight away — for each of the five door
  // states ratgdo reports.
  await Promise.all(['Open', 'Closed', 'Opening', 'Closing', 'Stopped'].map(async (state) => {
    const { acc, log } = makeAccessory({ useForceClose: false });
    const dev = attachFakeDevice(acc, { script: [null, { garageDoorState: state }] });
    await acc.waitForRatgdoReady();
    assert.strictEqual(dev.gets, 2, `door=${state} counts as ready`);
    assert.ok(log.has('info', new RegExp(`ratgdo ready \\(door=${state}\\) after 2 probes`)));
  }));
});
asyncTests.push(async () => {
  // Never ready: gives up after interStepMaxWaitMs, with a warning.
  const { acc, log } = makeAccessory({ useForceClose: false, interStepMaxWaitMs: 1000 });
  attachFakeDevice(acc, { status: { garageDoorState: 'Unknown' } });
  const t0 = Date.now();
  await acc.waitForRatgdoReady();
  assert.ok(Date.now() - t0 >= 950, 'waits the configured time');
  assert.ok(log.has('warn', /ratgdo not fully ready after 1000ms \(\d+ probes\); proceeding anyway/));
});
asyncTests.push(async () => {
  // An HTTP error is not "still rebooting": it is reported.
  const { acc } = makeAccessory({ useForceClose: false });
  attachFakeDevice(acc, { status: new Error('HTTP 500 from fake') });
  await assert.rejects(() => acc.waitForRatgdoReady(), /HTTP 500/);
});

// --- Status poll: when the next read is scheduled ---
asyncTests.push(async () => {
  const { acc } = makeAccessory({});
  const dev = attachFakeDevice(acc, { status: null });
  const delays = [];
  acc.scheduleNextPoll = (ms) => delays.push(ms);
  await acc._pollTickFn();
  assert.deepStrictEqual(delays, [3000], 'a failed read is followed by the next read at the normal interval');
  dev.status = { garageDoorState: 'Closing' };
  await acc._pollTickFn();
  assert.deepStrictEqual(delays, [3000, 3000]);
  assert.strictEqual(acc.lastDoorState, 'Closing', 'a good read reaches the door tile');
  for (const flag of ['busy', 'rebootBusy', 'reconnectHKBusy']) {
    const before = dev.gets;
    acc[flag] = true;
    await acc._pollTickFn();
    acc[flag] = false;
    assert.strictEqual(dev.gets, before, `no status read while ${flag} is set`);
  }
  assert.deepStrictEqual(delays, [3000, 3000, 3000, 3000, 3000], 'paused polls are rescheduled at the normal interval');
});
asyncTests.push(async () => {
  // A poll that throws is logged and the next one comes at twice the interval.
  const { acc, log } = makeAccessory({});
  acc._pollTickFn = async () => { throw new Error('boom'); };
  const armTimer = acc.scheduleNextPoll.bind(acc);
  const delay = await new Promise((resolve) => {
    armTimer(0);
    acc.scheduleNextPoll = resolve;
  });
  clearTimeout(acc.statusPollTimer);
  assert.strictEqual(delay, 6000, 'crashed poll backs off to 2x the interval');
  assert.ok(log.has('warn', /Status poll tick crashed: boom/));
});

// --- Response bodies that arrive in pieces (loopback server) ---
asyncTests.push(async () => {
  const http = require('http');
  // The second request's body is cut in the middle of the two-byte "é".
  const whole = Buffer.from('{"garageDoorState":"Open","note":"déjà vu"}');
  const midChar = whole.indexOf(0xc3) + 1;
  let requests = 0;
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    if (++requests === 1) {
      res.write('{"garageDoorState":"Op');
      setTimeout(() => res.end('en","note":"déjà vu"}'), 30);
    } else {
      res.write(whole.subarray(0, midChar));
      setTimeout(() => res.end(whole.subarray(midChar)), 30);
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const { acc } = makeAccessory({ ratgdoHost: `http://127.0.0.1:${server.address().port}` });
    assert.deepStrictEqual(await acc.getStatusJson(), { garageDoorState: 'Open', note: 'déjà vu' }, 'a body sent in two chunks is read whole');
    assert.deepStrictEqual(await acc.getStatusJson(), { garageDoorState: 'Open', note: 'déjà vu' }, 'a character split across two chunks is decoded whole');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

// --- forceClose path: monitoring window scales with the hold time ---
{
  const windowFor = (holdMs) => makeAccessory({ forceCloseHoldMs: holdMs }).acc.forceCloseMonitorWindowMs();
  assert.strictEqual(windowFor(3500), 30000, 'default hold keeps the 30s window');
  assert.strictEqual(windowFor(1000), 30000, 'short hold keeps the 30s floor');
  // Two 10s holds + 1.5s gap + ~2s to start + ~12s travel = 35.5s.
  assert.ok(windowFor(10000) >= 35500, 'max hold: window covers both presses and the door travel');
}

// ---------- 9. Trigger handlers (serial) ----------
// The tile handlers arm timers (switch auto-reset, reconnect hold). These
// checks swap the global setTimeout to read the delays and fire the
// callbacks by hand, so they run one at a time after everything above.

const serialTests = [];

// Runs fn(timers, settle) with setTimeout captured: `timers` collects
// { cb, ms } instead of arming anything; `settle()` lets pending promise
// callbacks run.
async function withCapturedTimers(fn) {
  const realSetTimeout = global.setTimeout;
  const timers = [];
  global.setTimeout = (cb, ms) => { timers.push({ cb, ms }); return null; };
  const settle = () => new Promise((resolve) => setImmediate(resolve));
  try {
    await fn(timers, settle);
  } finally {
    global.setTimeout = realSetTimeout;
  }
}
const delaysOf = (timers) => timers.map((t) => t.ms);
const onUpdates = (svc) => svc.updates.filter(([n]) => n === 'On');

// --- Force-close switch (momentary Switch UI) ---
serialTests.push(async () => {
  const { acc, log } = makeAccessory({ presentAsGarageDoor: false });
  const sw = acc.getServices()[1];
  let runs = 0;
  let finish = null; // the stubbed sequence ends only when a test says so
  acc.runForceClose = () => { runs++; return new Promise((resolve) => { finish = () => resolve('closed'); }); };
  await withCapturedTimers(async (timers, settle) => {
    await acc.handleOnSet(false);
    assert.deepStrictEqual([runs, acc.busy, acc.lastFiredAt, timers.length], [0, false, 0, 0], 'switching Off does nothing');

    acc.busy = true;
    await acc.handleOnSet(true);
    assert.ok(log.has('warn', /^Force close already in progress\. Ignoring\.$/), 'busy trigger is refused');
    assert.deepStrictEqual([runs, acc.lastFiredAt, delaysOf(timers)], [0, 0, [800]], 'refused: nothing runs, switch resets after 800ms');
    acc.busy = false;

    assert.strictEqual(await acc.handleOnSet(true), undefined, 'handler resolves with no value');
    assert.deepStrictEqual([runs, acc.busy], [1, true], 'accepted trigger starts the sequence and marks busy before returning');
    assert.ok(acc.lastFiredAt > 0, 'cooldown clock starts when the trigger is accepted');
    await settle();
    assert.strictEqual(acc.busy, true, 'busy for as long as the sequence runs');
    finish();
    await settle();
    assert.strictEqual(acc.busy, false, 'busy cleared when the sequence ends');
    assert.deepStrictEqual(delaysOf(timers), [800, 500], 'switch resets 500ms after the sequence ends');
    assert.ok(log.has('info', /^Force close sequence complete\.$/));

    acc.busy = true; // cooldown is checked before busy
    await acc.handleOnSet(true);
    acc.busy = false;
    assert.ok(log.has('warn', /^Cooldown active, 20s remaining\. Ignoring\.$/), 'trigger inside the cooldown is refused');
    assert.deepStrictEqual([runs, delaysOf(timers)], [1, [800, 500, 800]]);

    assert.strictEqual(onUpdates(sw).length, 0, 'nothing pushed until a reset timer fires');
    timers[0].cb();
    assert.deepStrictEqual(onUpdates(sw), [['On', false]], 'reset timer turns the switch back Off');
  });
});
serialTests.push(async () => {
  // A sequence that throws: logged, busy cleared, switch reset.
  const { acc, log } = makeAccessory({ presentAsGarageDoor: false });
  acc.runForceClose = async () => { throw new Error('kaboom'); };
  await withCapturedTimers(async (timers, settle) => {
    await acc.handleOnSet(true);
    await settle();
    assert.ok(log.has('error', /^Force close error: kaboom$/));
    assert.ok(!log.has('info', /sequence complete/));
    assert.deepStrictEqual([acc.busy, delaysOf(timers)], [false, [500]]);
  });
});
serialTests.push(async () => {
  // No host configured.
  const log = makeLog();
  const acc = new Accessory(log, { name: 'No Host', presentAsGarageDoor: false, enableRebootButton: true, enableReconnectHKButton: true }, fakeApi);
  let runs = 0;
  acc.runForceClose = acc.runReboot = acc.runReconnectHK = async () => { runs++; };
  await withCapturedTimers(async (timers) => {
    await acc.handleOnSet(true);
    await acc.handleRebootOnSet(true);
    await acc.handleReconnectHKOnSet(true);
    assert.ok(log.has('error', /^ratgdoHost not configured\. Aborting\.$/));
    assert.ok(log.has('error', /^ratgdoHost not configured\. Aborting reboot\.$/));
    assert.ok(log.has('error', /^ratgdoHost not configured\. Aborting reconnect-HomeKit\.$/));
    assert.deepStrictEqual([runs, delaysOf(timers)], [0, [800, 800, 800]], 'nothing runs; each switch resets after 800ms');
    assert.deepStrictEqual([acc.busy, acc.rebootBusy, acc.reconnectHKBusy], [false, false, false]);
    assert.deepStrictEqual([acc.lastFiredAt, acc.lastRebootAt, acc.lastReconnectHKAt], [0, 0, 0], 'no cooldown started');
  });
});

// --- Garage-door tile: the slider ---
serialTests.push(async () => {
  const T = fakeCharacteristic.TargetDoorState;
  const { acc, log } = makeAccessory({});
  const services = acc.getServices();
  let runs = 0;
  let finish = null; // the stubbed sequence ends only when a test says so
  acc.runForceClose = () => { runs++; return new Promise((resolve) => { finish = () => resolve('closed'); }); };
  const dev = attachFakeDevice(acc, { status: { garageDoorState: 'Open' } });
  await withCapturedTimers(async (timers, settle) => {
    assert.strictEqual(await acc.handleTargetDoorStateSet(T.CLOSED), undefined, 'slider handler resolves with no value');
    assert.deepStrictEqual([runs, acc.busy], [1, true], 'slider to Closed starts the force-close and marks busy before returning');
    finish();
    await settle();
    assert.strictEqual(acc.busy, false);
    assert.ok(log.has('info', /^Force close sequence complete\.$/));

    await acc.handleTargetDoorStateSet(T.CLOSED);
    assert.ok(log.has('warn', /^Cooldown active, 20s remaining\. Ignoring\.$/), 'slider to Closed inside the cooldown is refused');
    assert.strictEqual(runs, 1);

    // Slider to Open is a plain open request; it is sent even inside the
    // force-close cooldown and while a sequence is running.
    acc.busy = true;
    assert.strictEqual(await acc.handleTargetDoorStateSet(T.OPEN), undefined);
    acc.busy = false;
    assert.deepStrictEqual(dev.bodies, ['garageDoorState=1'], 'slider to Open sends garageDoorState=1');
    assert.ok(log.has('info', /^Open requested via HomeKit slider — POST garageDoorState=1$/));
    assert.strictEqual(runs, 1, 'slider to Open does not run a force-close');

    await acc.handleTargetDoorStateSet(7);
    assert.deepStrictEqual([runs, dev.bodies.length], [1, 1], 'any other value is ignored');

    // There is no momentary switch in this mode, so no reset timer is armed.
    assert.deepStrictEqual(delaysOf(timers), [], 'no switch-reset timers in garage-door mode');
    for (const svc of services) assert.strictEqual(onUpdates(svc).length, 0, 'no On characteristic is pushed in garage-door mode');
  });
});
serialTests.push(async () => {
  // Slider to Open when the POST fails: logged, not thrown.
  const T = fakeCharacteristic.TargetDoorState;
  const { acc, log } = makeAccessory({});
  attachFakeDevice(acc, { status: { garageDoorState: 'Closed' }, onSetGdo: () => { throw new Error('HTTP 500 from fake'); } });
  await acc.handleTargetDoorStateSet(T.OPEN);
  assert.ok(log.has('error', /^Open POST failed: HTTP 500 from fake$/));
});

// --- Reboot switch ---
serialTests.push(async () => {
  const { acc, log } = makeAccessory({ enableRebootButton: true });
  const rebootSwitch = acc.getServices()[2];
  const dev = attachFakeDevice(acc, { status: { garageDoorState: 'Closed' } });
  acc.cachedAuth = { nonce: 'stale after reboot' };
  await withCapturedTimers(async (timers, settle) => {
    await acc.handleRebootOnSet(false);
    assert.deepStrictEqual([dev.commands.length, timers.length], [0, 0], 'switching Off does nothing');

    acc.rebootBusy = true;
    await acc.handleRebootOnSet(true);
    acc.rebootBusy = false;
    assert.ok(log.has('warn', /^Reboot already in progress\. Ignoring\.$/));
    assert.deepStrictEqual([dev.commands.length, acc.lastRebootAt, delaysOf(timers)], [0, 0, [800]]);

    await acc.handleRebootOnSet(true);
    assert.strictEqual(acc.rebootBusy, true, 'busy before the handler returns');
    await settle();
    assert.deepStrictEqual(dev.commands, [{
      path: '/reboot',
      opts: { method: 'POST', headers: { Connection: 'close', 'Content-Length': '0' }, timeoutMs: 5000 },
    }], 'one empty POST /reboot with a 5s timeout');
    assert.strictEqual(acc.cachedAuth, null, 'cached digest nonce dropped after a reboot');
    assert.ok(log.has('info', /^Sending reboot command to ratgdo$/));
    assert.ok(log.has('info', /^Reboot command sent\. ratgdo will be unavailable for ~30s\.$/));
    assert.deepStrictEqual([acc.rebootBusy, delaysOf(timers)], [false, [800, 500]]);

    await acc.handleRebootOnSet(true);
    assert.ok(log.has('warn', /^Reboot cooldown active, 60s remaining\. Ignoring\.$/));
    assert.deepStrictEqual([dev.commands.length, delaysOf(timers)], [1, [800, 500, 800]]);

    timers[1].cb();
    assert.deepStrictEqual(onUpdates(rebootSwitch), [['On', false]], 'reset timer turns the Reboot switch back Off');
  });
});
serialTests.push(async () => {
  // Reboot POST fails: logged, nonce cache kept, switch reset.
  const { acc, log } = makeAccessory({ enableRebootButton: true });
  attachFakeDevice(acc, { status: null, onCommand: () => { throw new Error('HTTP 500 from fake'); } });
  const cached = acc.cachedAuth = { nonce: 'still good' };
  await withCapturedTimers(async (timers, settle) => {
    await acc.handleRebootOnSet(true);
    await settle();
    assert.ok(log.has('error', /^Reboot error: HTTP 500 from fake$/));
    assert.ok(!log.has('info', /Reboot command sent/));
    assert.strictEqual(acc.cachedAuth, cached);
    assert.deepStrictEqual([acc.rebootBusy, delaysOf(timers)], [false, [500]]);
  });
});

// --- Reconnect HomeKit switch ---
{
  // After the POST (whether it worked or not) status polling stays paused
  // for the cooldown time, never less than 10s and never more than 30s.
  const reconnect = async (reconnectHKCooldownMs, wantHoldMs, fail) => {
    const { acc, log } = makeAccessory(Object.assign({ enableReconnectHKButton: true }, reconnectHKCooldownMs ? { reconnectHKCooldownMs } : {}));
    const reconnectSwitch = acc.getServices()[2];
    const dev = attachFakeDevice(acc, {
      status: { garageDoorState: 'Closed' },
      onCommand: () => { if (fail) throw new Error('HTTP 500 from fake'); },
    });
    const cached = acc.cachedAuth = { nonce: 'still good' };
    await withCapturedTimers(async (timers, settle) => {
      await acc.handleReconnectHKOnSet(true);
      assert.strictEqual(acc.reconnectHKBusy, true, 'busy before the handler returns');
      await settle();
      assert.deepStrictEqual(dev.commands, [{
        path: '/reconnectHomeKit',
        opts: { method: 'POST', headers: { Connection: 'close', 'Content-Length': '0' }, timeoutMs: 5000 },
      }], 'one empty POST /reconnectHomeKit with a 5s timeout');
      assert.strictEqual(acc.cachedAuth, cached, 'digest nonce cache kept (the device does not restart)');
      assert.ok(log.has('info', /^Sending reconnect-HomeKit command to ratgdo$/));
      assert.strictEqual(log.has('info', /^Reconnect-HomeKit command sent\. WiFi will cycle and HomeSpan will re-attach within ~10s\.$/), !fail);
      assert.strictEqual(log.has('error', /^Reconnect-HomeKit error: HTTP 500 from fake$/), !!fail);
      assert.deepStrictEqual(delaysOf(timers), [500, wantHoldMs], `switch resets after 500ms; hold is ${wantHoldMs}ms for a ${reconnectHKCooldownMs || 'default'} cooldown`);
      assert.strictEqual(acc.reconnectHKBusy, true, 'still busy (status polling paused) during the hold');

      await acc.handleReconnectHKOnSet(true);
      const cooldownS = Math.ceil((reconnectHKCooldownMs || 30000) / 1000);
      assert.ok(log.has('warn', new RegExp(`^Reconnect-HomeKit cooldown active, ${cooldownS}s remaining\\. Ignoring\\.$`)));
      assert.deepStrictEqual([dev.commands.length, delaysOf(timers)], [1, [500, wantHoldMs, 800]]);

      timers[1].cb();
      assert.strictEqual(acc.reconnectHKBusy, false, 'hold timer releases the busy flag');
      timers[0].cb();
      assert.deepStrictEqual(onUpdates(reconnectSwitch), [['On', false]], 'reset timer turns the Reconnect switch back Off');
    });
  };
  serialTests.push(
    () => reconnect(null, 30000),
    () => reconnect(5000, 10000),
    () => reconnect(20000, 20000),
    () => reconnect(600000, 30000),
    () => reconnect(null, 30000, true),
    () => reconnect(5000, 10000, true),
  );
  serialTests.push(async () => {
    const { acc, log } = makeAccessory({ enableReconnectHKButton: true });
    const dev = attachFakeDevice(acc, { status: { garageDoorState: 'Closed' } });
    await withCapturedTimers(async (timers) => {
      await acc.handleReconnectHKOnSet(false);
      assert.deepStrictEqual([dev.commands.length, timers.length], [0, 0], 'switching Off does nothing');
      acc.reconnectHKBusy = true;
      await acc.handleReconnectHKOnSet(true);
      assert.ok(log.has('warn', /^Reconnect-HomeKit already in progress\. Ignoring\.$/));
      assert.deepStrictEqual([dev.commands.length, acc.lastReconnectHKAt, delaysOf(timers)], [0, 0, [800]]);
    });
  });
}

Promise.all(asyncTests.map((t) => t())).then(async () => {
  for (const t of serialTests) await t();
}).then(() => {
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
    'retry of a dropped POST',
    'status-read loops',
    'status poll scheduling',
    'chunked responses',
    'trigger handlers',
  ].join(', '), ')');
}).catch((err) => {
  console.error(err);
  process.exit(1);
});
