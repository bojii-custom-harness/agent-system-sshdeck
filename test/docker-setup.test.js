'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { DOCKER_SETUP_SCRIPT, dockerSetupCommand } = require('../lib/docker-setup');

test('Docker 配置命令只封裝固定腳本，支援範圍與權限檢查先於安裝', () => {
  const command = dockerSetupCommand();
  const match = /^printf '%s' '([A-Za-z0-9+/=]+)' \| base64 -d \| sh$/.exec(command);
  assert.ok(match, '遠端命令應使用 base64 封裝固定 shell script');
  assert.equal(Buffer.from(match[1], 'base64').toString('utf8'), DOCKER_SETUP_SCRIPT);
  assert.match(DOCKER_SETUP_SCRIPT, /ID:-.*ubuntu/);
  assert.match(DOCKER_SETUP_SCRIPT, /24\.04\|26\.04/);
  assert.match(DOCKER_SETUP_SCRIPT, /\/proc\/1\/comm/);
  assert.match(DOCKER_SETUP_SCRIPT, /systemd must be running as PID 1/);
  assert.match(DOCKER_SETUP_SCRIPT, /command -v systemctl/);
  assert.match(DOCKER_SETUP_SCRIPT, /sudo -n true/);
  assert.match(DOCKER_SETUP_SCRIPT, /apt-get install -y docker\.io/);
  assert.match(DOCKER_SETUP_SCRIPT, /systemctl enable --now docker/);
  assert.match(DOCKER_SETUP_SCRIPT, /No docker-group membership was changed/);
  assert.doesNotMatch(DOCKER_SETUP_SCRIPT, /usermod|docker system prune|docker rm|docker volume rm/);
  assert.ok(DOCKER_SETUP_SCRIPT.indexOf('Unsupported Ubuntu release') < DOCKER_SETUP_SCRIPT.indexOf('apt-get update'));
  assert.ok(DOCKER_SETUP_SCRIPT.indexOf('systemd must be running as PID 1') < DOCKER_SETUP_SCRIPT.indexOf('apt-get update'));
  assert.ok(DOCKER_SETUP_SCRIPT.indexOf('command -v systemctl') < DOCKER_SETUP_SCRIPT.indexOf('apt-get update'));
  assert.ok(DOCKER_SETUP_SCRIPT.indexOf('sudo -n true') < DOCKER_SETUP_SCRIPT.indexOf('apt-get update'));
  const packageInstall = DOCKER_SETUP_SCRIPT.indexOf('apt-get install -y docker.io');
  for (const preflight of [
    'Unsupported Ubuntu release',
    'systemd must be running as PID 1',
    'Root privileges or working non-interactive sudo are required.',
  ]) {
    assert.ok(DOCKER_SETUP_SCRIPT.indexOf(preflight) < packageInstall, `${preflight} must fail before package installation`);
  }
});

test('固定 Docker 配置命令不包含 client 可控制的目標或 payload', () => {
  const command = dockerSetupCommand();
  assert.doesNotMatch(command, /(?:attacker|example\.com|docker run|sudo rm)/i);
  assert.equal(dockerSetupCommand(), command);
});
