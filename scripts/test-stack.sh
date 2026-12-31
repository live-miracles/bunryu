#!/usr/bin/env bash
# Isolated Bunryu test stack: own SRS and Goryu, own control plane, fresh DB, fake
# output ffmpeg. Never touches a developer's own `npm run dev` (8080/1985).
# Usage: scripts/test-stack.sh start | status | publish <key> [rtmp|srt] [pattern] | unpublish <key>
#        | flood on|off | shot <png> [js] [waitMs] | eval <js> [waitMs] | serve app|srs|goryu | stop
# PORT_OFFSET=2000 (a multiple of 1000) on every call runs a second stack beside this one, on
# other ports and in another WORK (scripts/stack-env.ts has both).
# BACKUP=1 start turns the backup input on and publishes to both inputs, <key> and back_<key>.
# The stack's pipeline is of input type RTMP: `publish <key> srt` is an ignored publisher until its
# type is changed (POST /api/pipelines/1 with mainType or backupType, no output in use).
set -euo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
REPO=$(cd "$HERE/.." && pwd)
stack_env=$(node "$HERE/stack-env.ts")
eval "$stack_env"
PORTS="$APP_PORT $HOOK_PORT $RTMP_PORT $API_PORT $SRT_PORT $SRT_READER_PORT $GORYU_STATUS_PORT $CDP_PORT"
B=http://127.0.0.1:$APP_PORT
# start overwrites bunryu.json/srs.conf/goryu.json and deletes db.sqlite* in $WORK, so it
# must never point at the repo (that would wipe a developer's real config and DB).
case "$(realpath -m "$WORK")" in
  "$REPO" | "$REPO"/*)
    echo "WORK must be outside the repo ($REPO)"
    exit 1
    ;;
esac
mkdir -p "$WORK/objs"
WORK_DIR=$(realpath "$WORK")

# Launch detached with stdout/stderr/stdin fully redirected, so callers that pipe
# this script's output (| tail) are not kept waiting by the background process.
bg() {
  local log=$1
  shift
  (
    cd "$WORK"
    exec nohup "$@"
  ) >> "$log" 2>&1 < /dev/null &
}

listener() { lsof -ti:"$1" -sTCP:LISTEN 2> /dev/null || true; }
udp_listener() { lsof -ti "udp:$1" 2> /dev/null || true; }

# The pids of this stack's own processes on a port. Every process of a stack runs in its $WORK
# (`bg`), so another stack on the same port, or anything else, is never taken for this one.
own() {
  local pid
  for pid in $(listener "$1") $(udp_listener "$1"); do
    [ "$(readlink "/proc/$pid/cwd")" != "$WORK_DIR" ] || echo "$pid"
  done
}

# Starts one server of the stack on the files `start` wrote. The stack has no supervisor, so a
# scenario that kills one brings it back with `serve`.
serve() {
  case "$1" in
    app) PORT=$APP_PORT DATABASE_PATH="$WORK/db.sqlite" BUNRYU_DASHBOARD_PASSWORD=admin bg "$WORK/app.log" node "$REPO/src/index.ts" ;;
    srs) bg "$WORK/srs.out" "$REPO/objs/srs" -c "$WORK/srs.conf" ;;
    goryu) bg "$WORK/goryu.log" env LD_LIBRARY_PATH="$REPO/objs/lib" "$REPO/objs/goryu" "$WORK/goryu.json" ;;
    *)
      echo "serve app|srs|goryu"
      exit 2
      ;;
  esac
}

# A test encoder publishing to <key> on the stack's SRS or Goryu, tracked by $WORK/<name>.pid so `stop`
# (and `unpublish`) end it by pid. Args: name key [rtmp|srt] [lavfi pattern].
publish() {
  local name=$1 key=$2 proto=${3:-rtmp} pattern=${4:-testsrc} fmt=flv
  local url="rtmp://127.0.0.1:$RTMP_PORT/live/$key"
  if [ "$proto" = srt ]; then
    fmt=mpegts
    url="srt://127.0.0.1:$SRT_PORT?streamid=$key&passphrase=$(python3 -c "import json;print(json.load(open('$WORK/goryu.json'))['passphrase'])")&pbkeylen=16"
  fi
  bg "$WORK/$name.log" "$REPO/objs/ffmpeg" -re -f lavfi -i "$pattern=size=640x360:rate=25" -f lavfi -i sine=frequency=440 \
    -c:v libx264 -preset ultrafast -tune zerolatency -b:v 800k -g 50 -c:a aac -b:a 64k -f $fmt "$url"
  echo $! > "$WORK/$name.pid"
}

# The pid/log name of the encoder for <key>: `pub` for the stack's own key (scripts/test-faults.mjs
# reads pub.pid), `pub-<key>` for any other.
pubname() { if [ "$1" = "$(cat "$WORK/key" 2> /dev/null)" ]; then echo pub; else echo "pub-$1"; fi; }

# Waits (up to 5 s) for the encoder to exit.
unpublish() {
  local pid
  [ -f "$WORK/$1.pid" ] || return 0
  pid=$(cat "$WORK/$1.pid")
  kill "$pid" 2> /dev/null || true
  for _ in $(seq 50); do
    kill -0 "$pid" 2> /dev/null || break
    sleep 0.1
  done
  rm -f "$WORK/$1.pid"
}

# public/js and public/output.css are gitignored build output; package.json owns the build.
# Quiet unless the build fails.
build_frontend() {
  local log
  log=$(cd "$REPO" && npm run -s build:frontend 2>&1) || {
    echo "$log"
    return 1
  }
}

# Rebuilds the dashboard, starts the headless Chrome if needed, then loads the page afresh,
# so a shot always shows the current source.
cdp() {
  build_frontend
  if [ -z "$(own "$CDP_PORT")" ]; then
    bg "$WORK/chrome.log" google-chrome --headless=new --no-sandbox --disable-gpu --remote-debugging-port="$CDP_PORT" \
      --user-data-dir="$WORK/chrome-profile" --window-size=1500,1000 about:blank
    sleep 3
  fi
  node "$HERE/test-stack-cdp.ts" "$@"
}

health() {
  curl -s -m 5 -b "$WORK/cj" "$B/api/health" | python3 -c "
import sys,json
d=json.load(sys.stdin)
for pid,p in d['pipelines'].items():
    print('pipeline',pid,'input',{k:p['input'][k] for k in ('connected',)})
    for k,v in p['outputs'].items():
        print(' ',k,v['status'],v['bitrateKbps'],(v['warningReason'] or '')[:100]+(' (reads '+v['renditionId']+')' if v.get('renditionId') else ''))
    for k,v in p.get('sharedEncodes',{}).items():
        print('  shared encode',k,v['status'],'ready',v.get('ready'),'readers',v.get('readers'),(v['warningReason'] or '')[:100])
    print('  alerts',[(a['severity'],a['code']) for a in p['alerts']])"
}

case "${1:-}" in
  start)
    # A stack on other ports may still run in this directory, when WORK is set by hand.
    other=$(sed -n 's/^{ "port": \([0-9]*\),.*/\1/p' "$WORK/bunryu.json" 2> /dev/null || true)
    [ -z "$other" ] || [ "$other" = "$APP_PORT" ] || [ -z "$(own "$other")" ] || {
      echo "another stack (app port $other) runs in $WORK - stop it, or use another WORK"
      exit 1
    }
    for port in $PORTS; do
      [ -z "$(listener "$port")$(udp_listener "$port")" ] || {
        if [ -n "$(own "$port")" ]; then
          echo "port $port already in use - run 'stop' first"
        else
          echo "port $port already in use by something else - use another PORT_OFFSET"
        fi
        exit 1
      }
    done
    avail=$(awk '/MemAvailable/ {print int($2/1024)}' /proc/meminfo)
    [ -x "$REPO/objs/goryu" ] || {
      echo "objs/goryu is missing: run npm run dev-install"
      exit 1
    }
    [ "$avail" -ge 1500 ] || [ -n "${FORCE:-}" ] || {
      echo "only ${avail}MB available; the stack needs ~1GB (FORCE=1 to override)"
      exit 1
    }
    build_frontend
    # FAST_WATCHDOG=1 shortens the stall watchdog (20 s warm-up, 15 s stall) so the
    # fault scenarios of test-faults.mjs finish in minutes, not tens of minutes.
    if [ -n "${FAST_WATCHDOG:-}" ]; then
      WATCHDOG='"warmup_ms": 20000, "stall_ms": 15000, "interval_ms": 2000'
    else
      WATCHDOG='"warmup_ms": 90000, "stall_ms": 45000, "interval_ms": 5000'
    fi
    cat > "$WORK/bunryu.json" << JSON
{ "port": $APP_PORT, "hook_port": $HOOK_PORT, "database_path": "./db.sqlite", "srs_config_path": "./srs.conf",
  "ffmpeg_path": "$WORK/ffmpeg-shim.sh", "ffprobe_path": "$REPO/objs/ffprobe",
  "output_watchdog": { $WATCHDOG,
                       "socket_warmup_ms": 3600000, "socket_grace_ms": 3600000 } }
JSON
    sed -e "s/^listen .*/listen              $RTMP_PORT;/" \
      -e "s/listen          127.0.0.1:1985;/listen          127.0.0.1:$API_PORT;/" \
      -e "s#127.0.0.1:8082#127.0.0.1:$HOOK_PORT#g" "$REPO/srs.conf" > "$WORK/srs.conf"
    sed -e "s/10081/$SRT_PORT/" -e "s/10008/$SRT_READER_PORT/" -e "s/8081/$GORYU_STATUS_PORT/" \
      -e "s#127.0.0.1:8082#127.0.0.1:$HOOK_PORT#" "$REPO/goryu.json" > "$WORK/goryu.json"
    # Fake output ffmpeg: destination URL as last arg => healthy copy output
    # (progress on stdout, discontinuity flood on stderr while $WORK/flood exists);
    # anything else (preview) runs the real ffmpeg. Shared encodes are real too:
    # - a shared encode, or a restream into another pipeline, publishes to this stack's own
    #   SRS or Goryu, so it runs the real ffmpeg;
    # - an output that reads one (its input is an internal stream) runs the real
    #   ffmpeg with the destination replaced by /dev/null, so it really reads the
    #   shared encode from SRS (readers, fan-out, restarts are real);
    # - a Switcher (a backup pipeline's republisher, recognised by -output_ts_offset) runs the
    #   real ffmpeg, so a switch really changes what the outputs read;
    # - while $WORK/real-outputs exists every output does that (CPU comparisons);
    # - an output to rtmp://192.0.2.<N>/<name> with $WORK/dest-<N>.port present really
    #   pushes to rtmp://127.0.0.1:<port>/dest/<name> (a destination that
    #   scripts/test-faults.mjs can freeze or black-hole); an srt://192.0.2.<N>:<p>?...
    #   output is redirected the same way to srt://127.0.0.1:<port>?... .
    # - while $WORK/receiver.port exists every RTMP and RTMPS output, whatever its host, really
    #   pushes to rtmp://127.0.0.1:<port>/live/<last part of its URL> (skills/record-bunryu-demo).
    # Real runs use `exec -a` so argv[0] stays the configured ffmpeg_path, which is
    # how the app's startup sweep recognises orphaned ffmpeg processes.
    cat > "$WORK/ffmpeg-shim.sh" << SHIM
#!/bin/bash
last="\${@: -1}"
# A Switcher (it shifts its output timestamps) is real: it carries a backup pipeline's feed.
for a in "\$@"; do
  [ "\$a" = -output_ts_offset ] && exec -a \$0 $REPO/objs/ffmpeg "\$@"
done
case "\$last" in
  rtmp://127.0.0.1:$RTMP_PORT/* | rtmp://localhost:$RTMP_PORT/* | srt://127.0.0.1:$SRT_PORT\?* | srt://localhost:$SRT_PORT\?*)
    exec -a \$0 $REPO/objs/ffmpeg "\$@" ;;
  rtmp://*|rtmps://*|srt://*) ;;
  *) exec -a \$0 $REPO/objs/ffmpeg "\$@" ;;
esac
if [ -s "$WORK/receiver.port" ]; then
  case "\$last" in
    rtmp://*|rtmps://*)
      args=("\$@")
      args[\$((\${#args[@]} - 1))]="rtmp://127.0.0.1:\$(cat "$WORK/receiver.port")/live/\${last##*/}"
      exec -a \$0 $REPO/objs/ffmpeg "\${args[@]}" ;;
  esac
fi
case "\$last" in
  rtmp://192.0.2.*/*)
    n=\${last#rtmp://192.0.2.}; n=\${n%%/*}
    if [ -s "$WORK/dest-\$n.port" ]; then
      args=("\$@")
      args[\$((\${#args[@]} - 1))]="rtmp://127.0.0.1:\$(cat "$WORK/dest-\$n.port")/dest/\${last##*/}"
      exec -a \$0 $REPO/objs/ffmpeg "\${args[@]}"
    fi ;;
esac
case "\$last" in
  srt://192.0.2.*)
    rest=\${last#srt://192.0.2.}; n=\${rest%%[:/?]*}
    if [ -s "$WORK/dest-\$n.port" ]; then
      query=; case "\$last" in *\?*) query="?\${last#*\?}" ;; esac
      args=("\$@")
      args[\$((\${#args[@]} - 1))]="srt://127.0.0.1:\$(cat "$WORK/dest-\$n.port")\$query"
      exec -a \$0 $REPO/objs/ffmpeg "\${args[@]}"
    fi ;;
esac
real=
[ -e "$WORK/real-outputs" ] && real=1
for a in "\$@"; do
  case "\$a" in rtmp://127.0.0.1:$RTMP_PORT/internal/*) real=1 ;; esac
done
if [ -n "\$real" ]; then
  args=("\$@")
  args[\$((\${#args[@]} - 1))]=/dev/null
  exec -a \$0 $REPO/objs/ffmpeg -y "\${args[@]}"
fi
trap 'exit 0' TERM INT
# No fork per tick (bash builtins only): 500 outputs would otherwise fork about 1000
# processes a second and saturate the host, which says nothing about the app.
exec 9<> <(:)
start=\${EPOCHREALTIME/[.,]/}; i=0
while true; do
  us=\$(( \${EPOCHREALTIME/[.,]/} - start ))
  echo "total_size=\$((us/2))"; echo "out_time_ms=\$us"; echo "bitrate=4000.0kbits/s"; echo "progress=continue"
  if [ -e "$WORK/flood" ]; then
    for n in \$(seq 40); do
      i=\$((i+1))
      echo "[aist#0:0/aac @ 0x5c4063a05240] timestamp discontinuity (stream id=256): -14980000, new offset= -\$((5160000+i%3))" >&2
      echo "[vist#0:1/h264 @ 0x62c407ef8200] timestamp discontinuity (stream id=257): 14980000, new offset= -\$((20140000+i%3))" >&2
    done
  fi
  read -t 1 -u 9 || true
done
SHIM
    chmod +x "$WORK/ffmpeg-shim.sh"
    rm -f "$WORK/flood" "$WORK/real-outputs" "$WORK/receiver.port" "$WORK/db.sqlite"* \
      "$WORK"/{app,goryu,chrome,pub*,enc-*}.log "$WORK/srs.out"
    serve app
    # As in production, SRS and Goryu take publishers only once the app is ready.
    for _ in $(seq 40); do
      curl -sf "$B/api/ready" > /dev/null && break
      sleep 1
    done
    serve srs
    serve goryu
    curl -s -c "$WORK/cj" -H 'content-type: application/json' -d '{"password":"admin"}' "$B/api/auth/login"
    echo
    curl -s -b "$WORK/cj" -X POST "$B/api/pipelines" > "$WORK/pipe.json"
    KEY=$(python3 -c "import json;print(json.load(open('$WORK/pipe.json'))['streamKey'])")
    backup=false
    [ -z "${BACKUP:-}" ] || backup=true
    curl -s -b "$WORK/cj" -H 'content-type: application/json' -d "{\"name\":\"Test_Live\",\"mainType\":\"rtmp\",\"backup\":$backup}" \
      "$B/api/pipelines/1" > /dev/null
    echo "$KEY" > "$WORK/key"
    for n in A_YT B_YT A_FB B_FB; do
      curl -s -b "$WORK/cj" -H 'content-type: application/json' \
        -d "{\"name\":\"$n\",\"url\":\"rtmp://192.0.2.10/live/test\"}" "$B/api/pipelines/1/outputs" > /dev/null
    done
    if [ "$backup" = true ]; then
      publish pub "$KEY"
      publish "pub-back_${KEY}" "back_${KEY}" rtmp testsrc2
    else
      publish pub "$KEY"
    fi
    echo "stream key $KEY (backup $backup)"
    sleep 6
    curl -s -b "$WORK/cj" -X POST "$B/api/pipelines/1/outputs/start-all"
    echo
    # With backup on, the Switcher has to publish its stream before the outputs can read it.
    settle=8
    [ "$backup" = false ] || settle=16
    sleep "$settle"
    health
    ;;
  status) health ;;
  publish) publish "$(pubname "${2:?key}")" "$2" "${3:-rtmp}" "${4:-testsrc}" && echo "publishing to $2" ;;
  unpublish)
    unpublish "$(pubname "${2:?key}")"
    echo "stopped publishing to $2"
    ;;
  flood)
    if [ "${2:-}" = on ]; then touch "$WORK/flood"; else rm -f "$WORK/flood"; fi
    echo "flood ${2:-off}"
    ;;
  shot) cdp "${2:?png path}" "${3:-}" "${4:-3000}" ;;
  eval) cdp - "${2:?js}" "${3:-3000}" ;;
  serve) serve "${2:-}" ;;
  stop)
    rm -f "$WORK/flood" "$WORK/real-outputs"
    for port in $PORTS; do
      pids=$(own "$port")
      # shellcheck disable=SC2086 # one PID per word
      [ -z "$pids" ] || kill $pids 2> /dev/null || true
    done
    for f in "$WORK"/pub*.pid; do
      [ ! -f "$f" ] || unpublish "$(basename "$f" .pid)"
    done
    sleep 4
    left=
    for port in $PORTS; do [ -z "$(own "$port")" ] || left="$left $port"; done
    if [ -n "$left" ]; then echo "still open:$left"; else echo "all test ports closed"; fi
    ;;
  *)
    echo "usage: $0 start|status|publish <key> [rtmp|srt] [pattern]|unpublish <key>|flood on|off|shot <png> [js] [waitMs]|eval <js> [waitMs]|serve app|srs|goryu|stop"
    exit 2
    ;;
esac
