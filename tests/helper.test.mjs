#!/usr/bin/env node
// helper.test.mjs — the privileged helper bounds and serializes its own
// work (v0.5.3).
//
// Marketplace review #16288: BarWidget "clears the write gate when the
// user-owned timeout wrapper exits, but that wrapper cannot reliably
// terminate the helper after elevation. The firmware write can continue
// after the UI reports failure and accepts another action. Enforce the
// deadline and serialization inside the privileged helper."
//
// It is so because pkexec elevates in place: past the password prompt the
// helper is root and a user-owned timeout(1) may not signal it. The fix
// puts both bounds where they hold regardless of what the widget knows:
//
//   DEADLINE    helper/omarchy-armoury-helper runs every write and readback
//               as a child of its own root-owned `timeout -k 1`, exit 5.
//   ONE WRITER  the whole run holds an exclusive flock(2) on a lock file; a
//               second run waits, then reports "in progress", exit 6.
//   THE GATE    armoury.sh reports the lock as writeActive, and the widget
//               keeps its gate shut until a probe sees it released.
//
// The helper is installed root-owned and pkexec is the only way to run it
// for real, so these tests run copies of the real scripts as the plain
// user against a fake /sys under TMPDIR (tests/sandbox.mjs rewrites only
// the location constants; the limits are shortened to 1-4 s). Nothing is
// installed, nothing runs as root, no real hardware file is written.
// Run: node --test tests/helper.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import vm from "node:vm";
import {
  HELPER_CONSTANTS, assertSandboxed, differingLines, hardware, hangOn, helperWith, holdLock, isLive,
  lockIsHeld, processesMentioning, probeCopy, rewrite, root, runHelper, sleep,
} from "./sandbox.mjs";

const require = createRequire(import.meta.url);
const Model = require(path.join(root, "Model.js"));
const Probe = vm.createContext({});
vm.runInContext(readFileSync(path.join(root, "Probe.js"), "utf8").replace(/^\.pragma library\s*$/m, ""), Probe, { filename: "Probe.js" });

const src = (file) => readFileSync(path.join(root, file), "utf8");
const helperSource = src("helper/omarchy-armoury-helper");
const probeSource = src("armoury.sh");
const attrFile = (box, name) => path.join(box.hw.FW_ATTRS, name, "current_value");

// Everything the fake hardware consists of: file -> contents + mode (null
// for a file the scenario removed). A refused or failed write must leave
// all of it exactly as it was.
function snapshot(box) {
  const files = [box.threshold, path.join(box.fan, "pwm1_enable"), ...Object.values(box.curve),
    ...["charge_mode", "dgpu_disable", "gpu_mux_mode"].map((n) => attrFile(box, n))];
  return files.map((f) => {
    try {
      return [f, readFileSync(f, "utf8"), statSync(f).mode & 0o777];
    } catch {
      return [f, null, null];
    }
  });
}
const assertUntouched = (box, before) => assert.deepEqual(snapshot(box), before);

// Block (the test's own event loop included) until the helper holds the
// lock — it does, a few milliseconds in, before its write step starts.
function untilHeld(file) {
  const end = Date.now() + 5000;
  while (!lockIsHeld(file)) {
    if (Date.now() > end) throw new Error(`the helper never took ${file}`);
    sleep(20);
  }
}
function untilFree(file) {
  const end = Date.now() + 12_000;
  while (lockIsHeld(file)) {
    if (Date.now() > end) throw new Error(`${file} is still held`);
    sleep(50);
  }
}
const exitOf = (child) => new Promise((resolve) => child.once("exit", (code, signal) => resolve({ code, signal })));
const startHang = (t, box) => {
  // The run the widget's wrapper could not stop: root, inside its write,
  // blocked on a firmware store that never returns (a pipe with no reader).
  hangOn(box.threshold);
  const child = spawn(box.helper, ["charge-limit", "80"], { stdio: "ignore" });
  t.after(() => { if (isLive(child.pid)) process.kill(child.pid, "SIGKILL"); });
  return child;
};
const nothingLeft = (box) =>
  assert.deepEqual(processesMentioning(box.dir), [], "a process of the run survived");

// --- the shipped file: what it promises, before any run ------------------------
test("the helper ships a bounded write window, a bounded lock wait and one lock path, shared with the probe", () => {
  const limit = (name) => Number(new RegExp(`^${name}=([0-9]+)$`, "m").exec(helperSource)?.[1]);
  const write = limit("WRITE_TIMEOUT_S"), wait = limit("LOCK_WAIT_S");
  assert.ok(Number.isInteger(write) && write >= 1 && write <= 30, `WRITE_TIMEOUT_S=${write}`);
  assert.ok(Number.isInteger(wait) && wait >= write + 2 && wait <= 60, `LOCK_WAIT_S=${wait} (want >= WRITE_TIMEOUT_S + 2)`);
  assert.match(helperSource, /^set -euo pipefail$/m);
  assert.match(helperSource, /^umask 022$/m);
  // The lock: a file under the system lock directory, named after the
  // helper, the same path armoury.sh watches.
  const lock = /^LOCK=(.+)$/m.exec(helperSource)?.[1];
  assert.equal(lock, "/run/lock/omarchy-armoury-helper.lock");
  assert.equal(/^HELPER_LOCK=(.+)$/m.exec(probeSource)?.[1], lock, "armoury.sh watches another lock file");
  // ...and the widget's wrapper outlasts the helper's own worst case.
  const worstMs = (wait + 2 * (write + 1)) * 1000;
  assert.ok(Probe.DEADLINE_MS.write >= worstMs + 30_000,
    `helper worst case ${worstMs} ms against a ${Probe.DEADLINE_MS.write} ms wrapper`);
});

test("the helper takes no override: its constants are literals and no caller text reaches a shell", () => {
  for (const [, name, value] of helperSource.matchAll(/^([A-Z_]+)=(.*)$/gm)) {
    assert.ok(/^\/[^$`]*$/.test(value) || /^\d+$/.test(value), `${name}=${value} is not a literal path or number`);
  }
  // No environment variable, default parameter or lookup decides where a
  // write goes or how long it may take.
  assert.doesNotMatch(helperSource, /\$\{[A-Za-z_]+[:-]|\beval\b|BASH_ENV|^source /m);
  assert.match(helperSource, /^PATH=\/usr\/sbin:\/usr\/bin:\/sbin:\/bin$/m);
  // Exactly one shell is started, with a fixed template: the value and the
  // path travel as argv ($1, $2 inside), never inside the code string.
  assert.equal((helperSource.match(/bash -c /g) || []).length, 1);
  assert.match(helperSource,
    /^  bounded \/bin\/bash -c 'printf "%s" "\$1" > "\$2"' omarchy-armoury-helper "\$2" "\$1"/m);
  // Every verb pins its argument count.
  assert.equal((helperSource.match(/\[ "\$#" -eq 2 \] \|\| die 2/g) || []).length, 5);
  assert.equal((helperSource.match(/\[ "\$#" -eq 4 \] \|\| die 2/g) || []).length, 1);
});

test("one write site, and it runs under the helper's own timeout, with the lock already held", () => {
  // Lines that redirect into something other than stderr / /dev/null.
  const redirecting = helperSource.split("\n")
    .filter((l) => !/^\s*#/.test(l) && !/2>\/dev\/null|>&2/.test(l) && /(^|[\s;|(]|\s\d)>+\s*["'\/]/.test(l));
  assert.deepEqual(redirecting.map((l) => l.trim()), [
    'exec 9>>"$LOCK" || die 7 "cannot open $LOCK"',
    "bounded /bin/bash -c 'printf \"%s\" \"$1\" > \"$2\"' omarchy-armoury-helper \"$2\" \"$1\" || rc=$?",
  ], "the only writes are the lock's own open and the single bounded write step");
  // timeout(1) is invoked nowhere but in `bounded` (its only other use is
  // the -x check), always with -k 1.
  assert.equal((helperSource.match(/"\$TIMEOUT" -/g) || []).length, 1);
  assert.match(helperSource, /^bounded\(\) \{ "\$TIMEOUT" -k 1 "\$WRITE_TIMEOUT_S" "\$@"; \}$/m);
  // Validation, then the lock, then the write: in that order.
  const at = (re) => { const i = helperSource.search(re); assert.ok(i > 0, `missing ${re}`); return i; };
  assert.ok(at(/^verb="\$\{1:-\}"$/m) < at(/^# --- validate everything before anything is touched/m));
  assert.ok(at(/^# --- validate everything before anything is touched/m) < at(/^take_lock$/m));
  assert.ok(at(/^take_lock$/m) < at(/^sys_write "\$target"/m));
  assert.ok(at(/^sys_write "\$target"/m) < at(/^sys_read "\$target"/m));
  // Validation exits before take_lock can run: nothing between the two
  // writes or starts a bounded step.
  assert.doesNotMatch(helperSource.slice(at(/^verb="\$\{1:-\}"$/m), at(/^take_lock$/m)), /^\s*(?:sys_write|bounded|take_lock)\b/m);
});

test("the helper path and the helper contract are one value across every file that names them", () => {
  const installed = "/usr/local/bin/omarchy-armoury-helper";
  const policy = src("helper/org.omarchy.armoury.policy");
  assert.equal(Model.HELPER_PATH, installed);
  assert.match(probeSource, new RegExp(`^HELPER=${installed.replace(/[/]/g, "\\/")}$`, "m"), "armoury.sh looks for the helper elsewhere");
  assert.match(policy, new RegExp(`exec\\.path">${installed.replace(/[/]/g, "\\/")}<`), "the polkit action runs another program");
  assert.match(policy, /exec\.run-as-user">root</);
  assert.match(src("helper/install-helper.sh"), /^install -m 755 -o root -g root omarchy-armoury-helper \/usr\/local\/bin\/omarchy-armoury-helper$/m);
  // The widget hands pkexec that path — never a bare name resolved on PATH.
  const widget = src("BarWidget.qml");
  assert.match(widget, /\["pkexec", Model\.HELPER_PATH, item\.verb\]/);
  assert.doesNotMatch(widget, /"pkexec", "omarchy-armoury-helper"/);
  // The contract the widget demands is the one the shipped helper speaks.
  const contract = Number(/^HELPER_CONTRACT=(\d+)$/m.exec(helperSource)?.[1]);
  assert.equal(contract, Model.HELPER_CONTRACT);
  assert.match(probeSource, /grep -m1 '\^HELPER_CONTRACT=' "\$HELPER"/);
  // ...and the policy file parses.
  const py = spawnSync("/usr/bin/python3", ["-c", "import sys,xml.dom.minidom;xml.dom.minidom.parse(sys.argv[1])",
    path.join(root, "helper/org.omarchy.armoury.policy")], { encoding: "utf8" });
  assert.equal(py.status, 0, `policy XML: ${py.stderr}`);
});

test("the sandboxed copy differs from the shipped helper in its location constants only", (t) => {
  const box = hardware(t);
  const changed = differingLines(box.helperOriginal, readFileSync(box.helper, "utf8"));
  assert.deepEqual(changed.map((c) => /^([A-Z_]+)=/.exec(c.original)[1]), HELPER_CONSTANTS);
  assert.deepEqual(differingLines(box.helperOriginal, box.helperOriginal), []);
  assert.throws(() => rewrite(box.helperOriginal, { NO_SUCH_CONSTANT: "/x" }), /exactly one NO_SUCH_CONSTANT/);
  assert.throws(() => rewrite("A=1\nA=2\n", { A: "3" }), /found 2/);
  // A copy that still names the real hardware or lock is never written.
  const copy = assertSandboxed(rewrite(box.helperOriginal, box.hw), box.dir);
  assert.throws(() => assertSandboxed(`NEW_NODE=/sys/class/power_supply\n${copy}`, box.dir), /NEW_NODE=/);
  assert.throws(() => assertSandboxed(rewrite(box.helperOriginal, { ...box.hw, LOCK: "/run/lock/x.lock" }), box.dir), /LOCK=/);
});

// --- what a run does -----------------------------------------------------------
test("every verb writes its value to the node it maps to, and reads it back", (t) => {
  const box = hardware(t);
  const fan = box.fan;
  const cases = [
    [["charge-mode", "2"], attrFile(box, "charge_mode"), "2"],
    [["charge-limit", "80"], box.threshold, "80"],
    [["charge-limit", "080"], box.threshold, "80"],   // decimal, leading zeros and all
    [["gpu-disable", "1"], attrFile(box, "dgpu_disable"), "1"],
    [["gpu-mux", "1"], attrFile(box, "gpu_mux_mode"), "1"],
    [["fan-mode", "1"], path.join(fan, "pwm1_enable"), "1"],
    [["fan-point", "temp", "3", "55"], box.curve["3temp"], "55"],
    [["fan-point", "pwm", "8", "200"], box.curve["8pwm"], "200"],
    [["fan-point", "pwm", "2", "0100"], box.curve["2pwm"], "100"],
  ];
  for (const [args, file, want] of cases) {
    const r = runHelper(box, args);
    assert.equal(r.status, 0, `${args.join(" ")}: exit ${r.status}: ${r.stderr}`);
    assert.equal(readFileSync(file, "utf8"), want, `${args.join(" ")}: ${file}`);
    assert.equal(r.stdout, want, `${args.join(" ")}: stdout is the value read back`);
    assert.equal(r.stderr, "", `${args.join(" ")}: stderr`);
    assert.equal(lockIsHeld(box.hw.LOCK), false, "the lock is free again");
  }
  // The lock file the run created is one the user's probe can read.
  assert.equal(statSync(box.hw.LOCK).mode & 0o777, 0o644);
});

test("anything outside the whitelist is refused (exit 2) before a file is touched", (t) => {
  const box = hardware(t);
  const before = snapshot(box);
  const refused = [
    [], ["--help"], ["charge-limit 80"], ["reboot"], ["Charge-Limit", "80"],
    ["charge-mode"], ["charge-mode", "3"], ["charge-mode", "-1"], ["charge-mode", "1", "x"],
    ["charge-mode", "1; id"],
    ["charge-limit", "19"], ["charge-limit", "101"], ["charge-limit", "-80"], ["charge-limit", "8 0"],
    ["charge-limit", "80;id"], ["charge-limit", "0x50"], ["charge-limit", "9999999999"],
    ["charge-limit", "00000000080"], ["charge-limit", "80", "x"],
    ["gpu-disable", "2"], ["gpu-disable", "on"], ["gpu-mux", "true"], ["fan-mode", "yes"],
    ["fan-point"], ["fan-point", "temp"], ["fan-point", "rpm", "1", "50"], ["fan-point", "temp", "9", "50"],
    ["fan-point", "temp", "0", "50"], ["fan-point", "temp", "1", "29"], ["fan-point", "temp", "1", "101"],
    ["fan-point", "pwm", "1", "256"], ["fan-point", "pwm", "1", "-1"], ["fan-point", "pwm", "1", "1.5"],
    ["fan-point", "temp", "1", "50", "x"],
  ];
  for (const args of refused) {
    const r = runHelper(box, args);
    assert.equal(r.status, 2, `${JSON.stringify(args)}: exit ${r.status}`);
    assert.equal(r.stdout, "", `${JSON.stringify(args)}: stdout`);
    assert.match(r.stderr, /^omarchy-armoury-helper: /, `${JSON.stringify(args)}: stderr`);
    assert.doesNotMatch(r.stderr, /rm -rf|; ?id|--help/, "the refused text is echoed back");
  }
  assertUntouched(box, before);
  assert.equal(lockIsHeld(box.hw.LOCK), false);
});

test("a control this machine lacks is refused as such (exit 3) before anything is written", (t) => {
  // The panel hides what the probe did not find; this is the race (or the
  // bug) behind that. A verdict — the helper stopped — never a write.
  const box = hardware(t, { build: (b, k) => {
    k.remove(path.join(b.hw.FW_ATTRS, "gpu_mux_mode"));
    k.remove(path.join(b.hw.POWER_SUPPLY, "BAT1"));
    k.remove(path.join(b.fan, "name"));
  } });
  const before = snapshot(box);
  const wants = {
    "gpu-mux 1": /does not expose gpu_mux_mode/,
    "charge-limit 80": /no battery charge threshold/,
    "fan-mode 1": /no asus fan control/,
    "fan-point temp 1 40": /does not expose a fan curve/,
  };
  for (const [name, re] of Object.entries(wants)) {
    const r = runHelper(box, name.split(" "));
    assert.equal(r.status, 3, `${name}: exit ${r.status}`);
    assert.equal(r.stdout, "", `${name}: stdout`);
    assert.match(r.stderr, re, `${name}: stderr`);
  }
  assertUntouched(box, before);
  assert.equal(lockIsHeld(box.hw.LOCK), false);
});

test("a node the kernel refuses to write says so (exit 4), and leaves nothing behind", (t) => {
  const box = hardware(t, { build: (b, k) => k.chmod(b.threshold, "444") });
  const before = snapshot(box);
  const r = runHelper(box, ["charge-limit", "80"]);
  assert.equal(r.status, 4, `exit ${r.status}: ${r.stderr}`);
  assert.match(r.stderr, /writing charge-limit failed \(exit 1\)/);
  assert.equal(r.stdout, "");
  assertUntouched(box, before);
  assert.equal(lockIsHeld(box.hw.LOCK), false);
  nothingLeft(box);
});

test("a write that never returns is stopped at the helper's own deadline: exit 5, lock released", (t) => {
  const box = hardware(t, { build: (b, k) => k.hangOn(b.threshold) }); // WRITE_TIMEOUT_S = 1
  const t0 = Date.now();
  const r = runHelper(box, ["charge-limit", "80"]);
  const ms = Date.now() - t0;
  assert.equal(r.status, 5, `exit ${r.status}: ${r.stderr}`);
  assert.match(r.stderr, /writing charge-limit hit the 1 s deadline and was stopped/);
  assert.equal(r.stdout, "", "nothing was read back from a write that never completed");
  assert.ok(ms >= 900 && ms < 6000, `a 1 s deadline + 1 s grace, the run took ${ms} ms`);
  assert.equal(lockIsHeld(box.hw.LOCK), false, "a stopped run must not keep the lock");
  nothingLeft(box);
});

test("one writer: a second helper waits for a run that ends at its deadline, then writes", async (t) => {
  const box = hardware(t, { limits: { WRITE_TIMEOUT_S: "2", LOCK_WAIT_S: "6" } });
  const first = startHang(t, box);
  const firstExit = exitOf(first);
  untilHeld(box.hw.LOCK);
  const t0 = Date.now();
  const r = runHelper(box, ["gpu-disable", "1"]);
  const ms = Date.now() - t0;
  assert.equal(r.status, 0, `exit ${r.status}: ${r.stderr}`);
  assert.ok(ms >= 1500 && ms < 9000, `the second run waited for the first (${ms} ms)`);
  assert.equal(readFileSync(attrFile(box, "dgpu_disable"), "utf8"), "1", "the second write landed");
  assert.deepEqual(await firstExit, { code: 5, signal: null });
  assert.equal(lockIsHeld(box.hw.LOCK), false);
  nothingLeft(box);
});

test("one writer: while the first is inside its write the second is refused (exit 6) and writes nothing", async (t) => {
  const box = hardware(t, { limits: { WRITE_TIMEOUT_S: "4", LOCK_WAIT_S: "1" } });
  const first = startHang(t, box);
  const firstExit = exitOf(first);
  untilHeld(box.hw.LOCK);
  const t0 = Date.now();
  const r = runHelper(box, ["gpu-disable", "1"]);
  const ms = Date.now() - t0;
  assert.equal(r.status, 6, `exit ${r.status}: ${r.stderr}`);
  assert.match(r.stderr, /another write is in progress/);
  assert.ok(ms >= 900 && ms < 5000, `LOCK_WAIT_S = 1 s, the refusal took ${ms} ms`);
  assert.equal(readFileSync(attrFile(box, "dgpu_disable"), "utf8"), "0\n", "two privileged writes overlapped");
  // The first run was still alive and still inside its write when the
  // second gave up — the reviewer's case exactly.
  assert.ok(isLive(first.pid), "the first run had already ended");
  assert.equal(lockIsHeld(box.hw.LOCK), true);
  assert.deepEqual(await firstExit, { code: 5, signal: null });
  assert.equal(lockIsHeld(box.hw.LOCK), false);
});

test("the lock outlives the helper: a run killed outright keeps it until its write step is gone", async (t) => {
  // What the widget's wrapper cannot do to the root helper, done here by the
  // test's own user: SIGKILL to the helper itself. Its step carries on (fd 9
  // inherited) and keeps the lock, so nothing else gets in before it ends.
  const box = hardware(t, { limits: { WRITE_TIMEOUT_S: "2" } });
  const first = startHang(t, box);
  const firstExit = exitOf(first);
  untilHeld(box.hw.LOCK);
  first.kill("SIGKILL");
  assert.deepEqual(await firstExit, { code: null, signal: "SIGKILL" });
  assert.equal(lockIsHeld(box.hw.LOCK), true, "the lock died with the helper while its step still runs");
  untilFree(box.hw.LOCK); // the step's own deadline, from a timeout(1) the helper left behind
  const r = runHelper(box, ["gpu-disable", "1"]);
  assert.equal(r.status, 0, `exit ${r.status}: ${r.stderr}`);
  nothingLeft(box);
});

test("a lock that cannot be taken safely fails closed (exit 7): nothing is written", (t) => {
  const box = hardware(t);
  const before = snapshot(box);
  // A lock directory that is not there.
  const noDir = helperWith(box, "LOCK", path.join(box.dir, "no-such-dir", "helper.lock"));
  let r = runHelper({ ...box, helper: noDir }, ["gpu-disable", "1"]);
  assert.equal(r.status, 7, `exit ${r.status}: ${r.stderr}`);
  assert.match(r.stderr, /lock directory .* does not exist/);
  // A lock path whose parent is a regular file.
  const parentIsFile = helperWith(box, "LOCK", path.join(box.threshold, "helper.lock"));
  r = runHelper({ ...box, helper: parentIsFile }, ["gpu-disable", "1"]);
  assert.equal(r.status, 7, `exit ${r.status}: ${r.stderr}`);
  // A planted symlink: in a world-writable lock directory it must not be
  // usable to aim this root process's open at another file.
  const planted = path.join(box.dir, "planted.lock");
  symlinkSync(box.threshold, planted);
  r = runHelper({ ...box, helper: helperWith(box, "LOCK", planted) }, ["gpu-disable", "1"]);
  assert.equal(r.status, 7, `exit ${r.status}: ${r.stderr}`);
  assert.match(r.stderr, /symlink/);
  // flock(1) or timeout(1) missing (a path inside the sandbox that is not there).
  const gone = (name) => path.join(box.dir, `no-such-${name}`);
  r = runHelper({ ...box, helper: helperWith(box, "FLOCK", gone("flock")) }, ["gpu-disable", "1"]);
  assert.equal(r.status, 7, `exit ${r.status}: ${r.stderr}`);
  assert.match(r.stderr, /flock\(1\) or timeout\(1\) is missing/);
  r = runHelper({ ...box, helper: helperWith(box, "TIMEOUT", gone("timeout")) }, ["gpu-disable", "1"]);
  assert.equal(r.status, 7, `exit ${r.status}: ${r.stderr}`);
  assertUntouched(box, before);
  assert.equal(lockIsHeld(box.hw.LOCK), false);
});

// A world-writable lock directory can hold more than a symlink where the lock
// goes. Anything that is not a regular file is refused before it is opened.
test("a directory where the lock goes is refused (exit 7): nothing is written", (t) => {
  const dir = hardware(t, { build: (b, { mkdir }) => mkdir(b.hw.LOCK) });
  const before = snapshot(dir);
  const r = runHelper(dir, ["gpu-disable", "1"], { timeout: 4000 });
  assert.equal(r.status, 7, `exit ${r.status} (${r.signal}): ${r.stderr}`);
  assert.match(r.stderr, /cannot open .*|not a regular file/);
  assertUntouched(dir, before);
});

test("a FIFO where the lock goes is refused (exit 7), not waited on — by the helper and by the probe", (t) => {
  // Opening a FIFO for writing waits for a reader that never comes — a root
  // process parked before its own deadline machinery, with no lock even
  // taken — so it is refused before it is opened.
  const fifo = hardware(t, { build: (b, { write, hangOn }) => { write(b.hw.LOCK, ""); hangOn(b.hw.LOCK); } });
  const before = snapshot(fifo);
  const r = runHelper(fifo, ["gpu-disable", "1"], { timeout: 4000 });
  assert.equal(r.status, 7, `helper: exit ${r.status} (${r.signal}): ${r.stderr}`);
  assert.match(r.stderr, /not a regular file/);
  assertUntouched(fifo, before);
  nothingLeft(fifo);
  // The probe asks the same question of the same path (it opens the lock to
  // read), and must not wait either.
  const probe = probeCopy(fifo);
  const p = spawnSync("/bin/bash", [probe.copy], { encoding: "utf8", timeout: 4000 });
  assert.equal(p.status, 0, `armoury.sh on a FIFO lock: exit ${p.status} (${p.signal})`);
  assert.equal(JSON.parse(p.stdout).writeActive, "0");
  // And both scripts keep that check in front of their open.
  assert.match(helperSource, /^  \[ -e "\$LOCK" \] && \[ ! -f "\$LOCK" \] && die 7 /m);
  assert.ok(probeSource.indexOf('[ -f "$HELPER_LOCK" ]') >= 0
    && probeSource.indexOf('[ -f "$HELPER_LOCK" ]') < probeSource.indexOf('exec 9<"$HELPER_LOCK"'),
    "armoury.sh opens the lock without checking it is a regular file");
});

// --- what the probe tells the widget -------------------------------------------
test("armoury.sh reports a write in flight from the helper's lock, and the helper's contract", async (t) => {
  const box = hardware(t);
  const probe = probeCopy(box);
  let r = probe.run();
  assert.equal(r.status, 0, `armoury.sh: exit ${r.status}: ${r.stderr}`);
  assert.equal(r.json.helper, "1", "the helper is found at its installed path, not on PATH");
  assert.equal(r.json.helperContract, "2");
  assert.equal(r.json.writeActive, "0", "nothing is running");
  const release = holdLock(box.hw.LOCK);
  r = probe.run();
  assert.equal(r.status, 0);
  assert.equal(r.json.writeActive, "1", "an exclusive lock on the helper's file is a write in flight");
  await release();
  untilFree(box.hw.LOCK);
  assert.equal(probe.run().json.writeActive, "0");

  // The same probe against helpers the widget must not write through.
  const one = path.join(box.dir, "helper-contract-1");
  writeFileSync(one, rewrite(box.helperOriginal, { HELPER_CONTRACT: "1" }), { mode: 0o755 });
  assert.equal(probeCopy(box, one).run().json.helperContract, "1");
  const none = path.join(box.dir, "helper-contract-0");
  writeFileSync(none, box.helperOriginal.replace(/^HELPER_CONTRACT=.*\n/m, ""), { mode: 0o755 });
  assert.equal(probeCopy(box, none).run().json.helperContract, "0", "a pre-0.5.3 helper");
  // No helper at all, and the probe copy differs from the original in its two constants only.
  const absent = probeCopy(box, "/nonexistent/omarchy-armoury-helper");
  assert.equal(absent.run().json.helper, "0");
  assert.deepEqual(differingLines(absent.original, readFileSync(absent.copy, "utf8")).map((c) => /^([A-Z_]+)=/.exec(c.original)[1]),
    ["HELPER", "HELPER_LOCK"]);
});

test("the real probe, unmodified, reports no write in flight on this machine", () => {
  const r = spawnSync("/bin/bash", [path.join(root, "armoury.sh")], { encoding: "utf8", timeout: 10_000 });
  assert.equal(r.status, 0, `armoury.sh: exit ${r.status}`);
  const line = r.stdout.trim();
  assert.equal(line.split("\n").length, 1);
  const s = Model.parseProbe(line);
  assert.equal(s.ok, true);
  assert.equal(s.writeActive, false);
  // Not asserted: s.helper — the helper is installed on some machines, not others.
  assert.equal(["0", "1"].includes(JSON.parse(line).helper), true);
});
