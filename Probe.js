.pragma library
// Probe.js — how the widget starts a process. Pure JS so the command shape and
// the deadlines are unit-tested without QML (tests/deadline.test.mjs).
//
// v0.5.1, marketplace review #16029: probe runs had no hard deadline, so a
// stalled helper kept the probe "running" forever and the `probe.running`
// guard never let the next tick start; a pkexec that never came back held
// `writeBusy` the same way. Every one-shot command now goes through
// timeout(1):
//
//   timeout -k 1 <deadline> /bin/bash armoury.sh
//   timeout -k 1 <deadline> pkexec /usr/local/bin/omarchy-armoury-helper <verb> <value>
//
// timeout puts itself and the command in one process group; at the deadline
// the whole group gets SIGTERM, a second later SIGKILL. For the probe that
// is the whole story: it is the widget's own process, the TERM takes it and
// every descendant down, the run exits non-zero (124, or 137 after a KILL),
// its output is incomplete (Model.parseProbe rejects it, so nothing partial
// is applied and the previous sample stays) and `running` clears on process
// death, which re-arms the widget's guards for the next tick.
//
// v0.5.3: the write wrapper bounds the WAIT, not the write. The deadline
// leaves room for the polkit password prompt and catches an abandoned one,
// but pkexec elevates in place — once the helper runs it is root, and a
// user-owned timeout may not signal root (kill(2) → EPERM): at its deadline
// it can only wait, and killed itself (a shell restart) it orphans the
// helper. So the deadline that bounds the firmware write, and the lock that
// keeps two writes from overlapping, live in the privileged helper itself
// (helper/omarchy-armoury-helper); the widget treats its wrapper's 124/137
// as "no verdict" and holds its gate until a probe reports the helper's
// lock released.
//
// Deadlines are whole seconds and sit far above the runtime measured on the
// reference machine (armoury.sh ~110 ms; three runs 68/107/107 ms).

var TIMEOUT = "/usr/bin/timeout"
var KILL_AFTER_S = 1

// Milliseconds a run may take before it is terminated.
var DEADLINE_MS = {
  probe: 3000,    // armoury.sh — the bar tick (30 s) and the panel poll (3 s)
  write: 120000   // pkexec + helper — bounds the wait through the password prompt; the write itself is bounded inside the helper
}

// [timeout, -k, 1, <seconds>, argv…]. The deadline rounds UP to whole seconds.
function wrap(deadlineMs, argv) {
  var out = [TIMEOUT, "-k", String(KILL_AFTER_S), String(Math.ceil(deadlineMs / 1000))]
  for (var i = 0; i < argv.length; i++) out.push(argv[i])
  return out
}

// A probe script under /bin/bash, its own arguments after the path.
function script(deadlineMs, scriptPath, args) {
  var argv = ["/bin/bash", scriptPath]
  if (args) {
    for (var i = 0; i < args.length; i++) argv.push(args[i])
  }
  return wrap(deadlineMs, argv)
}
