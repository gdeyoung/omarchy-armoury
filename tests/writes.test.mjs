#!/usr/bin/env node
// writes.test.mjs — the write path must explain itself.
//
// Issues #1 and #2: a board whose charge_mode node is read-only still offered
// the care-mode selector, and a machine without the polkit helper showed a
// bare "failed (exit 127)". Both are decided in QML bindings, so they are
// pinned here as source contracts; the model side lives in armoury-model.
// Run: node --test tests/writes.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const src = (f) => readFileSync(path.join(root, f), 'utf8');

test('a missing helper stops the write before pkexec, with the reason (issue #2)', () => {
  const bw = src('BarWidget.qml');
  const gate = bw.indexOf('state.helper === false');
  assert.ok(gate > 0, 'applyWrites never checks helper presence');
  const after = bw.slice(gate, gate + 400);
  assert.match(after, /Model\.writeFault\(127, false\)/);
  assert.match(after, /return;/);
  // the exit handler maps every code through the model, not a bare number
  assert.match(bw, /root\.writeResult = Model\.writeFault\(exitCode,/);
  assert.doesNotMatch(bw, /"failed \(exit " \+ exitCode/);
});

test('a read-only charge_mode hides the selector and says why (issue #1)', () => {
  const tb = src('TabBattery.qml');
  assert.match(tb, /visible: root\.chargeMode\.supported && !root\.chargeMode\.writable/);
  assert.match(tb, /read-only/);
  // the quirk line must not tell a read-only board to "pick a mode"
  assert.match(tb, /chargeMode\.writable\s*\?\s*" — unknown mode; pick a mode to set one explicitly\."\s*:\s*" — outside the documented set; shown as-is\."\)/);
  assert.match(tb, /visible: root\.chargeMode\.supported && root\.chargeMode\.writable && root\.chargeMode\.options\.length > 0/);
  const ta = src('TabAdvanced.qml');
  assert.match(ta, /thresholdWritable !== false/);
});

test('every tab that can write shows the write result, wrapped not elided', () => {
  for (const f of ['TabBattery.qml', 'TabFan.qml', 'TabAdvanced.qml']) {
    const q = src(f);
    const i = q.indexOf('root.writeBusy ? "Applying…" : root.writeResult');
    assert.ok(i > 0, `${f} has no write-status line`);
    const block = q.slice(Math.max(0, i - 600), i);
    assert.match(block, /wrapMode: Text\.Wrap/, `${f} elides the status line`);
    assert.doesNotMatch(block, /elide: Text\.ElideRight/, `${f} still elides`);
  }
});

// v0.5.3, marketplace review #16288: the widget's wrapper bounds the WAIT,
// not the write — the helper owns the deadline and the one-writer lock.
test('the widget hands pkexec the installed helper by full path (v0.5.3)', () => {
  const bw = src('BarWidget.qml');
  assert.match(bw, /^import "Model\.js" as Model$/m);
  assert.match(bw, /\["pkexec", Model\.HELPER_PATH, item\.verb\]/);
  // never a bare name resolved through PATH: the guarantees live in the
  // installed file, the one the polkit action names
  assert.doesNotMatch(bw, /"pkexec", "[^"/]*"/);
});

test('a write the wrapper could not settle keeps the gate shut until the probe says the helper is done (v0.5.3)', () => {
  const bw = src('BarWidget.qml');
  // the exit handler takes both parameters and asks the model what the exit means
  assert.match(bw, /onExited: function \(exitCode, exitStatus\) \{/);
  const handler = bw.slice(bw.indexOf('id: writeProc'), bw.indexOf('function settleWriteHold'));
  assert.match(handler, /if \(Model\.writeUnknown\(exitCode, exitStatus\)\)\s*root\.writeHold = true;/);
  assert.match(handler, /root\.writeBusy = false;/, 'the busy flag still clears: the wrapper is gone');
  // the gate: no new write while the hold is up, decided in applyWrites
  // before the queue is taken or anything starts
  assert.match(bw, /property bool writeHold: false/);
  const body = bw.slice(bw.indexOf('function applyWrites'), bw.indexOf('function runNextWrite'));
  const hold = body.indexOf('if (writeHold)');
  assert.ok(hold > 0, 'applyWrites never checks writeHold');
  assert.ok(hold < body.indexOf('writeQueue = q;'), 'the hold is checked after the queue is taken');
  assert.match(body.slice(hold, hold + 80), /if \(writeHold\)\s*return;/);
  // and the probe's next good sample lifts it — the same sample that
  // carries the re-read state
  assert.match(bw, /root\.state = next;\s*root\.settleWriteHold\(next\);/);
  const settle = bw.slice(bw.indexOf('function settleWriteHold'), bw.indexOf('// --- bar label'));
  assert.match(settle, /if \(!writeHold \|\| s\.writeActive\)\s*return;/);
  assert.match(settle, /writeHold = false;/);
  assert.match(settle, /writeResult = Model\.writeSettled\(\);/);
});

test('an older helper is refused before any prompt (v0.5.3)', () => {
  const bw = src('BarWidget.qml');
  const gate = bw.indexOf('state.helper === false');
  assert.ok(gate > 0, 'applyWrites never checks helper presence');
  const after = bw.slice(gate, bw.indexOf('id: writeProc'));
  assert.match(after, /if \(Model\.helperStale\(state\)\) \{\s*(?:\/\/[^\n]*\n\s*)*writeResult = Model\.helperStaleMessage\(\);\s*return;/);
  assert.ok(after.indexOf('Model.helperStale(state)') < after.indexOf('writeProc.command ='),
    'the stale check must precede the pkexec start');
  // status carries both flags for the panel's status command
  const panel = src('Panel.qml');
  assert.match(panel, /writeHold: root\.hostWidget \? root\.hostWidget\.writeHold : false,/);
  assert.match(panel, /writeActive: root\.state\.writeActive === true/);
});
