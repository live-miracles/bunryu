#!/usr/bin/env bash
# abl.sh METHOD PATH [JSON_BODY]: one call to the REST API of an AJA BRIDGE LIVE, e.g. abl.sh GET pipelines
# Prints the JSON with secrets masked and fails on 4xx/5xx. Settings: see SKILL.md, "Connect".
set -euo pipefail
umask 077
conf="${XDG_CONFIG_HOME:-$HOME/.config}/abl.env"
# shellcheck disable=SC1090
[ -f "$conf" ] && . "$conf"
: "${ABL_URL:?set it to https://<address of the encoder>, or put it in $conf}"
: "${ABL_USER:?put the login in $conf}" "${ABL_PASSWORD:?put the login in $conf}"
[ $# -ge 2 ] || {
  sed -n '2,3p' "$0" >&2; exit 2
}
method=$1 path=${2#/} body=${3-}

case "/$path" in
  *[!A-Za-z0-9/_.?=\&,-]* | *//* | */.*)
    echo "abl.sh: unexpected characters in the path" >&2; exit 2
    ;;
  /system/reinstall-state*) ;;
  /system/reboot* | /system/shutdown* | /system/restart-service* | /system/reinstall*)
    [ "${ABL_ALLOW_POWER:-}" = yes ] || {
      echo "abl.sh: $path takes the whole encoder down, even as a GET" >&2; exit 2
    }
    ;;
esac
if [ "$method" != GET ] && [[ $path =~ ^pipelines/?(\?|$) ]]; then
  echo "abl.sh: this replaces every pipeline on the encoder; use 'pipeline' instead" >&2; exit 2
fi

# The certificate is self-signed: trust the key seen first, and refuse any other one from then on
if [ -z "${ABL_PIN:-}" ]; then
  host=${ABL_URL#https://} host=${host%%/*}
  case $host in *:*) ;; *) host=$host:443 ;; esac
  ABL_PIN=$(openssl s_client -connect "$host" < /dev/null 2> /dev/null | openssl x509 -pubkey -noout \
    | openssl pkey -pubin -outform der | openssl dgst -sha256 -binary | base64)
  mkdir -p "$(dirname "$conf")"
  printf 'ABL_PIN=%q\n' "$ABL_PIN" >> "$conf"
fi

quoted() { printf '%s' "$1" | sed 's/[\\"]/\\&/g'; }
args=(-sSk --fail-with-body --pinnedpubkey "sha256//$ABL_PIN" -m 20 -X "$method" -H 'content-type: application/json')
[ -n "$body" ] && args+=(--data-binary @-)
rc=0
out=$(printf '%s' "$body" | curl "${args[@]}" "${ABL_URL%/}/api/$path" \
  -K <(printf 'user = "%s:%s"\n' "$(quoted "$ABL_USER")" "$(quoted "$ABL_PASSWORD")")) || rc=$?

# An RTMP address holds a stream key, as an input even in place of the host, and maybe a login
case $out in
  '{'* | '['*)
    jq 'walk(
      if type == "object" then with_entries(
        if (.key | test("passphrase|streamid|password|username|codestream|key$"; "i")) and .value != "" and .value != null
        then .value = "<hidden>" else . end)
      elif type == "string" then
        gsub("(?<s>rtmps?)://([^/\\s]*@)?(?<h>[^/\\s]+)/\\S*"; "\(.s)://\(.h)/<hidden>")
        | gsub("(?<s>rtmps?)://[^/\\s]+(?=\\s|$)"; "\(.s)://<hidden>")
      else . end)' <<< "$out"
    ;;
  ?*) printf '%s\n' "$out" ;;
esac
exit "$rc"
