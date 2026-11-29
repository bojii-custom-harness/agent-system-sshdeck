'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { startUi } = require('../bin/sshdeck.js');

let browserModule;
try {
  browserModule = process.env.SSHDECK_PLAYWRIGHT_MODULE || require.resolve('playwright');
} catch {
  browserModule = null;
}

test('standalone SSHDeck 不顯示 Agent System 容器管理入口', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'sshdeck-managed-standalone-'));
  const server = await startUi({
    port: 0,
    dataFile: path.join(directory, 'hosts.json'),
    openBrowser: async () => {},
    log: () => {},
  });
  try {
    const html = await (await fetch(server.url)).text();
    assert.match(html, /"agentSystemIntegration":false/);
    assert.match(html, /managed-runtimes\.js/);
    const asset = await fetch(new URL('/assets/managed-runtimes.js', server.url));
    assert.equal(asset.status, 200);
    assert.equal(asset.headers.get('cache-control'), 'no-store');
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('Agent System 內嵌 SSHDeck 顯示安全的 Runtime 清單與 Health Check', {
  skip: browserModule ? false : '需安裝 Playwright 才能執行瀏覽器驗收。',
}, async () => {
  const { chromium } = require(browserModule);
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'sshdeck-managed-runtimes-'));
  const server = await startUi({
    port: 0,
    dataFile: path.join(directory, 'hosts.json'),
    env: { ...process.env, SSHDECK_AGENT_SYSTEM_INTEGRATION: 'true' },
    openBrowser: async () => {},
    log: () => {},
  });
  const botID = '11111111-1111-4111-8111-111111111111';
  let botStatus = 'standby';
  let projectStatus = 'running';
  let healthFails = false;
  let browser;
  let context;
  let page;
  let videoDirectory;
  try {
    browser = await chromium.launch({ headless: true });
    if (process.env.PLAYWRIGHT_RECORD_VIDEO === '1') {
      videoDirectory = path.join(__dirname, '..', 'test-results', `e2e-video-${new Date().toISOString().replace(/[:.]/g, '-')}`);
      fs.mkdirSync(videoDirectory, { recursive: true });
      context = await browser.newContext({ recordVideo: { dir: videoDirectory, size: { width: 1280, height: 720 } } });
      page = await context.newPage();
    } else {
      context = await browser.newContext();
      page = await context.newPage();
    }
    const pageErrors = [];
    page.on('pageerror', (reason) => pageErrors.push(reason.message));
    await page.addInitScript(() => {
      const nativeSetTimeout = window.setTimeout.bind(window);
      window.__managedTimeouts = [];
      window.setTimeout = (callback, delay, ...args) => {
        if (delay >= 1000) window.__managedTimeouts.push(delay);
        return nativeSetTimeout(callback, delay, ...args);
      };
    });
    await page.route('**/bff/managed-runtimes', (route) => route.fulfill({
      contentType: 'application/json',
      body: JSON.stringify({
        runtimes: [
          {
            kind: 'bot-os', id: botID, projectName: 'demo', displayName: '<img src=x onerror=alert(1)>',
            profileID: '22222222-2222-4222-8222-222222222222', profileName: 'Builder',
            groupID: '33333333-3333-4333-8333-333333333333', groupName: 'QA',
            status: botStatus, hostAlias: 'ubuntu-a', checkedAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(), errorCode: null,
            canStart: botStatus === 'standby' || botStatus === 'stopped', canStop: botStatus === 'running',
          },
          {
            kind: 'project-main', id: '44444444-4444-4444-8444-444444444444',
            projectName: 'demo', displayName: 'Project Main Runtime',
            profileID: null, profileName: null, groupID: null, groupName: null,
            status: projectStatus, hostAlias: 'ubuntu-a', checkedAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(), errorCode: null,
            canStart: projectStatus === 'stopped', canStop: projectStatus === 'running',
          },
        ],
      }),
    }));
    await page.route('**/bff/agent-bots/remote-hosts/health', (route) => route.fulfill({
      status: healthFails ? 503 : 200,
      contentType: 'application/json',
      body: JSON.stringify(healthFails ? { code: 'UNAVAILABLE', message: 'health unavailable' } : {
        hosts: [{ alias: 'ubuntu-a', checkedAt: new Date().toISOString(), connection: 'connected', docker: 'ready' }],
      }),
    }));
    await page.route(`**/bff/managed-runtimes/bot-os/${botID}/start`, async (route) => {
      botStatus = 'provisioning';
      await route.fulfill({ status: 202, contentType: 'application/json', body: '{"accepted":true}' });
    });
    await page.route('**/bff/project-runtimes/demo/stop', async (route) => {
      projectStatus = 'stopped';
      await route.fulfill({ status: 202, contentType: 'application/json', body: '{"project":"demo","phase":"stopping"}' });
    });

    await page.goto(server.url);
    await page.locator('#hosts-loading').waitFor({ state: 'hidden' });
    assert.deepEqual(await page.getByRole('tab').allTextContents(), ['主機操作', '建立指南', '容器管理']);
    await page.getByRole('tab', { name: '容器管理' }).click();
    await page.getByRole('heading', { name: '<img src=x onerror=alert(1)>' }).waitFor();
    assert.equal(await page.locator('#managed-runtimes img').count(), 0, '受管名稱以文字呈現，不可執行 HTML');
    assert.match(await page.locator('#managed-hosts').textContent(), /主機連線正常/);
    assert.match(await page.locator('#managed-hosts').textContent(), /Docker Engine 就緒/);
    assert.ok((await page.evaluate(() => window.__managedTimeouts)).includes(30000), '閒置管理頁每 30 秒執行 health check');

    const botRow = page.locator('#managed-runtimes > li').filter({ hasText: 'Builder' });
    assert.match(await botRow.textContent(), /待命（尚未建立容器）/);
    await botRow.getByRole('button', { name: '啟動' }).click();
    await botRow.getByText('準備／啟動中').waitFor();
    assert.ok((await page.evaluate(() => window.__managedTimeouts)).includes(5000), 'Runtime 操作進行時加快輪詢');

    const projectRow = page.locator('#managed-runtimes > li').filter({ hasText: 'Project Main Runtime' });
    await projectRow.getByRole('button', { name: '停止' }).click();
    await projectRow.getByText('已停止').waitFor();

    healthFails = true;
    await page.getByRole('button', { name: '重新整理' }).click();
    await page.getByText('SSHDeck 主機狀態無法確認').first().waitFor();
    assert.equal(await page.locator('#managed-hosts .managed-host-status').getAttribute('data-state'), 'unknown');
    assert.deepEqual(pageErrors, []);
  } finally {
    if (context) {
      const video = page?.video();
      await context.close();
      if (videoDirectory && video) {
        const videoPath = await video.path();
        const size = fs.statSync(videoPath).size;
        assert.ok(size > 0, '主要操作流程的 WebM 錄影不可為空');
        console.log(`E2E_VIDEO=${videoPath}`);
      }
    }
    if (browser) await browser.close();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
