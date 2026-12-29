#!/usr/bin/env bash
# Package, locally code-sign, and atomically deploy T3 Code (Privacy).app to this Mac
# and any remote macOS clients (e.g. MBA over LAN or Tailscale SSH) with minimal downtime.
#
# Examples:
#   scripts/fork-deploy.sh                          # build, package, sign, deploy MBP + MBA
#   scripts/fork-deploy.sh --skip-build             # reuse dist/, package + sign + deploy
#   scripts/fork-deploy.sh --skip-package           # re-sign/re-deploy existing release/.app
#   scripts/fork-deploy.sh --local-only             # deploy to MBP /Applications only
#   scripts/fork-deploy.sh --remote mba-ts          # deploy to a specific SSH host
#   scripts/fork-deploy.sh --reload-server          # also reload launchd server in-place
set -euo pipefail

repo_root="$(cd "$(dirname "$0")/.." && pwd)"
cd "${repo_root}"

app_name="T3 Code (Privacy).app"
app_proc="T3 Code (Privacy)"
target_dir="/Applications"
staged_app="${repo_root}/release/mac-arm64/${app_name}"
sign_identity="${T3CODE_LOCAL_SIGN_IDENTITY:-T3 Code Privacy Local}"
remote_hosts_arg="${T3CODE_DEPLOY_REMOTES:-auto}"
skip_build=0
skip_package=0
skip_sign=0
local_only=0
reload_server=0
build_version=""

usage() {
  cat <<'EOF'
Usage: scripts/fork-deploy.sh [options]
  --skip-build          Skip `vp run build:desktop`
  --skip-package        Skip `dist:desktop:artifact` (reuse release/mac-arm64/*.app)
  --skip-sign           Keep ad-hoc signature instead of local Code Signing identity
  --build-version VER   Explicit app version (default: <latest-vTag>-preview.YYYYMMDD.1)
  --identity NAME       Keychain Code Signing identity (default: "T3 Code Privacy Local")
  --local-only          Deploy to this Mac only (skip remote SSH hosts)
  --remote HOST[,HOST]  Comma-separated SSH hosts (default: auto -> mba, fallback mba-ts)
  --reload-server       Reload local launchd server in-place (`scripts/fork-serve.sh reload`)
  -h, --help            Show this help
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --skip-build) skip_build=1; shift ;;
    --skip-package) skip_package=1; skip_build=1; shift ;;
    --skip-sign) skip_sign=1; shift ;;
    --build-version) build_version="${2:?missing version}"; shift 2 ;;
    --identity) sign_identity="${2:?missing identity}"; shift 2 ;;
    --local-only|--no-remote) local_only=1; shift ;;
    --remote) remote_hosts_arg="${2:?missing host}"; shift 2 ;;
    --reload-server) reload_server=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "Unknown option: $1" >&2; usage >&2; exit 1 ;;
  esac
done

resolve_build_version() {
  if [[ -n "${build_version}" ]]; then
    echo "${build_version}"
    return
  fi
  local base_version=""
  local tag=""
  tag="$(git describe --tags --abbrev=0 --match 'v[0-9]*' HEAD 2>/dev/null || true)"
  if [[ -n "${tag}" ]]; then
    base_version="${tag#v}"
    base_version="${base_version%%-*}"
  else
    base_version="$(node -p 'require("./apps/desktop/package.json").version.split("-")[0]')"
  fi
  # `-preview.YYYYMMDD.1` preserves production Privacy branding while omitting app-update.yml
  # so the fork never auto-updates back to official upstream releases.
  echo "${base_version}-preview.$(date +%Y%m%d).1"
}

resolve_remote_hosts() {
  if [[ "${local_only}" -eq 1 ]]; then
    return 0
  fi
  if [[ "${remote_hosts_arg}" == "auto" ]]; then
    # Prefer direct LAN SSH (`mba`), falling back to Tailscale (`mba-ts`).
    if ssh -o BatchMode=yes -o ConnectTimeout=3 mba true 2>/dev/null; then
      echo "mba"
    elif ssh -o BatchMode=yes -o ConnectTimeout=5 mba-ts true 2>/dev/null; then
      echo "mba-ts"
    else
      echo "WARN: neither 'mba' nor 'mba-ts' is reachable over SSH; skipping remote deploy." >&2
    fi
    return 0
  fi
  tr ',' '\n' <<< "${remote_hosts_arg}" | sed '/^$/d'
}

atomic_swap_script() {
  cat <<'EOF'
set -euo pipefail
APP_NAME="T3 Code (Privacy).app"
APP_PROC="T3 Code (Privacy)"
TARGET_DIR="/Applications"
FINAL_APP="${TARGET_DIR}/${APP_NAME}"
STAGE_APP="${TARGET_DIR}/.t3-code-privacy-app.staging"
OLD_APP="${TARGET_DIR}/.t3-code-privacy-app.old"

if [[ ! -d "${STAGE_APP}" ]]; then
  echo "Staging bundle missing: ${STAGE_APP}" >&2
  exit 1
fi

is_app_running() {
  [[ "$(osascript -e "application \"${APP_PROC}\" is running" 2>/dev/null || echo false)" == "true" ]]
}

was_running=0
if is_app_running; then
  was_running=1
  osascript -e "tell application \"${APP_PROC}\" to quit" >/dev/null 2>&1 || true
  deadline=$((SECONDS + 15))
  while is_app_running; do
    if ((SECONDS >= deadline)); then
      echo "ERROR: ${APP_PROC} did not exit within 15s; please quit it and re-run." >&2
      exit 1
    fi
    sleep 0.25
  done
  # Let Electron helper processes finish exiting before replacing the bundle.
  sleep 0.5
fi

rm -rf "${OLD_APP}"
if [[ -d "${FINAL_APP}" ]]; then
  mv "${FINAL_APP}" "${OLD_APP}"
fi
if ! mv "${STAGE_APP}" "${FINAL_APP}"; then
  [[ -d "${OLD_APP}" ]] && mv "${OLD_APP}" "${FINAL_APP}" || true
  exit 1
fi
rm -rf "${OLD_APP}"

xattr -dr com.apple.quarantine "${FINAL_APP}" 2>/dev/null || true
lsregister="/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister"
if [[ -x "${lsregister}" ]]; then
  "${lsregister}" -f "${FINAL_APP}" >/dev/null 2>&1 || true
fi

installed_version="$(defaults read "${FINAL_APP}/Contents/Info.plist" CFBundleShortVersionString 2>/dev/null || echo unknown)"
codesign --verify --deep --strict "${FINAL_APP}"

if [[ "${was_running}" -eq 1 ]]; then
  open -a "${FINAL_APP}"
  echo "Swapped and relaunched ${FINAL_APP} (${installed_version})."
else
  echo "Swapped ${FINAL_APP} (${installed_version}, was not running)."
fi
EOF
}

version="$(resolve_build_version)"

# Old global pnpm (<11.28.4) fails with ENOEXEC when auto-switching to pnpm 12's shebang-less shim.
# Provide a working pnpm wrapper matching package.json#packageManager so `vp install --prod` succeeds.
ensure_working_pnpm() {
  if pnpm --version >/dev/null 2>&1; then
    return 0
  fi
  local pm_spec
  pm_spec="$(node -p 'require("./package.json").packageManager')"
  local pm_ver="${pm_spec#pnpm@}"
  local shim_dir
  shim_dir="$(mktemp -d)"
  trap 'rm -rf "'"${shim_dir}"'"' EXIT
  local cached_mjs="$HOME/Library/pnpm/.tools/pnpm/${pm_ver}/node_modules/pnpm/bin/pnpm.mjs"
  if [[ -f "${cached_mjs}" ]]; then
    cat > "${shim_dir}/pnpm" <<EOF
#!/usr/bin/env bash
exec node "${cached_mjs}" "\$@"
EOF
  else
    cat > "${shim_dir}/pnpm" <<EOF
#!/usr/bin/env bash
exec npx -y "${pm_spec}" "\$@"
EOF
  fi
  chmod +x "${shim_dir}/pnpm"
  export PATH="${shim_dir}:${PATH}"
}

ensure_working_pnpm

if [[ "${skip_build}" -eq 0 ]]; then
  echo "==> Building server, web, and desktop bundles..."
  T3CODE_TELEMETRY_ENABLED=false ./node_modules/.bin/vp run build:desktop
fi

if [[ "${skip_package}" -eq 0 ]]; then
  echo "==> Packaging macOS arm64 app bundle (${version})..."
  T3CODE_TELEMETRY_ENABLED=false \
  T3CODE_DESKTOP_REUSE_RESOURCE_MONITOR=true \
    ./node_modules/.bin/vp run dist:desktop:artifact \
      --platform mac \
      --target dir \
      --arch arm64 \
      --build-version "${version}" \
      --skip-build
fi

if [[ ! -d "${staged_app}" ]]; then
  echo "Packaged app bundle not found at ${staged_app}" >&2
  exit 1
fi

if [[ "${skip_sign}" -eq 0 && "${sign_identity}" != "-" ]]; then
  if security find-identity -p codesigning | grep -Fq "\"${sign_identity}\""; then
    echo "==> Signing with local identity \"${sign_identity}\"..."
    node "${repo_root}/scripts/fork-sign-local.mjs" "${staged_app}" "${sign_identity}"
  else
    echo "WARN: Code Signing identity \"${sign_identity}\" not found in Keychain; leaving ad-hoc signature." >&2
  fi
fi

echo "==> Staging and swapping locally on $(hostname)..."
local_stage="${target_dir}/.t3-code-privacy-app.staging"
rsync -a --delete "${staged_app}/" "${local_stage}/"
bash -s < <(atomic_swap_script)

remote_hosts=()
while IFS= read -r host; do
  [[ -n "${host}" ]] && remote_hosts+=("${host}")
done < <(resolve_remote_hosts)

for host in "${remote_hosts[@]}"; do
  echo "==> Pre-staging app bundle to ${host} (no interruption during transfer)..."
  remote_stage="${target_dir}/.t3-code-privacy-app.staging"
  rsync -az --delete "${staged_app}/" "${host}:${remote_stage}/"
  echo "==> Performing atomic swap on ${host}..."
  ssh "${host}" bash -s < <(atomic_swap_script)
done

if [[ "${reload_server}" -eq 1 ]]; then
  echo "==> Reloading local launchd server..."
  "${repo_root}/scripts/fork-serve.sh" reload
fi

echo "Done! Deployed ${app_name} (${version})."
