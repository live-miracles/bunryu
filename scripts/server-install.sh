#!/usr/bin/env bash
# One-shot native setup for a Linux server.
# Installs Node.js 26, FFmpeg 7.1, SRS 7.0, goryu, builds the app,
# and registers systemd services that start on boot.
#
# Usage:
#   sudo git clone https://github.com/live-miracles/bunryu /opt/bunryu
#   sudo bash /opt/bunryu/scripts/server-install.sh
#
# A fresh install (no database yet, or one being wiped) needs the initial
# dashboard password. The installer asks for it, or, for an unattended install,
# takes BUNRYU_DASHBOARD_PASSWORD (sudo only keeps it when set on the command line).
# Only its hash is stored, in the database; it is never generated or printed.
#   sudo BUNRYU_DASHBOARD_PASSWORD='choose-a-long-password' bash scripts/server-install.sh
#
# The RTMP port is 1935 on a first install; an update keeps the server's port. To choose or change it:
#   sudo BUNRYU_RTMP_PORT=<port> bash /opt/bunryu/scripts/server-install.sh
#
# Optional:
#   REPO_URL=https://github.com/your-fork/bunryu sudo bash scripts/server-install.sh
#
# Install the version checked out in /opt/bunryu instead of pulling the latest code:
#   sudo git -C /opt/bunryu checkout <tag or commit>
#   sudo SKIP_PULL=y bash /opt/bunryu/scripts/server-install.sh
set -euo pipefail

if [[ $# -ne 0 ]]; then
  echo "Usage: sudo bash scripts/server-install.sh (no arguments; see the header for the environment variables)" >&2
  exit 2
fi

if [[ "$(id -u)" -ne 0 ]]; then
  echo "ERROR: run as root (sudo bash scripts/server-install.sh)" >&2
  exit 1
fi

if [[ "$(uname -m)" != "x86_64" ]]; then
  echo "ERROR: this installer only supports x86_64 (got $(uname -m)); the FFmpeg/SRS builds it downloads are x86_64-only." >&2
  exit 1
fi

# Goryu is built on Ubuntu 24.04 and does not start with an older glibc. Refused here, before
# anything is changed, so that a reinstall does not replace a Goryu that works.
GLIBC_NEEDED=2.38
GLIBC_FOUND="$(getconf GNU_LIBC_VERSION | awk '{ print $2 }')"
if [[ "$(printf '%s\n' "$GLIBC_NEEDED" "$GLIBC_FOUND" | sort -V | head -n 1)" != "$GLIBC_NEEDED" ]]; then
  echo "ERROR: Goryu needs glibc $GLIBC_NEEDED or newer, this system has $GLIBC_FOUND. Use Ubuntu 24.04 or Debian 13 or newer; nothing was changed." >&2
  exit 1
fi

REPO_URL="${REPO_URL:-https://github.com/live-miracles/bunryu}"
APP_DIR=/opt/bunryu
DATA_DIR=/var/lib/bunryu
CONF_DIR=/etc/bunryu
SERVICE_USER=bunryu

# Checked before anything is changed: a mistyped value must not pull the latest code.
case "${SKIP_PULL:-n}" in
  y | Y)
    if [[ ! -d "$APP_DIR/.git" ]]; then
      echo "ERROR: SKIP_PULL=y installs the version checked out in $APP_DIR, but there is no repository there. Clone it first." >&2
      exit 1
    fi
    ;;
  n | N) ;;
  *)
    echo "ERROR: SKIP_PULL must be y or n (got '$SKIP_PULL')." >&2
    exit 2
    ;;
esac

# SRS and Goryu parse traffic from the internet before any key is checked, so they run as
# their own user: a flaw in either then reaches neither the database nor the dashboard's
# processes. The group is the service user's, for reading their two config files.
MEDIA_USER=bunryu-media

SRS_VERSION=7.0-r0
SRS_RELEASE_TAG="v${SRS_VERSION}"
SRS_FILENAME="SRS-CentOS7-x86_64-${SRS_VERSION}.zip"
SRS_SHA256="df96d78eaaf125f10b6d25815b7893527703772dad664bad45608d468c327e12"
SRS_URL="https://github.com/ossrs/srs/releases/download/${SRS_RELEASE_TAG}/${SRS_FILENAME}"

# Pinned goryu binary — published from the standalone relay repo.
# The Dockerfile pins the same SRS, relay and FFmpeg builds; bump both together.
SRT_RELEASE_TAG="${SRT_RELEASE_TAG:-v4.2.0}"
SRT_FILENAME="goryu-linux-x86_64.tar.gz"
SRT_SHA256="${SRT_SHA256:-fd91af52dd49df03f8cd80c772694ae8d5cbb4cd39771ffd58b4cd3faec3909e}"
SRT_URL="${SRT_URL:-https://github.com/live-miracles/goryu/releases/download/${SRT_RELEASE_TAG}/${SRT_FILENAME}}"

# Our own build of FFmpeg 7.1 with scripts/ffmpeg/*.patch. scripts/build-ffmpeg.sh makes it and
# says how to release and pin a new one (here, in scripts/dev-server-install.sh and in the Dockerfile).
FFMPEG_VERSION=7.1
FFMPEG_BUILD_TAG="ffmpeg-n7.1.4-7-gadcf20da26-bunryu1"
FFMPEG_FILENAME="$FFMPEG_BUILD_TAG.tar.xz"
FFMPEG_SHA256="162308999cdb3d5433bc51d3c82a17f2649875bdfc2132f1401cf2f2e536f5b1"

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

step() {
  echo
  echo "=== $* ==="
}

# Verify a downloaded file against an expected SHA256. An empty expected hash
# skips the check (used when a custom version/URL override makes the pin moot).
verify_sha256() {
  local file="$1" expected="$2"
  if [[ -z "$expected" ]]; then
    echo "Checksum: skipped (custom version/URL)"
    return
  fi
  local actual
  actual="$(sha256sum "$file" | awk '{print $1}')"
  if [[ "$actual" != "$expected" ]]; then
    echo "ERROR: checksum mismatch for $(basename "$file")" >&2
    echo "  expected: $expected" >&2
    echo "  actual:   $actual" >&2
    exit 1
  fi
  echo "Checksum OK: $(basename "$file")"
}

# Everything inside $DATA_DIR and $CONF_DIR is read and written as the service user,
# never as root. That user owns both directories, so it could replace any file there
# with a symlink (or a hard link) at any moment; a root cp, chown or chmod would then
# land on whatever it points to, such as a root cron script, and hand it to the
# service user. Root only creates the two directories themselves, whose parents are
# root-owned and cannot be swapped.
as_service() {
  (cd / && runuser -u "$SERVICE_USER" -- "$@")
}

step "1/9 System packages"
apt-get update -q
apt-get install -y -q curl tar xz-utils unzip git ca-certificates build-essential nftables

# Update the source first, before any step reads the pinned versions or writes
# config: this script is itself part of the update, so a run that pulled newer
# code halfway through would carry on with the old script's pins and units (bash
# also reads a script lazily, so replacing it mid-run can garble the rest). After
# the pull, hand over to the freshly pulled copy; BUNRYU_INSTALL_REEXEC stops a loop.
# The brace group is parsed in full before git runs, so the exec is already in memory.
SELF_SUM="$(sha256sum "$(readlink -f "$0")" 2> /dev/null | awk '{print $1}' || true)"
{
  if [[ ! -d "$APP_DIR/.git" ]]; then
    git clone "$REPO_URL" "$APP_DIR"
  else
    # Root owns the tree (the service user must not), which git requires of
    # the user running it; older installs may still have another owner.
    chown -R root:root "$APP_DIR"
    if [[ "${SKIP_PULL:-n}" == [yY] ]]; then
      echo "SKIP_PULL=y: installing the checked-out version, $(git -C "$APP_DIR" describe --tags --always --dirty)."
    elif ! git -C "$APP_DIR" symbolic-ref -q HEAD > /dev/null; then
      echo "ERROR: $APP_DIR is on a fixed version ($(git -C "$APP_DIR" describe --tags --always)), not on a branch that can be updated." >&2
      echo "  To install that version, re-run with SKIP_PULL=y." >&2
      echo "  To update to the latest one, first run: sudo git -C $APP_DIR checkout master" >&2
      exit 1
    else
      echo "Repository already present at $APP_DIR, pulling latest code."
      git -C "$APP_DIR" fetch origin
      git -C "$APP_DIR" reset --hard '@{u}'
    fi
  fi
  NEW_SELF="$APP_DIR/scripts/server-install.sh"
  if [[ -z "${BUNRYU_INSTALL_REEXEC:-}" && "$(sha256sum "$NEW_SELF" | awk '{print $1}')" != "$SELF_SUM" ]]; then
    echo "Restarting with the updated installer ($NEW_SELF)."
    export BUNRYU_INSTALL_REEXEC=1
    exec bash "$NEW_SELF" "$@"
  fi
}

step "2/9 Node.js 26"
if grep -q '^v26' < <(node --version 2> /dev/null); then
  echo "Node.js 26 already installed: $(node --version)"
else
  curl -fsSL https://deb.nodesource.com/setup_26.x | bash -
  apt-get install -y nodejs
  echo "Installed: $(node --version)"
fi

# RTMP port: BUNRYU_RTMP_PORT, else the one this server already uses, else the default. Checked
# before the long downloads. Only the file is read as the service user (see as_service); the
# port goes into a unit that root runs, so root checks it.
if [[ ! -f "$CONF_DIR/srs.conf" ]]; then
  srs_conf="$(cat "$APP_DIR/srs.conf")"
elif id "$SERVICE_USER" &> /dev/null; then
  srs_conf="$(as_service cat "$CONF_DIR/srs.conf")"
else
  srs_conf="$(cat "$CONF_DIR/srs.conf")"
fi
RTMP_PORT="$(bash "$APP_DIR/scripts/rtmp-port.sh" <<< "$srs_conf")"
echo "RTMP port: $RTMP_PORT"

# Initial dashboard password and database decision, settled before the long
# downloads. The password is set only on an empty database, so it is required exactly
# when this run leaves the database empty (first install, or a wipe); a kept
# database needs none. It comes from BUNRYU_DASHBOARD_PASSWORD, else it is asked for.
# It is never generated, printed or written to a file: only its hash is stored, by
# the set-password command once the database exists.
DB_FILE="$DATA_DIR/db.sqlite"
APP_CONFIG="$CONF_DIR/bunryu.json"
DASHBOARD_PASSWORD="${BUNRYU_DASHBOARD_PASSWORD:-}"
# Kept in a plain shell variable from here on, so the commands below do not inherit it;
# only the set-password command is given it.
unset BUNRYU_DASHBOARD_PASSWORD
fresh_db=yes
wipe_db=no
if [[ -s "$DB_FILE" ]]; then
  # The app refuses to start on another schema version (exit 78, which systemd
  # does not restart), so a database of another version cannot be kept: say so
  # now, before anything is changed, instead of leaving a failed service.
  # Read as the service user (see as_service) when it exists.
  if id "$SERVICE_USER" &> /dev/null; then
    db_version="$(as_service bash "$APP_DIR/scripts/db-schema-version.sh" "$DB_FILE")"
  else
    db_version="$(bash "$APP_DIR/scripts/db-schema-version.sh" "$DB_FILE")"
  fi
  build_version="$(bash "$APP_DIR/scripts/db-schema-version.sh" --build)"
  if [[ "$db_version" != "$build_version" ]]; then
    shown_version="${db_version:-unknown (not a SQLite database)}"
    [[ "$db_version" == 0 ]] && shown_version="0 (never stamped)"
    echo "Existing database $DB_FILE has schema version $shown_version, this build needs $build_version."
    echo "There are no migrations, so it cannot be kept; wiping it keeps a backup copy."
    if [[ "${WIPE_DB:-}" == y || "${WIPE_DB:-}" == Y ]]; then
      wipe_db=yes
    elif [[ -t 0 && "${WIPE_DB:-}" != n && "${WIPE_DB:-}" != N ]]; then
      # Enter wipes: the only other outcome is leaving without installing.
      # Only an interactive answer counts; a missing terminal never wipes
      # on its own (that needs WIPE_DB=y).
      read -rp "Wipe it and start with an empty database? [Y/n] " reply
      [[ "$reply" == "n" || "$reply" == "N" ]] || wipe_db=yes
    fi
    if [[ "$wipe_db" != yes ]]; then
      echo "ERROR: not wiping, so the install stops here. The database and the running service are untouched." >&2
      echo "  To wipe it (a backup copy is kept) and install, re-run with WIPE_DB=y:" >&2
      echo "    sudo WIPE_DB=y BUNRYU_DASHBOARD_PASSWORD='choose-a-long-password' bash $0" >&2
      exit 1
    fi
  elif [[ "${WIPE_DB:-}" == y || "${WIPE_DB:-}" == Y ]]; then
    # A compatible database is kept without asking; wiping it takes WIPE_DB=y.
    wipe_db=yes
  fi
  [[ "$wipe_db" == "yes" ]] || fresh_db=no
fi
if [[ "$fresh_db" == "yes" && -z "$DASHBOARD_PASSWORD" ]]; then
  if [[ ! -t 0 ]]; then
    echo "ERROR: no initial dashboard password. This install starts with an empty database." >&2
    echo "  Nothing has been changed yet; run it in a terminal to be asked, or re-run with:" >&2
    echo "    sudo BUNRYU_DASHBOARD_PASSWORD='choose-a-long-password' bash $0" >&2
    exit 1
  fi
  echo "This install starts with an empty database; choose the dashboard password."
  while :; do
    read -rsp "Dashboard password (at least 12 characters): " DASHBOARD_PASSWORD
    echo
    read -rsp "Repeat it: " reply
    echo
    # 12 is the app's minimum (MIN_PASSWORD_LENGTH); checked here too, before the downloads.
    if [[ ${#DASHBOARD_PASSWORD} -lt 12 ]]; then
      echo "Too short, try again."
    elif [[ "$DASHBOARD_PASSWORD" != "$reply" ]]; then
      echo "They do not match, try again."
    else
      break
    fi
  done
  unset reply
elif [[ "$fresh_db" == "yes" && ${#DASHBOARD_PASSWORD} -lt 12 ]]; then
  echo "ERROR: BUNRYU_DASHBOARD_PASSWORD must be at least 12 characters. Nothing has been changed yet." >&2
  exit 1
fi

step "3/9 FFmpeg $FFMPEG_VERSION"
FFMPEG_URL="https://github.com/live-miracles/bunryu/releases/download/${FFMPEG_BUILD_TAG}/${FFMPEG_FILENAME}"

# The exact build, not just the version: another 7.1 lacks our patches.
if grep -qF "ffmpeg version ${FFMPEG_BUILD_TAG#ffmpeg-} " < <(/usr/local/bin/ffmpeg -version 2> /dev/null); then
  echo "FFmpeg $FFMPEG_VERSION ($FFMPEG_BUILD_TAG) already installed."
else
  echo "Downloading $FFMPEG_FILENAME..."
  curl -fsSL "$FFMPEG_URL" -o "$WORK/$FFMPEG_FILENAME"
  verify_sha256 "$WORK/$FFMPEG_FILENAME" "$FFMPEG_SHA256"
  tar -xJf "$WORK/$FFMPEG_FILENAME" -C "$WORK"
  FFMPEG_DIR="$(find "$WORK" -maxdepth 1 -type d -name 'ffmpeg-*' | head -1)"
  install -m 755 "${FFMPEG_DIR}/bin/ffmpeg" /usr/local/bin/ffmpeg
  install -m 755 "${FFMPEG_DIR}/bin/ffprobe" /usr/local/bin/ffprobe
  echo "Installed: $(/usr/local/bin/ffmpeg -version 2>&1 | head -1)"
fi

SRS_VERSION_MARKER=/usr/local/bin/.srs-version
step "4/9 SRS $SRS_VERSION"
if [[ -x /usr/local/bin/srs && -f "$SRS_VERSION_MARKER" && "$(cat "$SRS_VERSION_MARKER")" == "$SRS_RELEASE_TAG" ]]; then
  echo "SRS $SRS_VERSION ($SRS_RELEASE_TAG) already installed."
else
  echo "Downloading $SRS_FILENAME ($SRS_RELEASE_TAG)..."
  curl -fsSL "$SRS_URL" -o "$WORK/$SRS_FILENAME"
  verify_sha256 "$WORK/$SRS_FILENAME" "$SRS_SHA256"
  unzip -q "$WORK/$SRS_FILENAME" -d "$WORK/srs"
  SRS_BIN="$(find "$WORK/srs" -type f -path '*/usr/local/srs/objs/srs' | head -1)"
  if [[ -z "$SRS_BIN" ]]; then
    echo "ERROR: could not find srs binary in $SRS_FILENAME" >&2
    exit 1
  fi
  install -m 755 "$SRS_BIN" /usr/local/bin/srs
  echo "$SRS_RELEASE_TAG" > "$SRS_VERSION_MARKER"
  echo "Installed: $(/usr/local/bin/srs -v 2>&1 | head -1)"
fi

SRT_VERSION_MARKER=/usr/local/bin/.goryu-version
# The relay ships its own libsrt and C++ runtime. Only the relay may load them
# (LD_LIBRARY_PATH in its unit): registered system-wide they shadow the host's
# libstdc++/libcrypto for every program, which breaks apt-get on hosts whose
# libstdc++ is newer than the bundled one.
SRT_LIB_DIR=/usr/local/lib/bunryu-srt
step "5/9 goryu $SRT_RELEASE_TAG"
if [[ -x /usr/local/bin/goryu && -f "$SRT_VERSION_MARKER" && "$(cat "$SRT_VERSION_MARKER")" == "$SRT_RELEASE_TAG" ]]; then
  echo "goryu $SRT_RELEASE_TAG already installed."
else
  echo "Downloading $SRT_FILENAME ($SRT_RELEASE_TAG)..."
  curl -fsSL "$SRT_URL" -o "$WORK/$SRT_FILENAME"
  verify_sha256 "$WORK/$SRT_FILENAME" "$SRT_SHA256"
  tar -xzf "$WORK/$SRT_FILENAME" -C "$WORK"
  SRT_BIN="$(find "$WORK" -type f -name goryu -perm -111 | head -1)"
  if [[ -z "$SRT_BIN" ]]; then
    echo "ERROR: could not find goryu binary in $SRT_FILENAME" >&2
    exit 1
  fi
  if [[ -d "$WORK/lib" ]]; then
    install -d -m 755 "$SRT_LIB_DIR"
    install -m 755 "$WORK"/lib/* "$SRT_LIB_DIR/"
  fi
  install -m 755 "$SRT_BIN" /usr/local/bin/goryu
  echo "$SRT_RELEASE_TAG" > "$SRT_VERSION_MARKER"
  echo "Installed: /usr/local/bin/goryu"
fi

step "6/9 Service user and directories"
if ! id "$SERVICE_USER" &> /dev/null; then
  useradd --system --home "$APP_DIR" --shell /usr/sbin/nologin "$SERVICE_USER"
  echo "Created user: $SERVICE_USER"
else
  echo "User $SERVICE_USER already exists."
fi
if ! id "$MEDIA_USER" &> /dev/null; then
  useradd --system --no-create-home --home-dir /nonexistent --shell /usr/sbin/nologin "$MEDIA_USER"
  echo "Created user: $MEDIA_USER"
fi
mkdir -p "$APP_DIR"
# The application tree is root-owned and read-only to the service user. Root
# runs code from it on every update (this script, npm, the build, set-password),
# so a service user that owns it could turn a compromised SRS/FFmpeg/Node process
# into root on the next update. The service user only writes to the data and
# config directories, and root only creates those (see as_service).
chown -R root:root "$APP_DIR"
chmod -R go-w "$APP_DIR"
install -d -o "$SERVICE_USER" -g "$SERVICE_USER" -m 750 "$DATA_DIR" "$CONF_DIR"
# Root does not hand their contents to the service user; a file someone created
# there as root (an editor run with sudo, say) is left as it is and named here.
foreign="$(find "$DATA_DIR" "$CONF_DIR" ! -user "$SERVICE_USER" -printf '  %p\n')"
if [[ -n "$foreign" ]]; then
  echo "WARNING: not owned by $SERVICE_USER, so the services may not be able to use them:"
  echo "$foreign"
  echo "  Fix: sudo chown $SERVICE_USER:$SERVICE_USER <file>"
fi

step "7/9 Application"
cd "$APP_DIR"
# No dependency lifecycle scripts run as root: only the native module the app
# needs is built, explicitly.
npm ci --ignore-scripts
npm rebuild better-sqlite3
npm run build
npm prune --omit=dev
chown -R root:root "$APP_DIR"
chmod -R go-w "$APP_DIR"
# The service user runs `git log` (dashboard version panel) in a repo it does not
# own; git refuses that unless the directory is marked safe.
if ! grep -qxF "$APP_DIR" < <(git config --system --get-all safe.directory); then
  git config --system --add safe.directory "$APP_DIR"
fi
echo "Build complete."

step "8/9 Config and data"
# SRT passphrase: the repo config ships a public default, so on first install generate a
# per-server secret. On reinstall the deployed one is read before the file is overwritten
# below, and written back. Settings has a reset button; to set your own or disable it (empty
# disables the check), edit the file by hand and restart the services.
if [[ -f "$CONF_DIR/goryu.json" ]]; then
  SRT_PASSPHRASE="$(as_service node -e 'const fs=require("fs");const c=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));process.stdout.write(c.passphrase||"");' "$CONF_DIR/goryu.json")"
fi
# The public default is never kept on a server (an old install, or a hand-copied config).
if [[ ! -f "$CONF_DIR/goryu.json" || "$SRT_PASSPHRASE" == bunryu-default-srt-passphrase ]]; then
  SRT_PASSPHRASE="$(head -c 24 /dev/urandom | base64 | tr -dc 'A-Za-z0-9')"
  echo "SRT passphrase: generated new secret"
else
  echo "SRT passphrase: keeping existing value"
fi
# Both are replaced from the repository on every update; only the RTMP port and the SRT
# passphrase carry over.
sed -E "s/^listen[[:space:]].*/listen              $RTMP_PORT;/" "$APP_DIR/srs.conf" \
  | as_service tee "$CONF_DIR/srs.conf" > /dev/null
as_service cp "$APP_DIR/goryu.json" "$CONF_DIR/goryu.json"
echo "Config: refreshed $CONF_DIR/srs.conf from repository"
echo "Config: refreshed $CONF_DIR/goryu.json from repository"
as_service node -e 'const fs=require("fs");const [p,pass]=process.argv.slice(1);const c=JSON.parse(fs.readFileSync(p,"utf8"));c.passphrase=pass;fs.writeFileSync(p,JSON.stringify(c,null,4)+"\n");' \
  "$CONF_DIR/goryu.json" "$SRT_PASSPHRASE"
# App config, next to the other deployed configs and outside the git checkout.
# The installer owns only what it must: the port (the units check it) and the file
# paths. Every other key an operator added (trust_proxy behind a tunnel, watchdog
# tuning, ...) stays; a missing or unreadable file starts empty: the app has the defaults.
# A dashboard_password left by an older install is removed: the app no longer reads
# it, and it would keep the password in plain text.
as_service node -e '
const fs = require("fs");
const [p, dataDir, confDir] = process.argv.slice(1);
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
    database_path: dataDir + "/db.sqlite",
    srs_config_path: confDir + "/srs.conf",
    ffmpeg_path: "/usr/local/bin/ffmpeg",
    ffprobe_path: "/usr/local/bin/ffprobe",
});
delete c.dashboard_password;
fs.writeFileSync(p, JSON.stringify(c, null, 4) + "\n");
' "$APP_CONFIG" "$DATA_DIR" "$CONF_DIR"
echo "Config: refreshed $APP_CONFIG"
# Database. We don't run data migrations, so a db.sqlite left over from an older
# version could be schema-incompatible and cause hard-to-debug issues. Whether to
# wipe it was decided before the downloads.
if [[ "$wipe_db" == "yes" ]]; then
  # Keep a copy (same owner-only mode: it holds the stream keys and
  # destination URLs) so the pipelines and outputs can be re-created.
  DB_BACKUP="$DB_FILE.$(date +%Y%m%d-%H%M%S).bak"
  as_service cp -p "$DB_FILE" "$DB_BACKUP"
  as_service rm -f "$DB_FILE"
  echo "Database wiped (backup: $DB_BACKUP); defaults will be re-seeded on first boot."
elif [[ "$fresh_db" == "no" ]]; then
  echo "Keeping existing database."
fi
as_service touch "$DB_FILE"
# The database holds the password hash, stream keys and destination URLs (platform
# stream keys), and goryu.json holds the SRT passphrase: nothing here is for
# other local users.
as_service chmod 600 "$APP_CONFIG" "$DB_FILE"
as_service chmod 640 "$CONF_DIR/srs.conf" "$CONF_DIR/goryu.json"
if [[ "$fresh_db" == "yes" ]]; then
  # The command behind scripts/server-set-password.sh, before the service (re)starts.
  # The password reaches node through the environment, never its command line.
  BUNRYU_CONFIG="$APP_CONFIG" BUNRYU_DASHBOARD_PASSWORD="$DASHBOARD_PASSWORD" \
    as_service node "$APP_DIR/dist/setPassword.js"
fi
unset DASHBOARD_PASSWORD
echo "Config: $CONF_DIR/srs.conf, $CONF_DIR/goryu.json"
echo "App config: $APP_CONFIG"
echo "Data:   $DB_FILE"

step "9/9 Systemd"
# Keep the journal bounded and available for the same 30-day incident window
# as the application's structured diagnostics. These limits are host-wide, but
# are intentionally conservative for the streaming VM and prevent a noisy
# service from consuming the disk.
mkdir -p /etc/systemd/journald.conf.d
cat > /etc/systemd/journald.conf.d/bunryu.conf << 'EOF'
[Journal]
Storage=persistent
Compress=yes
SystemMaxUse=1G
SystemKeepFree=2G
RuntimeMaxUse=256M
MaxRetentionSec=30day
MaxFileSec=1day
SystemMaxFileSize=100M
EOF
systemctl restart systemd-journald

# libsrt asks for a 12 MB UDP buffer per socket, and the kernel silently caps the
# request at net.core.rmem_max/wmem_max (212992 by default, about 425 KB in
# effect). Raise the ceiling; sockets that ask for nothing keep the default size.
# The services are restarted below, so they pick the new ceiling up.
cat > /etc/sysctl.d/90-bunryu.conf << 'EOF'
net.core.rmem_max = 16777216
net.core.wmem_max = 16777216
EOF
sysctl -q -p /etc/sysctl.d/90-bunryu.conf || echo "WARNING: could not apply /etc/sysctl.d/90-bunryu.conf; SRT sockets keep the default UDP buffer cap" >&2

# SRS and Goryu: their own user (MEDIA_USER), and of the disk only their config, read-only
# through /etc; the data directory, with the database and diagnostics, is hidden. They
# need no capabilities (every port is above 1024) and only ordinary system calls; netlink
# is for reading the host's addresses. ProcSubset is not set: SRS reads /proc/stat for the
# summaries the dashboard shows. MemoryDenyWriteExecute needs binaries that do not ask for
# an executable stack: with one (SRS 6.0) a server keeps running while its media is dead. At
# every upgrade of either, check a publish and an output under the real unit.
MEDIA_SANDBOX="NoNewPrivileges=true
PrivateTmp=true
PrivateDevices=true
ProtectSystem=strict
ProtectHome=true
TemporaryFileSystem=$DATA_DIR:ro
ProtectProc=invisible
ProtectKernelTunables=true
ProtectKernelModules=true
ProtectKernelLogs=true
ProtectControlGroups=true
ProtectClock=true
ProtectHostname=true
RestrictNamespaces=true
RestrictRealtime=true
RestrictSUIDSGID=true
LockPersonality=true
MemoryDenyWriteExecute=true
CapabilityBoundingSet=
RestrictAddressFamilies=AF_INET AF_INET6 AF_UNIX AF_NETLINK
SystemCallArchitectures=native
SystemCallFilter=@system-service
SystemCallErrorNumber=EPERM"

# SRS and Goryu each take publishers only once the control plane answers, hooks included
# (/api/ready); neither needs the other. Their units have Wants=, not Requires=, on
# bunryu.service: with Requires= a crash or restart of the app restarts both, which
# disconnects every encoder.
WAIT_READY="ExecStartPre=/bin/sh -c 'for i in \$(seq 1 60); do curl -fsS http://127.0.0.1:8080/api/ready >/dev/null && exit 0; sleep 1; done; echo \"bunryu readiness check timed out\" >&2; exit 1'"

cat > /etc/systemd/system/srs.service << EOF
[Unit]
Description=SRS Streaming Server
After=network-online.target bunryu.service
Wants=network-online.target bunryu.service
StartLimitIntervalSec=0

[Service]
Type=simple
User=$MEDIA_USER
Group=$SERVICE_USER
# SRS writes only its pid file, to ./objs.
RuntimeDirectory=bunryu-srs bunryu-srs/objs
WorkingDirectory=/run/bunryu-srs
$WAIT_READY
# The per-source connection limit on the RTMP port. "+" runs it as root outside the sandbox;
# "-" still starts SRS, without the limit, if it cannot load (the error is in this journal).
ExecStartPre=-+/usr/sbin/nft -D rtmp_port=$RTMP_PORT -f $APP_DIR/rtmp-limit.nft
ExecStart=/usr/local/bin/srs -c $CONF_DIR/srs.conf
Restart=always
RestartSec=2
LimitNOFILE=1048576
$MEDIA_SANDBOX

[Install]
WantedBy=multi-user.target
EOF

cat > /etc/systemd/system/goryu.service << EOF
[Unit]
Description=Goryu SRT Server
After=network-online.target bunryu.service
Wants=network-online.target bunryu.service
StartLimitIntervalSec=0

[Service]
Type=simple
User=$MEDIA_USER
Group=$SERVICE_USER
WorkingDirectory=/
$WAIT_READY
# Its own libraries for Goryu alone: with Environment= the curl above would load them too.
ExecStart=/usr/bin/env LD_LIBRARY_PATH=$SRT_LIB_DIR /usr/local/bin/goryu $CONF_DIR/goryu.json
Restart=always
RestartSec=2
LimitNOFILE=1048576
$MEDIA_SANDBOX

[Install]
WantedBy=multi-user.target
EOF

cat > /etc/systemd/system/bunryu.service << EOF
[Unit]
Description=Bunryu Control Plane
After=network-online.target
Wants=network-online.target
# Restart=always alone still gives up after systemd's default start limit
# (5 starts in 10 s) and leaves the unit failed until someone intervenes; 0
# turns the limit off so all three units keep retrying every RestartSec.
StartLimitIntervalSec=0

[Service]
Type=simple
User=$SERVICE_USER
Group=$SERVICE_USER
# Journal files are only readable by root and the systemd-journal group -
# sharing a UID with srs.service/goryu.service does not itself
# grant read access. Lets the dashboard's /api/srs-logs shell out to
# \`journalctl -u <unit>\` for any unit's log, not just srs.service.
SupplementaryGroups=systemd-journal
WorkingDirectory=$APP_DIR
Environment=NODE_ENV=production
Environment=BUNRYU_CONFIG=$APP_CONFIG
ExecStart=/usr/bin/node $APP_DIR/dist/index.js
Restart=always
RestartSec=2
# Exit 78 means a database of another schema version: it needs an operator, so
# do not restart it in a loop (see src/index.ts).
RestartPreventExitStatus=78
# One FFmpeg killed for memory is that Job's failure, and the app retries it. The default
# (stop) takes the app and every other FFmpeg down with it.
OOMPolicy=continue
# After a crash, SIGKILL the FFmpeg processes left at once. One that waits for data from SRS
# does not react to SIGTERM, and systemd would wait 90 s for it before restarting the app.
# On a stop only the app gets the SIGTERM; it ends its own processes.
KillMode=mixed
# This service forks one ffmpeg per output (300+) plus ffprobe/preview helpers,
# each carrying several threads. LimitNOFILE covers the parent's pipe/socket fds;
# TasksMax/LimitNPROC lift the task (thread+process) cap, which otherwise falls
# back to systemd's default (~15% of pid_max) and would be hit during a mass
# start/restart surge — manifesting as spawn failures (EAGAIN) right when many
# outputs are recovering at once.
LimitNOFILE=1048576
TasksMax=infinity
LimitNPROC=infinity
# Files the app creates (database journal, HLS previews, diagnostics) are private.
UMask=0077
PrivateTmp=true
ProtectSystem=full
NoNewPrivileges=true
ReadWritePaths=$DATA_DIR $CONF_DIR

[Install]
WantedBy=multi-user.target
EOF

systemctl daemon-reload
systemctl enable srs.service goryu.service bunryu.service
systemctl stop goryu.service srs.service bunryu.service 2> /dev/null || true
systemctl start bunryu.service
systemctl start srs.service
systemctl start goryu.service

echo
echo "=============================="
echo " Setup complete"
echo "=============================="
echo "Dashboard: http://<server-ip>:8080/"
if [[ "$fresh_db" == "yes" ]]; then
  echo "  Password: the one you provided (change it in Settings -> Change Password)"
else
  echo "  Password: unchanged (kept existing database)"
fi
echo "  Forgot it? sudo bash $APP_DIR/scripts/server-set-password.sh"
echo "  Set your public host in Settings → Public Host"
echo "App config: $APP_CONFIG"
echo "Config:    $CONF_DIR/srs.conf, $CONF_DIR/goryu.json"
echo "Data:      $DATA_DIR/db.sqlite"
echo ""
echo "Security:"
echo "  RTMP listens on $RTMP_PORT/tcp: the cloud firewall and the encoder URLs must use this"
echo "  port. The dashboard shows the current publish URLs."
echo "  SRT requires a passphrase (see $CONF_DIR/goryu.json); it is included"
echo "  in the SRT publish URLs shown in the dashboard."
echo ""
echo "Check status:"
echo "  systemctl status srs.service"
echo "  systemctl status goryu.service"
echo "  systemctl status bunryu.service"
echo ""
echo "Follow logs:"
echo "  journalctl -u goryu.service -f"
echo "  journalctl -u bunryu.service -f"
echo "  journalctl -u srs.service -f"
echo ""
echo "Update later:"
echo "  sudo bash $APP_DIR/scripts/server-install.sh"
