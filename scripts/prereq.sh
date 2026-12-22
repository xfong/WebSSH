#!/usr/bin/env bash
# ─────────────────────────────────────────────────────────────────────────────
# WebSSH Prerequisites Installer
#
# Installs all software required on the host server before cloning the
# WebSSH repository and running setup.sh.
#
# Supported OS:
#   - Ubuntu 24.04 LTS "noble"
#   - Ubuntu 26.04 LTS "resolute"
#
# Release differences handled by this script:
#   1. The apt suite is derived from /etc/os-release (VERSION_CODENAME), so
#      the Docker and Xpra repositories always target the running release.
#   2. Xpra comes from xpra.org on both releases. On 24.04 it is also in the
#      Ubuntu archive, but only xpra.org ships the xpra-html5 client package
#      the WebSSH backend relies on. On 26.04 Xpra is no longer in the Ubuntu
#      archive at all. The xpra.org "resolute" suite ships Xpra 6.5.x/7.0
#      built for Python 3.14.
#   3. On hosts upgraded in place (24.04 -> 26.04), a Docker or Xpra apt
#      source still pointing at "noble" is detected and rewritten to the
#      current codename.
#   4. python3 and build-essential are installed explicitly on both releases:
#      setup.sh requires python3, and the pam-helper compiles the native
#      authenticate-pam module on the host.
#   5. NodeSource's setup_22.x is distro-independent ("nodistro") and works
#      unchanged on both releases.
#   6. Node.js is pinned to 22.x: Node 26 cannot compile the pam-helper's
#      authenticate-pam module (v8::String::WriteUtf8 was removed), so newer
#      majors are downgraded. If npm is missing (Ubuntu 26.04 ships it as a
#      separate package), it is installed via apt.
#
# Run as: sudo bash prereq.sh
# ─────────────────────────────────────────────────────────────────────────────
set -euo pipefail

# ── Colour helpers ────────────────────────────────────────────────────────────
RED='\033[0;31m'; GREEN='\033[0;32m'; YELLOW='\033[1;33m'; NC='\033[0m'
info()    { echo -e "${GREEN}[INFO]${NC}  $*"; }
warn()    { echo -e "${YELLOW}[WARN]${NC}  $*"; }
error()   { echo -e "${RED}[ERROR]${NC} $*" >&2; }
section() { echo -e "\n${YELLOW}══ $* ══${NC}"; }

# ── Root check ────────────────────────────────────────────────────────────────
if [[ $EUID -ne 0 ]]; then
  error "This script must be run as root. Use: sudo bash prereq.sh"
  exit 1
fi

# ── OS check ──────────────────────────────────────────────────────────────────
if [[ ! -f /etc/os-release ]]; then
  error "Cannot detect OS. /etc/os-release not found."
  exit 1
fi
# shellcheck source=/dev/null
source /etc/os-release
if [[ "$ID" != "ubuntu" ]]; then
  warn "This script is designed for Ubuntu. Detected: ${ID} ${VERSION_ID}. Proceeding anyway."
fi

CODENAME="${VERSION_CODENAME:-}"
if [[ -z "$CODENAME" ]]; then
  CODENAME="$(lsb_release -cs 2>/dev/null || true)"
fi
if [[ -z "$CODENAME" ]]; then
  error "Cannot determine the Ubuntu codename from /etc/os-release."
  exit 1
fi

case "$CODENAME" in
  noble|resolute)
    info "Detected supported release: Ubuntu ${VERSION_ID} (${CODENAME})."
    ;;
  *)
    warn "Ubuntu ${VERSION_ID} (${CODENAME}) is not one of the supported releases (24.04 noble, 26.04 resolute)."
    warn "The generic codename-based logic will be used, but third-party repositories may not exist for this release."
    ;;
esac

echo "========================================"
echo "  WebSSH Prerequisites Installer"
echo "  OS: ${PRETTY_NAME}"
echo "  Apt suite: ${CODENAME}"
echo "========================================"

# ── 1. System update ──────────────────────────────────────────────────────────
section "Step 1: Updating system package index"
apt-get update -y
info "Package index updated."

# ── 2. Core utilities ─────────────────────────────────────────────────────────
section "Step 2: Installing core utilities"
apt-get install -y --no-install-recommends \
  ca-certificates \
  curl \
  gnupg \
  lsb-release \
  openssl \
  git \
  jq \
  python3 \
  build-essential \
  apt-transport-https \
  software-properties-common
info "Core utilities installed (python3 and build-essential included for setup.sh and the PAM helper)."

# ── 3. Docker Engine ──────────────────────────────────────────────────────────
section "Step 3: Installing Docker Engine"

write_docker_repo() {
  info "Adding Docker's official GPG key and repository for '${CODENAME}'..."
  install -m 0755 -d /etc/apt/keyrings
  curl -fsSL https://download.docker.com/linux/ubuntu/gpg \
    | gpg --batch --yes --dearmor -o /etc/apt/keyrings/docker.gpg
  chmod a+r /etc/apt/keyrings/docker.gpg

  echo \
    "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.gpg] \
    https://download.docker.com/linux/ubuntu ${CODENAME} stable" \
    > /etc/apt/sources.list.d/docker.list

  apt-get update -y
}

docker_repo_targets_codename() {
  [[ -f /etc/apt/sources.list.d/docker.list ]] \
    && grep -qE "linux/ubuntu[[:space:]]+${CODENAME}([[:space:]]|$)" /etc/apt/sources.list.d/docker.list
}

if command -v docker &>/dev/null; then
  DOCKER_VER="$(docker --version || true)"
  info "Docker already installed: ${DOCKER_VER}"

  if docker_repo_targets_codename; then
    info "Docker apt source already targets '${CODENAME}'."
  elif [[ -f /etc/apt/sources.list.d/docker.list ]]; then
    warn "The Docker apt source does not target '${CODENAME}' (stale source after an OS upgrade?). Rewriting it."
    write_docker_repo
    warn "To move Docker onto '${CODENAME}' packages, run:"
    warn "  apt-get install --only-upgrade docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin"
  else
    info "No Docker apt source file found (Docker may have been installed another way); leaving it untouched."
  fi
else
  write_docker_repo
  apt-get install -y docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
  info "Docker Engine installed: $(docker --version)"
fi

# ── 4. Docker Compose v2 ──────────────────────────────────────────────────────
section "Step 4: Verifying Docker Compose v2"

if docker compose version &>/dev/null; then
  info "Docker Compose v2 available: $(docker compose version)"
else
  error "Docker Compose v2 not found. Ensure the 'docker-compose-plugin' package is installed."
  exit 1
fi

# ── 5. Docker service ─────────────────────────────────────────────────────────
section "Step 5: Enabling and starting Docker service"
systemctl enable docker --now
info "Docker service is active."

# ── 6. Add current SUDO_USER to docker group ──────────────────────────────────
section "Step 6: Adding user to docker group"
REAL_USER="${SUDO_USER:-}"
if [[ -n "$REAL_USER" && "$REAL_USER" != "root" ]]; then
  if [[ " $(id -nG "$REAL_USER") " == *" docker "* ]]; then
    info "User '${REAL_USER}' is already in the docker group."
  else
    usermod -aG docker "$REAL_USER"
    info "User '${REAL_USER}' added to the docker group."
    warn "You must log out and log back in (or run 'newgrp docker') for group membership to take effect."
  fi
else
  warn "Could not determine the invoking user. Add your user to the docker group manually: sudo usermod -aG docker \$USER"
fi

# ── 7. Node.js (LTS) ──────────────────────────────────────────────────────────
section "Step 7: Installing Node.js LTS"

NODE_MAJOR_REQUIRED=22

node_major() {
  local v
  v="$(node --version 2>/dev/null)" || return 1
  v="${v#v}"
  echo "${v%%.*}"
}

install_node22() {
  info "Configuring the NodeSource Node.js ${NODE_MAJOR_REQUIRED}.x repository..."
  curl -fsSL "https://deb.nodesource.com/setup_${NODE_MAJOR_REQUIRED}.x" | bash -
  # --allow-downgrades: a pre-existing Node 23+/26 install must be replaced by 22 LTS.
  apt-get install -y --allow-downgrades nodejs
}

if command -v node &>/dev/null; then
  NODE_VER="$(node --version)"
  NODE_MAJOR="$(node_major)"
  if [[ "$NODE_MAJOR" -eq "$NODE_MAJOR_REQUIRED" ]]; then
    info "Node.js already installed: ${NODE_VER} — skipping."
  elif [[ "$NODE_MAJOR" -lt "$NODE_MAJOR_REQUIRED" ]]; then
    warn "Node.js ${NODE_VER} is below the required v${NODE_MAJOR_REQUIRED}. Upgrading to Node.js ${NODE_MAJOR_REQUIRED} LTS..."
    install_node22
  else
    warn "Node.js ${NODE_VER} is newer than the supported v${NODE_MAJOR_REQUIRED} LTS."
    warn "The pam-helper's authenticate-pam module does not compile on Node 26"
    warn "(v8::String::WriteUtf8 was removed; see Rush/node-authenticate-pam#39)."
    warn "Downgrading to Node.js ${NODE_MAJOR_REQUIRED} LTS via NodeSource..."
    install_node22
  fi

  # A second Node.js install (nvm, /usr/local/bin, snap) earlier in PATH would
  # keep the old binary active even after the apt install.
  ACTIVE_MAJOR="$(node_major || true)"
  if [[ -z "$ACTIVE_MAJOR" || "$ACTIVE_MAJOR" -ne "$NODE_MAJOR_REQUIRED" ]]; then
    error "Node.js $(node --version 2>/dev/null || echo '<not found>') is still active after installing Node.js ${NODE_MAJOR_REQUIRED}."
    error "Another Node.js installation (nvm, /usr/local/bin, snap) is taking precedence in PATH."
    error "Remove it or reorder PATH so /usr/bin/node is used, then re-run this script."
    exit 1
  fi
  info "Node.js ready: $(node --version)"
else
  info "Installing Node.js ${NODE_MAJOR_REQUIRED} LTS via NodeSource (nodistro suite)..."
  install_node22
  info "Node.js installed: $(node --version)"
fi

# ── 8. npm (bundled with NodeSource Node.js; separate package in the archive) ─
section "Step 8: Verifying npm"
if ! command -v npm &>/dev/null; then
  warn "npm is not available. Ubuntu keeps npm in a separate 'npm' package from 'nodejs',"
  warn "so a Node.js installed from the Ubuntu archive may not include it."
  info "Installing npm via apt..."
  if ! apt-get install -y npm; then
    error "Failed to install npm via apt."
    error "Install Node.js from NodeSource instead (it bundles npm):"
    error "  curl -fsSL https://deb.nodesource.com/setup_22.x | bash - && apt-get install -y nodejs"
    exit 1
  fi
fi

if command -v npm &>/dev/null; then
  info "npm available: $(npm --version)"
else
  error "npm is still not available after installing the 'npm' package. Please investigate."
  exit 1
fi

# ── 9. OpenSSL ────────────────────────────────────────────────────────────────
section "Step 9: Verifying OpenSSL"
if command -v openssl &>/dev/null; then
  info "OpenSSL available: $(openssl version)"
else
  error "OpenSSL not found despite installation attempt. Please investigate."
  exit 1
fi

# ── 10. SSH client and server ─────────────────────────────────────────────────
section "Step 10: Installing OpenSSH client"
if command -v ssh &>/dev/null; then
  info "OpenSSH client already installed: $(ssh -V 2>&1)"
else
  apt-get install -y openssh-client
  info "OpenSSH client installed."
fi

if [[ -f /etc/ssh/sshd_config ]]; then
  info "OpenSSH server configuration found at /etc/ssh/sshd_config."
else
  warn "openssh-server does not appear to be installed."
  warn "WebSSH logs in to this host over SSH, and setup.sh updates /etc/ssh/sshd_config."
  warn "Install it with: apt-get install -y openssh-server"
fi

# ── 11. PAM development libraries (required by authenticate-pam npm module) ───
section "Step 11: Installing PAM development libraries"
apt-get install -y --no-install-recommends \
  libpam0g \
  libpam0g-dev
info "libpam0g and libpam0g-dev installed ($(dpkg-query -W -f='${Version}' libpam0g-dev 2>/dev/null || true))."

# ── 12. Xpra (X11 session server — runs on the SSH host) ─────────────────────
section "Step 12: Installing Xpra"

xpra_version() {
  xpra --version 2>&1 | head -n 1 || true
}

xpra_repo_targets_codename() {
  [[ -f /etc/apt/sources.list.d/xpra.sources ]] \
    && grep -qE "^Suites:[[:space:]]*${CODENAME}([[:space:]]|$)" /etc/apt/sources.list.d/xpra.sources
}

ensure_xpra_repo() {
  local arch tmp
  arch="$(dpkg --print-architecture)"
  if [[ "$arch" != "amd64" && "$arch" != "arm64" ]]; then
    error "The xpra.org '${CODENAME}' repository only publishes amd64 and arm64 packages; detected '${arch}'."
    exit 1
  fi

  info "Adding the official Xpra repository for Ubuntu ${VERSION_ID} (${CODENAME})..."
  curl -fsSL https://xpra.org/xpra.asc -o /usr/share/keyrings/xpra.asc
  chmod a+r /usr/share/keyrings/xpra.asc

  tmp="$(mktemp)"
  if ! curl -fsSL \
      "https://raw.githubusercontent.com/Xpra-org/xpra/master/packaging/repos/${CODENAME}/xpra.sources" \
      -o "$tmp"; then
    rm -f "$tmp"
    error "No Xpra apt source is published for '${CODENAME}'."
    error "Check https://xpra.org/ for the current supported Ubuntu releases."
    exit 1
  fi
  install -m 0644 "$tmp" /etc/apt/sources.list.d/xpra.sources
  rm -f "$tmp"
  apt-get update -y
}

if command -v xpra &>/dev/null; then
  XPRA_VER="$(xpra_version)"
  if xpra_repo_targets_codename; then
    info "Xpra already installed from the '${CODENAME}' repository: ${XPRA_VER} — skipping."
  else
    warn "Xpra is installed (${XPRA_VER}) but /etc/apt/sources.list.d/xpra.sources does not target '${CODENAME}'."
    warn "This is expected after an in-place upgrade, or if Xpra came from the Ubuntu archive."
    warn "Switching to the xpra.org '${CODENAME}' repository (the HTML5 client package is required by WebSSH)."
    ensure_xpra_repo
    apt-get install -y --no-install-recommends \
      xpra \
      xpra-x11 \
      xpra-html5
    info "Xpra updated: $(xpra_version)"
  fi
else
  ensure_xpra_repo
  apt-get install -y --no-install-recommends \
    xpra \
    xpra-x11 \
    xpra-html5 \
    xvfb \
    x11-utils \
    x11-xserver-utils \
    dbus-x11
  info "Xpra installed: $(xpra_version)"
fi

# ── 13. bcrypt via npm (used by setup.sh to hash admin password) ──────────────
section "Step 13: Installing bcrypt (npm global)"
if npm list -g bcrypt --depth=0 &>/dev/null; then
  info "bcrypt npm package already installed globally."
else
  npm install -g bcrypt --silent
  info "bcrypt npm package installed globally."
fi

# ── Summary ───────────────────────────────────────────────────────────────────
echo ""
echo "========================================"
echo "  All prerequisites installed (including Xpra on this SSH host)."
echo "  Supported releases: Ubuntu 24.04 (noble), Ubuntu 26.04 (resolute)."
echo ""
echo "  Next steps:"
echo "  1. Log out and back in (or run 'newgrp docker') to activate"
echo "     docker group membership."
echo "  2. Clone the repository:"
echo "       git clone https://github.com/xfong/WebSSH.git"
echo "  3. Run the setup script:"
echo "       cd WebSSH && cp webssh.conf.example webssh.conf"
echo "       nano webssh.conf        # optional: SERVER_HOSTNAME, SSH_HOST, ports"
echo "       bash scripts/setup.sh"
echo "========================================"
