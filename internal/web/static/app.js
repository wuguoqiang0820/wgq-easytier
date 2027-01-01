import { initThemeToggle } from './vendor/theme.js';

const state = {
  items: [],
  selectedId: '',
  downloads: null,
  liveFlow: true,
  topoReqId: 0,
  topoController: null,
  topoInFlight: false,
  adminReqId: 0,
  adminController: null,
  adminLogsReqId: 0,
  pollTimer: null,
  actionTimers: new Set(),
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

function readCsrfCookie() {
  const parts = String(document.cookie || '').split(';');
  for (const part of parts) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    if (part.slice(0, idx).trim() === 'etdeck_csrf') {
      return decodeURIComponent(part.slice(idx + 1).trim());
    }
  }
  return '';
}

async function api(path, opts = {}) {
  const csrf = readCsrfCookie();
  const headers = {
    'Content-Type': 'application/json',
    ...(csrf ? { 'X-Etdeck-CSRF': csrf } : {}),
    ...(opts.headers || {}),
  };
  const res = await fetch(path, {
    credentials: 'same-origin',
    ...opts,
    headers,
  });
  const json = await res.json().catch(() => ({ ok: false, error: `HTTP ${res.status}` }));
  if (!res.ok || !json.ok) throw new Error(json.error || `HTTP ${res.status}`);
  return json.data;
}

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

async function copyToClipboard(val) {
  const clean = String(val || '').trim();
  if (!clean || clean === '-') return;
  try {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      await navigator.clipboard.writeText(clean);
    } else {
      const ta = document.createElement('textarea');
      ta.value = clean;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      document.body.removeChild(ta);
    }
    toast(`已复制 ${clean}`);
  } catch {
    toast(`请手动复制: ${clean}`, true);
  }
}

function formatLocalTime(iso) {
  if (!iso) return '离线';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '离线';
  const pad = (n) => String(n).padStart(2, '0');
  return `上次在线 ${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function scheduleActionTimer(fn, ms) {
  const t = setTimeout(() => {
    state.actionTimers.delete(t);
    fn();
  }, ms);
  state.actionTimers.add(t);
}

function clearActionTimers() {
  for (const t of state.actionTimers) clearTimeout(t);
  state.actionTimers.clear();
}

function parseForwardLine(line, lineNo) {
  const rawParts = line.split(',');
  if (rawParts.length < 3) {
    throw new Error(`第 ${lineNo} 行转发格式无效，应为 proto,bindAddr,dstAddr[,comment]`);
  }
  const proto = rawParts[0].trim().toLowerCase() || 'tcp';
  const bindAddr = rawParts[1].trim();
  const dstAddr = rawParts[2].trim();
  const comment = rawParts.slice(3).join(',').trim();
  if (proto !== 'tcp' && proto !== 'udp') {
    throw new Error(`第 ${lineNo} 行协议无效 (${proto})，仅支持 tcp 或 udp`);
  }
  for (const [label, addr] of [['本地监听地址', bindAddr], ['目标地址', dstAddr]]) {
    const idx = addr.lastIndexOf(':');
    const host = idx > 0 ? addr.slice(0, idx).trim() : '';
    const portStr = idx > 0 ? addr.slice(idx + 1).trim() : '';
    const port = Number(portStr);
    if (!host || !/^\d+$/.test(portStr) || !Number.isInteger(port) || port < 1 || port > 65535) {
      throw new Error(`第 ${lineNo} 行${label}无效 (${addr})，需为 host:port 且端口 1-65535`);
    }
  }
  return { proto, bindAddr, dstAddr, comment };
}

function validateHostPort(addr, label) {
  const s = String(addr || '').trim();
  const idx = s.lastIndexOf(':');
  const host = idx > 0 ? s.slice(0, idx).trim() : '';
  const portStr = idx > 0 ? s.slice(idx + 1).trim() : '';
  const port = Number(portStr);
  if (!host || !/^\d+$/.test(portStr) || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`${label}格式无效（需为 host:port 且端口 1-65535）: ${s}`);
  }
}

function cidrHostBounds(cidr) {
  const m = String(cidr || '10.144.0.0/24').trim().match(/^(\d+)\.(\d+)\.(\d+)\.(\d+)\/(\d+)$/);
  if (!m) return { mask: 24, maxHost: 254 };
  const mask = Number(m[5]);
  if (mask < 16 || mask > 30) return { mask: 24, maxHost: 254 };
  const size = 1 << (32 - mask);
  return { mask, maxHost: size - 2 };
}

function notifyPrefsResult(res, okMsg) {
  if (res?.reloadError) {
    toast(`配置已保存，但热重载失败: ${res.reloadError}`, true);
  } else {
    toast(okMsg);
  }
}

async function withBtnBusy(btn, fn) {
  if (!btn || btn.disabled) return;
  btn.disabled = true;
  try {
    return await fn();
  } finally {
    btn.disabled = false;
  }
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
  if (name === 'downloads') loadDownloads(false);
  if (name === 'mesh') scheduleLivePoll(100);
}
$$('.wb-seg-tab').forEach((b) => b.addEventListener('click', () => switchTab(b.dataset.tab)));

// Mesh detail subtabs
$$('[data-mesh-sub]').forEach((b) => {
  b.addEventListener('click', () => {
    $$('[data-mesh-sub]').forEach((x) => x.classList.toggle('is-active', x === b));
    $$('.et-subpane').forEach((p) => p.classList.toggle('is-active', p.id === `mesh-sub-${b.dataset.meshSub}`));
    if (b.dataset.meshSub === 'topo') scheduleLivePoll(100);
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

// Change Password Modal
const openChpw = () => {
  const item = currentItem();
  if (!item || !item.server.loggedIn) {
    toast('当前服务器未登录', true);
    return;
  }
  $('#chpw-form').reset();
  $('#chpw-modal').classList.remove('wb-hidden');
};
const closeChpw = () => $('#chpw-modal').classList.add('wb-hidden');
$('#btn-open-chpw')?.addEventListener('click', openChpw);
$('#btn-close-chpw')?.addEventListener('click', closeChpw);
$('#btn-cancel-chpw')?.addEventListener('click', closeChpw);
$('#chpw-modal')?.addEventListener('click', (e) => { if (e.target === e.currentTarget) closeChpw(); });

function currentItem() {
  return state.items.find((x) => x.server.id === state.selectedId) || state.items[0] || null;
}

function resetTopologyView() {
  $('#stat-peers').textContent = '0';
  $('#stat-p2p').textContent = '0 / 0';
  $('#hero-peer-val').textContent = '0 节点';
  $('#hero-p2p-badge').textContent = 'P2P 0';
  const wrap = $('#mesh-flow-diagram');
  if (wrap) wrap.innerHTML = '';
  const tbody = $('#topo-tbody');
  if (tbody) tbody.innerHTML = '<tr><td colspan="7" class="wb-center wb-muted">正在加载拓扑...</td></tr>';
  const logsEl = $('#local-logs');
  if (logsEl) logsEl.textContent = '正在加载日志...';
}

function resetAdminViewDOM() {
  $('#admin-banner-title').textContent = '管理员控制台';
  $('#admin-svc-state').textContent = '-';
  $('#admin-banner-sub').textContent = '-';
  const f = $('#admin-config-form');
  if (f) f.reset();
  const raw = $('#raw-toml-editor');
  if (raw) raw.value = '';
  const tbody = $('#admin-users-tbody');
  if (tbody) tbody.innerHTML = '';
  const logs = $('#admin-server-logs');
  if (logs) logs.textContent = '点击「刷新」加载远端日志。';
}

async function refreshServers() {
  const prevId = state.selectedId;
  const data = await api('/api/v1/servers');
  state.items = data.items || [];
  if (!state.selectedId && state.items.length) state.selectedId = state.items[0].server.id;
  if (state.selectedId && !state.items.some((x) => x.server.id === state.selectedId)) {
    state.selectedId = state.items[0]?.server.id || '';
  }
  if (prevId !== state.selectedId) {
    clearActionTimers();
    resetTopologyView();
    resetAdminViewDOM();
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
  if (!cur) {
    $('#hero-peer-val').textContent = '0 节点';
    $('#hero-p2p-badge').textContent = 'P2P 0';
  }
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
      if (state.selectedId === s.id) return;
      state.selectedId = s.id;
      clearActionTimers();
      resetTopologyView();
      resetAdminViewDOM();
      renderOverview();
      renderServerCards();
      renderActivePanel();
      renderDownloadsView();
      refreshTopology();
      if ($('#pane-admin')?.classList.contains('is-active')) loadAdminView();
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
  const metaParts = [
    `独立账号: ${s.username}`,
    `分配 IP: ${s.assignedIpv4 || 'DHCP 自动'}`,
    `模式: ${s.localNoTun ? 'No-TUN (SOCKS5/端口转发)' : 'TUN 全内网共享'}`,
  ];
  if (r.running && r.bypassHostTun) {
    metaParts.push(`本机 TUN 绕过: ${r.bypassInterface || '物理网卡'} (${r.bypassSourceIp || '-'})`);
  } else if (s.localBypassHostTun) {
    metaParts.push('本机 TUN 绕过: 已启用');
  }
  const activeSocks5 = r.running ? r.socks5Proxy : s.localSocks5Proxy;
  if (activeSocks5) metaParts.push(`SOCKS5: ${activeSocks5}`);
  $('#active-meta').textContent = metaParts.join(' · ');
  $('#stat-net').textContent = s.networkName || '-';
  $('#stat-vip').textContent = s.assignedIpv4 || 'DHCP';
  const joinBtn = $('#btn-join-mesh');
  joinBtn.classList.toggle('wb-hidden', Boolean(r.running));
  joinBtn.disabled = !s.loggedIn;
  $('#btn-leave-mesh').classList.toggle('wb-hidden', !r.running);
  if ($('#btn-open-chpw')) $('#btn-open-chpw').disabled = !s.loggedIn;

  const pf = $('#prefs-form');
  pf.localNoTun.checked = Boolean(s.localNoTun);
  pf.localBypassHostTun.checked = Boolean(s.localBypassHostTun);
  pf.localSocks5Proxy.value = s.localSocks5Proxy || '';
  pf.localProxyCidrs.value = (s.localProxyCidrs || []).join(',');
  pf.localPortForwards.value = (s.localPortForwards || [])
    .map((x) => `${x.proto || 'tcp'},${x.bindAddr},${x.dstAddr}${x.comment ? ',' + x.comment : ''}`)
    .join('\n');
  syncSwitches();
  renderForwardsTable(item);
}

function splitHostPort(addr) {
  const s = String(addr || '').trim();
  const idx = s.lastIndexOf(':');
  if (idx <= 0) return { host: s || '-', port: '-' };
  return { host: s.slice(0, idx), port: s.slice(idx + 1) };
}

function renderForwardsTable(item) {
  const tbody = $('#fwd-tbody');
  const badge = $('#fwd-summary-badge');
  if (!tbody || !item) return;
  const s = item.server;
  const r = item.runner || {};
  const list = Array.isArray(s.localPortForwards) ? s.localPortForwards : [];
  const enabled = s.localAutoRestoreForwards !== false;
  const fwdInput = $('#fwd-auto-toggle');
  const fwdSwitch = $('#fwd-auto-switch');
  if (fwdInput) fwdInput.checked = enabled;
  if (fwdSwitch) fwdSwitch.classList.toggle('is-on', enabled);
  if (badge) {
    badge.className = `wb-badge ${enabled ? 'wb-badge-ok' : 'wb-badge-warn'}`;
    badge.textContent = `${enabled ? '已开启' : '已暂停'} · ${list.length} 条`;
  }
  if (!list.length) {
    tbody.innerHTML = '<tr><td colspan="7" class="wb-center wb-muted wb-xs">暂无持久化端口转发规则（可在上方节点点「转发」或在「本机接入与子网共享」中添加）</td></tr>';
    return;
  }
  tbody.innerHTML = list.map((f, idx) => {
    const bind = splitHostPort(f.bindAddr);
    const dst = splitHostPort(f.dstAddr);
    const localEntry = `${bind.host}:${bind.port}`;
    const bindHint = bind.host === '0.0.0.0' ? '局域网可达' : '仅本机';
    const stBadge = enabled
      ? `<span class="wb-badge ${r.running ? 'wb-badge-ok' : 'wb-badge-info'}">${r.running ? '生效中' : '待入网生效'}</span>`
      : '<span class="wb-badge wb-badge-warn">已暂停</span>';
    return `
      <tr>
        <td><div class="wb-row"><span class="wb-strong">${esc(f.comment || `规则 #${idx + 1}`)}</span><span class="wb-badge wb-badge-subtle wb-mono">${esc(String(f.proto || 'tcp').toUpperCase())}</span></div></td>
        <td><div class="wb-row"><span class="wb-mono">${esc(bind.host)}</span><span class="wb-xs wb-muted">${bindHint}</span></div></td>
        <td class="wb-mono wb-strong">:${esc(bind.port)}</td>
        <td class="wb-mono">${esc(dst.host)}</td>
        <td class="wb-mono">:${esc(dst.port)}</td>
        <td>${stBadge}</td>
        <td><div class="wb-actions">
          <button type="button" class="wb-btn wb-btn-ghost wb-btn-xs" data-copy-fwd="${esc(localEntry)}">复制 ${esc(localEntry)}</button>
          <button type="button" class="wb-btn wb-btn-danger wb-btn-xs" data-del-fwd="${idx}">删除</button>
        </div></td>
      </tr>
    `;
  }).join('');

  tbody.querySelectorAll('[data-copy-fwd]').forEach((btn) => {
    btn.addEventListener('click', () => copyToClipboard(btn.getAttribute('data-copy-fwd')));
  });
  tbody.querySelectorAll('[data-del-fwd]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const idx = Number.parseInt(btn.getAttribute('data-del-fwd'), 10);
      const next = list.filter((_, i) => i !== idx);
      if (!confirm(`确定删除端口转发 ${list[idx]?.bindAddr} → ${list[idx]?.dstAddr}？`)) return;
      try {
        const res = await api(`/api/v1/servers/${encodeURIComponent(s.id)}/mesh/prefs`, {
          method: 'PUT',
          body: JSON.stringify({ localPortForwards: next }),
        });
        notifyPrefsResult(res, res?.reloaded ? '已删除转发规则并热重载' : '已删除转发规则');
        await refreshServers();
        await refreshTopology();
      } catch (err) { toast(err.message, true); }
    });
  });
}

function formatBytes(n) {
  const v = Number(n || 0);
  if (!Number.isFinite(v) || v <= 0) return '0 B';
  if (v < 1024) return `${v} B`;
  if (v < 1024 * 1024) return `${(v / 1024).toFixed(1)} KB`;
  if (v < 1024 * 1024 * 1024) return `${(v / (1024 * 1024)).toFixed(2)} MB`;
  return `${(v / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function shortText(s, max = 24) {
  const str = String(s ?? '');
  return str.length > max ? `${str.slice(0, max - 1)}…` : str;
}

function extractRemotePorts(topo, bypassMappings) {
  const ports = new Set();
  (bypassMappings || []).forEach((m) => {
    const idx = String(m.remoteAddr || '').lastIndexOf(':');
    if (idx > 0) ports.add(String(m.remoteAddr).slice(idx + 1));
  });
  const listeners = topo?.remote?.topology?.node?.listeners || [];
  listeners.forEach((l) => {
    const m = String(l).match(/^(?:tcp|udp|ws|wss):\/\/[^/]+:(\d+)/i);
    if (m) ports.add(m[1]);
  });
  return ports.size ? Array.from(ports).map((p) => `:${p}`).join(' / ') : ':11010';
}

function bareIpOf(v) {
  const s = String(v || '').split('/')[0].trim();
  return s === '-' ? '' : s;
}

function renderFlowDiagram(item, topo) {
  const wrap = $('#mesh-flow-diagram');
  if (!wrap || !item) return;
  const server = item.server;
  const runner = topo.runner || item.runner || {};
  const host = topo.host || {};
  const localPeers = topo.local?.peers || [];
  const remotePeers = topo.remote?.topology?.peers || [];
  const localNode = localPeers.find((p) => String(p.cost || '').toLowerCase() === 'local');
  const remoteNodeInfo = topo.remote?.topology?.node || {};
  const remoteLocalPeer = remotePeers.find((p) => String(p.cost || '').toLowerCase() === 'local');

  const hostName = host.hostname || localNode?.hostname || '本机设备';
  const etdeckAddr = host.etdeckAddr || window.location.host || '127.0.0.1:18510';
  const physIp = runner.bypassSourceIp || host.physicalIp || '自动探测中';
  const physIface = runner.bypassInterface || host.physicalInterface || '物理网卡';
  const localVip = localNode?.ipv4 || server.assignedIpv4 || (runner.running ? 'DHCP 分配中' : '未加入');

  const bypassMappings = (runner.bypassMappings && runner.bypassMappings.length ? runner.bypassMappings : host.bypassMappings) || [];
  const totalBypassTx = bypassMappings.reduce((acc, m) => acc + Number(m.txBytes || 0), 0);
  const totalBypassRx = bypassMappings.reduce((acc, m) => acc + Number(m.rxBytes || 0), 0);
  const loopbackSummary = bypassMappings.length
    ? bypassMappings.map((m) => `${m.scheme}:${String(m.localAddr || '').split(':').pop()}`).join(' · ')
    : (runner.bypassHostTun ? '127.0.0.1:动态端口' : '待加入后分配');

  const remoteHost = server.host || '-';
  const remoteHubAddr = `${remoteHost}:${server.hubPort || 18500}`;
  const remoteServerName = remoteNodeInfo.hostname || remoteLocalPeer?.hostname || server.name || remoteHost;
  const remoteServerVip = remoteLocalPeer?.ipv4 || topo.remote?.serverIpv4 || '-';
  const remotePorts = extractRemotePorts(topo, bypassMappings);

  const remoteServerBareIp = bareIpOf(remoteServerVip);
  const localBareIp = bareIpOf(localNode?.ipv4);
  const fromLocal = localPeers.length > 0;
  const activePeers = fromLocal ? localPeers : remotePeers;
  const relayPeer = localPeers.find((p) => {
    const pIp = bareIpOf(p.ipv4);
    return (remoteServerName && p.hostname === remoteServerName)
      || (remoteServerBareIp && pIp && pIp === remoteServerBareIp);
  });
  const otherPeers = activePeers.filter((p) => {
    const pIp = bareIpOf(p.ipv4);
    const isSelf = (fromLocal && String(p.cost || '').toLowerCase() === 'local')
      || (localBareIp && pIp && pIp === localBareIp)
      || (localNode?.hostname && p.hostname === localNode.hostname);
    const isServer = (remoteServerName && p.hostname === remoteServerName)
      || (remoteServerBareIp && pIp && pIp === remoteServerBareIp);
    return !isSelf && !isServer;
  });
  const shownPeers = otherPeers.slice(0, 3);
  const extraPeers = Math.max(0, otherPeers.length - shownPeers.length);

  const isLoggedIn = Boolean(server.loggedIn);
  const isRunning = Boolean(runner.running);
  const bypassEnabled = Boolean(runner.running ? runner.bypassHostTun : server.localBypassHostTun);
  const noTunEnabled = Boolean(runner.running ? runner.noTun : server.localNoTun);
  const socks5Addr = (runner.running ? runner.socks5Proxy : server.localSocks5Proxy) || '';
  const forwardsCount = server.localAutoRestoreForwards === false ? 0 : (server.localPortForwards || []).length;

  const entryTitle = noTunEnabled
    ? (socks5Addr ? 'SOCKS5 内网入口' : (forwardsCount ? `端口转发 (${forwardsCount} 条)` : 'No-TUN 入口'))
    : '虚拟网卡 TUN';
  const entrySub = noTunEnabled
    ? (socks5Addr ? socks5Addr.replace(/^socks5:\/\//i, '') : (forwardsCount ? '127.0.0.1 映射端口' : '未配 SOCKS5/转发'))
    : (localVip || 'DHCP 自动');

  const tunnelProto = relayPeer?.tunnelProto || (bypassMappings.length ? bypassMappings.map((m) => m.scheme).join(',') : 'tcp/udp');
  const tunnelLat = relayPeer?.latencyMs && relayPeer.latencyMs !== '-' ? `${relayPeer.latencyMs} ms` : (isRunning ? '协商中' : '未连接');
  const tunnelTraffic = bypassMappings.length
    ? `↑${formatBytes(totalBypassTx)} / ↓${formatBytes(totalBypassRx)}`
    : (relayPeer ? `↓${relayPeer.rxBytes || '0'} / ↑${relayPeer.txBytes || '0'}` : '待连接');

  $('#flow-dot').className = `wb-dot ${isRunning ? 'is-ok is-pulse' : (isLoggedIn ? 'is-info' : 'is-subtle')}`;
  $('#flow-nic-badge').textContent = `${physIface} · ${physIp}`;

  const edgeSvg = (d, cls, active, dur = '2.4s', bidirectional = false) => {
    let out = `<path d="${d}" class="et-flow-path ${cls}${active ? ' is-live' : ' is-idle'}" />`;
    if (active) {
      out += `<circle r="3.4" class="et-flow-orb ${cls}"><animateMotion dur="${dur}" repeatCount="indefinite" path="${d}" /></circle>`;
      if (bidirectional) {
        out += `<circle r="3.0" class="et-flow-orb ${cls}"><animateMotion dur="${dur}" begin="1.1s" repeatCount="indefinite" keyPoints="1;0" keyTimes="0;1" calcMode="linear" path="${d}" /></circle>`;
      }
    }
    return out;
  };

  const peerBoxWidth = shownPeers.length <= 1 ? 376 : (shownPeers.length === 2 ? 182 : 120);
  const peerGap = 12;
  const peerEdges = shownPeers.map((p, idx) => {
    const px = 494 + idx * (peerBoxWidth + peerGap) + peerBoxWidth / 2;
    const isDirect = Boolean(p.isDirectP2p);
    const cls = isDirect ? 'is-data' : 'is-relay';
    const d = `M ${Math.min(840, Math.max(540, px))} 246 C ${px} 276, ${px} 288, ${px} 316`;
    return edgeSvg(d, cls, isRunning || Boolean(remotePeers.length), isDirect ? '1.8s' : '2.3s', true);
  }).join('');

  const peerCards = shownPeers.length
    ? shownPeers.map((p, idx) => {
        const x = 494 + idx * (peerBoxWidth + peerGap);
        const isDirect = Boolean(p.isDirectP2p);
        const nameMax = shownPeers.length === 1 ? 26 : (shownPeers.length === 2 ? 16 : 11);
        const metaMax = shownPeers.length === 3 ? 14 : 24;
        const latStr = p.latencyMs && p.latencyMs !== '-' ? `${p.latencyMs}ms` : '-';
        const subStr = p.rxBytes && p.rxBytes !== '-' ? `↓${p.rxBytes} / ↑${p.txBytes || '0'}` : (p.natType || '-');
        return `
          <rect x="${x}" y="316" width="${peerBoxWidth}" height="82" rx="10" class="et-flow-node ${isDirect ? 'is-data' : 'is-relay'}" />
          <circle cx="${x + peerBoxWidth - 14}" cy="332" r="4" class="et-flow-status ${isDirect ? 'is-ok' : 'is-warn'}" />
          <text x="${x + 12}" y="336" class="et-flow-node-title">${esc(shortText(p.hostname || '成员设备', nameMax))}</text>
          <text x="${x + 12}" y="356" class="et-flow-node-mono">${esc(shortText(p.ipv4 || 'DHCP', 18))}</text>
          <text x="${x + 12}" y="374" class="et-flow-node-mono">${esc(shortText(`${p.cost || '-'} · ${latStr}`, metaMax))}</text>
          <text x="${x + 12}" y="390" class="et-flow-node-sub">${esc(shortText(subStr, metaMax + 2))}</text>
        `;
      }).join('')
    : `
      <rect x="494" y="316" width="398" height="82" rx="10" class="et-flow-node is-empty" />
      <text x="693" y="352" text-anchor="middle" class="et-flow-node-title">暂未发现其他在线成员节点</text>
      <text x="693" y="374" text-anchor="middle" class="et-flow-node-sub">其他设备加入同一共享内网后将自动在此实时呈现</text>
    `;

  wrap.innerHTML = `
    <svg class="et-flow-svg" viewBox="0 0 920 432" role="img" aria-label="EasyTier 控制面与数据面实时流转图">
      <rect x="12" y="12" width="432" height="408" rx="14" class="et-flow-zone" />
      <text x="26" y="34" class="et-flow-zone-title">本机节点 · ${esc(shortText(hostName, 26))}</text>
      <text x="430" y="34" text-anchor="end" class="et-flow-zone-sub">${esc(`${physIface} (${physIp})`)}</text>

      <rect x="476" y="12" width="432" height="408" rx="14" class="et-flow-zone" />
      <text x="490" y="34" class="et-flow-zone-title">远端服务器 · ${esc(shortText(server.name || remoteHost, 24))}</text>
      <text x="894" y="34" text-anchor="end" class="et-flow-zone-sub">${esc(server.networkName || '-')}</text>

      ${edgeSvg('M 196 84 L 236 84', 'is-ctrl', true, '2.2s', true)}
      ${edgeSvg('M 426 84 L 494 84', 'is-ctrl', isLoggedIn, '2.0s', true)}
      ${edgeSvg('M 692 84 L 728 84', 'is-ctrl', isLoggedIn, '2.6s', false)}
      ${edgeSvg('M 331 118 L 331 158', 'is-ctrl', isRunning, '2.4s', false)}
      ${edgeSvg('M 196 192 L 236 192', 'is-data', isRunning && Boolean(socks5Addr || !noTunEnabled || forwardsCount), '1.8s', true)}
      ${edgeSvg('M 331 228 L 331 272', 'is-data', isRunning, '1.6s', true)}
      ${edgeSvg('M 426 312 C 466 312, 456 206, 494 206', 'is-data', isRunning, '1.7s', true)}
      ${peerEdges}

      <rect x="432" y="65" width="56" height="18" rx="9" class="et-flow-pill is-ctrl" />
      <text x="460" y="77" text-anchor="middle" class="et-flow-pill-txt is-ctrl">控制面</text>
      <text x="340" y="142" class="et-flow-edge-note">拉起托管</text>
      <text x="340" y="254" class="et-flow-edge-note">${bypassEnabled ? '127.0.0.1 回环' : '本地进程'}</text>
      <rect x="416" y="242" width="92" height="20" rx="10" class="et-flow-pill ${isRunning ? 'is-data' : 'is-idle'}" />
      <text x="462" y="255" text-anchor="middle" class="et-flow-pill-txt ${isRunning ? 'is-data' : 'is-idle'}">${esc(shortText(`${tunnelProto} · ${tunnelLat}`, 15))}</text>

      <rect x="26" y="50" width="170" height="68" rx="10" class="et-flow-node" />
      <text x="38" y="72" class="et-flow-node-title">浏览器 / Web 控制台</text>
      <text x="38" y="90" class="et-flow-node-mono">本地页面</text>
      <text x="38" y="106" class="et-flow-node-sub">HTTP · 仅限本机</text>

      <rect x="236" y="50" width="190" height="68" rx="10" class="et-flow-node is-ctrl" />
      <circle cx="412" cy="66" r="4" class="et-flow-status is-ok" />
      <text x="248" y="72" class="et-flow-node-title">本机 etdeck</text>
      <text x="248" y="90" class="et-flow-node-mono">${esc(shortText(etdeckAddr, 22))}</text>
      <text x="248" y="106" class="et-flow-node-sub">本地管家 · 30s 配置同步</text>

      <rect x="26" y="158" width="170" height="70" rx="10" class="et-flow-node${isRunning ? ' is-data' : ''}" />
      <text x="38" y="180" class="et-flow-node-title">${esc(entryTitle)}</text>
      <text x="38" y="198" class="et-flow-node-mono">${esc(shortText(entrySub, 21))}</text>
      <text x="38" y="215" class="et-flow-node-sub">${noTunEnabled ? '应用经此访问内网' : '全网虚拟网卡入口'}</text>

      <rect x="236" y="158" width="190" height="70" rx="10" class="et-flow-node${isRunning ? ' is-data' : ''}" />
      <circle cx="412" cy="174" r="4" class="et-flow-status ${isRunning ? 'is-ok' : 'is-idle'}" />
      <text x="248" y="180" class="et-flow-node-title">本机 easytier-core</text>
      <text x="248" y="198" class="et-flow-node-mono">${esc(shortText(localVip, 22))}</text>
      <text x="248" y="215" class="et-flow-node-sub">${noTunEnabled ? 'No-TUN 用户态' : 'TUN 虚拟网卡'} · ${isRunning ? '运行中' : '未启动'}</text>

      <rect x="26" y="272" width="400" height="126" rx="10" class="et-flow-node${isRunning ? ' is-data' : ''}" />
      <circle cx="412" cy="290" r="4" class="et-flow-status ${isRunning ? (bypassEnabled ? 'is-ok' : 'is-warn') : 'is-idle'}" />
      <text x="40" y="294" class="et-flow-node-title">${bypassEnabled ? '本机 etdeck 物理网卡绕过转发器（绕开代理 TUN）' : '系统默认出口路由（未开启 TUN 绕过）'}</text>
      <text x="40" y="318" class="et-flow-node-mono">物理出口: ${esc(`${physIface} · ${physIp}`)}</text>
      <text x="40" y="338" class="et-flow-node-mono">回环映射: ${esc(shortText(loopbackSummary, 40))}</text>
      <text x="40" y="358" class="et-flow-node-mono">实时流量: ${esc(tunnelTraffic)}</text>
      <text x="40" y="382" class="et-flow-node-sub">${bypassEnabled ? '绑定物理网卡源 IP 直出主路由表，开关系统 TUN 代理均不受影响' : '可在「本机接入与子网共享」中开启物理网卡绕过'}</text>

      <rect x="494" y="50" width="198" height="68" rx="10" class="et-flow-node${isLoggedIn ? ' is-ctrl' : ''}" />
      <circle cx="678" cy="66" r="4" class="et-flow-status ${isLoggedIn ? 'is-info' : 'is-idle'}" />
      <text x="506" y="72" class="et-flow-node-title">远端 easytier-hub</text>
      <text x="506" y="90" class="et-flow-node-mono">${esc(shortText(remoteHubAddr, 23))}</text>
      <text x="506" y="106" class="et-flow-node-sub">HTTPS 账号与配置中心</text>

      <rect x="728" y="50" width="164" height="68" rx="10" class="et-flow-node" />
      <text x="740" y="72" class="et-flow-node-title">远端 RPC 管理口</text>
      <text x="740" y="90" class="et-flow-node-mono">127.0.0.1:15888</text>
      <text x="740" y="106" class="et-flow-node-sub">仅服务器本机查询</text>

      <rect x="494" y="160" width="398" height="86" rx="10" class="et-flow-node${isRunning || remotePeers.length ? ' is-data' : ''}" />
      <circle cx="878" cy="178" r="4" class="et-flow-status ${topo.remote?.serviceState === 'active' || remotePeers.length ? 'is-ok' : 'is-warn'}" />
      <text x="508" y="182" class="et-flow-node-title">远端 easytier-server · ${esc(shortText(remoteServerName, 22))}</text>
      <text x="508" y="204" class="et-flow-node-mono">${esc(`${remoteHost}${remotePorts}  ·  虚拟 IP ${remoteServerVip}`)}</text>
      <text x="508" y="224" class="et-flow-node-mono">隧道: ${esc(tunnelProto)} · 延迟 ${esc(tunnelLat)} · 节点数 ${activePeers.length}</text>

      ${peerCards}
      ${extraPeers > 0 ? `<text x="892" y="412" text-anchor="end" class="et-flow-zone-sub">+ 另外 ${extraPeers} 个在线成员（见下方完整拓扑表）</text>` : ''}
    </svg>
  `;
}

async function refreshTopology({ silent = false } = {}) {
  const item = currentItem();
  if (!item) return;
  if (silent && state.topoInFlight) return;

  const targetSid = item.server.id;
  if (state.topoController) {
    try { state.topoController.abort(); } catch {}
  }
  const controller = new AbortController();
  state.topoController = controller;
  const reqId = ++state.topoReqId;
  state.topoInFlight = true;

  try {
    const [topo, logs] = await Promise.all([
      api(`/api/v1/servers/${encodeURIComponent(targetSid)}/mesh/topology`, { signal: controller.signal }),
      api(`/api/v1/servers/${encodeURIComponent(targetSid)}/mesh/logs?lines=120`, { signal: controller.signal }),
    ]);
    // Ignore stale response if user switched servers or a newer request started.
    if (reqId !== state.topoReqId || state.selectedId !== targetSid) return;

    const latestItem = currentItem();
    if (!latestItem || latestItem.server.id !== targetSid) return;

    $('#local-logs').textContent = (logs.logs || []).join('\n') || '尚未启动本地 EasyTier 实例。';
    renderFlowDiagram(latestItem, topo);

    const fromLocal = Boolean(topo.local?.peers?.length);
    const peers = (fromLocal ? topo.local.peers : topo.remote?.topology?.peers) || [];
    const localNode = (topo.local?.peers || []).find((p) => String(p.cost || '').toLowerCase() === 'local');
    if (localNode?.ipv4) {
      $('#stat-vip').textContent = localNode.ipv4;
    }

    const leases = Array.isArray(topo.remote?.leases) ? topo.remote.leases : [];
    const localDeviceId = topo.host?.deviceId || '';
    const networkCidr = topo.remote?.networkCidr || '10.144.0.0/24';
    const leaseByIp = new Map();
    leases.forEach((l) => {
      const ip = bareIpOf(l.ipv4);
      if (ip) leaseByIp.set(ip, l);
    });
    const seenKeys = new Set();
    const rows = peers.map((p) => {
      const ip = bareIpOf(p.ipv4);
      const lease = leaseByIp.get(ip) || null;
      if (lease) seenKeys.add(lease.deviceKey || lease.deviceId);
      const leaseMatchesLocal = Boolean(
        lease && localDeviceId && lease.deviceId === localDeviceId
        && (!lease.username || lease.username === latestItem.server.username),
      );
      return {
        online: true,
        peer: p,
        lease,
        hostname: p.hostname || lease?.hostname || '-',
        ipv4: ip || '-',
        isLocal: Boolean((fromLocal && String(p.cost || '').toLowerCase() === 'local') || leaseMatchesLocal),
      };
    });
    leases.forEach((l) => {
      const k = l.deviceKey || l.deviceId;
      if (seenKeys.has(k)) return;
      rows.push({
        online: false,
        peer: null,
        lease: l,
        hostname: l.hostname || l.deviceId || '-',
        ipv4: bareIpOf(l.ipv4) || '-',
        isLocal: Boolean(localDeviceId && l.deviceId === localDeviceId && (!l.username || l.username === latestItem.server.username)),
      });
    });

    const direct = peers.filter((p) => p.isDirectP2p).length;
    $('#stat-peers').textContent = String(peers.length);
    $('#stat-p2p').textContent = `${direct} / ${peers.length}`;
    $('#hero-peer-val').textContent = `${peers.length} 节点`;
    $('#hero-p2p-badge').textContent = `P2P ${direct}`;

    const tbody = $('#topo-tbody');
    if (!rows.length) {
      tbody.innerHTML = '<tr><td colspan="7" class="wb-center wb-muted">暂未发现在线节点（加入共享内网后自动刷新）</td></tr>';
      return;
    }
    const fwdCountByIp = new Map();
    (latestItem.server.localPortForwards || []).forEach((f) => {
      const ip = splitHostPort(f.dstAddr).host;
      if (ip && ip !== '-') fwdCountByIp.set(ip, (fwdCountByIp.get(ip) || 0) + 1);
    });
    tbody.innerHTML = rows.map((row) => {
      const p = row.peer;
      const l = row.lease;
      const fwdCount = fwdCountByIp.get(row.ipv4) || 0;
      const leaseTarget = l ? (l.deviceKey || l.deviceId) : '';
      const badges = [
        row.isLocal ? '<span class="wb-badge wb-badge-info">本机</span>' : '',
        l?.pinned ? '<span class="wb-badge wb-badge-ok">固定</span>' : '',
        fwdCount > 0 ? `<span class="wb-badge wb-badge-subtle">已转发 ${fwdCount}</span>` : '',
      ].filter(Boolean).join(' ');
      const copyBtn = row.ipv4 && row.ipv4 !== '-'
        ? `<button type="button" class="wb-btn wb-btn-ghost wb-btn-xs" data-copy-ip="${esc(row.ipv4)}">复制</button>`
        : '';
      const editBtn = l
        ? `<button type="button" class="wb-btn wb-btn-xs" data-edit-lease="${esc(leaseTarget)}" data-cur-ip="${esc(l.ipv4)}" data-cidr="${esc(networkCidr)}">修改 IP</button>`
        : '';
      const fwdBtn = (!row.isLocal && row.ipv4 && row.ipv4 !== '-')
        ? `<button type="button" class="wb-btn wb-btn-xs" data-add-fwd-ip="${esc(row.ipv4)}" data-add-fwd-host="${esc(row.hostname)}">${fwdCount > 0 ? '+ 转发' : '转发'}</button>`
        : '';
      const relBtn = (l && !row.online)
        ? `<button type="button" class="wb-btn wb-btn-danger wb-btn-xs" data-del-lease="${esc(leaseTarget)}" data-cur-ip="${esc(l.ipv4)}">释放 IP</button>`
        : '';
      return `
        <tr>
          <td>
            <div class="wb-row"><span class="wb-strong">${esc(row.hostname)}</span>${badges}</div>
            ${l ? `<div class="wb-xs wb-muted wb-mono">${esc(`${l.username || ''} · ${String(l.deviceId || '').slice(0, 8)}`)}</div>` : ''}
          </td>
          <td><div class="wb-row"><span class="wb-mono">${esc(row.ipv4)}</span>${copyBtn}</div></td>
          <td>${row.online
            ? `<span class="wb-badge ${p?.isDirectP2p ? 'wb-badge-ok' : 'wb-badge-warn'}">${esc(p?.cost || '在线')}</span>`
            : '<span class="wb-badge wb-badge-subtle">离线租约</span>'}</td>
          <td class="wb-mono">${esc(row.online ? (p?.latencyMs || '-') : '-')}</td>
          <td class="wb-xs wb-muted wb-mono">${esc(row.online ? `${p?.natType || '-'} · ${p?.tunnelProto || '-'}` : formatLocalTime(l?.lastSeenAt))}</td>
          <td class="wb-mono wb-xs">${esc(row.online ? `${p?.rxBytes || '0'} / ${p?.txBytes || '0'}` : '-')}</td>
          <td><div class="wb-actions">${editBtn}${fwdBtn}${relBtn}</div></td>
        </tr>
      `;
    }).join('');

    tbody.querySelectorAll('[data-copy-ip]').forEach((btn) => {
      btn.addEventListener('click', () => copyToClipboard(btn.getAttribute('data-copy-ip')));
    });
    tbody.querySelectorAll('[data-edit-lease]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const leaseKey = btn.getAttribute('data-edit-lease');
        const curIp = btn.getAttribute('data-cur-ip') || '';
        const cidr = btn.getAttribute('data-cidr') || '10.144.0.0/24';
        const { mask, maxHost } = cidrHostBounds(cidr);
        const oldBare = bareIpOf(curIp);
        const promptHint = mask === 24
          ? `修改固定 IP（可填主机号 2-${maxHost}，或直接填完整 IPv4；网段 ${cidr}）：`
          : `修改固定 IP（网段 ${cidr}，请填完整 IPv4 地址）：`;
        const defaultVal = mask === 24 ? (oldBare.split('.')[3] || '10') : (oldBare || '');
        const raw = prompt(promptHint, defaultVal);
        if (raw === null) return;
        const trimmed = raw.trim();
        let reqBody;
        if (/^\d+$/.test(trimmed)) {
          const host = Number(trimmed);
          if (!Number.isInteger(host) || host < 2 || host > maxHost) {
            toast(`请输入合法主机号 (2 - ${maxHost})`, true);
            return;
          }
          reqBody = { host };
        } else if (/^\d+\.\d+\.\d+\.\d+(\/\d+)?$/.test(trimmed)) {
          reqBody = { ipv4: trimmed };
        } else {
          toast('请输入纯数字主机号或合法 IPv4 地址', true);
          return;
        }
        try {
          const res = await api(`/api/v1/servers/${encodeURIComponent(targetSid)}/mesh/leases/${encodeURIComponent(leaseKey)}`, {
            method: 'PUT',
            body: JSON.stringify(reqBody),
          });
          const newBare = bareIpOf(res?.lease?.ipv4);
          let syncedFwdCount = 0;
          const curSrv = currentItem()?.server;
          const existingFwds = Array.isArray(curSrv?.localPortForwards) ? curSrv.localPortForwards : [];
          if (oldBare && newBare && oldBare !== newBare && existingFwds.length) {
            const updatedFwds = existingFwds.map((f) => {
              const dst = splitHostPort(f.dstAddr);
              if (dst.host === oldBare) {
                syncedFwdCount += 1;
                return { ...f, dstAddr: `${newBare}:${dst.port}` };
              }
              return f;
            });
            if (syncedFwdCount > 0) {
              const pRes = await api(`/api/v1/servers/${encodeURIComponent(targetSid)}/mesh/prefs`, {
                method: 'PUT',
                body: JSON.stringify({ localPortForwards: updatedFwds }),
              });
              if (pRes?.reloadError) toast(`端口转发目标 IP 已同步，但热重载失败: ${pRes.reloadError}`, true);
            }
          }
          const syncNote = syncedFwdCount > 0 ? `，已同步更新 ${syncedFwdCount} 条端口转发` : '';
          toast(res?.reloaded
            ? `本机固定 IP 已更新为 ${res.lease.ipv4} 并热重载${syncNote}`
            : `固定 IP 已更新为 ${res.lease.ipv4}${syncNote}`);
          await refreshServers();
          await refreshTopology();
        } catch (err) { toast(err.message, true); }
      });
    });
    tbody.querySelectorAll('[data-add-fwd-ip]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const dstIp = btn.getAttribute('data-add-fwd-ip') || '';
        const hostName = btn.getAttribute('data-add-fwd-host') || dstIp;
        const curSrv = currentItem()?.server;
        const existing = Array.isArray(curSrv?.localPortForwards) ? curSrv.localPortForwards : [];
        const used = new Set(existing.map((f) => Number.parseInt(splitHostPort(f.bindAddr).port, 10)));
        let localPort = 22118;
        while (used.has(localPort) && localPort < 65500) localPort += 1;
        const raw = prompt(`为 ${hostName} (${dstIp}) 添加持久化转发（格式：proto,本地监听地址:本地端口,目标端口[,备注]；省略 proto 默认 tcp）：`, `tcp,127.0.0.1:${localPort},21118,rustdesk-${hostName}`);
        if (!raw) return;
        const parts = raw.split(',').map((x) => x.trim());
        let proto = 'tcp';
        let bindAddr = '';
        let dstPort = '';
        let comment = '';
        if (parts[0]?.toLowerCase() === 'tcp' || parts[0]?.toLowerCase() === 'udp') {
          proto = parts[0].toLowerCase();
          bindAddr = parts[1] || '';
          dstPort = parts[2] || '';
          comment = parts.slice(3).join(',').trim() || `fwd-${hostName}`;
        } else {
          bindAddr = parts[0] || '';
          dstPort = parts[1] || '';
          comment = parts.slice(2).join(',').trim() || `fwd-${hostName}`;
        }
        const dstPortNum = Number(dstPort);
        try {
          validateHostPort(bindAddr, '本地监听地址');
          if (!/^\d+$/.test(dstPort) || !Number.isInteger(dstPortNum) || dstPortNum < 1 || dstPortNum > 65535) {
            throw new Error(`目标端口无效（1-65535）: ${dstPort}`);
          }
        } catch (vErr) {
          toast(vErr.message, true);
          return;
        }
        const next = [
          ...existing.filter((f) => !((f.proto || 'tcp').toLowerCase() === proto && f.bindAddr === bindAddr)),
          { proto, bindAddr, dstAddr: `${dstIp}:${dstPortNum}`, comment },
        ];
        try {
          const res = await api(`/api/v1/servers/${encodeURIComponent(targetSid)}/mesh/prefs`, {
            method: 'PUT',
            body: JSON.stringify({ localPortForwards: next, localAutoRestoreForwards: true }),
          });
          notifyPrefsResult(res, `已添加持久转发 ${proto.toUpperCase()} ${bindAddr} → ${dstIp}:${dstPortNum}`);
          await refreshServers();
          await refreshTopology();
        } catch (err) { toast(err.message, true); }
      });
    });
    tbody.querySelectorAll('[data-del-lease]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const leaseKey = btn.getAttribute('data-del-lease');
        const curIp = btn.getAttribute('data-cur-ip') || '';
        if (!confirm(`确定释放固定 IP ${curIp}？`)) return;
        try {
          await api(`/api/v1/servers/${encodeURIComponent(targetSid)}/mesh/leases/${encodeURIComponent(leaseKey)}`, { method: 'DELETE' });
          toast(`已释放固定 IP ${curIp}`);
          await refreshServers();
          await refreshTopology();
        } catch (err) { toast(err.message, true); }
      });
    });
  } catch (err) {
    if (err?.name === 'AbortError') return;
    if (!silent) toast(err.message, true);
  } finally {
    if (reqId === state.topoReqId) {
      state.topoInFlight = false;
    }
  }
}

$('#login-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const submitBtn = e.target.querySelector('[type="submit"]');
  await withBtnBusy(submitBtn, async () => {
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
});

$('#chpw-form')?.addEventListener('submit', async (e) => {
  e.preventDefault();
  const item = currentItem();
  if (!item) return;
  const submitBtn = e.target.querySelector('[type="submit"]');
  await withBtnBusy(submitBtn, async () => {
    const fd = new FormData(e.target);
    try {
      await api(`/api/v1/servers/${encodeURIComponent(item.server.id)}/password`, {
        method: 'POST',
        body: JSON.stringify({
          oldPassword: fd.get('oldPassword'),
          newPassword: fd.get('newPassword'),
        }),
      });
      closeChpw();
      toast('密码已修改，请使用新密码重新独立登录');
      await refreshServers();
      await refreshTopology();
    } catch (err) { toast(err.message, true); }
  });
});

$('#btn-refresh-all').addEventListener('click', async () => {
  try {
    await refreshServers();
    await refreshTopology();
    if ($('#pane-admin')?.classList.contains('is-active')) await loadAdminView();
  } catch (err) { toast(err.message, true); }
});
$('#btn-refresh-topo').addEventListener('click', () => refreshTopology());

$('#btn-join-mesh').addEventListener('click', async (e) => {
  const item = currentItem();
  if (!item || !item.server.loggedIn) return;
  await withBtnBusy(e.currentTarget, async () => {
    try {
      toast('正在拉取内网配置并启动 EasyTier...');
      await api(`/api/v1/servers/${encodeURIComponent(item.server.id)}/mesh/join`, { method: 'POST' });
      toast('已加入共享 EasyTier 内网');
      await refreshServers();
      scheduleActionTimer(() => refreshTopology({ silent: true }), 1200);
    } catch (err) { toast(err.message, true); }
  });
});

$('#btn-leave-mesh').addEventListener('click', async (e) => {
  const item = currentItem();
  if (!item) return;
  await withBtnBusy(e.currentTarget, async () => {
    try {
      await api(`/api/v1/servers/${encodeURIComponent(item.server.id)}/mesh/leave`, { method: 'POST' });
      toast('已断开共享内网');
      await refreshServers();
      await refreshTopology({ silent: true });
    } catch (err) { toast(err.message, true); }
  });
});

$('#btn-delete-server').addEventListener('click', async (e) => {
  const item = currentItem();
  if (!item) return;
  if (!confirm(`确定移除服务器记录 ${item.server.name || item.server.host}？`)) return;
  await withBtnBusy(e.currentTarget, async () => {
    try {
      await api(`/api/v1/servers/${encodeURIComponent(item.server.id)}`, { method: 'DELETE' });
      toast('已移除记录');
      await refreshServers();
      if (currentItem()) await refreshTopology({ silent: true });
      else resetTopologyView();
    } catch (err) { toast(err.message, true); }
  });
});

$('#prefs-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const item = currentItem();
  if (!item) return;
  const fd = new FormData(e.target);
  const cidrs = String(fd.get('localProxyCidrs') || '').split(',').map((s) => s.trim()).filter(Boolean);
  const rawLines = String(fd.get('localPortForwards') || '').split('\n');
  const forwards = [];
  try {
    rawLines.forEach((raw, idx) => {
      const line = raw.trim();
      if (!line) return;
      forwards.push(parseForwardLine(line, idx + 1));
    });
  } catch (vErr) {
    toast(vErr.message, true);
    return;
  }
  const submitBtn = e.target.querySelector('[type="submit"]');
  await withBtnBusy(submitBtn, async () => {
    try {
      const res = await api(`/api/v1/servers/${encodeURIComponent(item.server.id)}/mesh/prefs`, {
        method: 'PUT',
        body: JSON.stringify({
          localNoTun: e.target.localNoTun.checked,
          localBypassHostTun: e.target.localBypassHostTun.checked,
          localSocks5Proxy: String(fd.get('localSocks5Proxy') || '').trim(),
          localProxyCidrs: cidrs,
          localPortForwards: forwards,
        }),
      });
      notifyPrefsResult(res, res?.reloaded ? '已保存偏好并热重载 EasyTier 内网连接' : '已保存本机接入偏好');
      await refreshServers();
      if (res?.reloaded) scheduleActionTimer(() => refreshTopology({ silent: true }), 1200);
    } catch (err) { toast(err.message, true); }
  });
});

// Bind to checkbox change event (avoiding label click double-toggle bug)
$('#fwd-auto-toggle')?.addEventListener('change', async (e) => {
  const item = currentItem();
  const inp = e.currentTarget;
  if (!item || !inp || inp.disabled) return;
  const nextVal = inp.checked;
  inp.disabled = true;
  $('#fwd-auto-switch')?.classList.toggle('is-on', nextVal);
  try {
    const res = await api(`/api/v1/servers/${encodeURIComponent(item.server.id)}/mesh/prefs`, {
      method: 'PUT',
      body: JSON.stringify({ localAutoRestoreForwards: nextVal }),
    });
    notifyPrefsResult(res, nextVal
      ? (res?.reloaded ? '已开启持久化端口转发并热重载生效' : '已开启持久化端口转发')
      : (res?.reloaded ? '已暂停端口转发（规则已保留）' : '已关闭持久化端口转发（规则已保留）'));
    await refreshServers();
    await refreshTopology({ silent: true });
  } catch (err) {
    toast(err.message, true);
    await refreshServers();
  } finally {
    inp.disabled = false;
  }
});

// Shared SSH Private Key live inspection helper (works on file pick, paste, and passphrase blur)
async function inspectFormSshKey(formEl, infoEl) {
  const key = String(formEl.sshKey?.value || '').trim();
  if (!key) {
    if (infoEl) infoEl.textContent = '';
    return;
  }
  try {
    const res = await api('/api/v1/ssh/key-info', {
      method: 'POST',
      body: JSON.stringify({ privateKey: key, passphrase: String(formEl.sshKeyPass?.value || '') }),
    });
    if (infoEl) {
      infoEl.textContent = res.usable
        ? `已识别私钥: ${res.info.label} (${res.info.formatLabel}) · ${res.info.fingerprint}`
        : `提示: ${res.error}`;
    }
  } catch (err) {
    if (infoEl) infoEl.textContent = err.message;
  }
}

function bindSshKeyPicker(btnId, fileId, formId, infoId) {
  const formEl = $(formId);
  const infoEl = $(infoId);
  $(btnId)?.addEventListener('click', () => $(fileId)?.click());
  $(fileId)?.addEventListener('change', async (e) => {
    const f = e.target.files?.[0];
    if (!f || !formEl) return;
    formEl.sshKey.value = await f.text();
    e.target.value = '';
    await inspectFormSshKey(formEl, infoEl);
  });
  formEl?.sshKey?.addEventListener('blur', () => inspectFormSshKey(formEl, infoEl));
  formEl?.sshKeyPass?.addEventListener('blur', () => inspectFormSshKey(formEl, infoEl));
}
bindSshKeyPicker('#btn-deploy-pick-key', '#deploy-key-file', '#deploy-form', '#deploy-key-info');
bindSshKeyPicker('#btn-regadmin-pick-key', '#regadmin-key-file', '#regadmin-form', '#regadmin-key-info');

function readDeployPayload() {
  const f = $('#deploy-form');
  const fd = new FormData(f);
  const sshPassword = String(fd.get('sshPassword') || '');
  const sshKey = String(fd.get('sshKey') || '');
  return {
    host: String(fd.get('host') || '').trim(),
    sshPort: Number(fd.get('sshPort') || 22),
    sshUser: String(fd.get('sshUser') || 'root').trim(),
    sshPassword,
    sudoPassword: String(fd.get('sudoPassword') || ''),
    sshKey,
    sshKeyPass: String(fd.get('sshKeyPass') || ''),
    useLocalAgent: !sshPassword && !sshKey.trim(),
    hubPort: Number(fd.get('hubPort') || 18500),
    relayPort: Number(fd.get('relayPort') || 11010),
    wsPort: Number(fd.get('wsPort') || 11011),
    networkCidr: String(fd.get('networkCidr') || '').trim(),
    serverIpv4: String(fd.get('serverIpv4') || '').trim(),
    networkName: String(fd.get('networkName') || '').trim(),
    adminUser: String(fd.get('adminUser') || '').trim(),
    adminPass: String(fd.get('adminPass') || ''),
    force: f.force.checked,
  };
}

$('#btn-ssh-scan').addEventListener('click', async (e) => {
  await withBtnBusy(e.currentTarget, async () => {
    $('#deploy-output').textContent = '正在通过 SSH 只读探查目标服务器...';
    try {
      const res = await api('/api/v1/deploy/scan', { method: 'POST', body: JSON.stringify(readDeployPayload()) });
      $('#deploy-output').textContent = JSON.stringify(res, null, 2);
      toast(res.readyToDeploy ? '探查通过，可以部署' : '探查发现冲突', !res.readyToDeploy);
    } catch (err) { $('#deploy-output').textContent = `错误: ${err.message}`; toast(err.message, true); }
  });
});

$('#deploy-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const submitBtn = e.target.querySelector('[type="submit"]');
  await withBtnBusy(submitBtn, async () => {
    $('#deploy-output').textContent = '正在通过 SSH 部署 easytier-server + easytier-hub（直接推送插件内置二进制，无需下载），请稍候...';
    try {
      const res = await api('/api/v1/deploy/server', { method: 'POST', body: JSON.stringify(readDeployPayload()) });
      $('#deploy-output').textContent = (res.deploy?.logs || []).join('\n') + '\n\n' + JSON.stringify(res.deploy, null, 2);
      if (res.server) state.selectedId = res.server.id;
      toast('SSH 远程部署成功');
      await refreshServers();
      await refreshTopology({ silent: true });
    } catch (err) { $('#deploy-output').textContent = `部署失败: ${err.message}`; toast(err.message, true); }
  });
});

$('#btn-ssh-uninstall').addEventListener('click', async (e) => {
  const p = readDeployPayload();
  if (!p.host) {
    toast('请先填写目标服务器地址 (Host / IP)', true);
    return;
  }
  if (!confirm(`确定通过 SSH 卸载 ${p.host} 上的 EasyTier 与 Hub？`)) return;
  await withBtnBusy(e.currentTarget, async () => {
    $('#deploy-output').textContent = '正在执行 SSH 卸载...';
    try {
      const res = await api('/api/v1/deploy/uninstall', { method: 'POST', body: JSON.stringify(p) });
      $('#deploy-output').textContent = res.message;
      toast('卸载完成');
    } catch (err) { $('#deploy-output').textContent = `卸载失败: ${err.message}`; toast(err.message, true); }
  });
});

$('#regadmin-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const submitBtn = e.target.querySelector('[type="submit"]');
  await withBtnBusy(submitBtn, async () => {
    const fd = new FormData(e.target);
    const sshPassword = String(fd.get('sshPassword') || '');
    const sshKey = String(fd.get('sshKey') || '');
    $('#regadmin-output').textContent = '正在通过 SSH 注册管理员账号...';
    try {
      const res = await api('/api/v1/deploy/register-admin', {
        method: 'POST',
        body: JSON.stringify({
          host: String(fd.get('host') || '').trim(),
          sshPort: Number(fd.get('sshPort') || 22),
          sshUser: String(fd.get('sshUser') || 'root').trim(),
          sshPassword,
          sudoPassword: String(fd.get('sudoPassword') || ''),
          sshKey,
          sshKeyPass: String(fd.get('sshKeyPass') || ''),
          useLocalAgent: !sshPassword && !sshKey.trim(),
          username: String(fd.get('username') || '').trim(),
          password: String(fd.get('password') || ''),
          role: fd.get('role'),
          autoLogin: true,
        }),
      });
      $('#regadmin-output').textContent = JSON.stringify(res, null, 2);
      if (res.server) state.selectedId = res.server.id;
      const loginNote = res.server
        ? '并已自动登录'
        : (res.register?.autoLoginError ? `（自动登录未成功: ${res.register.autoLoginError}）` : '（请手动登录）');
      toast(`已通过 SSH 注册 ${res.register.user.username} ${loginNote}`);
      await refreshServers();
      await refreshTopology({ silent: true });
    } catch (err) { $('#regadmin-output').textContent = `注册失败: ${err.message}`; toast(err.message, true); }
  });
});

// Admin workspace
async function loadAdminView() {
  const item = currentItem();
  const isAdmin = Boolean(item && item.server.loggedIn && item.server.role === 'admin');
  $('#admin-guard').classList.toggle('wb-hidden', isAdmin);
  $('#admin-workspace').classList.toggle('wb-hidden', !isAdmin);
  if (!isAdmin) {
    resetAdminViewDOM();
    return;
  }

  const sid = item.server.id;
  if (state.adminController) {
    try { state.adminController.abort(); } catch {}
  }
  const controller = new AbortController();
  state.adminController = controller;
  const reqId = ++state.adminReqId;

  resetAdminViewDOM();
  $('#admin-banner-title').textContent = `管理员控制台 · ${item.server.name || item.server.host}（加载中...）`;

  try {
    const [cfgRes, usersRes, rawRes] = await Promise.all([
      api(`/api/v1/servers/${encodeURIComponent(sid)}/admin/mesh-config`, { signal: controller.signal }),
      api(`/api/v1/servers/${encodeURIComponent(sid)}/admin/users`, { signal: controller.signal }),
      api(`/api/v1/servers/${encodeURIComponent(sid)}/admin/raw-config`, { signal: controller.signal }),
    ]);
    if (reqId !== state.adminReqId || state.selectedId !== sid) return;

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
    f.defaultClientNoTun.checked = Boolean(c.defaultClientNoTun);
    $('#raw-toml-editor').value = rawRes.content || '';
    renderAdminUsers(sid, usersRes.users || []);
  } catch (err) {
    if (err?.name === 'AbortError') return;
    toast(err.message, true);
  }
}

function renderAdminUsers(sid, users) {
  if (sid !== state.selectedId) return;
  const tbody = $('#admin-users-tbody');
  tbody.innerHTML = users.map((u) => `
    <tr>
      <td><div class="wb-strong">${esc(u.username)}</div><div class="wb-xs wb-muted">${esc(u.note || '')}</div></td>
      <td><span class="wb-badge ${u.role === 'admin' ? 'wb-badge-warn' : 'wb-badge-info'}">${esc(u.role)}</span></td>
      <td class="wb-xs wb-muted">${esc(u.createdVia === 'ssh' ? 'SSH 注册' : '管理面板')}</td>
      <td class="wb-mono">${esc(u.assignedIpv4 || 'DHCP')}</td>
      <td><span class="wb-badge ${u.disabled ? 'wb-badge-subtle' : 'wb-badge-ok'}">${u.disabled ? '已停用' : '正常'}</span></td>
      <td class="wb-actions">
        <button type="button" class="wb-btn wb-btn-xs" data-toggle="${esc(u.id)}" data-disabled="${u.disabled}">${u.disabled ? '启用' : '停用'}</button>
        <button type="button" class="wb-btn wb-btn-danger wb-btn-xs" data-rm="${esc(u.id)}">删除</button>
      </td>
    </tr>
  `).join('');

  tbody.querySelectorAll('[data-toggle]').forEach((b) => b.addEventListener('click', async () => {
    const nextDisabled = b.dataset.disabled !== 'true';
    const uid = b.dataset.toggle;
    try {
      const res = await api(`/api/v1/servers/${encodeURIComponent(sid)}/admin/users/${encodeURIComponent(uid)}`, {
        method: 'PUT',
        body: JSON.stringify({ disabled: nextDisabled, rotateSecretOnDisable: true }),
      });
      if (res?.rotateError) {
        toast(`账号状态已更新，但密钥轮换失败: ${res.rotateError}`, true);
      } else {
        toast(nextDisabled ? '已停用并轮换共享密钥' : '已重新启用');
      }
      await loadAdminView();
    } catch (err) { toast(err.message, true); }
  }));
  tbody.querySelectorAll('[data-rm]').forEach((b) => b.addEventListener('click', async () => {
    if (!confirm('确定删除该账号并自动轮换共享密钥？')) return;
    const uid = b.dataset.rm;
    try {
      const res = await api(`/api/v1/servers/${encodeURIComponent(sid)}/admin/users/${encodeURIComponent(uid)}?rotate=true`, { method: 'DELETE' });
      if (res?.rotateError) {
        toast(`账号已删除，但密钥轮换失败: ${res.rotateError}`, true);
      } else {
        toast('已删除并轮换密钥');
      }
      await loadAdminView();
    } catch (err) { toast(err.message, true); }
  }));
}

$('#admin-config-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const sid = state.selectedId;
  if (!sid) return;
  const f = e.target;
  const submitBtn = f.querySelector('[type="submit"]');
  await withBtnBusy(submitBtn, async () => {
    const fd = new FormData(f);
    try {
      await api(`/api/v1/servers/${encodeURIComponent(sid)}/admin/mesh-config`, {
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
          defaultClientNoTun: f.defaultClientNoTun.checked,
          restart: true,
        }),
      });
      toast('配置已保存并重启生效');
      await loadAdminView();
      await refreshServers();
    } catch (err) { toast(err.message, true); }
  });
});

$('#create-member-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const sid = state.selectedId;
  if (!sid) return;
  const submitBtn = e.target.querySelector('[type="submit"]');
  await withBtnBusy(submitBtn, async () => {
    const fd = new FormData(e.target);
    try {
      await api(`/api/v1/servers/${encodeURIComponent(sid)}/admin/users`, {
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
});

$('#btn-rotate-secret').addEventListener('click', async (e) => {
  const sid = state.selectedId;
  if (!sid || !confirm('确定轮换共享内网密钥？')) return;
  await withBtnBusy(e.currentTarget, async () => {
    try {
      await api(`/api/v1/servers/${encodeURIComponent(sid)}/admin/rotate-secret`, { method: 'POST' });
      toast('密钥已轮换');
      await loadAdminView();
    } catch (err) { toast(err.message, true); }
  });
});

$('#btn-svc-restart').addEventListener('click', async (e) => {
  const sid = state.selectedId;
  if (!sid) return;
  await withBtnBusy(e.currentTarget, async () => {
    try {
      const res = await api(`/api/v1/servers/${encodeURIComponent(sid)}/admin/service/restart`, { method: 'POST' });
      $('#admin-svc-state').textContent = `服务状态: ${res?.serviceState || 'restarted'}`;
      toast('远端 easytier-server 已重启');
    } catch (err) { toast(err.message, true); }
  });
});

async function loadAdminLogs() {
  const sid = state.selectedId;
  if (!sid) return;
  const reqId = ++state.adminLogsReqId;
  try {
    const res = await api(`/api/v1/servers/${encodeURIComponent(sid)}/admin/logs?lines=160`);
    if (reqId !== state.adminLogsReqId || state.selectedId !== sid) return;
    $('#admin-server-logs').textContent = res.logs || '暂无日志';
  } catch (err) { toast(err.message, true); }
}
$('#btn-load-admin-logs').addEventListener('click', loadAdminLogs);

$('#btn-save-raw-toml').addEventListener('click', async (e) => {
  const sid = state.selectedId;
  if (!sid) return;
  await withBtnBusy(e.currentTarget, async () => {
    try {
      await api(`/api/v1/servers/${encodeURIComponent(sid)}/admin/raw-config`, {
        method: 'PUT',
        body: JSON.stringify({ content: $('#raw-toml-editor').value, restart: true }),
      });
      toast('原始 TOML 已保存并重启');
      await loadAdminView();
    } catch (err) { toast(err.message, true); }
  });
});

$('#btn-toggle-live-flow')?.addEventListener('click', () => {
  state.liveFlow = !state.liveFlow;
  const btn = $('#btn-toggle-live-flow');
  btn.textContent = state.liveFlow ? '实时流转 3s · 开' : '实时流转 · 关';
  btn.classList.toggle('wb-btn-primary', state.liveFlow);
  if (state.liveFlow) scheduleLivePoll(100);
});

function shouldLivePoll() {
  return state.liveFlow
    && !document.hidden
    && Boolean($('#pane-mesh')?.classList.contains('is-active'))
    && Boolean($('#mesh-sub-topo')?.classList.contains('is-active'))
    && Boolean(currentItem());
}

function scheduleLivePoll(delayMs = 3000) {
  clearTimeout(state.pollTimer);
  state.pollTimer = setTimeout(async () => {
    if (shouldLivePoll()) {
      await refreshTopology({ silent: true });
    }
    if (!document.hidden && state.liveFlow) {
      scheduleLivePoll(3000);
    }
  }, delayMs);
}

document.addEventListener('visibilitychange', () => {
  if (!document.hidden && state.liveFlow) {
    scheduleLivePoll(200);
  }
});

function formatDownloadSize(bytes) {
  const n = Number(bytes || 0);
  if (!n || n <= 0) return '';
  if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  if (n >= 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${n} B`;
}

function buildAndroidConnectUri(server) {
  if (!server || !server.host) return '';
  const params = new URLSearchParams();
  params.set('host', String(server.host));
  if (server.hubPort) params.set('port', String(server.hubPort));
  if (server.hubCertFingerprint) params.set('fp', String(server.hubCertFingerprint));
  if (server.name) params.set('name', String(server.name));
  return `etdeck://connect?${params.toString()}`;
}

function renderDownloadsView() {
  const cat = state.downloads;
  const pairingBox = $('#dl-android-pairing');
  const uriEl = $('#dl-android-uri');
  const activeSrv = currentItem()?.server || null;
  const uri = buildAndroidConnectUri(activeSrv);
  if (pairingBox && uriEl) {
    if (uri) {
      uriEl.textContent = uri;
      pairingBox.classList.remove('wb-hidden');
    } else {
      pairingBox.classList.add('wb-hidden');
    }
  }

  const grid = $('#dl-cards-grid');
  if (!grid || !cat) return;
  const items = Array.isArray(cat.items) ? cat.items : [];
  const relLink = $('#link-dl-releases');
  if (relLink && cat.releasesPage) relLink.href = cat.releasesPage;

  const form = $('#dl-config-form');
  if (form && !form.dataset.dirty) {
    form.releaseRepo.value = cat.repo || '';
    form.releaseTag.value = cat.tag || 'latest';
    form.mirrorUrl.value = cat.mirrorUrl || '';
    form.dlAndroid.value = cat.config?.downloads?.android || '';
    form.dlLinux.value = cat.config?.downloads?.linux || '';
    form.dlWindows.value = cat.config?.downloads?.windows || '';
    form.dlMacos.value = cat.config?.downloads?.macos || '';
  }

  grid.innerHTML = items.map((item) => {
    const featured = item.id === 'android' ? ' is-featured' : '';
    const statusBadge = item.localAvailable
      ? `<span class="wb-badge wb-badge-ok">本机已有包 ${esc(formatDownloadSize(item.localSize))}</span>`
      : '<span class="wb-badge wb-badge-warn">云端 Release</span>';
    const shaHtml = item.sha256
      ? `<div class="et-dl-sha">SHA-256: ${esc(item.sha256)}</div>`
      : '';
    const localBtn = item.localAvailable
      ? `<a class="wb-btn wb-btn-primary wb-btn-xs" href="${esc(item.localUrl)}" download="${esc(item.filename)}">本机直下</a>`
      : '';
    const copyShaBtn = item.localAvailable && item.sha256
      ? `<button type="button" class="wb-btn wb-btn-xs" data-dl-copy="${esc(item.sha256)}">复制校验和</button>`
      : '';
    const primaryCls = item.localAvailable ? '' : 'wb-btn-primary ';
    return `
      <div class="et-dl-card${featured}">
        <div class="wb-toolbar">
          <span class="wb-strong">${esc(item.name)}</span>
          <span class="wb-badge wb-badge-info">v${esc(item.version)}</span>
        </div>
        <div class="wb-row">
          <span class="wb-badge wb-badge-subtle wb-mono">${esc(item.arch)}</span>
          ${statusBadge}
        </div>
        <div class="wb-xs wb-muted">${esc(item.installHint)}</div>
        <div class="et-dl-url">${esc(item.downloadUrl)}</div>
        ${shaHtml}
        <div class="wb-actions">
          <a class="wb-btn ${primaryCls}wb-btn-xs" href="${esc(item.downloadUrl)}" target="_blank" rel="noopener noreferrer">下载安装包</a>
          ${localBtn}
          <button type="button" class="wb-btn wb-btn-xs" data-dl-copy="${esc(item.downloadUrl)}">复制链接</button>
          ${copyShaBtn}
        </div>
      </div>
    `;
  }).join('');
}

async function loadDownloads(includeSha = false) {
  try {
    const cat = await api(`/api/v1/downloads${includeSha ? '?sha256=1' : ''}`);
    state.downloads = cat;
    const form = $('#dl-config-form');
    if (form) delete form.dataset.dirty;
    renderDownloadsView();
    if (includeSha) toast('已完成本机安装包 SHA-256 校验计算');
  } catch (err) {
    toast(`加载下载目录失败: ${err.message}`, true);
  }
}

$('#dl-cards-grid')?.addEventListener('click', (e) => {
  const btn = e.target.closest('[data-dl-copy]');
  if (!btn) return;
  copyToClipboard(btn.dataset.dlCopy);
});

$('#btn-copy-android-uri')?.addEventListener('click', () => {
  const uri = $('#dl-android-uri')?.textContent || '';
  copyToClipboard(uri);
});

$('#btn-dl-calc-sha')?.addEventListener('click', (e) => {
  withBtnBusy(e.currentTarget, () => loadDownloads(true));
});

$('#dl-config-form')?.addEventListener('input', (e) => {
  e.currentTarget.dataset.dirty = '1';
});

$('#dl-config-form')?.addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = e.target;
  const submitBtn = f.querySelector('[type="submit"]');
  await withBtnBusy(submitBtn, async () => {
    try {
      const cat = await api('/api/v1/downloads/config', {
        method: 'PUT',
        body: JSON.stringify({
          releaseRepo: f.releaseRepo.value.trim(),
          releaseTag: f.releaseTag.value.trim() || 'latest',
          mirrorUrl: f.mirrorUrl.value.trim(),
          downloads: {
            android: f.dlAndroid.value.trim(),
            linux: f.dlLinux.value.trim(),
            windows: f.dlWindows.value.trim(),
            macos: f.dlMacos.value.trim(),
          },
        }),
      });
      state.downloads = cat;
      delete f.dataset.dirty;
      renderDownloadsView();
      toast('下载源与镜像地址配置已保存');
    } catch (err) {
      toast(err.message, true);
    }
  });
});

refreshServers()
  .then(() => Promise.all([refreshTopology(), loadDownloads(false)]))
  .catch((err) => toast(err.message || String(err), true))
  .finally(() => scheduleLivePoll(3000));
