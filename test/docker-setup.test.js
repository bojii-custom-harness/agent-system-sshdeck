'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  DOCKER_SETUP_PASSWORD_SCRIPT,
  DOCKER_SETUP_SCRIPT,
  dockerSetupCommand,
} = require('../lib/docker-setup');

test('Docker 配置命令只封裝固定腳本，支援範圍與權限檢查先於安裝', () => {
  const command = dockerSetupCommand();
  const match = /^sh -c "\$\(printf '%s' '([A-Za-z0-9+/=]+)' \| base64 -d\)"$/.exec(command);
  assert.ok(match, '遠端命令應使用 base64 封裝固定 shell script');
  assert.equal(Buffer.from(match[1], 'base64').toString('utf8'), DOCKER_SETUP_SCRIPT);
  assert.match(DOCKER_SETUP_SCRIPT, /ID:-.*ubuntu/);
  assert.match(DOCKER_SETUP_SCRIPT, /24\.04\|26\.04/);
  assert.match(DOCKER_SETUP_SCRIPT, /\/proc\/1\/comm/);
  assert.match(DOCKER_SETUP_SCRIPT, /systemd must be running as PID 1/);
  assert.match(DOCKER_SETUP_SCRIPT, /command -v systemctl/);
  assert.match(DOCKER_SETUP_SCRIPT, /sudo -n true/);
  assert.match(DOCKER_SETUP_SCRIPT, /fail 26 'A sudo password is required/);
  assert.match(DOCKER_SETUP_SCRIPT, /apt-get install -y docker\.io/);
  assert.match(DOCKER_SETUP_SCRIPT, /systemctl enable --now docker/);
  assert.match(DOCKER_SETUP_SCRIPT, /usermod -aG docker/);
  assert.match(DOCKER_SETUP_SCRIPT, /visudo -cf/);
  assert.match(DOCKER_SETUP_SCRIPT, /runuser -u/);
  assert.doesNotMatch(DOCKER_SETUP_SCRIPT, /docker system prune|docker rm|docker volume rm|chmod 777/);
  assert.ok(DOCKER_SETUP_SCRIPT.indexOf('Unsupported Ubuntu release') < DOCKER_SETUP_SCRIPT.indexOf('apt-get update'));
  assert.ok(DOCKER_SETUP_SCRIPT.indexOf('systemd must be running as PID 1') < DOCKER_SETUP_SCRIPT.indexOf('apt-get update'));
  assert.ok(DOCKER_SETUP_SCRIPT.indexOf('command -v systemctl') < DOCKER_SETUP_SCRIPT.indexOf('apt-get update'));
  assert.ok(DOCKER_SETUP_SCRIPT.indexOf('sudo -n true') < DOCKER_SETUP_SCRIPT.indexOf('apt-get update'));
  const packageInstall = DOCKER_SETUP_SCRIPT.indexOf('apt-get install -y docker.io');
  for (const preflight of [
    'Unsupported Ubuntu release',
    'systemd must be running as PID 1',
    'A sudo password is required for this one-time Docker setup.',
  ]) {
    assert.ok(DOCKER_SETUP_SCRIPT.indexOf(preflight) < packageInstall, `${preflight} must fail before package installation`);
  }
});

test('Docker 密碼重試腳本只從 stdin 讀取一次 sudo 密碼，拒絕時不開始安裝', () => {
  const command = dockerSetupCommand({ readSudoPassword: true });
  const match = /^sh -c "\$\(printf '%s' '([A-Za-z0-9+/=]+)' \| base64 -d\)"$/.exec(command);
  assert.ok(match, '固定腳本必須以 sh -c 執行，保留 SSH channel stdin');
  assert.equal(Buffer.from(match[1], 'base64').toString('utf8'), DOCKER_SETUP_PASSWORD_SCRIPT);
  assert.match(DOCKER_SETUP_PASSWORD_SCRIPT, /IFS= read -r SUDO_PASSWORD/);
  assert.match(DOCKER_SETUP_PASSWORD_SCRIPT, /sudo -S -p '' -v/);
  assert.match(DOCKER_SETUP_PASSWORD_SCRIPT, /unset SUDO_PASSWORD/);
  assert.match(DOCKER_SETUP_PASSWORD_SCRIPT, /fail 27/);
  assert.match(DOCKER_SETUP_PASSWORD_SCRIPT, /sudo -k/);
  assert.ok(DOCKER_SETUP_PASSWORD_SCRIPT.indexOf('sudo -S -p \'\' -v')
    < DOCKER_SETUP_PASSWORD_SCRIPT.indexOf('apt-get update'), '密碼驗證必須先於套件安裝');
  assert.doesNotMatch(command, /sudo-secret-sentinel/);
});

test('固定 Docker 配置命令不包含 client 可控制的目標或 payload', () => {
  const command = dockerSetupCommand();
  assert.doesNotMatch(command, /(?:attacker|example\.com|docker run|sudo rm)/i);
  assert.equal(dockerSetupCommand(), command);
});
