'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Server, utils } = require('ssh2');
const ssh = require('../lib/ssh');

test('SSHDeck ssh.exec 透過 SSH channel stdin 傳送資料並關閉輸入串流', { timeout: 15_000 }, async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'sshdeck-ssh-stdin-'));
  const dataFile = path.join(directory, 'hosts.json');
  const clientKey = utils.generateKeyPairSync('ed25519', { comment: 'sshdeck-stdin-client' });
  const serverKey = utils.generateKeyPairSync('ed25519', { comment: 'sshdeck-stdin-server' });
  const parsedServerKey = utils.parseKey(serverKey.private);
  const expectedFingerprint = ssh.fingerprint(parsedServerKey.getPublicSSH());
  let receivedCommand;
  let receivedInput = Buffer.alloc(0);
  let server;
  try {
    server = new Server({ hostKeys: [serverKey.private] }, (client) => {
      client.on('authentication', (context) => context.accept());
      client.on('ready', () => {
        client.on('session', (acceptSession) => {
          const session = acceptSession();
          session.on('exec', (acceptExec, _reject, info) => {
            receivedCommand = info.command;
            const channel = acceptExec();
            channel.on('data', (chunk) => {
              receivedInput = Buffer.concat([receivedInput, chunk]);
            });
            channel.on('end', () => {
              channel.write(`stdin-bytes:${receivedInput.length}\n`);
              channel.exit(0);
              channel.end();
            });
          });
        });
      });
    });
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });

    const secret = Buffer.from('fixture-only-ssh-stdin-value\n');
    let stdout = '';
    let stderr = '';
    const code = await ssh.exec(dataFile, {
      alias: 'stdin-target',
      hostname: '127.0.0.1',
      port: server.address().port,
      username: 'fixture-user',
      keyPath: path.join(directory, 'client-key'),
      [ssh.SERVICE_PRIVATE_KEY]: Buffer.from(clientKey.private),
    }, '', 'fixed-ssh-command', {
      expectedFingerprint,
      stdinData: secret,
      onStdout: (chunk) => { stdout += chunk.toString('utf8'); },
      onStderr: (chunk) => { stderr += chunk.toString('utf8'); },
    });

    assert.equal(code, 0, stderr);
    assert.equal(receivedCommand, 'fixed-ssh-command');
    assert.deepEqual(receivedInput, Buffer.from('fixture-only-ssh-stdin-value\n'));
    assert.equal(stdout, `stdin-bytes:${Buffer.byteLength('fixture-only-ssh-stdin-value\n')}\n`);
    assert.equal(stderr, '');
  } finally {
    if (server) await new Promise((resolve) => server.close(resolve));
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
