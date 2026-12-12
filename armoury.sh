#!/usr/bin/env bash
# armoury.sh — stateless probe for gdeyoung.armoury.
# Prints exactly one JSON line describing the ASUS control surface:
# firmware attributes (asus-armoury), battery charge threshold, fan, temps,
# platform profile, pending-reboot flag, BIOS/model identity.
# Read-only. No arguments. Fails soft: missing pieces become null.
set -u

# --- where the helper lives (tests rewrite these lines in a copy) ------------
# The one path pkexec is given, install-helper.sh installs and the polkit
# action names: the helper that bounds and serializes its own writes.
HELPER=/usr/local/bin/omarchy-armoury-helper
# The helper holds an exclusive flock(2) here for the whole run (v0.5.3).
HELPER_LOCK=/run/lock/omarchy-armoury-helper.lock
FLOCK=/usr/bin/flock

# --- helpers ---------------------------------------------------------------
fw_root=/sys/class/firmware-attributes/asus-armoury/attributes
esc() { printf '%s' "$1" | sed -e 's/\\/\\\\/g' -e 's/"/\\"/g'; }
wr() { # $1 = sysfs node -> 1 when ANY write bit is set. Root writes through the
       # helper, so the user's own -w is the wrong question; a 0444 node has no
       # store method and fails even for root (issue #1).
  local p; p=$(stat -c %a "$1" 2>/dev/null) || { printf '0'; return; }
  [ $(( (8#$p) & 146 )) -ne 0 ] && printf '1' || printf '0'
}

attr_json() { # $1 = attribute dir (or file)
  local a="$1" n cur pos dsp typ w
  n=$(basename "$a")
  if [ -d "$a" ]; then
    cur=$(cat "$a/current_value" 2>/dev/null)
    pos=$(cat "$a/possible_values" 2>/dev/null | tr '\n' ' ' | sed 's/ *$//')
    dsp=$(cat "$a/display_name" 2>/dev/null)
    typ=$(cat "$a/type" 2>/dev/null)
    w=$(wr "$a/current_value")
  else # plain-file attribute (e.g. pending_reboot)
    cur=$(cat "$a" 2>/dev/null)
    pos=""
    dsp="$n"
    typ="integer"
    w=$(wr "$a")
  fi
  printf '{"name":"%s","display":"%s","current":"%s","possible":"%s","type":"%s","writable":"%s"}' \
    "$(esc "$n")" "$(esc "$dsp")" "$(esc "$cur")" "$(esc "$pos")" "$(esc "$typ")" "$w"
}

hwmon_by_name() { # $1 = hwmon name -> hwmon dir or empty
  local d
  for d in /sys/class/hwmon/hwmon*; do
    [ "$(cat "$d/name" 2>/dev/null)" = "$1" ] && { printf '%s' "$d"; return; }
  done
}

temp_of() { # $1 = hwmon dir, $2 = temp input suffix (temp1_input etc.)
  local v
  v=$(cat "$1/$2" 2>/dev/null)
  [ -n "$v" ] && printf '%s.%.1s' "$((v / 1000))" "$(( (v % 1000) / 100 ))" || printf 'null'
}

# --- firmware attributes ----------------------------------------------------
attrs=""
if [ -d "$fw_root" ]; then
  first=1
  for a in "$fw_root"/*; do
    [ -e "$a" ] || continue
    [ -n "$first" ] || attrs="$attrs,"
    first=""
    attrs="$attrs$(attr_json "$a")"
  done
fi
[ -n "$attrs" ] || attrs='null'

# --- battery / charge -------------------------------------------------------
# Glob BAT*: this board is BAT1, others BAT0. First match wins.
BAT=$(ls -d /sys/class/power_supply/BAT* 2>/dev/null | head -1)
th=$(cat "$BAT/charge_control_end_threshold" 2>/dev/null)
thw=$(wr "$BAT/charge_control_end_threshold")
bstat=$(cat "$BAT/status" 2>/dev/null)
bcap=$(cat "$BAT/capacity" 2>/dev/null)
bcyc=$(cat "$BAT/cycle_count" 2>/dev/null)
bnow=$(cat "$BAT/charge_now" 2>/dev/null || cat "$BAT/energy_now" 2>/dev/null)
bfull=$(cat "$BAT/charge_full" 2>/dev/null || cat "$BAT/energy_full" 2>/dev/null)
bdes=$(cat "$BAT/charge_full_design" 2>/dev/null || cat "$BAT/energy_full_design" 2>/dev/null)
bvol=$(cat "$BAT/voltage_now" 2>/dev/null)
# Some batteries report power/energy instead of charge/current: they expose
# power_now (µW) and no current_now. Emit "P:<µW>" so the model can compute
# watts without a voltage reading (issue #3). Empty stays empty (unknown).
bcur=$(cat "$BAT/current_now" 2>/dev/null)
if [ -z "$bcur" ]; then
  bpw=$(cat "$BAT/power_now" 2>/dev/null)
  [ -n "$bpw" ] && bcur="P:$bpw"
fi

# --- fan (asus EC) ----------------------------------------------------------
fan_h=$(hwmon_by_name asus)
fan=$( [ -n "$fan_h" ] && cat "$fan_h/fan1_input" 2>/dev/null )

# --- fan control (asus-wmi fan-curve interface, kernel 5.17+) ---------------
# Supported machines expose pwm1_auto_point[1-8]_temp/_pwm (°C / 0-255) and
# pwm1_enable (0 = BIOS default curve, 1 = custom curve active) in the "asus"
# hwmon. File presence IS the capability gate.
fan_ctrl=""
if [ -n "$fan_h" ]; then
  fm_raw=$(cat "$fan_h/pwm1_enable" 2>/dev/null)
  if [ -e "$fan_h/pwm1_auto_point1_temp" ]; then
    pts=""
    for i in 1 2 3 4 5 6 7 8; do
      pt=$(cat "$fan_h/pwm1_auto_point${i}_temp" 2>/dev/null)
      pw=$(cat "$fan_h/pwm1_auto_point${i}_pwm" 2>/dev/null)
      [ -n "$pt" ] && [ -n "$pw" ] && pts="${pts}{\"temp\":${pt},\"pwm\":${pw}},"
    done
    pts="${pts%,}"
    case "$fm_raw" in
      0) fmode="bios" ;;
      1) fmode="custom" ;;
      *) fmode="unknown" ;;
    esac
    fan_ctrl="\"supported\":true,\"mode\":\"${fmode}\",\"raw\":\"${fm_raw:-}\",\"points\":[${pts}]"
  else
    fan_ctrl="\"supported\":false,\"mode\":null,\"raw\":\"${fm_raw:-}\",\"points\":null"
  fi
fi
[ -n "$fan_ctrl" ] || fan_ctrl="\"supported\":false,\"mode\":null,\"raw\":null,\"points\":null"

# --- temps: k10temp (CPU), amdgpu edge, nvme composite ----------------------
k10_h=$(hwmon_by_name k10temp); amd_h=$(hwmon_by_name amdgpu); nvme_h=$(hwmon_by_name nvme)
cpu_t=$( [ -n "$k10_h" ] && temp_of "$k10_h" temp1_input ); [ -n "$cpu_t" ] || cpu_t=null
gpu_t=$( [ -n "$amd_h" ] && temp_of "$amd_h" temp1_input ); [ -n "$gpu_t" ] || gpu_t=null
nvme_t=$( [ -n "$nvme_h" ] && temp_of "$nvme_h" temp1_input ); [ -n "$nvme_t" ] || nvme_t=null

# --- platform profile -------------------------------------------------------
prof=$(cat /sys/firmware/acpi/platform_profile 2>/dev/null)
prof_c=$(cat /sys/firmware/acpi/platform_profile_choices 2>/dev/null | tr '\n' ' ' | sed 's/ *$//')

# --- epp (first policy) -----------------------------------------------------
epp=$(cat /sys/devices/system/cpu/cpufreq/policy0/energy_performance_preference 2>/dev/null)

# --- identity ---------------------------------------------------------------
bios=$(cat /sys/class/dmi/id/bios_version 2>/dev/null)
board=$(cat /sys/class/dmi/id/board_name 2>/dev/null)
fam=$(cat /sys/class/dmi/id/product_family 2>/dev/null)
# The polkit helper writes everything. Without it every write stops before a
# prompt (issue #2), so the widget needs to know before it prompts. It is
# looked up at the path the widget hands to pkexec, not on PATH.
hw=0; [ -x "$HELPER" ] && hw=1
# And which contract the installed file speaks (its HELPER_CONTRACT= line):
# the widget refuses to write through a helper older than the one it was
# built for. 0 when the line is absent or unreadable.
hc=$(grep -m1 '^HELPER_CONTRACT=' "$HELPER" 2>/dev/null | tr -cd '0-9')
[ -n "$hc" ] || hc=0

# Is a privileged write in flight? The helper holds an exclusive flock(2) on
# HELPER_LOCK for its whole run (v0.5.3), so a non-blocking shared lock from
# here conflicts exactly while one is active. Anything else — no lock file
# yet (no write since boot), unreadable, not a regular file (opening a
# FIFO would wait for its writer), flock(1) missing — reads as "none".
# The flag only paces the widget's gate: the helper's lock, not this flag, is
# what keeps two writes from overlapping.
write_active=0
if [ -f "$HELPER_LOCK" ] && [ -r "$HELPER_LOCK" ] && [ -x "$FLOCK" ]; then
  ( exec 9<"$HELPER_LOCK" || exit 99; "$FLOCK" -n -s 9 ); [ $? -eq 1 ] && write_active=1
fi

printf '{"attrs":[%s],"battery":{"status":"%s","capacity":"%s","cycles":"%s","now":"%s","full":"%s","design":"%s","vol":"%s","cur":"%s","threshold":"%s","thresholdWritable":"%s"},"fan":"%s","fanControl":{%s},"temps":{"cpu":%s,"gpu":%s,"nvme":%s},"profile":"%s","profiles":"%s","epp":"%s","bios":"%s","board":"%s","family":"%s","helper":"%s","helperContract":"%s","writeActive":"%s"}\n' \
  "$attrs" "$(esc "${bstat:-}")" "$(esc "${bcap:-}")" "$(esc "${bcyc:-}")" "$(esc "${bnow:-}")" "$(esc "${bfull:-}")" "$(esc "${bdes:-}")" "$(esc "${bvol:-}")" "$(esc "${bcur:-}")" "$(esc "${th:-}")" "$thw" "$(esc "${fan:-}")" "$fan_ctrl" \
  "$cpu_t" "$gpu_t" "$nvme_t" "$(esc "${prof:-}")" "$(esc "${prof_c:-}")" "$(esc "${epp:-}")" \
  "$(esc "${bios:-}")" "$(esc "${board:-}")" "$(esc "${fam:-}")" "$hw" "$hc" "$write_active"
