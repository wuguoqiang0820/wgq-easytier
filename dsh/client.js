window.__ModuleLoader__.load({
  id: 'dsh-etdeck',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const { useState, useEffect } = React;

    const PKG_NAME = 'dsh-etdeck';
    const BASE = '/api/etdeck';

    function EtdeckConsole() {
      const [healthy, setHealthy] = useState(null);
      const [err, setErr] = useState('');

      useEffect(() => {
        fetch(`${BASE}/api/v1/health`, { credentials: 'same-origin' })
          .then((r) => r.json())
          .then((j) => {
            if (j && j.ok) setHealthy(true);
            else {
              setHealthy(false);
              setErr(j?.error || 'etdeck 未就绪');
            }
          })
          .catch((e) => {
            setHealthy(false);
            setErr(e?.message || '无法连接本地 etdeck 服务');
          });
      }, []);

      if (healthy === false) {
        return h('div', { style: { padding: '16px', borderRadius: '10px', border: '1px solid #334155', background: '#0f172a', color: '#e2e8f0' } },
          h('h3', { style: { margin: '0 0 8px' } }, 'wgq-easytier (etdeck) 本地服务未运行'),
          h('p', { style: { margin: '0 0 8px', color: '#94a3b8' } }, err),
          h('code', { style: { display: 'block', padding: '8px 10px', background: '#020617', borderRadius: '6px' } }, './bin/etdeck serve --addr 127.0.0.1:18510'),
        );
      }

      return h('div', { style: { width: '100%' } },
        h('div', { style: { fontSize: '12px', color: '#94a3b8', marginBottom: '8px' } },
          '独立账号体系（不复用 DSH 登录）：下方控制台中的所有 EasyTier 服务器登录均使用独立账号密码；管理员注册仅限 SSH 通道。'
        ),
        h('iframe', {
          src: `${BASE}/`,
          title: 'wgq-easytier console',
          style: { width: '100%', height: '78vh', border: '1px solid #334155', borderRadius: '10px', background: '#0f172a' },
        }),
      );
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        ctx.slots.inject('plugins.bundle.config', () => ctx.slots.register({
          name: 'plugins.bundle.config',
          key: PKG_NAME,
        }, EtdeckConsole));
      },
    };
  },
});
