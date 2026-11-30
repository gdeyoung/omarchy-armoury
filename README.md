# Omarchy Armoury

![Armoury](preview.png)

ASUS laptop control in the [Omarchy](https://omarchy.org/) bar — built on the
kernel's `asus_armoury` module (Linux 6.14+), not `asusctl`. Zero daemons,
zero dependencies: everything reads straight from sysfs.

```
▎69° 󰋇        ← CPU temp chip (green < 75°, amber ≥ 75°, red ≥ 90°), click for the panel
```

Named for the kernel module it drives: `asus_armoury`. Works on any ASUS
laptop whose firmware exposes attributes under
`/sys/class/firmware-attributes/asus-armoury/` (Vivobook, Zenbook, ROG).

## Panel

G-Helper-inspired layout, four tabs (Overview / Fan / Battery / Advanced):

- **Overview** — big CPU (Tctl) and GPU readouts with proportional level bars (green → amber ≥ 75° → red ≥ 90°); fan RPM, NVMe temp, platform profile below
- **Fan** — 8-point fan-curve editor (temperature → duty %) on machines that expose the asus-wmi fan-curve interface (`pwm1_auto_point` hwmon, kernel 5.17+): nudge any hump, validate, then *Activate custom* or *Restore BIOS curve*. Capability-gated — machines without it say so plainly instead of faking it
- **GPU mode** — Hybrid / Integrated / Ultimate selector on machines that expose `dgpu_disable` / `gpu_mux_mode` (G-Helper semantics: Integrated = dGPU off for battery, Ultimate = dGPU drives the panel). Applies at next reboot. Hidden on iGPU-only machines
- **Battery** — health & wear (full ÷ design capacity), ASUS charge-care mode (Standard / Balanced / Maximum lifespan) via the firmware `charge_mode` attribute, live status/draw/cycles, charge threshold
- **Advanced** — charge-limit slider, and every attribute the module exposes, read-only (future attributes appear automatically)
- **Identity** — model, board, BIOS version; a banner when a firmware change is waiting on reboot

Writes (care mode, charge limit, GPU mode, fan curve) go through a
polkit-gated helper (`pkexec`) — the shell pops a native password prompt,
remembered for the session. The widget is fully functional read-only without
it.

Bar chip modes (middle click cycles, or set in the plugin settings UI):
temperature / profile / fan rpm / icon only. Right click forces a refresh.
Left click opens the panel.

## Why not asusctl?

`asusctl`/`asusd` fights `power-profiles-daemon` over `platform_profile`
(both want to own it), and its headline features — fan curves, per-key RGB,
GPU MUX — need ROG hardware this plugin's target machines don't have. The
kernel module exposes the same firmware knobs directly. If you already run
asusd, don't install both writers; use that instead.

### When firmware locks charge care

Some firmwares advertise a `charge_mode` enumeration but refuse writes to it —
observed as `EACCES` even for root. On such machines the care-mode selector
passes the firmware's refusal through instead of pretending to succeed; set a
**charge limit** instead (Advanced tab), which uses the standard
`charge_control_end_threshold` interface and works independently of
`charge_mode`.

Power profiles themselves are left to PPD (and whatever widget drives it) —
this plugin displays the active profile but doesn't set it.

## Install

```bash
omarchy plugin add https://github.com/gdeyoung/omarchy-armoury.git --enable --yes
```

That is the whole install. The plugin lands under `~/.config/omarchy/plugins/gdeyoung.armoury`, is enabled, joins the bar's right section (the manifest's `defaultSection`), and updates with `omarchy plugin update gdeyoung.armoury`.

There is no `install.sh`. The v0.5.0 one had drifted from the tree — it copied five files and skipped every tab, `Gauge.qml` and `InfoPair.qml` — so an install from a clone left a panel that could not load its tabs. One install path, the standard one.

Optional write support (battery care mode, charge limit, GPU mode, fan curve) is a separate sudo step, unchanged:

```bash
sudo bash ~/.config/omarchy/plugins/gdeyoung.armoury/helper/install-helper.sh   # installs /usr/local/bin/omarchy-armoury-helper + polkit action
```

The helper is a strictly whitelisted writer: `charge-mode 0|1|2`,
`charge-limit 20..100`, `gpu-disable 0|1`, `gpu-mux 0|1`, `fan-mode 0|1`, and
`fan-point temp|pwm <1-8> <value>` are the only things it can do. The widget
works read-only without it.

## Uninstall

```bash
sudo rm -f /usr/local/bin/omarchy-armoury-helper /usr/share/polkit-1/actions/org.omarchy.armoury.policy
omarchy plugin remove gdeyoung.armoury
omarchy restart shell
```

## How it works

Same stateless-probe architecture as
[omarchy-sysmon](https://github.com/gdeyoung/omarchy-sysmon): `armoury.sh`
prints one JSON line (attributes, battery threshold, fan, temps, profile,
identity) on a timer; the widget parses it with a pure `Model.js` that also
runs under `node --test`. Writes are validated client-side, then executed by
the polkit helper, then re-read.

## What's new

- **v0.5.2** — Writes explain themselves. The probe now reports whether each firmware attribute has a write bit at all, whether the charge-limit node does, and whether `omarchy-armoury-helper` is installed. `Model.chargeMode()` gains `writable`: a board whose `charge_mode` is read-only (0444 — no store method, so even root fails) hides the care-mode selector and says why instead of failing on every click (#1). Without the helper a write no longer spawns a polkit prompt that can only end in exit 127 — it stops up front with the install command (#2). `Model.writeFault()` decodes every pkexec exit (deadline, prompt dismissed 126, helper missing vs. polkit action absent 127, other), and the Advanced tab — which used to fail silently — shows the same status line as Battery and Fan, wrapped instead of elided.

- **v0.5.1** — Bar thermometer renders full size: the chip text inside `BarIconButton.text` scaled the whole string down to one icon slot (same OpticalGlyph bug as powercore); glyph-only `text`, chip via `labelText`. Probe lifecycle: every process has a hard deadline. `armoury.sh` runs under `timeout(1)` with a 3 s limit — a stalled helper is terminated together with all of its descendants, its partial output is rejected by the parse guard (the previous sample stays), and the next tick retries. The polkit write runs under a 120 s limit, so an abandoned password prompt no longer leaves the panel on "Applying…" forever; a write killed at its limit is reported as a timeout. `status` gains a `probe` block (exit codes, failures, deadline hits, deadlines). `install.sh` is gone — it copied five files and skipped every tab — so the standard `omarchy plugin add` is the only install path; the polkit helper stays a separate, documented sudo step. Tests: `tests/deadline.test.mjs`, `tests/packaging.test.mjs`. From the marketplace review, #16029.

## License

MIT
