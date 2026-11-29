'use strict';

const DOCKER_SETUP_SCRIPT = `#!/bin/sh
set -eu

fail() {
  code="$1"
  shift
  printf '%s\\n' "$*" >&2
  exit "$code"
}

if command -v docker >/dev/null 2>&1 && docker info --format '{{.ServerVersion}}' >/dev/null 2>&1; then
  printf '%s\\n' 'SSHDECK_DOCKER_READY_ALREADY'
  exit 0
fi

printf '%s\\n' 'Checking supported Ubuntu and systemd configuration...'
[ -r /etc/os-release ] || fail 20 'Unsupported host: /etc/os-release is unavailable.'
. /etc/os-release
[ "\${ID:-}" = 'ubuntu' ] || fail 20 'Unsupported operating system: automatic setup supports Ubuntu 24.04 and 26.04 only.'
case "\${VERSION_ID:-}" in
  24.04|26.04) ;;
  *) fail 20 'Unsupported Ubuntu release: automatic setup supports Ubuntu 24.04 and 26.04 only.' ;;
esac
[ -r /proc/1/comm ] || fail 20 'Unsupported host: cannot verify the systemd init process.'
[ "$(cat /proc/1/comm 2>/dev/null)" = 'systemd' ] || fail 20 'Unsupported host: systemd must be running as PID 1.'
command -v systemctl >/dev/null 2>&1 || fail 20 'Unsupported host: systemd is required to manage Docker.'

if [ "$(id -u)" -ne 0 ]; then
  command -v sudo >/dev/null 2>&1 || fail 21 'Root privileges or non-interactive sudo are required.'
  sudo -n true >/dev/null 2>&1 || fail 21 'Root privileges or working non-interactive sudo are required.'
fi

run_as_root() {
  if [ "$(id -u)" -eq 0 ]; then
    "$@"
  else
    sudo -n "$@"
  fi
}

if ! command -v docker >/dev/null 2>&1; then
  command -v apt-get >/dev/null 2>&1 || fail 20 'Unsupported host: apt-get is required to install Docker.'
  printf '%s\\n' 'Installing Ubuntu docker.io package...'
  run_as_root env DEBIAN_FRONTEND=noninteractive apt-get update
  run_as_root env DEBIAN_FRONTEND=noninteractive apt-get install -y docker.io
fi

printf '%s\\n' 'Enabling and starting the Docker service...'
run_as_root systemctl enable --now docker

if docker info --format '{{.ServerVersion}}' >/dev/null 2>&1; then
  printf '%s\\n' 'SSHDECK_DOCKER_READY'
  exit 0
fi

if run_as_root docker info --format '{{.ServerVersion}}' >/dev/null 2>&1; then
  fail 24 'Docker is installed and running, but this SSH login account cannot access the Docker daemon. No docker-group membership was changed.'
fi

fail 25 'Docker setup commands completed, but the Docker daemon health check failed.'
`;

function dockerSetupCommand() {
  const encoded = Buffer.from(DOCKER_SETUP_SCRIPT, 'utf8').toString('base64');
  return `printf '%s' '${encoded}' | base64 -d | sh`;
}

module.exports = { DOCKER_SETUP_SCRIPT, dockerSetupCommand };
