'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { randomBytes } = require('node:crypto');
const { dockerSetupCommand } = require('../lib/docker-setup');

test('WSL 真實 SSH：一般 sudo 帳號完成配置後，新連線可免密管理與啟動容器，重跑保持成功', {
  skip: !process.env.SSHDECK_SETUP_WSL_DISTRO,
  timeout: 180_000,
}, () => {
  const name = `sshdeck-test-${randomBytes(5).toString('hex')}`;
  const password = randomBytes(24).toString('hex');
  const encode = (command) => Buffer.from(command).toString('base64');
  const script = `set -eu
name=${name}
directory=$(mktemp -d)
cleanup() {
  docker image rm "$name:probe" >/dev/null 2>&1 || :
  rm -f "/etc/sudoers.d/zz-sshdeck-$(id -u "$name" 2>/dev/null)" "/etc/sudoers.d/$name"
  userdel -r "$name" >/dev/null 2>&1 || :
  rm -rf "$directory"
}
trap cleanup EXIT
# 使用主機既有執行檔建立本次專用映像，讓權限回歸測試不依賴外部 registry／DNS。
mkdir -p "$directory/rootfs"
cp --parents /usr/bin/true "$directory/rootfs"
ldd /usr/bin/true | awk '{for (i=1;i<=NF;i++) if ($i ~ /^\\//) print $i}' | while read -r library; do
  cp --parents "$library" "$directory/rootfs"
done
tar -C "$directory/rootfs" -c . | docker import - "$name:probe" >/dev/null
useradd --create-home --shell /bin/sh --groups sudo "$name"
printf '%s:%s\\n' "$name" '${password}' | chpasswd
ssh-keygen -q -t ed25519 -N '' -f "$directory/key"
install -d -m 700 -o "$name" -g "$name" "/home/$name/.ssh"
install -m 600 -o "$name" -g "$name" "$directory/key.pub" "/home/$name/.ssh/authorized_keys"
remote() { ssh -T -o BatchMode=yes -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o ConnectTimeout=10 -i "$directory/key" "$name@127.0.0.1" "$@"; }
command=$(printf '%s' '${encode(dockerSetupCommand())}' | base64 -d)
password_command=$(printf '%s' '${encode(dockerSetupCommand({ readSudoPassword: true }))}' | base64 -d)
set +e
remote "$command" </dev/null
code=$?
set -e
[ "$code" = 26 ]
usermod -aG docker "$name"
# Docker 已可用仍必須處理 Agent Bot 的非互動 sudo，不能提前回報成功。
set +e
remote "$command" </dev/null
code=$?
set -e
[ "$code" = 26 ]
printf '%s ALL=(ALL:ALL) NOPASSWD: /usr/bin/true\\n' "$name" > "/etc/sudoers.d/$name"
chmod 440 "/etc/sudoers.d/$name"
# 只有 true 的免密規則不能當成完整管理權限，也不能跳過密碼配置。
set +e
remote "$command" </dev/null
code=$?
set -e
[ "$code" = 26 ]
set +e
printf '%s\\n' wrong-fixture-password | remote "$password_command"
code=$?
set -e
[ "$code" = 27 ]
test ! -e "/etc/sudoers.d/zz-sshdeck-$(id -u "$name")"
gpasswd -d "$name" docker >/dev/null
printf '%s\\n' '${password}' | remote "$password_command"
remote 'test "$(sudo -k -n id -u)" = 0 && docker info >/dev/null && docker run --rm --network none --label sshdeck.setup-test=true ${name}:probe /usr/bin/true' </dev/null
remote "$command" </dev/null
test "$(stat -c %a /etc/sudoers.d/zz-sshdeck-$(id -u "$name"))" = 440
printf '%s\\n' SSHDECK_FRESH_SSH_DEPLOYMENT_PASSED
`;
  const result = spawnSync('wsl', ['-d', process.env.SSHDECK_SETUP_WSL_DISTRO, '-u', 'root', '--', 'sh'], {
    input: script, encoding: 'utf8', timeout: 170_000,
  });
  const output = `${result.stdout || ''}\n${result.stderr || ''}`.replaceAll(password, '[REDACTED]');
  assert.equal(result.status, 0, output);
  assert.match(output, /SSHDECK_DOCKER_READY\n/);
  assert.match(output, /SSHDECK_FRESH_SSH_DEPLOYMENT_PASSED/);
});
