#!/usr/bin/env node
// deadline.test.mjs — every probe run has a hard deadline (v0.5.1).
//
// Marketplace review (#16029, on omarchy-sysmon v0.6.0) blocked a plugin
// whose "recurring probe processes have no hard deadline, output cap, or
// timeout cleanup. A stalled local helper leaves that probe permanently
// running; the refresh guards then prevent recovery." The same shape was
// here: armoury.sh ran bare behind a `probe.running` guard, and the pkexec
// write queue sat on `writeBusy`, which only a dying process could clear.
// These tests pin the fix:
//   1. the widget starts no one-shot command without timeout(1) in front of it,
//   2. a stalled helper is TERM'd at its deadline and KILL'd a second later,
//      together with every descendant it spawned,
//   3. a run that hit its deadline never looks like a success (non-zero exit)
//      and its partial output is rejected by the parse guard,
//   4. the real probe finishes far inside its deadline,
//   5. the busy guards re-arm after a killed run.
// armoury.sh needs no producer cap: one JSON line of fixed /sys fields, the
// only list being the firmware's own attribute directory.
// Run: node --test tests/deadline.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { createRequire } from "node:module";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const TIMEOUT = "/usr/bin/timeout";
const require = createRequire(import.meta.url);
const Model = require(path.join(root, "Model.js"));
const qmlFiles = readdirSync(root).filter((f) => f.endsWith(".qml")).sort();

// Probe.js is a QML JS library (`.pragma library`), not an ES module: evaluate
// it the way the QML engine does — one shared, stateless scope.
const Probe = vm.createContext({});
vm.runInContext(
  readFileSync(path.join(root, "Probe.js"), "utf8").replace(/^\.pragma library\s*$/m, ""),
  Probe, { filename: "Probe.js" });

// Probe.js is evaluated in its own realm, so its arrays carry another
// Array.prototype; copy them into this one before a strict deepEqual.
const argv = (a) => [...a];
const run = (argv_, timeout = 20_000) =>
  spawnSync(argv_[0], argv_.slice(1), { encoding: "utf8", timeout });

const withScript = (source, fn) => {
  const dir = mkdtempSync(path.join(tmpdir(), "armoury-deadline-"));
  const file = path.join(dir, "probe.sh");
  writeFileSync(file, source);
  try {
    return fn(file);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

// --- the command the widget starts ---------------------------------------------
test("Probe.wrap: timeout(1) with --kill-after goes in front of the argv", () => {
  assert.deepEqual(argv(Probe.wrap(3000, ["/bin/bash", "/p/armoury.sh"])),
    [TIMEOUT, "-k", "1", "3", "/bin/bash", "/p/armoury.sh"]);
  // whole seconds, rounded up: a 2.5 s deadline must not shorten to 2
  assert.deepEqual(argv(Probe.wrap(2500, ["pkexec", Model.HELPER_PATH, "charge-limit", "80"])),
    [TIMEOUT, "-k", "1", "3", "pkexec", "/usr/local/bin/omarchy-armoury-helper", "charge-limit", "80"]);
});

test("Probe.script: /bin/bash, the script path, then the probe's own arguments", () => {
  assert.deepEqual(argv(Probe.script(3000, "/p/armoury.sh")),
    [TIMEOUT, "-k", "1", "3", "/bin/bash", "/p/armoury.sh"]);
});

test("deadlines: whole seconds, at least 2 s; the interactive write far longer", () => {
  for (const [which, ms] of Object.entries(Probe.DEADLINE_MS)) {
    assert.ok(Number.isInteger(ms) && ms % 1000 === 0, `${which}: ${ms} is not whole seconds`);
    assert.ok(ms >= 2000, `${which}: ${ms} ms is under the 2 s floor`);
  }
  // pkexec shows a password prompt: a short deadline would cut the user off
  // mid-typing, and a stalled prompt is the one way `writeBusy` stuck.
  assert.ok(Probe.DEADLINE_MS.write >= 60_000, "the polkit write needs a deadline that leaves time to answer the prompt");
});

// --- the deadline itself --------------------------------------------------------
test("a stalled probe is terminated at its deadline, with every descendant, and reports failure", () => {
  const marker = `armoury-deadline-test-${process.pid}`;
  withScript(
    `#!/bin/bash
# a helper that hangs, with a child of its own hanging alongside
exec -a ${marker} /usr/bin/sleep 30 &
wait
`, (file) => {
    const t0 = Date.now();
    const r = run(Probe.script(1000, file));
    const ms = Date.now() - t0;
    assert.equal(r.status, 124, `exit ${r.status} signal ${r.signal}: a stalled run must not look like a success`);
    assert.ok(ms >= 900 && ms < 5000, `deadline 1 s + 1 s grace, the run took ${ms} ms`);
    // The TERM lands on the whole process group. Allow a moment for the reap.
    let left = "";
    for (let i = 0; i < 20; i++) {
      left = spawnSync("/usr/bin/pgrep", ["-f", marker], { encoding: "utf8" }).stdout.trim();
      if (left === "") break;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
    }
    assert.equal(left, "", `a descendant of the stalled probe survived: pid(s) ${left}`);
  });
});

test("a healthy probe passes through untouched: same output, exit 0", () => {
  withScript(`#!/bin/bash\necho '{"ok":1}'\n`, (file) => {
    const r = run(Probe.script(3000, file));
    assert.equal(r.status, 0, `exit ${r.status} signal ${r.signal}`);
    assert.equal(r.stdout, `{"ok":1}\n`);
    assert.equal(r.stderr, "");
  });
});

test("a run killed at its deadline leaves partial output, which the widget's parse guard rejects", () => {
  withScript(
    `#!/bin/bash
# half a line, then a hang
printf '{"attrs":[{'
exec -a armoury-deadline-partial-${process.pid} /usr/bin/sleep 30
`, (file) => {
    const r = run(Probe.script(1000, file));
    assert.equal(r.status, 124, `exit ${r.status} signal ${r.signal}`);
    assert.equal(r.stdout, '{"attrs":[{', "the partial output reaches the collector, as it does live");
    assert.equal(Model.parseProbe(r.stdout).ok, false, "the parse guard must reject it, keeping the previous sample");
  });
});

test("the real probe finishes well inside its deadline, started the way the widget starts it", () => {
  const deadlineMs = Probe.DEADLINE_MS.probe;
  assert.ok(Number.isInteger(deadlineMs) && deadlineMs > 0, "armoury.sh: no deadline");
  const t0 = Date.now();
  const r = run(Probe.script(deadlineMs, path.join(root, "armoury.sh")));
  const ms = Date.now() - t0;
  assert.equal(r.status, 0, `armoury.sh: exit ${r.status} signal ${r.signal}`);
  assert.equal(r.stdout.trim().split("\n").length, 1, "armoury.sh: one JSON line");
  assert.doesNotThrow(() => JSON.parse(r.stdout), "armoury.sh: JSON");
  assert.equal(Model.parseProbe(r.stdout).ok, true, "armoury.sh: Model.parseProbe rejects the output");
  assert.ok(ms * 5 < deadlineMs, `armoury.sh: ${ms} ms against a ${deadlineMs} ms deadline (want >= 5x headroom)`);
});

// --- the widget side -----------------------------------------------------------
test("no QML file starts a one-shot Process command without the deadline wrapper", () => {
  const widget = readFileSync(path.join(root, "BarWidget.qml"), "utf8");
  // plain `import`, the form every stock plugin uses; Qt 6.12 rejects `.import`
  assert.match(widget, /^import "Probe\.js" as Probe$/m);
  const bare = [];
  for (const f of qmlFiles) {
    readFileSync(path.join(root, f), "utf8").split("\n").forEach((line, i) => {
      if (!/\bcommand\s*[:=]/.test(line)) return;
      if (/\/\/\s*(?:long-lived|unwrapped):/.test(line)) return; // an explicit, justified exception
      if (/^\s*(?:command\s*:|\w+\.command\s*=)\s*Probe\.(?:wrap|script)\(/.test(line)) return;
      bare.push(`${f}:${i + 1}: ${line.trim()}`);
    });
  }
  assert.deepEqual(bare, [], "build every Process command through Probe.js; bare:\n  " + bare.join("\n  "));
});

test("both processes go through Probe with their own deadline", () => {
  const widget = readFileSync(path.join(root, "BarWidget.qml"), "utf8");
  assert.match(widget, /command: Probe\.script\(Probe\.DEADLINE_MS\.probe, root\.scriptPath\)/);
  assert.match(widget, /writeProc\.command = Probe\.wrap\(Probe\.DEADLINE_MS\.write, cmd\)/);
});

test("every Process records its exit code, and the busy guards re-arm after a killed run", () => {
  const widget = readFileSync(path.join(root, "BarWidget.qml"), "utf8");
  // formal parameter form: the implicit `exitCode` injection is deprecated
  const procs = (widget.match(/\bProcess\s*\{/g) || []).length;
  const exited = (widget.match(/onExited: function \(/g) || []).length;
  assert.ok(procs >= 2, "expected the probe and the write Process");
  assert.equal(exited, procs, "every Process has an onExited handler");
  assert.doesNotMatch(widget, /onExited:\s*\{/, "onExited must declare its parameter: onExited: function (code)");

  assert.match(widget, /onExited: function \(code\) \{ root\.noteProbeExit\("probe", code\) \}/);
  // `running` clears on process death, so a killed probe re-arms by itself.
  assert.match(widget, /onTriggered: if \(!probe\.running\) probe\.running = true/);
  assert.match(widget, /if \(!probe\.running\)\s*probe\.running = true/);

  // The write queue: writeBusy goes up before the run and must come down on
  // any exit, a deadline kill included.
  const write = widget.slice(widget.indexOf("id: writeProc"), widget.indexOf("id: writeProc") + 900);
  assert.match(write, /root\.noteProbeExit\("write", exitCode\)/);
  assert.match(write, /root\.writeBusy = false/);
  assert.match(write, /root\.writeQueue = \[\]/);
  // a write killed at its limit says so, both ways timeout(1) reports it —
  // decoded in Model.writeFault (124 and 137 asserted in armoury-model)
  assert.match(write, /Model\.writeFault\(exitCode,/);
  assert.match(Model.writeFault(124, true, "30 s"), /timed out/);
  assert.match(Model.writeFault(137, true, "30 s"), /timed out/);
});

test("status reports the probe lifecycle", () => {
  const widget = readFileSync(path.join(root, "BarWidget.qml"), "utf8");
  const panel = readFileSync(path.join(root, "Panel.qml"), "utf8");
  assert.match(widget, /property int probeExit: -1/);
  assert.match(widget, /property int writeExit: -1/);
  assert.match(widget, /property int probeFailures: 0/);
  assert.match(widget, /property int probeDeadlines: 0/);
  assert.match(panel, /^import "Probe\.js" as Probe$/m);
  const at = panel.indexOf("probe: {");
  assert.ok(at > 0, "Panel.statusJson: no probe block");
  const block = panel.slice(at, panel.indexOf("}", at));
  assert.match(block, /probeExit:/);
  assert.match(block, /writeExit:/);
  assert.match(block, /failures:/);
  assert.match(block, /deadlines:/);
  assert.match(block, /deadlineMs: Probe\.DEADLINE_MS/);
});
