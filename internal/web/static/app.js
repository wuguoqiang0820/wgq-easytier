(() => {
  const state = {
    servers: [],
    selectedId: null,
  };

  const $ = (sel) => document.querySelector(sel);
  const $$ = (sel) => Array.from(document.querySelectorAll(sel));

  function toast(msg, isErr = false) {
    const el = $('#toast');
    el.textContent = msg;
    el.className = 'et-toast' + (isErr ? ' error' : '');
    clearTimeout(toast._t);
    toast._t = setTimeout(() => el.classList.add('hidden'), 4200);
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

  // Tab switching
  $$('.et-tab').forEach((btn) => {
    btn.addEventListener('click', () => {
      $$('.et-tab').forEach((b) => b.classList.remove('active'));
      $$('.et-pane').forEach((p) => p.classList.remove('active'));
      btn.classList.add('active');
      $(`#pane-${btn.dataset.tab}`).classList.add('active');
      if (btn.dataset.tab === 'admin') loadAdminView();
    });
  });

  function currentItem() {
    return state.servers.find((x) => x.server.id === state.selectedId) || null;
  }

  async function refreshServers() {
    const data = await api('/api/v1/servers');
    state.servers = data.items || [];
    if (!state.selectedId && state.servers.length > 0) {
      state.selectedId = state.servers[0].server.id;
    } else if (state.selectedId && !currentItem()) {
      state.selectedId = state.servers[0]?.server.id || null;
    }
    renderServerList();
    renderActiveServer();
  }

  function renderServerList() {
    const box = $('#server-list');
    if (state.servers.length === 0) {
      box.innerHTML = '<div class="et-empty">尚未登录任何 EasyTier 服务器。请在左侧登录，或先去「SSH 远程部署」部署一台。</div>';
      return;
    }
    box.innerHTML = '';
    for (const item of state.servers) {
      const s = item.server;
      const r = item.runner || {};
      const div = document.createElement('div');
      div.className = 'et-item' + (s.id === state.selectedId ? ' selected' : '');
      div.innerHTML = `
        <div>
          <div>
            <strong>${esc(s.name || s.host)}</strong>
            <span class="et-badge ${s.role === 'admin' ? 'et-badge-admin' : 'et-badge-user'}">${s.role === 'admin' ? '管理员' : '成员'}</span>
            <span class="et-badge ${r.running ? 'et-badge-on' : 'et-badge-off'}">${r.running ? '已加入内网' : '未加入'}</span>
          </div>
          <div class="et-hint" style="margin:2px 0 0">${esc(s.username)} @ ${esc(s.host)}:${s.hubPort} · 网名 ${esc(s.networkName || '-')}</div>
        </div>
        <div class="et-actions">
          <button class="et-btn et-btn-sm et-btn-danger" data-del="${esc(s.id)}">移除</button>
        </div>
      `;
      div.addEventListener('click', (e) => {
        if (e.target.dataset.del) return;
        state.selectedId = s.id;
        renderServerList();
        renderActiveServer();
        refreshTopology();
      });
      div.querySelector('[data-del]').addEventListener('click', async (e) => {
        e.stopPropagation();
        if (!confirm(`确定移除本地记录 ${s.host}？`)) return;
        try {
          await api(`/api/v1/servers/${s.id}`, { method: 'DELETE' });
          toast('已移除服务器记录');
          await refreshServers();
        } catch (err) { toast(err.message, true); }
      });
      box.appendChild(div);
    }
  }

  function renderActiveServer() {
    const item = currentItem();
    const joinBtn = $('#btn-join-mesh');
    const leaveBtn = $('#btn-leave-mesh');
    const topoBtn = $('#btn-refresh-topo');
    if (!item) {
      $('#active-server-title').textContent = '请先登录并选择一台服务器';
      $('#active-server-meta').textContent = '登录后即可一键加入并共享整个 EasyTier 内网。';
      joinBtn.disabled = leaveBtn.disabled = topoBtn.disabled = true;
      return;
    }
    const { server: s, runner: r } = item;
    $('#active-server-title').textContent = `${s.name || s.host} — 共享内网 ${s.networkName || ''}`;
    $('#active-server-meta').textContent = `账号: ${s.username} (${s.role === 'admin' ? '管理员' : '普通成员'}) · 分配 IP: ${s.assignedIpv4 || 'DHCP 自动'} · Hub 指纹: ${(s.hubCertFingerprint || '').slice(0, 22)}...`;
    joinBtn.disabled = !s.loggedIn;
    leaveBtn.disabled = !r.running;
    topoBtn.disabled = false;

    const pf = $('#prefs-form');
    pf.localNoTun.checked = Boolean(s.localNoTun);
    pf.localProxyCidrs.value = (s.localProxyCidrs || []).join(',');
    pf.localPortForwards.value = (s.localPortForwards || [])
      .map((x) => `${x.proto || 'tcp'},${x.bindAddr},${x.dstAddr}${x.comment ? ',' + x.comment : ''}`)
      .join('\n');
  }

  async function refreshTopology() {
    const item = currentItem();
    if (!item) return;
    try {
      const [topoData, logData] = await Promise.all([
        api(`/api/v1/servers/${item.server.id}/mesh/topology`),
        api(`/api/v1/servers/${item.server.id}/mesh/logs?lines=80`),
      ]);
      const logs = logData.logs || [];
      $('#local-logs').textContent = logs.length ? logs.join('\n') : '本地 EasyTier 实例暂无输出。';

      const localPeers = topoData.local?.peers || [];
      const remotePeers = topoData.remote?.topology?.peers || [];
      const peers = localPeers.length ? localPeers : remotePeers;
      const tbody = $('#topo-tbody');
      if (!peers.length) {
        tbody.innerHTML = '<tr><td colspan="7" class="et-empty">暂未发现在线节点（加入内网后自动刷新）</td></tr>';
        return;
      }
      tbody.innerHTML = peers.map((p) => `
        <tr>
          <td><strong>${esc(p.hostname || '-')}</strong></td>
          <td><code>${esc(p.ipv4 || '-')}</code></td>
          <td><span class="et-badge ${p.isDirectP2p ? 'et-badge-on' : 'et-badge-admin'}">${esc(p.cost || '-')}</span></td>
          <td>${esc(p.latencyMs || '-')}</td>
          <td>${esc(p.natType || '-')}</td>
          <td>${esc(p.tunnelProto || '-')}</td>
          <td>${esc(p.rxBytes || '0')} / ${esc(p.txBytes || '0')}</td>
        </tr>
      `).join('');
    } catch (err) {
      toast(err.message, true);
    }
  }

  // Independent account login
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
      e.target.password.value = '';
      toast(`独立账号 ${data.server.username} 登录成功`);
      await refreshServers();
      await refreshTopology();
    } catch (err) { toast(err.message, true); }
  });

  $('#btn-refresh-servers').addEventListener('click', refreshServers);
  $('#btn-refresh-topo').addEventListener('click', refreshTopology);

  $('#btn-join-mesh').addEventListener('click', async () => {
    const item = currentItem();
    if (!item) return;
    try {
      toast('正在拉取最新内网配置并启动 EasyTier...');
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

  $('#prefs-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const item = currentItem();
    if (!item) return;
    const fd = new FormData(e.target);
    const cidrs = String(fd.get('localProxyCidrs') || '').split(',').map((s) => s.trim()).filter(Boolean);
    const forwards = String(fd.get('localPortForwards') || '')
      .split('\n').map((l) => l.trim()).filter(Boolean)
      .map((line) => {
        const [proto, bindAddr, dstAddr, comment] = line.split(',').map((s) => (s || '').trim());
        return { proto: proto || 'tcp', bindAddr, dstAddr, comment: comment || '' };
      }).filter((x) => x.bindAddr && x.dstAddr);
    try {
      await api(`/api/v1/servers/${item.server.id}/mesh/prefs`, {
        method: 'PUT',
        body: JSON.stringify({
          localNoTun: e.target.localNoTun.checked,
          localProxyCidrs: cidrs,
          localPortForwards: forwards,
        }),
      });
      toast('已保存本机接入偏好（重新加入生效）');
      await refreshServers();
    } catch (err) { toast(err.message, true); }
  });

  // SSH Deploy / Scan / Uninstall
  function readDeployForm() {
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
    const out = $('#deploy-output');
    out.textContent = '正在通过 SSH 只读探查目标服务器...';
    try {
      const res = await api('/api/v1/deploy/scan', { method: 'POST', body: JSON.stringify(readDeployForm()) });
      out.textContent = JSON.stringify(res, null, 2);
      toast(res.readyToDeploy ? '探查通过，可以部署' : '探查发现冲突，请查看输出', !res.readyToDeploy);
    } catch (err) {
      out.textContent = '错误: ' + err.message;
      toast(err.message, true);
    }
  });

  $('#deploy-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const out = $('#deploy-output');
    out.textContent = '正在通过 SSH 部署 easytier-server + easytier-hub（含下载/推送二进制），请稍候...';
    try {
      const res = await api('/api/v1/deploy/server', { method: 'POST', body: JSON.stringify(readDeployForm()) });
      out.textContent = (res.deploy?.logs || []).join('\n') + '\n\n' + JSON.stringify(res.deploy, null, 2);
      toast('远程 SSH 部署成功！');
      if (res.server) state.selectedId = res.server.id;
      await refreshServers();
    } catch (err) {
      out.textContent = '部署失败: ' + err.message;
      toast(err.message, true);
    }
  });

  $('#btn-ssh-uninstall').addEventListener('click', async () => {
    const payload = readDeployForm();
    if (!confirm(`确定通过 SSH 卸载 ${payload.host} 上的 EasyTier 服务端与 Hub？`)) return;
    const out = $('#deploy-output');
    out.textContent = '正在执行 SSH 卸载...';
    try {
      const res = await api('/api/v1/deploy/uninstall', { method: 'POST', body: JSON.stringify(payload) });
      out.textContent = res.message;
      toast('卸载完成');
    } catch (err) {
      out.textContent = '卸载失败: ' + err.message;
      toast(err.message, true);
    }
  });

  // SSH-Only Admin Registration
  $('#regadmin-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    const out = $('#regadmin-output');
    out.textContent = '正在通过 SSH 通道在远端注册管理员账号...';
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
      out.textContent = JSON.stringify(res, null, 2);
      toast(`已通过 SSH 注册 ${res.register.user.role} 账号 ${res.register.user.username}`);
      if (res.server) state.selectedId = res.server.id;
      await refreshServers();
    } catch (err) {
      out.textContent = '注册失败: ' + err.message;
      toast(err.message, true);
    }
  });

  // Admin Server Config & Member Management
  async function loadAdminView() {
    const item = currentItem();
    const isAdmin = item && item.server.loggedIn && item.server.role === 'admin';
    $('#admin-guard').classList.toggle('hidden', Boolean(isAdmin));
    $('#admin-workspace').classList.toggle('hidden', !isAdmin);
    if (!isAdmin) return;

    const sid = item.server.id;
    try {
      const [cfgRes, usersRes, rawRes] = await Promise.all([
        api(`/api/v1/servers/${sid}/admin/mesh-config`),
        api(`/api/v1/servers/${sid}/admin/users`),
        api(`/api/v1/servers/${sid}/admin/raw-config`),
      ]);
      const c = cfgRes.config;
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
        <td><strong>${esc(u.username)}</strong><div class="et-hint" style="margin:0">${esc(u.note || '')}</div></td>
        <td><span class="et-badge ${u.role === 'admin' ? 'et-badge-admin' : 'et-badge-user'}">${u.role}</span></td>
        <td><code>${esc(u.assignedIpv4 || 'DHCP')}</code></td>
        <td>${u.disabled ? '<span class="et-badge et-badge-off">已停用</span>' : '<span class="et-badge et-badge-on">正常</span>'}</td>
        <td class="et-actions">
          <button class="et-btn et-btn-sm" data-toggle="${esc(u.id)}" data-disabled="${u.disabled}">${u.disabled ? '启用' : '停用'}</button>
          <button class="et-btn et-btn-sm et-btn-danger" data-rm="${esc(u.id)}">删除</button>
        </td>
      </tr>
    `).join('');

    const sid = state.selectedId;
    tbody.querySelectorAll('[data-toggle]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const nextDisabled = btn.dataset.disabled !== 'true';
        try {
          await api(`/api/v1/servers/${sid}/admin/users/${btn.dataset.toggle}`, {
            method: 'PUT',
            body: JSON.stringify({ disabled: nextDisabled, rotateSecretOnDisable: true }),
          });
          toast(nextDisabled ? '已停用成员并自动轮换内网密钥' : '已启用成员');
          await loadAdminView();
        } catch (err) { toast(err.message, true); }
      });
    });
    tbody.querySelectorAll('[data-rm]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        if (!confirm('确定删除该账号？删除后将自动轮换共享内网密钥。')) return;
        try {
          await api(`/api/v1/servers/${sid}/admin/users/${btn.dataset.rm}?rotate=true`, { method: 'DELETE' });
          toast('已删除账号并轮换内网密钥');
          await loadAdminView();
        } catch (err) { toast(err.message, true); }
      });
    });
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
      toast('服务器配置已保存并重启生效');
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
      toast('成员账号创建成功，对方可凭独立账密登录共享内网');
      await loadAdminView();
    } catch (err) { toast(err.message, true); }
  });

  $('#btn-rotate-secret').addEventListener('click', async () => {
    if (!confirm('确定轮换整个共享内网的密钥？在线有效成员会自动同步，已停用者将被立即踢出。')) return;
    try {
      await api(`/api/v1/servers/${state.selectedId}/admin/rotate-secret`, { method: 'POST' });
      toast('共享内网密钥已轮换');
      await loadAdminView();
    } catch (err) { toast(err.message, true); }
  });

  $('#btn-svc-restart').addEventListener('click', async () => {
    try {
      await api(`/api/v1/servers/${state.selectedId}/admin/service/restart`, { method: 'POST' });
      toast('远端 easytier-server 已重启');
    } catch (err) { toast(err.message, true); }
  });

  $('#btn-load-admin-logs').addEventListener('click', async () => {
    try {
      const data = await api(`/api/v1/servers/${state.selectedId}/admin/logs?lines=150`);
      $('#admin-server-logs').textContent = data.logs || '暂无日志';
    } catch (err) { toast(err.message, true); }
  });

  $('#btn-save-raw-toml').addEventListener('click', async () => {
    try {
      await api(`/api/v1/servers/${state.selectedId}/admin/raw-config`, {
        method: 'PUT',
        body: JSON.stringify({ content: $('#raw-toml-editor').value, restart: true }),
      });
      toast('原始 TOML 已保存并重启');
    } catch (err) { toast(err.message, true); }
  });

  function esc(s) {
    return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  refreshServers();
})();
