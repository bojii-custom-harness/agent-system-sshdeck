/* SSHDeck 整合模式 Runtime 管理頁；standalone SSHDeck 不顯示此功能。 */
(() => {
  'use strict';
  const config = window.sshdeckConfig || {};
  if (!config.agentSystemIntegration) return;

  const query = (selector) => document.querySelector(selector);
  const tab = query('#containers-tab');
  const panel = query('#containers-panel');
  const runtimeList = query('#managed-runtimes');
  const hostList = query('#managed-hosts');
  const error = query('#managed-runtimes-error');
  const loading = query('#managed-runtimes-loading');
  const filterIDs = ['kind', 'project', 'group', 'status'];
  const statusLabels = {
    standby: '待命（尚未建立容器）',
    provisioning: '準備／啟動中',
    running: '運作中',
    stopping: '停止中',
    stopped: '已停止',
    archived: '已封存',
    unavailable: '無法使用',
    'cleanup-pending': '清理待處理',
    deleting: '刪除中',
    unknown: '無法確認',
  };
  let runtimes = [];
  let hosts = null;
  let inventoryFailed = false;
  let healthFailed = false;
  let checkedAt = null;
  let requestNumber = 0;
  let pollTimer;
  const pending = new Set();
  const quickTunnelStatuses = new Map();
  const quickTunnelErrors = new Map();
  const quickTunnelPending = new Set();
  const quickTunnelGenerations = new Map();
  const defaultQuickTunnelPort = 8080;

  tab.hidden = false;

  function formatTime(value) {
    if (!value) return '尚無檢查時間';
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? value : date.toLocaleString();
  }

  function setFilterOptions(select, options, selected) {
    select.replaceChildren(new Option('全部', ''));
    for (const option of options) {
      const element = new Option(option.label, option.value);
      select.add(element);
    }
    select.value = options.some((option) => option.value === selected) ? selected : '';
  }

  function updateFilters() {
    const previousProject = query('#managed-project-filter').value;
    const previousGroup = query('#managed-group-filter').value;
    const previousStatus = query('#managed-status-filter').value;
    const projects = [...new Set(runtimes.map((runtime) => runtime.projectName))].sort();
    const groups = new Map();
    for (const runtime of runtimes) {
      if (runtime.groupID && runtime.groupName) groups.set(runtime.groupID, runtime.groupName);
    }
    const statuses = [...new Set(runtimes.map(runtimeStatus))]
      .sort()
      .map((status) => ({ value: status, label: statusLabels[status] || statusLabels.unknown }));
    setFilterOptions(query('#managed-project-filter'), projects.map((value) => ({ value, label: value })), previousProject);
    setFilterOptions(query('#managed-group-filter'), [...groups].map(([value, label]) => ({ value, label })).sort((a, b) => a.label.localeCompare(b.label)), previousGroup);
    setFilterOptions(query('#managed-status-filter'), statuses, previousStatus);
  }

  function selectedFilters() {
    return Object.fromEntries(filterIDs.map((name) => [name, query(`#managed-${name}-filter`).value]));
  }

  function currentHostHealth(alias) {
    if (!alias || alias === 'local') return null;
    if (healthFailed || !hosts) return { alias, connection: 'unknown', docker: 'unknown', checkedAt };
    return hosts.find((host) => host.alias === alias)
      || { alias, connection: 'unknown', docker: 'unknown', checkedAt };
  }

  function hostState(host) {
    if (host.connection === 'unavailable') return 'unavailable';
    if (host.connection !== 'connected' || host.docker === 'unknown') return 'unknown';
    if (host.docker === 'not-ready') return 'not-ready';
    return 'ready';
  }

  function connectionLabel(state) {
    return ({
      connected: 'SSHDeck 主機連線正常',
      unavailable: 'SSHDeck 主機無法連線',
      unknown: 'SSHDeck 主機狀態無法確認',
    })[state] || 'SSHDeck 主機狀態無法確認';
  }

  function dockerLabel(state) {
    return ({
      ready: 'Docker Engine 就緒',
      'not-ready': 'Docker Engine 未就緒',
      unknown: 'Docker Engine 狀態無法確認',
    })[state] || 'Docker Engine 狀態無法確認';
  }

  function renderHosts() {
    const aliases = new Set((hosts || []).map((host) => host.alias));
    for (const runtime of runtimes) {
      if (runtime.hostAlias && runtime.hostAlias !== 'local') aliases.add(runtime.hostAlias);
    }
    hostList.replaceChildren();
    for (const alias of [...aliases].sort()) {
      const host = currentHostHealth(alias);
      const item = document.createElement('li');
      const heading = document.createElement('h4');
      heading.textContent = alias;
      const status = document.createElement('p');
      status.className = 'managed-host-status';
      status.dataset.state = hostState(host);
      status.textContent = `${connectionLabel(host.connection)}；${dockerLabel(host.docker)}`;
      const timestamp = document.createElement('p');
      timestamp.textContent = `最後檢查：${formatTime(host.checkedAt)}`;
      item.append(heading, status, timestamp);
      hostList.append(item);
    }
    query('#managed-hosts-empty').hidden = aliases.size > 0;
  }

  function runtimeStatus(runtime) {
    return inventoryFailed ? 'unknown' : (statusLabels[runtime.status] ? runtime.status : 'unknown');
  }

  function quickTunnelStatusLabel(status) {
    return ({
      stopped: '已停止',
      starting: '連線建立中',
      connected: '已連線',
      unavailable: '狀態無法確認',
    })[status] || '狀態無法確認';
  }

  function isQuickTunnelUrl(value) {
    try {
      const url = new URL(value);
      return url.protocol === 'https:' && /^[a-z0-9-]+\.trycloudflare\.com$/i.test(url.hostname)
        && !url.port && (url.pathname === '/' || !url.pathname)
        && !url.username && !url.password && !url.search && !url.hash;
    } catch { return false; }
  }

  function renderQuickTunnel(runtime) {
    const project = runtime.projectName;
    const state = quickTunnelStatuses.get(project);
    const failure = quickTunnelErrors.get(project);
    const section = document.createElement('section');
    section.className = 'managed-quick-tunnel';
    section.setAttribute('aria-label', `${project} Cloudflare Quick Tunnel`);
    const heading = document.createElement('h5');
    heading.textContent = 'Cloudflare Quick Tunnel';
    const status = document.createElement('p');
    status.className = 'managed-quick-tunnel-status';
    const busy = quickTunnelPending.has(project);
    status.dataset.state = busy ? 'starting' : failure ? 'unavailable' : (state?.connector || 'unknown');
    status.textContent = busy
      ? '正在套用設定並啟動 tunnel…'
      : failure
      ? `狀態無法取得：${failure}`
      : `狀態：${quickTunnelStatusLabel(state?.connector)}`;
    section.append(heading, status);

    if (state?.url && isQuickTunnelUrl(state.url)) {
      const link = document.createElement('a');
      link.href = state.url;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      link.textContent = state.url;
      link.setAttribute('aria-label', `${project} 的 Cloudflare Quick Tunnel 網址（在新分頁開啟）`);
      section.append(link);
    }

    const controls = document.createElement('div');
    controls.className = 'managed-quick-tunnel-controls';
    const label = document.createElement('label');
    label.textContent = 'Project API Port';
    const port = document.createElement('input');
    port.type = 'number';
    port.min = '1';
    port.max = '65535';
    port.step = '1';
    port.value = String(state?.port || defaultQuickTunnelPort);
    label.append(port);
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = '套用連接埠並啟動';
    const runtimeReady = runtimeStatus(runtime) === 'running';
    port.disabled = busy || !runtimeReady;
    button.disabled = busy || !runtimeReady;
    button.onclick = () => configureQuickTunnel(runtime, port.value);
    controls.append(label, button);
    section.append(controls);

    const note = document.createElement('p');
    note.className = 'managed-quick-tunnel-note';
    note.textContent = '免 Cloudflare 帳號的臨時公開網址（適合開發／測試，非正式服務）。請在 Project API／應用程式本身設定存取保護；Runtime 停止時 tunnel 會一併停止，網址可能變更。';
    section.append(note);
    return section;
  }

  function renderRuntimeRow(runtime) {
    const item = document.createElement('li');
    const article = document.createElement('article');
    const heading = document.createElement('h4');
    heading.textContent = runtime.displayName || (runtime.kind === 'bot-os' ? 'Bot OS' : 'Project Main Runtime');
    const kind = document.createElement('p');
    kind.textContent = `類型：${runtime.kind === 'bot-os' ? 'Bot OS' : 'Project Main Runtime'}`;
    const project = document.createElement('p');
    project.textContent = `Project：${runtime.projectName}`;
    const group = document.createElement('p');
    group.textContent = runtime.groupName ? `Bot Group：${runtime.groupName}` : 'Bot Group：不適用';
    const profile = document.createElement('p');
    profile.textContent = runtime.profileName ? `Profile：${runtime.profileName}` : 'Profile：不適用';
    const host = document.createElement('p');
    const health = currentHostHealth(runtime.hostAlias);
    host.textContent = `主機：${runtime.hostAlias || '尚未配置'}${health ? `；${connectionLabel(health.connection)}；${dockerLabel(health.docker)}` : ''}`;
    const state = runtimeStatus(runtime);
    const status = document.createElement('p');
    status.className = 'managed-runtime-status';
    status.dataset.state = state;
    status.textContent = `狀態：${inventoryFailed ? '無法確認（清單檢查失敗）' : (statusLabels[state] || statusLabels.unknown)}`;
    const timestamp = document.createElement('p');
    timestamp.textContent = `最後檢查：${formatTime(inventoryFailed ? checkedAt : runtime.checkedAt)}`;
    const actions = document.createElement('div');
    actions.className = 'managed-runtime-actions';
    const key = `${runtime.kind}:${runtime.id}`;
    if (runtime.canStart || runtime.canStop) {
      const action = runtime.canStart ? 'start' : 'stop';
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = action === 'start' ? '啟動' : '停止';
      button.disabled = pending.has(key) || state === 'unknown';
      button.onclick = () => operate(runtime, action, key);
      actions.append(button);
    } else {
      const unavailable = document.createElement('span');
      unavailable.textContent = '目前無可用操作';
      actions.append(unavailable);
    }
    article.append(heading, kind, project, group, profile, host, status, timestamp, actions);
    if (runtime.kind === 'project-main') article.append(renderQuickTunnel(runtime));
    item.append(article);
    return item;
  }

  function renderRuntimes() {
    const filters = selectedFilters();
    const visible = runtimes.filter((runtime) => (
      (!filters.kind || runtime.kind === filters.kind)
      && (!filters.project || runtime.projectName === filters.project)
      && (!filters.group || runtime.groupID === filters.group)
      && (!filters.status || runtimeStatus(runtime) === filters.status)
    ));
    runtimeList.replaceChildren(...visible.map(renderRuntimeRow));
    query('#managed-runtimes-empty').hidden = visible.length > 0;
  }

  function render() {
    updateFilters();
    renderHosts();
    renderRuntimes();
  }

  async function readJson(path, options = {}) {
    const response = await fetch(path, {
      cache: 'no-store',
      headers: { accept: 'application/json', ...(options.headers || {}) },
      ...options,
    });
    let payload;
    try { payload = await response.json(); }
    catch { payload = null; }
    if (!response.ok) {
      const failure = new Error(payload?.message || payload?.error || `HTTP ${response.status}`);
      failure.code = payload?.code;
      throw failure;
    }
    return payload;
  }

  async function refresh() {
    const current = ++requestNumber;
    checkedAt = new Date().toISOString();
    loading.hidden = false;
    error.textContent = '';
    query('#refresh-managed-runtimes').disabled = true;
    const [inventory, health] = await Promise.allSettled([
      readJson('/bff/managed-runtimes'),
      readJson('/bff/agent-bots/remote-hosts/health'),
    ]);
    if (current !== requestNumber) return;
    inventoryFailed = inventory.status === 'rejected';
    healthFailed = health.status === 'rejected';
    if (!inventoryFailed) {
      runtimes = Array.isArray(inventory.value?.runtimes) ? inventory.value.runtimes : [];
    }
    if (!inventoryFailed) {
      const projects = [...new Set(runtimes
        .filter((runtime) => runtime.kind === 'project-main' && typeof runtime.projectName === 'string')
        .map((runtime) => runtime.projectName))];
      const generations = new Map(projects.map((project) => [project, quickTunnelGenerations.get(project) || 0]));
      const tunnelResults = await Promise.allSettled(projects.map(async (project) => ({
        project,
        status: await readJson(`/bff/project-runtimes/${encodeURIComponent(project)}/cloudflare-quick-tunnel`),
      })));
      if (current !== requestNumber) return;
      for (let index = 0; index < tunnelResults.length; index += 1) {
        const result = tunnelResults[index];
        const project = projects[index];
        if ((quickTunnelGenerations.get(project) || 0) !== generations.get(project)) continue;
        if (result.status === 'fulfilled') {
          quickTunnelStatuses.set(project, result.value.status);
          quickTunnelErrors.delete(project);
        } else {
          quickTunnelErrors.set(project, result.reason.message);
        }
      }
    }
    hosts = healthFailed ? null : (Array.isArray(health.value?.hosts) ? health.value.hosts : []);
    const failures = [];
    if (inventoryFailed) failures.push(`Runtime 清單無法更新：${inventory.reason.message}`);
    if (healthFailed) failures.push(`主機 Health Check 無法完成：${health.reason.message}`);
    error.textContent = failures.join('；');
    loading.hidden = true;
    query('#refresh-managed-runtimes').disabled = false;
    render();
  }

  function schedulePolling() {
    clearTimeout(pollTimer);
    if (window.sshdeck.page !== 'containers' || document.hidden) return;
    const transitioning = pending.size > 0 || quickTunnelPending.size > 0
      || [...quickTunnelStatuses.values()].some((status) => status.connector === 'starting')
      || runtimes.some((runtime) => ['provisioning', 'stopping', 'deleting'].includes(runtime.status));
    pollTimer = setTimeout(async () => {
      await refresh();
      schedulePolling();
    }, transitioning ? 5000 : 30000);
  }

  async function operate(runtime, action, key) {
    pending.add(key);
    renderRuntimes();
    try {
      const route = runtime.kind === 'bot-os'
        ? `/bff/managed-runtimes/bot-os/${encodeURIComponent(runtime.id)}/${action}`
        : `/bff/project-runtimes/${encodeURIComponent(runtime.projectName)}/${action}`;
      await readJson(route, { method: 'POST' });
      await refresh();
    } catch (reason) {
      error.textContent = `無法${action === 'start' ? '啟動' : '停止'} Runtime：${reason.message}`;
    } finally {
      pending.delete(key);
      renderRuntimes();
      schedulePolling();
    }
  }

  async function configureQuickTunnel(runtime, value) {
    const project = runtime.projectName;
    const port = Number(value);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      quickTunnelErrors.set(project, '連接埠必須是 1 到 65535 的整數');
      renderRuntimes();
      return;
    }
    quickTunnelPending.add(project);
    quickTunnelGenerations.set(project, (quickTunnelGenerations.get(project) || 0) + 1);
    quickTunnelErrors.delete(project);
    renderRuntimes();
    try {
      const status = await readJson(`/bff/project-runtimes/${encodeURIComponent(project)}/cloudflare-quick-tunnel`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ port }),
      });
      quickTunnelStatuses.set(project, status);
      quickTunnelErrors.delete(project);
    } catch (reason) {
      quickTunnelErrors.set(project, reason.message);
    } finally {
      quickTunnelPending.delete(project);
      renderRuntimes();
      schedulePolling();
    }
  }

  query('#refresh-managed-runtimes').onclick = () => refresh().finally(schedulePolling);
  for (const name of filterIDs) query(`#managed-${name}-filter`).onchange = renderRuntimes;
  window.sshdeck.on('pagechange', ({ detail }) => {
    clearTimeout(pollTimer);
    if (detail.page === 'containers') refresh().finally(schedulePolling);
  });
  document.addEventListener('visibilitychange', () => {
    clearTimeout(pollTimer);
    if (!document.hidden && window.sshdeck.page === 'containers') refresh().finally(schedulePolling);
  });
})();
