#!/usr/bin/env bash
# Container entrypoint: prepares /data on first start, then supervises the
# three processes that the native install runs as systemd units.
#
# - bunryu (Node.js control plane) starts first.
# - SRS and goryu each start only after http://127.0.0.1:8080/api/ready answers, on
#   every (re)start, like their units' ExecStartPre gate.
# Each process is restarted 2 s after it exits (RestartSec=2 in systemd), and
# every start/exit is logged with its status. On SIGTERM Goryu and SRS are
# stopped before the control plane, which stops its FFmpeg outputs.
#
# Unlike bunryu.service, exit status 78 (a failure only an operator can fix) is
# restarted like any other exit: the image is for trying Bunryu, and the error
# repeats in the container log until the cause is fixed.
set -uo pipefail
# Files the app creates (database, HLS previews, diagnostics) are private, as
# with UMask=0077 in the systemd units.
umask 077
# SRS refuses to start when max_connections (srs.conf) does not fit the open file limit, and
# newer Docker versions give a container 1024 (the systemd units raise it too).
ulimit -n 65536 || echo "[entrypoint] could not raise the open file limit from $(ulimit -n); SRS may refuse to start" >&2

DATA_DIR=/data
APP_DIR=/app
PORT=8080
RESTART_DELAY_S=2
READY_TIMEOUT_S=60

log() {
  echo "$(date -u +%Y-%m-%dT%H:%M:%SZ) [entrypoint] $*"
}

random_secret() {
  head -c 24 /dev/urandom | base64 | tr -dc 'A-Za-z0-9'
}

prepare_data() {
  mkdir -p "$DATA_DIR/objs"
  chmod 750 "$DATA_DIR"
  cd "$DATA_DIR" || exit 1

  # The RTMP port is not kept in the volume: it has to match the port published on the
  # container, so it comes from the same place, the container's settings (BUNRYU_RTMP_PORT).
  local rtmp_port
  rtmp_port="$(bash "$APP_DIR/scripts/rtmp-port.sh" < "$APP_DIR/srs.conf")" || exit 1
  log "RTMP port: $rtmp_port"

  # Dashboard password: BUNRYU_DASHBOARD_PASSWORD, which the app hashes into an
  # empty database (see the Authentication section of docs/3-operations/1-security.md),
  # so it matters exactly when there is no database yet. The image is for trying
  # Bunryu, so without one a random password is generated and printed once to the
  # container log (the native installer never does; see the design decision
  # "The initial dashboard password is supplied..." and its Docker exception).
  # A supplied password is never logged or written to a file.
  if [[ ! -s db.sqlite ]]; then
    if [[ -z "${BUNRYU_DASHBOARD_PASSWORD:-}" ]]; then
      BUNRYU_DASHBOARD_PASSWORD="$(random_secret)"
      export BUNRYU_DASHBOARD_PASSWORD
      log "================================================================"
      log "No BUNRYU_DASHBOARD_PASSWORD was set; generated the dashboard password:"
      log ""
      log "    $BUNRYU_DASHBOARD_PASSWORD"
      log ""
      log "Shown once, on this first start. Change it in Settings > Change Password."
      log "================================================================"
    # The same minimum as the installer and the dashboard's password change.
    elif [[ ${#BUNRYU_DASHBOARD_PASSWORD} -lt 12 ]]; then
      log "ERROR: BUNRYU_DASHBOARD_PASSWORD must be at least 12 characters"
      exit 1
    fi
  fi

  # SRT passphrase: generated on first start, kept afterwards. The configs are
  # refreshed from the image on every start (like a reinstall) so an image
  # upgrade picks up config changes; only the passphrase carries over.
  local srt_pass=""
  if [[ -f goryu.json ]]; then
    srt_pass="$(node -e 'const c=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));process.stdout.write(c.passphrase||"");' goryu.json)"
  fi
  if [[ -z "$srt_pass" ]]; then
    srt_pass="$(random_secret)"
  fi
  sed -E "s/^listen[[:space:]].*/listen              $rtmp_port;/" "$APP_DIR/srs.conf" > srs.conf
  cp "$APP_DIR/goryu.json" goryu.json
  node -e 'const fs=require("fs");const [p,pass]=process.argv.slice(1);const c=JSON.parse(fs.readFileSync(p,"utf8"));c.passphrase=pass;fs.writeFileSync(p,JSON.stringify(c,null,4)+"\n");' \
    goryu.json "$srt_pass"

  # The entrypoint owns only the port and the paths; any other key already in the
  # volume's bunryu.json stays.
  node -e '
const fs = require("fs");
const [p] = process.argv.slice(1);
let c = null;
try {
    c = JSON.parse(fs.readFileSync(p, "utf8"));
} catch (e) {
    if (e.code !== "ENOENT") console.error("Config: " + p + " is not valid JSON (" + e.message + "); starting a new one");
}
if (!c || typeof c !== "object" || Array.isArray(c)) {
    c = {};
}
Object.assign(c, {
    port: 8080,
    database_path: "/data/db.sqlite",
    srs_config_path: "/data/srs.conf",
    ffmpeg_path: "/usr/local/bin/ffmpeg",
    ffprobe_path: "/usr/local/bin/ffprobe",
});
fs.writeFileSync(p, JSON.stringify(c, null, 4) + "\n", { mode: 0o600 });
' bunryu.json
  chmod 600 bunryu.json
  chmod 640 srs.conf goryu.json
}

wait_ready() {
  local i
  for ((i = 0; i < READY_TIMEOUT_S; i++)); do
    # `stopping` is the calling supervise()'s local (bash dynamic scope).
    ((stopping)) && return 1
    curl -fsS "http://127.0.0.1:$PORT/api/ready" > /dev/null 2>&1 && return 0
    sleep 1
  done
  return 1
}

no_gate() {
  return 0
}

# supervise <name> <gate-function> <command...>
supervise() {
  local name="$1" gate="$2"
  shift 2
  local child="" stopping=0 status again
  trap 'stopping=1; [[ -n "$child" ]] && kill -TERM "$child" 2> /dev/null' TERM INT
  while ((! stopping)); do
    if ! "$gate"; then
      ((stopping)) && break
      log "$name: control plane not ready after ${READY_TIMEOUT_S}s; retrying"
      continue
    fi
    log "$name: starting"
    "$@" &
    child=$!
    # A signal that landed before $child was set killed nothing.
    ((stopping)) && kill -TERM "$child" 2> /dev/null
    wait "$child"
    status=$?
    # A trapped signal interrupts wait; wait again for the real exit.
    if ((stopping)); then
      wait "$child" 2> /dev/null
      again=$?
      ((again != 127)) && status=$again
      log "$name: stopped (status $status)"
      break
    fi
    log "$name: exited with status $status; restarting in ${RESTART_DELAY_S}s"
    child=""
    sleep "$RESTART_DELAY_S" &
    wait $! 2> /dev/null
  done
  exit 0
}

prepare_data

supervise bunryu no_gate node "$APP_DIR/dist/index.js" &
app_pid=$!
# SRS and goryu parse internet traffic; the initial dashboard password is the control
# plane's only, so it stays out of their environment.
supervise srs wait_ready env -u BUNRYU_DASHBOARD_PASSWORD /usr/local/bin/srs -c "$DATA_DIR/srs.conf" &
srs_pid=$!
supervise goryu wait_ready env -u BUNRYU_DASHBOARD_PASSWORD LD_LIBRARY_PATH=/usr/local/lib/bunryu-srt /usr/local/bin/goryu "$DATA_DIR/goryu.json" &
relay_pid=$!

shutdown() {
  log "shutdown requested; stopping Goryu and SRS, then the control plane"
  kill -TERM "$relay_pid" "$srs_pid" 2> /dev/null
  wait "$relay_pid" "$srs_pid" 2> /dev/null
  kill -TERM "$app_pid" 2> /dev/null
  wait "$app_pid" 2> /dev/null
  log "all processes stopped"
  exit 0
}
trap shutdown TERM INT

wait
