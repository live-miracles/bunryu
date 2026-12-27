#!/usr/bin/env bash
# Prints the RTMP port SRS is to listen on, for the installer and the Docker entrypoint:
# BUNRYU_RTMP_PORT when it is set, otherwise the port in the srs.conf given on stdin.
# Fails, with the reason, on a port SRS could not reliably listen on.
#
#   rtmp-port.sh < srs.conf
set -euo pipefail

if [[ -n "${BUNRYU_RTMP_PORT:-}" ]]; then
  port="$BUNRYU_RTMP_PORT"
  from="BUNRYU_RTMP_PORT"
else
  # The top-level `listen [ip:]port;`, not the indented one of http_api.
  port="$(sed -nE 's/^listen[[:space:]]+([^;[:space:]]*:)?([0-9]+)[[:space:]]*;.*/\2/p' | head -n 1)"
  from="the listen line of srs.conf"
fi

fail() {
  echo "ERROR: RTMP port '$port' (from $from) $1. Set another with BUNRYU_RTMP_PORT=<port>." >&2
  exit 1
}

# SRS runs without the right to open ports below 1024. From 32768 the kernel gives ports to
# outgoing connections: one of them could hold the port when SRS restarts.
if [[ ! "$port" =~ ^[1-9][0-9]{3,4}$ ]] || ((port < 1024 || port > 32767)); then
  fail "is not a number from 1024 to 32767"
fi
# The TCP ports of the other listeners on the host: SRS's API, the dashboard, Goryu's status, the hooks.
case "$port" in
  1985 | 8080 | 8081 | 8082) fail "is used by Bunryu itself" ;;
esac
echo "$port"
