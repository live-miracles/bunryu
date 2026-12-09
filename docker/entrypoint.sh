#!/usr/bin/env bash
# Container entrypoint: prepares /data on first start, then supervises the
# three processes that the native install runs as systemd units.
#
# - bunryu (Node.js control plane) starts first.
# - SRS starts only after http://127.0.0.1:8080/api/ready answers, on every
#   (re)start, like srs.service's ExecStartPre gate.
# - goryu starts after SRS.
# Each process is restarted 2 s after it exits (RestartSec=2 in systemd), and
# every start/exit is logged with its status. On SIGTERM the relay and SRS are
# stopped before the control plane, which stops its FFmpeg outputs.
#
# Exit status 78 from the control plane means a failure only an operator can fix
# (a database of another schema version), as in bunryu.service's
# RestartPreventExitStatus=78: it is not restarted, SRS and the relay are not
# started, and the container stays up (unhealthy) with the message in its log.
set -uo pipefail
# Files the app creates (database, HLS previews, diagnostics) are private, as
# with UMask=0077 in the systemd units.
umask 077

DATA_DIR=/data
APP_DIR=/app
PORT=8080
RESTART_DELAY_S=2
READY_TIMEOUT_S=60
# Created by the bunryu supervisor when the control plane exits with status 78.
REFUSED_FLAG=/tmp/bunryu-refused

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
    local srs_pass relay_pass new_pass
    new_pass="$(random_secret)"
    srs_pass="$new_pass"
    relay_pass="$new_pass"
    if [[ -f srs.conf ]]; then
        srs_pass="$(sed -n 's/^[[:space:]]*passphrase[[:space:]]\{1,\}\(.*\);[[:space:]]*$/\1/p' srs.conf | head -1)"
    fi
    if [[ -f goryu.json ]]; then
        relay_pass="$(node -e 'const c=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));process.stdout.write(c.passphrase||"");' goryu.json)"
    fi
    if [[ "$srs_pass" == bunryu-default-srt-passphrase || "$relay_pass" == bunryu-default-srt-passphrase ]]; then
        srs_pass="$new_pass"
        relay_pass="$new_pass"
    fi
    cp "$APP_DIR/srs.conf" srs.conf
    cp "$APP_DIR/goryu.json" goryu.json
    node -e 'const fs=require("fs");const [p,pass]=process.argv.slice(1);fs.writeFileSync(p,fs.readFileSync(p,"utf8").replace(/^([ \t]*passphrase[ \t]+).*;/m,(_,prefix)=>prefix+pass+";"));' \
        srs.conf "$srs_pass"
    node -e 'const fs=require("fs");const [p,pass]=process.argv.slice(1);const c=JSON.parse(fs.readFileSync(p,"utf8"));c.passphrase=pass;fs.writeFileSync(p,JSON.stringify(c,null,4)+"\n");' \
        goryu.json "$relay_pass"

    # The entrypoint owns only the port and the paths; any other key already in the
    # volume's bunryu.json stays. A dashboard_password left by an older image is
    # removed: the app no longer reads it, and it would keep the password in plain text.
    node -e '
const fs = require("fs");
const [p] = process.argv.slice(1);
let c = null;
try {
    c = JSON.parse(fs.readFileSync(p, "utf8"));
} catch (e) {
    if (e.code !== "ENOENT") console.error("Config: " + p + " is not valid JSON (" + e.message + "); starting from the defaults");
}
if (!c || typeof c !== "object" || Array.isArray(c)) {
    c = {
        output_watchdog: {
            warmup_ms: 90000,
            stall_ms: 45000,
            interval_ms: 5000,
            socket_warmup_ms: 15000,
            socket_grace_ms: 30000,
        },
    };
}
Object.assign(c, {
    port: 8080,
    database_path: "/data/db.sqlite",
    srs_config_path: "/data/srs.conf",
    ffmpeg_path: "/usr/local/bin/ffmpeg",
    ffprobe_path: "/usr/local/bin/ffprobe",
});
delete c.dashboard_password;
fs.writeFileSync(p, JSON.stringify(c, null, 4) + "\n", { mode: 0o600 });
' bunryu.json
    chmod 600 bunryu.json
    chmod 640 srs.conf goryu.json
}

# Returns 2 (stop supervising) once the control plane has refused to start.
wait_ready() {
    local i
    for ((i = 0; i < READY_TIMEOUT_S; i++)); do
        [[ -e "$REFUSED_FLAG" ]] && return 2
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
    local child="" stopping=0 status again gate_status
    trap 'stopping=1; [[ -n "$child" ]] && kill -TERM "$child" 2> /dev/null' TERM INT
    while ((! stopping)); do
        "$gate"
        gate_status=$?
        if ((gate_status == 2)); then
            log "$name: not starting, the control plane refused to start (see its error above)"
            break
        elif ((gate_status != 0)); then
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
        if [[ "$name" == bunryu ]] && ((status == 78)); then
            log "ERROR: $name: exited with status 78: it cannot start until an operator acts (see its error above); not restarting"
            touch "$REFUSED_FLAG"
            break
        fi
        log "$name: exited with status $status; restarting in ${RESTART_DELAY_S}s"
        child=""
        sleep "$RESTART_DELAY_S" &
        wait $! 2> /dev/null
    done
    exit 0
}

rm -f "$REFUSED_FLAG"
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
    log "shutdown requested; stopping relay and SRS, then the control plane"
    kill -TERM "$relay_pid" "$srs_pid" 2> /dev/null
    wait "$relay_pid" "$srs_pid" 2> /dev/null
    kill -TERM "$app_pid" 2> /dev/null
    wait "$app_pid" 2> /dev/null
    log "all processes stopped"
    exit 0
}
trap shutdown TERM INT

wait
# Every supervisor has returned only when the control plane refused to start.
# Stay up, unhealthy, until stopped, instead of exiting into the restart policy.
if [[ -e "$REFUSED_FLAG" ]]; then
    log "control plane refused to start; waiting to be stopped (fix the cause, then restart the container)"
    sleep infinity &
    wait $!
fi
