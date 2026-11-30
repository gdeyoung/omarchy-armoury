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
