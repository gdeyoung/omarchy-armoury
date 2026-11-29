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
//   timeout -k 1 <deadline> pkexec omarchy-armoury-helper <verb> <value>
//
// timeout puts itself and the command in one process group; at the deadline
// the whole group gets SIGTERM, a second later SIGKILL — a stalled helper
// takes its children with it. The run then exits non-zero (124, or 137 after
// a KILL), its output is incomplete (Model.parseProbe rejects it, so nothing
// partial is applied and the previous sample stays) and `running` clears on
// process death, which re-arms the widget's guards for the next tick or the
// next write.
//
// Deadlines are whole seconds and sit far above the runtime measured on the
// reference machine (armoury.sh ~110 ms; three runs 68/107/107 ms).

var TIMEOUT = "/usr/bin/timeout"
var KILL_AFTER_S = 1

// Milliseconds a run may take before it is terminated.
var DEADLINE_MS = {
  probe: 3000,    // armoury.sh — the bar tick (30 s) and the panel poll (3 s)
  write: 120000   // pkexec omarchy-armoury-helper — includes the password prompt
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
