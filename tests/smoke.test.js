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
assert.match(pkg.engines.node, /\^(18|20|22)/, 'engines.node declares supported LTS line');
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

// ---------- 3. index.js parses ----------

const indexPath = path.join(REPO_ROOT, 'index.js');
const indexSrc = fs.readFileSync(indexPath, 'utf8');
// Parse via Function constructor — catches syntax errors without actually
// executing the module (which would try to register an accessory).
assert.doesNotThrow(() => new Function(indexSrc), 'index.js parses as JS');

// ---------- 4. FirmwareRevision sourced from package.json ----------

assert.match(
  indexSrc,
  /FirmwareRevision[^)]*require\(['"]\.\/package\.json['"]\)\.version/,
  "FirmwareRevision sourced from require('./package.json').version (not hardcoded)"
);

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
    // A door stopped part-way keeps the target it had while moving.
    () => check(['Closed', 'Opening', 'Stopped'], C.STOPPED, T.OPEN, 'stopped while opening'),
    () => check(['Open', 'Closing', 'Stopped'], C.STOPPED, T.CLOSED, 'stopped while closing'),
    () => check(['Stopped'], C.STOPPED, T.OPEN, 'stopped, nothing seen before'),
    () => check(['Open', 'Closing', 'Stopped', 'Opening', 'Stopped'], C.STOPPED, T.OPEN, 'stopped twice'),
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
// Each entry is an async function. They stub the accessory's HTTP methods,
// so nothing here opens a socket.

Promise.all(asyncTests.map((t) => t())).then(() => {
  console.log('OK — all smoke tests passed (', [
    'package.json',
    'config.schema.json',
    'index.js parse',
    'FirmwareRevision wiring',
    'mock-API registration',
    'accessory construction',
    'door state mapping',
  ].join(', '), ')');
}).catch((err) => {
  console.error(err);
  process.exit(1);
});
