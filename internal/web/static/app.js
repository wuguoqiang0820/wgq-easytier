import { initThemeToggle } from './vendor/theme.js';

const state = {
  items: [],
  selectedId: '',
};

const $ = (s) => document.querySelector(s);
const $$ = (s) => Array.from(document.querySelectorAll(s));

initThemeToggle({
  storageKey: 'wgq_easytier_theme',
  button: $('#btn-theme-toggle'),
});

function toast(msg, isErr = false) {
  const el = $('#toast');
  $('#toast-text').textContent = msg;
  $('#toast-dot').className = `wb-dot ${isErr ? 'is-err' : 'is-ok'}`;
  el.classList.remove('wb-hidden');
  clearTimeout(toast._t);
  toast._t = setTimeout(() => el.classList.add('wb-hidden'), 4200);
}

async function api(path, opts = {}) {
  const res = await fetch(path, {
    headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
    ...opts,
  });
  const json = await res.json().catch(() => ({ ok: false, error: `HTTP ${res.status}` }));
  if (!res.ok || !json.ok) throw new Error(json.error || `HTTP ${res.status}`);
  return json.data;
}

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

// Sync styled workbench switches with hidden checkboxes
function syncSwitches() {
  $$('[data-switch-for]').forEach((sw) => {
    const input = sw.parentElement?.querySelector('input[type="checkbox"]');
    if (!input) return;
    sw.classList.toggle('is-on', input.checked);
    if (!sw.dataset.bound) {
      sw.dataset.bound = '1';
      input.addEventListener('change', () => sw.classList.toggle('is-on', input.checked));
    }
  });
}
syncSwitches();

// Top segmented tabs
function switchTab(name) {
  $$('.wb-seg-tab').forEach((b) => b.classList.toggle('is-active', b.dataset.tab === name));
  $$('.et-pane').forEach((p) => p.classList.toggle('is-active', p.id === `pane-${name}`));
  if (name === 'admin') loadAdminView();
}
$$('.wb-seg-tab').forEach((b) => b.addEventListener('click', () => switchTab(b.dataset.tab)));

// Mesh detail subtabs
$$('[data-mesh-sub]').forEach((b) => {
  b.addEventListener('click', () => {
    $$('[data-mesh-sub]').forEach((x) => x.classList.toggle('is-active', x === b));
    $$('.et-subpane').forEach((p) => p.classList.toggle('is-active', p.id === `mesh-sub-${b.dataset.meshSub}`));
  });
});

// Admin subtabs
$$('[data-admin-sub]').forEach((b) => {
  b.addEventListener('click', () => {
    $$('[data-admin-sub]').forEach((x) => x.classList.toggle('is-active', x === b));
    $$('.et-admin-sub').forEach((p) => p.classList.toggle('is-active', p.id === `admin-sub-${b.dataset.adminSub}`));
    if (b.dataset.adminSub === 'raw') loadAdminLogs();
  });
});

// Login Modal
const openLogin = () => $('#login-modal').classList.remove('wb-hidden');
const closeLogin = () => $('#login-modal').classList.add('wb-hidden');
$('#btn-open-login').addEventListener('click', openLogin);
$('#btn-empty-login').addEventListener('click', openLogin);
$('#hero-card-servers').addEventListener('click', openLogin);
$('#btn-close-login').addEventListener('click', closeLogin);
$('#btn-cancel-login').addEventListener('click', closeLogin);
$('#login-modal').addEventListener('click', (e) => { if (e.target === e.currentTarget) closeLogin(); });

function currentItem() {
  return state.items.find((x) => x.server.id === state.selectedId) || state.items[0] || null;
}

async function refreshServers() {
  const data = await api('/api/v1/servers');
  state.items = data.items || [];
  if (!state.selectedId && state.items.length) state.selectedId = state.items[0].server.id;
  if (state.selectedId && !state.items.some((x) => x.server.id === state.selectedId)) {
    state.selectedId = state.items[0]?.server.id || '';
  }
  renderOverview();
  renderServerCards();
  renderActivePanel();
}

function renderOverview() {
  const running = state.items.filter((x) => x.runner?.running).length;
  const cur = currentItem();
  $('#hero-srv-count').textContent = String(state.items.length);
  $('#tab-pill-servers').textContent = String(state.items.length);
  $('#hero-srv-sub').textContent = cur ? `当前: ${cur.server.username}@${cur.server.host}` : '点击登录远程 EasyTier Hub';
  $('#hero-mesh-dot').className = `wb-dot ${running > 0 ? 'is-ok is-pulse' : 'is-subtle'}`;
  $('#hero-mesh-val').textContent = running > 0 ? `${running} 在线` : '未加入';
  $('#hero-mesh-sub').textContent = cur?.server.networkName || '支持 TUN 全网 / No-TUN 转发';
}

function renderServerCards() {
  const empty = $('#server-empty');
  const grid = $('#server-cards');
  const panel = $('#active-mesh-panel');
  const has = state.items.length > 0;
  empty.classList.toggle('wb-hidden', has);
  grid.classList.toggle('wb-hidden', !has);
  panel.classList.toggle('wb-hidden', !has);
  if (!has) return;

  grid.innerHTML = '';
  for (const item of state.items) {
    const s = item.server;
    const r = item.runner || {};
    const card = document.createElement('div');
    card.className = `wb-card et-node-card${s.id === state.selectedId ? ' is-selected' : ''}`;
    card.innerHTML = `
      <div class="wb-row wb-between">
        <div class="wb-row">
          <span class="wb-dot ${r.running ? 'is-ok is-pulse' : (s.loggedIn ? 'is-info' : 'is-subtle')}"></span>
          <span class="wb-strong">${esc(s.name || s.host)}</span>
        </div>
        <span class="wb-badge ${s.role === 'admin' ? 'wb-badge-warn' : 'wb-badge-info'}">${s.role === 'admin' ? '管理员' : '成员'}</span>
      </div>
      <div class="wb-mono wb-xs wb-muted wb-break">${esc(s.username)}@${esc(s.host)}:${s.hubPort}</div>
      <div class="wb-row wb-between">
        <span class="wb-badge wb-badge-subtle">${esc(s.networkName || '-')}</span>
        <span class="wb-badge ${r.running ? 'wb-badge-ok' : 'wb-badge-subtle'}">${r.running ? '已加入内网' : '未加入'}</span>
      </div>
    `;
    card.addEventListener('click', () => {
      state.selectedId = s.id;
      renderOverview();
      renderServerCards();
      renderActivePanel();
      refreshTopology();
    });
    grid.appendChild(card);
  }
}

function renderActivePanel() {
  const item = currentItem();
  if (!item) return;
  const { server: s, runner: r } = item;
  $('#active-dot').className = `wb-dot ${r.running ? 'is-ok is-pulse' : 'is-subtle'}`;
  $('#active-title').textContent = `${s.name || s.host} · 共享内网 ${s.networkName || '-'}`;
  const rb = $('#active-role-badge');
  rb.className = `wb-badge ${s.role === 'admin' ? 'wb-badge-warn' : 'wb-badge-info'}`;
  rb.textContent = s.role === 'admin' ? '管理员账号' : '普通成员';
  $('#active-meta').textContent = `独立账号: ${s.username} · 分配 IP: ${s.assignedIpv4 || 'DHCP 自动'} · 模式: ${s.localNoTun ? 'No-TUN 端口转发' : 'TUN 全内网共享'}`;
  $('#stat-net').textContent = s.networkName || '-';
  $('#stat-vip').textContent = s.assignedIpv4 || 'DHCP';
  $('#btn-join-mesh').classList.toggle('wb-hidden', Boolean(r.running));
  $('#btn-leave-mesh').classList.toggle('wb-hidden', !r.running);

  const pf = $('#prefs-form');
  pf.localNoTun.checked = Boolean(s.localNoTun);
  pf.localProxyCidrs.value = (s.localProxyCidrs || []).join(',');
  pf.localPortForwards.value = (s.localPortForwards || [])
    .map((x) => `${x.proto || 'tcp'},${x.bindAddr},${x.dstAddr}${x.comment ? ',' + x.comment : ''}`)
    .join('\n');
  syncSwitches();
}

async function refreshTopology() {
  const item = currentItem();
  if (!item) return;
  try {
    const [topo, logs] = await Promise.all([
      api(`/api/v1/servers/${item.server.id}/mesh/topology`),
      api(`/api/v1/servers/${item.server.id}/mesh/logs?lines=120`),
    ]);
    $('#local-logs').textContent = (logs.logs || []).join('\n') || '尚未启动本地 EasyTier 实例。';
    const peers = (topo.local?.peers?.length ? topo.local.peers : topo.remote?.topology?.peers) || [];
    const direct = peers.filter((p) => p.isDirectP2p).length;
    $('#stat-peers').textContent = String(peers.length);
    $('#stat-p2p').textContent = `${direct} / ${peers.length}`;
    $('#hero-peer-val').textContent = `${peers.length} 节点`;
    $('#hero-p2p-badge').textContent = `P2P ${direct}`;

    const tbody = $('#topo-tbody');
    if (!peers.length) {
      tbody.innerHTML = '<tr><td colspan="7" class="wb-center wb-muted">暂未发现在线节点（加入共享内网后自动刷新）</td></tr>';
      return;
    }
    tbody.innerHTML = peers.map((p) => `
      <tr>
        <td class="wb-strong">${esc(p.hostname || '-')}</td>
        <td class="wb-mono">${esc(p.ipv4 || '-')}</td>
        <td><span class="wb-badge ${p.isDirectP2p ? 'wb-badge-ok' : 'wb-badge-warn'}">${esc(p.cost || '-')}</span></td>
        <td class="wb-mono">${esc(p.latencyMs || '-')}</td>
        <td class="wb-xs wb-muted">${esc(p.natType || '-')}</td>
        <td class="wb-mono wb-xs">${esc(p.tunnelProto || '-')}</td>
        <td class="wb-mono wb-xs">${esc(p.rxBytes || '0')} / ${esc(p.txBytes || '0')}</td>
      </tr>
    `).join('');
  } catch (err) {
    toast(err.message, true);
  }
}

$('#login-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const fd = new FormData(e.target);
  try {
    const data = await api('/api/v1/servers/login', {
      method: 'POST',
      body: JSON.stringify({
        endpoint: fd.get('endpoint'),
        username: fd.get('username'),
        password: fd.get('password'),
        name: fd.get('name'),
      }),
    });
    state.selectedId = data.server.id;
    e.target.reset();
    closeLogin();
    toast(`独立账号 ${data.server.username} 登录成功`);
    await refreshServers();
    await refreshTopology();
  } catch (err) { toast(err.message, true); }
});

$('#btn-refresh-all').addEventListener('click', async () => { await refreshServers(); await refreshTopology(); });
$('#btn-refresh-topo').addEventListener('click', refreshTopology);

$('#btn-join-mesh').addEventListener('click', async () => {
  const item = currentItem();
  if (!item) return;
  try {
    toast('正在拉取内网配置并启动 EasyTier...');
    await api(`/api/v1/servers/${item.server.id}/mesh/join`, { method: 'POST' });
    toast('已加入共享 EasyTier 内网');
    await refreshServers();
    setTimeout(refreshTopology, 1200);
  } catch (err) { toast(err.message, true); }
});

$('#btn-leave-mesh').addEventListener('click', async () => {
  const item = currentItem();
  if (!item) return;
  try {
    await api(`/api/v1/servers/${item.server.id}/mesh/leave`, { method: 'POST' });
    toast('已断开共享内网');
    await refreshServers();
  } catch (err) { toast(err.message, true); }
});

$('#btn-delete-server').addEventListener('click', async () => {
  const item = currentItem();
  if (!item) return;
  if (!confirm(`确定移除服务器记录 ${item.server.name || item.server.host}？`)) return;
  try {
    await api(`/api/v1/servers/${item.server.id}`, { method: 'DELETE' });
    toast('已移除记录');
    await refreshServers();
  } catch (err) { toast(err.message, true); }
});

$('#prefs-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const item = currentItem();
  if (!item) return;
  const fd = new FormData(e.target);
  const cidrs = String(fd.get('localProxyCidrs') || '').split(',').map((s) => s.trim()).filter(Boolean);
  const forwards = String(fd.get('localPortForwards') || '').split('\n').map((l) => l.trim()).filter(Boolean).map((line) => {
    const [proto, bindAddr, dstAddr, comment] = line.split(',').map((s) => (s || '').trim());
    return { proto: proto || 'tcp', bindAddr, dstAddr, comment: comment || '' };
  }).filter((x) => x.bindAddr && x.dstAddr);
  try {
    await api(`/api/v1/servers/${item.server.id}/mesh/prefs`, {
      method: 'PUT',
      body: JSON.stringify({ localNoTun: e.target.localNoTun.checked, localProxyCidrs: cidrs, localPortForwards: forwards }),
    });
    toast('已保存本机接入偏好');
    await refreshServers();
  } catch (err) { toast(err.message, true); }
});

// SSH Private Key picker + live fingerprint inspection
$('#btn-deploy-pick-key').addEventListener('click', () => $('#deploy-key-file').click());
$('#deploy-key-file').addEventListener('change', async (e) => {
  const f = e.target.files?.[0];
  if (!f) return;
  const text = await f.text();
  $('#deploy-form').sshKey.value = text;
  e.target.value = '';
  try {
    const res = await api('/api/v1/ssh/key-info', {
      method: 'POST',
      body: JSON.stringify({ privateKey: text, passphrase: $('#deploy-form').sshKeyPass.value }),
    });
    $('#deploy-key-info').textContent = res.usable
      ? `已识别私钥: ${res.info.label} (${res.info.formatLabel}) · ${res.info.fingerprint}`
      : `提示: ${res.error}`;
  } catch (err) { $('#deploy-key-info').textContent = err.message; }
});

function readDeployPayload() {
  const f = $('#deploy-form');
  const fd = new FormData(f);
  return {
    host: fd.get('host'),
    sshPort: Number(fd.get('sshPort') || 22),
    sshUser: fd.get('sshUser') || 'root',
    sshPassword: fd.get('sshPassword'),
    sudoPassword: fd.get('sudoPassword'),
    sshKey: fd.get('sshKey'),
    sshKeyPass: fd.get('sshKeyPass'),
    hubPort: Number(fd.get('hubPort') || 18500),
    relayPort: Number(fd.get('relayPort') || 11010),
    wsPort: Number(fd.get('wsPort') || 11011),
    networkCidr: fd.get('networkCidr'),
    serverIpv4: fd.get('serverIpv4'),
    networkName: fd.get('networkName'),
    adminUser: fd.get('adminUser'),
    adminPass: fd.get('adminPass'),
    force: f.force.checked,
  };
}

$('#btn-ssh-scan').addEventListener('click', async () => {
  $('#deploy-output').textContent = '正在通过 SSH 只读探查目标服务器...';
  try {
    const res = await api('/api/v1/deploy/scan', { method: 'POST', body: JSON.stringify(readDeployPayload()) });
    $('#deploy-output').textContent = JSON.stringify(res, null, 2);
    toast(res.readyToDeploy ? '探查通过，可以部署' : '探查发现冲突', !res.readyToDeploy);
  } catch (err) { $('#deploy-output').textContent = `错误: ${err.message}`; toast(err.message, true); }
});

$('#deploy-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  $('#deploy-output').textContent = '正在通过 SSH 部署 easytier-server + easytier-hub（直接推送插件内置二进制，无需下载），请稍候...';
  try {
    const res = await api('/api/v1/deploy/server', { method: 'POST', body: JSON.stringify(readDeployPayload()) });
    $('#deploy-output').textContent = (res.deploy?.logs || []).join('\n') + '\n\n' + JSON.stringify(res.deploy, null, 2);
    if (res.server) state.selectedId = res.server.id;
    toast('SSH 远程部署成功');
    await refreshServers();
  } catch (err) { $('#deploy-output').textContent = `部署失败: ${err.message}`; toast(err.message, true); }
});

$('#btn-ssh-uninstall').addEventListener('click', async () => {
  const p = readDeployPayload();
  if (!confirm(`确定通过 SSH 卸载 ${p.host} 上的 EasyTier 与 Hub？`)) return;
  $('#deploy-output').textContent = '正在执行 SSH 卸载...';
  try {
    const res = await api('/api/v1/deploy/uninstall', { method: 'POST', body: JSON.stringify(p) });
    $('#deploy-output').textContent = res.message;
    toast('卸载完成');
  } catch (err) { $('#deploy-output').textContent = `卸载失败: ${err.message}`; toast(err.message, true); }
});

$('#regadmin-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const fd = new FormData(e.target);
  $('#regadmin-output').textContent = '正在通过 SSH 注册管理员账号...';
  try {
    const res = await api('/api/v1/deploy/register-admin', {
      method: 'POST',
      body: JSON.stringify({
        host: fd.get('host'),
        sshPort: Number(fd.get('sshPort') || 22),
        sshUser: fd.get('sshUser') || 'root',
        sshPassword: fd.get('sshPassword'),
        sshKey: fd.get('sshKey'),
        username: fd.get('username'),
        password: fd.get('password'),
        role: fd.get('role'),
        autoLogin: true,
      }),
    });
    $('#regadmin-output').textContent = JSON.stringify(res, null, 2);
    if (res.server) state.selectedId = res.server.id;
    toast(`已通过 SSH 注册 ${res.register.user.username}`);
    await refreshServers();
  } catch (err) { $('#regadmin-output').textContent = `注册失败: ${err.message}`; toast(err.message, true); }
});

// Admin workspace
async function loadAdminView() {
  const item = currentItem();
  const isAdmin = Boolean(item && item.server.loggedIn && item.server.role === 'admin');
  $('#admin-guard').classList.toggle('wb-hidden', isAdmin);
  $('#admin-workspace').classList.toggle('wb-hidden', !isAdmin);
  if (!isAdmin) return;

  const sid = item.server.id;
  try {
    const [cfgRes, usersRes, rawRes] = await Promise.all([
      api(`/api/v1/servers/${sid}/admin/mesh-config`),
      api(`/api/v1/servers/${sid}/admin/users`),
      api(`/api/v1/servers/${sid}/admin/raw-config`),
    ]);
    const c = cfgRes.config;
    $('#admin-banner-title').textContent = `管理员控制台 · ${item.server.name || item.server.host}`;
    $('#admin-svc-state').textContent = `服务状态: ${cfgRes.serviceState || '-'}`;
    $('#admin-banner-sub').textContent = `配置版本 rev=${c.configRevision} · 共享网名 ${c.networkName}`;

    const f = $('#admin-config-form');
    f.publicHost.value = c.publicHost || '';
    f.networkName.value = c.networkName || '';
    f.networkCidr.value = c.networkCidr || '';
    f.serverIpv4.value = c.serverIpv4 || '';
    f.listeners.value = (c.listeners || []).join(',');
    f.relayNetworkWhitelist.value = c.relayNetworkWhitelist || '';
    f.serverProxyCidrs.value = (c.serverProxyCidrs || []).join(',');
    f.allowMemberSubnetProxy.checked = Boolean(c.allowMemberSubnetProxy);
    f.enableKcpProxy.checked = Boolean(c.enableKcpProxy);
    f.enableQuicProxy.checked = Boolean(c.enableQuicProxy);
    f.serverNoTun.checked = Boolean(c.serverNoTun);
    $('#raw-toml-editor').value = rawRes.content || '';
    renderAdminUsers(usersRes.users || []);
  } catch (err) { toast(err.message, true); }
}

function renderAdminUsers(users) {
  const tbody = $('#admin-users-tbody');
  tbody.innerHTML = users.map((u) => `
    <tr>
      <td><div class="wb-strong">${esc(u.username)}</div><div class="wb-xs wb-muted">${esc(u.note || '')}</div></td>
      <td><span class="wb-badge ${u.role === 'admin' ? 'wb-badge-warn' : 'wb-badge-info'}">${esc(u.role)}</span></td>
      <td class="wb-mono">${esc(u.assignedIpv4 || 'DHCP')}</td>
      <td><span class="wb-badge ${u.disabled ? 'wb-badge-subtle' : 'wb-badge-ok'}">${u.disabled ? '已停用' : '正常'}</span></td>
      <td class="wb-actions">
        <button type="button" class="wb-btn wb-btn-xs" data-toggle="${esc(u.id)}" data-disabled="${u.disabled}">${u.disabled ? '启用' : '停用'}</button>
        <button type="button" class="wb-btn wb-btn-danger wb-btn-xs" data-rm="${esc(u.id)}">删除</button>
      </td>
    </tr>
  `).join('');

  const sid = state.selectedId;
  tbody.querySelectorAll('[data-toggle]').forEach((b) => b.addEventListener('click', async () => {
    const nextDisabled = b.dataset.disabled !== 'true';
    try {
      await api(`/api/v1/servers/${sid}/admin/users/${b.dataset.toggle}`, {
        method: 'PUT',
        body: JSON.stringify({ disabled: nextDisabled, rotateSecretOnDisable: true }),
      });
      toast(nextDisabled ? '已停用并轮换共享密钥' : '已重新启用');
      await loadAdminView();
    } catch (err) { toast(err.message, true); }
  }));
  tbody.querySelectorAll('[data-rm]').forEach((b) => b.addEventListener('click', async () => {
    if (!confirm('确定删除该账号并自动轮换共享密钥？')) return;
    try {
      await api(`/api/v1/servers/${sid}/admin/users/${b.dataset.rm}?rotate=true`, { method: 'DELETE' });
      toast('已删除并轮换密钥');
      await loadAdminView();
    } catch (err) { toast(err.message, true); }
  }));
}

$('#admin-config-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = e.target;
  const fd = new FormData(f);
  try {
    await api(`/api/v1/servers/${state.selectedId}/admin/mesh-config`, {
      method: 'PUT',
      body: JSON.stringify({
        publicHost: fd.get('publicHost'),
        networkName: fd.get('networkName'),
        networkCidr: fd.get('networkCidr'),
        serverIpv4: fd.get('serverIpv4'),
        listeners: String(fd.get('listeners') || '').split(',').map((s) => s.trim()).filter(Boolean),
        relayNetworkWhitelist: fd.get('relayNetworkWhitelist'),
        serverProxyCidrs: String(fd.get('serverProxyCidrs') || '').split(',').map((s) => s.trim()).filter(Boolean),
        allowMemberSubnetProxy: f.allowMemberSubnetProxy.checked,
        enableKcpProxy: f.enableKcpProxy.checked,
        enableQuicProxy: f.enableQuicProxy.checked,
        serverNoTun: f.serverNoTun.checked,
        restart: true,
      }),
    });
    toast('配置已保存并重启生效');
    await loadAdminView();
  } catch (err) { toast(err.message, true); }
});

$('#create-member-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const fd = new FormData(e.target);
  try {
    await api(`/api/v1/servers/${state.selectedId}/admin/users`, {
      method: 'POST',
      body: JSON.stringify({
        username: fd.get('username'),
        password: fd.get('password'),
        role: 'user',
        assignedIpv4: fd.get('assignedIpv4'),
        note: fd.get('note'),
      }),
    });
    e.target.reset();
    toast('成员账号创建成功');
    await loadAdminView();
  } catch (err) { toast(err.message, true); }
});

$('#btn-rotate-secret').addEventListener('click', async () => {
  if (!confirm('确定轮换共享内网密钥？')) return;
  try {
    await api(`/api/v1/servers/${state.selectedId}/admin/rotate-secret`, { method: 'POST' });
    toast('密钥已轮换');
    await loadAdminView();
  } catch (err) { toast(err.message, true); }
});

$('#btn-svc-restart').addEventListener('click', async () => {
  try {
    await api(`/api/v1/servers/${state.selectedId}/admin/service/restart`, { method: 'POST' });
    toast('远端 easytier-server 已重启');
  } catch (err) { toast(err.message, true); }
});

async function loadAdminLogs() {
  if (!state.selectedId) return;
  try {
    const res = await api(`/api/v1/servers/${state.selectedId}/admin/logs?lines=160`);
    $('#admin-server-logs').textContent = res.logs || '暂无日志';
  } catch (err) { toast(err.message, true); }
}
$('#btn-load-admin-logs').addEventListener('click', loadAdminLogs);

$('#btn-save-raw-toml').addEventListener('click', async () => {
  try {
    await api(`/api/v1/servers/${state.selectedId}/admin/raw-config`, {
      method: 'PUT',
      body: JSON.stringify({ content: $('#raw-toml-editor').value, restart: true }),
    });
    toast('原始 TOML 已保存并重启');
    await loadAdminView();
  } catch (err) { toast(err.message, true); }
});

refreshServers().then(refreshTopology);
