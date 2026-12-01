'use strict';

function createDockerSetupScript({ readSudoPassword = false } = {}) {
  const readPassword = readSudoPassword
    ? `
IFS= read -r SUDO_PASSWORD || fail 27 'Could not read the one-time sudo password from the SSH session.'
`
    : '';
  const verifyPrivilege = readSudoPassword
    ? `
if [ "$(id -u)" -ne 0 ]; then
  command -v sudo >/dev/null 2>&1 || fail 21 'Root privileges or sudo are required.'
  if sudo -n true >/dev/null 2>&1; then
    unset SUDO_PASSWORD
    SUDO_PASSWORD=''
  else
    sudo -k
    if ! printf '%s\\n' "$SUDO_PASSWORD" | sudo -S -p '' -v >/dev/null 2>&1; then
      unset SUDO_PASSWORD
      fail 27 'The sudo password was rejected or this account is not allowed to use sudo.'
    fi
  fi
else
  unset SUDO_PASSWORD
  SUDO_PASSWORD=''
fi
`
    : `
if [ "$(id -u)" -ne 0 ]; then
  command -v sudo >/dev/null 2>&1 || fail 21 'Root privileges or sudo are required.'
  sudo -n true >/dev/null 2>&1 || fail 26 'A sudo password is required for this one-time Docker setup.'
fi
`;
  const runAsRoot = readSudoPassword
    ? `
run_as_root() {
  if [ "$(id -u)" -eq 0 ]; then
    "$@"
  elif [ -n "$SUDO_PASSWORD" ]; then
    sudo -k
    printf '%s\\n' "$SUDO_PASSWORD" | sudo -S -p '' "$@"
  else
    sudo -n "$@"
  fi
}
`
    : `
run_as_root() {
  if [ "$(id -u)" -eq 0 ]; then
    "$@"
  else
    sudo -n "$@"
  fi
}
`;

  return `#!/bin/sh
set -eu

fail() {
  code="$1"
  shift
  printf '%s\\n' "$*" >&2
  exit "$code"
}

if command -v docker >/dev/null 2>&1 && docker info --format '{{.ServerVersion}}' >/dev/null 2>&1 && { [ "$(id -u)" -eq 0 ] || sudo -k -n -- true >/dev/null 2>&1; }; then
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

SUDO_PASSWORD=''
trap 'unset SUDO_PASSWORD' 0 HUP INT TERM
${readPassword}${verifyPrivilege}${runAsRoot}
if ! command -v docker >/dev/null 2>&1; then
  command -v apt-get >/dev/null 2>&1 || fail 20 'Unsupported host: apt-get is required to install Docker.'
  printf '%s\\n' 'Installing Ubuntu docker.io package...'
  run_as_root env DEBIAN_FRONTEND=noninteractive apt-get update
  run_as_root env DEBIAN_FRONTEND=noninteractive apt-get install -y docker.io
fi

printf '%s\\n' 'Enabling and starting the Docker service...'
run_as_root systemctl enable --now docker

run_as_root docker info --format '{{.ServerVersion}}' >/dev/null 2>&1 || fail 25 'Docker setup commands completed, but the Docker daemon health check failed.'

if [ "$(id -u)" -ne 0 ]; then
  login_user=$(id -un)
  login_uid=$(id -u)
  printf '%s\\n' 'Configuring Docker group and passwordless sudo for the SSH login account...'
  getent group docker >/dev/null 2>&1 || run_as_root groupadd --system docker
  run_as_root usermod -aG docker "$login_user"
  # 使用數字 UID 避免帳號名稱被解讀為 sudoers 語法；暫存檔含點號，不會被 includedir 載入。
  run_as_root sh -c '
    set -eu
    command -v visudo >/dev/null
    candidate=$(mktemp /etc/sudoers.d/.sshdeck-setup.XXXXXX)
    cleanup() { rm -f "$candidate"; }
    trap cleanup 0 HUP INT TERM
    printf "#%s ALL=(ALL:ALL) NOPASSWD: ALL\\n" "$1" > "$candidate"
    chmod 440 "$candidate"
    visudo -cf "$candidate" >/dev/null
    mv -f "$candidate" "/etc/sudoers.d/zz-sshdeck-$1"
    visudo -c >/dev/null
  ' sshdeck-sudo "$login_uid"
  # runuser 建立新的 supplementary groups，不沿用配置前 SSH 工作階段的群組。
  run_as_root runuser -u "$login_user" -- sh -c '
    docker info --format "{{.ServerVersion}}" >/dev/null 2>&1 &&
    [ "$(sudo -k -n -- id -u)" = 0 ]
  ' || fail 24 'Docker or passwordless sudo verification failed for the SSH login account.'
fi

unset SUDO_PASSWORD
printf '%s\\n' 'SSHDECK_DOCKER_READY'
`;
}

const DOCKER_SETUP_SCRIPT = createDockerSetupScript();
const DOCKER_SETUP_PASSWORD_SCRIPT = createDockerSetupScript({ readSudoPassword: true });

function dockerSetupCommand({ readSudoPassword = false } = {}) {
  const script = readSudoPassword ? DOCKER_SETUP_PASSWORD_SCRIPT : DOCKER_SETUP_SCRIPT;
  const encoded = Buffer.from(script, 'utf8').toString('base64');
  return `sh -c "$(printf '%s' '${encoded}' | base64 -d)"`;
}

function isValidSudoPassword(value) {
  return typeof value === 'string'
    && value.length > 0
    && Buffer.byteLength(value, 'utf8') <= 1024
    && !/[\r\n\0]/.test(value);
}

module.exports = {
  DOCKER_SETUP_PASSWORD_SCRIPT,
  DOCKER_SETUP_SCRIPT,
  dockerSetupCommand,
  isValidSudoPassword,
};
