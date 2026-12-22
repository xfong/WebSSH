#!/usr/bin/env bash
# ─────────────────────────────────────────────────────────────────────────────
# WebSSH Setup Script
# Run this on the host server to configure and launch the application.
# Requirements: Docker, Docker Compose v2, OpenSSL, Node.js v22+, python3
#
# Configuration is loaded from webssh.conf in the repo root.
# Copy webssh.conf, fill in your values, then run this script.
# Any values left blank in webssh.conf will be prompted interactively.
# ─────────────────────────────────────────────────────────────────────────────
set -euo pipefail

# Under set -e a failing command stops the script without a word. Say where.
trap 'status=$?; echo "" >&2; echo "ERROR: setup.sh stopped at line $LINENO (exit status $status): $BASH_COMMAND" >&2' ERR

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
CONF_FILE="$REPO_ROOT/webssh.conf"
CONF_EXAMPLE="$REPO_ROOT/webssh.conf.example"
SSL_DIR="$REPO_ROOT/docker/nginx/ssl"
ENV_FILE="$REPO_ROOT/.env"

# ── Version ───────────────────────────────────────────────────────────────────
# The release version comes from VERSION (see scripts/release.sh). A release
# build is one whose commit is the tip of the release branch named after the
# version (or carries a tag of that name). A build of any other commit, e.g. a
# test branch, is marked with that commit, and a build
# with uncommitted changes to tracked files with ".modified", so neither can be
# mistaken for the release.
WEBSSH_VERSION=$(tr -d '[:space:]' < "$REPO_ROOT/VERSION" 2>/dev/null || true)
WEBSSH_VERSION="${WEBSSH_VERSION:-unknown}"
if command -v git &>/dev/null; then
  # safe.directory: setup.sh runs as root on a checkout another user may own.
  GIT=(git -c "safe.directory=$REPO_ROOT" -C "$REPO_ROOT")
  if HEAD_COMMIT=$("${GIT[@]}" rev-parse --short=7 HEAD 2>/dev/null); then
    # Branches (local or fetched from GitHub) and tags at this commit, by name.
    if ! "${GIT[@]}" for-each-ref --points-at HEAD --format='%(refname:lstrip=-1)' \
         refs/heads refs/remotes refs/tags 2>/dev/null | grep -qxF "$WEBSSH_VERSION"; then
      WEBSSH_VERSION="${WEBSSH_VERSION}+${HEAD_COMMIT}"
    fi
    # Lock files are left out: npm may rewrite them during the build.
    if [ -n "$("${GIT[@]}" status --porcelain --untracked-files=no -- . \
              ':(exclude)*package-lock.json' 2>/dev/null)" ]; then
      WEBSSH_VERSION="${WEBSSH_VERSION}.modified"
    fi
  fi
fi
export WEBSSH_VERSION

echo "========================================"
echo "  WebSSH Setup"
echo "  Version $WEBSSH_VERSION"
echo "========================================"
echo ""

# ── 1. Check dependencies ─────────────────────────────────────────────────────
for cmd in docker openssl node python3; do
  if ! command -v "$cmd" &>/dev/null; then
    echo "ERROR: '$cmd' is required but not installed. Aborting."
    exit 1
  fi
done
if ! docker compose version &>/dev/null; then
  echo "ERROR: 'docker compose' (v2) is required but not found. Aborting."
  exit 1
fi

# ── 2. Load configuration from webssh.conf ────────────────────────────────────
if [ -f "$CONF_FILE" ]; then
  echo "Loading configuration from webssh.conf..."
  # Source only KEY=value lines; skip comments and blank lines.
  # Values are trimmed of surrounding whitespace.
  while IFS='=' read -r key value; do
    # Skip comments and blank lines
    [[ "$key" =~ ^[[:space:]]*# ]] && continue
    [[ -z "${key// }" ]] && continue
    # Trim whitespace from key and value
    key="${key// /}"
    value="${value#"${value%%[![:space:]]*}"}"
    value="${value%"${value##*[![:space:]]}"}"    # Only export non-empty values
    if [ -n "$value" ]; then
      export "$key"="$value"
    fi
  done < "$CONF_FILE"
  echo "  Configuration loaded."
else
  echo "  NOTE: webssh.conf not found. All values will be prompted interactively."
  if [ -f "$CONF_EXAMPLE" ]; then
    echo "  TIP: Copy webssh.conf.example to webssh.conf and fill in your values:"
    echo "       cp webssh.conf.example webssh.conf && nano webssh.conf"
  fi
fi
echo ""

# ── 3. Prompt for any missing required values ─────────────────────────────────
echo "Checking configuration values..."
echo "(Press Enter to accept defaults where shown.)"
echo ""

if [ -z "${SERVER_HOSTNAME:-}" ]; then
  read -rp "Server hostname [$(hostname)]: " SERVER_HOSTNAME
  SERVER_HOSTNAME="${SERVER_HOSTNAME:-$(hostname)}"
else
  echo "  Server hostname:        $SERVER_HOSTNAME"
fi

if [ -z "${SSH_HOST:-}" ]; then
  read -rp "SSH host [host.docker.internal]: " SSH_HOST
  SSH_HOST="${SSH_HOST:-host.docker.internal}"
else
  echo "  SSH host:               $SSH_HOST"
fi

if [ -z "${SSH_PORT:-}" ]; then
  read -rp "SSH port [22]: " SSH_PORT
  SSH_PORT="${SSH_PORT:-22}"
else
  echo "  SSH port:               $SSH_PORT"
fi

if [ -z "${ADMIN_USERNAME:-}" ]; then
  read -rp "Admin username [admin]: " ADMIN_USERNAME
  ADMIN_USERNAME="${ADMIN_USERNAME:-admin}"
else
  echo "  Admin username:         $ADMIN_USERNAME"
fi

# ── Validate the SSH target ───────────────────────────────────────────────────
# WebSSH normally opens terminals on the machine it is installed on. SSH_HOST is
# used from inside the app container, where "localhost" is the container itself,
# so names for this machine are translated to host.docker.internal.

# Succeeds if $1 is an IP address or a hostname (not a URL, host:port, ...).
is_valid_ssh_host() {
  python3 - "$1" <<'PYEOF'
import ipaddress, re, sys
host = sys.argv[1]
try:
    ipaddress.ip_address(host)
    sys.exit(0)
except ValueError:
    pass
label = r"[A-Za-z0-9_]([A-Za-z0-9_-]{0,61}[A-Za-z0-9_])?"
ok = (len(host) <= 253
      and re.fullmatch(rf"{label}(\.{label})*", host)
      and not re.fullmatch(r"[0-9.]+", host))   # e.g. 10.0.0.999
sys.exit(0 if ok else 1)
PYEOF
}

# Succeeds if $1 is an IP address assigned to this machine.
is_own_ip() {
  local ip
  for ip in $(hostname -I 2>/dev/null || true); do
    [ "$ip" = "$1" ] && return 0
  done
  return 1
}

if ! is_valid_ssh_host "$SSH_HOST"; then
  echo "ERROR: SSH_HOST must be an IP address or hostname only; got '$SSH_HOST'."
  echo "       Do not include https://, a port, or a path. Set the port with SSH_PORT."
  exit 1
fi

# SSH_HOST_IS_LOCAL decides whether this machine's own host keys can be pinned.
SSH_HOST_IS_LOCAL=false
ssh_host_lc="${SSH_HOST,,}"
own_name="$(hostname)"
own_fqdn="$(hostname -f 2>/dev/null || true)"
case "$ssh_host_lc" in
  host.docker.internal)
    SSH_HOST_IS_LOCAL=true
    ;;
  localhost|127.*|::1|"${own_name,,}"|"${own_fqdn,,}")
    echo "  SSH host '$SSH_HOST' is this machine; using host.docker.internal from the container."
    SSH_HOST="host.docker.internal"
    SSH_HOST_IS_LOCAL=true
    ;;
  *)
    if is_own_ip "$SSH_HOST"; then
      SSH_HOST_IS_LOCAL=true
    else
      echo "  WARNING: '$SSH_HOST' does not appear to be this machine."
      echo "           Terminals will open on '$SSH_HOST', and GUI applications will not work."
    fi
    ;;
esac

HTTPS_PORT="${HTTPS_PORT:-443}"
HTTP_PORT="${HTTP_PORT:-80}"
XPRA_PORT_START="${XPRA_PORT_START:-10000}"
XPRA_PORT_END="${XPRA_PORT_END:-11000}"

# Validate the network ports before any files or services are changed. HTTP and
# HTTPS must use different host ports because Docker cannot bind both protocols
# to the same TCP port. Xpra is host-native (not a Compose service), but its
# allocation range still needs valid, non-overlapping port numbers.
validate_port() {
  local name="$1" value="$2"
  if ! [[ "$value" =~ ^[0-9]+$ ]] || [ "$value" -lt 1 ] || [ "$value" -gt 65535 ]; then
    echo "ERROR: $name must be an integer from 1 to 65535; got '$value'."
    exit 1
  fi
}

validate_port "SSH_PORT" "$SSH_PORT"
validate_port "HTTPS_PORT" "$HTTPS_PORT"
validate_port "HTTP_PORT" "$HTTP_PORT"
validate_port "XPRA_PORT_START" "$XPRA_PORT_START"
validate_port "XPRA_PORT_END" "$XPRA_PORT_END"

LOGIN_MAX_FAILURES="${LOGIN_MAX_FAILURES:-5}"
LOGIN_MAX_WAIT_MINUTES="${LOGIN_MAX_WAIT_MINUTES:-15}"
LOGIN_ADDRESS_MAX_FAILURES="${LOGIN_ADDRESS_MAX_FAILURES:-30}"
for name in LOGIN_MAX_FAILURES LOGIN_MAX_WAIT_MINUTES LOGIN_ADDRESS_MAX_FAILURES; do
  if ! [[ "${!name}" =~ ^[1-9][0-9]{0,3}$ ]]; then
    echo "ERROR: $name must be a whole number from 1 to 9999; got '${!name}'."
    exit 1
  fi
done

if [ "$HTTPS_PORT" -eq "$HTTP_PORT" ]; then
  echo "ERROR: HTTPS_PORT and HTTP_PORT must be different because both are published by nginx."
  exit 1
fi
if [ "$XPRA_PORT_START" -gt "$XPRA_PORT_END" ]; then
  echo "ERROR: XPRA_PORT_START must not be greater than XPRA_PORT_END."
  exit 1
fi
if { [ "$HTTPS_PORT" -ge "$XPRA_PORT_START" ] && [ "$HTTPS_PORT" -le "$XPRA_PORT_END" ]; } || \
   { [ "$HTTP_PORT" -ge "$XPRA_PORT_START" ] && [ "$HTTP_PORT" -le "$XPRA_PORT_END" ]; }; then
  echo "ERROR: the Xpra port range must not include HTTPS_PORT or HTTP_PORT."
  exit 1
fi

# Check that nothing else listens on the ports, before the long build. Ports
# held by WebSSH's own nginx container (on a re-run) are fine.
if command -v ss &>/dev/null; then
  OWN_PORTS=$(docker port webssh_nginx 2>/dev/null || true)
  PORTS_IN_USE=false
  for name in HTTPS_PORT HTTP_PORT; do
    port="${!name}"
    if grep -qE ":${port}\$" <<<"$OWN_PORTS"; then
      continue
    fi
    holders=$(ss -Hltnp "sport = :${port}" 2>/dev/null || true)
    if [ -n "$holders" ]; then
      procs=$(grep -oE 'users:\(\("[^"]+",pid=[0-9]+' <<<"$holders" | sed -E 's/users:\(\("([^"]+)",pid=([0-9]+)/\1 (pid \2)/' | sort -u | paste -sd, - || true)
      echo "ERROR: port ${port} (${name}) is already in use${procs:+ by ${procs}}."
      PORTS_IN_USE=true
    fi
  done
  if [ "$PORTS_IN_USE" = true ]; then
    echo "       Stop that service, or choose free ports with HTTPS_PORT and HTTP_PORT in webssh.conf."
    exit 1
  fi
fi

# ── Docker network address range ──────────────────────────────────────────────
# Optional. Blank lets Docker choose. Behind a NAT, Docker's choice can clash
# with the WAN or another routed network, so the range can be fixed here.
DOCKER_SUBNET="${DOCKER_SUBNET:-}"
if [ -n "$DOCKER_SUBNET" ]; then
  # Normalise (e.g. 10.213.0.5/24 -> 10.213.0.0/24) and check the form.
  if ! DOCKER_SUBNET=$(python3 - "$DOCKER_SUBNET" <<'PYEOF'
import ipaddress, sys
try:
    if "/" not in sys.argv[1]:
        raise ValueError
    net = ipaddress.ip_network(sys.argv[1], strict=False)
except ValueError:
    sys.exit("ERROR: DOCKER_SUBNET must be an IPv4 range in CIDR form, e.g. 10.213.0.0/24.")
if net.version != 4:
    sys.exit("ERROR: DOCKER_SUBNET must be an IPv4 range (IPv6 is not supported).")
if net.prefixlen > 28:
    sys.exit("ERROR: DOCKER_SUBNET is too small; use /28 or larger (e.g. /24).")
if net.is_loopback or net.is_multicast or net.is_link_local or net.is_unspecified:
    sys.exit("ERROR: DOCKER_SUBNET must be an ordinary private range, e.g. 10.213.0.0/24.")
print(net)
PYEOF
  ); then
    exit 1
  fi
  echo "  Docker network range:   $DOCKER_SUBNET"
fi

# Check the Docker range against the host's own routes and addresses (other
# than Docker's), so a clash with the WAN or LAN is caught before the build.
if command -v ip &>/dev/null; then
  if ! python3 - "${DOCKER_SUBNET:-}" <<'PYEOF'
import ipaddress, subprocess, sys
want = sys.argv[1]
def docker_if(dev):
    return dev == "docker0" or dev.startswith(("br-", "veth", "docker"))
host = []
for cmd in (["ip", "-4", "route", "show", "table", "all"], ["ip", "-4", "-o", "addr", "show"]):
    out = subprocess.run(cmd, capture_output=True, text=True).stdout
    for line in out.splitlines():
        f = line.split()
        if cmd[2] == "route":
            dev = f[f.index("dev") + 1] if "dev" in f else ""
            dest = f[0] if f[0] not in ("local", "broadcast", "unreachable", "blackhole", "prohibit", "throw") else (f[1] if len(f) > 1 else "")
            if dest in ("default", "") or "table" in f and "local" in f:
                continue
        else:
            dev, dest = f[1], f[3]
        if docker_if(dev):
            continue
        try:
            net = ipaddress.ip_network(dest, strict=False)
        except ValueError:
            continue
        if net.prefixlen == 32 and cmd[2] == "route":
            continue
        host.append((net, dev))
clash = False
if want:
    w = ipaddress.ip_network(want)
    for net, dev in sorted(set(host), key=str):
        if w.overlaps(net):
            print(f"ERROR: DOCKER_SUBNET {w} overlaps {net} on {dev}.")
            clash = True
    if clash:
        print("       Choose a range in webssh.conf that no network of this host uses.")
        sys.exit(1)
# docker0 (Docker's default bridge) is set in Docker's own configuration.
out = subprocess.run(["ip", "-4", "-o", "addr", "show", "dev", "docker0"], capture_output=True, text=True).stdout.split()
if len(out) > 3:
    d0 = ipaddress.ip_network(out[3], strict=False)
    for net, dev in sorted(set(host), key=str):
        if d0.overlaps(net):
            print(f"WARNING: Docker's default bridge docker0 ({d0}) overlaps {net} on {dev}.")
            print("         Change it with \"bip\" in /etc/docker/daemon.json (see README).")
            break
PYEOF
  then
    exit 1
  fi
fi

echo ""

# ── 4. Admin password: reuse existing hash or generate a new one ──────────────
SECRETS_DIR="$REPO_ROOT/docker/secrets"

# Prints a secret saved by an earlier run: from docker/secrets/, or from .env for
# installs that predate it. Prints nothing if there is none.
read_existing_secret() {
  local file="$SECRETS_DIR/$1" env_key="$2" value=""
  if [ -s "$file" ]; then
    value=$(cat "$file")
  elif [ -f "$ENV_FILE" ]; then
    # Strip any $$ escaping
    value=$(grep "^${env_key}=" "$ENV_FILE" | cut -d= -f2- | sed 's/\$\$/\$/g' || true)
  fi
  # CHANGE_ME was the placeholder in the old .env.example, not a real secret.
  if [ "$value" != "CHANGE_ME" ]; then
    printf '%s' "$value"
  fi
}

EXISTING_HASH=$(read_existing_secret admin_hash ADMIN_PASSWORD_HASH)

if [ -n "$EXISTING_HASH" ]; then
  echo "An existing admin password hash was found."
  read -rp "Reset admin password? [y/N]: " RESET_PASS
  RESET_PASS="${RESET_PASS:-N}"
  if [[ "$RESET_PASS" =~ ^[Yy]$ ]]; then
    EXISTING_HASH=""
  else
    ADMIN_PASSWORD_HASH="$EXISTING_HASH"
    echo "  Reusing existing admin password hash."
  fi
fi

if [ -z "$EXISTING_HASH" ]; then
  echo "Generating admin password hash..."
  while true; do
    read -rsp "Admin password: " ADMIN_PASS
    echo ""
    read -rsp "Confirm admin password: " ADMIN_PASS2
    echo ""
    if [ "$ADMIN_PASS" = "$ADMIN_PASS2" ]; then
      break
    fi
    echo "Passwords do not match. Please try again."
  done

  # Install bcrypt into a temporary directory so require() can always find it,
  # regardless of global npm prefix configuration.
  BCRYPT_TMP=$(mktemp -d)
  trap 'rm -rf "$BCRYPT_TMP"' EXIT

  (cd "$BCRYPT_TMP" && npm init -y --silent >/dev/null 2>&1 && npm install bcrypt --silent >/dev/null 2>&1)

  cat > "$BCRYPT_TMP/hash.js" <<'JSEOF'
const bcrypt = require('./node_modules/bcrypt');
bcrypt.hash(process.env.WEBSSH_ADMIN_PASS, 12).then(h => {
  process.stdout.write(h);
  process.exit(0);
});
JSEOF

  ADMIN_PASSWORD_HASH=$(WEBSSH_ADMIN_PASS="${ADMIN_PASS}" node "$BCRYPT_TMP/hash.js")
  echo "  Admin password hash generated."
fi

# ── 5. JWT secret: reuse the existing one or generate it on first setup ───────
EXISTING_JWT=$(read_existing_secret jwt_secret JWT_SECRET)

if [ -n "$EXISTING_JWT" ]; then
  JWT_SECRET="$EXISTING_JWT"
  echo "  Reusing existing JWT secret."
else
  JWT_SECRET=$(openssl rand -hex 64)
  echo "  JWT secret generated."
fi

# ── 6. Create SSL directory and generate self-signed certificate ──────────────
mkdir -p "$SSL_DIR"

if [ -f "$SSL_DIR/server.crt" ] && [ -f "$SSL_DIR/server.key" ]; then
  echo "  TLS certificate already exists. Skipping generation."
else
  echo ""
  echo "Generating self-signed TLS certificate for '$SERVER_HOSTNAME'..."
  openssl req -x509 -nodes -days 3650 -newkey rsa:4096 \
    -keyout "$SSL_DIR/server.key" \
    -out "$SSL_DIR/server.crt" \
    -subj "/CN=${SERVER_HOSTNAME}" \
    -addext "subjectAltName=DNS:${SERVER_HOSTNAME},IP:127.0.0.1" \
    2>/dev/null
  echo "  Certificate saved to $SSL_DIR/server.crt"
  echo "  Private key saved to $SSL_DIR/server.key"
fi
# 644 (world-readable) is required when Docker userns-remap is active:
# the nginx container's remapped UID cannot read a 600 root-owned key file.
chmod 644 "$SSL_DIR/server.key"

# Remove the certificate file of the LDAP login, which WebSSH no longer uses.
rm -f "$SSL_DIR/ldap-ca.crt"

# ── 8. Write secrets files and .env ──────────────────────────────────────────
# ADMIN_PASSWORD_HASH and JWT_SECRET are written as plain files under
# docker/secrets/ and mounted into the container at /run/secrets/.
# This avoids Docker Compose $$ interpolation corrupting bcrypt hashes
# and JWT secrets that contain $ characters.
#
# With Docker userns-remap enabled, container root maps to the first subordinate
# UID/GID assigned to the configured remap user (for example, dockremap maps to
# 165536 on a typical Ubuntu host). A host root-owned 0600 bind-mounted file is
# therefore unreadable inside the container. The helper below preserves 0600
# permissions while chowning the files to that mapped root identity.
mkdir -p "$SECRETS_DIR"
chmod 700 "$SECRETS_DIR"

get_userns_remap_identity() {
  local remap_value remap_user subuid_start subgid_start

  remap_value=$(python3 - <<'PYEOF'
import json
try:
    with open('/etc/docker/daemon.json', 'r', encoding='utf-8') as f:
        value = json.load(f).get('userns-remap', '')
    print(value if value else '')
except (FileNotFoundError, json.JSONDecodeError, PermissionError):
    print('')
PYEOF
)

  # Docker user namespace remapping is not enabled.
  if [ -z "$remap_value" ]; then
    return 0
  fi

  # Docker's special "default" value creates and uses the dockremap account.
  remap_user="${remap_value%%:*}"
  if [ "$remap_user" = "default" ]; then
    remap_user="dockremap"
  fi

  subuid_start=$(awk -F: -v user="$remap_user" '$1 == user { print $2; exit }' /etc/subuid 2>/dev/null || true)
  subgid_start=$(awk -F: -v user="$remap_user" '$1 == user { print $2; exit }' /etc/subgid 2>/dev/null || true)

  if [ -z "$subuid_start" ] || [ -z "$subgid_start" ]; then
    echo "ERROR: Docker userns-remap is configured for '$remap_value', but its subordinate UID/GID ranges could not be found." >&2
    echo "       Check /etc/subuid and /etc/subgid, then re-run setup.sh." >&2
    exit 1
  fi

  printf '%s:%s' "$subuid_start" "$subgid_start"
}

set_secret_permissions() {
  local secret_file="$1" mapped_identity

  # Standard Docker configuration: root is the only host identity that can read
  # the secret. This also establishes a known-safe ownership before checking
  # whether user namespace remapping is active.
  chown root:root "$secret_file"
  chmod 600 "$secret_file"

  mapped_identity=$(get_userns_remap_identity)
  if [ -n "$mapped_identity" ]; then
    chown "$mapped_identity" "$secret_file"
    chmod 600 "$secret_file"
  fi
}

printf '%s' "$ADMIN_PASSWORD_HASH" > "$SECRETS_DIR/admin_hash"
printf '%s' "$JWT_SECRET" > "$SECRETS_DIR/jwt_secret"
set_secret_permissions "$SECRETS_DIR/admin_hash"
set_secret_permissions "$SECRETS_DIR/jwt_secret"

# Verify the files were written non-empty. An empty or unreadable secrets file
# causes the backend to fail at startup (jwt.sign throws), which otherwise
# manifests as a login "Network Error" / nginx 502 timeout.
if [ ! -s "$SECRETS_DIR/admin_hash" ]; then
  echo "ERROR: docker/secrets/admin_hash is empty after write. Aborting."
  exit 1
fi
if [ ! -s "$SECRETS_DIR/jwt_secret" ]; then
  echo "ERROR: docker/secrets/jwt_secret is empty after write. Aborting."
  exit 1
fi

echo "  Secrets written to docker/secrets/ (admin_hash, jwt_secret)."

# Write .env for all other configuration (no sensitive values).
# All variables must be exported so that Python's os.environ can access them.
export SERVER_HOSTNAME ADMIN_USERNAME
export SSH_HOST SSH_PORT ENV_FILE

# Pin the SSH host key. If not configured and SSH_HOST is this machine, read
# the fingerprints of this host's own keys. Otherwise leave it empty and the
# backend trusts the first key it sees (see backend/src/ssh/hostKey.ts).
if [ -z "${SSH_HOST_KEY_FINGERPRINTS:-}" ] && [ "$SSH_HOST_IS_LOCAL" = true ]; then
  fps=""
  for pub in /etc/ssh/ssh_host_*_key.pub; do
    [ -f "$pub" ] || continue
    # Skip keys ssh-keygen cannot read, e.g. DSA keys, which OpenSSH 9.8 and
    # later reject. sshd cannot offer those to the backend either.
    if ! fp=$(ssh-keygen -lf "$pub" 2>/dev/null | awk '{print $2}') || [ -z "$fp" ]; then
      echo "  Skipping $pub: ssh-keygen cannot read it."
      continue
    fi
    fps="${fps:+$fps,}$fp"
  done
  SSH_HOST_KEY_FINGERPRINTS="$fps"
  if [ -n "$fps" ]; then
    echo "  Pinned SSH host key fingerprints from /etc/ssh: $fps"
  else
    echo "  WARNING: no SSH host keys found in /etc/ssh; backend will trust the first key it sees."
  fi
fi
export SSH_HOST_KEY_FINGERPRINTS="${SSH_HOST_KEY_FINGERPRINTS:-}"
export ALLOWED_ORIGINS="${ALLOWED_ORIGINS:-}"
export HTTPS_PORT HTTP_PORT XPRA_PORT_START XPRA_PORT_END
export LOGIN_MAX_FAILURES LOGIN_MAX_WAIT_MINUTES LOGIN_ADDRESS_MAX_FAILURES
# WEBSSH_GID is written to .env so docker-compose.yml can use it in group_add
# to grant the app container access to the PAM helper Unix socket.
# It is set after the webssh group is created in step 9; pre-populate with
# an empty string here so Python does not raise a KeyError if step 9 has
# not run yet (e.g. on a fresh run where the group will be created shortly).
export WEBSSH_GID=""
echo ""
echo "Writing .env configuration file..."
python3 - <<PYEOF
import os, datetime

lines = [
    "# Generated by setup.sh on " + datetime.datetime.now().strftime("%c"),
    "# DO NOT EDIT. setup.sh rewrites this whole file on every run, so changes",
    "# made here are lost. To change a setting, edit webssh.conf and run",
    "# bash scripts/setup.sh again.",
    "# NOTE: ADMIN_PASSWORD_HASH and JWT_SECRET are stored in docker/secrets/",
    "# and mounted into the container at /run/secrets/ to avoid Docker Compose",
    "# dollar-sign interpolation issues. Do not add them back here.",
    "WEBSSH_VERSION=" + os.environ["WEBSSH_VERSION"],
    "SERVER_HOSTNAME=" + os.environ["SERVER_HOSTNAME"],
    "ADMIN_USERNAME=" + os.environ["ADMIN_USERNAME"],
    "SSH_HOST_KEY_FINGERPRINTS=" + os.environ.get("SSH_HOST_KEY_FINGERPRINTS", ""),
    "ALLOWED_ORIGINS=" + os.environ.get("ALLOWED_ORIGINS", ""),
    "SSH_HOST=" + os.environ["SSH_HOST"],
    "SSH_PORT=" + os.environ["SSH_PORT"],
    "REDIS_HOST=redis",
    "REDIS_PORT=6379",
    "XPRA_PORT_START=" + os.environ["XPRA_PORT_START"],
    "XPRA_PORT_END=" + os.environ["XPRA_PORT_END"],
    "LOGIN_MAX_FAILURES=" + os.environ["LOGIN_MAX_FAILURES"],
    "LOGIN_MAX_WAIT_MINUTES=" + os.environ["LOGIN_MAX_WAIT_MINUTES"],
    "LOGIN_ADDRESS_MAX_FAILURES=" + os.environ["LOGIN_ADDRESS_MAX_FAILURES"],
    "TLS_CERT_FILE=server.crt",
    "TLS_KEY_FILE=server.key",
    "NODE_ENV=production",
    # WEBSSH_GID is used by docker-compose.yml group_add so the app container
    # can access the PAM helper Unix socket.
    "WEBSSH_GID=" + os.environ.get("WEBSSH_GID", ""),
]
with open(os.environ["ENV_FILE"], "w") as f:
    f.write("\n".join(lines) + "\n")
PYEOF
echo "  .env written."

# ── 9. Install and start the PAM authentication helper ───────────────────────
echo ""
echo "Setting up PAM authentication helper..."

PAM_HELPER_SRC="$REPO_ROOT/pam-helper"
PAM_HELPER_DEST="/opt/webssh-pam-helper"
PAM_SERVICE_FILE="/etc/systemd/system/webssh-pam-helper.service"
PAM_SERVICE_NAME="${PAM_SERVICE:-login}"
PAM_SOCKET_DIR="/run/webssh"

# Create the webssh system group if it does not exist.
# The Docker container's process will be added to this group so it can
# connect to the PAM socket.
if ! getent group webssh &>/dev/null; then
  groupadd --system webssh
  echo "  Created system group 'webssh'."
fi
WEBSSH_GID=$(getent group webssh | cut -d: -f3)
export WEBSSH_GID

# Update the .env file with the real WEBSSH_GID now that the group exists.
# sed replaces the placeholder empty value written earlier by the Python block.
sed -i "s/^WEBSSH_GID=.*/WEBSSH_GID=${WEBSSH_GID}/" "$ENV_FILE"
echo "  WEBSSH_GID set to ${WEBSSH_GID} in .env."

# Copy the helper to its install location.
rm -rf "$PAM_HELPER_DEST"
cp -r "$PAM_HELPER_SRC" "$PAM_HELPER_DEST"

# Install Node.js production dependencies.
(cd "$PAM_HELPER_DEST" && npm install --omit=dev --silent)
echo "  PAM helper installed to $PAM_HELPER_DEST."

# Create the socket directory with correct permissions.
# 0755 (world-executable) is required when Docker userns-remap is active:
# the container's remapped GID does not match the host 'webssh' group GID,
# so the directory must be world-traversable for the container to reach the socket.
mkdir -p "$PAM_SOCKET_DIR"
chmod 755 "$PAM_SOCKET_DIR"

# Write the systemd service unit, substituting the PAM service name and GID.
cat > "$PAM_SERVICE_FILE" <<SVCEOF
[Unit]
Description=WebSSH PAM Authentication Helper
Documentation=https://github.com/xfong/WebSSH
After=network.target sssd.service
Wants=sssd.service

[Service]
Type=simple
User=root
Group=root
WorkingDirectory=$PAM_HELPER_DEST
ExecStart=/usr/bin/node $PAM_HELPER_DEST/index.js
Restart=on-failure
RestartSec=5s
Environment=WEBSSH_PAM_SOCKET=$PAM_SOCKET_DIR/pam.sock
# Passwords checked at once (Node's default is 4). PAM pauses for seconds after
# a wrong one, so a burst of guesses would otherwise hold up everybody's login.
Environment=UV_THREADPOOL_SIZE=64
Environment=WEBSSH_PAM_SERVICE=$PAM_SERVICE_NAME
Environment=WEBSSH_SOCKET_GID=$WEBSSH_GID
NoNewPrivileges=no
ProtectSystem=strict
ProtectHome=read-only
# Creates /run/webssh at every start (/run is emptied on reboot) and makes it
# writable. Preserved on stop because the app container has it mounted.
RuntimeDirectory=webssh
RuntimeDirectoryMode=0755
RuntimeDirectoryPreserve=yes
PrivateTmp=true

[Install]
WantedBy=multi-user.target
SVCEOF

systemctl daemon-reload
systemctl enable webssh-pam-helper
systemctl stop webssh-pam-helper
# Clear anything left at the socket path (see pam-helper/index.js), so that the
# check below only succeeds once the new helper is listening.
if [ -d "$PAM_SOCKET_DIR/pam.sock" ]; then
  rmdir "$PAM_SOCKET_DIR/pam.sock"
else
  rm -f "$PAM_SOCKET_DIR/pam.sock"
fi
systemctl start webssh-pam-helper

# Wait for the socket. Without it nobody can log in, so do not continue.
PAM_READY=false
for _ in $(seq 1 20); do
  if [ -S "$PAM_SOCKET_DIR/pam.sock" ] && systemctl is-active --quiet webssh-pam-helper; then
    PAM_READY=true
    break
  fi
  sleep 0.5
done
if [ "$PAM_READY" != true ]; then
  echo "ERROR: webssh-pam-helper did not start, so users would not be able to log in. Its last log lines:"
  journalctl -u webssh-pam-helper -n 15 --no-pager || true
  exit 1
fi
echo "  webssh-pam-helper service enabled and running."


# ── 10. Configure sshd to accept DISPLAY environment variable ────────────────
echo ""
echo "Configuring sshd to accept DISPLAY environment variable..."
SSHD_CONFIG="/etc/ssh/sshd_config"
if [ -f "$SSHD_CONFIG" ]; then
  if grep -qE '^AcceptEnv.*\bDISPLAY\b' "$SSHD_CONFIG"; then
    echo "  sshd already configured to accept DISPLAY — skipping."
  else
    if grep -qE '^AcceptEnv' "$SSHD_CONFIG"; then
      sed -i 's/^AcceptEnv\(.*\)/AcceptEnv\1 DISPLAY/' "$SSHD_CONFIG"
      echo "  Added DISPLAY to existing AcceptEnv line in $SSHD_CONFIG."
    else
      echo '' >> "$SSHD_CONFIG"
      echo '# Allow WebSSH to set DISPLAY for Xpra X11 forwarding' >> "$SSHD_CONFIG"
      echo 'AcceptEnv DISPLAY' >> "$SSHD_CONFIG"
      echo "  Added AcceptEnv DISPLAY to $SSHD_CONFIG."
    fi
    if systemctl is-active --quiet sshd 2>/dev/null || systemctl is-active --quiet ssh 2>/dev/null; then
      systemctl reload sshd 2>/dev/null || systemctl reload ssh 2>/dev/null || true
      echo "  sshd reloaded."
    fi
  fi
else
  echo "  WARNING: $SSHD_CONFIG not found. Skipping sshd configuration."
  echo "  The DISPLAY variable will be set via shell command instead."
fi

# GUI sessions are tunnelled to a private Unix socket through sshd.
if command -v sshd &>/dev/null; then
  SSHD_EFFECTIVE=$(sshd -T 2>/dev/null || true)
  if grep -qiE '^(allowstreamlocalforwarding (no|remote)|disableforwarding yes)$' <<<"$SSHD_EFFECTIVE"; then
    echo "  WARNING: sshd does not allow local Unix socket forwarding, so GUI applications will not work."
    echo "           Set 'AllowStreamLocalForwarding local' (and not 'DisableForwarding yes') in $SSHD_CONFIG."
  fi
fi

# ── 11. Build frontend static assets ──────────────────────────────────────────
echo ""
echo "Building frontend..."
cd "$REPO_ROOT/frontend"
npm install --silent
VITE_WEBSSH_VERSION="$WEBSSH_VERSION" npm run build
echo "  Frontend built (version $WEBSSH_VERSION). Output in frontend/dist/"

# ── 12. Build and start Docker containers ─────────────────────────────────────
echo ""
echo "Building and starting Docker containers..."
cd "$REPO_ROOT"
# Fetch current base images: without this, Docker keeps using the copies it
# downloaded first, and they never receive security updates.
# Docker network range: written to docker-compose.override.yml, which Docker
# Compose loads automatically. Without DOCKER_SUBNET, Docker chooses.
OVERRIDE_FILE="$REPO_ROOT/docker-compose.override.yml"
OVERRIDE_MARK="# Generated by setup.sh from DOCKER_SUBNET in webssh.conf. DO NOT EDIT."
if [ -f "$OVERRIDE_FILE" ] && ! head -1 "$OVERRIDE_FILE" | grep -qF "$OVERRIDE_MARK"; then
  echo "ERROR: $OVERRIDE_FILE exists and was not written by setup.sh."
  echo "       Move it aside, or put its settings elsewhere, then run setup.sh again."
  exit 1
fi
PREVIOUS_SUBNET=""
if [ -f "$OVERRIDE_FILE" ]; then
  PREVIOUS_SUBNET=$(sed -n 's/^ *- subnet: *//p' "$OVERRIDE_FILE" | head -1)
fi
if [ -n "$DOCKER_SUBNET" ]; then
  cat > "$OVERRIDE_FILE" <<YAMLEOF
$OVERRIDE_MARK
networks:
  webssh_net:
    ipam:
      config:
        - subnet: $DOCKER_SUBNET
YAMLEOF
else
  rm -f "$OVERRIDE_FILE"
fi

# A Docker network's range cannot be changed in place. If the network exists
# with a different range, or a fixed range is being dropped, stop the
# containers so "docker compose up" creates the network again.
PROJECT_NAME=$(basename "$REPO_ROOT" | tr '[:upper:]' '[:lower:]' | tr -cd 'a-z0-9_-')
NET_ID=$(docker network ls -q --filter "label=com.docker.compose.project=$PROJECT_NAME" \
           --filter "label=com.docker.compose.network=webssh_net" 2>/dev/null | head -1 || true)
if [ -n "$NET_ID" ]; then
  CURRENT_SUBNET=$(docker network inspect -f '{{range .IPAM.Config}}{{.Subnet}} {{end}}' "$NET_ID" 2>/dev/null | awk '{print $1}' || true)
  if { [ -n "$DOCKER_SUBNET" ] && [ "$CURRENT_SUBNET" != "$DOCKER_SUBNET" ]; } || \
     { [ -z "$DOCKER_SUBNET" ] && [ -n "$PREVIOUS_SUBNET" ]; }; then
    echo "  Docker network range changes from ${CURRENT_SUBNET:-unknown} to ${DOCKER_SUBNET:-automatic}."
    echo "  Stopping the containers so the network is created again..."
    docker compose down
  fi
fi

if ! docker compose pull --ignore-buildable; then
  echo "  WARNING: could not download newer nginx and redis images; using the existing ones."
fi
if ! docker compose build --pull --no-cache; then
  echo "  WARNING: the build failed with the newest Node.js image; trying again with the existing one."
  docker compose build --no-cache
fi
docker compose up -d
# nginx looks up the app container's address only when it starts, and the
# address can change when the app container is replaced.
docker compose restart nginx

echo ""
echo "========================================"
echo "  WebSSH $WEBSSH_VERSION is now running!"
echo "  Open https://${SERVER_HOSTNAME} in your browser."
echo "  (Accept the self-signed certificate warning on first visit.)"
echo "========================================"
