import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

import { apply as applyHostPlugin } from '../index.js';
import { API_PREFIX, EtdeckBridge } from '../lib/bridge.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

function startMockUpstream() {
  const seen = [];
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      seen.push({ url: req.url, method: req.method, headers: { ...req.headers } });
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      if (req.url === '/api/v1/health') {
        res.end(JSON.stringify({ ok: true, data: { ok: true, service: 'wgq-easytier-etdeck', version: '0.1.0' } }));
        return;
      }
      res.end(JSON.stringify({ ok: true, data: { echoed: req.url } }));
    });
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({
        url: `http://127.0.0.1:${port}`,
        seen,
        close: () => new Promise((r) => server.close(r)),
      });
    });
  });
}

function invokeHandler(handler, { method = 'GET', url, headers = {} }) {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => handler(req, res));
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      const req = http.request({ hostname: '127.0.0.1', port, path: url, method, headers }, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          server.close(() => resolve({ status: res.statusCode, body: JSON.parse(text) }));
        });
      });
      req.end();
    });
  });
}

test('DSH host plugin apply() is zero-boot-cost and attaches /api/etdeck route cleanly', () => {
  const routes = [];
  const effects = [];
  const ctx = {
    webServer: {
      register(def) {
        routes.push(def);
        return () => { def.disposed = true; };
      },
    },
    effect(fn) {
      effects.push(fn);
    },
  };
  applyHostPlugin(ctx, {});
  assert.equal(routes.length, 1);
  assert.equal(routes[0].kind, 'prefix');
  assert.equal(routes[0].path, API_PREFIX);
  assert.equal(routes[0].auth, 'required');
  assert.equal(effects.length, 1);
  // Disposing detaches route cleanly without throwing
  const cleanup = effects[0]();
  cleanup();
  assert.equal(routes[0].disposed, true);
});

test('EtdeckBridge returns /meta and strictly strips DSH auth headers when proxying', async () => {
  const upstream = await startMockUpstream();
  try {
    const bridge = new EtdeckBridge(null, { targetUrl: upstream.url });

    // 1. /meta reports ready + authIsolation + bundled targets
    const metaRes = await invokeHandler((req, res) => bridge.handleHttp(req, res), {
      url: `${API_PREFIX}/meta`,
    });
    assert.equal(metaRes.status, 200);
    assert.equal(metaRes.body.ok, true);
    assert.equal(metaRes.body.data.ready, true);
    assert.equal(metaRes.body.data.authIsolation, 'independent-only');
    assert.ok(metaRes.body.data.bundledDir.endsWith(path.join('bin', 'bundled')));
    assert.ok(Array.isArray(metaRes.body.data.bundledTargets));

    // 2. Proxy strips DSH Cookie, Authorization, X-DSH-User, X-DSH-Token
    const proxyRes = await invokeHandler((req, res) => bridge.handleHttp(req, res), {
      url: `${API_PREFIX}/api/v1/servers`,
      headers: {
        cookie: 'dsh_session=secret-dsh-cookie',
        authorization: 'Bearer secret-dsh-jwt',
        'x-dsh-user': 'dsh-admin',
        'x-dsh-token': 'dsh-tok',
        'x-custom-trace': 'ok-keep',
      },
    });
    assert.equal(proxyRes.status, 200);
    assert.equal(proxyRes.body.data.echoed, '/api/v1/servers');

    const lastReq = upstream.seen[upstream.seen.length - 1];
    assert.equal(lastReq.headers.cookie, undefined);
    assert.equal(lastReq.headers.authorization, undefined);
    assert.equal(lastReq.headers['x-dsh-user'], undefined);
    assert.equal(lastReq.headers['x-dsh-token'], undefined);
    assert.equal(lastReq.headers['x-custom-trace'], 'ok-keep');
  } finally {
    await upstream.close();
  }
});

test('dsh/client.js registers bundle console, detail badge, and detail actions slots', () => {
  const src = fs.readFileSync(path.join(ROOT, 'dsh', 'client.js'), 'utf8');
  let loadedMod = null;
  const sandbox = {
    window: {
      __ModuleLoader__: {
        load(def) { loadedMod = def; },
      },
    },
    console,
    setTimeout,
    clearTimeout,
  };
  vm.runInNewContext(src, sandbox, { filename: 'dsh/client.js' });
  assert.ok(loadedMod);
  assert.equal(loadedMod.id, 'dsh-etdeck');

  const fakeReact = {
    createElement: () => null,
    useState: (v) => [v, () => {}],
    useEffect: () => {},
    useCallback: (fn) => fn,
    useRef: (v) => ({ current: v }),
  };
  const plugin = loadedMod.factory((id) => (id === 'react' ? fakeReact : null));
  assert.deepEqual(Array.from(plugin.inject), ['slots']);

  const registered = [];
  const fakeCtx = {
    slots: {
      inject(slotName, fn) { fn(); },
      register(meta, component) {
        registered.push({ ...meta, hasComponent: typeof component === 'function' });
      },
    },
  };
  plugin.apply(fakeCtx);
  assert.equal(registered.length, 3);
  assert.deepEqual(registered.map((r) => r.name), [
    'plugins.bundle.config',
    'plugins.detail.badge',
    'plugins.detail.actions',
  ]);
  assert.ok(registered.every((r) => r.hasComponent));
});
