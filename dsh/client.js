window.__ModuleLoader__.load({
  id: 'dsh-etdeck',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const { useState, useEffect, useCallback, useRef } = React;

    const PKG_NAME = 'dsh-etdeck';
    const BASE = '/api/etdeck';
    const API = `${BASE}/api/v1`;

    // ---------- Shared reactive store across badge, actions & main console ----------
    const listeners = new Set();
    const shared = {
      meta: null,
      items: [],
      selectedId: '',
      topoMap: {},
      portNotes: {},
      downloads: null,
      loading: false,
      error: '',
      toast: null,
    };
    let toastTimer = null;

    function emit() {
      for (const fn of listeners) {
        try { fn(); } catch {}
      }
    }

    function showToast(text, kind = 'ok') {
      shared.toast = { text, kind };
      emit();
      clearTimeout(toastTimer);
      toastTimer = setTimeout(() => {
        shared.toast = null;
        emit();
      }, 4200);
    }

    function useStore() {
      const [, setTick] = useState(0);
      useEffect(() => {
        const fn = () => setTick((n) => n + 1);
        listeners.add(fn);
        return () => { listeners.delete(fn); };
      }, []);
      return shared;
    }

    async function apiFetch(path, opts = {}) {
      const headers = { ...(opts.headers || {}) };
      let body = opts.body;
      if (body !== undefined && typeof body !== 'string') {
        headers['Content-Type'] = 'application/json';
        body = JSON.stringify(body);
      }
      const res = await fetch(path, { credentials: 'same-origin', ...opts, headers, body });
      const json = await res.json().catch(() => ({ ok: false, error: `HTTP ${res.status}` }));
      if (!res.ok || json.ok === false) {
        throw new Error(json.error || `请求失败 (${res.status})`);
      }
      return json.data;
    }

    let refreshAllInFlight = null;
    const topoReqSeq = Object.create(null);
    const topoInFlight = Object.create(null);

    async function refreshAll() {
      if (refreshAllInFlight) return refreshAllInFlight;
      refreshAllInFlight = (async () => {
        shared.loading = true;
        shared.error = '';
        emit();
        try {
          const [meta, portNotes, downloads] = await Promise.all([
            apiFetch(`${BASE}/meta`),
            apiFetch(`${BASE}/port-notes`).catch(() => ({})),
            apiFetch(`${BASE}/downloads`).catch(() => null),
          ]);
          shared.meta = meta;
          shared.portNotes = (portNotes && typeof portNotes === 'object') ? portNotes : {};
          if (downloads && typeof downloads === 'object') {
            shared.downloads = downloads;
          }
          if (meta && meta.ready) {
            const srvRes = await apiFetch(`${API}/servers`);
            shared.items = srvRes.items || [];
            if (!shared.selectedId && shared.items.length > 0) {
              shared.selectedId = shared.items[0].server.id;
            } else if (shared.selectedId && !shared.items.some((x) => x.server.id === shared.selectedId)) {
              shared.selectedId = shared.items[0]?.server.id || '';
            }
          } else {
            shared.items = [];
          }
        } catch (err) {
          shared.error = err.message || String(err);
        } finally {
          shared.loading = false;
          refreshAllInFlight = null;
          emit();
        }
      })();
      return refreshAllInFlight;
    }

    async function savePortNote(scope, key, note) {
      const nextNotes = await apiFetch(`${BASE}/port-notes`, {
        method: 'PUT',
        body: { scope, key, note },
      });
      shared.portNotes = (nextNotes && typeof nextNotes === 'object') ? nextNotes : {};
      emit();
      return shared.portNotes;
    }

    async function refreshTopology(serverId, opts = {}) {
      if (!serverId) return null;
      if (opts.silent && topoInFlight[serverId]) return null;
      const seq = (topoReqSeq[serverId] || 0) + 1;
      topoReqSeq[serverId] = seq;
      topoInFlight[serverId] = true;
      try {
        const encId = encodeURIComponent(serverId);
        const [topo, logs] = await Promise.all([
          apiFetch(`${API}/servers/${encId}/mesh/topology`),
          apiFetch(`${API}/servers/${encId}/mesh/logs?lines=120`),
        ]);
        if (topoReqSeq[serverId] !== seq) return null;
        shared.topoMap = { ...shared.topoMap, [serverId]: { ...topo, logs: logs.logs || [] } };
        emit();
        return shared.topoMap[serverId];
      } catch {
        return null;
      } finally {
        if (topoReqSeq[serverId] === seq) {
          topoInFlight[serverId] = false;
        }
      }
    }

    function bareIpValue(v) {
      const s = String(v || '').split('/')[0].trim();
      return s === '-' ? '' : s;
    }

    function formatLocalLastSeen(iso) {
      if (!iso) return '离线';
      const d = new Date(iso);
      if (Number.isNaN(d.getTime())) return '离线';
      const pad = (n) => String(n).padStart(2, '0');
      return `上次在线 ${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
    }

    function cidrHostBounds(cidr) {
      const m = String(cidr || '10.144.0.0/24').trim().match(/^(\d+)\.(\d+)\.(\d+)\.(\d+)\/(\d+)$/);
      if (!m) return { mask: 24, maxHost: 254 };
      const mask = Number(m[5]);
      if (mask < 16 || mask > 30) return { mask: 24, maxHost: 254 };
      return { mask, maxHost: (1 << (32 - mask)) - 2 };
    }

    function parseForwardLinesStrict(text) {
      const out = [];
      const lines = String(text || '').split('\n');
      lines.forEach((raw, idx) => {
        const line = raw.trim();
        if (!line) return;
        const parts = line.split(',');
        if (parts.length < 3) {
          throw new Error(`第 ${idx + 1} 行端口转发格式无效，应为 proto,bindAddr,dstAddr[,comment]`);
        }
        const proto = parts[0].trim().toLowerCase() || 'tcp';
        const bindAddr = parts[1].trim();
        const dstAddr = parts[2].trim();
        const comment = parts.slice(3).join(',').trim();
        if (proto !== 'tcp' && proto !== 'udp') {
          throw new Error(`第 ${idx + 1} 行协议无效 (${proto})，仅支持 tcp 或 udp`);
        }
        for (const [label, addr] of [['本地监听地址', bindAddr], ['目标地址', dstAddr]]) {
          const ci = addr.lastIndexOf(':');
          const host = ci > 0 ? addr.slice(0, ci).trim() : '';
          const portStr = ci > 0 ? addr.slice(ci + 1).trim() : '';
          const port = Number(portStr);
          if (!host || !/^\d+$/.test(portStr) || !Number.isInteger(port) || port < 1 || port > 65535) {
            throw new Error(`第 ${idx + 1} 行${label}无效 (${addr})，需为 host:port 且端口 1-65535`);
          }
        }
        out.push({ proto, bindAddr, dstAddr, comment });
      });
      return out;
    }

    // ---------- Style injection (@wgq/workbench-ui bridged to DSH --dsw-alias-*) ----------
    let cssInjected = false;
    function ensureCSS() {
      if (cssInjected || typeof document === 'undefined') return;
      cssInjected = true;
      if (document.getElementById('dsh-etdeck-style')) return;
      const el = document.createElement('style');
      el.id = 'dsh-etdeck-style';
      el.textContent = CSS;
      document.head.appendChild(el);
    }

    function readFileText(file) {
      return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result || ''));
        reader.onerror = () => reject(new Error('读取私钥文件失败'));
        reader.readAsText(file);
      });
    }

    // ---------- Small Reusable Workbench Primitives ----------
    function Switch({ checked, onChange, disabled, label }) {
      return h('button', {
        type: 'button',
        role: 'switch',
        'aria-checked': String(Boolean(checked)),
        'aria-label': label || '切换开关',
        disabled: Boolean(disabled),
        className: `et-switch${checked ? ' is-on' : ''}`,
        onClick: () => !disabled && onChange(!checked),
      }, h('span', { className: 'et-switch-thumb' }));
    }

    function Terminal({ title, content, tall, actions }) {
      return h('div', { className: 'et-term' },
        h('div', { className: 'et-term-bar' },
          h('div', { className: 'et-row' },
            h('span', { className: 'et-term-dots' },
              h('i', { className: 'is-r' }),
              h('i', { className: 'is-y' }),
              h('i', { className: 'is-g' }),
            ),
            h('span', { className: 'et-term-title' }, title || 'output'),
          ),
          actions || null,
        ),
        h('pre', { className: `et-term-body${tall ? ' is-tall' : ''}` }, content || '暂无输出'),
      );
    }

    function Modal({ title, subtitle, wide, onClose, children, footer }) {
      return h('div', {
        className: 'et-modal-mask',
        onClick: (e) => { if (e.target === e.currentTarget && onClose) onClose(); },
      },
        h('div', { className: `et-modal${wide ? ' is-wide' : ''}`, role: 'dialog', 'aria-modal': 'true' },
          h('div', { className: 'et-modal-head' },
            h('div', null,
              h('div', { className: 'et-strong' }, title),
              subtitle ? h('div', { className: 'et-muted et-xs' }, subtitle) : null,
            ),
            h('button', { type: 'button', className: 'et-btn et-btn-ghost et-btn-xs', onClick: onClose }, '关闭'),
          ),
          h('div', { className: 'et-modal-body' },
            children,
            footer ? h('div', { className: 'et-modal-foot' }, footer) : null,
          ),
        ),
      );
    }

    function SshKeyPicker({ value, passphrase, onChangeKey, onChangePass }) {
      const [info, setInfo] = useState(null);
      const [keyErr, setKeyErr] = useState('');
      const fileRef = useRef(null);

      const inspect = useCallback(async (k, p) => {
        if (!String(k || '').trim()) {
          setInfo(null);
          setKeyErr('');
          return;
        }
        try {
          const res = await apiFetch(`${API}/ssh/key-info`, {
            method: 'POST',
            body: { privateKey: k, passphrase: p || '' },
          });
          setInfo(res.info || null);
          setKeyErr(res.usable ? '' : (res.error || '私钥不可用'));
        } catch (err) {
          setInfo(null);
          setKeyErr(err.message);
        }
      }, []);

      return h('div', { className: 'et-stack' },
        h('div', { className: 'et-field' },
          h('div', { className: 'et-row et-between' },
            h('label', { className: 'et-label' }, 'SSH 私钥（可选，支持 .pem / OpenSSH / PKCS#8）'),
            h('div', { className: 'et-actions' },
              h('input', {
                ref: fileRef,
                type: 'file',
                className: 'et-hidden',
                onChange: async (e) => {
                  const f = e.target.files?.[0];
                  if (!f) return;
                  try {
                    const text = await readFileText(f);
                    onChangeKey(text);
                    inspect(text, passphrase);
                  } catch (err) {
                    showToast(err.message, 'err');
                  } finally {
                    e.target.value = '';
                  }
                },
              }),
              h('button', {
                type: 'button',
                className: 'et-btn et-btn-xs',
                onClick: () => fileRef.current && fileRef.current.click(),
              }, '选择私钥文件'),
              value ? h('button', {
                type: 'button',
                className: 'et-btn et-btn-ghost et-btn-xs',
                onClick: () => { onChangeKey(''); onChangePass(''); setInfo(null); setKeyErr(''); },
              }, '清空') : null,
            ),
          ),
          h('textarea', {
            className: 'et-textarea et-mono',
            rows: 3,
            placeholder: '-----BEGIN OPENSSH PRIVATE KEY-----',
            value,
            onChange: (e) => onChangeKey(e.target.value),
            onBlur: () => inspect(value, passphrase),
          }),
          info && !keyErr ? h('div', { className: 'et-row et-xs' },
            h('span', { className: 'et-badge et-badge-ok' }, `${info.label || info.algorithm || '私钥'} · ${info.formatLabel || info.format}`),
            h('span', { className: 'et-mono et-muted et-break' }, info.fingerprint || ''),
          ) : null,
          keyErr ? h('div', { className: 'et-alert et-alert-warn' }, keyErr) : null,
        ),
        (info?.encrypted || passphrase) ? h('div', { className: 'et-field' },
          h('label', { className: 'et-label' }, '私钥口令 (Passphrase)'),
          h('input', {
            className: 'et-input',
            type: 'password',
            placeholder: '该私钥已加密，请输入口令',
            value: passphrase,
            onChange: (e) => onChangePass(e.target.value),
            onBlur: () => inspect(value, passphrase),
          }),
        ) : null,
      );
    }

    // ---------- Optional Decoupled @wgq/dsh-auth Pickers ----------
    function AuthHubSshPicker({ authHub, value, onChange, onRefresh }) {
      if (!authHub || !authHub.available) return null;
      const hosts = Array.isArray(authHub.sshHosts) ? authHub.sshHosts : [];
      const selected = hosts.find((x) => x.id === value) || null;
      return h('div', { className: 'et-subcard et-stack' },
        h('div', { className: 'et-row et-between' },
          h('span', { className: 'et-label' }, '从凭据中心选择 SSH 云服务器（支持多台切换 · 浏览器零明文）'),
          onRefresh ? h('button', { type: 'button', className: 'et-btn et-btn-ghost et-btn-xs', onClick: onRefresh }, '刷新') : null,
        ),
        authHub.unlocked
          ? h('div', { className: 'et-stack' },
              h('select', { className: 'et-select', value: value || '', onChange: (e) => onChange(e.target.value) },
                h('option', { value: '' }, '手动填写 SSH 连接信息'),
                hosts.map((item) => h('option', { key: item.id, value: item.id },
                  `${item.name} (${item.user}@${item.host}:${item.port})${item.isDefault ? ' ★默认' : ''}${item.authMethods && item.authMethods.length ? ` · ${item.authMethods.join('/')}` : ''}`,
                )),
              ),
              selected
                ? h('div', { className: 'et-muted et-mono et-xs' },
                    `已选主机：${selected.name} (${selected.user}@${selected.host}:${selected.port}) · 密码/私钥将在服务端安全注入`,
                  )
                : (hosts.length === 0 ? h('div', { className: 'et-muted et-xs' }, '凭据中心已解锁，但尚未录入 SSH 服务器。') : null),
            )
          : h('div', { className: 'et-muted et-xs' }, '已检测到凭据中心（当前未解锁）：请先在左侧「凭据中心」解锁后点击刷新，或在下方手动填写。'),
      );
    }

    function AuthHubAccountPicker({ authHub, value, onChange, onRefresh, title, manualLabel }) {
      if (!authHub || !authHub.available) return null;
      const accounts = Array.isArray(authHub.accounts) ? authHub.accounts : [];
      const selected = accounts.find((x) => x.id === value) || null;
      return h('div', { className: 'et-subcard et-stack' },
        h('div', { className: 'et-row et-between' },
          h('span', { className: 'et-label' }, title || '从凭据中心选择登录账号（专属 / 通用满足字段均可选用）'),
          onRefresh ? h('button', { type: 'button', className: 'et-btn et-btn-ghost et-btn-xs', onClick: onRefresh }, '刷新') : null,
        ),
        authHub.unlocked
          ? h('div', { className: 'et-stack' },
              h('select', { className: 'et-select', value: value || '', onChange: (e) => onChange(e.target.value) },
                h('option', { value: '' }, manualLabel || '手动输入用户名与密码'),
                accounts.map((a) => h('option', { key: a.id, value: a.id },
                  `${a.matchTier === 'exact-service' ? '[专属] ' : '[通用可用] '}${a.name} (${a.username}${a.endpoint ? ` @ ${a.endpoint}` : ''})${a.isDefault ? ' ★默认' : ''}`,
                )),
              ),
              selected
                ? h('div', { className: 'et-muted et-mono et-xs' },
                    `将由凭据中心在服务端安全注入：${selected.username}${selected.endpoint ? ` @ ${selected.endpoint}` : ''}（浏览器不接触明文密码）`,
                  )
                : (accounts.length === 0 ? h('div', { className: 'et-muted et-xs' }, '凭据中心暂无包含用户名与密码的可用账号。') : null),
            )
          : h('div', { className: 'et-muted et-xs' }, '已检测到凭据中心（当前未解锁）：请先在左侧「凭据中心」解锁后点击刷新，或在下方手动填写。'),
      );
    }

    // ---------- Independent Login Modal (NEVER reuses DSH login; supports @wgq/dsh-auth account injection) ----------
    function LoginModal({ authHub, onRefreshAuth, onClose, onSuccess }) {
      const [accountProfileId, setAccountProfileId] = useState('');
      const [endpoint, setEndpoint] = useState('');
      const [username, setUsername] = useState('');
      const [password, setPassword] = useState('');
      const [name, setName] = useState('');
      const [busy, setBusy] = useState(false);
      const [err, setErr] = useState('');

      const selectedAccount = authHub?.unlocked
        ? (authHub.accounts || []).find((a) => a.id === accountProfileId) || null
        : null;
      const accountSuppliesEndpoint = Boolean(selectedAccount && selectedAccount.endpoint);

      const submit = async (e) => {
        e.preventDefault();
        setBusy(true);
        setErr('');
        try {
          const body = selectedAccount
            ? {
                accountProfileId: selectedAccount.id,
                endpoint: accountSuppliesEndpoint ? '' : endpoint.trim(),
                name: name.trim(),
              }
            : { endpoint: endpoint.trim(), username: username.trim(), password, name: name.trim() };
          const data = await apiFetch(`${API}/servers/login`, {
            method: 'POST',
            body,
          });
          shared.selectedId = data.server.id;
          showToast(`独立账号 ${data.server.username} 登录成功（${data.server.role === 'admin' ? '管理员' : '成员'}）`);
          await refreshAll();
          await refreshTopology(data.server.id);
          if (onSuccess) onSuccess(data.server);
          onClose();
        } catch (error) {
          setErr(error.message);
        } finally {
          setBusy(false);
        }
      };

      return h(Modal, {
        title: '独立账号登录远程 EasyTier 服务器',
        subtitle: '完全独立于 DSH 登录态，不复用 DSH 账号；支持从凭据中心 (@wgq/dsh-auth) 服务端安全注入账密。',
        onClose,
        footer: [
          h('button', { key: 'c', type: 'button', className: 'et-btn', onClick: onClose }, '取消'),
          h('button', { key: 's', type: 'submit', form: 'dshEtdeckLoginForm', className: 'et-btn et-btn-primary', disabled: busy },
            busy ? '登录中...' : (selectedAccount ? '使用所选凭据登录' : '登录并接入')),
        ],
      },
        err ? h('div', { className: 'et-alert et-alert-err' }, err) : null,
        h('form', { id: 'dshEtdeckLoginForm', className: 'et-stack', onSubmit: submit },
          h(AuthHubAccountPicker, {
            authHub,
            value: accountProfileId,
            onChange: (nextId) => {
              setAccountProfileId(nextId);
              const picked = (authHub?.accounts || []).find((a) => a.id === nextId);
              if (picked && picked.endpoint) setEndpoint('');
            },
            onRefresh: onRefreshAuth,
          }),
          !accountSuppliesEndpoint ? h('div', { className: 'et-field' },
            h('label', { className: 'et-label' }, '远程 Hub 地址（支持 host 或 host:18500）'),
            h('input', { className: 'et-input et-mono', required: true, placeholder: '例如 1.2.3.4:18500', value: endpoint, onChange: (e) => setEndpoint(e.target.value) }),
          ) : null,
          !selectedAccount ? h('div', { className: 'et-grid-2' },
            h('div', { className: 'et-field' },
              h('label', { className: 'et-label' }, 'EasyTier 独立账号'),
              h('input', { className: 'et-input', required: true, placeholder: 'admin 或成员用户名', value: username, onChange: (e) => setUsername(e.target.value) }),
            ),
            h('div', { className: 'et-field' },
              h('label', { className: 'et-label' }, '密码'),
              h('input', { className: 'et-input', type: 'password', required: true, placeholder: '账号密码', value: password, onChange: (e) => setPassword(e.target.value) }),
            ),
          ) : null,
          h('div', { className: 'et-field' },
            h('label', { className: 'et-label' }, '服务器备注名（可选）'),
            h('input', {
              className: 'et-input',
              placeholder: selectedAccount ? `留空使用「${selectedAccount.name}」` : '例如 总部中继 / 居家办公内网',
              value: name,
              onChange: (e) => setName(e.target.value),
            }),
          ),
        ),
      );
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

    function parseEasyTierListeners(listeners, fallbackMappings = []) {
      const byPort = new Map();
      const addEntry = (proto, port) => {
        const p = String(port || '').trim();
        if (!p || !/^\d+$/.test(p)) return;
        const up = String(proto || 'tcp').toUpperCase();
        if (!byPort.has(p)) byPort.set(p, new Set());
        byPort.get(p).add(up);
      };
      (listeners || []).forEach((l) => {
        const m = String(l || '').trim().match(/^(tcp|udp|ws|wss|wg|quic):\/\/[^/]+:(\d+)/i);
        if (m) addEntry(m[1], m[2]);
      });
      if (byPort.size === 0) {
        (fallbackMappings || []).forEach((m) => {
          const idx = String(m.remoteAddr || '').lastIndexOf(':');
          if (idx > 0) addEntry(m.scheme || 'tcp', String(m.remoteAddr).slice(idx + 1));
        });
      }
      return Array.from(byPort.entries())
        .sort((a, b) => Number(a[0]) - Number(b[0]))
        .map(([port, protos]) => ({ port, protos: Array.from(protos).sort() }));
    }

    function inferEasyTierForwardPurpose(fwd, peerNameByIp) {
      const dstStr = String(fwd?.dstAddr || '').trim();
      const idx = dstStr.lastIndexOf(':');
      const dstIp = idx > 0 ? dstStr.slice(0, idx) : dstStr;
      const dstPort = idx > 0 ? Number(dstStr.slice(idx + 1)) : 0;
      const comment = String(fwd?.comment || '').trim();
      const low = comment.toLowerCase();
      const hostName = (peerNameByIp && peerNameByIp.get(dstIp)) || '';

      let svc = '';
      if (dstPort === 22 || low.includes('ssh')) svc = 'SSH 远程登录';
      else if (dstPort === 6768 || low.includes('orca') || low.includes('runtime')) svc = 'Orca 远程 Runtime';
      else if (dstPort === 21118 || dstPort === 21116 || low.includes('rustdesk')) svc = 'RustDesk 远程直连';
      else if (dstPort === 3389 || low.includes('rdp')) svc = 'Windows RDP 远程桌面';
      else if (dstPort === 5432 || low.includes('pg') || low.includes('postgres')) svc = 'PostgreSQL 数据库';
      else if (dstPort === 19000 || dstPort === 19001 || dstPort === 9000 || low.includes('minio') || low.includes('s3')) svc = 'MinIO 对象存储';
      else if (dstPort === 3306 || low.includes('mysql')) svc = 'MySQL 数据库';
      else if (dstPort === 6379 || low.includes('redis')) svc = 'Redis 缓存';
      else if (dstPort === 80 || dstPort === 443 || low.includes('web') || low.includes('http')) svc = 'Web / HTTP 服务';
      else svc = `${String(fwd?.proto || 'tcp').toUpperCase()} 内网端口转发`;

      return {
        service: svc,
        hostName,
        summary: hostName ? `${svc} · ${hostName}` : svc,
      };
    }

    function buildEasyTierInfraPorts(server, runner, topo, meta, serverNotes = {}) {
      const rows = [];
      const add = (key, scopeLabel, scopeBadge, proto, addr, copyValue, defaultPurpose, stateText, stateBadge) => {
        const customNote = String(serverNotes[key] || '').trim();
        rows.push({
          key,
          scopeLabel,
          scopeBadge,
          proto,
          addr,
          copyValue: String(copyValue || addr),
          defaultPurpose,
          customNote,
          purpose: customNote || defaultPurpose,
          isCustom: Boolean(customNote),
          stateText,
          stateBadge,
        });
      };

      const remoteHost = server.host || '-';
      const bypassMappings = (runner?.bypassMappings && runner.bypassMappings.length ? runner.bypassMappings : topo?.host?.bypassMappings) || [];
      const remoteListeners = topo?.remote?.topology?.node?.listeners || [];
      const parsedListeners = parseEasyTierListeners(remoteListeners, bypassMappings);

      if (parsedListeners.length) {
        parsedListeners.forEach(({ port, protos }) => {
          const protoStr = protos.join(' / ');
          const isWs = protos.every((p) => p === 'WS' || p === 'WSS');
          add(
            `listener:${port}`,
            '远端公网',
            'et-badge-warn',
            protoStr,
            `${remoteHost}:${port}`,
            `${remoteHost}:${port}`,
            isWs
              ? 'EasyTier WebSocket 组网/中继监听口（穿透严格防火墙环境）'
              : 'EasyTier 公网组网、P2P 打洞信令与中继端口（仅放行白名单内网，请勿与 FRP 允许端口冲突）',
            topo?.remote?.serviceState === 'active' || runner?.running ? '监听中' : '待同步',
            topo?.remote?.serviceState === 'active' || runner?.running ? 'et-badge-ok' : 'et-badge-subtle',
          );
        });
      } else {
        add(
          'listener:default',
          '远端公网',
          'et-badge-warn',
          'TCP / UDP',
          `${remoteHost}:11010`,
          `${remoteHost}:11010`,
          'EasyTier 公网组网与中继端口（加入内网后显示实时监听端口）',
          '待同步',
          'et-badge-subtle',
        );
      }

      const hubPort = Number(server.hubPort || 18500);
      add(
        `hub:${hubPort}`,
        '远端公网',
        'et-badge-info',
        'HTTPS',
        `${remoteHost}:${hubPort}`,
        `${remoteHost}:${hubPort}`,
        'EasyTier 远程 Hub 控制面（独立账号登录、密钥轮换与配置下发，绝不复用 DSH 登录）',
        server.loggedIn ? '已登录' : '未登录',
        server.loggedIn ? 'et-badge-ok' : 'et-badge-warn',
      );

      add(
        'remote:rpc',
        '远端本机',
        'et-badge-subtle',
        'RPC',
        '127.0.0.1:15888',
        '127.0.0.1:15888',
        '远端 easytier-core 拓扑与节点状态查询口（仅远端服务器本机回环访问）',
        '仅远端本机',
        'et-badge-subtle',
      );

      let etdeckAddr = topo?.host?.etdeckAddr || '127.0.0.1:18510';
      if (!topo?.host?.etdeckAddr && meta?.targetUrl) {
        try {
          const u = new URL(meta.targetUrl);
          etdeckAddr = `${u.hostname}:${u.port || (u.protocol === 'https:' ? '443' : '80')}`;
        } catch {}
      }
      add(
        'local:etdeck',
        '本机回环',
        'et-badge-subtle',
        'HTTP',
        etdeckAddr,
        etdeckAddr,
        '本机 ETDeck Web/API 控制台与 30s 配置热同步守护服务（仅限本机访问）',
        meta?.ready ? '运行中' : '未就绪',
        meta?.ready ? 'et-badge-ok' : 'et-badge-warn',
      );

      const socks5Addr = (runner?.running ? runner?.socks5Proxy : server.localSocks5Proxy) || '';
      if (socks5Addr) {
        const cleanSocks = socks5Addr.replace(/^socks5:\/\//i, '');
        add(
          'local:socks5',
          '本机回环',
          'et-badge-info',
          'SOCKS5',
          cleanSocks,
          cleanSocks,
          'No-TUN 全局内网 SOCKS5 代理入口（浏览器/终端经此访问整个虚拟内网）',
          runner?.running ? '生效中' : '待入网生效',
          runner?.running ? 'et-badge-ok' : 'et-badge-info',
        );
      }

      const seenBypassKeys = new Map();
      bypassMappings.forEach((m) => {
        const scheme = String(m.scheme || 'tcp').toUpperCase();
        const localAddr = String(m.localAddr || '-');
        const remoteAddr = String(m.remoteAddr || '-');
        const baseKey = `bypass:${scheme.toLowerCase()}:${remoteAddr}`;
        const dupCount = (seenBypassKeys.get(baseKey) || 0) + 1;
        seenBypassKeys.set(baseKey, dupCount);
        const stableKey = dupCount === 1 ? baseKey : `${baseKey}#${dupCount}`;
        add(
          stableKey,
          '本机绕过口',
          'et-badge-subtle',
          scheme,
          localAddr,
          localAddr,
          `物理网卡直出回环转发口（绕开系统代理 TUN，直连远端 ${remoteAddr}）`,
          runner?.running ? '转发中' : '待启动',
          runner?.running ? 'et-badge-ok' : 'et-badge-subtle',
        );
      });

      return rows;
    }

    function MeshFlowDiagram({ server, runner, topo, livePoll, onToggleLive }) {
      const host = topo?.host || {};
      const localPeers = topo?.local?.peers || [];
      const remotePeers = topo?.remote?.topology?.peers || [];
      const localNode = localPeers.find((p) => String(p.cost || '').toLowerCase() === 'local');
      const remoteNodeInfo = topo?.remote?.topology?.node || {};
      const remoteLocalPeer = remotePeers.find((p) => String(p.cost || '').toLowerCase() === 'local');

      const hostName = host.hostname || localNode?.hostname || '本机设备';
      const etdeckAddr = host.etdeckAddr || '127.0.0.1:18510';
      const physIp = runner?.bypassSourceIp || host.physicalIp || '自动探测中';
      const physIface = runner?.bypassInterface || host.physicalInterface || '物理网卡';
      const localVip = localNode?.ipv4 || server.assignedIpv4 || (runner?.running ? 'DHCP 分配中' : '未加入');

      const bypassMappings = (runner?.bypassMappings && runner.bypassMappings.length ? runner.bypassMappings : host.bypassMappings) || [];
      const totalBypassTx = bypassMappings.reduce((acc, m) => acc + Number(m.txBytes || 0), 0);
      const totalBypassRx = bypassMappings.reduce((acc, m) => acc + Number(m.rxBytes || 0), 0);
      const loopbackSummary = bypassMappings.length
        ? bypassMappings.map((m) => `${m.scheme}:${String(m.localAddr || '').split(':').pop()}`).join(' · ')
        : (runner?.bypassHostTun ? '127.0.0.1:动态端口' : '待加入后分配');

      const remoteHost = server.host || '-';
      const remoteHubAddr = `${remoteHost}:${server.hubPort || 18500}`;
      const remoteServerName = remoteNodeInfo.hostname || remoteLocalPeer?.hostname || server.name || remoteHost;
      const remoteServerVip = remoteLocalPeer?.ipv4 || topo?.remote?.serverIpv4 || '-';
      const remotePorts = extractRemotePorts(topo, bypassMappings);

      const remoteServerBareIp = bareIpValue(remoteServerVip);
      const localBareIp = bareIpValue(localNode?.ipv4);
      const fromLocal = localPeers.length > 0;
      const activePeers = fromLocal ? localPeers : remotePeers;
      const relayPeer = localPeers.find((p) => {
        const pIp = bareIpValue(p.ipv4);
        return (remoteServerName && p.hostname === remoteServerName)
          || (remoteServerBareIp && pIp && pIp === remoteServerBareIp);
      });
      const otherPeers = activePeers.filter((p) => {
        const pIp = bareIpValue(p.ipv4);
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
      const isRunning = Boolean(runner?.running);
      const bypassEnabled = Boolean(runner?.running ? runner?.bypassHostTun : server.localBypassHostTun);
      const noTunEnabled = Boolean(runner?.running ? runner?.noTun : server.localNoTun);
      const socks5Addr = (runner?.running ? runner?.socks5Proxy : server.localSocks5Proxy) || '';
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

      const flowEdge = (id, d, cls, active, dur = '2.4s', bidirectional = false) => {
        const elems = [
          h('path', { key: `${id}-base`, id, d, className: `et-flow-path ${cls}${active ? ' is-live' : ' is-idle'}` }),
        ];
        if (active) {
          elems.push(
            h('circle', { key: `${id}-p1`, r: 3.4, className: `et-flow-orb ${cls}` },
              h('animateMotion', { dur, repeatCount: 'indefinite', path: d }),
            ),
          );
          if (bidirectional) {
            elems.push(
              h('circle', { key: `${id}-p2`, r: 3.0, className: `et-flow-orb ${cls}` },
                h('animateMotion', { dur, begin: '1.1s', repeatCount: 'indefinite', keyPoints: '1;0', keyTimes: '0;1', calcMode: 'linear', path: d }),
              ),
            );
          }
        }
        return elems;
      };

      const peerBoxWidth = shownPeers.length <= 1 ? 376 : (shownPeers.length === 2 ? 182 : 120);
      const peerGap = 12;

      return h('div', { className: 'et-flow-card' },
        h('div', { className: 'et-flow-head' },
          h('div', { className: 'et-row' },
            h('span', { className: `et-dot ${isRunning ? 'is-ok is-pulse' : (isLoggedIn ? 'is-info' : 'is-subtle')}` }),
            h('span', { className: 'et-strong' }, '实时架构与数据流转拓扑'),
            h('span', { className: 'et-badge et-badge-subtle et-mono' }, `${physIface} · ${physIp}`),
          ),
          h('div', { className: 'et-row et-xs' },
            h('span', { className: 'et-flow-legend' }, h('i', { className: 'et-dot-sm is-info' }), '控制面'),
            h('span', { className: 'et-flow-legend' }, h('i', { className: 'et-dot-sm is-ok' }), '数据面直连'),
            h('span', { className: 'et-flow-legend' }, h('i', { className: 'et-dot-sm is-warn' }), '中转链路'),
            h('button', {
              type: 'button',
              className: `et-btn et-btn-xs${livePoll ? ' et-btn-primary' : ''}`,
              onClick: onToggleLive,
            }, livePoll ? '实时流转 3s · 开' : '实时流转 · 关'),
          ),
        ),

        h('div', { className: 'et-flow-canvas-wrap' },
          h('svg', { className: 'et-flow-svg', viewBox: '0 0 920 432', role: 'img', 'aria-label': 'EasyTier 控制面与数据面实时流转图' },
            // Zone backgrounds
            h('rect', { x: 12, y: 12, width: 432, height: 408, rx: 14, className: 'et-flow-zone' }),
            h('text', { x: 26, y: 34, className: 'et-flow-zone-title' }, `本机节点 · ${shortText(hostName, 26)}`),
            h('text', { x: 430, y: 34, textAnchor: 'end', className: 'et-flow-zone-sub' }, `${physIface} (${physIp})`),

            h('rect', { x: 476, y: 12, width: 432, height: 408, rx: 14, className: 'et-flow-zone' }),
            h('text', { x: 490, y: 34, className: 'et-flow-zone-title' }, `远端服务器 · ${shortText(server.name || remoteHost, 24)}`),
            h('text', { x: 894, y: 34, textAnchor: 'end', className: 'et-flow-zone-sub' }, server.networkName || '-'),

            // ---- Edges ----
            // UI -> local etdeck
            ...flowEdge('e-ui-etdeck', 'M 196 84 L 236 84', 'is-ctrl', true, '2.2s', true),
            // local etdeck <-> remote hub (Control Plane)
            ...flowEdge('e-ctrl-hub', 'M 426 84 L 494 84', 'is-ctrl', isLoggedIn, '2.0s', true),
            // remote hub -> remote RPC
            ...flowEdge('e-hub-rpc', 'M 692 84 L 728 84', 'is-ctrl', isLoggedIn, '2.6s', false),
            // local etdeck -> local easytier-core (managed child)
            ...flowEdge('e-etdeck-core', 'M 331 118 L 331 158', 'is-ctrl', isRunning, '2.4s', false),
            // local entry (SOCKS5 / TUN) -> local easytier-core
            ...flowEdge('e-entry-core', 'M 196 192 L 236 192', 'is-data', isRunning && Boolean(socks5Addr || !noTunEnabled || forwardsCount), '1.8s', true),
            // local easytier-core -> bypass relay / outbound
            ...flowEdge('e-core-bypass', 'M 331 228 L 331 272', 'is-data', isRunning, '1.6s', true),
            // DATA PLANE: local outbound -> remote easytier-server
            ...flowEdge('e-data-tunnel', 'M 426 312 C 466 312, 456 206, 494 206', 'is-data', isRunning, '1.7s', true),

            // Remote server -> peer cards
            ...shownPeers.flatMap((p, idx) => {
              const px = 494 + idx * (peerBoxWidth + peerGap) + peerBoxWidth / 2;
              const isDirect = Boolean(p.isDirectP2p);
              const cls = isDirect ? 'is-data' : 'is-relay';
              const d = `M ${Math.min(840, Math.max(540, px))} 246 C ${px} 276, ${px} 288, ${px} 316`;
              return flowEdge(`e-peer-${idx}`, d, cls, isRunning || Boolean(remotePeers.length), isDirect ? '1.8s' : '2.3s', true);
            }),

            // Edge labels
            h('rect', { x: 432, y: 65, width: 56, height: 18, rx: 9, className: 'et-flow-pill is-ctrl' }),
            h('text', { x: 460, y: 77, textAnchor: 'middle', className: 'et-flow-pill-txt is-ctrl' }, '控制面'),

            h('text', { x: 340, y: 142, className: 'et-flow-edge-note' }, '拉起托管'),
            h('text', { x: 340, y: 254, className: 'et-flow-edge-note' }, bypassEnabled ? '127.0.0.1 回环' : '本地进程'),

            h('rect', { x: 416, y: 242, width: 92, height: 20, rx: 10, className: `et-flow-pill ${isRunning ? 'is-data' : 'is-idle'}` }),
            h('text', { x: 462, y: 255, textAnchor: 'middle', className: `et-flow-pill-txt ${isRunning ? 'is-data' : 'is-idle'}` }, shortText(`${tunnelProto} · ${tunnelLat}`, 15)),

            // ---- Node Cards (Left: Local Host) ----
            // 1. Browser / DSH UI
            h('rect', { x: 26, y: 50, width: 170, height: 68, rx: 10, className: 'et-flow-node' }),
            h('text', { x: 38, y: 72, className: 'et-flow-node-title' }, '浏览器 / DSH 插件'),
            h('text', { x: 38, y: 90, className: 'et-flow-node-mono' }, 'Web 控制台'),
            h('text', { x: 38, y: 106, className: 'et-flow-node-sub' }, 'HTTP · 仅限本机'),

            // 2. Local etdeck
            h('rect', { x: 236, y: 50, width: 190, height: 68, rx: 10, className: 'et-flow-node is-ctrl' }),
            h('circle', { cx: 412, cy: 66, r: 4, className: 'et-flow-status is-ok' }),
            h('text', { x: 248, y: 72, className: 'et-flow-node-title' }, '本机 etdeck'),
            h('text', { x: 248, y: 90, className: 'et-flow-node-mono' }, shortText(etdeckAddr, 22)),
            h('text', { x: 248, y: 106, className: 'et-flow-node-sub' }, '本地管家 · 30s 配置同步'),

            // 3. Local App Entry (SOCKS5 / PortForward / TUN)
            h('rect', { x: 26, y: 158, width: 170, height: 70, rx: 10, className: `et-flow-node${isRunning ? ' is-data' : ''}` }),
            h('text', { x: 38, y: 180, className: 'et-flow-node-title' }, entryTitle),
            h('text', { x: 38, y: 198, className: 'et-flow-node-mono' }, shortText(entrySub, 21)),
            h('text', { x: 38, y: 215, className: 'et-flow-node-sub' }, noTunEnabled ? '应用经此访问内网' : '全网虚拟网卡入口'),

            // 4. Local easytier-core
            h('rect', { x: 236, y: 158, width: 190, height: 70, rx: 10, className: `et-flow-node${isRunning ? ' is-data' : ''}` }),
            h('circle', { cx: 412, cy: 174, r: 4, className: `et-flow-status ${isRunning ? 'is-ok' : 'is-idle'}` }),
            h('text', { x: 248, y: 180, className: 'et-flow-node-title' }, '本机 easytier-core'),
            h('text', { x: 248, y: 198, className: 'et-flow-node-mono' }, shortText(localVip, 22)),
            h('text', { x: 248, y: 215, className: 'et-flow-node-sub' }, `${noTunEnabled ? 'No-TUN 用户态' : 'TUN 虚拟网卡'} · ${isRunning ? '运行中' : '未启动'}`),

            // 5. Local Bypass / Physical NIC Outbound
            h('rect', { x: 26, y: 272, width: 400, height: 126, rx: 10, className: `et-flow-node${isRunning ? ' is-data' : ''}` }),
            h('circle', { cx: 412, cy: 290, r: 4, className: `et-flow-status ${isRunning ? (bypassEnabled ? 'is-ok' : 'is-warn') : 'is-idle'}` }),
            h('text', { x: 40, y: 294, className: 'et-flow-node-title' }, bypassEnabled ? '本机 etdeck 物理网卡绕过转发器（绕开代理 TUN）' : '系统默认出口路由（未开启 TUN 绕过）'),
            h('text', { x: 40, y: 318, className: 'et-flow-node-mono' }, `物理出口: ${physIface} · ${physIp}`),
            h('text', { x: 40, y: 338, className: 'et-flow-node-mono' }, `回环映射: ${shortText(loopbackSummary, 40)}`),
            h('text', { x: 40, y: 358, className: 'et-flow-node-mono' }, `实时流量: ${tunnelTraffic}`),
            h('text', { x: 40, y: 382, className: 'et-flow-node-sub' }, bypassEnabled
              ? '绑定物理网卡源 IP 直出主路由表，开关系统 TUN 代理均不受影响'
              : '可在「本机接入与子网共享」中开启物理网卡绕过'),

            // ---- Node Cards (Right: Remote Server & Peers) ----
            // 6. Remote easytier-hub
            h('rect', { x: 494, y: 50, width: 198, height: 68, rx: 10, className: `et-flow-node${isLoggedIn ? ' is-ctrl' : ''}` }),
            h('circle', { cx: 678, cy: 66, r: 4, className: `et-flow-status ${isLoggedIn ? 'is-info' : 'is-idle'}` }),
            h('text', { x: 506, y: 72, className: 'et-flow-node-title' }, '远端 easytier-hub'),
            h('text', { x: 506, y: 90, className: 'et-flow-node-mono' }, shortText(remoteHubAddr, 23)),
            h('text', { x: 506, y: 106, className: 'et-flow-node-sub' }, 'HTTPS 账号与配置中心'),

            // 7. Remote RPC
            h('rect', { x: 728, y: 50, width: 164, height: 68, rx: 10, className: 'et-flow-node' }),
            h('text', { x: 740, y: 72, className: 'et-flow-node-title' }, '远端 RPC 管理口'),
            h('text', { x: 740, y: 90, className: 'et-flow-node-mono' }, '127.0.0.1:15888'),
            h('text', { x: 740, y: 106, className: 'et-flow-node-sub' }, '仅服务器本机查询'),

            // 8. Remote easytier-server
            h('rect', { x: 494, y: 160, width: 398, height: 86, rx: 10, className: `et-flow-node${isRunning || remotePeers.length ? ' is-data' : ''}` }),
            h('circle', { cx: 878, cy: 178, r: 4, className: `et-flow-status ${topo?.remote?.serviceState === 'active' || remotePeers.length ? 'is-ok' : 'is-warn'}` }),
            h('text', { x: 508, y: 182, className: 'et-flow-node-title' }, `远端 easytier-server · ${shortText(remoteServerName, 22)}`),
            h('text', { x: 508, y: 204, className: 'et-flow-node-mono' }, `${remoteHost}${remotePorts}  ·  虚拟 IP ${remoteServerVip}`),
            h('text', { x: 508, y: 224, className: 'et-flow-node-mono' }, `隧道: ${tunnelProto} · 延迟 ${tunnelLat} · 节点数 ${activePeers.length}`),

            // 9. Dynamic Peer Nodes
            ...(shownPeers.length
              ? shownPeers.map((p, idx) => {
                  const x = 494 + idx * (peerBoxWidth + peerGap);
                  const isDirect = Boolean(p.isDirectP2p);
                  return h('g', { key: `peer-card-${idx}` },
                    h('rect', { x, y: 316, width: peerBoxWidth, height: 82, rx: 10, className: `et-flow-node ${isDirect ? 'is-data' : 'is-relay'}` }),
                    h('circle', { cx: x + peerBoxWidth - 14, cy: 332, r: 4, className: `et-flow-status ${isDirect ? 'is-ok' : 'is-warn'}` }),
                    h('text', { x: x + 12, y: 336, className: 'et-flow-node-title' }, shortText(p.hostname || '成员设备', shownPeers.length === 1 ? 26 : (shownPeers.length === 2 ? 16 : 11))),
                    h('text', { x: x + 12, y: 356, className: 'et-flow-node-mono' }, shortText(p.ipv4 || 'DHCP', 18)),
                    h('text', { x: x + 12, y: 374, className: 'et-flow-node-mono' }, shortText(`${p.cost || '-'} · ${p.latencyMs && p.latencyMs !== '-' ? p.latencyMs + 'ms' : '-'}`, shownPeers.length === 3 ? 14 : 24)),
                    h('text', { x: x + 12, y: 390, className: 'et-flow-node-sub' }, shortText(
                      p.rxBytes && p.rxBytes !== '-' ? `↓${p.rxBytes} / ↑${p.txBytes || '0'}` : (p.natType || '-'),
                      shownPeers.length === 3 ? 14 : 26,
                    )),
                  );
                })
              : [
                  h('g', { key: 'peer-empty' },
                    h('rect', { x: 494, y: 316, width: 398, height: 82, rx: 10, className: 'et-flow-node is-empty' }),
                    h('text', { x: 693, y: 352, textAnchor: 'middle', className: 'et-flow-node-title' }, '暂未发现其他在线成员节点'),
                    h('text', { x: 693, y: 374, textAnchor: 'middle', className: 'et-flow-node-sub' }, '其他设备加入同一共享内网后将自动在此实时呈现'),
                  ),
                ]),
            ...(extraPeers > 0
              ? [h('text', { key: 'peer-extra', x: 892, y: 412, textAnchor: 'end', className: 'et-flow-zone-sub' }, `+ 另外 ${extraPeers} 个在线成员（见下方完整拓扑表）`)]
              : []),
          ),
        ),
      );
    }

    // ---------- Tab 1: Shared Mesh Workspace ----------
    function MeshTab({ items, selectedId, topoMap, meta, portNotes, onSelect, onOpenLogin }) {
      const [subtab, setSubtab] = useState('topo');
      const [livePoll, setLivePoll] = useState(true);
      const [busyId, setBusyId] = useState('');
      const [noTun, setNoTun] = useState(false);
      const [bypassHostTun, setBypassHostTun] = useState(true);
      const [socks5Proxy, setSocks5Proxy] = useState('');
      const [proxyCidrs, setProxyCidrs] = useState('');
      const [portForwards, setPortForwards] = useState('');
      const [pwModal, setPwModal] = useState(false);
      const [oldPw, setOldPw] = useState('');
      const [newPw, setNewPw] = useState('');
      const [ipModal, setIpModal] = useState(null); // { deviceId, hostname, currentIp, prefix, hostOctet, isLocal }
      const [ipBusy, setIpBusy] = useState(false);
      const [fwdModal, setFwdModal] = useState(null); // { hostname, targetIp, proto, bindHost, localPort, remotePort, comment }
      const [fwdBusy, setFwdBusy] = useState(false);
      const [noteModal, setNoteModal] = useState(null); // { mode: 'infra' | 'forward', key?, fwdIdx?, title, autoPurpose, value }
      const [noteBusy, setNoteBusy] = useState(false);

      const active = items.find((x) => x.server.id === selectedId) || items[0] || null;
      const activeId = active?.server.id || '';
      const activeUpdatedAt = active?.server.updatedAt || '';
      const timersRef = useRef([]);

      const scheduleMeshTimer = (fn, ms) => {
        const t = setTimeout(() => {
          timersRef.current = timersRef.current.filter((x) => x !== t);
          fn();
        }, ms);
        timersRef.current.push(t);
      };

      const clearMeshTimers = () => {
        timersRef.current.forEach((t) => clearTimeout(t));
        timersRef.current = [];
      };

      useEffect(() => {
        setPwModal(false);
        setIpModal(null);
        setFwdModal(null);
        setNoteModal(null);
        clearMeshTimers();
        if (activeId) refreshTopology(activeId);
        return () => clearMeshTimers();
      }, [activeId]);

      useEffect(() => {
        if (!active) return;
        const s = active.server;
        setNoTun(Boolean(s.localNoTun));
        setBypassHostTun(Boolean(s.localBypassHostTun));
        setSocks5Proxy(s.localSocks5Proxy || '');
        setProxyCidrs((s.localProxyCidrs || []).join(','));
        setPortForwards((s.localPortForwards || [])
          .map((x) => `${x.proto || 'tcp'},${x.bindAddr},${x.dstAddr}${x.comment ? ',' + x.comment : ''}`)
          .join('\n'));
      }, [activeId, activeUpdatedAt]);

      useEffect(() => {
        if (!activeId || subtab !== 'topo' || !livePoll) return undefined;
        let cancelled = false;
        let timerId = null;
        const schedule = (delay) => {
          if (cancelled) return;
          clearTimeout(timerId);
          timerId = setTimeout(async () => {
            if (cancelled) return;
            if (typeof document === 'undefined' || !document.hidden) {
              await refreshTopology(activeId, { silent: true });
            }
            if (!cancelled && (typeof document === 'undefined' || !document.hidden)) {
              schedule(3000);
            }
          }, delay);
        };
        const onVis = () => {
          if (!cancelled && typeof document !== 'undefined' && !document.hidden) {
            schedule(200);
          }
        };
        schedule(3000);
        if (typeof document !== 'undefined') {
          document.addEventListener('visibilitychange', onVis);
        }
        return () => {
          cancelled = true;
          clearTimeout(timerId);
          if (typeof document !== 'undefined') {
            document.removeEventListener('visibilitychange', onVis);
          }
        };
      }, [activeId, subtab, livePoll]);

      const doJoin = async (id) => {
        setBusyId(id);
        try {
          await apiFetch(`${API}/servers/${encodeURIComponent(id)}/mesh/join`, { method: 'POST' });
          showToast('已加入共享 EasyTier 内网，正在协商 P2P 直连');
          await refreshAll();
          scheduleMeshTimer(() => refreshTopology(id, { silent: true }), 1200);
        } catch (err) {
          showToast(err.message, 'err');
        } finally {
          setBusyId('');
        }
      };

      const doLeave = async (id) => {
        setBusyId(id);
        try {
          await apiFetch(`${API}/servers/${encodeURIComponent(id)}/mesh/leave`, { method: 'POST' });
          showToast('已断开共享内网');
          await refreshAll();
          await refreshTopology(id, { silent: true });
        } catch (err) {
          showToast(err.message, 'err');
        } finally {
          setBusyId('');
        }
      };

      const doDelete = async (s) => {
        if (!confirm(`确定移除本地服务器记录 ${s.name || s.host}？`)) return;
        try {
          await apiFetch(`${API}/servers/${encodeURIComponent(s.id)}`, { method: 'DELETE' });
          const nextMap = { ...shared.topoMap };
          delete nextMap[s.id];
          shared.topoMap = nextMap;
          showToast('已移除本地记录');
          await refreshAll();
        } catch (err) {
          showToast(err.message, 'err');
        }
      };

      const savePrefs = async (e) => {
        e.preventDefault();
        if (!active) return;
        const cidrs = proxyCidrs.split(',').map((s) => s.trim()).filter(Boolean);
        let forwards;
        try {
          forwards = parseForwardLinesStrict(portForwards);
        } catch (vErr) {
          showToast(vErr.message, 'err');
          return;
        }
        try {
          const res = await apiFetch(`${API}/servers/${encodeURIComponent(active.server.id)}/mesh/prefs`, {
            method: 'PUT',
            body: {
              localNoTun: noTun,
              localBypassHostTun: bypassHostTun,
              localSocks5Proxy: socks5Proxy.trim(),
              localProxyCidrs: cidrs,
              localPortForwards: forwards,
            },
          });
          if (res?.reloadError) {
            showToast(`偏好已保存，但热重载失败: ${res.reloadError}`, 'err');
          } else {
            showToast(res?.reloaded ? '已保存偏好并热重载 EasyTier 内网连接' : '已保存本机接入偏好');
          }
          await refreshAll();
          if (res?.reloaded) scheduleMeshTimer(() => refreshTopology(active.server.id, { silent: true }), 1200);
        } catch (err) {
          showToast(err.message, 'err');
        }
      };

      const copyText = async (txt) => {
        const clean = String(txt || '').split('/')[0].trim();
        if (!clean || clean === '-') return;
        try {
          if (navigator.clipboard && navigator.clipboard.writeText) {
            await navigator.clipboard.writeText(clean);
          } else {
            const ta = document.createElement('textarea');
            ta.value = clean;
            document.body.appendChild(ta);
            ta.select();
            document.execCommand('copy');
            document.body.removeChild(ta);
          }
          showToast(`已复制 ${clean}`);
        } catch {
          showToast(`复制失败，请手动复制: ${clean}`, 'err');
        }
      };

      const openEditIpModal = (lease, isLocal, networkCidr) => {
        const cidr = networkCidr || '10.144.0.0/24';
        const { mask, maxHost } = cidrHostBounds(cidr);
        const bare = bareIpValue(lease.ipv4);
        const parts = bare.split('.');
        const cidrPrefix = String(cidr).split('/')[0].split('.').slice(0, 3).join('.');
        const prefix = parts.length === 4 ? parts.slice(0, 3).join('.') : cidrPrefix;
        const hostOctet = mask === 24 && parts.length === 4 ? parts[3] : bare;
        setIpModal({
          deviceKey: lease.deviceKey || lease.deviceId,
          deviceId: lease.deviceId,
          hostname: lease.hostname || lease.deviceId,
          currentIp: lease.ipv4,
          cidr,
          mask,
          maxHost,
          prefix,
          hostOctet,
          isLocal,
        });
      };

      const splitHostPort = (addr) => {
        const s = String(addr || '').trim();
        const idx = s.lastIndexOf(':');
        if (idx <= 0) return { host: s || '-', port: '-' };
        return { host: s.slice(0, idx), port: s.slice(idx + 1) };
      };

      const nextFreeLocalPort = (startPort) => {
        const used = new Set(
          (active?.server?.localPortForwards || []).map((f) => Number.parseInt(splitHostPort(f.bindAddr).port, 10)),
        );
        let p = startPort;
        while (used.has(p) && p < 65500) p += 1;
        return String(p);
      };

      const toggleAutoRestoreForwards = async (nextVal) => {
        if (!active) return;
        try {
          const res = await apiFetch(`${API}/servers/${encodeURIComponent(active.server.id)}/mesh/prefs`, {
            method: 'PUT',
            body: { localAutoRestoreForwards: nextVal },
          });
          if (res?.reloadError) {
            showToast(`开关已保存，但热重载失败: ${res.reloadError}`, 'err');
          } else {
            showToast(nextVal
              ? (res?.reloaded ? '已开启持久化端口转发并热重载生效' : '已开启持久化端口转发（入网后自动恢复）')
              : (res?.reloaded ? '已暂停端口转发（规则已保留）' : '已关闭持久化端口转发（规则已保留）'));
          }
          await refreshAll();
          await refreshTopology(active.server.id, { silent: true });
        } catch (err) {
          showToast(err.message, 'err');
        }
      };

      const removeForwardRule = async (idx) => {
        if (!active) return;
        const existing = Array.isArray(active.server.localPortForwards) ? active.server.localPortForwards : [];
        const target = existing[idx];
        if (!target) return;
        if (!confirm(`确定删除端口转发 ${target.bindAddr} → ${target.dstAddr}？`)) return;
        const next = existing.filter((_, i) => i !== idx);
        try {
          const res = await apiFetch(`${API}/servers/${encodeURIComponent(active.server.id)}/mesh/prefs`, {
            method: 'PUT',
            body: { localPortForwards: next },
          });
          setPortForwards(next.map((x) => `${x.proto || 'tcp'},${x.bindAddr},${x.dstAddr}${x.comment ? ',' + x.comment : ''}`).join('\n'));
          if (res?.reloadError) {
            showToast(`规则已删除，但热重载失败: ${res.reloadError}`, 'err');
          } else {
            showToast(res?.reloaded ? '已删除转发规则并热重载' : '已删除转发规则');
          }
          await refreshAll();
          await refreshTopology(active.server.id, { silent: true });
        } catch (err) {
          showToast(err.message, 'err');
        }
      };

      const submitEditIp = async (e) => {
        e.preventDefault();
        if (!active || !ipModal) return;
        const rawInput = String(ipModal.hostOctet || '').trim();
        let reqBody;
        if (/^\d+$/.test(rawInput)) {
          const hostNum = Number(rawInput);
          const maxHost = ipModal.maxHost || 254;
          if (!Number.isInteger(hostNum) || hostNum < 2 || hostNum > maxHost) {
            showToast(`请输入合法主机号 (2 - ${maxHost})`, 'err');
            return;
          }
          reqBody = { host: hostNum };
        } else if (/^\d+\.\d+\.\d+\.\d+(\/\d+)?$/.test(rawInput)) {
          reqBody = { ipv4: rawInput };
        } else {
          showToast('请输入纯数字主机号或完整 IPv4 地址', 'err');
          return;
        }
        setIpBusy(true);
        try {
          const oldBare = bareIpValue(ipModal.currentIp);
          const leaseTarget = ipModal.deviceKey || ipModal.deviceId;
          const res = await apiFetch(`${API}/servers/${encodeURIComponent(active.server.id)}/mesh/leases/${encodeURIComponent(leaseTarget)}`, {
            method: 'PUT',
            body: reqBody,
          });
          const nextIp = res?.lease?.ipv4 || rawInput;
          const newBare = bareIpValue(nextIp);

          // Sync any local port-forward rules targeting the old fixed IP
          let syncedFwdCount = 0;
          const existingFwds = Array.isArray(active.server.localPortForwards) ? active.server.localPortForwards : [];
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
              const pRes = await apiFetch(`${API}/servers/${encodeURIComponent(active.server.id)}/mesh/prefs`, {
                method: 'PUT',
                body: { localPortForwards: updatedFwds },
              });
              if (pRes?.reloadError) showToast(`转发目标 IP 已同步，但热重载失败: ${pRes.reloadError}`, 'err');
              setPortForwards(updatedFwds.map((x) => `${x.proto || 'tcp'},${x.bindAddr},${x.dstAddr}${x.comment ? ',' + x.comment : ''}`).join('\n'));
            }
          }

          setIpModal(null);
          const syncNote = syncedFwdCount > 0 ? `，已同步更新 ${syncedFwdCount} 条本地端口转发目标 IP` : '';
          showToast(res?.reloaded
            ? `本机固定 IP 已更新为 ${nextIp} 并热重载生效${syncNote}`
            : `固定 IP 已更新为 ${nextIp}（目标设备 30 秒内自动同步）${syncNote}`);
          await refreshAll();
          scheduleMeshTimer(() => refreshTopology(active.server.id, { silent: true }), 1000);
        } catch (err) {
          showToast(err.message, 'err');
        } finally {
          setIpBusy(false);
        }
      };

      const releaseLease = async (lease) => {
        if (!active) return;
        if (!confirm(`确定释放设备 ${lease.hostname || lease.deviceId} 占用的固定 IP (${lease.ipv4})？`)) return;
        try {
          const leaseTarget = lease.deviceKey || lease.deviceId;
          await apiFetch(`${API}/servers/${encodeURIComponent(active.server.id)}/mesh/leases/${encodeURIComponent(leaseTarget)}`, {
            method: 'DELETE',
          });
          showToast(`已释放固定 IP ${lease.ipv4}`);
          await refreshAll();
          await refreshTopology(active.server.id, { silent: true });
        } catch (err) {
          showToast(err.message, 'err');
        }
      };

      const openForwardModal = (hostname, rawIp) => {
        const targetIp = bareIpValue(rawIp);
        if (!targetIp) return;
        setFwdModal({
          hostname: hostname || targetIp,
          targetIp,
          proto: 'tcp',
          bindHost: '127.0.0.1',
          localPort: nextFreeLocalPort(22118),
          remotePort: '21118',
          comment: `rustdesk-${hostname || targetIp}`,
          persistAutoRestore: active?.server?.localAutoRestoreForwards !== false,
        });
      };

      const submitForward = async (e) => {
        e.preventDefault();
        if (!active || !fwdModal) return;
        const lp = Number(String(fwdModal.localPort || '').trim());
        const rp = Number(String(fwdModal.remotePort || '').trim());
        if (!Number.isInteger(lp) || lp < 1 || lp > 65535 || !Number.isInteger(rp) || rp < 1 || rp > 65535) {
          showToast('本地端口与目标端口必须为 1-65535 的整数', 'err');
          return;
        }
        const proto = String(fwdModal.proto || 'tcp').toLowerCase();
        const bindAddr = `${String(fwdModal.bindHost || '127.0.0.1').trim()}:${lp}`;
        const dstAddr = `${fwdModal.targetIp}:${rp}`;
        setFwdBusy(true);
        try {
          const existing = Array.isArray(active.server.localPortForwards) ? active.server.localPortForwards : [];
          const next = [
            ...existing.filter((f) => !((f.proto || 'tcp').toLowerCase() === proto && f.bindAddr === bindAddr)),
            {
              proto,
              bindAddr,
              dstAddr,
              comment: String(fwdModal.comment || '').trim(),
            },
          ];
          const autoRestore = fwdModal.persistAutoRestore !== false;
          const res = await apiFetch(`${API}/servers/${encodeURIComponent(active.server.id)}/mesh/prefs`, {
            method: 'PUT',
            body: {
              localPortForwards: next,
              localAutoRestoreForwards: autoRestore,
            },
          });
          setFwdModal(null);
          setPortForwards(next.map((x) => `${x.proto || 'tcp'},${x.bindAddr},${x.dstAddr}${x.comment ? ',' + x.comment : ''}`).join('\n'));
          if (res?.reloadError) {
            showToast(`规则已保存，但热重载失败: ${res.reloadError}`, 'err');
          } else if (!autoRestore) {
            showToast(`已保存转发规则 ${bindAddr} -> ${dstAddr}（全局持久化转发当前处于暂停状态）`);
          } else {
            showToast(res?.reloaded
              ? `已持久化转发 ${bindAddr} -> ${dstAddr} 并生效（重启自动恢复）`
              : `已保存持久转发 ${bindAddr} -> ${dstAddr}（加入内网后自动生效）`);
          }
          await refreshAll();
          if (res?.reloaded) scheduleMeshTimer(() => refreshTopology(active.server.id, { silent: true }), 1000);
        } catch (err) {
          showToast(err.message, 'err');
        } finally {
          setFwdBusy(false);
        }
      };

      const submitNoteModal = async (e, forceClear = false) => {
        if (e) e.preventDefault();
        if (!active || !noteModal) return;
        const nextVal = forceClear ? '' : String(noteModal.value || '').replace(/[\r\n\0]+/g, ' ').trim();
        setNoteBusy(true);
        try {
          if (noteModal.mode === 'infra') {
            await savePortNote(active.server.id, noteModal.key, nextVal);
            showToast(nextVal ? '端口用途说明已保存' : '已清除自定义备注，恢复默认说明');
          } else if (noteModal.mode === 'forward') {
            const existing = Array.isArray(active.server.localPortForwards) ? active.server.localPortForwards : [];
            if (noteModal.fwdIdx < 0 || noteModal.fwdIdx >= existing.length) {
              throw new Error('转发规则已变化，请刷新后重试');
            }
            const nextFwds = existing.map((item, i) => (i === noteModal.fwdIdx ? { ...item, comment: nextVal } : item));
            const res = await apiFetch(`${API}/servers/${encodeURIComponent(active.server.id)}/mesh/prefs`, {
              method: 'PUT',
              body: { localPortForwards: nextFwds },
            });
            setPortForwards(nextFwds.map((x) => `${x.proto || 'tcp'},${x.bindAddr},${x.dstAddr}${x.comment ? ',' + x.comment : ''}`).join('\n'));
            if (res?.reloadError) {
              showToast(`用途备注已保存，但热重载失败: ${res.reloadError}`, 'err');
            } else {
              showToast('端口转发用途备注已保存');
            }
            await refreshAll();
          }
          setNoteModal(null);
        } catch (err) {
          showToast(err.message, 'err');
        } finally {
          setNoteBusy(false);
        }
      };

      const changePassword = async (e) => {
        e.preventDefault();
        if (!active) return;
        try {
          await apiFetch(`${API}/servers/${encodeURIComponent(active.server.id)}/password`, {
            method: 'POST',
            body: { oldPassword: oldPw, newPassword: newPw },
          });
          setPwModal(false);
          setOldPw('');
          setNewPw('');
          showToast('密码已修改，请使用新密码重新独立登录');
          await refreshAll();
        } catch (err) {
          showToast(err.message, 'err');
        }
      };

      if (!items.length) {
        return h('div', { className: 'et-card et-center' },
          h('div', { className: 'et-strong' }, '尚未登录任何远程 EasyTier 服务器'),
          h('p', { className: 'et-muted et-xs' }, '支持独立账号密码登录（不复用 DSH 登录）；若尚未部署服务端，请先切换到「SSH 远程部署」。'),
          h('button', { type: 'button', className: 'et-btn et-btn-primary', onClick: onOpenLogin }, '+ 独立账号登录服务器'),
        );
      }

      const topo = topoMap[activeId] || {};
      const localPeers = topo.local?.peers || [];
      const remotePeers = topo.remote?.topology?.peers || [];
      const fromLocal = localPeers.length > 0;
      const peers = fromLocal ? localPeers : remotePeers;
      const localNode = localPeers.find((p) => String(p.cost || '').toLowerCase() === 'local');
      const leases = Array.isArray(topo.remote?.leases) ? topo.remote.leases : [];
      const localDeviceId = topo.host?.deviceId || '';
      const networkCidr = topo.remote?.networkCidr || '10.144.0.0/24';
      const s = active.server;
      const r = active.runner || {};
      const leaseByIp = new Map();
      leases.forEach((l) => {
        const ip = bareIpValue(l.ipv4);
        if (ip) leaseByIp.set(ip, l);
      });
      const seenLeaseKeys = new Set();
      const mergedRows = peers.map((p, idx) => {
        const ip = bareIpValue(p.ipv4);
        const lease = leaseByIp.get(ip) || null;
        if (lease) seenLeaseKeys.add(lease.deviceKey || lease.deviceId);
        const leaseMatchesLocal = Boolean(
          lease && localDeviceId && lease.deviceId === localDeviceId
          && (!lease.username || lease.username === s.username),
        );
        return {
          key: `peer-${ip || p.hostname || idx}-${idx}`,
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
        if (seenLeaseKeys.has(k)) return;
        mergedRows.push({
          key: `lease-${k}`,
          online: false,
          peer: null,
          lease: l,
          hostname: l.hostname || l.deviceId || '-',
          ipv4: bareIpValue(l.ipv4) || '-',
          isLocal: Boolean(localDeviceId && l.deviceId === localDeviceId && (!l.username || l.username === s.username)),
        });
      });
      const directCount = peers.filter((p) => p.isDirectP2p).length;
      const peerNameByIp = new Map();
      mergedRows.forEach((row) => {
        if (row.ipv4 && row.ipv4 !== '-' && row.hostname && row.hostname !== '-') {
          peerNameByIp.set(row.ipv4, row.hostname);
        }
      });
      const serverNotes = (portNotes && portNotes[s.id]) || {};
      const liveRunner = topo.runner ? { ...topo.runner, running: Boolean(r.running) } : r;
      const infraPorts = buildEasyTierInfraPorts(s, liveRunner, topo, meta, serverNotes);
      const totalPortItems = infraPorts.length + (s.localPortForwards || []).length;
      const fwdCountByIp = new Map();
      (s.localPortForwards || []).forEach((f) => {
        const ip = splitHostPort(f.dstAddr).host;
        if (ip && ip !== '-') fwdCountByIp.set(ip, (fwdCountByIp.get(ip) || 0) + 1);
      });

      return h('div', { className: 'et-stack' },
        h('div', { className: 'et-card-grid' },
          items.map((item) => {
            const srv = item.server;
            const run = item.runner || {};
            const isSel = srv.id === activeId;
            return h('div', {
              key: srv.id,
              className: `et-card et-node-card${isSel ? ' is-selected' : ''}`,
              onClick: () => onSelect(srv.id),
            },
              h('div', { className: 'et-row et-between' },
                h('div', { className: 'et-row' },
                  h('span', { className: `et-dot ${run.running ? 'is-ok is-pulse' : (srv.loggedIn ? 'is-info' : 'is-subtle')}` }),
                  h('span', { className: 'et-strong' }, srv.name || srv.host),
                ),
                h('span', { className: `et-badge ${srv.role === 'admin' ? 'et-badge-warn' : 'et-badge-info'}` }, srv.role === 'admin' ? '管理员' : '成员'),
              ),
              h('div', { className: 'et-mono et-xs et-muted et-break' }, `${srv.username}@${srv.host}:${srv.hubPort}`),
              h('div', { className: 'et-row et-between et-xs' },
                h('span', { className: 'et-badge et-badge-subtle' }, srv.networkName || '未同步网名'),
                h('span', { className: `et-badge ${run.running ? 'et-badge-ok' : 'et-badge-subtle'}` }, run.running ? '已加入内网' : '未加入'),
              ),
            );
          }),
        ),

        h('div', { className: 'et-card et-detail-panel' },
          h('div', { className: 'et-detail-banner' },
            h('div', { className: 'et-toolbar' },
              h('div', null,
                h('div', { className: 'et-row' },
                  h('span', { className: `et-dot ${r.running ? 'is-ok is-pulse' : 'is-subtle'}` }),
                  h('span', { className: 'et-strong' }, `${s.name || s.host} · 共享内网 ${s.networkName || '-'}`),
                  h('span', { className: `et-badge ${s.role === 'admin' ? 'et-badge-warn' : 'et-badge-info'}` }, s.role === 'admin' ? '管理员账号' : '普通成员'),
                ),
                h('div', { className: 'et-xs et-muted et-mono et-break' },
                  [
                    `独立账号: ${s.username}`,
                    `分配 IP: ${s.assignedIpv4 || 'DHCP 自动'}`,
                    `模式: ${s.localNoTun ? 'No-TUN (SOCKS5/端口转发)' : 'TUN 全内网共享'}`,
                    r.running && r.bypassHostTun
                      ? `本机 TUN 绕过: ${r.bypassInterface || '物理网卡'} (${r.bypassSourceIp || '-'})`
                      : (s.localBypassHostTun ? '本机 TUN 绕过: 已启用' : null),
                    (r.running ? r.socks5Proxy : s.localSocks5Proxy)
                      ? `SOCKS5: ${r.running ? r.socks5Proxy : s.localSocks5Proxy}`
                      : null,
                  ].filter(Boolean).join(' · '),
                ),
              ),
              h('div', { className: 'et-actions' },
                !r.running
                  ? h('button', { type: 'button', className: 'et-btn et-btn-primary', disabled: !s.loggedIn || busyId === s.id, onClick: () => doJoin(s.id) }, busyId === s.id ? '加入中...' : '加入共享内网')
                  : h('button', { type: 'button', className: 'et-btn et-btn-danger', disabled: busyId === s.id, onClick: () => doLeave(s.id) }, '断开内网'),
                h('button', { type: 'button', className: 'et-btn et-btn-xs', onClick: () => refreshTopology(s.id) }, '刷新拓扑'),
                h('button', { type: 'button', className: 'et-btn et-btn-xs', onClick: () => setPwModal(true) }, '改密'),
                h('button', { type: 'button', className: 'et-btn et-btn-danger et-btn-xs', onClick: () => doDelete(s) }, '移除'),
              ),
            ),
          ),

          h('div', { className: 'et-stats' },
            h('div', { className: 'et-stat' },
              h('div', { className: 'et-xs et-muted' }, '共享内网名称'),
              h('div', { className: 'et-stat-val et-mono' }, s.networkName || '-'),
            ),
            h('div', { className: 'et-stat' },
              h('div', { className: 'et-xs et-muted' }, '本机虚拟 IP'),
              h('div', { className: 'et-stat-val et-mono' }, localNode?.ipv4 || s.assignedIpv4 || 'DHCP'),
            ),
            h('div', { className: 'et-stat' },
              h('div', { className: 'et-xs et-muted' }, '在线成员节点'),
              h('div', { className: 'et-stat-val et-mono' }, String(peers.length)),
            ),
            h('div', { className: 'et-stat' },
              h('div', { className: 'et-xs et-muted' }, 'P2P 打洞直连'),
              h('div', { className: 'et-stat-val et-mono' }, `${directCount} / ${peers.length}`),
            ),
          ),

          h('div', { className: 'et-subtabs' },
            h('button', { type: 'button', className: `et-subtab${subtab === 'topo' ? ' is-active' : ''}`, onClick: () => setSubtab('topo') }, `共享内网拓扑 (${peers.length})`),
            h('button', { type: 'button', className: `et-subtab${subtab === 'ports' ? ' is-active' : ''}`, onClick: () => setSubtab('ports') }, `端口用途 (${totalPortItems})`),
            h('button', { type: 'button', className: `et-subtab${subtab === 'prefs' ? ' is-active' : ''}`, onClick: () => setSubtab('prefs') }, '本机接入与子网共享'),
            h('button', { type: 'button', className: `et-subtab${subtab === 'logs' ? ' is-active' : ''}`, onClick: () => setSubtab('logs') }, '本机运行日志'),
          ),

          subtab === 'topo' ? h('div', { className: 'et-stack' },
            h(MeshFlowDiagram, {
              server: s,
              runner: topo.runner ? { ...topo.runner, running: Boolean(r.running) } : r,
              topo,
              livePoll,
              onToggleLive: () => setLivePoll((v) => !v),
            }),
            h('div', { className: 'et-table-wrap et-scroll-table' },
              h('table', { className: 'et-table' },
                h('thead', null,
                  h('tr', null,
                    h('th', null, '成员设备'),
                    h('th', null, '固定 / 虚拟 IP'),
                    h('th', null, '状态 / 链路'),
                    h('th', null, '延迟 (ms)'),
                    h('th', null, 'NAT / 协议'),
                    h('th', null, '收 / 发流量'),
                    h('th', null, '操作'),
                  ),
                ),
                h('tbody', null,
                  !mergedRows.length
                    ? h('tr', null, h('td', { colSpan: 7, className: 'et-center et-muted' }, r.running ? '已加入内网，等待对端节点上线或打洞同步...' : '点击上方「加入共享内网」后即可实时查看所有成员、固定 IP 租约与 P2P 直连状态'))
                    : mergedRows.map((row) => {
                        const p = row.peer;
                        const l = row.lease;
                        const fwdCount = fwdCountByIp.get(row.ipv4) || 0;
                        return h('tr', { key: row.key },
                          h('td', null,
                            h('div', { className: 'et-row' },
                              h('span', { className: 'et-strong' }, row.hostname),
                              row.isLocal ? h('span', { className: 'et-badge et-badge-info' }, '本机') : null,
                              l?.pinned ? h('span', { className: 'et-badge et-badge-ok' }, '固定') : null,
                              fwdCount > 0 ? h('span', { className: 'et-badge et-badge-subtle' }, `已转发 ${fwdCount}`) : null,
                            ),
                            l ? h('div', { className: 'et-xs et-muted et-mono' }, `${l.username || ''} · ${String(l.deviceId || '').slice(0, 8)}`) : null,
                          ),
                          h('td', null,
                            h('div', { className: 'et-row' },
                              h('span', { className: 'et-mono' }, row.ipv4),
                              row.ipv4 && row.ipv4 !== '-'
                                ? h('button', { type: 'button', className: 'et-btn et-btn-ghost et-btn-xs', onClick: () => copyText(row.ipv4) }, '复制')
                                : null,
                            ),
                          ),
                          h('td', null,
                            row.online
                              ? h('span', { className: `et-badge ${p?.isDirectP2p ? 'et-badge-ok' : 'et-badge-warn'}` }, p?.cost || '在线')
                              : h('span', { className: 'et-badge et-badge-subtle' }, '离线租约'),
                          ),
                          h('td', { className: 'et-mono' }, row.online ? (p?.latencyMs || '-') : '-'),
                          h('td', { className: 'et-xs et-muted et-mono' }, row.online ? `${p?.natType || '-'} · ${p?.tunnelProto || '-'}` : formatLocalLastSeen(l?.lastSeenAt)),
                          h('td', { className: 'et-mono et-xs' }, row.online ? `${p?.rxBytes || '0'} / ${p?.txBytes || '0'}` : '-'),
                          h('td', null,
                            h('div', { className: 'et-actions' },
                              l ? h('button', { type: 'button', className: 'et-btn et-btn-xs', onClick: () => openEditIpModal(l, row.isLocal, networkCidr) }, '修改 IP') : null,
                              (!row.isLocal && row.ipv4 && row.ipv4 !== '-')
                                ? h('button', { type: 'button', className: 'et-btn et-btn-xs', onClick: () => openForwardModal(row.hostname, row.ipv4) }, fwdCount > 0 ? '+ 转发' : '转发')
                                : null,
                              (l && !row.online)
                                ? h('button', { type: 'button', className: 'et-btn et-btn-danger et-btn-xs', onClick: () => releaseLease(l) }, '释放 IP')
                                : null,
                            ),
                          ),
                        );
                      }),
                ),
              ),
            ),

            h('div', { className: 'et-subcard et-stack' },
              h('div', { className: 'et-row et-between' },
                h('div', null,
                  h('div', { className: 'et-row' },
                    h('span', { className: 'et-strong' }, '本机持久化端口转发（RustDesk / RDP / SSH 直连入口）'),
                    h('span', { className: `et-badge ${s.localAutoRestoreForwards !== false ? 'et-badge-ok' : 'et-badge-warn'}` },
                      s.localAutoRestoreForwards !== false
                        ? `已开启 · ${(s.localPortForwards || []).length} 条`
                        : `已暂停 · ${(s.localPortForwards || []).length} 条`),
                  ),
                  h('div', { className: 'et-xs et-muted' }, '默认开启，重启 etdeck 自动恢复；展开展示完整 4 要素（本地监听地址 / 本地端口 / 目标虚拟 IP / 目标服务端口）。'),
                ),
                h(Switch, {
                  checked: s.localAutoRestoreForwards !== false,
                  onChange: toggleAutoRestoreForwards,
                  label: '开关持久化端口转发',
                }),
              ),
              h('div', { className: 'et-table-wrap et-scroll-table' },
                h('table', { className: 'et-table' },
                  h('thead', null,
                    h('tr', null,
                      h('th', null, '用途 / 备注'),
                      h('th', null, '本地监听地址'),
                      h('th', null, '本地监听端口'),
                      h('th', null, '目标虚拟 IP'),
                      h('th', null, '目标服务端口'),
                      h('th', null, '状态'),
                      h('th', null, '操作'),
                    ),
                  ),
                  h('tbody', null,
                    !(s.localPortForwards || []).length
                      ? h('tr', null, h('td', { colSpan: 7, className: 'et-center et-muted et-xs' }, '暂无持久化端口转发。点击上方任意节点的「转发」按钮即可一键生成（例如 127.0.0.1:22118 → 10.144.144.10:21118 给 RustDesk 直连）。'))
                      : (s.localPortForwards || []).map((f, idx) => {
                          const bind = splitHostPort(f.bindAddr);
                          const dst = splitHostPort(f.dstAddr);
                          const enabled = s.localAutoRestoreForwards !== false;
                          const localEntry = `${bind.host}:${bind.port}`;
                          const bindHint = bind.host === '0.0.0.0' ? '局域网可达' : '仅本机';
                          const inferred = inferEasyTierForwardPurpose(f, peerNameByIp);
                          const customComment = String(f.comment || '').trim();
                          return h('tr', { key: `fwd-${idx}-${f.bindAddr}-${f.dstAddr}` },
                            h('td', null,
                              h('div', { className: 'et-row' },
                                h('span', { className: 'et-strong' }, customComment || inferred.summary),
                                h('span', { className: 'et-badge et-badge-subtle et-mono' }, String(f.proto || 'tcp').toUpperCase()),
                              ),
                              customComment
                                ? h('div', { className: 'et-row et-xs et-muted' },
                                    h('span', { className: 'et-badge et-badge-info' }, inferred.service),
                                    inferred.hostName ? h('span', null, inferred.hostName) : null,
                                  )
                                : null,
                            ),
                            h('td', null,
                              h('div', { className: 'et-row' },
                                h('span', { className: 'et-mono' }, bind.host),
                                h('span', { className: 'et-xs et-muted' }, bindHint),
                              ),
                            ),
                            h('td', { className: 'et-mono et-strong' }, `:${bind.port}`),
                            h('td', { className: 'et-mono' }, dst.host),
                            h('td', { className: 'et-mono' }, `:${dst.port}`),
                            h('td', null,
                              enabled
                                ? h('span', { className: `et-badge ${r.running ? 'et-badge-ok' : 'et-badge-info'}` }, r.running ? '生效中' : '待入网生效')
                                : h('span', { className: 'et-badge et-badge-warn' }, '已暂停'),
                            ),
                            h('td', null,
                              h('div', { className: 'et-actions' },
                                h('button', { type: 'button', className: 'et-btn et-btn-ghost et-btn-xs', onClick: () => copyText(localEntry) }, `复制 ${localEntry}`),
                                h('button', {
                                  type: 'button',
                                  className: 'et-btn et-btn-ghost et-btn-xs',
                                  onClick: () => setNoteModal({
                                    mode: 'forward',
                                    fwdIdx: idx,
                                    title: `编辑转发端口 :${bind.port} → ${f.dstAddr} 用途备注`,
                                    autoPurpose: inferred.summary,
                                    value: f.comment || '',
                                  }),
                                }, '编辑用途'),
                                h('button', { type: 'button', className: 'et-btn et-btn-danger et-btn-xs', onClick: () => removeForwardRule(idx) }, '删除'),
                              ),
                            ),
                          );
                        }),
                  ),
                ),
              ),
            ),
          ) : null,

          subtab === 'ports' ? h('div', { className: 'et-stack' },
            h('div', { className: 'et-subcard et-stack' },
              h('div', { className: 'et-row et-between' },
                h('div', null,
                  h('div', { className: 'et-strong' }, 'EasyTier 服务端与本机基础端口用途'),
                  h('div', { className: 'et-xs et-muted' }, '清晰区分远端公网监听口、Hub 控制面、远端 RPC 及本机回环入口，避免与 FRP 等服务端口冲突。'),
                ),
                h('span', { className: 'et-badge et-badge-subtle et-mono' }, `${infraPorts.length} 个基础端口`),
              ),
              h('div', { className: 'et-table-wrap et-scroll-table' },
                h('table', { className: 'et-table' },
                  h('thead', null,
                    h('tr', null,
                      h('th', null, '归属'),
                      h('th', null, '协议 / 地址'),
                      h('th', null, '端口用途'),
                      h('th', null, '状态'),
                      h('th', null, '操作'),
                    ),
                  ),
                  h('tbody', null,
                    infraPorts.map((ip) => h('tr', { key: ip.key },
                      h('td', null, h('span', { className: `et-badge ${ip.scopeBadge}` }, ip.scopeLabel)),
                      h('td', null,
                        h('div', { className: 'et-row' },
                          h('span', { className: 'et-badge et-badge-subtle et-mono' }, ip.proto),
                          h('span', { className: 'et-mono et-strong' }, ip.addr),
                        ),
                      ),
                      h('td', null,
                        h('div', { className: 'et-xs' }, ip.purpose),
                        ip.isCustom ? h('span', { className: 'et-badge et-badge-info' }, '自定义备注') : null,
                      ),
                      h('td', null, h('span', { className: `et-badge ${ip.stateBadge}` }, ip.stateText)),
                      h('td', null,
                        h('div', { className: 'et-actions' },
                          h('button', { type: 'button', className: 'et-btn et-btn-ghost et-btn-xs', onClick: () => copyText(ip.copyValue) }, '复制地址'),
                          h('button', {
                            type: 'button',
                            className: 'et-btn et-btn-ghost et-btn-xs',
                            onClick: () => setNoteModal({
                              mode: 'infra',
                              key: ip.key,
                              title: `编辑基础端口 ${ip.addr} 用途`,
                              autoPurpose: ip.defaultPurpose,
                              value: ip.customNote,
                            }),
                          }, '编辑用途'),
                        ),
                      ),
                    )),
                  ),
                ),
              ),
            ),

            h('div', { className: 'et-subcard et-stack' },
              h('div', { className: 'et-row et-between' },
                h('div', null,
                  h('div', { className: 'et-strong' }, '本机业务端口转发用途（No-TUN 映射清单）'),
                  h('div', { className: 'et-xs et-muted' }, '自动根据目标服务端口与对端主机名识别用途，点击「编辑用途」可直接修改持久化备注。'),
                ),
                h('span', { className: `et-badge ${s.localAutoRestoreForwards !== false ? 'et-badge-ok' : 'et-badge-warn'}` },
                  `${(s.localPortForwards || []).length} 条转发 · ${s.localAutoRestoreForwards !== false ? '自动恢复开' : '已暂停'}`),
              ),
              h('div', { className: 'et-table-wrap et-scroll-table' },
                h('table', { className: 'et-table' },
                  h('thead', null,
                    h('tr', null,
                      h('th', null, '本地入口'),
                      h('th', null, '目标节点 / 端口'),
                      h('th', null, '端口用途与备注'),
                      h('th', null, '状态'),
                      h('th', null, '操作'),
                    ),
                  ),
                  h('tbody', null,
                    !(s.localPortForwards || []).length
                      ? h('tr', null, h('td', { colSpan: 5, className: 'et-center et-muted et-xs' }, '暂无本机业务端口转发，可在「共享内网拓扑」点击节点右侧「转发」快速添加。'))
                      : (s.localPortForwards || []).map((f, idx) => {
                          const bind = splitHostPort(f.bindAddr);
                          const dst = splitHostPort(f.dstAddr);
                          const enabled = s.localAutoRestoreForwards !== false;
                          const localEntry = `${bind.host}:${bind.port}`;
                          const inferred = inferEasyTierForwardPurpose(f, peerNameByIp);
                          const customComment = String(f.comment || '').trim();
                          return h('tr', { key: `pview-${idx}-${f.bindAddr}-${f.dstAddr}` },
                            h('td', null,
                              h('div', { className: 'et-row' },
                                h('span', { className: 'et-badge et-badge-subtle et-mono' }, String(f.proto || 'tcp').toUpperCase()),
                                h('span', { className: 'et-mono et-strong' }, localEntry),
                              ),
                            ),
                            h('td', null,
                              h('div', { className: 'et-mono et-xs' }, f.dstAddr),
                              inferred.hostName ? h('div', { className: 'et-xs et-muted' }, inferred.hostName) : null,
                            ),
                            h('td', null,
                              h('div', { className: 'et-row' },
                                h('span', { className: 'et-xs et-strong' }, customComment || inferred.summary),
                                h('span', { className: 'et-badge et-badge-info' }, inferred.service),
                              ),
                            ),
                            h('td', null,
                              enabled
                                ? h('span', { className: `et-badge ${r.running ? 'et-badge-ok' : 'et-badge-info'}` }, r.running ? '生效中' : '待入网生效')
                                : h('span', { className: 'et-badge et-badge-warn' }, '已暂停'),
                            ),
                            h('td', null,
                              h('div', { className: 'et-actions' },
                                h('button', { type: 'button', className: 'et-btn et-btn-ghost et-btn-xs', onClick: () => copyText(localEntry) }, '复制入口'),
                                h('button', {
                                  type: 'button',
                                  className: 'et-btn et-btn-ghost et-btn-xs',
                                  onClick: () => setNoteModal({
                                    mode: 'forward',
                                    fwdIdx: idx,
                                    title: `编辑转发端口 :${bind.port} → ${f.dstAddr} 用途备注`,
                                    autoPurpose: inferred.summary,
                                    value: f.comment || '',
                                  }),
                                }, '编辑用途'),
                                h('button', { type: 'button', className: 'et-btn et-btn-danger et-btn-xs', onClick: () => removeForwardRule(idx) }, '删除'),
                              ),
                            ),
                          );
                        }),
                  ),
                ),
              ),
            ),
          ) : null,

          subtab === 'prefs' ? h('form', { className: 'et-stack', onSubmit: savePrefs },
            h('div', { className: 'et-subcard et-row et-between' },
              h('div', null,
                h('div', { className: 'et-strong' }, '无 TUN 免管理员权限模式 (No-TUN)'),
                h('div', { className: 'et-xs et-muted' }, '开启后不创建虚拟网卡，避免与系统代理 TUN 路由冲突且免 root 权限；搭配下方 SOCKS5 代理或端口转发访问整个内网。'),
              ),
              h(Switch, { checked: noTun, onChange: setNoTun, label: '切换无 TUN 模式' }),
            ),
            h('div', { className: 'et-subcard et-row et-between' },
              h('div', null,
                h('div', { className: 'et-strong' }, '绕过本机 TUN 代理（物理网卡直出）'),
                h('div', { className: 'et-xs et-muted' }, '自动识别主路由表中的物理出口网卡并绑定源 IP 转发 TCP/UDP；本机无论开关系统 TUN 代理均不受影响，并可恢复 UDP 直连。'),
              ),
              h(Switch, { checked: bypassHostTun, onChange: setBypassHostTun, label: '切换绕过本机 TUN 代理' }),
            ),
            h('div', { className: 'et-field' },
              h('label', { className: 'et-label' }, '本机内网 SOCKS5 代理入口（No-TUN 推荐，如 127.0.0.1:10880 或 10880，留空关闭）'),
              h('input', {
                className: 'et-input et-mono',
                placeholder: '127.0.0.1:10880（开启后可用 SOCKS5 或代理分流访问整个虚拟内网）',
                value: socks5Proxy,
                onChange: (e) => setSocks5Proxy(e.target.value),
              }),
            ),
            h('div', { className: 'et-field' },
              h('label', { className: 'et-label' }, '向外共享本机所在局域网子网 CIDR（逗号分隔，如 192.168.1.0/24）'),
              h('input', { className: 'et-input et-mono', placeholder: '留空仅共享本机虚拟 IP', value: proxyCidrs, onChange: (e) => setProxyCidrs(e.target.value) }),
            ),
            h('div', { className: 'et-field' },
              h('label', { className: 'et-label' }, '本地端口转发规则（每行一条：proto,bindAddr,dstAddr,comment）'),
              h('textarea', { className: 'et-textarea et-mono', rows: 3, placeholder: 'tcp,127.0.0.1:13389,10.144.0.10:3389,win-rdp', value: portForwards, onChange: (e) => setPortForwards(e.target.value) }),
            ),
            h('div', { className: 'et-actions' },
              h('button', { type: 'submit', className: 'et-btn et-btn-primary' }, '保存本机接入偏好'),
            ),
          ) : null,

          subtab === 'logs' ? h(Terminal, {
            title: `easytier-core · ${s.networkName || s.host}`,
            content: (topo.logs || []).join('\n') || '本地 EasyTier 实例尚未输出日志。',
            tall: true,
          }) : null,
        ),

        pwModal ? h(Modal, {
          title: `修改独立账号密码 (${s.username})`,
          subtitle: '修改成功后会吊销旧会话，需要使用新密码重新登录。',
          onClose: () => setPwModal(false),
          footer: [
            h('button', { key: 'c', type: 'button', className: 'et-btn', onClick: () => setPwModal(false) }, '取消'),
            h('button', { key: 's', type: 'submit', form: 'dshEtdeckChpwForm', className: 'et-btn et-btn-primary' }, '确认修改'),
          ],
        },
          h('form', { id: 'dshEtdeckChpwForm', onSubmit: changePassword },
            h('div', { className: 'et-field' },
              h('label', { className: 'et-label' }, '当前密码'),
              h('input', { className: 'et-input', type: 'password', required: true, value: oldPw, onChange: (e) => setOldPw(e.target.value) }),
            ),
            h('div', { className: 'et-field' },
              h('label', { className: 'et-label' }, '新密码（至少 6 位）'),
              h('input', { className: 'et-input', type: 'password', required: true, minLength: 6, value: newPw, onChange: (e) => setNewPw(e.target.value) }),
            ),
          ),
        ) : null,

        ipModal ? h(Modal, {
          title: `修改固定 IP · ${ipModal.hostname}`,
          subtitle: `当前固定 IP: ${ipModal.currentIp}（网段 ${networkCidr}，保留位与已占用 IP 将被后端拦截）`,
          onClose: () => setIpModal(null),
          footer: [
            h('button', { key: 'c', type: 'button', className: 'et-btn', onClick: () => setIpModal(null) }, '取消'),
            h('button', { key: 's', type: 'submit', form: 'dshEtdeckEditIpForm', className: 'et-btn et-btn-primary', disabled: ipBusy }, ipBusy ? '校验保存中...' : '保存固定 IP'),
          ],
        },
          h('form', { id: 'dshEtdeckEditIpForm', className: 'et-stack', onSubmit: submitEditIp },
            h('div', { className: 'et-field' },
              h('label', { className: 'et-label' }, ipModal.mask === 24 ? `固定虚拟 IP（填主机号 2-${ipModal.maxHost} 或完整 IPv4）` : `固定虚拟 IP（网段 ${ipModal.cidr}，请填完整 IPv4）`),
              ipModal.mask === 24
                ? h('div', { className: 'et-row' },
                    h('span', { className: 'et-mono et-strong' }, `${ipModal.prefix}.`),
                    h('input', {
                      className: 'et-input et-mono',
                      type: 'text',
                      required: true,
                      value: ipModal.hostOctet,
                      onChange: (e) => setIpModal({ ...ipModal, hostOctet: e.target.value }),
                    }),
                  )
                : h('input', {
                    className: 'et-input et-mono',
                    type: 'text',
                    required: true,
                    placeholder: '例如 10.144.1.20',
                    value: ipModal.hostOctet,
                    onChange: (e) => setIpModal({ ...ipModal, hostOctet: e.target.value }),
                  }),
              h('div', { className: 'et-xs et-muted' }, ipModal.isLocal
                ? '本机保存后将自动重写配置并平滑热重载 easytier-core。'
                : '远端设备将在下一次 30 秒心跳同步时自动切换，也可在远端手动点重新加入立即生效。'),
            ),
          ),
        ) : null,

        fwdModal ? h(Modal, {
          title: `添加持久化端口转发 · ${fwdModal.hostname}`,
          subtitle: `目标固定 IP: ${fwdModal.targetIp}（规则将持久化保存，重启 etdeck 自动恢复）`,
          onClose: () => setFwdModal(null),
          footer: [
            h('button', { key: 'c', type: 'button', className: 'et-btn', onClick: () => setFwdModal(null) }, '取消'),
            h('button', { key: 's', type: 'submit', form: 'dshEtdeckFwdForm', className: 'et-btn et-btn-primary', disabled: fwdBusy }, fwdBusy ? '保存中...' : '保存并生效'),
          ],
        },
          h('form', { id: 'dshEtdeckFwdForm', className: 'et-stack', onSubmit: submitForward },
            h('div', { className: 'et-actions' },
              h('button', { type: 'button', className: 'et-btn et-btn-xs', onClick: () => setFwdModal({ ...fwdModal, proto: 'tcp', localPort: nextFreeLocalPort(22118), remotePort: '21118', comment: `rustdesk-${fwdModal.hostname}` }) }, 'RustDesk (22118→21118)'),
              h('button', { type: 'button', className: 'et-btn et-btn-xs', onClick: () => setFwdModal({ ...fwdModal, proto: 'tcp', localPort: nextFreeLocalPort(13389), remotePort: '3389', comment: `rdp-${fwdModal.hostname}` }) }, 'RDP (13389→3389)'),
              h('button', { type: 'button', className: 'et-btn et-btn-xs', onClick: () => setFwdModal({ ...fwdModal, proto: 'tcp', localPort: nextFreeLocalPort(10022), remotePort: '22', comment: `ssh-${fwdModal.hostname}` }) }, 'SSH (10022→22)'),
            ),
            h('div', { className: 'et-subcard et-xs et-mono' },
              `映射预览: ${String(fwdModal.proto || 'tcp').toUpperCase()}  ${fwdModal.bindHost || '127.0.0.1'}:${fwdModal.localPort || '?'}  →  ${fwdModal.targetIp}:${fwdModal.remotePort || '?'}`,
            ),
            h('div', { className: 'et-grid-2' },
              h('div', { className: 'et-field' },
                h('label', { className: 'et-label' }, '协议'),
                h('select', { className: 'et-select', value: fwdModal.proto, onChange: (e) => setFwdModal({ ...fwdModal, proto: e.target.value }) },
                  h('option', { value: 'tcp' }, 'TCP'),
                  h('option', { value: 'udp' }, 'UDP'),
                ),
              ),
              h('div', { className: 'et-field' },
                h('label', { className: 'et-label' }, '本地监听地址'),
                h('select', { className: 'et-select', value: fwdModal.bindHost, onChange: (e) => setFwdModal({ ...fwdModal, bindHost: e.target.value }) },
                  h('option', { value: '127.0.0.1' }, '127.0.0.1（仅本机）'),
                  h('option', { value: '0.0.0.0' }, '0.0.0.0（局域网可达）'),
                ),
              ),
            ),
            h('div', { className: 'et-grid-2' },
              h('div', { className: 'et-field' },
                h('label', { className: 'et-label' }, '本地端口'),
                h('input', { className: 'et-input et-mono', type: 'number', min: 1, max: 65535, required: true, value: fwdModal.localPort, onChange: (e) => setFwdModal({ ...fwdModal, localPort: e.target.value }) }),
              ),
              h('div', { className: 'et-field' },
                h('label', { className: 'et-label' }, `目标端口 (${fwdModal.targetIp})`),
                h('input', { className: 'et-input et-mono', type: 'number', min: 1, max: 65535, required: true, value: fwdModal.remotePort, onChange: (e) => setFwdModal({ ...fwdModal, remotePort: e.target.value }) }),
              ),
            ),
            h('div', { className: 'et-field' },
              h('label', { className: 'et-label' }, '备注'),
              h('input', { className: 'et-input', value: fwdModal.comment, onChange: (e) => setFwdModal({ ...fwdModal, comment: e.target.value }) }),
            ),
            h('div', { className: 'et-subcard et-row et-between' },
              h('div', null,
                h('div', { className: 'et-strong' }, '本服务器全局持久化转发开关（重启 etdeck 自动恢复）'),
                h('div', { className: 'et-xs et-muted' }, '控制当前服务器下所有端口转发规则的生效与自动恢复；关闭将暂停该服务器全部转发规则。'),
              ),
              h(Switch, { checked: fwdModal.persistAutoRestore !== false, onChange: (v) => setFwdModal({ ...fwdModal, persistAutoRestore: v }), label: '切换服务器持久化端口转发' }),
            ),
          ),
        ) : null,

        noteModal ? h(Modal, {
          title: noteModal.title || '编辑端口用途',
          subtitle: noteModal.autoPurpose ? `自动识别：${noteModal.autoPurpose}` : '保存后将持久化记录端口用途',
          onClose: () => { if (!noteBusy) setNoteModal(null); },
          footer: [
            noteModal.mode === 'infra' && noteModal.value
              ? h('button', { key: 'rst', type: 'button', className: 'et-btn et-btn-ghost', disabled: noteBusy, onClick: () => submitNoteModal(null, true) }, '恢复默认')
              : null,
            h('button', { key: 'c', type: 'button', className: 'et-btn', disabled: noteBusy, onClick: () => setNoteModal(null) }, '取消'),
            h('button', { key: 's', type: 'submit', form: 'dshEtdeckPortNoteForm', className: 'et-btn et-btn-primary', disabled: noteBusy }, noteBusy ? '保存中...' : '保存用途'),
          ],
        },
          h('form', { id: 'dshEtdeckPortNoteForm', className: 'et-stack', onSubmit: (e) => submitNoteModal(e, false) },
            h('div', { className: 'et-field' },
              h('label', { className: 'et-label' }, noteModal.mode === 'infra' ? '自定义端口用途说明（留空恢复默认）' : '转发备注 / 用途说明'),
              h('input', {
                className: 'et-input',
                maxLength: 240,
                placeholder: noteModal.autoPurpose || '例如：RedmiBook SSH 直连',
                value: noteModal.value,
                onChange: (e) => setNoteModal((prev) => (prev ? { ...prev, value: e.target.value } : null)),
              }),
            ),
          ),
        ) : null,
      );
    }

    // ---------- Tab 2: SSH Remote Deployment ----------
    function DeployTab({ authHub, onRefreshAuth }) {
      const [sshProfileId, setSshProfileId] = useState('');
      const [adminAccountProfileId, setAdminAccountProfileId] = useState('');
      const [form, setForm] = useState({
        host: '', sshPort: '22', sshUser: 'root', sshPassword: '', sudoPassword: '',
        sshKey: '', sshKeyPass: '', hubPort: '18500', relayPort: '11010', wsPort: '11011',
        networkName: '', networkCidr: '10.144.0.0/24', serverIpv4: '10.144.0.1/24',
        adminUser: '', adminPass: '', force: false,
      });
      const [busy, setBusy] = useState('');
      const [output, setOutput] = useState('准备就绪：建议先点击「只读探查环境」，确认端口与系统环境无冲突后再部署。');

      const selectedAuthSsh = authHub?.unlocked
        ? (authHub.sshHosts || []).find((s) => s.id === sshProfileId) || null
        : null;
      const selectedAdminAccount = authHub?.unlocked
        ? (authHub.accounts || []).find((a) => a.id === adminAccountProfileId) || null
        : null;

      const setField = (k) => (v) => setForm((f) => ({ ...f, [k]: v }));
      const payload = () => ({
        ...(selectedAuthSsh
          ? {
              sshProfileId: selectedAuthSsh.id,
              sudoPassword: form.sudoPassword,
            }
          : {
              host: form.host,
              sshPort: Number(form.sshPort || 22),
              sshUser: form.sshUser,
              sshPassword: form.sshPassword,
              sudoPassword: form.sudoPassword,
              sshKey: form.sshKey,
              sshKeyPass: form.sshKeyPass,
              useLocalAgent: !form.sshPassword && !String(form.sshKey || '').trim(),
            }),
        hubPort: Number(form.hubPort || 18500),
        relayPort: Number(form.relayPort || 11010),
        wsPort: Number(form.wsPort || 11011),
        networkName: form.networkName,
        networkCidr: form.networkCidr,
        serverIpv4: form.serverIpv4,
        ...(selectedAdminAccount
          ? { adminAccountProfileId: selectedAdminAccount.id }
          : { adminUser: form.adminUser, adminPass: form.adminPass }),
        force: form.force,
      });

      const doScan = async () => {
        setBusy('scan');
        setOutput('正在通过 SSH 只读探查目标 Linux 服务器...');
        try {
          const res = await apiFetch(`${API}/deploy/scan`, { method: 'POST', body: payload() });
          setOutput(JSON.stringify(res, null, 2));
          showToast(res.readyToDeploy ? '探查通过，可以部署' : '发现冲突，请查看终端输出', res.readyToDeploy ? 'ok' : 'err');
        } catch (err) {
          setOutput(`探查失败: ${err.message}`);
          showToast(err.message, 'err');
        } finally { setBusy(''); }
      };

      const doDeploy = async (e) => {
        e.preventDefault();
        setBusy('deploy');
        setOutput('正在通过 SSH 部署 easytier-server + easytier-hub（直接推送插件内置二进制，无需下载），请稍候...');
        try {
          const res = await apiFetch(`${API}/deploy/server`, { method: 'POST', body: payload() });
          const logLines = (res.deploy?.logs || []).join('\n');
          setOutput(`${logLines}\n\n${JSON.stringify(res.deploy, null, 2)}`);
          if (res.server) shared.selectedId = res.server.id;
          showToast('SSH 远程部署完成！');
          await refreshAll();
        } catch (err) {
          setOutput(`部署失败: ${err.message}`);
          showToast(err.message, 'err');
        } finally { setBusy(''); }
      };

      const doUninstall = async () => {
        const targetLabel = selectedAuthSsh ? `${selectedAuthSsh.name} (${selectedAuthSsh.host})` : form.host;
        if (!targetLabel) return showToast('请先选择凭据中心 SSH 主机或填写目标服务器地址', 'err');
        if (!confirm(`确定通过 SSH 卸载 ${targetLabel} 上的 EasyTier 服务端与 Hub？`)) return;
        setBusy('uninstall');
        setOutput('正在通过 SSH 卸载远端服务...');
        try {
          const res = await apiFetch(`${API}/deploy/uninstall`, { method: 'POST', body: payload() });
          setOutput(res.message || '卸载完成');
          showToast('远端已卸载回收');
        } catch (err) {
          setOutput(`卸载失败: ${err.message}`);
          showToast(err.message, 'err');
        } finally { setBusy(''); }
      };

      return h('div', { className: 'et-stack' },
        h('div', { className: 'et-card' },
          h('div', { className: 'et-card-head' },
            h('div', null,
              h('div', { className: 'et-strong' }, 'SSH 远程部署 EasyTier 服务端 + 独立控制面 Hub'),
              h('div', { className: 'et-xs et-muted' }, '直接推送插件内置的 easytier-core / easytier-cli / etdeck（无需联网下载），自动部署 easytier-server.service 与 easytier-hub.service，并支持顺带经 SSH 注册首个管理员。'),
            ),
          ),
          h('form', { className: 'et-stack', onSubmit: doDeploy },
            h(AuthHubSshPicker, {
              authHub,
              value: sshProfileId,
              onChange: setSshProfileId,
              onRefresh: onRefreshAuth,
            }),
            !selectedAuthSsh ? h('div', { className: 'et-grid-3' },
              h('div', { className: 'et-field' },
                h('label', { className: 'et-label' }, '服务器地址 (Host / IP)'),
                h('input', { className: 'et-input et-mono', required: true, placeholder: '1.2.3.4', value: form.host, onChange: (e) => setField('host')(e.target.value) }),
              ),
              h('div', { className: 'et-field' },
                h('label', { className: 'et-label' }, 'SSH 端口'),
                h('input', { className: 'et-input et-mono', type: 'number', value: form.sshPort, onChange: (e) => setField('sshPort')(e.target.value) }),
              ),
              h('div', { className: 'et-field' },
                h('label', { className: 'et-label' }, 'SSH 用户名'),
                h('input', { className: 'et-input', value: form.sshUser, onChange: (e) => setField('sshUser')(e.target.value) }),
              ),
            ) : null,
            !selectedAuthSsh ? h('div', { className: 'et-grid-2' },
              h('div', { className: 'et-field' },
                h('label', { className: 'et-label' }, 'SSH 密码（私钥登录可留空）'),
                h('input', { className: 'et-input', type: 'password', value: form.sshPassword, onChange: (e) => setField('sshPassword')(e.target.value) }),
              ),
              h('div', { className: 'et-field' },
                h('label', { className: 'et-label' }, 'sudo 密码（非 root 且需要时填写）'),
                h('input', { className: 'et-input', type: 'password', placeholder: '默认复用 SSH 密码', value: form.sudoPassword, onChange: (e) => setField('sudoPassword')(e.target.value) }),
              ),
            ) : h('div', { className: 'et-field' },
              h('label', { className: 'et-label' }, 'sudo 密码覆盖（可选，留空沿用凭据中心）'),
              h('input', { className: 'et-input', type: 'password', placeholder: '留空沿用凭据中心配置', value: form.sudoPassword, onChange: (e) => setField('sudoPassword')(e.target.value) }),
            ),
            !selectedAuthSsh ? h(SshKeyPicker, {
              value: form.sshKey,
              passphrase: form.sshKeyPass,
              onChangeKey: setField('sshKey'),
              onChangePass: setField('sshKeyPass'),
            }) : null,
            h('div', { className: 'et-grid-3' },
              h('div', { className: 'et-field' },
                h('label', { className: 'et-label' }, 'Hub HTTPS 端口'),
                h('input', { className: 'et-input et-mono', type: 'number', value: form.hubPort, onChange: (e) => setField('hubPort')(e.target.value) }),
              ),
              h('div', { className: 'et-field' },
                h('label', { className: 'et-label' }, 'EasyTier TCP/UDP 端口'),
                h('input', { className: 'et-input et-mono', type: 'number', value: form.relayPort, onChange: (e) => setField('relayPort')(e.target.value) }),
              ),
              h('div', { className: 'et-field' },
                h('label', { className: 'et-label' }, 'EasyTier WS 端口'),
                h('input', { className: 'et-input et-mono', type: 'number', value: form.wsPort, onChange: (e) => setField('wsPort')(e.target.value) }),
              ),
            ),
            h('div', { className: 'et-grid-3' },
              h('div', { className: 'et-field' },
                h('label', { className: 'et-label' }, '共享内网名称（留空自动生成）'),
                h('input', { className: 'et-input et-mono', placeholder: 'wgq_mesh_team', value: form.networkName, onChange: (e) => setField('networkName')(e.target.value) }),
              ),
              h('div', { className: 'et-field' },
                h('label', { className: 'et-label' }, '虚拟内网 CIDR'),
                h('input', { className: 'et-input et-mono', value: form.networkCidr, onChange: (e) => setField('networkCidr')(e.target.value) }),
              ),
              h('div', { className: 'et-field' },
                h('label', { className: 'et-label' }, '服务端网关虚拟 IP'),
                h('input', { className: 'et-input et-mono', value: form.serverIpv4, onChange: (e) => setField('serverIpv4')(e.target.value) }),
              ),
            ),
            h(AuthHubAccountPicker, {
              authHub,
              value: adminAccountProfileId,
              onChange: setAdminAccountProfileId,
              onRefresh: onRefreshAuth,
              title: '初始管理员账号：可选从凭据中心安全注入（经本次 SSH 通道注册）',
              manualLabel: '手动填写初始管理员账密（或留空稍后注册）',
            }),
            !selectedAdminAccount ? h('div', { className: 'et-grid-2' },
              h('div', { className: 'et-field' },
                h('label', { className: 'et-label' }, '初始管理员账号（经本次 SSH 通道注册）'),
                h('input', { className: 'et-input', placeholder: '例如 admin', value: form.adminUser, onChange: (e) => setField('adminUser')(e.target.value) }),
              ),
              h('div', { className: 'et-field' },
                h('label', { className: 'et-label' }, '初始管理员密码（至少 6 位）'),
                h('input', { className: 'et-input', type: 'password', value: form.adminPass, onChange: (e) => setField('adminPass')(e.target.value) }),
              ),
            ) : null,
            h('div', { className: 'et-subcard et-row et-between' },
              h('div', null,
                h('div', { className: 'et-strong' }, '强制覆盖已有部署'),
                h('div', { className: 'et-xs et-muted' }, '默认遇到已有部署会拒绝修改，仅在确认重装时开启。'),
              ),
              h(Switch, { checked: form.force, onChange: setField('force'), label: '强制覆盖部署' }),
            ),
            h('div', { className: 'et-actions' },
              h('button', { type: 'button', className: 'et-btn', disabled: Boolean(busy), onClick: doScan }, busy === 'scan' ? '探查中...' : '只读探查环境'),
              h('button', { type: 'submit', className: 'et-btn et-btn-primary', disabled: Boolean(busy) }, busy === 'deploy' ? '部署中...' : '开始 SSH 部署'),
              h('button', { type: 'button', className: 'et-btn et-btn-danger', disabled: Boolean(busy), onClick: doUninstall }, busy === 'uninstall' ? '卸载中...' : 'SSH 卸载回收'),
            ),
          ),
        ),
        h(Terminal, { title: 'ssh-deploy', content: output, tall: true }),
      );
    }

    // ---------- Tab 3: SSH-Only Admin Registration ----------
    function RegisterAdminTab({ authHub, onRefreshAuth }) {
      const [sshProfileId, setSshProfileId] = useState('');
      const [accountProfileId, setAccountProfileId] = useState('');
      const [form, setForm] = useState({
        host: '', sshPort: '22', sshUser: 'root', sshPassword: '', sudoPassword: '',
        sshKey: '', sshKeyPass: '', username: '', password: '', role: 'admin',
      });
      const [busy, setBusy] = useState(false);
      const [output, setOutput] = useState('等待 SSH 管理员注册操作...');
      const setField = (k) => (v) => setForm((f) => ({ ...f, [k]: v }));

      const selectedAuthSsh = authHub?.unlocked
        ? (authHub.sshHosts || []).find((s) => s.id === sshProfileId) || null
        : null;
      const selectedAccount = authHub?.unlocked
        ? (authHub.accounts || []).find((a) => a.id === accountProfileId) || null
        : null;

      const submit = async (e) => {
        e.preventDefault();
        setBusy(true);
        setOutput('正在通过 SSH 通道在远端注册管理员账号...');
        try {
          const body = {
            ...(selectedAuthSsh
              ? {
                  sshProfileId: selectedAuthSsh.id,
                  sudoPassword: form.sudoPassword,
                }
              : {
                  host: form.host,
                  sshPort: Number(form.sshPort || 22),
                  sshUser: form.sshUser,
                  sshPassword: form.sshPassword,
                  sudoPassword: form.sudoPassword,
                  sshKey: form.sshKey,
                  sshKeyPass: form.sshKeyPass,
                  useLocalAgent: !form.sshPassword && !String(form.sshKey || '').trim(),
                }),
            ...(selectedAccount
              ? { accountProfileId: selectedAccount.id }
              : { username: form.username, password: form.password }),
            role: form.role,
            autoLogin: true,
          };
          const res = await apiFetch(`${API}/deploy/register-admin`, {
            method: 'POST',
            body,
          });
          setOutput(JSON.stringify(res, null, 2));
          if (res.server) shared.selectedId = res.server.id;
          const loginNote = res.server
            ? '并已自动登录'
            : (res.register?.autoLoginError ? `（自动登录失败: ${res.register.autoLoginError}）` : '（请手动登录）');
          showToast(`已通过 SSH 注册 ${res.register.user.role} 账号 ${res.register.user.username} ${loginNote}`);
          await refreshAll();
        } catch (err) {
          setOutput(`注册失败: ${err.message}`);
          showToast(err.message, 'err');
        } finally {
          setBusy(false);
        }
      };

      return h('div', { className: 'et-stack' },
        h('div', { className: 'et-card' },
          h('div', { className: 'et-alert et-alert-warn' },
            h('strong', null, '安全边界：'),
            '管理员账号 (admin) 仅允许通过目标服务器 SSH 连接注册。远程 Hub HTTPS 接口刻意屏蔽了管理员注册与提权接口，密码仅经标准输入传递。',
          ),
          h('form', { className: 'et-stack', onSubmit: submit },
            h(AuthHubSshPicker, {
              authHub,
              value: sshProfileId,
              onChange: setSshProfileId,
              onRefresh: onRefreshAuth,
            }),
            !selectedAuthSsh ? h('div', { className: 'et-grid-3' },
              h('div', { className: 'et-field' },
                h('label', { className: 'et-label' }, '远程服务器地址'),
                h('input', { className: 'et-input et-mono', required: true, placeholder: '1.2.3.4', value: form.host, onChange: (e) => setField('host')(e.target.value) }),
              ),
              h('div', { className: 'et-field' },
                h('label', { className: 'et-label' }, 'SSH 端口'),
                h('input', { className: 'et-input et-mono', type: 'number', value: form.sshPort, onChange: (e) => setField('sshPort')(e.target.value) }),
              ),
              h('div', { className: 'et-field' },
                h('label', { className: 'et-label' }, 'SSH 用户名'),
                h('input', { className: 'et-input', value: form.sshUser, onChange: (e) => setField('sshUser')(e.target.value) }),
              ),
            ) : null,
            !selectedAuthSsh ? h('div', { className: 'et-grid-2' },
              h('div', { className: 'et-field' },
                h('label', { className: 'et-label' }, 'SSH 密码'),
                h('input', { className: 'et-input', type: 'password', value: form.sshPassword, onChange: (e) => setField('sshPassword')(e.target.value) }),
              ),
              h('div', { className: 'et-field' },
                h('label', { className: 'et-label' }, 'sudo 密码（非 root 需要时）'),
                h('input', { className: 'et-input', type: 'password', value: form.sudoPassword, onChange: (e) => setField('sudoPassword')(e.target.value) }),
              ),
            ) : h('div', { className: 'et-field' },
              h('label', { className: 'et-label' }, 'sudo 密码覆盖（可选，留空沿用凭据中心）'),
              h('input', { className: 'et-input', type: 'password', placeholder: '留空沿用凭据中心配置', value: form.sudoPassword, onChange: (e) => setField('sudoPassword')(e.target.value) }),
            ),
            !selectedAuthSsh ? h(SshKeyPicker, {
              value: form.sshKey,
              passphrase: form.sshKeyPass,
              onChangeKey: setField('sshKey'),
              onChangePass: setField('sshKeyPass'),
            }) : null,
            h(AuthHubAccountPicker, {
              authHub,
              value: accountProfileId,
              onChange: setAccountProfileId,
              onRefresh: onRefreshAuth,
              title: '要注册的账号密码：可选从凭据中心安全注入',
              manualLabel: '手动输入要注册的用户名与密码',
            }),
            h('div', { className: selectedAccount ? 'et-field' : 'et-grid-3' },
              !selectedAccount ? h('div', { className: 'et-field' },
                h('label', { className: 'et-label' }, '新账号用户名'),
                h('input', { className: 'et-input', required: true, placeholder: 'opsadmin', value: form.username, onChange: (e) => setField('username')(e.target.value) }),
              ) : null,
              !selectedAccount ? h('div', { className: 'et-field' },
                h('label', { className: 'et-label' }, '新账号密码（至少 6 位）'),
                h('input', { className: 'et-input', type: 'password', required: true, minLength: 6, value: form.password, onChange: (e) => setField('password')(e.target.value) }),
              ) : null,
              h('div', { className: 'et-field' },
                h('label', { className: 'et-label' }, '角色'),
                h('select', { className: 'et-select', value: form.role, onChange: (e) => setField('role')(e.target.value) },
                  h('option', { value: 'admin' }, '管理员 (admin · 可配置服务器)'),
                  h('option', { value: 'user' }, '普通成员 (user · 共享内网)'),
                ),
              ),
            ),
            h('div', { className: 'et-actions' },
              h('button', { type: 'submit', className: 'et-btn et-btn-primary', disabled: busy }, busy ? 'SSH 注册中...' : '通过 SSH 注册并自动登录'),
            ),
          ),
        ),
        h(Terminal, { title: 'ssh-register-admin', content: output }),
      );
    }

    // ---------- Tab 4: Admin Server Configuration & Member Management ----------
    function AdminTab({ items, selectedId, onJumpRegAdmin }) {
      const [subtab, setSubtab] = useState('config');
      const [cfg, setCfg] = useState(null);
      const [svcState, setSvcState] = useState('');
      const [users, setUsers] = useState([]);
      const [rawToml, setRawToml] = useState('');
      const [srvLogs, setSrvLogs] = useState('点击「刷新日志」加载远端 easytier-server 日志。');
      const [memberForm, setMemberForm] = useState({ username: '', password: '', assignedIpv4: '', note: '' });
      const [busy, setBusy] = useState(false);

      const active = items.find((x) => x.server.id === selectedId) || items[0] || null;
      const isAdmin = Boolean(active && active.server.loggedIn && active.server.role === 'admin');
      const sid = active?.server.id || '';
      const adminReqRef = useRef(0);

      const loadAdmin = useCallback(async () => {
        setCfg(null);
        setUsers([]);
        setRawToml('');
        setSvcState('');
        setSrvLogs('点击「刷新日志」加载远端 easytier-server 日志。');
        if (!isAdmin || !sid) return;
        const reqId = ++adminReqRef.current;
        const encSid = encodeURIComponent(sid);
        try {
          const [cfgRes, usersRes, rawRes] = await Promise.all([
            apiFetch(`${API}/servers/${encSid}/admin/mesh-config`),
            apiFetch(`${API}/servers/${encSid}/admin/users`),
            apiFetch(`${API}/servers/${encSid}/admin/raw-config`),
          ]);
          if (adminReqRef.current !== reqId) return;
          const c = cfgRes.config || {};
          setSvcState(cfgRes.serviceState || 'unknown');
          setCfg({
            ...c,
            listenersText: (c.listeners || []).join(','),
            serverProxyCidrsText: (c.serverProxyCidrs || []).join(','),
          });
          setUsers(usersRes.users || []);
          setRawToml(rawRes.content || '');
        } catch (err) {
          if (adminReqRef.current !== reqId) return;
          showToast(err.message, 'err');
        }
      }, [isAdmin, sid]);

      useEffect(() => { loadAdmin(); }, [loadAdmin]);

      if (!isAdmin) {
        return h('div', { className: 'et-card et-center' },
          h('div', { className: 'et-strong' }, '需要管理员账号 (admin) 权限'),
          h('p', { className: 'et-muted et-xs' }, '请先在「共享内网」选中以管理员角色登录的服务器，或前往「SSH 注册管理员」通过 SSH 注册管理员账号。'),
          h('button', { type: 'button', className: 'et-btn et-btn-primary', onClick: onJumpRegAdmin }, '前往 SSH 注册管理员'),
        );
      }

      const encSid = encodeURIComponent(sid);

      const saveConfig = async (e) => {
        e.preventDefault();
        if (!cfg) return;
        setBusy(true);
        try {
          await apiFetch(`${API}/servers/${encSid}/admin/mesh-config`, {
            method: 'PUT',
            body: {
              publicHost: cfg.publicHost,
              networkName: cfg.networkName,
              networkCidr: cfg.networkCidr,
              serverIpv4: cfg.serverIpv4,
              listeners: String(cfg.listenersText || '').split(',').map((s) => s.trim()).filter(Boolean),
              relayNetworkWhitelist: cfg.relayNetworkWhitelist,
              serverProxyCidrs: String(cfg.serverProxyCidrsText || '').split(',').map((s) => s.trim()).filter(Boolean),
              allowMemberSubnetProxy: Boolean(cfg.allowMemberSubnetProxy),
              enableKcpProxy: Boolean(cfg.enableKcpProxy),
              enableQuicProxy: Boolean(cfg.enableQuicProxy),
              serverNoTun: Boolean(cfg.serverNoTun),
              defaultClientNoTun: Boolean(cfg.defaultClientNoTun),
              restart: true,
            },
          });
          showToast('服务器配置已保存并重启 EasyTier 生效');
          await loadAdmin();
          await refreshAll();
        } catch (err) {
          showToast(err.message, 'err');
        } finally { setBusy(false); }
      };

      const rotateSecret = async () => {
        if (!confirm('确定轮换共享内网密钥？在线有效成员将自动同步重连，被停用账号将被立即踢出。')) return;
        try {
          await apiFetch(`${API}/servers/${encSid}/admin/rotate-secret`, { method: 'POST' });
          showToast('共享内网密钥已轮换');
          await loadAdmin();
        } catch (err) { showToast(err.message, 'err'); }
      };

      const serviceAction = async (action) => {
        try {
          const res = await apiFetch(`${API}/servers/${encSid}/admin/service/${encodeURIComponent(action)}`, { method: 'POST' });
          setSvcState(res.serviceState || action);
          showToast(`远端 easytier-server 已执行 ${action}`);
        } catch (err) { showToast(err.message, 'err'); }
      };

      const createMember = async (e) => {
        e.preventDefault();
        try {
          await apiFetch(`${API}/servers/${encSid}/admin/users`, {
            method: 'POST',
            body: { ...memberForm, role: 'user' },
          });
          setMemberForm({ username: '', password: '', assignedIpv4: '', note: '' });
          showToast('成员账号创建成功，对方可凭独立账密登录共享整个内网');
          await loadAdmin();
        } catch (err) { showToast(err.message, 'err'); }
      };

      const toggleMember = async (u) => {
        const nextDisabled = !u.disabled;
        try {
          const res = await apiFetch(`${API}/servers/${encSid}/admin/users/${encodeURIComponent(u.id)}`, {
            method: 'PUT',
            body: { disabled: nextDisabled, rotateSecretOnDisable: true },
          });
          if (res?.rotateError) {
            showToast(`成员状态已更新，但密钥轮换失败: ${res.rotateError}`, 'err');
          } else {
            showToast(nextDisabled ? '已停用成员并自动轮换内网密钥' : '已重新启用成员');
          }
          await loadAdmin();
        } catch (err) { showToast(err.message, 'err'); }
      };

      const deleteMember = async (u) => {
        if (!confirm(`确定删除账号 ${u.username}？删除后将自动轮换共享内网密钥。`)) return;
        try {
          const res = await apiFetch(`${API}/servers/${encSid}/admin/users/${encodeURIComponent(u.id)}?rotate=true`, { method: 'DELETE' });
          if (res?.rotateError) {
            showToast(`账号已删除，但密钥轮换失败: ${res.rotateError}`, 'err');
          } else {
            showToast('已删除账号并轮换内网密钥');
          }
          await loadAdmin();
        } catch (err) { showToast(err.message, 'err'); }
      };

      const loadLogs = async () => {
        const reqId = adminReqRef.current;
        try {
          const res = await apiFetch(`${API}/servers/${encSid}/admin/logs?lines=160`);
          if (adminReqRef.current !== reqId) return;
          setSrvLogs(res.logs || '暂无日志');
        } catch (err) { showToast(err.message, 'err'); }
      };

      const saveRawToml = async () => {
        try {
          await apiFetch(`${API}/servers/${encSid}/admin/raw-config`, {
            method: 'PUT',
            body: { content: rawToml, restart: true },
          });
          showToast('原始 TOML 已保存并重启');
          await loadAdmin();
        } catch (err) { showToast(err.message, 'err'); }
      };

      return h('div', { className: 'et-card et-detail-panel' },
        h('div', { className: 'et-detail-banner' },
          h('div', { className: 'et-toolbar' },
            h('div', null,
              h('div', { className: 'et-row' },
                h('span', { className: `et-dot ${svcState === 'active' ? 'is-ok is-pulse' : 'is-warn'}` }),
                h('span', { className: 'et-strong' }, `管理员控制台 · ${active.server.name || active.server.host}`),
                h('span', { className: 'et-badge et-badge-subtle' }, `服务状态: ${svcState || '-'}`),
              ),
              h('div', { className: 'et-xs et-muted et-mono' }, `配置版本 rev=${cfg?.configRevision || '-'} · 共享网名 ${cfg?.networkName || '-'}`),
            ),
            h('div', { className: 'et-actions' },
              h('button', { type: 'button', className: 'et-btn et-btn-xs', onClick: rotateSecret }, '轮换共享密钥'),
              h('button', { type: 'button', className: 'et-btn et-btn-xs', onClick: () => serviceAction('restart') }, '重启服务端'),
              h('button', { type: 'button', className: 'et-btn et-btn-ghost et-btn-xs', onClick: loadAdmin }, '刷新'),
            ),
          ),
        ),

        h('div', { className: 'et-subtabs' },
          h('button', { type: 'button', className: `et-subtab${subtab === 'config' ? ' is-active' : ''}`, onClick: () => setSubtab('config') }, '服务器配置'),
          h('button', { type: 'button', className: `et-subtab${subtab === 'members' ? ' is-active' : ''}`, onClick: () => setSubtab('members') }, `成员账号 (${users.length})`),
          h('button', { type: 'button', className: `et-subtab${subtab === 'raw' ? ' is-active' : ''}`, onClick: () => { setSubtab('raw'); loadLogs(); } }, '原始 TOML 与日志'),
        ),

        subtab === 'config' && cfg ? h('form', { className: 'et-stack', onSubmit: saveConfig },
          h('div', { className: 'et-grid-2' },
            h('div', { className: 'et-field' },
              h('label', { className: 'et-label' }, '公网地址 (PublicHost)'),
              h('input', { className: 'et-input et-mono', required: true, value: cfg.publicHost || '', onChange: (e) => setCfg({ ...cfg, publicHost: e.target.value }) }),
            ),
            h('div', { className: 'et-field' },
              h('label', { className: 'et-label' }, '共享内网名称 (NetworkName)'),
              h('input', { className: 'et-input et-mono', required: true, value: cfg.networkName || '', onChange: (e) => setCfg({ ...cfg, networkName: e.target.value }) }),
            ),
            h('div', { className: 'et-field' },
              h('label', { className: 'et-label' }, '虚拟内网 CIDR'),
              h('input', { className: 'et-input et-mono', required: true, value: cfg.networkCidr || '', onChange: (e) => setCfg({ ...cfg, networkCidr: e.target.value }) }),
            ),
            h('div', { className: 'et-field' },
              h('label', { className: 'et-label' }, '服务端网关虚拟 IP'),
              h('input', { className: 'et-input et-mono', required: true, value: cfg.serverIpv4 || '', onChange: (e) => setCfg({ ...cfg, serverIpv4: e.target.value }) }),
            ),
          ),
          h('div', { className: 'et-field' },
            h('label', { className: 'et-label' }, '监听协议与端口（逗号分隔，建议保留 UDP + TCP + WS）'),
            h('input', { className: 'et-input et-mono', value: cfg.listenersText || '', onChange: (e) => setCfg({ ...cfg, listenersText: e.target.value }) }),
            h('div', { className: 'et-xs et-muted' }, (() => {
              const items = parseEasyTierListeners(String(cfg.listenersText || '').split(',').map((x) => x.trim()).filter(Boolean));
              const hubPort = Number(active?.server?.hubPort || 18500);
              const parts = items.map((it) => `:${it.port} (${it.protos.join('/')} 组网与中继)`);
              parts.push(`:${hubPort} (HTTPS Hub 控制面)`);
              return `当前服务端占用端口：${parts.join(' · ')} — 请确保云安全组放行且不与 FRP 允许端口池重叠。`;
            })()),
          ),
          h('div', { className: 'et-grid-2' },
            h('div', { className: 'et-field' },
              h('label', { className: 'et-label' }, '中转网络白名单（防白嫖）'),
              h('input', { className: 'et-input et-mono', value: cfg.relayNetworkWhitelist || '', onChange: (e) => setCfg({ ...cfg, relayNetworkWhitelist: e.target.value }) }),
            ),
            h('div', { className: 'et-field' },
              h('label', { className: 'et-label' }, '服务端对外共享子网 CIDR（逗号分隔）'),
              h('input', { className: 'et-input et-mono', placeholder: '可选，例如 10.0.0.0/24', value: cfg.serverProxyCidrsText || '', onChange: (e) => setCfg({ ...cfg, serverProxyCidrsText: e.target.value }) }),
            ),
          ),
          h('div', { className: 'et-grid-2' },
            h('div', { className: 'et-subcard et-row et-between' },
              h('span', { className: 'et-xs' }, '允许成员共享本地子网'),
              h(Switch, { checked: cfg.allowMemberSubnetProxy, onChange: (v) => setCfg({ ...cfg, allowMemberSubnetProxy: v }) }),
            ),
            h('div', { className: 'et-subcard et-row et-between' },
              h('span', { className: 'et-xs' }, '启用 KCP 弱网加速'),
              h(Switch, { checked: cfg.enableKcpProxy, onChange: (v) => setCfg({ ...cfg, enableKcpProxy: v }) }),
            ),
            h('div', { className: 'et-subcard et-row et-between' },
              h('span', { className: 'et-xs' }, '启用 QUIC 代理加速'),
              h(Switch, { checked: cfg.enableQuicProxy, onChange: (v) => setCfg({ ...cfg, enableQuicProxy: v }) }),
            ),
            h('div', { className: 'et-subcard et-row et-between' },
              h('span', { className: 'et-xs' }, '服务端无 TUN 纯中继模式'),
              h(Switch, { checked: cfg.serverNoTun, onChange: (v) => setCfg({ ...cfg, serverNoTun: v }) }),
            ),
            h('div', { className: 'et-subcard et-row et-between' },
              h('span', { className: 'et-xs' }, '新成员客户端默认无 TUN 模式 (No-TUN)'),
              h(Switch, { checked: cfg.defaultClientNoTun, onChange: (v) => setCfg({ ...cfg, defaultClientNoTun: v }) }),
            ),
          ),
          h('div', { className: 'et-actions' },
            h('button', { type: 'submit', className: 'et-btn et-btn-primary', disabled: busy }, busy ? '保存重启中...' : '保存配置并重启 EasyTier'),
          ),
        ) : null,

        subtab === 'members' ? h('div', { className: 'et-stack' },
          h('div', { className: 'et-alert et-alert-ok' }, '在此创建的成员账号均为普通成员 (user)，登录后即可共享整个 EasyTier 内网；新增管理员仍严格限制在「SSH 注册管理员」。'),
          h('form', { className: 'et-subcard et-stack', onSubmit: createMember },
            h('div', { className: 'et-grid-2' },
              h('div', { className: 'et-field' },
                h('label', { className: 'et-label' }, '成员用户名'),
                h('input', { className: 'et-input', required: true, placeholder: '例如 alice', value: memberForm.username, onChange: (e) => setMemberForm({ ...memberForm, username: e.target.value }) }),
              ),
              h('div', { className: 'et-field' },
                h('label', { className: 'et-label' }, '初始密码（至少 6 位）'),
                h('input', { className: 'et-input', type: 'password', required: true, minLength: 6, value: memberForm.password, onChange: (e) => setMemberForm({ ...memberForm, password: e.target.value }) }),
              ),
              h('div', { className: 'et-field' },
                h('label', { className: 'et-label' }, '固定虚拟 IP（留空 DHCP）'),
                h('input', { className: 'et-input et-mono', placeholder: '10.144.0.10/24', value: memberForm.assignedIpv4, onChange: (e) => setMemberForm({ ...memberForm, assignedIpv4: e.target.value }) }),
              ),
              h('div', { className: 'et-field' },
                h('label', { className: 'et-label' }, '备注'),
                h('input', { className: 'et-input', placeholder: '研发电脑 / 手机端', value: memberForm.note, onChange: (e) => setMemberForm({ ...memberForm, note: e.target.value }) }),
              ),
            ),
            h('div', { className: 'et-actions' },
              h('button', { type: 'submit', className: 'et-btn et-btn-primary' }, '创建内网共享成员'),
            ),
          ),
          h('div', { className: 'et-table-wrap et-scroll-table' },
            h('table', { className: 'et-table' },
              h('thead', null,
                h('tr', null,
                  h('th', null, '账号'),
                  h('th', null, '角色'),
                  h('th', null, '分配 IP'),
                  h('th', null, '来源'),
                  h('th', null, '状态'),
                  h('th', null, '操作'),
                ),
              ),
              h('tbody', null,
                users.map((u) => h('tr', { key: u.id },
                  h('td', null, h('div', { className: 'et-strong' }, u.username), u.note ? h('div', { className: 'et-xs et-muted' }, u.note) : null),
                  h('td', null, h('span', { className: `et-badge ${u.role === 'admin' ? 'et-badge-warn' : 'et-badge-info'}` }, u.role)),
                  h('td', { className: 'et-mono' }, u.assignedIpv4 || 'DHCP'),
                  h('td', { className: 'et-xs et-muted' }, u.createdVia || '-'),
                  h('td', null, h('span', { className: `et-badge ${u.disabled ? 'et-badge-subtle' : 'et-badge-ok'}` }, u.disabled ? '已停用' : '正常')),
                  h('td', { className: 'et-actions' },
                    h('button', { type: 'button', className: 'et-btn et-btn-xs', onClick: () => toggleMember(u) }, u.disabled ? '启用' : '停用'),
                    h('button', { type: 'button', className: 'et-btn et-btn-danger et-btn-xs', onClick: () => deleteMember(u) }, '删除'),
                  ),
                )),
              ),
            ),
          ),
        ) : null,

        subtab === 'raw' ? h('div', { className: 'et-grid-2' },
          h('div', { className: 'et-stack' },
            h('div', { className: 'et-row et-between' },
              h('span', { className: 'et-label' }, 'easytier-server.toml'),
              h('button', { type: 'button', className: 'et-btn et-btn-primary et-btn-xs', onClick: saveRawToml }, '保存并重启'),
            ),
            h('textarea', { className: 'et-textarea et-mono', rows: 14, value: rawToml, onChange: (e) => setRawToml(e.target.value) }),
          ),
          h(Terminal, {
            title: 'journalctl -u easytier-server',
            content: srvLogs,
            tall: true,
            actions: h('button', { type: 'button', className: 'et-btn et-btn-ghost et-btn-xs', onClick: loadLogs }, '刷新'),
          }),
        ) : null,
      );
    }

    function formatBytesSize(bytes) {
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

    async function copyToClipboard(val, label) {
      const clean = String(val || '').trim();
      if (!clean) return;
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
        showToast(label ? `已复制 ${label}` : `已复制 ${clean}`);
      } catch {
        showToast(`请手动复制: ${clean}`, 'err');
      }
    }

    // ---------- Tab 5: Client Downloads (Android APK + Desktop Bundles) ----------
    function DownloadsTab({ downloads, activeItem }) {
      const [busy, setBusy] = useState(false);
      const [shaLoading, setShaLoading] = useState(false);
      const [repoInput, setRepoInput] = useState(downloads?.repo || 'wuguoqiang0820/wgq-easytier');
      const [tagInput, setTagInput] = useState(downloads?.tag || 'latest');
      const [mirrorInput, setMirrorInput] = useState(downloads?.mirrorUrl || '');
      const [dlAndroid, setDlAndroid] = useState(downloads?.config?.downloads?.android || '');
      const [dlLinux, setDlLinux] = useState(downloads?.config?.downloads?.linux || '');
      const [dlWindows, setDlWindows] = useState(downloads?.config?.downloads?.windows || '');
      const [dlMacos, setDlMacos] = useState(downloads?.config?.downloads?.macos || '');

      const syncFromCatalog = useCallback((cat) => {
        if (!cat) return;
        setRepoInput(cat.repo || 'wuguoqiang0820/wgq-easytier');
        setTagInput(cat.tag || 'latest');
        setMirrorInput(cat.mirrorUrl || '');
        setDlAndroid(cat.config?.downloads?.android || '');
        setDlLinux(cat.config?.downloads?.linux || '');
        setDlWindows(cat.config?.downloads?.windows || '');
        setDlMacos(cat.config?.downloads?.macos || '');
      }, []);

      const refreshDownloads = useCallback(async (includeSha = false) => {
        if (includeSha) setShaLoading(true);
        try {
          const cat = await apiFetch(`${BASE}/downloads${includeSha ? '?sha256=1' : ''}`);
          shared.downloads = cat;
          syncFromCatalog(cat);
          emit();
          if (includeSha) showToast('已完成本机安装包 SHA-256 校验计算');
        } catch (err) {
          showToast(`获取下载目录失败: ${err.message}`, 'err');
        } finally {
          if (includeSha) setShaLoading(false);
        }
      }, [syncFromCatalog]);

      const customDlKey = JSON.stringify(downloads?.config?.downloads || {});
      useEffect(() => {
        if (!downloads) {
          refreshDownloads(false);
        } else {
          syncFromCatalog(downloads);
        }
      }, [downloads?.repo, downloads?.tag, downloads?.mirrorUrl, customDlKey]);

      const saveConfig = async (e) => {
        e.preventDefault();
        setBusy(true);
        try {
          const cat = await apiFetch(`${BASE}/downloads/config`, {
            method: 'PUT',
            body: {
              releaseRepo: repoInput.trim(),
              releaseTag: tagInput.trim() || 'latest',
              mirrorUrl: mirrorInput.trim(),
              downloads: {
                android: dlAndroid.trim(),
                linux: dlLinux.trim(),
                windows: dlWindows.trim(),
                macos: dlMacos.trim(),
              },
            },
          });
          shared.downloads = cat;
          syncFromCatalog(cat);
          emit();
          showToast('下载源与镜像地址配置已保存');
        } catch (err) {
          showToast(err.message, 'err');
        } finally {
          setBusy(false);
        }
      };

      const items = downloads?.items || [];
      const activeServer = activeItem?.server || null;
      const androidUri = buildAndroidConnectUri(activeServer);

      return h('div', { className: 'et-stack' },
        androidUri ? h('div', { className: 'et-card et-stack' },
          h('div', { className: 'et-toolbar' },
            h('div', null,
              h('div', { className: 'et-row' },
                h('span', { className: 'et-strong' }, `Android 手机快捷接入配置码 · ${activeServer.name || activeServer.host}`),
                h('span', { className: 'et-badge et-badge-ok' }, '不含密码与内网密钥'),
              ),
              h('div', { className: 'et-xs et-muted' }, '仅包含远程服务器地址、Hub 端口与自签 TLS 指纹 (TOFU)；复制到 ETDeck Android 端「导入配置码」即可免手输，登录后由 Hub 自动签发固定虚拟 IP。'),
            ),
            h('button', {
              type: 'button',
              className: 'et-btn et-btn-primary et-btn-xs',
              onClick: () => copyToClipboard(androidUri, 'Android 接入配置码'),
            }, '复制配置码'),
          ),
          h('div', { className: 'et-dl-url' }, androidUri),
        ) : null,

        h('div', { className: 'et-grid-2' },
          items.length === 0
            ? h('div', { className: 'et-card et-center et-muted' }, '正在加载跨平台客户端下载列表…')
            : items.map((item) => h('div', {
                key: item.id,
                className: `et-dl-card${item.id === 'android' ? ' is-featured' : ''}`,
              },
                h('div', { className: 'et-toolbar' },
                  h('span', { className: 'et-strong' }, item.name),
                  h('span', { className: 'et-badge et-badge-info' }, `v${item.version}`),
                ),
                h('div', { className: 'et-row' },
                  h('span', { className: 'et-badge et-badge-subtle et-mono' }, item.arch),
                  item.localAvailable
                    ? h('span', { className: 'et-badge et-badge-ok' }, `本机已有包 ${formatBytesSize(item.localSize)}`)
                    : h('span', { className: 'et-badge et-badge-warn' }, '云端 Release'),
                ),
                h('div', { className: 'et-xs et-muted' }, item.installHint),
                h('div', { className: 'et-dl-url' }, item.downloadUrl),
                item.sha256 ? h('div', { className: 'et-dl-sha' }, `SHA-256: ${item.sha256}`) : null,
                h('div', { className: 'et-actions' },
                  h('a', {
                    href: item.downloadUrl,
                    target: '_blank',
                    rel: 'noopener noreferrer',
                    className: `et-btn ${item.localAvailable ? '' : 'et-btn-primary '}et-btn-xs`,
                  }, '下载安装包'),
                  item.localAvailable ? h('a', {
                    href: item.localUrl,
                    download: item.filename,
                    className: 'et-btn et-btn-primary et-btn-xs',
                  }, '本机直下') : null,
                  h('button', {
                    type: 'button',
                    className: 'et-btn et-btn-xs',
                    onClick: () => copyToClipboard(item.downloadUrl, `${item.name} 下载链接`),
                  }, '复制链接'),
                  item.localAvailable && item.sha256 ? h('button', {
                    type: 'button',
                    className: 'et-btn et-btn-xs',
                    onClick: () => copyToClipboard(item.sha256, `${item.filename} SHA-256`),
                  }, '复制校验和') : null,
                ),
              )),
        ),

        h('div', { className: 'et-card et-stack' },
          h('div', { className: 'et-toolbar' },
            h('div', null,
              h('div', { className: 'et-strong' }, '下载源与镜像地址配置'),
              h('div', { className: 'et-xs et-muted' }, '默认指向 GitHub Releases 公开直链；手机若在同一局域网且已登录 DSH 浏览器，可直接点击「本机直下」安装刚构建的 APK，也可在此覆写内网/CDN 镜像直链。'),
            ),
            h('div', { className: 'et-actions' },
              h('button', {
                type: 'button',
                className: 'et-btn et-btn-xs',
                disabled: shaLoading,
                onClick: () => refreshDownloads(true),
              }, shaLoading ? '计算中…' : '计算本机 SHA-256'),
              downloads?.releasesPage ? h('a', {
                href: downloads.releasesPage,
                target: '_blank',
                rel: 'noopener noreferrer',
                className: 'et-btn et-btn-xs',
              }, '查看 GitHub Releases') : null,
            ),
          ),
          h('form', { className: 'et-stack', onSubmit: saveConfig },
            h('div', { className: 'et-grid-2' },
              h('div', { className: 'et-field' },
                h('label', { className: 'et-label' }, 'GitHub 仓库 (owner/repo)'),
                h('input', { className: 'et-input et-mono', value: repoInput, onChange: (e) => setRepoInput(e.target.value), placeholder: 'wuguoqiang0820/wgq-easytier' }),
              ),
              h('div', { className: 'et-field' },
                h('label', { className: 'et-label' }, 'Release Tag（默认 latest）'),
                h('input', { className: 'et-input et-mono', value: tagInput, onChange: (e) => setTagInput(e.target.value), placeholder: 'latest 或 v0.1.0' }),
              ),
              h('div', { className: 'et-field' },
                h('label', { className: 'et-label' }, 'GitHub HTTPS 加速镜像前缀（可选）'),
                h('input', { className: 'et-input et-mono', value: mirrorInput, onChange: (e) => setMirrorInput(e.target.value), placeholder: 'https://gh-proxy.com/' }),
              ),
              h('div', { className: 'et-field' },
                h('label', { className: 'et-label' }, 'Android APK 自定义直链（留空走 Release）'),
                h('input', { className: 'et-input et-mono', value: dlAndroid, onChange: (e) => setDlAndroid(e.target.value), placeholder: 'https://.../etdeck-android-arm64.apk' }),
              ),
              h('div', { className: 'et-field' },
                h('label', { className: 'et-label' }, 'Linux 离线包自定义直链（留空走 Release）'),
                h('input', { className: 'et-input et-mono', value: dlLinux, onChange: (e) => setDlLinux(e.target.value), placeholder: 'https://.../etdeck-bundle-linux-amd64.tar.gz' }),
              ),
              h('div', { className: 'et-field' },
                h('label', { className: 'et-label' }, 'Windows 离线包自定义直链（留空走 Release）'),
                h('input', { className: 'et-input et-mono', value: dlWindows, onChange: (e) => setDlWindows(e.target.value), placeholder: 'https://.../etdeck-bundle-windows-amd64.zip' }),
              ),
              h('div', { className: 'et-field' },
                h('label', { className: 'et-label' }, 'macOS 离线包自定义直链（留空走 Release）'),
                h('input', { className: 'et-input et-mono', value: dlMacos, onChange: (e) => setDlMacos(e.target.value), placeholder: 'https://.../etdeck-bundle-darwin-arm64.tar.gz' }),
              ),
            ),
            h('div', { className: 'et-actions' },
              h('button', { type: 'submit', className: 'et-btn et-btn-primary', disabled: busy }, busy ? '保存中…' : '保存下载源设置'),
            ),
          ),
        ),
      );
    }

    // ---------- Main DSH Plugin Bundle Console ----------
    function EtdeckBundleConsole() {
      ensureCSS();
      const store = useStore();
      const [tab, setTab] = useState('mesh');
      const [loginOpen, setLoginOpen] = useState(false);
      const [svcBusy, setSvcBusy] = useState(false);
      const [mirrorInput, setMirrorInput] = useState('');

      useEffect(() => {
        refreshAll();
      }, []);

      const startLocalService = async (installSystemd = false) => {
        setSvcBusy(true);
        try {
          const endpoint = installSystemd ? `${BASE}/service/install-systemd` : `${BASE}/service/start`;
          const res = await apiFetch(endpoint, { method: 'POST', body: { mirror: mirrorInput.trim() } });
          const b = res?.bootstrap;
          if (b) {
            const how = b.method === 'build' ? '本地源码编译' : `Release ${b.version}`;
            showToast(`内核安装完成 (${how}) 并已启动`);
          } else {
            showToast(installSystemd ? '已安装并启动本机 systemd 常驻服务' : '本机独立 etdeck 服务已启动');
          }
          await refreshAll();
        } catch (err) {
          showToast(err.message, 'err');
        } finally {
          setSvcBusy(false);
        }
      };

      const bootstrapLocalService = async ({ mode = 'auto', installSystemd = false } = {}) => {
        setSvcBusy(true);
        try {
          const res = await apiFetch(`${BASE}/service/bootstrap`, {
            method: 'POST',
            body: { mode, installSystemd, startAfter: true, mirror: mirrorInput.trim() },
          });
          const b = res?.bootstrap;
          const how = b?.method === 'build' ? '本地 Go 编译' : `GitHub Release ${b?.version || ''}`.trim();
          showToast(`etdeck 内核安装完成 (${how}) 并已启动`);
          await refreshAll();
        } catch (err) {
          showToast(err.message, 'err');
        } finally {
          setSvcBusy(false);
        }
      };

      const meta = store.meta;
      const ready = Boolean(meta && meta.ready);
      const runningCount = store.items.filter((x) => x.runner && x.runner.running).length;
      const activeItem = store.items.find((x) => x.server.id === store.selectedId) || store.items[0] || null;
      const activeTopo = activeItem ? (store.topoMap[activeItem.server.id] || {}) : {};
      const peerList = (activeTopo.local?.peers?.length ? activeTopo.local.peers : activeTopo.remote?.topology?.peers) || [];
      const p2pCount = peerList.filter((p) => p.isDirectP2p).length;

      return h('div', { className: 'et-root' },
        // 4-Card Operational Overview Hero Strip (@wgq/workbench-ui standard)
        h('div', { className: 'et-hero-grid' },
          h('div', { className: 'et-hero-card' },
            h('div', { className: 'et-hero-top' },
              h('span', { className: 'et-hero-label' }, '本地内核服务'),
              h('span', { className: `et-dot ${ready ? 'is-ok is-pulse' : 'is-err'}` }),
            ),
            h('div', { className: 'et-hero-val' }, ready ? '运行中' : '未启动'),
            h('div', { className: 'et-hero-sub et-mono' }, meta?.targetUrl || '127.0.0.1:18510'),
          ),
          h('div', { className: 'et-hero-card et-hero-clickable', onClick: () => ready && setLoginOpen(true) },
            h('div', { className: 'et-hero-top' },
              h('span', { className: 'et-hero-label' }, '独立登录服务器'),
              h('span', { className: 'et-badge et-badge-info' }, '不复用 DSH'),
            ),
            h('div', { className: 'et-hero-val et-mono' }, String(store.items.length)),
            h('div', { className: 'et-hero-sub' }, activeItem ? `当前: ${activeItem.server.username}@${activeItem.server.host}` : '点击登录远程服务器'),
          ),
          h('div', { className: 'et-hero-card et-hero-clickable', onClick: () => setTab('mesh') },
            h('div', { className: 'et-hero-top' },
              h('span', { className: 'et-hero-label' }, '共享内网隧道'),
              h('span', { className: `et-dot ${runningCount > 0 ? 'is-ok is-pulse' : 'is-subtle'}` }),
            ),
            h('div', { className: 'et-hero-val et-mono' }, runningCount > 0 ? `${runningCount} 在线` : '未加入'),
            h('div', { className: 'et-hero-sub' }, activeItem?.server.networkName || '支持 TUN 全网 / No-TUN 转发'),
          ),
          h('div', { className: 'et-hero-card' },
            h('div', { className: 'et-hero-top' },
              h('span', { className: 'et-hero-label' }, '内网直连拓扑'),
              h('span', { className: 'et-badge et-badge-ok' }, `P2P ${p2pCount}`),
            ),
            h('div', { className: 'et-hero-val et-mono' }, `${peerList.length} 节点`),
            h('div', { className: 'et-hero-sub' }, 'UDP / IPv6 优先打洞直通'),
          ),
        ),

        !ready ? h('div', { className: 'et-stack' },
          h('div', { className: 'et-topbar' },
            h('div', { className: 'et-seg-tabs', role: 'tablist' },
              h('button', { type: 'button', className: `et-seg-tab${tab !== 'downloads' ? ' is-active' : ''}`, onClick: () => setTab('mesh') }, '本机内核服务'),
              h('button', { type: 'button', className: `et-seg-tab${tab === 'downloads' ? ' is-active' : ''}`, onClick: () => setTab('downloads') },
                '客户端下载',
                h('span', { className: 'et-pill' }, 'APK'),
              ),
            ),
          ),
          tab === 'downloads' ? h(DownloadsTab, {
            downloads: store.downloads,
            activeItem,
          }) : h('div', { className: 'et-card' },
            h('div', { className: 'et-alert et-alert-warn' }, meta?.lastError || '本机独立 etdeck 后台服务尚未启动。该服务与 DSH 生命周期完全解耦，DSH 重启不会断开您的 EasyTier 内网。'),
            meta && !meta.binaryExists ? h('div', { className: 'et-stack', style: { marginBottom: '10px' } },
              h('div', { className: 'et-xs et-muted' }, `新机器首次使用将自动从 GitHub Release (${meta.releaseRepo || 'wuguoqiang0820/wgq-easytier'}) 下载 ${meta.expectedBundleAsset || meta.expectedAsset || 'etdeck'} 到 ${meta.managedBinaryPath || '~/.etdeck/bin/etdeck'}；若网络不可达且本机装有 Go，将自动回退本地源码编译。`),
              h('input', {
                className: 'et-input',
                placeholder: '可选 GitHub 加速镜像（留空直连，如 https://gh-proxy.com/）',
                value: mirrorInput,
                onChange: (e) => setMirrorInput(e.target.value),
              }),
            ) : null,
            h('div', { className: 'et-actions' },
              meta && !meta.binaryExists ? [
                h('button', { key: 'boot-start', type: 'button', className: 'et-btn et-btn-primary', disabled: svcBusy, onClick: () => bootstrapLocalService({ mode: 'auto', installSystemd: false }) }, svcBusy ? '正在安装并启动...' : '一键安装内核并后台启动'),
                meta?.systemd?.supported ? h('button', { key: 'boot-sd', type: 'button', className: 'et-btn', disabled: svcBusy, onClick: () => bootstrapLocalService({ mode: 'auto', installSystemd: true }) }, '一键安装并设为 systemd 常驻') : null,
                meta?.canLocalBuild ? h('button', { key: 'boot-go', type: 'button', className: 'et-btn', disabled: svcBusy, onClick: () => bootstrapLocalService({ mode: 'build', installSystemd: false }) }, '本地 Go 编译启动') : null,
              ] : [
                h('button', { key: 'svc-start', type: 'button', className: 'et-btn et-btn-primary', disabled: svcBusy, onClick: () => startLocalService(false) }, svcBusy ? '启动中...' : '后台启动独立服务'),
                meta?.systemd?.supported ? h('button', { key: 'svc-sd', type: 'button', className: 'et-btn', disabled: svcBusy, onClick: () => startLocalService(true) }, '安装为 systemd 常驻服务') : null,
              ],
              h('button', { type: 'button', className: 'et-btn et-btn-ghost', onClick: refreshAll }, '重新检测'),
            ),
          ),
        ) : h('div', { className: 'et-stack' },
          // Segmented Pill Navigation Bar
          h('div', { className: 'et-topbar' },
            h('div', { className: 'et-seg-tabs', role: 'tablist' },
              h('button', { type: 'button', className: `et-seg-tab${tab === 'mesh' ? ' is-active' : ''}`, onClick: () => setTab('mesh') },
                '共享内网',
                h('span', { className: 'et-pill' }, String(store.items.length)),
              ),
              h('button', { type: 'button', className: `et-seg-tab${tab === 'deploy' ? ' is-active' : ''}`, onClick: () => setTab('deploy') }, 'SSH 远程部署'),
              h('button', { type: 'button', className: `et-seg-tab${tab === 'regadmin' ? ' is-active' : ''}`, onClick: () => setTab('regadmin') }, 'SSH 注册管理员'),
              h('button', { type: 'button', className: `et-seg-tab${tab === 'admin' ? ' is-active' : ''}`, onClick: () => setTab('admin') }, '服务器与成员管理'),
              h('button', { type: 'button', className: `et-seg-tab${tab === 'downloads' ? ' is-active' : ''}`, onClick: () => setTab('downloads') },
                '客户端下载',
                h('span', { className: 'et-pill' }, 'APK'),
              ),
            ),
            h('button', { type: 'button', className: 'et-btn et-btn-primary', onClick: () => setLoginOpen(true) }, '+ 独立账号登录'),
          ),

          tab === 'mesh' ? h(MeshTab, {
            items: store.items,
            selectedId: store.selectedId,
            topoMap: store.topoMap,
            meta: store.meta,
            portNotes: store.portNotes,
            onSelect: (id) => { shared.selectedId = id; emit(); },
            onOpenLogin: () => setLoginOpen(true),
          }) : null,
          tab === 'deploy' ? h(DeployTab, {
            authHub: meta?.authHub || null,
            onRefreshAuth: refreshAll,
          }) : null,
          tab === 'regadmin' ? h(RegisterAdminTab, {
            authHub: meta?.authHub || null,
            onRefreshAuth: refreshAll,
          }) : null,
          tab === 'admin' ? h(AdminTab, {
            items: store.items,
            selectedId: store.selectedId,
            onJumpRegAdmin: () => setTab('regadmin'),
          }) : null,
          tab === 'downloads' ? h(DownloadsTab, {
            downloads: store.downloads,
            activeItem,
          }) : null,
        ),

        loginOpen ? h(LoginModal, {
          authHub: meta?.authHub || null,
          onRefreshAuth: refreshAll,
          onClose: () => setLoginOpen(false),
        }) : null,

        store.toast ? h('div', { className: 'et-toast' },
          h('span', { className: `et-dot ${store.toast.kind === 'err' ? 'is-err' : 'is-ok'}` }),
          h('span', null, store.toast.text),
        ) : null,
      );
    }

    // ---------- DSH Plugin Detail Header Badge & Quick Actions ----------
    function isOwnBundleSubject(subject) {
      return Boolean(subject && subject.kind === 'bundle' && subject.pkg && subject.pkg.name === PKG_NAME);
    }

    function EtdeckDetailBadgeInner() {
      ensureCSS();
      const store = useStore();
      useEffect(() => {
        if (!store.meta && !store.loading) refreshAll();
      }, []);
      const ready = Boolean(store.meta && store.meta.ready);
      const runningCount = store.items.filter((x) => x.runner && x.runner.running).length;
      return h('span', { className: `et-badge ${ready ? (runningCount > 0 ? 'et-badge-ok' : 'et-badge-info') : 'et-badge-subtle'}` },
        h('span', { className: `et-dot-sm ${ready ? (runningCount > 0 ? 'is-ok' : 'is-info') : 'is-subtle'}` }),
        ready ? (runningCount > 0 ? `共享内网运行中 (${runningCount})` : '内核在线') : (store.meta ? '内核未启动' : '检测中…'),
      );
    }

    function EtdeckDetailBadge({ subject } = {}) {
      if (!isOwnBundleSubject(subject)) return null;
      return h(EtdeckDetailBadgeInner);
    }

    function EtdeckDetailActionsInner() {
      ensureCSS();
      const store = useStore();
      const ready = Boolean(store.meta && store.meta.ready);
      const safeTargetUrl = ready && typeof store.meta?.targetUrl === 'string' && /^https?:\/\//i.test(store.meta.targetUrl)
        ? store.meta.targetUrl
        : '';
      return h('div', { className: 'et-actions' },
        h('button', { type: 'button', className: 'et-btn et-btn-xs', disabled: store.loading, onClick: refreshAll }, store.loading ? '刷新中…' : '刷新状态'),
        safeTargetUrl
          ? h('a', { className: 'et-btn et-btn-xs', href: safeTargetUrl, target: '_blank', rel: 'noopener noreferrer' }, '独立窗口')
          : null,
      );
    }

    function EtdeckDetailActions({ subject } = {}) {
      if (!isOwnBundleSubject(subject)) return null;
      return h(EtdeckDetailActionsInner);
    }

    // ---------- @wgq/workbench-ui Token-Bridged Stylesheet (DSH + Light/Dark + Mobile) ----------
    const CSS = `
:root {
  --et-raw-bg: #f6f7f9;
  --et-raw-surface-1: #ffffff;
  --et-raw-surface-2: #eef1f6;
  --et-raw-input: #ffffff;
  --et-raw-border-1: rgba(15, 23, 42, 0.11);
  --et-raw-border-2: rgba(15, 23, 42, 0.2);
  --et-raw-border-3: rgba(15, 23, 42, 0.3);
  --et-raw-text-1: #181d27;
  --et-raw-text-2: #5c667a;
  --et-raw-text-3: #7b869c;
  --et-raw-brand: #2563eb;
  --et-raw-brand-hover: #1d4ed8;
  --et-raw-brand-fg: #ffffff;
  --et-raw-brand-soft: rgba(37, 99, 235, 0.13);
  --et-raw-ok: #16a34a;
  --et-raw-ok-soft: rgba(22, 163, 74, 0.13);
  --et-raw-warn: #d97706;
  --et-raw-warn-soft: rgba(217, 119, 6, 0.14);
  --et-raw-err: #dc2626;
  --et-raw-err-soft: rgba(220, 38, 38, 0.12);
  --et-raw-hover: rgba(15, 23, 42, 0.045);
  --et-raw-hover-danger: rgba(220, 38, 38, 0.1);
  --et-raw-focus: rgba(37, 99, 235, 0.24);
  --et-raw-shadow-sm: 0 1px 3px rgba(15, 23, 42, 0.07);
  --et-raw-shadow-lg: 0 24px 60px rgba(15, 23, 42, 0.22);

  --et-term-bg: #0d1117;
  --et-term-bar: #161b22;
  --et-term-border: rgba(148, 163, 184, 0.22);
  --et-term-fg: #dbe7f3;
  --et-term-muted: #94a3b8;
  --et-term-dot-r: #f87171;
  --et-term-dot-y: #fbbf24;
  --et-term-dot-g: #34d399;

  --et-bg: var(--dsw-alias-bg-base, var(--et-raw-bg));
  --et-surface-1: var(--dsw-alias-bg-layer-1, var(--et-raw-surface-1));
  --et-surface-2: var(--dsw-alias-bg-layer-2, var(--et-raw-surface-2));
  --et-card-bg: var(--dsw-alias-settings-card-fill, var(--et-surface-1));
  --et-card-border: var(--dsw-alias-settings-card-stroke, var(--et-border-1));
  --et-input-bg: var(--dsw-alias-bg-base, var(--et-raw-input));
  --et-border-1: var(--dsw-alias-border-l1, var(--et-raw-border-1));
  --et-border-2: var(--dsw-alias-border-l2, var(--et-raw-border-2));
  --et-border-3: var(--dsw-alias-border-l3, var(--et-raw-border-3));
  --et-text-1: var(--dsw-alias-label-primary, var(--et-raw-text-1));
  --et-text-2: var(--dsw-alias-label-secondary, var(--et-raw-text-2));
  --et-text-3: var(--dsw-alias-label-tertiary, var(--et-raw-text-3));
  --et-brand: var(--dsw-alias-brand-primary, var(--et-raw-brand));
  --et-btn-primary: var(--dsw-alias-button-primary-fill, var(--et-brand));
  --et-btn-primary-hover: var(--dsw-alias-button-primary-hover, var(--et-raw-brand-hover));
  --et-btn-primary-fg: var(--dsw-alias-label-primary-foreground, var(--et-raw-brand-fg));
  --et-brand-soft: var(--et-raw-brand-soft);
  --et-ok: var(--dsw-alias-state-success-primary, var(--et-raw-ok));
  --et-ok-soft: var(--et-raw-ok-soft);
  --et-warn: var(--dsw-alias-state-warn-primary, var(--et-raw-warn));
  --et-warn-soft: var(--et-raw-warn-soft);
  --et-err: var(--dsw-alias-state-error-primary, var(--et-raw-err));
  --et-err-soft: var(--et-raw-err-soft);
  --et-hover: var(--dsw-alias-interactive-bg-hover, var(--et-raw-hover));
  --et-hover-danger: var(--dsw-alias-interactive-bg-hover-danger, var(--et-raw-hover-danger));
  --et-focus-ring: var(--dsw-focus-ring-color, var(--et-raw-focus));
  --et-focus-width: var(--dsw-focus-ring-width, 2px);
  --et-elevation: var(--dsw-elevation-prominent, var(--et-raw-shadow-lg));
  --et-elevation-stroke: var(--dsw-elevation-stroke-color, var(--et-border-2));
  --et-shadow-sm: var(--et-raw-shadow-sm);
  --et-mask-bg: rgba(15, 23, 42, 0.52);
  --et-sans: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "PingFang SC", "Noto Sans CJK SC", sans-serif;
  --et-mono: var(--dsw-font-mono, ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace);
  --et-radius-xs: var(--dsw-radius-xs, 7px);
  --et-radius-sm: var(--dsw-radius-sm, 8px);
  --et-radius-md: var(--dsw-radius-md, 10px);
  --et-radius-lg: var(--dsw-radius-lg, 14px);
  --et-radius-xl: var(--dsw-radius-xl, 16px);
}

@media (prefers-color-scheme: dark) {
  :root:not([data-theme="light"]) {
    --et-raw-bg: #0f1218;
    --et-raw-surface-1: #171c27;
    --et-raw-surface-2: #202635;
    --et-raw-input: #11151e;
    --et-raw-border-1: rgba(148, 163, 184, 0.17);
    --et-raw-border-2: rgba(148, 163, 184, 0.3);
    --et-raw-border-3: rgba(148, 163, 184, 0.42);
    --et-raw-text-1: #e7ecf5;
    --et-raw-text-2: #94a0b8;
    --et-raw-text-3: #79859e;
    --et-raw-brand: #4f8cff;
    --et-raw-brand-hover: #3b7bff;
    --et-raw-brand-soft: rgba(79, 140, 255, 0.17);
    --et-raw-ok: #22c55e;
    --et-raw-ok-soft: rgba(34, 197, 94, 0.16);
    --et-raw-warn: #f59e0b;
    --et-raw-warn-soft: rgba(245, 158, 11, 0.16);
    --et-raw-err: #f87171;
    --et-raw-err-soft: rgba(239, 68, 68, 0.16);
    --et-raw-hover: rgba(255, 255, 255, 0.055);
    --et-raw-hover-danger: rgba(239, 68, 68, 0.14);
    --et-raw-shadow-sm: 0 1px 3px rgba(0, 0, 0, 0.32);
    --et-raw-shadow-lg: 0 24px 64px rgba(0, 0, 0, 0.56);
  }
}

.et-root { display: flex; flex-direction: column; gap: 14px; color: var(--et-text-1); font-family: var(--et-sans); font-size: 13px; line-height: 1.5; -webkit-font-smoothing: antialiased; }
.et-hidden { display: none !important; }
.et-mono { font-family: var(--et-mono); font-variant-numeric: tabular-nums; }
.et-muted { color: var(--et-text-2); }
.et-strong { font-weight: 600; color: var(--et-text-1); }
.et-xs { font-size: 12px; }
.et-break { word-break: break-all; }
.et-center { text-align: center !important; padding: 20px 12px !important; }
.et-stack { display: flex; flex-direction: column; gap: 12px; }
.et-row { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.et-between { justify-content: space-between; }
.et-actions { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
.et-toolbar { display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap; }

@keyframes et-pulse { 0%, 100% { box-shadow: 0 0 0 0 var(--et-ok-soft); } 60% { box-shadow: 0 0 0 5px transparent; } }
@keyframes et-pop { from { opacity: 0; transform: translateY(6px) scale(0.985); } to { opacity: 1; transform: translateY(0) scale(1); } }
@keyframes et-dash-flow { from { stroke-dashoffset: 24; } to { stroke-dashoffset: 0; } }

.et-flow-card { border: 1px solid var(--et-border-1); border-radius: var(--et-radius-md); background: var(--et-bg); overflow: hidden; }
.et-flow-head { display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap; padding: 10px 13px; border-bottom: 1px solid var(--et-border-1); background: var(--et-surface-1); }
.et-flow-legend { display: inline-flex; align-items: center; color: var(--et-text-2); }
.et-flow-canvas-wrap { width: 100%; overflow-x: auto; -webkit-overflow-scrolling: touch; padding: 8px 6px; box-sizing: border-box; }
.et-flow-svg { display: block; width: 100%; min-width: 680px; height: auto; }
.et-flow-zone { fill: var(--et-surface-1); stroke: var(--et-border-2); stroke-width: 1; stroke-dasharray: 5 4; }
.et-flow-zone-title { fill: var(--et-text-1); font-size: 12.5px; font-weight: 650; font-family: var(--et-sans); }
.et-flow-zone-sub { fill: var(--et-text-3); font-size: 11px; font-family: var(--et-mono); }
.et-flow-node { fill: var(--et-card-bg); stroke: var(--et-border-2); stroke-width: 1.2; }
.et-flow-node.is-ctrl { stroke: var(--et-brand); }
.et-flow-node.is-data { stroke: var(--et-ok); }
.et-flow-node.is-relay { stroke: var(--et-warn); }
.et-flow-node.is-empty { fill: var(--et-surface-2); stroke: var(--et-border-2); stroke-dasharray: 4 4; }
.et-flow-node-title { fill: var(--et-text-1); font-size: 12px; font-weight: 600; font-family: var(--et-sans); }
.et-flow-node-mono { fill: var(--et-text-1); font-size: 11px; font-family: var(--et-mono); }
.et-flow-node-sub { fill: var(--et-text-2); font-size: 10.5px; font-family: var(--et-sans); }
.et-flow-edge-note { fill: var(--et-text-3); font-size: 10.5px; font-family: var(--et-sans); }
.et-flow-path { fill: none; stroke-width: 2; stroke-linecap: round; }
.et-flow-path.is-ctrl { stroke: var(--et-brand); }
.et-flow-path.is-data { stroke: var(--et-ok); }
.et-flow-path.is-relay { stroke: var(--et-warn); }
.et-flow-path.is-live { stroke-dasharray: 6 6; animation: et-dash-flow 1.1s linear infinite; }
.et-flow-path.is-idle { stroke: var(--et-border-3); stroke-dasharray: 4 4; opacity: 0.65; }
.et-flow-orb.is-ctrl { fill: var(--et-brand); }
.et-flow-orb.is-data { fill: var(--et-ok); }
.et-flow-orb.is-relay { fill: var(--et-warn); }
.et-flow-status.is-ok { fill: var(--et-ok); }
.et-flow-status.is-info { fill: var(--et-brand); }
.et-flow-status.is-warn { fill: var(--et-warn); }
.et-flow-status.is-idle { fill: var(--et-text-3); }
.et-flow-pill { stroke-width: 1; }
.et-flow-pill.is-ctrl { fill: var(--et-surface-1); stroke: var(--et-brand); }
.et-flow-pill.is-data { fill: var(--et-surface-1); stroke: var(--et-ok); }
.et-flow-pill.is-idle { fill: var(--et-surface-2); stroke: var(--et-border-2); }
.et-flow-pill-txt { font-size: 10px; font-weight: 600; font-family: var(--et-mono); }
.et-flow-pill-txt.is-ctrl { fill: var(--et-brand); }
.et-flow-pill-txt.is-data { fill: var(--et-ok); }
.et-flow-pill-txt.is-idle { fill: var(--et-text-2); }

.et-dot { width: 8px; height: 8px; border-radius: 999px; display: inline-block; flex-shrink: 0; }
.et-dot-sm { width: 6px; height: 6px; border-radius: 999px; display: inline-block; flex-shrink: 0; margin-right: 4px; }
.et-dot.is-ok, .et-dot-sm.is-ok { background: var(--et-ok); }
.et-dot.is-warn, .et-dot-sm.is-warn { background: var(--et-warn); }
.et-dot.is-err, .et-dot-sm.is-err { background: var(--et-err); }
.et-dot.is-info, .et-dot-sm.is-info { background: var(--et-brand); }
.et-dot.is-subtle, .et-dot-sm.is-subtle { background: var(--et-text-3); }
.et-dot.is-pulse { animation: et-pulse 2.2s ease-in-out infinite; }

.et-hero-grid { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 10px; }
@media (max-width: 780px) { .et-hero-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px; } }
.et-hero-card { border: 1px solid var(--et-card-border); border-radius: var(--et-radius-md); padding: 12px 14px; background: var(--et-card-bg); display: flex; flex-direction: column; gap: 4px; min-width: 0; transition: border-color 0.16s ease, background 0.16s ease; }
.et-hero-clickable { cursor: pointer; }
.et-hero-clickable:hover { border-color: var(--et-border-3); background: var(--et-hover); }
.et-hero-top { display: flex; align-items: center; justify-content: space-between; gap: 6px; min-height: 20px; }
.et-hero-label { font-size: 12px; color: var(--et-text-2); font-weight: 500; }
.et-hero-val { font-size: 18px; font-weight: 650; letter-spacing: -0.01em; line-height: 1.25; }
.et-hero-sub { font-size: 11.5px; color: var(--et-text-3); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }

.et-switch { appearance: none; border: 0; padding: 2px; width: 34px; height: 20px; border-radius: 999px; background: var(--et-border-3); position: relative; cursor: pointer; flex-shrink: 0; display: inline-flex; align-items: center; transition: background 0.18s ease, opacity 0.15s ease; }
.et-switch.is-on { background: var(--et-btn-primary); }
.et-switch:disabled { opacity: 0.5; cursor: default; }
.et-switch-thumb { width: 16px; height: 16px; border-radius: 999px; background: var(--et-btn-primary-fg); box-shadow: var(--et-shadow-sm); transform: translateX(0); transition: transform 0.18s cubic-bezier(0.4, 0, 0.2, 1); }
.et-switch.is-on .et-switch-thumb { transform: translateX(14px); }

.et-topbar { display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap; min-width: 0; }
.et-seg-tabs { display: inline-flex; gap: 3px; padding: 3px; border-radius: var(--et-radius-md); background: var(--et-surface-2); border: 1px solid var(--et-border-1); max-width: 100%; overflow-x: auto; -webkit-overflow-scrolling: touch; scrollbar-width: none; }
.et-seg-tabs::-webkit-scrollbar { display: none; }
.et-seg-tab { appearance: none; border: 0; border-radius: calc(var(--et-radius-md) - 3px); background: transparent; color: var(--et-text-2); font: inherit; font-size: 12.5px; font-weight: 500; padding: 6px 12px; cursor: pointer; display: inline-flex; align-items: center; gap: 6px; white-space: nowrap; flex-shrink: 0; transition: background 0.15s ease, color 0.15s ease; }
.et-seg-tab:hover { color: var(--et-text-1); }
.et-seg-tab.is-active { background: var(--et-surface-1); color: var(--et-text-1); font-weight: 600; box-shadow: var(--et-shadow-sm), 0 0 0 1px var(--et-border-1); }
.et-pill { font-size: 11px; font-weight: 600; padding: 0 6px; min-width: 18px; text-align: center; border-radius: 999px; background: var(--et-surface-2); color: var(--et-text-2); }
.et-seg-tab.is-active .et-pill { background: var(--et-brand-soft); color: var(--et-brand); }

.et-subtabs { display: flex; gap: 2px; flex-wrap: nowrap; overflow-x: auto; -webkit-overflow-scrolling: touch; scrollbar-width: none; border-bottom: 1px solid var(--et-border-1); margin: 14px 0 12px; }
.et-subtabs::-webkit-scrollbar { display: none; }
.et-subtab { appearance: none; border: 0; border-bottom: 2px solid transparent; margin-bottom: -1px; background: transparent; color: var(--et-text-2); font: inherit; font-size: 12.5px; font-weight: 500; padding: 7px 12px; cursor: pointer; white-space: nowrap; flex-shrink: 0; }
.et-subtab:hover { color: var(--et-text-1); }
.et-subtab.is-active { color: var(--et-brand); border-bottom-color: var(--et-brand); font-weight: 600; }

.et-card { border: 1px solid var(--et-card-border); border-radius: var(--et-radius-lg); padding: 15px 16px; background: var(--et-card-bg); }
.et-dl-card { border: 1px solid var(--et-card-border); border-radius: var(--et-radius-lg); padding: 15px 16px; background: var(--et-card-bg); display: flex; flex-direction: column; gap: 10px; min-width: 0; }
.et-dl-card.is-featured { border-color: var(--et-brand); }
.et-dl-url { font-family: var(--et-mono); font-size: 11px; color: var(--et-text-2); background: var(--et-bg); border: 1px solid var(--et-border-1); border-radius: var(--et-radius-xs); padding: 7px 9px; word-break: break-all; }
.et-dl-sha { font-family: var(--et-mono); font-size: 11px; color: var(--et-text-2); word-break: break-all; }
.et-subcard { border: 1px solid var(--et-border-1); border-radius: var(--et-radius-md); padding: 12px 14px; background: var(--et-bg); }
.et-card-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 10px; flex-wrap: wrap; margin-bottom: 12px; }
.et-card-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(min(100%, 260px), 1fr)); gap: 10px; }
.et-node-card { cursor: pointer; display: flex; flex-direction: column; gap: 6px; transition: border-color 0.15s ease, background 0.15s ease; }
.et-node-card:hover { border-color: var(--et-border-3); background: var(--et-hover); }
.et-node-card.is-selected { border-color: var(--et-brand); box-shadow: 0 0 0 1px var(--et-brand); }
.et-detail-panel { padding: 0; overflow: hidden; }
.et-detail-panel > *:not(.et-detail-banner) { margin-left: 16px; margin-right: 16px; }
.et-detail-panel > *:last-child { margin-bottom: 16px; }
.et-detail-banner { padding: 14px 16px; background: var(--et-surface-2); border-bottom: 1px solid var(--et-border-1); margin-bottom: 14px; }

.et-stats { display: grid; grid-template-columns: repeat(auto-fit, minmax(120px, 1fr)); gap: 8px; }
.et-stat { border: 1px solid var(--et-border-1); border-radius: var(--et-radius-sm); padding: 9px 11px; background: var(--et-bg); min-width: 0; }
.et-stat-val { font-size: 15px; font-weight: 650; margin-top: 3px; }

.et-table-wrap { overflow-x: auto; -webkit-overflow-scrolling: touch; border: 1px solid var(--et-border-1); border-radius: var(--et-radius-md); }
.et-scroll-table { max-height: 360px; overflow-y: auto; }
.et-scroll-table thead th { position: sticky; top: 0; z-index: 1; background: var(--et-surface-1); }
.et-table { width: 100%; border-collapse: collapse; font-size: 12.2px; }
.et-table th, .et-table td { text-align: left; padding: 8px 11px; border-bottom: 1px solid var(--et-border-1); }
.et-table th { color: var(--et-text-2); font-weight: 550; font-size: 11.5px; white-space: nowrap; background: var(--et-surface-2); }
.et-table tbody tr:hover td { background: var(--et-hover); }
.et-table tr:last-child td { border-bottom: 0; }

.et-grid-2 { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px; }
.et-grid-3 { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 10px; }
@media (max-width: 700px) { .et-grid-2, .et-grid-3 { grid-template-columns: 1fr; } }

.et-field { display: flex; flex-direction: column; gap: 5px; margin-bottom: 6px; min-width: 0; }
.et-label { font-size: 12px; font-weight: 500; color: var(--et-text-2); }
.et-input, .et-select, .et-textarea { width: 100%; box-sizing: border-box; border: 1px solid var(--et-border-2); border-radius: var(--et-radius-sm); background: var(--et-input-bg); color: var(--et-text-1); font: inherit; font-size: 12.5px; padding: 7px 10px; outline: none; }
.et-input:focus, .et-select:focus, .et-textarea:focus { border-color: var(--et-brand); box-shadow: 0 0 0 var(--et-focus-width) var(--et-focus-ring); }

.et-btn { appearance: none; border: 1px solid var(--et-border-2); border-radius: var(--et-radius-sm); background: var(--et-surface-1); color: var(--et-text-1); font: inherit; font-size: 12.5px; font-weight: 500; padding: 6px 12px; cursor: pointer; text-decoration: none; display: inline-flex; align-items: center; justify-content: center; gap: 5px; white-space: nowrap; }
.et-btn:hover:not(:disabled) { border-color: var(--et-border-3); background: var(--et-hover); }
.et-btn:disabled { opacity: 0.48; cursor: default; }
.et-btn-xs { padding: 4px 10px; font-size: 12px; border-radius: var(--et-radius-xs); }
.et-btn-primary { background: var(--et-btn-primary); border-color: transparent; color: var(--et-btn-primary-fg); }
.et-btn-primary:hover:not(:disabled) { background: var(--et-btn-primary-hover); border-color: transparent; color: var(--et-btn-primary-fg); }
.et-btn-danger { border-color: var(--et-err); color: var(--et-err); background: transparent; }
.et-btn-danger:hover:not(:disabled) { background: var(--et-hover-danger); }
.et-btn-ghost { border-color: transparent; background: transparent; color: var(--et-text-2); }
.et-btn-ghost:hover:not(:disabled) { background: var(--et-hover); border-color: transparent; color: var(--et-text-1); }

.et-badge { display: inline-flex; align-items: center; padding: 2px 8px; border-radius: 999px; font-size: 11px; font-weight: 550; white-space: nowrap; }
.et-badge-ok { background: var(--et-ok-soft); color: var(--et-ok); }
.et-badge-info { background: var(--et-brand-soft); color: var(--et-brand); }
.et-badge-warn { background: var(--et-warn-soft); color: var(--et-warn); }
.et-badge-err { background: var(--et-err-soft); color: var(--et-err); }
.et-badge-subtle { background: var(--et-surface-2); color: var(--et-text-2); }

.et-alert { padding: 10px 13px; border-radius: var(--et-radius-sm); font-size: 12.5px; margin-bottom: 10px; border: 1px solid transparent; }
.et-alert-ok { background: var(--et-ok-soft); border-color: var(--et-ok); }
.et-alert-warn { background: var(--et-warn-soft); border-color: var(--et-warn); }
.et-alert-err { background: var(--et-err-soft); border-color: var(--et-err); }

.et-term { border-radius: var(--et-radius-md); overflow: hidden; border: 1px solid var(--et-term-border); background: var(--et-term-bg); color: var(--et-term-fg); }
.et-term-bar { display: flex; align-items: center; justify-content: space-between; padding: 7px 11px; background: var(--et-term-bar); border-bottom: 1px solid var(--et-term-border); }
.et-term-dots { display: inline-flex; gap: 5px; }
.et-term-dots i { width: 8px; height: 8px; border-radius: 999px; display: inline-block; opacity: 0.75; }
.et-term-dots i.is-r { background: var(--et-term-dot-r); }
.et-term-dots i.is-y { background: var(--et-term-dot-y); }
.et-term-dots i.is-g { background: var(--et-term-dot-g); }
.et-term-title { font-size: 11.5px; color: var(--et-term-muted); font-family: var(--et-mono); }
.et-term-body { margin: 0; padding: 11px 13px; font-family: var(--et-mono); font-size: 12px; line-height: 1.58; max-height: 240px; overflow: auto; white-space: pre-wrap; word-break: break-all; color: var(--et-term-fg); }
.et-term-body.is-tall { max-height: 360px; }

.et-modal-mask { position: fixed; inset: 0; z-index: 9999; background: var(--et-mask-bg); backdrop-filter: blur(4px); display: flex; align-items: center; justify-content: center; padding: 20px; }
.et-modal { width: min(100%, 540px); max-height: 88vh; overflow: auto; border-radius: var(--et-radius-xl); border: 1px solid var(--et-elevation-stroke); background: var(--et-surface-1); color: var(--et-text-1); box-shadow: var(--et-elevation); animation: et-pop 0.16s ease-out; }
.et-modal.is-wide { width: min(100%, 740px); }
.et-modal-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 12px; padding: 15px 18px; border-bottom: 1px solid var(--et-border-1); }
.et-modal-body { padding: 16px 18px 18px; }
.et-modal-foot { display: flex; align-items: center; justify-content: flex-end; gap: 8px; margin-top: 16px; padding-top: 12px; border-top: 1px solid var(--et-border-1); }

.et-toast { position: fixed; right: 22px; bottom: 22px; z-index: 10001; padding: 10px 15px; border-radius: var(--et-radius-md); font-size: 12.5px; font-weight: 500; display: inline-flex; align-items: center; gap: 8px; box-shadow: var(--et-elevation); border: 1px solid var(--et-elevation-stroke); background: var(--et-surface-1); color: var(--et-text-1); max-width: 440px; animation: et-pop 0.16s ease-out; }

@media (max-width: 640px) {
  .et-root { gap: 11px; }
  .et-hero-card { padding: 10px 11px; gap: 3px; }
  .et-hero-val { font-size: 15.5px; }
  .et-hero-sub { font-size: 11px; }
  .et-topbar { flex-wrap: nowrap; gap: 8px; }
  .et-topbar > .et-btn { flex-shrink: 0; }
  .et-seg-tabs { flex: 1; min-width: 0; }
  .et-seg-tab { padding: 7px 10px; font-size: 12px; min-height: 34px; }
  .et-card { padding: 12px 13px; border-radius: var(--et-radius-md); }
  .et-detail-banner { padding: 12px 13px; margin-bottom: 12px; }
  .et-detail-panel > *:not(.et-detail-banner) { margin-left: 12px; margin-right: 12px; }
  .et-detail-panel > *:last-child { margin-bottom: 12px; }
  .et-stats { grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 7px; }
  .et-btn { min-height: 36px; padding: 7px 12px; }
  .et-btn-xs { min-height: 32px; padding: 5px 10px; }
  .et-subtab { padding: 8px 11px; min-height: 36px; }
  .et-scroll-table { max-height: 300px; }
  .et-term-body { max-height: 200px; font-size: 11.5px; }
  .et-term-body.is-tall { max-height: 270px; }
  .et-modal-mask { align-items: flex-end; padding: 0; }
  .et-modal, .et-modal.is-wide { width: 100%; max-height: 90dvh; border-radius: 16px 16px 0 0; border-bottom: 0; border-left: 0; border-right: 0; }
  .et-modal-head { position: sticky; top: 0; z-index: 2; background: var(--et-surface-1); padding: 13px 15px; }
  .et-modal-body { padding: 13px 15px calc(18px + env(safe-area-inset-bottom, 0px)); }
  .et-modal-foot { flex-direction: column-reverse; align-items: stretch; }
  .et-modal-foot > .et-btn { width: 100%; }
  .et-toast { left: 12px; right: 12px; bottom: calc(14px + env(safe-area-inset-bottom, 0px)); max-width: none; justify-content: center; }
}

@media (max-width: 640px) and (pointer: coarse) {
  .et-input, .et-select, .et-textarea { font-size: 16px; }
}
`;

    return {
      inject: ['slots'],
      apply(ctx) {
        ctx.slots.inject('plugins.bundle.config', () => ctx.slots.register({
          name: 'plugins.bundle.config',
          key: PKG_NAME,
        }, EtdeckBundleConsole));

        ctx.slots.inject('plugins.detail.badge', () => ctx.slots.register({
          name: 'plugins.detail.badge',
          id: 'etdeck-status-badge',
        }, EtdeckDetailBadge));

        ctx.slots.inject('plugins.detail.actions', () => ctx.slots.register({
          name: 'plugins.detail.actions',
          id: 'etdeck-header-actions',
        }, EtdeckDetailActions));
      },
    };
  },
});
