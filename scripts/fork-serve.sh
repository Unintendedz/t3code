#!/usr/bin/env bash
# Run this fork's built server as a launchd user agent with its own data directory,
# reachable from this machine and over Tailscale HTTPS. It starts at login and restarts
# if it exits.
#   scripts/fork-serve.sh start|stop|restart|reload|status|pair|log
set -euo pipefail
cd "$(cd "$(dirname "$0")/.." && pwd)"

label="dev.t3code.fork"
t3_home="${T3CODE_HOME:-$HOME/.t3-private}"
port="${T3CODE_PORT:-3780}"
# Launchd's xpcproxy opens stdout/stderr before exec and is denied Removable Volumes TCC,
# so keep the log on the internal disk even when T3CODE_HOME lives on /Volumes/...
log_file="${T3CODE_LOG_FILE:-$HOME/Library/Logs/t3code-fork-server.log}"
plist="$HOME/Library/LaunchAgents/${label}.plist"
domain="gui/$(id -u)"
# A tailscaled on a non-default socket (tailscale --socket=...). Baked into the service at start.
tailscale_socket="${T3CODE_TAILSCALE_SOCKET:-}"
# Omit --tailscale-serve automatically when a local reverse proxy (e.g. t3-media-proxy) fronts :3780.
tailscale_serve="${T3CODE_TAILSCALE_SERVE:-auto}"
mkdir -p "${t3_home}" "$(dirname "${plist}")" "$(dirname "${log_file}")"

should_enable_tailscale_serve() {
  case "${tailscale_serve}" in
    true|1|yes) return 0 ;;
    false|0|no) return 1 ;;
    auto)
      [[ -f "$HOME/Library/LaunchAgents/com.local.t3-media-proxy.plist" ]] && return 1
      return 0
      ;;
    *) return 0 ;;
  esac
}

write_plist() {
  local socket_env=""
  [[ -n "${tailscale_socket}" ]] &&
    socket_env="<key>T3CODE_TAILSCALE_SOCKET</key><string>${tailscale_socket}</string>"
  local tailscale_serve_arg=""
  if should_enable_tailscale_serve; then
    tailscale_serve_arg="    <string>--tailscale-serve</string>"
  fi
  local server_bin
  server_bin="$(command -v node)"
  local bundle_assoc=""
  if [[ -x "/Applications/T3 Code Server.app/Contents/MacOS/T3CodeServer" ]]; then
    server_bin="/Applications/T3 Code Server.app/Contents/MacOS/T3CodeServer"
    bundle_assoc="  <key>AssociatedBundleIdentifiers</key><string>dev.t3code.server</string>"
  fi
  cat >"${plist}" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${label}</string>
${bundle_assoc}
  <key>ProgramArguments</key>
  <array>
    <string>${server_bin}</string>
    <string>${PWD}/apps/server/dist/bin.mjs</string>
    <string>--port</string><string>${port}</string>
    <string>--no-browser</string>
${tailscale_serve_arg}
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>T3CODE_HOME</key><string>${t3_home}</string>
    <key>T3CODE_AUTO_BOOTSTRAP_PROJECT_FROM_CWD</key><string>false</string>
    ${socket_env}
  </dict>
  <key>WorkingDirectory</key><string>${HOME}</string>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string>${log_file}</string>
  <key>StandardErrorPath</key><string>${log_file}</string>
</dict>
</plist>
EOF
}

loaded() { launchctl print "${domain}/${label}" >/dev/null 2>&1; }

unload() {
  loaded || return 0
  launchctl bootout "${domain}/${label}" || true
  # bootout returns before the job is gone, and bootstrap fails until it is.
  while loaded; do sleep 0.2; done
}

# pair finds the server through its runtime file, which appears after DB migrations and listen.
wait_ready() {
  local runtime="${t3_home}/userdata/server-runtime.json"
  local timeout="${T3CODE_READY_TIMEOUT:-120}"
  local deadline=$((SECONDS + timeout))
  while ((SECONDS < deadline)); do
    if [[ -f "${runtime}" ]]; then
      local pid
      pid="$(node -p "try { require('${runtime}').pid ?? '' } catch { '' }")"
      [[ -n "${pid}" ]] && kill -0 "${pid}" 2>/dev/null && return 0
    fi
    sleep 0.2
  done
  echo "${label} did not become ready within ${timeout}s. See: scripts/fork-serve.sh log" >&2
  exit 1
}

case "${1:-status}" in
  start)
    write_plist
    loaded || launchctl bootstrap "${domain}" "${plist}"
    wait_ready
    echo "Started ${label} on 127.0.0.1:${port}. Log: ${log_file}"
    ;;
  stop)
    unload
    echo "Stopped ${label}; it will not start at login until the next start."
    rm -f "${plist}"
    ;;
  restart)
    unload
    write_plist
    launchctl bootstrap "${domain}" "${plist}"
    wait_ready
    echo "Restarted ${label}."
    ;;
  reload)
    if loaded; then
      launchctl kickstart -k "${domain}/${label}"
      wait_ready
      echo "Reloaded ${label} in-place (kept existing plist)."
    else
      write_plist
      launchctl bootstrap "${domain}" "${plist}"
      wait_ready
      echo "Started ${label}."
    fi
    ;;
  status) launchctl print "${domain}/${label}" 2>/dev/null | sed -n '/^\tstate =/p;/^\tpid =/p' || echo "Not loaded." ;;
  pair)
    # One-time tokens expire; mint one right before pasting it.
    tailscale_flag=""
    if [[ "${2:-}" == "--local" ]]; then
      tailscale_flag=""
    elif command -v tailscale >/dev/null; then
      tailscale_flag="--tailscale"
    fi
    if [[ -z "${tailscale_socket}" && -S "$HOME/.tailscaled/tailscaled.sock" ]]; then
      tailscale_socket="$HOME/.tailscaled/tailscaled.sock"
    fi
    T3CODE_TAILSCALE_SOCKET="${tailscale_socket}" \
      node apps/server/dist/bin.mjs pair --base-dir "${t3_home}" --ttl 15m ${tailscale_flag}
    ;;
  log) tail -n 60 "${log_file}" ;;
  *)
    echo "Usage: $0 start|stop|restart|reload|status|pair [--local]|log" >&2
    exit 1
    ;;
esac
