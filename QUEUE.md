# homebridge-ratgdo-forceclose work queue

Priority-ordered list of pending work items. Top = next to work.

## Format

```
### [P0|P1|P2|P3] <title>
**Status:** queued | in-progress | blocked | done <commit>
**Acceptance:** <testable done state>
**Notes:** <state-machine touched? schema-sync needed? deploy-to-Pi smoke?>
```

- **P0** -- door operation broken / HomeKit unusable
- **P1** -- bug confirmed in Home app
- **P2** -- UX / config improvement
- **P3** -- nice-to-have

---

## Active queue

### [P2] lastObstructed never updated when only garageDoorService is active
**Status:** queued
**Acceptance:** ObstructionDetected fires at most once per real state edge when presentAsGarageDoor=true and enableObstructionSensor=false; no duplicate HomeKit events on every poll cycle
**Source:** codebase-audit 2026-05-10
**Complexity:** S
**Notes:** index.js:542-557. When garageDoorService is present but obstructionService is absent, the garageObstructed branch checks this.lastObstructed !== status.garageObstructed but never assigns this.lastObstructed = status.garageObstructed. The assignment only happens inside the obstructionService branch at line 551. Net effect: ObstructionDetected on the door tile fires on every poll cycle (duplicate event noise). Fix: update lastObstructed inside the garageDoorService block, or before both branches. No state-machine touch; deploy-to-Pi smoke recommended.

### [P2] getStatusJson swallows JSON.parse SyntaxError with misleading log
**Status:** queued
**Acceptance:** Non-JSON responses from ratgdo log a clear message and return null; error is not attributed to a network failure
**Source:** codebase-audit 2026-05-10
**Complexity:** S
**Notes:** index.js:832. JSON.parse(res.body) is inside the same try block as httpRequestWithAuth, so a SyntaxError is caught at line 833 and logged as "Pre-flight status read failed" -- correct outcome but misleading. Also, waitForRatgdoReady (line 912) has its own inconsistent inline try/catch around JSON.parse. Defensive-parsing category; no state-machine touch.

### [P2] resetSwitch crashes silently when switchService is undefined
**Status:** queued
**Acceptance:** resetSwitch() is a no-op when switchService is undefined (presentAsGarageDoor=true); no silent TypeError in the finally path of handleOnSet
**Source:** codebase-audit 2026-05-10
**Complexity:** S
**Notes:** index.js:337-343. resetSwitch() unconditionally calls this.switchService.updateCharacteristic(...) with no null guard. When presentAsGarageDoor=true, switchService is never assigned. TypeError is swallowed by inner try/catch so invisible, but the switch never auto-resets. Compare resetRebootSwitch (line 381) which correctly guards with if (!this.rebootService) return. No state-machine touch.

### [P2] handleTargetDoorStateSet open-path swallows HAP errors silently
**Status:** queued
**Acceptance:** Failed open POST maps to HAPStatus.SERVICE_COMMUNICATION_FAILURE (or re-throws) so HomeKit slider reflects failure rather than silently snapping back
**Source:** codebase-audit 2026-05-10
**Complexity:** S
**Notes:** index.js:294-301. The OPEN branch catches postSetGdoMulti errors, logs them, and returns undefined. HAP interprets void return as success so the slider animates to Open while the door did not move. HAPStatus-translation category; no state-machine touch; no schema-sync.

### [P3] Dead function buildDigestAuthHeader (line 1169)
**Status:** queued
**Acceptance:** buildDigestAuthHeader removed; node --check passes; no call site references it
**Source:** codebase-audit 2026-05-10
**Complexity:** S
**Notes:** index.js:1169-1198. Full 30-line digest auth builder that is never called -- superseded by buildDigestAuthHeaderFromCached (line 1137). Also contains an inline require('crypto') at line 1170. Dead-code category; no state-machine touch; no schema-sync.

### [P3] postSetGdo single-line wrapper never called
**Status:** queued
**Acceptance:** postSetGdo removed (or a real call site discovered and retained); no dangling reference
**Source:** codebase-audit 2026-05-10
**Complexity:** S
**Notes:** index.js:839-841. async postSetGdo(key, value) is a one-liner around postSetGdoMulti with zero call sites -- superseded by postSetGdoMulti and postSetGdoWithRetry. Simplification/dead-code category; no state-machine touch.

### [P3] require('crypto') inside hot-path auth function
**Status:** queued
**Acceptance:** crypto required once at module top alongside http/https/url; buildDigestAuthHeaderFromCached no longer re-requires it on each call
**Source:** codebase-audit 2026-05-10
**Complexity:** S
**Notes:** index.js:1138. const crypto = require('crypto') inside buildDigestAuthHeaderFromCached, called on every authenticated request. Node caches require() so correctness is fine, but inconsistent with module-level requires at lines 3-5. Bundle/dep-hygiene category.

### [P3] package.json missing peerDependencies for homebridge
**Status:** queued
**Acceptance:** package.json declares peerDependencies matching engines.homebridge range; npm warns on version mismatches during install
**Source:** codebase-audit 2026-05-10
**Complexity:** S
**Notes:** package.json has engines.homebridge but no peerDependencies block. Homebridge plugin best practice and the plugin registry expect peerDependencies for compatibility warnings. No code change; no state-machine touch.

### [P3] truncate() is a single-use helper candidate for inlining
**Status:** queued
**Acceptance:** truncate() inlined at its one call site (index.js:1115) or explicitly documented as kept for future reuse
**Source:** codebase-audit 2026-05-10
**Complexity:** S
**Notes:** index.js:1072-1075 (definition), 1115 (sole call site). Four-line function used exactly once. Simplification category; no state-machine touch.

### [P3] package.json has no "files" allowlist -- npm tarball ships .claude/, tests/, docs/, QUEUE.md
**Status:** queued
**Acceptance:** package.json declares a "files" array (index.js, config.schema.json, README.md, CHANGELOG.md, LICENSE); `npm pack --dry-run` lists no .claude/, tests/, shortcut/, docs/, QUEUE.md or CLAUDE.md
**Source:** codebase-audit 2026-11-29
**Complexity:** S
**Notes:** No "files" field and no .npmignore exist, so publish.yml ships agent configs and the work queue to the registry. Bundle/dep-hygiene category; no state-machine touch; no schema-sync.

### [P3] Three near-identical busy/cooldown/host-gate switch handlers and reset*Switch helpers
**Status:** queued
**Acceptance:** handleRebootOnSet and handleReconnectHKOnSet (and resetRebootSwitch/resetReconnectHKSwitch) share one gate/reset helper; behavior and log text unchanged; npm test passes. handleOnSet/resetSwitch left untouched (force-close path)
**Source:** codebase-audit 2026-11-29
**Complexity:** M
**Notes:** index.js:348-387 and 408-462 duplicate ~25 lines (cooldown check, busy check, host check, reset timer). Duplication category; no state-machine touch. Deploy-to-Pi smoke recommended.

### [P3] Repeated try { updateCharacteristic } catch { /* ignore */ } blocks and duplicated TargetDoorState derivation
**Status:** queued
**Acceptance:** Single safeUpdate(service, char, value) helper and single targetFromCurrent(hkCur) helper replace the inline copies at index.js:168-177, 340, 384, 459, 532-539, 546; no behavior change
**Source:** codebase-audit 2026-11-29
**Complexity:** S
**Notes:** Open/Opening -> TargetDoorState.OPEN mapping is written twice (index.js:173-176 and 536-538). Duplication category; no state-machine touch.

### [P3] Magic-number ms literals (HTTP timeouts, switch-reset delays, reconnect hold bounds) scattered through index.js
**Status:** queued
**Acceptance:** Named module-level constants for HTTP timeouts (5000/3000/2000), switch reset delays (800/500), and reconnect hold bounds (10000/30000, index.js:448); no value changes
**Source:** codebase-audit 2026-11-29
**Complexity:** S
**Notes:** Excludes force-close polling/timing literals (see FC-2). Magic-number category; no state-machine touch; no schema-sync.

### [P3] Orphaned setServiceName doc comment sits above mapDoorStateToHK
**Status:** queued
**Acceptance:** The setServiceName comment block (index.js:995-1001) moves directly above setServiceName (line 1018); mapDoorStateToHK keeps only its own comment
**Source:** codebase-audit 2026-11-29
**Complexity:** S
**Notes:** Hygiene/architectural-drift; comment-only change.

### [P3] Inline require('./package.json') in constructor and empty catch blocks hide errors
**Status:** queued
**Acceptance:** package.json version read once at module top; bare `catch (e) { /* ignore */ }` blocks in scheduleNextPoll/applyStatusToSensors log via log.debug instead of silently discarding
**Source:** codebase-audit 2026-11-29
**Complexity:** S
**Notes:** index.js:157 (inline require per instance), 514, 532, 539, 546. Type-safety/hygiene category; no state-machine touch.


### [P2] httpRequest never settles if the connection drops mid-response
**Status:** queued
**Acceptance:** A fake server that sends headers plus a partial body and then destroys the socket makes httpRequest reject (transient-class error code) within the timeout; existing smoke tests pass
**Source:** codebase-audit 2026-12-13
**Complexity:** S
**Notes:** index.js:1311-1330. No res.on('error'/'aborted'/'close') handler; req timeout is an idle-socket timer and does not fire once the socket is gone (reproduced on Node 24). A ratgdo crash after headers hangs getStatusJson forever: the poll tick never reschedules, and inside the force-close monitor loop this.busy stays true until restart. Async-safety; transport-only fix, no state-machine edit; deploy-to-Pi smoke recommended.

### [P3] Reboot switch releases rebootBusy immediately, so polling hits the device while it reboots
**Status:** queued
**Acceptance:** After a successful Reboot tap no status polls are sent for a named recovery window (~30s), then rebootBusy clears; verified with fake timers
**Source:** codebase-audit 2026-12-13
**Complexity:** S
**Notes:** index.js:478-484 vs poll-skip comment at 550-553. Reconnect-HomeKit already holds its busy flag for a recovery window (index.js:528-531); reboot does not, so ~30s of failing polls and warn lines follow each reboot. Distinct from closed #42. No state-machine touch; no schema-sync.

### [P3] Status-poll failure warning logs on every tick while ratgdo is offline
**Status:** queued
**Acceptance:** During a continuous outage the poll logs the first failure, then at most one reminder per N minutes (or debug), plus one info line on recovery; pre-flight and monitor-loop messages unchanged
**Source:** codebase-audit 2026-12-13
**Complexity:** S
**Notes:** index.js:1011-1017, called from the poll at 570. ~1,200 warn lines/hour at the 3s poll when the device is off. Closed #54 only changed wording. Logging hygiene; no state-machine touch.

### [P3] Orphaned DOOR_STATE_TO_HK comment sits above TRIGGERS
**Status:** queued
**Acceptance:** The door-state comment (index.js:69-73) sits directly above DOOR_STATE_TO_HK (line 107); TRIGGERS keeps only its own comment; npm test passes
**Source:** codebase-audit 2026-12-13
**Complexity:** S
**Notes:** Comment-only change. Separate from the setServiceName comment item.

### [P3] Unreachable timeoutMs = 5000 default in httpRequest and single-use _pollTickFn field
**Status:** queued
**Acceptance:** No bare 5000 in httpRequest (default dropped or named); _pollTickFn replaced by a closure/argument or documented; behaviour unchanged; npm test passes
**Source:** codebase-audit 2026-12-13
**Complexity:** S
**Notes:** index.js:1286 (every caller passes timeoutMs explicitly); index.js:256, 575, 588 (_pollTickFn written once, read once). Simplification; no state-machine touch.

---

## Force-close-touch findings (DO NOT auto-queue)

These findings touch force-close state-machine timing. Human review required before any fix is planned or scheduled.

### [FC-1] forceClose poll loop MAX_WAIT_MS=30000 hardcoded -- ignores closeWaitMs
**File:line:** index.js:642
**Category:** state-machine / magic-number
**Confidence:** high
**Detail:** const MAX_WAIT_MS = 30000 hardcoded inside runForceClose() useForceClose branch. User-configurable closeWaitMs (default 60s, max 180s) applies only to the legacy obstFromStatus branch. A user with a slow door who sets closeWaitMs=60000 still hits the 30s ceiling in useForceClose mode -- FAILED log fires at line 669 even if the door was seconds from closing. Decision needed: wire MAX_WAIT_MS to closeWaitMs, or add a separate forceCloseWaitMs config key? Either path changes close-monitoring loop timing.

### [FC-2] runForceClose is ~180 lines with hardcoded timing literals (force-close-touch)
**File:line:** index.js:588-768 (literals at 641-643, 776, 803-804, 896)
**Category:** oversized-function / magic-number / state-machine
**Confidence:** high
**Detail:** runForceClose mixes the useForceClose monitor loop and the legacy obstFromStatus Step 1/2/3 sequence in one function. POLL_INTERVAL_MS=500, SETTLE_AFTER_CLOSED_MS=1000, probeIntervalMs=500, verifyCloseStarted maxWaitMs=10000 and waitForRatgdoReady pollIntervalMs=250 are local literals. Splitting into hold/legacy functions and hoisting constants touches obstFromStatus ordering and close-monitoring timing. Human review required; do not auto-queue.

### [FC-3] waitForRatgdoReady aborts on HTTP 5xx / non-JSON during the post-reboot probe (force-close-touch)
**File:line:** index.js:1112-1114 (reached from 851 and 1055)
**Category:** state-machine / async-safety
**Confidence:** medium
**Detail:** Legacy obstFromStatus path only. After the Step 1 flash write ratgdo reboots; a booting ESP can answer 500/503. httpRequest rejects with a plain Error (no .code) that isTransientConnectionError does not match, so the probe rethrows instead of polling until interStepMaxWaitMs. The finally restores obstFromStatus, but Step 2 (close) never runs. Candidate fix: treat 5xx/non-JSON as "not ready yet" during the probe. Touches legacy force-close timing; human review required; do not auto-queue.

---

## Recently completed

_(prune to last 10)_

### [P2] codebase-audit-2026-11-22-01 - postSetGdoMulti has no timeoutMs so the forceClose POST times out at 5s when forceCloseHoldMs 5000ms
**Status:** queued
**Source:** codebase-audit 2026-11-22 (Pi cron)
**Issue:** Haglerd/homebridge-ratgdo-forceclose#78
**Acceptance:** A unit/integration test shows the forceClose POST with forceCloseHoldMs=8000 completes successfully rather than failing with ETIMEDOUT; postSetGdoMulti passes a timeout of at least forceCloseHoldMs + buffer when calling httpRequestWithAuth for the forceClose key.
**Notes:** `index.js`. index.js:630 calls postSetGdoMulti( forceClose: this.forceCloseHoldMs ). postSetGdoMulti (line 848) omits timeoutMs, so httpRequest defaults to 5000ms (line 1077). The firmware holds the button for forceCloseHoldMs ms before returning 200; at any config value above 5000ms (schema max is 10000ms) the HTTP client fires ETIMEDOUT first, the POST failure path at line 633 logs 'Is the firmware patched?' and returns, then handleOnSet emits 'Force close sequence complete.' wrong diagnosis, door may still close in firmware background.

### [P2] codebase-audit-2026-11-22-02 - handleOnSet logs 'Force close sequence complete.' when runForceClose resolves silently after a failure
**Status:** queued
**Source:** codebase-audit 2026-11-22 (Pi cron)
**Issue:** Haglerd/homebridge-ratgdo-forceclose#79
**Acceptance:** After a runForceClose POST failure or a FAILED outcome (door never moved), the log shows only the error message; 'Force close sequence complete.' is emitted only when the door actually reached Closed.
**Notes:** `index.js`. handleOnSet line 329: .then(() = this.log.info('Force close sequence complete.')) fires whenever runForceClose resolves. runForceClose resolves (does not throw) in two failure paths: line 633 (POST ETIMEDOUT 'Force-close: POST failed') and line 671 (door never moved 'Force-close: FAILED'). Both produce the misleading 'complete' log immediately after the error. The .catch branch at line 330 is never reached for these paths.

### [P2] codebase-audit-2026-11-22-03 - verifyCloseStarted 10s window is shorter than max configurable TTCseconds (30s), causing false CRITICAL failur
**Status:** queued
**Source:** codebase-audit 2026-11-22 (Pi cron)
**Issue:** Haglerd/homebridge-ratgdo-forceclose#80
**Acceptance:** With bundleTtcZero=false and a device TTCseconds of 15, verifyCloseStarted does not log a CRITICAL error and does not abort the sequence before the door starts closing; the window is long enough to cover the full TTC.
**Notes:** `index.js`. verifyCloseStarted line 803: maxWaitMs = 10000. Schema allows deviceDefaults.TTCseconds up to 30 (line 177). When bundleTtcZero=false, or when skipBypass=true (line 697, TTC not bundled even if bundleTtcZero=true), the original TTC governs. If TTCseconds 10 the door has not started moving when verifyCloseStarted times out. Result: CRITICAL log at line 723, early return, finally block fires emergency restore door eventually closes but without the obstruction bypass still active.

### [P3] codebase-audit-2026-11-22-04 - CRITICAL error log at verifyCloseStarted failure says 'restore manually if needed' but finally block auto-rest
**Status:** queued
**Source:** codebase-audit 2026-11-22 (Pi cron)
**Issue:** Haglerd/homebridge-ratgdo-forceclose#81
**Acceptance:** After verifyCloseStarted returns false the log says the restore is happening automatically (or omits the manual-restore advice); no log tells the user to do something the plugin already does.
**Notes:** `index.js`. index.js:723 logs '...Skipping Step 3 to avoid leaving in inconsistent state restore manually if needed.' The return inside the try block triggers the finally block at line 751; because flashApplied=true, the finally block warns and calls postSetGdoWithRetry to restore obstFromStatus (and TTC if bundled). The manual-restore advice is incorrect: the restore fires automatically. A user who follows the advice and manually restores after the auto-restore has already run would at worst re-write the same value, but the log is misleading.

### [P3] codebase-audit-2026-11-22-05 - smoke.test.js never constructs RatgdoForceCloseAccessory; constructor-level regressions are invisible to CI
**Status:** queued
**Source:** codebase-audit 2026-11-22 (Pi cron)
**Issue:** Haglerd/homebridge-ratgdo-forceclose#82
**Acceptance:** npm test instantiates RatgdoForceCloseAccessory with a minimal config (at least ratgdoHost set) and asserts getServices() returns a non-empty array; a deliberate null-dereference introduced in the constructor causes npm test to fail.
**Notes:** `tests/smoke.test.js`. tests/smoke.test.js:89-95: plugin(fakeApi) calls registerAccessory and stores the constructor in registered 0 .ctor, but new ctor(...) is never called. The mock-API smoke check only verifies that the module loads and registers itself. Any runtime error in the constructor wrong property access, broken service setup, bad setCharacteristic call is invisible. The existing fakeService/fakeChar proxy is rich enough to support instantiation without a real HAP runtime.

### [P3] codebase-audit-2026-11-22-06 - config.schema.json headerDisplay describes the legacy obstFromStatus dance, which is wrong for the default use
**Status:** queued
**Source:** codebase-audit 2026-11-22 (Pi cron)
**Issue:** Haglerd/homebridge-ratgdo-forceclose#83
**Acceptance:** headerDisplay describes the default forceClose mode (single POST to firmware, no flash write, no restore); the obstFromStatus description is moved to the legacy fieldset or a conditional note.
**Notes:** `config.schema.json`. config.schema.json line 4: headerDisplay says 'temporarily changes ratgdo's obstruction-source setting... then restores the setting' this is the obstFromStatus three-step dance. Since v1.2.2 useForceClose defaults to true (line 99-100 schema, line 79 code), the description is wrong for the vast majority of installs. Additionally the header says 'momentary switch' while presentAsGarageDoor also defaults to true, presenting a GarageDoor tile. New users reading the UI header are misinformed about how the plugin actually works.
