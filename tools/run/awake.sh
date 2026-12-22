# Source FIRST in a run script: re-runs the script with suspend and idle-sleep blocked. A suspend
# freezes every process while real time moves on, so the shared virtual clock jumps and the run
# is invalid (2026-12-21: twice; the second time GNOME's battery idle-suspend ignored the
# systemd inhibitor, so GNOME's own session inhibitor is taken as well). The watchdog in
# common.sh still aborts the run if a suspend happens anyway (e.g. closing the lid).
if [ -z "${NK_AWAKE:-}" ]; then
  export NK_AWAKE=1
  _why="scripted run: a suspend breaks the shared clock"
  _cmd=("$0" "$@")
  if command -v systemd-inhibit >/dev/null 2>&1; then
    _cmd=(systemd-inhibit --what=sleep:idle --who=noordkade-run --why="$_why" --mode=block "${_cmd[@]}")
  fi
  if command -v gnome-session-inhibit >/dev/null 2>&1 && [ -n "${DBUS_SESSION_BUS_ADDRESS:-}" ]; then
    _cmd=(gnome-session-inhibit --inhibit suspend:idle --app-id noordkade-run --reason "$_why" "${_cmd[@]}")
  fi
  exec "${_cmd[@]}"
fi
