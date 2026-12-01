'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { randomBytes } = require('node:crypto');
const { startUi } = require('../bin/sshdeck.js');

let browserModule = process.env.SSHDECK_PLAYWRIGHT_MODULE;
if (!browserModule) {
  try { browserModule = require.resolve('playwright'); } catch { browserModule = null; }
}

function readBody(request) {
  return new Promise((resolve, reject) => {
    let body = '';
    request.setEncoding('utf8');
    request.on('data', (chunk) => { body += chunk; });
    request.once('end', () => resolve(body));
    request.once('error', reject);
  });
}

function sendJson(response, status, payload) {
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  response.end(JSON.stringify(payload));
}

async function createFakeService(uiToken) {
  const state = {
    execRequests: [],
    genericExecRequests: [],
    trustedFingerprint: null,
    currentFingerprint: 'SHA256:docker-fixture-host-key',
    execBehavior: 'ready',
    locked: false,
    unlockRequests: 0,
    tokenRejected: false,
    holdStarted: false,
    abortedExecs: 0,
    holdWaiters: [],
    abortWaiters: [],
  };
  const server = http.createServer((request, response) => {
    void (async () => {
      if (request.headers.authorization !== `Bearer ${uiToken}`) {
        state.tokenRejected = true;
        return sendJson(response, 401, { code: 'UNAUTHORIZED', error: 'unauthorized' });
      }
      const pathname = new URL(request.url, 'http://127.0.0.1').pathname;
      if (request.method === 'GET' && pathname === '/v1/hosts') {
        return sendJson(response, 200, [
          {
            alias: 'fixture-host',
            hostname: 'ubuntu-fixture',
            port: 22,
            username: 'root',
            trustedFingerprint: state.trustedFingerprint,
          },
          {
            alias: 'fixture-no-key',
            hostname: 'ubuntu-no-key-fixture',
            port: 22,
            username: 'root',
            trustedFingerprint: null,
          },
        ]);
      }
      if (request.method === 'GET' && pathname === '/v1/keys') {
        return sendJson(response, 200, [{
          id: 'fixture-key-id',
          alias: 'fixture-host',
          publicKey: 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFixtureOnly',
          associatedAliases: ['fixture-host'],
        }]);
      }
      if (request.method === 'POST' && pathname === '/v1/unlock') {
        await readBody(request);
        state.unlockRequests += 1;
        state.locked = false;
        response.writeHead(204);
        response.end();
        return;
      }
      if (request.method === 'POST' && pathname === '/v1/hosts/fixture-host/check') {
        await readBody(request);
        return sendJson(response, 200, { ssh: true });
      }
      if (request.method === 'POST' && pathname === '/v1/hosts/fixture-host/exec') {
        const body = JSON.parse(await readBody(request));
        state.genericExecRequests.push(body);
        return sendJson(response, 400, { code: 'UNEXPECTED_GENERIC_EXEC', error: 'Docker setup must use its dedicated route' });
      }
      if (request.method === 'POST' && pathname === '/v1/hosts/fixture-host/docker-setup') {
        const body = JSON.parse(await readBody(request));
        state.execRequests.push(body);
        if (state.locked) {
          return sendJson(response, 423, { code: 'SERVICE_LOCKED', error: 'SSHDeck service 已鎖定' });
        }
        if (state.trustedFingerprint !== state.currentFingerprint
          && body.expectedFingerprint !== state.currentFingerprint) {
          return sendJson(response, 409, {
            code: state.trustedFingerprint ? 'HOST_KEY_CHANGED' : 'HOST_TRUST_REQUIRED',
            error: state.trustedFingerprint ? 'fixture 主機指紋已變更' : '請先核對 fixture 主機指紋',
            fingerprint: state.currentFingerprint,
            ...(state.trustedFingerprint ? { previousFingerprint: state.trustedFingerprint } : {}),
          });
        }
        if (body.expectedFingerprint === state.currentFingerprint) state.trustedFingerprint = state.currentFingerprint;
        response.writeHead(200, {
          'content-type': 'application/x-ndjson; charset=utf-8',
          'cache-control': 'no-store',
        });
        if (state.execBehavior === 'hold') {
          state.holdStarted = true;
          for (const resolve of state.holdWaiters.splice(0)) resolve();
          response.write(`${JSON.stringify({ type: 'stdout', data: 'Docker configuration is still running.\n' })}\n`);
          response.once('close', () => {
            if (response.writableEnded) return;
            state.abortedExecs += 1;
            for (const resolve of state.abortWaiters.splice(0)) resolve();
          });
          return;
        }
        if (state.execBehavior === 'unsupported') {
          response.end(`${JSON.stringify({ type: 'stderr', data: 'Unsupported Ubuntu release.\n' })}\n${JSON.stringify({ type: 'exit', code: 20 })}\n`);
        } else if (state.execBehavior === 'permission-denied') {
          response.end(`${JSON.stringify({ type: 'stderr', data: 'Docker is running, but this SSH account cannot access the daemon.\n' })}\n${JSON.stringify({ type: 'exit', code: 24 })}\n`);
        } else if (['sudo-required', 'sudo-rejected'].includes(state.execBehavior) && !body.sudoPassword) {
          response.end(`${JSON.stringify({ type: 'stderr', data: 'A sudo password is required for this one-time Docker setup.\n' })}\n${JSON.stringify({ type: 'exit', code: 26 })}\n`);
        } else if (state.execBehavior === 'sudo-rejected') {
          response.end(`${JSON.stringify({ type: 'stderr', data: 'The sudo password was rejected.\n' })}\n${JSON.stringify({ type: 'exit', code: 27 })}\n`);
        } else {
          response.end(`${JSON.stringify({ type: 'stdout', data: 'SSHDECK_DOCKER_READY\n' })}\n${JSON.stringify({ type: 'exit', code: 0 })}\n`);
        }
        return;
      }
      return sendJson(response, 404, { code: 'NOT_FOUND', error: 'not found' });
    })().catch((error) => {
      if (!response.headersSent) sendJson(response, 500, { error: error.message });
      else response.destroy(error);
    });
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return {
    ...state,
    get execRequests() { return state.execRequests; },
    get tokenRejected() { return state.tokenRejected; },
    set execBehavior(value) { state.execBehavior = value; },
    get execBehavior() { return state.execBehavior; },
    get trustedFingerprint() { return state.trustedFingerprint; },
    set currentFingerprint(value) { state.currentFingerprint = value; },
    get currentFingerprint() { return state.currentFingerprint; },
    set locked(value) { state.locked = value; },
    get unlockRequests() { return state.unlockRequests; },
    get abortedExecs() { return state.abortedExecs; },
    waitForHold() {
      if (state.holdStarted) return Promise.resolve();
      return new Promise((resolve) => state.holdWaiters.push(resolve));
    },
    waitForAbort() {
      if (state.abortedExecs > 0) return Promise.resolve();
      return new Promise((resolve) => state.abortWaiters.push(resolve));
    },
    url: `http://127.0.0.1:${server.address().port}`,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

test('Chromium：SSHDeck 主機頁可確認並執行固定 Docker 配置，拒絕任意命令', {
  skip: browserModule ? false : '需設定 SSHDECK_PLAYWRIGHT_MODULE 執行瀏覽器驗收。',
  timeout: 60_000,
}, async () => {
  const { chromium } = require(browserModule);
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'sshdeck-docker-setup-ui-'));
  const serviceToken = randomBytes(32).toString('base64url');
  const uiToken = randomBytes(32).toString('base64url');
  const service = await createFakeService(uiToken);
  let ui;
  let browser;
  let context;
  let page;
  let videoDirectory;
  try {
    ui = await startUi({
      mode: 'service',
      port: 0,
      env: {
        SSHDECK_MODE: 'service',
        SSHDECK_BASE_PATH: '/sshdeck',
        SSHDECK_SERVICE_URL: service.url,
        SSHDECK_SERVICE_TOKEN: serviceToken,
        SSHDECK_UI_TOKEN: uiToken,
      },
      openBrowser: async () => {},
      log: () => {},
    });
    browser = await chromium.launch({ headless: true, timeout: 10_000 });
    if (process.env.PLAYWRIGHT_RECORD_VIDEO === '1') {
      videoDirectory = path.join(__dirname, '..', 'test-results', `e2e-video-${new Date().toISOString().replace(/[:.]/g, '-')}`);
      fs.mkdirSync(videoDirectory, { recursive: true });
      context = await browser.newContext({
        recordVideo: { dir: videoDirectory, size: { width: 1280, height: 720 } },
      });
    } else {
      context = await browser.newContext();
    }
    page = await context.newPage();
    page.setDefaultTimeout(15_000);
    const pageErrors = [];
    page.on('pageerror', (error) => pageErrors.push(error.message));
    await page.addInitScript(() => {
      window.__dockerConfirmAccept = true;
      window.__fingerprintConfirmAccept = true;
      window.__serviceUnlockConfirmAccept = true;
      window.__dockerConfirmMessages = [];
      window.confirm = (message) => {
        window.__dockerConfirmMessages.push(String(message));
        const text = String(message);
        if (text.startsWith('SSHDeck service')) return window.__serviceUnlockConfirmAccept;
        if (text.startsWith('SSH 主機指紋')) return window.__fingerprintConfirmAccept;
        return window.__dockerConfirmAccept;
      };
    });

    await page.goto(ui.url);
    await page.locator('#hosts-loading').waitFor({ state: 'hidden' });
    assert.equal(new URL(page.url()).pathname, '/sshdeck/');
    const setupButton = page.locator('#setup-docker');
    assert.equal(await setupButton.isEnabled(), false, '未選取 SSH 主機時不可配置');

    const noKeyRow = page.locator('#hosts > li').filter({ hasText: 'fixture-no-key' });
    await noKeyRow.getByRole('button').click();
    await page.waitForFunction(() => document.querySelector('#target-alias').textContent === 'fixture-no-key');
    assert.equal(await setupButton.isEnabled(), false, '未設定登入金鑰時不可配置');

    const hostRow = page.locator('#hosts > li').filter({ hasText: 'fixture-host' });
    await hostRow.getByRole('button').click();
    await page.locator('#host-workspace').waitFor({ state: 'visible' });
    await page.waitForFunction(() => document.querySelector('#selected-host-actions').textContent.includes('選定主機：fixture-host'));
    const hostActionsText = await page.locator('#selected-host-actions').textContent();
    assert.ok(hostActionsText.includes('fixture-host'), `選定 SSHDeck 主機操作未載入：${hostActionsText}; 錯誤：${await page.locator('#error').textContent()}`);
    assert.equal(await page.locator('#advanced-management').getAttribute('open'), null);
    await setupButton.waitFor({ state: 'visible' });
    assert.equal(await setupButton.isEnabled(), true);

    await page.evaluate(() => { window.__dockerConfirmAccept = false; });
    await setupButton.click();
    assert.equal(service.execRequests.length, 0, '取消確認時不可呼叫遠端命令');
    assert.equal(await page.locator('#docker-setup-sessions > section').count(), 0);

    await page.evaluate(() => { window.__dockerConfirmAccept = true; });
    await setupButton.click();
    await page.locator('#docker-setup-sessions .docker-setup-session').first()
      .getByText('Docker 已配置，已驗證登入帳號的 Docker 與免密 sudo 權限；後續部署會使用新的 SSH 連線。').waitFor();
    const confirmationMessages = await page.evaluate(() => window.__dockerConfirmMessages);
    assert.ok(confirmationMessages.some((message) => (
      message.includes('fixture-host（root@ubuntu-fixture:22）')
      && message.includes('Ubuntu 24.04／26.04 與 systemd')
      && message.includes('遠端 root 或 sudo 權限')
      && message.includes('本次操作中詢問一次，不會保存')
      && message.includes('會將登入帳號加入 docker 群組')
      && message.includes('持續的免密 sudo 管理權限')
    )));
    assert.equal(service.execRequests.length, 2, '首次 host-key challenge 後應以已確認指紋重試一次');
    assert.equal(service.execRequests[0].expectedFingerprint, undefined);
    assert.equal(service.execRequests[1].expectedFingerprint, 'SHA256:docker-fixture-host-key');
    for (const request of service.execRequests) {
      assert.equal(Object.hasOwn(request, 'command'), false, '專用配置 API 不接受任意遠端命令');
      assert.equal(Object.hasOwn(request, 'alias'), false);
    }
    assert.equal(service.genericExecRequests.length, 0, 'Docker 配置不得轉送至通用 exec API');

    service.execBehavior = 'sudo-required';
    const requestsBeforePassword = service.execRequests.length;
    await setupButton.click();
    const passwordDialog = page.locator('#sudo-password-dialog');
    await passwordDialog.waitFor({ state: 'visible' });
    const passwordInput = page.locator('#sudo-password');
    assert.equal(await passwordInput.getAttribute('type'), 'password');
    const testPassword = 'fixture-only-sudo-password';
    await passwordInput.fill(testPassword);
    await passwordDialog.getByRole('button', { name: '繼續配置' }).click();
    await page.locator('#docker-setup-sessions .docker-setup-session').first()
      .getByText('Docker 已配置，已驗證登入帳號的 Docker 與免密 sudo 權限；後續部署會使用新的 SSH 連線。').waitFor();
    assert.equal(await passwordDialog.evaluate((dialog) => dialog.open), false);
    assert.equal(await passwordInput.inputValue(), '', '送出後立即清除密碼欄位');
    assert.equal(service.execRequests.length, requestsBeforePassword + 2, 'sudo 密碼只觸發一次固定配置重試');
    assert.equal(service.execRequests[requestsBeforePassword].sudoPassword, undefined);
    assert.equal(service.execRequests[requestsBeforePassword + 1].sudoPassword, testPassword,
      '密碼只放入專用 Docker setup 要求，不會放進 command 欄位');
    assert.equal(JSON.stringify(service.genericExecRequests).includes(testPassword), false);
    assert.equal(page.url().includes(testPassword), false);
    assert.equal((await page.locator('#docker-setup-sessions').textContent()).includes(testPassword), false);

    service.execBehavior = 'sudo-rejected';
    const requestsBeforeRejectedPassword = service.execRequests.length;
    await setupButton.click();
    await passwordDialog.waitFor({ state: 'visible' });
    await passwordInput.fill(testPassword);
    await passwordDialog.getByRole('button', { name: '繼續配置' }).click();
    await page.getByText(/sudo 密碼錯誤，或此 SSH 登入帳號沒有 sudo 權限/).waitFor();
    assert.equal(service.execRequests.length, requestsBeforeRejectedPassword + 2);
    assert.equal(service.execRequests[requestsBeforeRejectedPassword + 1].sudoPassword, testPassword);

    service.execBehavior = 'sudo-required';
    const requestsBeforePasswordCancel = service.execRequests.length;
    await setupButton.click();
    await passwordDialog.waitFor({ state: 'visible' });
    await passwordDialog.getByRole('button', { name: '取消' }).click();
    await page.getByText('已取消 Docker 配置；尚未執行需要 sudo 的安裝步驟。').waitFor();
    assert.equal(service.execRequests.length, requestsBeforePasswordCancel + 1, '取消密碼輸入不得重試安裝');
    service.execBehavior = 'ready';

    const requestsBeforeFailure = service.execRequests.length;
    service.execBehavior = 'unsupported';
    await page.locator('#setup-docker').click();
    await page.getByText(/Docker 自動配置未完成（遠端結束狀態 20）/).waitFor();
    assert.equal(service.execRequests.length, requestsBeforeFailure + 1);
    assert.match(await page.locator('#docker-setup-sessions pre[role="log"]').first().textContent(), /Unsupported Ubuntu release/);

    const requestsBeforePermission = service.execRequests.length;
    service.execBehavior = 'permission-denied';
    await page.locator('#setup-docker').click();
    await page.getByText(/Docker 已啟動，但登入帳號的 Docker 或免密 sudo 權限驗證失敗/).waitFor();
    assert.equal(service.execRequests.length, requestsBeforePermission + 1, '部分完成不得自動重送');
    assert.match(
      await page.locator('#docker-setup-sessions .docker-setup-session').first().textContent(),
      /配置尚未完成/,
    );

    const oldFingerprint = service.trustedFingerprint;
    const newFingerprint = 'SHA256:docker-fixture-host-key-rotated';
    service.currentFingerprint = newFingerprint;
    service.execBehavior = 'ready';
    const requestsBeforeChangedKey = service.execRequests.length;
    await page.locator('#setup-docker').click();
    await page.locator('#docker-setup-sessions .docker-setup-session').first()
      .getByText('Docker 已配置，已驗證登入帳號的 Docker 與免密 sudo 權限；後續部署會使用新的 SSH 連線。').waitFor();
    assert.equal(service.execRequests.length, requestsBeforeChangedKey + 2, '指紋變更須確認後只重送一次固定命令');
    assert.equal(service.execRequests[requestsBeforeChangedKey].expectedFingerprint, undefined);
    assert.equal(service.execRequests[requestsBeforeChangedKey + 1].expectedFingerprint, newFingerprint);
    assert.equal(service.trustedFingerprint, newFingerprint);
    const changedFingerprintMessage = await page.evaluate(() => window.__dockerConfirmMessages.at(-1));
    assert.ok(changedFingerprintMessage.includes(newFingerprint));
    assert.ok(changedFingerprintMessage.includes(oldFingerprint));

    const newerFingerprint = 'SHA256:docker-fixture-host-key-rotated-again';
    service.currentFingerprint = newerFingerprint;
    const requestsBeforeRejectedFingerprint = service.execRequests.length;
    await page.evaluate(() => { window.__fingerprintConfirmAccept = false; });
    await page.locator('#setup-docker').click();
    await page.locator('#docker-setup-sessions .docker-setup-session').first()
      .getByText(/Docker 自動配置未完成：已拒絕主機指紋/).waitFor();
    assert.equal(service.execRequests.length, requestsBeforeRejectedFingerprint + 1, '拒絕新指紋時不可重送命令');
    assert.equal(service.trustedFingerprint, newFingerprint, '拒絕新指紋不得替換既有信任');

    const requestsBeforeAcceptedFingerprint = service.execRequests.length;
    await page.evaluate(() => { window.__fingerprintConfirmAccept = true; });
    await page.locator('#setup-docker').click();
    await page.locator('#docker-setup-sessions .docker-setup-session').first()
      .getByText('Docker 已配置，已驗證登入帳號的 Docker 與免密 sudo 權限；後續部署會使用新的 SSH 連線。').waitFor();
    assert.equal(service.execRequests.length, requestsBeforeAcceptedFingerprint + 2);
    assert.equal(service.execRequests[requestsBeforeAcceptedFingerprint + 1].expectedFingerprint, newerFingerprint);
    assert.equal(service.trustedFingerprint, newerFingerprint);

    service.locked = true;
    const requestsBeforeCancelledUnlock = service.execRequests.length;
    await page.evaluate(() => { window.__serviceUnlockConfirmAccept = false; });
    await page.locator('#setup-docker').click();
    await page.getByText(/Docker 自動配置未完成：已取消服務解鎖/).waitFor();
    assert.equal(service.execRequests.length, requestsBeforeCancelledUnlock + 1, '拒絕解鎖後不可重送命令');
    assert.equal(service.unlockRequests, 0, '拒絕解鎖不可呼叫解鎖 API');

    const requestsBeforeUnlock = service.execRequests.length;
    await page.evaluate(() => { window.__serviceUnlockConfirmAccept = true; });
    await page.locator('#setup-docker').click();
    await page.locator('#docker-setup-sessions .docker-setup-session').first()
      .getByText('Docker 已配置，已驗證登入帳號的 Docker 與免密 sudo 權限；後續部署會使用新的 SSH 連線。').waitFor();
    assert.equal(service.execRequests.length, requestsBeforeUnlock + 2, '明確解鎖後只重送一次固定命令');
    assert.equal(service.unlockRequests, 1);

    const requestsBeforeCancel = service.execRequests.length;
    service.execBehavior = 'hold';
    await page.locator('#setup-docker').click();
    await service.waitForHold();
    assert.equal(await page.locator('#setup-docker').isEnabled(), false, '遠端操作期間應停用重新配置');
    const heldSession = page.locator('#docker-setup-sessions .docker-setup-session').first();
    await heldSession.getByRole('button', { name: '中斷 SSH 工作階段' }).click();
    await heldSession.getByText(/本機 SSH 工作階段已中斷/).waitFor();
    await service.waitForAbort();
    assert.equal(service.execRequests.length, requestsBeforeCancel + 1, '中斷工作階段不可自動重送');
    assert.equal(service.abortedExecs, 1);

    const requestsBeforeInvalidPayload = service.execRequests.length;
    const invalid = await fetch(`${ui.url}api/hosts/fixture-host/docker-setup`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ command: 'docker system prune -af' }),
    });
    assert.equal(invalid.status, 400);
    assert.equal(service.execRequests.length, requestsBeforeInvalidPayload, '專用配置 route 不得轉送瀏覽器提供的命令');
    const insecurePassword = await fetch(`${ui.url}api/hosts/fixture-host/docker-setup`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sudoPassword: 'fixture-only-not-a-secret' }),
    });
    assert.equal(insecurePassword.status, 400, '缺少 HTTPS／localhost browser Origin 時不得轉送 sudo 密碼');
    assert.equal((await insecurePassword.json()).code, 'INSECURE_SUDO_PASSWORD_TRANSPORT');
    assert.equal(service.execRequests.length, requestsBeforeInvalidPayload, '不安全傳輸不得抵達 SSHDeck service');
    assert.equal(service.tokenRejected, false);
    const browserContent = await page.evaluate(() => document.documentElement.innerHTML + document.body.innerText);
    assert.equal(browserContent.includes(serviceToken), false, 'service token 不得進入瀏覽器內容');
    assert.equal(browserContent.includes(uiToken), false, 'UI token 不得進入瀏覽器內容');
    for (const request of service.execRequests) {
      assert.equal(JSON.stringify(request).includes(serviceToken), false);
      assert.equal(JSON.stringify(request).includes(uiToken), false);
    }
    assert.deepEqual(pageErrors, []);
  } finally {
    if (context) {
      const video = page?.video();
      await context.close();
      if (videoDirectory && video) {
        const videoPath = await video.path();
        assert.ok(fs.statSync(videoPath).size > 0, 'Docker 配置 E2E WebM 不可為空');
        console.log(`E2E_VIDEO=${videoPath}`);
      }
    }
    if (browser) await browser.close();
    if (ui) await new Promise((resolve) => ui.close(resolve));
    await service.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
