'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { startUi } = require('../bin/sshdeck');
const ssh = require('../lib/ssh');
const { dockerSetupCommand } = require('../lib/docker-setup');

async function postJson(url, body, { origin = new URL(url).origin } = {}) {
  return fetch(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(origin ? { origin } : {}),
    },
    body: JSON.stringify(body),
  });
}

test('standalone Docker setup 需要密碼時僅經 SSH stdin 重試固定腳本並立即清除 buffer', { timeout: 20_000 }, async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'sshdeck-docker-setup-standalone-'));
  const dataFile = path.join(directory, 'hosts.json');
  const originalExec = ssh.exec;
  const calls = [];
  let ui;
  try {
    ui = await startUi({
      port: 0,
      dataFile,
      openBrowser: async () => {},
      log: () => {},
    });
    const hostResponse = await postJson(`${ui.url}/api/hosts`, {
      alias: 'fixture-host', hostname: 'fixture.invalid', port: 22, username: 'fixture-user',
    });
    assert.equal(hostResponse.status, 201);
    const keyResponse = await postJson(`${ui.url}/api/hosts/fixture-host/key`, { passphrase: 'fixture-key-passphrase' });
    assert.equal(keyResponse.status, 201);

    ssh.exec = async (file, host, passphrase, command, options) => {
      calls.push({
        file,
        host,
        passphrase,
        command,
        stdinData: options.stdinData,
        stdinSnapshot: options.stdinData && Buffer.from(options.stdinData),
      });
      options.onStart();
      if (options.stdinData) options.onStderr(Buffer.from('test fixture received one-time stdin\n'));
      return options.stdinData ? 0 : 26;
    };

    const firstResponse = await postJson(`${ui.url}/api/hosts/fixture-host/docker-setup`, {});
    assert.equal(firstResponse.status, 200);
    const firstEvents = (await firstResponse.text()).trim().split('\n').map((line) => JSON.parse(line));
    assert.equal(firstEvents.at(-1).code, 26, '首次預檢應明確要求一次性 sudo 密碼');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].command, dockerSetupCommand());
    assert.equal(calls[0].stdinData, undefined);

    const password = 'fixture-only-standalone-password';
    const retryResponse = await postJson(`${ui.url}/api/hosts/fixture-host/docker-setup`, { sudoPassword: password });
    assert.equal(retryResponse.status, 200);
    const retryText = await retryResponse.text();
    const retryEvents = retryText.trim().split('\n').map((line) => JSON.parse(line));
    assert.equal(retryEvents.at(-1).code, 0);
    assert.equal(retryText.includes(password), false, 'NDJSON 不得回傳 sudo 密碼');
    assert.equal(calls.length, 2);
    assert.equal(calls[1].command, dockerSetupCommand({ readSudoPassword: true }));
    assert.equal(calls[1].command.includes(password), false, '遠端 command 不得包含 sudo 密碼');
    assert.equal(Buffer.isBuffer(calls[1].stdinData), true);
    assert.deepEqual(calls[1].stdinSnapshot, Buffer.from(`${password}\n`));
    assert.equal(calls[1].stdinData.every((byte) => byte === 0), true, 'SSH 工作階段結束後清零 stdin buffer');

    const beforeInsecure = calls.length;
    const insecureResponse = await postJson(`${ui.url}/api/hosts/fixture-host/docker-setup`, {
      sudoPassword: 'fixture-only-insecure-password',
    }, { origin: null });
    assert.equal(insecureResponse.status, 400, '沒有 HTTPS／localhost Origin 時拒絕密碼');
    assert.equal((await insecureResponse.text()).includes('fixture-only-insecure-password'), false);
    assert.equal(calls.length, beforeInsecure, '不安全密碼要求不得建立 SSH 工作階段');
  } finally {
    ssh.exec = originalExec;
    if (ui) await new Promise((resolve) => ui.close(resolve));
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
