// Model.js — pure parse/format logic for gdeyoung.armoury.
// No Qt imports: loads from QML (import "Model.js" as Model) and node (require) for tests.
// Charge-care decode facts live in the kit: system/armoury-charge-test.log.

// Where install-helper.sh puts the polkit helper — the one path the widget
// hands to pkexec, armoury.sh tests for and the polkit action names. Never a
// bare name resolved through PATH: the guarantees of v0.5.3 (the helper's
// own deadline and one-writer lock) live in the installed file, and a
// different binary found first on PATH would have neither.
var HELPER_PATH = "/usr/local/bin/omarchy-armoury-helper";

// The helper contract this widget is built for — the HELPER_CONTRACT= line
// of the installed file, read by armoury.sh into state.helperContract.
// 2 = the helper bounds and serializes its own work (v0.5.3). `omarchy
// plugin add` never reinstalls the helper, so an upgraded plugin can be
// running beside a v0.5.2 helper that has neither; writes are refused with
// the reason rather than made without the guarantee.
var HELPER_CONTRACT = 2;

// Charge-care mode labels. asus-armoury exposes charge_mode as 0;1;2 on this
// board; the ASUS triad is Standard / Balanced / Maximum Lifespan and the
// decode test (kit system/armoury-charge-test.sh) pins which integer is
// which via the charge_control_end_threshold readback.
var CHARGE_MODES = [
  { value: 0, key: "standard", label: "Standard", hint: "charges to 100%" },
  { value: 1, key: "balanced", label: "Balanced", hint: "limits charge, best mix" },
  { value: 2, key: "lifespan", label: "Maximum lifespan", hint: "lowest charge, best battery health" }
];

// GPU modes (G-Helper semantics on the asus-armoury attributes):
//   dgpu_disable: 0 = dGPU enabled, 1 = dGPU disabled (Integrated/"Eco")
//   gpu_mux_mode: 0 = hybrid display path, 1 = dGPU drives the panel (Ultimate)
// Both apply at next reboot. Which attrs exist varies per model.
var GPU_MODES = [
  { key: "hybrid", label: "Hybrid", needsDgpu: false, needsMux: false,
    writes: [ { verb: "gpu-disable", value: 0 } ],
    hint: "iGPU + dGPU on demand" },
  { key: "integrated", label: "Integrated", needsDgpu: true, needsMux: false,
    writes: [ { verb: "gpu-disable", value: 1 } ],
    hint: "dGPU off, best battery" },
  { key: "ultimate", label: "Ultimate", needsDgpu: false, needsMux: true,
    writes: [ { verb: "gpu-mux", value: 1 } ],
    hint: "dGPU drives the display" }
];

function gpuCapability(state) {
  var dg = state && state.attrs ? state.attrs["dgpu_disable"] : null;
  var mux = state && state.attrs ? state.attrs["gpu_mux_mode"] : null;
  return { dgpu: !!dg, mux: !!mux, switchable: !!dg || !!mux };
}

function gpuOptions(state) {
  var cap = gpuCapability(state);
  if (!cap.switchable) return [];
  var out = [];
  for (var i = 0; i < GPU_MODES.length; i++) {
    var m = GPU_MODES[i];
    if (m.needsDgpu && !cap.dgpu) continue;
    if (m.needsMux && !cap.mux) continue;
    out.push(m);
  }
  return out;
}

function gpuMode(state) {
  var cap = gpuCapability(state);
  if (!cap.switchable) return null;
  var mux = state.attrs["gpu_mux_mode"];
  var dg = state.attrs["dgpu_disable"];
  if (cap.mux && mux && mux.current === "1") return "ultimate";
  if (cap.dgpu && dg && dg.current === "1") return "integrated";
  return "hybrid";
}

// Temp color thresholds (CPU Tctl, Strix Point spec max 100C).
function tempLevel(c) {
  if (c === null || c === undefined || isNaN(c)) return "ok";
  if (c >= 90) return "hot";
  if (c >= 75) return "warm";
  return "ok";
}

function fanString(rpm) {
  if (!rpm || rpm <= 0) return "idle";
  return rpm + " rpm";
}

function parseProbe(text) {
  var out = {
    ok: false, attrs: {}, attrOrder: [],
    battery: { status: "", capacity: -1, threshold: -1, thresholdWritable: true },
    helper: true,
    fanRpm: 0, temps: { cpu: null, gpu: null, nvme: null },
    profile: "", profiles: [], epp: "", bios: "", board: "", family: ""
  };
  var d = null;
  try { d = JSON.parse(String(text)); } catch (e) { return out; }
  if (!d || typeof d !== "object") return out;
  out.ok = true;

  var list = Array.isArray(d.attrs) ? d.attrs : [];
  for (var i = 0; i < list.length; i++) {
    var a = list[i] || {};
    if (!a.name) continue;
    out.attrs[a.name] = {
      display: String(a.display || a.name),
      current: String(a.current === null || a.current === undefined ? "" : a.current),
      possible: String(a.possible || "").split(";").filter(function (x) { return x !== ""; }),
      type: String(a.type || ""),
      writable: flag(a.writable)
    };
    out.attrOrder.push(String(a.name));
  }

  var b = d.battery || {};
  out.battery.status = String(b.status || "");
  out.battery.capacity = numOr(b.capacity, -1);
  out.battery.threshold = numOr(b.threshold, -1);
  out.battery.thresholdWritable = flag(b.thresholdWritable);
  out.helper = flag(d.helper);
  // 0 when the installed helper has no HELPER_CONTRACT line (pre-0.5.3).
  out.helperContract = numOr(d.helperContract, 0);
  // v0.5.3: the polkit helper holds an exclusive lock while a write runs and
  // armoury.sh reports it. A missing or unreadable flag is "none": the flag
  // paces the widget's gate, the helper's lock is what serializes writes.
  out.writeActive = String(d.writeActive) === "1";
  out.battery.cycles = numOr(b.cycles, null);
  out.battery.now = numOr(b.now, null);
  out.battery.full = numOr(b.full, null);
  out.battery.design = numOr(b.design, null);
  out.battery.vol = numOrNull(b.vol);
  // current_now µA, or the probe's "P:<µW>" power_now fallback (issue #3).
  // numOrNull throughout: Number("") === 0, so a missing sensor must not
  // become a live 0 W / 0 V reading.
  var curRaw = b.cur === null || b.cur === undefined ? "" : String(b.cur);
  if (curRaw.charAt(0) === "P" && curRaw.charAt(1) === ":") {
    out.battery.cur = null;
    out.battery.pw = numOrNull(curRaw.slice(2));
  } else {
    out.battery.cur = numOrNull(curRaw);
    out.battery.pw = null;
  }
  out.fanControl = d.fanControl || null;

  out.fanRpm = numOr(d.fan, 0);
  var t = d.temps || {};
  out.temps.cpu = numOrNull(t.cpu);
  out.temps.gpu = numOrNull(t.gpu);
  out.temps.nvme = numOrNull(t.nvme);

  out.profile = String(d.profile || "");
  out.profiles = String(d.profiles || "").split(/\s+/).filter(function (x) { return x !== ""; });
  out.epp = String(d.epp || "");
  out.bios = String(d.bios || "");
  out.board = String(d.board || "");
  out.family = String(d.family || "");
  return out;
}

function numOr(v, fallback) {
  var n = Number(v);
  return isNaN(n) ? fallback : n;
}

function numOrNull(v) {
  return v === null || v === undefined || v === "" ? null : numOr(v, null);
}

// flag: a probe boolean ("1"/"0" from the shell). A missing field means the
// probe predates it — treat as true so nothing is hidden on an old probe.
function flag(v) {
  return v === undefined || v === null || v === true || v === 1 || v === "1" || v === "true";
}

// charge-mode state from parsed probe.
// supported: firmware attribute exists.
// current: integer value, or null when firmware reports something outside
//   possible_values (this board has been observed reporting "10") — quirk=true.
// expectedThreshold: what the battery threshold SHOULD read for each mode
//   according to the decode test; used only as a hint label, never asserted.
function chargeMode(state) {
  var attr = state && state.attrs ? state.attrs["charge_mode"] : null;
  if (!attr) return { supported: false, writable: false, current: null, quirk: false, options: CHARGE_MODES };
  var cur = null;
  var valid = attr.possible.length === 0 || attr.possible.indexOf(attr.current) >= 0;
  if (valid) cur = numOr(attr.current, null);
  var opts = [];
  for (var i = 0; i < CHARGE_MODES.length; i++) {
    var m = CHARGE_MODES[i];
    if (attr.possible.length === 0 || attr.possible.indexOf(String(m.value)) >= 0)
      opts.push(m);
  }
  return {
    supported: true,
    // writable: the sysfs node has a write bit at all. Some boards expose
    // charge_mode as 0444 — no store method, so even root fails (issue #1).
    writable: attr.writable !== false,
    current: cur,
    quirk: !valid,
    rawValue: attr.current,
    options: opts.length > 0 ? opts : CHARGE_MODES
  };
}

function fanPolicyLabel(profile) {
  // ASUS throttle_thermal_policy (what the firmware actually changes when the
  // platform profile moves): quiet=Silent(2) balanced=Balanced(0)
  // performance=Overboost(1). Same knob PPD drives — display only, never set.
  var map = { quiet: "Silent", balanced: "Balanced", performance: "Overboost",
              "power-saver": "Silent", "low-power": "Silent" };
  return map[String(profile || "").toLowerCase()] || null;
}

function chargeModeLabel(value) {
  for (var i = 0; i < CHARGE_MODES.length; i++)
    if (CHARGE_MODES[i].value === value) return CHARGE_MODES[i].label;
  return value === null || value === undefined ? "Unknown" : "Mode " + value;
}

function pendingReboot(state) {
  var a = state && state.attrs ? state.attrs["pending_reboot"] : null;
  if (!a) return false;
  return Number(a.current) > 0;
}

function identityLines(state) {
  var lines = [];
  if (state.family) lines.push(state.family + (state.board ? " (" + state.board + ")" : ""));
  if (state.bios) lines.push("BIOS " + state.bios);
  return lines;
}

// Sanity check a helper write before spawning pkexec: verb + strict value.
function validWrite(verb, value, index, kind) {
  if (verb === "charge-mode") return [0, 1, 2].indexOf(Number(value)) >= 0;
  if (verb === "charge-limit") { var n = Number(value); return n >= 20 && n <= 100; }
  if (verb === "gpu-disable") return Number(value) === 0 || Number(value) === 1;
  if (verb === "gpu-mux") return Number(value) === 0 || Number(value) === 1;
  if (verb === "fan-mode") return Number(value) === 0 || Number(value) === 1;
  if (verb === "fan-point") {
    var i = Number(index), v = Number(value);
    if (kind !== "temp" && kind !== "pwm") return false;
    if (!(i >= 1 && i <= 8)) return false;
    return kind === "temp" ? (v >= 30 && v <= 100) : (v >= 0 && v <= 255);
  }
  return false;
}

// All writes a GPU mode selection implies (may be more than one attribute).
function gpuWrites(modeKey) {
  for (var i = 0; i < GPU_MODES.length; i++)
    if (GPU_MODES[i].key === modeKey)
      return GPU_MODES[i].writes;
  return [];
}

// Fan curve control (asus-wmi fan-curve hwmon, kernel 5.17+).
// pwm1_enable: 0 = BIOS default curve, 1 = custom curve.
// Points: 8 humps of {temp °C, pwm 0-255}; many boards report < 8.
function fanControl(p) {
  var fc = (p && p.fanControl) || {};
  function n(v) { var x = Number(v); return isNaN(x) ? null : x; }
  var supported = fc.supported === true;
  var mode = supported ? String(fc.mode || "unknown") : null;
  return {
    supported: supported,
    mode: mode,
    raw: fc.raw === undefined || fc.raw === null ? null : String(fc.raw),
    points: Array.isArray(fc.points) ? fc.points.map(function (pt) {
      return { temp: n(pt.temp), pwm: n(pt.pwm) };
    }) : []
  };
}

// Validate + normalize an 8-point curve: temps strictly increasing within
// 30-100 °C, pwm non-decreasing within 0-255. Returns {ok, error, points}
// with pwm rounded to integers. Mirrors asusd's monotone check.
function validateCurve(points) {
  if (!Array.isArray(points) || points.length === 0)
    return { ok: false, error: "no points", points: null };
  var out = [];
  for (var i = 0; i < points.length; i++) {
    var t = Number(points[i] && points[i].temp), w = Number(points[i] && points[i].pwm);
    if (isNaN(t) || isNaN(w)) return { ok: false, error: "point " + i + ": not a number", points: null };
    if (t < 30 || t > 100) return { ok: false, error: "point " + i + ": temp " + t + " outside 30-100", points: null };
    if (w < 0 || w > 255) return { ok: false, error: "point " + i + ": pwm " + w + " outside 0-255", points: null };
    if (i > 0 && t <= out[i - 1].temp) return { ok: false, error: "point " + i + ": temp not increasing", points: null };
    if (i > 0 && w < out[i - 1].pwm) return { ok: false, error: "point " + i + ": pwm decreasing", points: null };
    out.push({ temp: Math.round(t), pwm: Math.round(w) });
  }
  return { ok: true, error: "", points: out };
}

// Curve writes: all N point temp/pwm files, then pwm1_enable 1 (activate).
// Restore = writes + pwm1_enable 0.
function fanCurveWrites(points, activate) {
  var writes = [];
  for (var i = 0; i < points.length; i++) {
    writes.push({ verb: "fan-point-temp", index: i + 1, value: Math.round(points[i].temp) });
    writes.push({ verb: "fan-point-pwm", index: i + 1, value: Math.round(points[i].pwm) });
  }
  writes.push({ verb: "fan-mode", value: activate ? 1 : 0 });
  return writes;
}

// node (tests) export — QML ignores this block.
// Battery health / wear / live draw. Health = full/design capacity.
// Newer packs can report energy_full slightly above design: health clamps to
// 100 and wear to 0 so the panel never shows 101.2% / −1.2% (issue #4).
// Draw: V×I when the battery reports current_now; otherwise power_now µW
// directly (issue #3). Missing sensors are null ("—"), never 0.
function batteryStats(p) {
  var b = (p && p.battery) || {};
  // Emptiness must be checked on the RAW value before Number(): both
  // Number("") and Number(null) are 0, which would turn a missing sensor
  // into a live 0 W / 0 V reading (issue #3).
  function has(v) {
    if (v === undefined || v === null) return false;
    var s = String(v);
    return s !== "" && !isNaN(Number(s));
  }
  var uFull = has(b.full) ? Number(b.full) : null;
  var uDes = has(b.design) ? Number(b.design) : null;
  var uVol = has(b.vol) ? Number(b.vol) : null;
  var uCur = has(b.cur) ? Number(b.cur) : null;
  var uPw = has(b.pw) ? Number(b.pw) : null;
  var watts = null;
  if (uVol !== null && uCur !== null) watts = Math.round((uVol / 1e6) * (Math.abs(uCur) / 1e6) * 10) / 10;
  else if (uPw !== null) watts = Math.round((Math.abs(uPw) / 1e6) * 10) / 10;
  return {
    status: b.status || "—",
    percent: has(b.capacity) ? Number(b.capacity) : null,
    cycles: has(b.cycles) ? Number(b.cycles) : null,
    health: uFull !== null && uDes !== null && uDes > 0 ? Math.min(100, Math.round((uFull / uDes) * 1000) / 10) : null,
    wear: uFull !== null && uDes !== null && uDes > 0 ? Math.max(0, Math.round(((uDes - uFull) / uDes) * 1000) / 10) : null,
    watts: watts,
    charging: b.status === "Charging"
  };
}

// writeFault: the status line for a finished write process. exitCode is the
// wrapper's: pkexec(1)'s own, or the helper's once it ran (the wrapper passes
// it through). timeoutLabel is e.g. "120 s".
//
// v0.5.3: 124/137 are the WIDGET's wrapper giving up, not the write's
// verdict. Past elevation the wrapper may not signal the root helper
// (pkexec elevates in place), so it can only wait — and if it is killed
// itself (the shell restarts) the helper is orphaned and carries on. The
// helper bounds and serializes its own work; the widget keeps its gate shut
// until a probe reports the helper's lock released (writeUnknown).
function writeFault(exitCode, helperPresent, timeoutLabel) {
  var n = Number(exitCode);
  if (n === 124 || n === 137)
    return "timed out (" + (timeoutLabel || "the deadline") + ") — no verdict: the helper may still be finishing the write. Writes resume once it has.";
  if (n === 126) return "cancelled — the password prompt was dismissed";
  if (n === 127 && helperPresent === false)
    return "Write helper not installed — from the plugin folder: sudo bash helper/install-helper.sh";
  if (n === 127) return "pkexec could not run the helper (exit 127) — is its polkit action installed?";
  // The helper's own codes (see the header of helper/omarchy-armoury-helper).
  // It reports one only after it has stopped, so these are verdicts.
  if (n === 2) return "refused — the helper rejected the value";
  if (n === 3) return "not available on this machine — the firmware does not expose it";
  if (n === 4) return "the firmware refused the write — the control may be read-only on this board";
  if (n === 5) return "timed out — the helper stopped the write at its own deadline";
  if (n === 6) return "another write is still in progress — wait for it to finish, then try again";
  if (n === 7) return "the helper could not run (its lock or timeout tooling is missing) — reinstall it: sudo bash helper/install-helper.sh";
  return "failed (exit " + exitCode + ")";
}

// writeUnknown: did a finished write process leave the helper's state
// undecided? Only an exit the helper or pkexec itself reported is a verdict:
// 0, pkexec's 126/127 (both before anything elevated runs) and the helper's
// 2-7 (each after it has stopped). Everything else — the wrapper's deadline
// (124, or 137 after its KILL), a wrapper that died of a signal (exitStatus
// 1; the literal, never ExitStatus.CrashExit: the engine resolves no such
// name from a widget), an unknown code from an older helper — says nothing
// about a root process the wrapper could not signal.
function writeUnknown(exitCode, exitStatus) {
  if (typeof exitCode !== "number" || !Number.isInteger(exitCode)) return true;
  if (Number(exitStatus) === 1) return true;
  if (exitCode === 0 || exitCode === 126 || exitCode === 127) return false;
  return !(exitCode >= 2 && exitCode <= 7);
}

// helperStale: a helper is installed, but an older one than this widget
// writes through. Asked only of a state the probe actually reported (the
// initial, unparsed state says nothing) and checked before any prompt.
function helperStale(s) {
  return s.ok === true && s.helper === true && !(Number(s.helperContract) >= HELPER_CONTRACT);
}

function helperStaleMessage() {
  return "The installed write helper is out of date — it predates 0.5.3 (no write deadline, no one-writer lock). Reinstall it from the plugin folder: sudo bash helper/install-helper.sh";
}

// writeSettled: the status line once a probe has seen the helper's lock
// released after an undecided write (writeUnknown) — the state shown next
// to it is the re-read one.
function writeSettled() {
  return "The earlier write has finished — the panel shows the re-read state.";
}

if (typeof module !== "undefined" && module.exports) {
  module.exports = {
    HELPER_PATH, HELPER_CONTRACT, CHARGE_MODES, GPU_MODES, tempLevel, fanString, parseProbe,
    chargeMode, chargeModeLabel, pendingReboot, identityLines, validWrite,
    gpuCapability, gpuOptions, gpuMode, gpuWrites, batteryStats,
    fanControl, validateCurve, fanCurveWrites, fanPolicyLabel, writeFault,
    writeUnknown, writeSettled, helperStale, helperStaleMessage
  };
}