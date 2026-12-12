// tests/sandbox.mjs — run the privileged helper and the probe against temp
// files, as the unprivileged user.
//
// Neither script takes a path override on purpose: an installed root helper
// must not be steerable by argv or environment, so a test copies the script
// and rewrites exactly its location constants (the lines each script's
// header marks as rewritten by tests). The copy is then the real logic with
// the hardware pointing at a fake tree under TMPDIR. Nothing here is
// installed, nothing runs as root, no real /sys file is written.
import { spawn, spawnSync } from "node:child_process";
import {
  chmodSync, mkdirSync, mkdtempSync, readFileSync,
  rmSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
let probeCopies = 0;
let helperVariants = 0;

// The lines of each script a test may point somewhere else.
export const HELPER_CONSTANTS = [
  "FW_ATTRS", "POWER_SUPPLY", "HWMON", "LOCK", "WRITE_TIMEOUT_S", "LOCK_WAIT_S",
];
export const PROBE_CONSTANTS = ["HELPER", "HELPER_LOCK"];

// Copy `source`, replacing each `NAME=...` line named in `values` with the
// given value. Every name must match exactly once, so a constant that was
// renamed, removed or duplicated fails here instead of silently leaving the
// copy pointed at the real hardware.
export function rewrite(source, values) {
  const seen = Object.fromEntries(Object.keys(values).map((k) => [k, 0]));
  const out = source.split("\n").map((line) => {
    const m = /^([A-Z_]+)=(.*)$/.exec(line);
    if (!m || !(m[1] in values)) return line;
    seen[m[1]] += 1;
    return `${m[1]}=${values[m[1]]}`;
  });
  for (const [name, n] of Object.entries(seen)) {
    if (n !== 1) throw new Error(`expected exactly one ${name}= line, found ${n}`);
  }
  return out.join("\n");
}

// The lines that differ between an original and its sandbox copy — the
// rewritten constants and nothing else.
export function differingLines(original, copy) {
  const a = original.split("\n"), b = copy.split("\n");
  if (a.length !== b.length) return [{ line: 0, original: "<file length>", copy: `${a.length} vs ${b.length} lines` }];
  return a.flatMap((text, i) => (text === b[i] ? [] : [{ line: i + 1, original: text, copy: b[i] }]));
}

export const sleep = (ms) =>
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

// flock(1) from the user's side, the way armoury.sh asks: 0 = free,
// 1 = an exclusive lock is held (a write is in flight).
export function lockIsHeld(file) {
  return spawnSync("/usr/bin/flock", ["-n", "-s", file, "/usr/bin/true"]).status === 1;
}

// Hold a lock file from the test, in one process that owns the lock and
// nothing else (-o: the child does not inherit the lock), until killed.
export function holdLock(file) {
  const child = spawn("/usr/bin/flock", ["-o", file, "/usr/bin/sleep", "60"], { stdio: "ignore" });
  const until = Date.now() + 5000;
  while (!lockIsHeld(file)) {
    if (Date.now() > until) throw new Error(`flock never took ${file}`);
    sleep(20);
  }
  return () => new Promise((resolve) => { child.once("exit", resolve); child.kill("SIGKILL"); });
}

// A process that has exited but not been reaped is a zombie: gone for every
// purpose here (it holds no lock, it runs nothing).
export function isLive(pid) {
  try {
    return readFileSync(`/proc/${pid}/stat`, "utf8").split(") ")[1][0] !== "Z";
  } catch {
    return false;
  }
}

// Processes whose command line mentions `text` — by argv, never by a
// `pgrep -f` the invoking shell could match.
export function processesMentioning(text) {
  return spawnSync("ps", ["-eo", "pid,args"], { encoding: "utf8" })
    .stdout.split("\n").filter((l) => l.includes(text));
}

// A copy is only safe to run when every path constant in it points into
// the sandbox or at a system tool. Called on every copy before it is
// written, so a location constant added to the helper and not listed in
// HELPER_CONSTANTS fails here instead of leaving a copy aimed at the real
// /sys or the real lock.
export function assertSandboxed(copy, dir) {
  for (const [, name, value] of copy.matchAll(/^([A-Z_]+)=(.*)$/gm)) {
    const ok = value.startsWith(dir + path.sep) || /^\/(usr\/)?(s?bin)\/[a-z]+$/.test(value)
      || value === "/usr/sbin:/usr/bin:/sbin:/bin" || /^\d+$/.test(value);
    if (!ok) throw new Error(`${name}=${value} does not point into the sandbox`);
  }
  return copy;
}

function write(file, text, mode) {
  writeFileSync(file, text);
  if (mode !== undefined) chmodSync(file, mode);
}

// A named pipe where a sysfs file would be: opening it for writing blocks
// until a reader appears, so the helper's write step hangs exactly like a
// firmware store that never returns.
export function hangOn(file) {
  rmSync(file);
  const r = spawnSync("/usr/bin/mkfifo", ["-m", "644", file]);
  if (r.status !== 0) throw new Error(`mkfifo ${file}: ${r.stderr}`);
}

function chmod(file, mode) {
  const r = spawnSync("/usr/bin/chmod", [mode, file]);
  if (r.status !== 0) throw new Error(`chmod ${mode} ${file}: ${r.stderr}`);
}

// A fake ASUS control surface: three firmware attributes, one battery, one
// "asus" hwmon with the fan-curve files — plus a copy of the helper pointed
// at it. `t` is the node test context (the tree goes with it); `build`
// adds or changes hardware (a read-only node, a missing battery, a pipe
// that hangs); `limits` overrides the two fast test limits.
export function hardware(t, { build, limits = {} } = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), "armoury-sandbox-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  // The six lines of the helper that are rewritten; everything else the
  // function returns is a handle for the test, not a constant of the script.
  const hw = {
    FW_ATTRS: path.join(dir, "fw"),
    POWER_SUPPLY: path.join(dir, "power"),
    HWMON: path.join(dir, "hwmon"),
    LOCK: path.join(dir, "run", "omarchy-armoury-helper.lock"),
    WRITE_TIMEOUT_S: "1",
    LOCK_WAIT_S: "1",
    ...limits,
  };
  const box = { dir, hw, threshold: "", fan: "", curve: {} };
  // /run/lock's stand-in: the helper creates the lock file, not its directory.
  mkdirSync(path.dirname(hw.LOCK), { recursive: true });
  const fwAttr = (name, current) => {
    mkdirSync(path.join(hw.FW_ATTRS, name), { recursive: true });
    write(path.join(hw.FW_ATTRS, name, "current_value"), `${current}\n`, 0o644);
    write(path.join(hw.FW_ATTRS, name, "possible_values"), "0;1;2\n");
  };
  fwAttr("charge_mode", "0");
  fwAttr("dgpu_disable", "0");
  fwAttr("gpu_mux_mode", "0");
  mkdirSync(path.join(hw.POWER_SUPPLY, "BAT1"), { recursive: true });
  box.threshold = path.join(hw.POWER_SUPPLY, "BAT1", "charge_control_end_threshold");
  write(box.threshold, "100\n", 0o644);
  const fan = path.join(hw.HWMON, "hwmon5");
  box.fan = fan;
  mkdirSync(fan, { recursive: true });
  write(path.join(fan, "name"), "asus\n");
  write(path.join(fan, "pwm1_enable"), "0\n", 0o644);
  for (const kind of ["temp", "pwm"]) {
    for (let i = 1; i <= 8; i++) {
      const f = path.join(fan, `pwm1_auto_point${i}_${kind}`);
      box.curve[`${i}${kind}`] = f;
      write(f, `${kind === "temp" ? 30 + i * 8 : i * 30}\n`, 0o644);
    }
  }
  if (build) build(box, {
    write,
    mkdir: (d) => mkdirSync(d, { recursive: true }),
    chmod,
    hangOn,
    remove: (f) => rmSync(f, { force: true, recursive: true }),
  });

  box.helperOriginal = readFileSync(path.join(root, "helper", "omarchy-armoury-helper"), "utf8");
  box.helper = path.join(dir, "omarchy-armoury-helper");
  write(box.helper, assertSandboxed(rewrite(box.helperOriginal, hw), dir), 0o755);
  return box;
}

// Run the sandboxed helper copy.
export function runHelper(sandbox, args, opts = {}) {
  return spawnSync(sandbox.helper, args, { encoding: "utf8", timeout: 20_000, ...opts });
}

// Another copy of the helper with one more constant replaced (a lock path
// that cannot exist, a symlink where the lock should be, a missing tool).
// Built on the sandbox's constants, so the copy stays aimed at the fake tree.
export function helperWith(sandbox, constant, value) {
  const file = path.join(sandbox.dir, `helper-${constant}-${++helperVariants}`);
  write(file, assertSandboxed(rewrite(sandbox.helperOriginal, { ...sandbox.hw, [constant]: value }), sandbox.dir), 0o755);
  return file;
}

// A copy of armoury.sh whose helper path and lock path point into the
// sandbox (`helper` defaults to the sandboxed helper copy). It still READS
// the real /sys (that is its job, and it is read-only); the copy writes
// nothing anywhere.
export function probeCopy(sandbox, helper = sandbox.helper) {
  const original = readFileSync(path.join(root, "armoury.sh"), "utf8");
  const copy = path.join(sandbox.dir, `armoury-probe-${++probeCopies}.sh`);
  writeFileSync(copy, rewrite(original, { HELPER: helper, HELPER_LOCK: sandbox.hw.LOCK }));
  return {
    copy,
    original,
    run: () => {
      const r = spawnSync("/bin/bash", [copy], { encoding: "utf8" });
      return { status: r.status, stderr: r.stderr, json: r.stdout.trim().split("\n").length === 1 ? JSON.parse(r.stdout) : null };
    },
  };
}
