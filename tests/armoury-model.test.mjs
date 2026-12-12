// Real probe output captured from this machine (2026-09-23), plus edge cases.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const Model = require(join(dirname(fileURLToPath(import.meta.url)), '..', 'Model.js'));

const FIXTURE = readFileSync(
  join(dirname(fileURLToPath(import.meta.url)), 'fixture-probe.json'), 'utf8');

test('parseProbe parses the real captured probe line', () => {
  const s = Model.parseProbe(FIXTURE);
  assert.equal(s.ok, true);
  assert.equal(s.attrOrder.length, 2);
  assert.deepEqual(s.attrs['charge_mode'].possible, ['0', '1', '2']);
  assert.equal(s.battery.threshold, 100);
  assert.equal(s.battery.capacity, 100);
  assert.ok(s.fanRpm > 0 && s.fanRpm < 20000, 'fan rpm sane: ' + s.fanRpm);
  // Volatile sensors: sanity ranges, not exact pins (fixture is a live capture).
  assert.ok(s.temps.cpu > 25 && s.temps.cpu < 105, 'cpu temp sane');
  assert.ok(s.temps.gpu > 20 && s.temps.gpu < 105, 'gpu temp sane');
  assert.ok(s.temps.nvme > 15 && s.temps.nvme < 90, 'nvme temp sane');
  assert.ok(['quiet', 'balanced', 'performance'].includes(s.profile), 'profile is one of the choices: ' + s.profile);
  assert.deepEqual(s.profiles, ['quiet', 'balanced', 'performance']);
  assert.equal(s.bios, 'M5606WA.316');
});

test('batteryStats computes health, wear, watts from the live capture', () => {
  const s = Model.batteryStats(Model.parseProbe(FIXTURE));
  assert.equal(s.status, 'Full');
  assert.equal(s.percent, 100);
  assert.ok(s.health > 85 && s.health < 95, 'health sane: ' + s.health);
  assert.ok(Math.abs(s.wear - (100 - s.health)) < 0.2, 'wear complements health');
  assert.equal(typeof s.watts, 'number');
});

test('parseProbe survives garbage and empty input', () => {
  assert.equal(Model.parseProbe('').ok, false);
  assert.equal(Model.parseProbe('not json').ok, false);
  const s = Model.parseProbe('{"attrs":null,"temps":{}}');
  assert.equal(s.ok, true);
  assert.equal(s.temps.cpu, null);
  assert.deepEqual(s.profiles, []);
});

test('chargeMode detects the out-of-range firmware quirk', () => {
  // Captured reality: current_value "10", possible "0;1;2".
  const s = Model.parseProbe(FIXTURE);
  const cm = Model.chargeMode(s);
  assert.equal(cm.supported, true);
  assert.equal(cm.current, null);
  assert.equal(cm.quirk, true);
  assert.equal(cm.rawValue, '10');
  assert.equal(cm.options.length, 3);
});

test('chargeMode resolves a normal value', () => {
  const s = Model.parseProbe(FIXTURE.replace('"current":"10"', '"current":"1"'));
  const cm = Model.chargeMode(s);
  assert.equal(cm.supported, true);
  assert.equal(cm.current, 1);
  assert.equal(cm.quirk, false);
  assert.equal(Model.chargeModeLabel(cm.current), 'Balanced');
});

test('chargeMode on a machine without the attribute', () => {
  const s = Model.parseProbe('{"attrs":[]}');
  const cm = Model.chargeMode(s);
  assert.equal(cm.supported, false);
  assert.equal(cm.current, null);
});

test('tempLevel boundaries', () => {
  assert.equal(Model.tempLevel(40), 'ok');
  assert.equal(Model.tempLevel(74.9), 'ok');
  assert.equal(Model.tempLevel(75), 'warm');
  assert.equal(Model.tempLevel(89.9), 'warm');
  assert.equal(Model.tempLevel(90), 'hot');
  assert.equal(Model.tempLevel(null), 'ok');
});

test('pendingReboot reads the flag', () => {
  const s = Model.parseProbe(FIXTURE);
  assert.equal(Model.pendingReboot(s), false);
  const s2 = Model.parseProbe(FIXTURE.replace('"pending_reboot","display":"pending_reboot","current":"0"', '"pending_reboot","display":"pending_reboot","current":"1"'));
  assert.equal(Model.pendingReboot(s2), true);
});

test('validWrite gates helper verbs strictly', () => {
  assert.equal(Model.validWrite('charge-mode', 1), true);
  assert.equal(Model.validWrite('charge-mode', 3), false);
  assert.equal(Model.validWrite('charge-mode', '1'), true);
  assert.equal(Model.validWrite('charge-limit', 80), true);
  assert.equal(Model.validWrite('charge-limit', 10), false);
  assert.equal(Model.validWrite('charge-limit', 101), false);
  assert.equal(Model.validWrite('fan-mode', 0), true);
  assert.equal(Model.validWrite('fan-mode', 2), false);
  assert.equal(Model.validWrite('fan-point', 50, 3, 'temp'), true);
  assert.equal(Model.validWrite('fan-point', 150, 3, 'temp'), false);
  assert.equal(Model.validWrite('fan-point', 140, 9, 'pwm'), false);
  assert.equal(Model.validWrite('fan-point', 140, 3, 'rpm'), false);
  assert.equal(Model.validWrite('rm-rf', 1), false);
});

test('identity and fan strings', () => {
  const s = Model.parseProbe(FIXTURE);
  assert.deepEqual(Model.identityLines(s),
    ['ASUS Vivobook S 16 (M5606WA)', 'BIOS M5606WA.316']);
  assert.equal(Model.fanString(3600), '3600 rpm');
  assert.equal(Model.fanString(0), 'idle');
});

// v0.4.4: fan-policy labeling — ASUS throttle_thermal_policy names for the
// profile PPD drives (display-only; verified on M5606WA: PPD perf -> policy 1)
test('fanPolicyLabel maps profiles to ASUS fan-policy names', () => {
  assert.equal(Model.fanPolicyLabel('balanced'), 'Balanced');
  assert.equal(Model.fanPolicyLabel('performance'), 'Overboost');
  assert.equal(Model.fanPolicyLabel('quiet'), 'Silent');
  assert.equal(Model.fanPolicyLabel('power-saver'), 'Silent');
  assert.equal(Model.fanPolicyLabel('Performance'), 'Overboost');
  assert.equal(Model.fanPolicyLabel(''), null);
  assert.equal(Model.fanPolicyLabel(null), null);
  assert.equal(Model.fanPolicyLabel('made-up-mode'), null);
});

// v0.5.0 (issues #3, #4): power_now-only batteries, health/wear clamping,
// and missing sensors read as unknown (null), never 0.
test('batteryStats uses power_now when current_now is absent (issue #3)', () => {
  // UM3406KA report from #3: power_now 18734000 µW, no current_now.
  const s = Model.parseProbe('{"battery":{"status":"Discharging","vol":"","cur":"P:18734000"}}');
  assert.equal(s.battery.cur, null);
  assert.equal(s.battery.pw, 18734000);
  const bs = Model.batteryStats(s);
  assert.equal(bs.watts, 18.7);
});

test('batteryStats prefers current_now x voltage when both exist', () => {
  const s = Model.parseProbe('{"battery":{"status":"Charging","vol":"12000000","cur":"2500000"}}');
  assert.equal(s.battery.cur, 2500000);
  assert.equal(s.battery.pw, null);
  const bs = Model.batteryStats(s);
  assert.equal(bs.watts, 30);
});

test('missing battery sensors are unknown, not zero (issue #3)', () => {
  const s = Model.parseProbe('{"battery":{"status":"Discharging","vol":"","cur":""}}');
  assert.equal(s.battery.cur, null);
  assert.equal(s.battery.pw, null);
  const bs = Model.batteryStats(s);
  assert.equal(bs.watts, null);
  assert.equal(bs.health, null);
  assert.equal(bs.wear, null);
});

test('health clamps to 100 and wear to 0 when energy_full exceeds design (issue #4)', () => {
  // UM3406KA report from #4: energy_full 75883000 > design 75001000.
  const s = Model.parseProbe('{"battery":{"full":"75883000","design":"75001000"}}');
  const bs = Model.batteryStats(s);
  assert.equal(bs.health, 100);
  assert.equal(bs.wear, 0);
});

test('health below 100 is unchanged by the clamp', () => {
  const s = Model.parseProbe('{"battery":{"full":"60000000","design":"75000000"}}');
  const bs = Model.batteryStats(s);
  assert.equal(bs.health, 80);
  assert.equal(bs.wear, 20);
});

test('parseProbe carries writability, threshold writability and helper presence (v0.5.2 probe)', () => {
  const line = '{"attrs":[{"name":"charge_mode","display":"x","current":"1","possible":"0;1;2",' +
    '"type":"enumeration","writable":"0"}],"battery":{"status":"Full","capacity":"100",' +
    '"threshold":"80","thresholdWritable":"1"},"helper":"0"}';
  const s = Model.parseProbe(line);
  assert.equal(s.attrs.charge_mode.writable, false);
  assert.equal(s.battery.thresholdWritable, true);
  assert.equal(s.helper, false);
  // a 0.5.1-or-older probe line has none of these fields: nothing gets hidden
  const old = Model.parseProbe(FIXTURE);
  assert.equal(old.attrs.charge_mode.writable, true);
  assert.equal(old.battery.thresholdWritable, true);
  assert.equal(old.helper, true);
});

test('chargeMode: supported but read-only on a board whose charge_mode has no write bit (issue #1)', () => {
  const s = Model.parseProbe(FIXTURE.replace('"type":"enumeration"', '"type":"enumeration","writable":"0"'));
  const cm = Model.chargeMode(s);
  assert.equal(cm.supported, true);
  assert.equal(cm.writable, false);
  assert.equal(Model.chargeMode(Model.parseProbe(FIXTURE)).writable, true);
});

test('writeFault explains the helper-missing and dismissed-prompt exits (issue #2)', () => {
  // pkexec(1): 126 = the authentication dialog was dismissed; 127 = an
  // authorization error or the command could not be run — always the latter
  // when the helper binary is missing.
  assert.match(Model.writeFault(127, false), /helper not installed/i);
  assert.match(Model.writeFault(127, false), /install-helper\.sh/);
  assert.match(Model.writeFault(127, true), /polkit action/);
  assert.match(Model.writeFault(126, true), /dismissed/);
  assert.match(Model.writeFault(124, true, '30 s'), /timed out \(30 s\)/);
  assert.match(Model.writeFault(137, true, '30 s'), /timed out \(30 s\)/);
  assert.equal(Model.writeFault(1, true), 'failed (exit 1)');
});

// v0.5.3 (marketplace review #16288): the helper bounds and serializes its
// own work, and the widget reads the probe's report of both.
test('parseProbe carries writeActive and the helper contract (v0.5.3 probe)', () => {
  const s = Model.parseProbe('{"attrs":[],"helper":"1","helperContract":"2","writeActive":"1"}');
  assert.equal(s.helper, true);
  assert.equal(s.helperContract, 2);
  assert.equal(s.writeActive, true);
  assert.equal(Model.parseProbe('{"attrs":[],"helper":"1","writeActive":"0"}').writeActive, false);
  assert.equal(Model.parseProbe('{"attrs":[],"helper":"1","writeActive":"yes"}').writeActive, false);
  // a 0.5.2-or-older probe line has neither field: no write in flight, no contract
  const old = Model.parseProbe(FIXTURE);
  assert.equal(old.writeActive, false);
  assert.equal(old.helperContract, 0);
});

test('writeUnknown: only an exit the helper or pkexec reported is a verdict', () => {
  // verdicts: success, the helper's own 2-7 (each after it has stopped),
  // and pkexec's 126/127 (both before anything elevated runs)
  for (const code of [0, 2, 3, 4, 5, 6, 7, 126, 127])
    assert.equal(Model.writeUnknown(code, 0), false, `exit ${code}`);
  // the widget's wrapper gave up — both ways timeout(1) reports it
  assert.equal(Model.writeUnknown(124, 0), true, 'exit 124');
  assert.equal(Model.writeUnknown(137, 0), true, 'exit 137');
  // the wrapper died of a signal (exitStatus 1), whatever the code says
  for (const code of [0, 2, 5, 126, 127])
    assert.equal(Model.writeUnknown(code, 1), true, `signalled, code ${code}`);
  // anything else says nothing about the root helper: an older helper's 1,
  // a code this widget does not know, no code at all
  for (const code of [1, 8, 9, 99, 125, 128, 255, undefined, null, '', '0'])
    assert.equal(Model.writeUnknown(code, 0), true, `exit ${String(code)}`);
});

test('writeFault names the helper\'s own exit codes, and invents nothing for others (v0.5.3)', () => {
  const fault = (n) => Model.writeFault(n, true, '120 s');
  assert.match(fault(124), /timed out \(120 s\).*no verdict/);
  assert.match(fault(137), /timed out \(120 s\).*no verdict/);
  assert.match(fault(2), /rejected the value/);
  assert.match(fault(3), /not available on this machine/);
  assert.match(fault(4), /refused the write/);
  assert.match(fault(5), /helper stopped the write at its own deadline/);
  assert.match(fault(6), /another write is still in progress/);
  assert.match(fault(7), /could not run/);
  // a code from neither pkexec nor this helper is not dressed up as one
  assert.equal(fault(9), 'failed (exit 9)');
  assert.doesNotMatch(fault(9), /timed out/);
});

test('helperStale: a helper older than the one this widget writes through (v0.5.3)', () => {
  const s = (helper, helperContract) =>
    Model.parseProbe(`{"attrs":[],"helper":"${helper}","helperContract":"${helperContract}"}`);
  assert.equal(Model.helperStale(s(1, 2)), false);
  assert.equal(Model.helperStale(s(1, 3)), false);
  assert.equal(Model.helperStale(s(1, 1)), true, 'a pre-contract helper');
  assert.equal(Model.helperStale(s(1, 0)), true, 'no contract line: a 0.5.2 helper');
  assert.equal(Model.helperStale(Model.parseProbe('{"attrs":[],"helper":"1"}')), true);
  // no helper at all is the other message's job (issue #2); neither is a
  // state the probe has not reported yet
  assert.equal(Model.helperStale(s(0, 0)), false);
  assert.equal(Model.helperStale(Model.parseProbe('')), false);
  assert.match(Model.helperStaleMessage(), /install-helper\.sh/);
  // the shipped helper speaks the contract the widget demands
  const helper = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'helper', 'omarchy-armoury-helper'), 'utf8');
  assert.equal(Number(/^HELPER_CONTRACT=(\d+)$/m.exec(helper)[1]), Model.HELPER_CONTRACT);
  assert.equal(Model.HELPER_PATH, '/usr/local/bin/omarchy-armoury-helper');
});
