import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

import { apply as applyHostPlugin } from '../index.js';
import {
  expectedBundleAssetName,
  managedBinaryPath,
  managedBundledDir,
  mapGoArch,
  mapGoOS,
  parseSha256Sums,
} from '../lib/bootstrap.js';
import {
  API_PREFIX,
  EtdeckBridge,
  renderSystemdUnit,
  resolveBundledDir,
  resolveEtdeckBinary,
} from '../lib/bridge.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

function startMockUpstream() {
  const seen = [];
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        let body = null;
        try { body = raw ? JSON.parse(raw) : null; } catch {}
        seen.push({ url: req.url, method: req.method, headers: { ...req.headers }, body });
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        if (req.url === '/api/v1/health') {
          res.end(JSON.stringify({ ok: true, data: { ok: true, service: 'wgq-easytier-etdeck', version: '0.1.0' } }));
          return;
        }
        res.end(JSON.stringify({ ok: true, data: { echoed: req.url, body } }));
      });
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

function invokeHandler(handler, { method = 'GET', url, headers = {}, body = null }) {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => handler(req, res));
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      const payload = body == null ? null : (typeof body === 'string' ? body : JSON.stringify(body));
      const reqHeaders = { ...headers };
      if (payload != null && !reqHeaders['content-type'] && !reqHeaders['Content-Type']) {
        reqHeaders['Content-Type'] = 'application/json';
      }
      const req = http.request({ hostname: '127.0.0.1', port, path: url, method, headers: reqHeaders }, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          server.close(() => resolve({ status: res.statusCode, body: JSON.parse(text) }));
        });
      });
      if (payload != null) req.write(payload);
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

test('EtdeckBridge returns /meta and strictly strips DSH auth headers & Set-Cookie when proxying', async () => {
  const tmpPlugin = fs.mkdtempSync(path.join(os.tmpdir(), 'etdeck-plug-'));
  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'etdeck-meta-data-'));
  const goos = mapGoOS();
  const goarch = mapGoArch();
  const ext = process.platform === 'win32' ? '.exe' : '';
  const fixtureBundled = path.join(tmpPlugin, 'bin', 'bundled', `${goos}-${goarch}`);
  fs.mkdirSync(fixtureBundled, { recursive: true });
  fs.writeFileSync(path.join(fixtureBundled, `etdeck${ext}`), '#!/bin/sh\n', { mode: 0o755 });
  fs.writeFileSync(path.join(fixtureBundled, `easytier-core${ext}`), '#!/bin/sh\n', { mode: 0o755 });
  fs.writeFileSync(path.join(tmpData, 'api.token'), 'local-test-api-token-1234567890abcdef\n', { mode: 0o600 });

  const prevBundleEnv = process.env.ETDECK_BUNDLE_DIR;
  delete process.env.ETDECK_BUNDLE_DIR;

  const upstream = await startMockUpstream();
  try {
    const bridge = new EtdeckBridge(null, {
      pluginRoot: tmpPlugin,
      dataDir: tmpData,
      targetUrl: upstream.url,
    });

    // 1. /meta reports ready + authIsolation + bundled targets (works on clean git checkout too)
    const metaRes = await invokeHandler((req, res) => bridge.handleHttp(req, res), {
      url: `${API_PREFIX}/meta`,
    });
    assert.equal(metaRes.status, 200);
    assert.equal(metaRes.body.ok, true);
    assert.equal(metaRes.body.data.ready, true);
    assert.equal(metaRes.body.data.authIsolation, 'independent-only');
    assert.ok(metaRes.body.data.bundledDir.endsWith(path.join('bin', 'bundled')));
    assert.ok(Array.isArray(metaRes.body.data.bundledTargets));

    // 2. Non-/api/v1/* routes are blocked (cannot serve upstream HTML on DSH origin)
    const staticBlocked = await invokeHandler((req, res) => bridge.handleHttp(req, res), {
      url: `${API_PREFIX}/`,
    });
    assert.equal(staticBlocked.status, 404);

    // 3. Proxy strips DSH Cookie, Authorization, Proxy-Authorization, X-DSH-*, X-Forwarded-* and attaches local api.token
    const proxyRes = await invokeHandler((req, res) => bridge.handleHttp(req, res), {
      url: `${API_PREFIX}/api/v1/servers`,
      headers: {
        cookie: 'dsh_session=secret-dsh-cookie',
        authorization: 'Bearer secret-dsh-jwt',
        'proxy-authorization': 'Basic secret',
        'x-dsh-user': 'dsh-admin',
        'x-dsh-token': 'dsh-tok',
        'x-dsh-role': 'superadmin',
        'x-forwarded-for': '1.2.3.4',
        'x-custom-trace': 'ok-keep',
      },
    });
    assert.equal(proxyRes.status, 200);
    assert.equal(proxyRes.body.data.echoed, '/api/v1/servers');

    const lastReq = upstream.seen[upstream.seen.length - 1];
    assert.equal(lastReq.headers.cookie, undefined);
    assert.equal(lastReq.headers.authorization, undefined);
    assert.equal(lastReq.headers['proxy-authorization'], undefined);
    assert.equal(lastReq.headers['x-dsh-user'], undefined);
    assert.equal(lastReq.headers['x-dsh-token'], undefined);
    assert.equal(lastReq.headers['x-dsh-role'], undefined);
    assert.equal(lastReq.headers['x-forwarded-for'], undefined);
    assert.equal(lastReq.headers['x-custom-trace'], 'ok-keep');
    assert.equal(lastReq.headers['x-etdeck-token'], 'local-test-api-token-1234567890abcdef');
  } finally {
    if (prevBundleEnv !== undefined) process.env.ETDECK_BUNDLE_DIR = prevBundleEnv;
    await upstream.close();
    fs.rmSync(tmpPlugin, { recursive: true, force: true });
    fs.rmSync(tmpData, { recursive: true, force: true });
  }
});

test('dsh/client.js registers bundle console, detail badge, and detail actions slots', () => {
  const src = fs.readFileSync(path.join(ROOT, 'dsh', 'client.js'), 'utf8');
  let loadedMod = null;
  let styleAppended = 0;
  let fetchCalls = 0;
  const sandbox = {
    window: {
      __ModuleLoader__: {
        load(def) { loadedMod = def; },
      },
    },
    document: {
      getElementById: () => null,
      createElement: () => ({}),
      head: { appendChild: () => { styleAppended += 1; } },
    },
    fetch: async () => {
      fetchCalls += 1;
      return { ok: true, status: 200, json: async () => ({ ok: true, data: {} }) };
    },
    console,
    setTimeout,
    clearTimeout,
  };
  vm.runInNewContext(src, sandbox, { filename: 'dsh/client.js' });
  assert.ok(loadedMod);
  assert.equal(loadedMod.id, 'dsh-etdeck');

  const fakeReact = {
    createElement: (type, props, ...children) => ({ type, props, children }),
    useState: (v) => [typeof v === 'function' ? v() : v, () => {}],
    useEffect: (fn) => { fn(); },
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
        registered.push({ ...meta, component, hasComponent: typeof component === 'function' });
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

  const byName = Object.fromEntries(registered.map((r) => [r.name, r]));
  assert.equal(byName['plugins.bundle.config'].key, 'dsh-etdeck');

  const myBundle = { kind: 'bundle', pkg: { name: 'dsh-etdeck' } };
  const otherBundle = { kind: 'bundle', pkg: { name: 'dsh-other' } };
  const rowSubject = { kind: 'row', pkg: { name: 'dsh-etdeck' }, row: { rowId: 'etdeck' } };
  const itemSubject = { kind: 'item', id: 'official-plugin' };

  for (const slotName of ['plugins.detail.badge', 'plugins.detail.actions']) {
    const comp = byName[slotName].component;
    assert.equal(comp(), null, `${slotName} must return null when subject is omitted`);
    assert.equal(comp({ subject: otherBundle }), null, `${slotName} must not render on other plugin bundle`);
    assert.equal(comp({ subject: rowSubject }), null, `${slotName} must not render on row subject`);
    assert.equal(comp({ subject: itemSubject }), null, `${slotName} must not render on official item subject`);
  }
  assert.equal(styleAppended, 0, 'foreign plugin pages must not inject dsh-etdeck CSS');
  assert.equal(fetchCalls, 0, 'foreign plugin pages must not trigger /api/etdeck requests');

  for (const slotName of ['plugins.detail.badge', 'plugins.detail.actions']) {
    const wrapperEl = byName[slotName].component({ subject: myBundle });
    assert.ok(wrapperEl && typeof wrapperEl.type === 'function', `${slotName} must render inner component for own bundle`);
    const innerEl = wrapperEl.type();
    assert.ok(innerEl && typeof innerEl.type === 'string', `${slotName} inner component must render DOM element`);
  }
  assert.equal(styleAppended, 1, 'own bundle page should inject CSS exactly once');
});

test('EtdeckBridge optional wgqAuth injection: exposes authHub in /meta and injects both SSH & Account+Password credentials cleanly', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'etdeck-auth-inject-'));
  const keyFile = path.join(tmpDir, 'id_ed25519_test');
  fs.writeFileSync(keyFile, '-----BEGIN OPENSSH PRIVATE KEY-----\nTEST_FILE_KEY_PEM\n-----END OPENSSH PRIVATE KEY-----\n', { mode: 0o600 });

  const upstream = await startMockUpstream();
  let unlocked = true;
  let provideAuth = true;
  const mockAuth = {
    version: 1,
    getStatus: () => ({ version: 1, state: unlocked ? 'unlocked' : 'locked', unlocked, expiresAt: unlocked ? Date.now() + 60000 : null }),
    listSshHosts: (q) => {
      assert.equal(q.consumer, 'dsh-etdeck');
      return [
        { id: 's-pem', name: 'Prod PEM', host: '203.0.113.50', port: 2222, user: 'ubuntu', authMethods: ['key'], isDefault: true },
        { id: 's-file', name: 'File Key Box', host: '203.0.113.51', port: 22, user: 'root', authMethods: ['keyPath'] },
      ];
    },
    listAccounts: (q) => {
      assert.equal(q.consumer, 'dsh-etdeck');
      assert.equal(q.service, 'easytier');
      return [
        { id: 'a-et', name: 'EasyTier Prod', service: 'easytier', endpoint: '203.0.113.50:18500', username: 'etadmin', matchTier: 'exact-service' },
        { id: 'a-gen', name: 'Generic Ops', service: 'generic', endpoint: '', username: 'opsuser', matchTier: 'generic-compatible' },
      ];
    },
    resolveSshHost: async (id, meta) => {
      assert.equal(meta.consumer, 'dsh-etdeck');
      assert.equal(meta.origin, 'ui');
      if (!unlocked) throw Object.assign(new Error('凭据中心已锁定'), { statusCode: 423, code: 'AUTH_LOCKED' });
      if (id === 's-pem') {
        return {
          id, host: '203.0.113.50', port: 2222, user: 'ubuntu',
          privateKey: '-----BEGIN KEY-----\nPEM_INLINE\n-----END KEY-----',
          passphrase: 'pem-passphrase',
          sudoPassword: 'vault-sudo-pass',
          insecureIgnoreHostKey: true,
        };
      }
      return { id, host: '203.0.113.51', port: 22, user: 'root', keyPath: keyFile, password: 'ssh-pw-fallback' };
    },
    resolveAccount: async (id, meta) => {
      assert.equal(meta.consumer, 'dsh-etdeck');
      assert.equal(meta.origin, 'ui');
      if (!unlocked) throw Object.assign(new Error('凭据中心已锁定'), { statusCode: 423, code: 'AUTH_LOCKED' });
      if (id === 'a-et') {
        return { id, name: 'EasyTier Prod', service: 'easytier', endpoint: '203.0.113.50:18500', username: 'etadmin', password: 'et-secret-password' };
      }
      return { id, name: 'Generic Ops', service: 'generic', endpoint: '', username: 'opsuser', password: 'gen-secret-password' };
    },
  };

  const ctx = {
    get(svc) {
      if (svc === 'wgqAuth') return provideAuth ? mockAuth : undefined;
      return null;
    },
  };

  try {
    const bridge = new EtdeckBridge(ctx, { targetUrl: upstream.url });

    // 1. /meta exposes unlocked authHub with SSH + Account lists and zero secrets
    const meta1 = await invokeHandler((req, res) => bridge.handleHttp(req, res), { url: `${API_PREFIX}/meta` });
    assert.equal(meta1.status, 200);
    assert.equal(meta1.body.data.authHub.available, true);
    assert.equal(meta1.body.data.authHub.unlocked, true);
    assert.equal(meta1.body.data.authHub.sshHosts.length, 2);
    assert.equal(meta1.body.data.authHub.accounts.length, 2);

    // 2. Deploy server with sshProfileId + adminAccountProfileId injects both SSH and initial admin
    const deployRes = await invokeHandler((req, res) => bridge.handleHttp(req, res), {
      method: 'POST',
      url: `${API_PREFIX}/api/v1/deploy/server`,
      headers: { cookie: 'dsh_session=strip-me', authorization: 'Bearer strip-me' },
      body: { sshProfileId: 's-pem', adminAccountProfileId: 'a-et', hubPort: 18500 },
    });
    assert.equal(deployRes.status, 200);
    const deployReq = upstream.seen[upstream.seen.length - 1];
    assert.equal(deployReq.headers.cookie, undefined);
    assert.equal(deployReq.headers.authorization, undefined);
    assert.equal(deployReq.body.sshProfileId, undefined);
    assert.equal(deployReq.body.adminAccountProfileId, undefined);
    assert.equal(deployReq.body.host, '203.0.113.50');
    assert.equal(deployReq.body.sshPort, 2222);
    assert.equal(deployReq.body.sshUser, 'ubuntu');
    assert.match(deployReq.body.sshKey, /PEM_INLINE/);
    assert.equal(deployReq.body.sshKeyPass, 'pem-passphrase');
    assert.equal(deployReq.body.sudoPassword, 'vault-sudo-pass');
    assert.equal(deployReq.body.sshInsecure, true);
    assert.equal(deployReq.body.adminUser, 'etadmin');
    assert.equal(deployReq.body.adminPass, 'et-secret-password');

    // 3. Scan with keyPath-backed SSH profile reads PEM file on Host side
    const scanRes = await invokeHandler((req, res) => bridge.handleHttp(req, res), {
      method: 'POST',
      url: `${API_PREFIX}/api/v1/deploy/scan`,
      body: { sshProfileId: 's-file' },
    });
    assert.equal(scanRes.status, 200);
    const scanReq = upstream.seen[upstream.seen.length - 1];
    assert.match(scanReq.body.sshKey, /TEST_FILE_KEY_PEM/);
    assert.equal(scanReq.body.sshPassword, 'ssh-pw-fallback');

    // 4. Register admin via SSH injects both sshProfileId and accountProfileId
    const regRes = await invokeHandler((req, res) => bridge.handleHttp(req, res), {
      method: 'POST',
      url: `${API_PREFIX}/api/v1/deploy/register-admin`,
      body: { sshProfileId: 's-pem', accountProfileId: 'a-gen', role: 'admin', autoLogin: true },
    });
    assert.equal(regRes.status, 200);
    const regReq = upstream.seen[upstream.seen.length - 1];
    assert.equal(regReq.body.sshProfileId, undefined);
    assert.equal(regReq.body.accountProfileId, undefined);
    assert.equal(regReq.body.host, '203.0.113.50');
    assert.equal(regReq.body.username, 'opsuser');
    assert.equal(regReq.body.password, 'gen-secret-password');

    // 5. Server login with accountProfileId (with endpoint) injects endpoint, host, hubPort, username, password, name
    const loginRes = await invokeHandler((req, res) => bridge.handleHttp(req, res), {
      method: 'POST',
      url: `${API_PREFIX}/api/v1/servers/login`,
      body: { accountProfileId: 'a-et', endpoint: '', name: '' },
    });
    assert.equal(loginRes.status, 200);
    const loginReq = upstream.seen[upstream.seen.length - 1];
    assert.equal(loginReq.body.accountProfileId, undefined);
    assert.equal(loginReq.body.endpoint, '203.0.113.50:18500');
    assert.equal(loginReq.body.host, '203.0.113.50');
    assert.equal(loginReq.body.hubPort, 18500);
    assert.equal(loginReq.body.name, 'EasyTier Prod');
    assert.equal(loginReq.body.username, 'etadmin');
    assert.equal(loginReq.body.password, 'et-secret-password');

    // 5.5 Vault endpoint mismatch & sshInsecure downgrade attempts must be rejected
    const mismatchLogin = await invokeHandler((req, res) => bridge.handleHttp(req, res), {
      method: 'POST',
      url: `${API_PREFIX}/api/v1/servers/login`,
      body: { accountProfileId: 'a-et', endpoint: 'https://evil.example:18500' },
    });
    assert.equal(mismatchLogin.status, 403);
    assert.equal(mismatchLogin.body.code, 'AUTH_ENDPOINT_MISMATCH');

    const exfilDeploy = await invokeHandler((req, res) => bridge.handleHttp(req, res), {
      method: 'POST',
      url: `${API_PREFIX}/api/v1/deploy/server`,
      body: { host: 'evil.example', adminAccountProfileId: 'a-et' },
    });
    assert.equal(exfilDeploy.status, 403);
    assert.equal(exfilDeploy.body.code, 'AUTH_SSH_PROFILE_REQUIRED');

    const forcedInsecureScan = await invokeHandler((req, res) => bridge.handleHttp(req, res), {
      method: 'POST',
      url: `${API_PREFIX}/api/v1/deploy/scan`,
      body: { sshProfileId: 's-file', sshInsecure: true },
    });
    assert.equal(forcedInsecureScan.status, 200);
    assert.equal(upstream.seen[upstream.seen.length - 1].body.sshInsecure, false);

    // 6. Locked vault propagates 423 AUTH_LOCKED cleanly
    unlocked = false;
    const lockedRes = await invokeHandler((req, res) => bridge.handleHttp(req, res), {
      method: 'POST',
      url: `${API_PREFIX}/api/v1/servers/login`,
      body: { accountProfileId: 'a-et' },
    });
    assert.equal(lockedRes.status, 423);
    assert.equal(lockedRes.body.code, 'AUTH_LOCKED');

    // 7. Unavailable wgqAuth returns available:false in /meta and 503 on profile injection
    provideAuth = false;
    const meta2 = await invokeHandler((req, res) => bridge.handleHttp(req, res), { url: `${API_PREFIX}/meta` });
    assert.equal(meta2.body.data.authHub.available, false);
    const unavailRes = await invokeHandler((req, res) => bridge.handleHttp(req, res), {
      method: 'POST',
      url: `${API_PREFIX}/api/v1/deploy/scan`,
      body: { sshProfileId: 's-pem' },
    });
    assert.equal(unavailRes.status, 503);
    assert.equal(unavailRes.body.code, 'AUTH_UNAVAILABLE');
  } finally {
    await upstream.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('EtdeckBridge bootstrapService downloads verified release bundle into dataDir when plugin bin/ is absent', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'etdeck-root-'));
  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'etdeck-data-'));
  const tmpStage = fs.mkdtempSync(path.join(os.tmpdir(), 'etdeck-stage-'));

  const goos = mapGoOS();
  const goarch = mapGoArch();
  const ext = process.platform === 'win32' ? '.exe' : '';
  const targetDir = `${goos}-${goarch}`;
  const bundleAsset = expectedBundleAssetName();

  // Build a real bundle archive containing etdeck + bundled/<goos>-<goarch>/{etdeck,easytier-core,easytier-cli}
  const fakeEtdeck = '#!/bin/sh\nexit 0\n';
  fs.writeFileSync(path.join(tmpStage, `etdeck${ext}`), fakeEtdeck, { mode: 0o755 });
  const stageTarget = path.join(tmpStage, 'bundled', targetDir);
  fs.mkdirSync(stageTarget, { recursive: true });
  fs.writeFileSync(path.join(stageTarget, `etdeck${ext}`), fakeEtdeck, { mode: 0o755 });
  fs.writeFileSync(path.join(stageTarget, `easytier-core${ext}`), fakeEtdeck, { mode: 0o755 });
  fs.writeFileSync(path.join(stageTarget, `easytier-cli${ext}`), fakeEtdeck, { mode: 0o755 });

  const archivePath = path.join(tmpStage, bundleAsset);
  if (bundleAsset.endsWith('.zip')) {
    execFileSync('python3', [
      '-c',
      'import os,sys,zipfile; root,out=sys.argv[1],sys.argv[2]\nwith zipfile.ZipFile(out,"w") as z:\n for dp,_,fs in os.walk(root):\n  for f in fs:\n   full=os.path.join(dp,f)\n   if os.path.abspath(full)==os.path.abspath(out): continue\n   z.write(full, os.path.relpath(full, root).replace(os.sep,"/"))',
      tmpStage,
      archivePath,
    ]);
  } else {
    execFileSync('tar', ['-czf', archivePath, '-C', tmpStage, `etdeck${ext}`, 'bundled']);
  }
  const archiveBytes = fs.readFileSync(archivePath);
  const goodSha = crypto.createHash('sha256').update(archiveBytes).digest('hex');
  const badSha = '0'.repeat(64);
  assert.equal(parseSha256Sums(`${goodSha}  ${bundleAsset}\n`).get(bundleAsset), goodSha);

  let serveBadChecksum = true;
  const mockGh = await new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const base = `http://127.0.0.1:${server.address().port}`;
      if (req.url === '/repos/test/wgq-easytier/releases/latest') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          tag_name: 'v0.1.0',
          assets: [
            { name: bundleAsset, browser_download_url: `${base}/dl/${bundleAsset}` },
            { name: 'SHA256SUMS.txt', browser_download_url: `${base}/dl/SHA256SUMS.txt` },
          ],
        }));
        return;
      }
      if (req.url === '/dl/SHA256SUMS.txt') {
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        res.end(`${serveBadChecksum ? badSha : goodSha}  ${bundleAsset}\n`);
        return;
      }
      if (req.url === `/dl/${bundleAsset}`) {
        res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
        res.end(archiveBytes);
        return;
      }
      res.writeHead(404);
      res.end('not found');
    });
    server.listen(0, '127.0.0.1', () => {
      resolve({
        url: `http://127.0.0.1:${server.address().port}`,
        close: () => new Promise((r) => server.close(r)),
      });
    });
  });

  try {
    const bridge = new EtdeckBridge(null, {
      pluginRoot: tmpRoot,
      dataDir: tmpData,
      targetUrl: 'http://127.0.0.1:18599',
      releaseRepo: 'test/wgq-easytier',
      releaseApiBase: mockGh.url,
      skipExecCheck: true,
      skipEasyTierDownload: true,
    });

    // 1. Tampered SHA256 must fail and leave no installed binary
    await assert.rejects(
      () => bridge.bootstrapService({ mode: 'release', startAfter: false }),
      /SHA256 校验失败/,
    );
    assert.equal(fs.existsSync(managedBinaryPath(tmpData)), false);

    // 2. Valid SHA256 installs etdeck + bundled binaries into dataDir
    serveBadChecksum = false;
    const out = await bridge.bootstrapService({ mode: 'release', startAfter: false });
    assert.equal(out.bootstrap.method, 'release');
    assert.equal(out.bootstrap.version, 'v0.1.0');
    assert.equal(out.bootstrap.isBundle, true);
    assert.equal(out.bootstrap.verifiedSha256, true);
    assert.equal(out.bootstrap.sha256, goodSha);
    assert.equal(out.binaryExists, true);
    assert.equal(resolveEtdeckBinary(tmpRoot, tmpData), managedBinaryPath(tmpData));
    assert.equal(resolveBundledDir(tmpRoot, tmpData), managedBundledDir(tmpData));
    assert.ok(out.bundledTargets.includes(`${goos}/${goarch}`));
  } finally {
    await mockGh.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
    fs.rmSync(tmpData, { recursive: true, force: true });
    fs.rmSync(tmpStage, { recursive: true, force: true });
  }
});

test('renderSystemdUnit emits unquoted absolute WorkingDirectory and escapes $ in ExecStart', () => {
  const unit = renderSystemdUnit({
    workingDir: '/home/user/.dsh-auth/installed-plugins/dsh-etdeck',
    dataDir: '/home/user/.etdeck$prod',
    bundledDir: '/home/user/.etdeck/bundled',
    bin: '/home/user/.etdeck/bin/etdeck',
    listenAddr: '127.0.0.1:18510',
  });
  assert.match(unit, /^WorkingDirectory=\/home\/user\/\.dsh-auth\/installed-plugins\/dsh-etdeck$/m);
  assert.doesNotMatch(unit, /^WorkingDirectory="/m);
  assert.match(unit, /^ExecStart="\/home\/user\/\.etdeck\/bin\/etdeck" serve --addr "127\.0\.0\.1:18510" --home "\/home\/user\/\.etdeck\$\$prod"$/m);
});

test('EtdeckBridge persists custom port usage notes via /port-notes and rejects forbidden keys', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'etdeck-port-notes-'));
  let routeHandler = null;
  const ctx = {
    get(svc) {
      if (svc === 'webServer') {
        return { register(def) { routeHandler = def.handler; return () => { routeHandler = null; }; } };
      }
      return null;
    },
  };
  const bridge = new EtdeckBridge(ctx, { dataDir: tmpDir, targetUrl: 'http://127.0.0.1:18510' });
  bridge.start();

  try {
    const emptyRes = await invokeHandler(routeHandler, { method: 'GET', url: '/api/etdeck/port-notes' });
    assert.equal(emptyRes.status, 200);
    assert.deepEqual(emptyRes.body.data, {});

    const saveRes = await invokeHandler(routeHandler, {
      method: 'PUT',
      url: '/api/etdeck/port-notes',
      body: { scope: 'srv_1', key: 'listener:18083', note: 'wgq-mesh 公网组网与打洞中继口' },
    });
    assert.equal(saveRes.status, 200);
    assert.equal(saveRes.body.data.srv_1['listener:18083'], 'wgq-mesh 公网组网与打洞中继口');

    const clearRes = await invokeHandler(routeHandler, {
      method: 'PUT',
      url: '/api/etdeck/port-notes',
      body: { scope: 'srv_1', key: 'listener:18083', note: '  ' },
    });
    assert.equal(clearRes.status, 200);
    assert.deepEqual(clearRes.body.data, {});

    const [r1, r2] = await Promise.all([
      invokeHandler(routeHandler, {
        method: 'PUT',
        url: '/api/etdeck/port-notes',
        body: { scope: 'srv_1', key: 'listener:18083', note: '第一行\r\n第二行' },
      }),
      invokeHandler(routeHandler, {
        method: 'PUT',
        url: '/api/etdeck/port-notes',
        body: { scope: 'srv_1', key: 'hub:18500', note: '远程控制面' },
      }),
    ]);
    assert.equal(r1.status, 200);
    assert.equal(r2.status, 200);
    assert.equal(r1.body.data.srv_1['listener:18083'], '第一行 第二行');
    const strayTmp = fs.readdirSync(tmpDir).filter((f) => f.endsWith('.tmp'));
    assert.deepEqual(strayTmp, []);

    const badRes = await invokeHandler(routeHandler, {
      method: 'PUT',
      url: '/api/etdeck/port-notes',
      body: { scope: 'constructor', key: 'listener:18083', note: 'bad' },
    });
    assert.equal(badRes.status, 400);
    assert.equal(badRes.body.ok, false);
  } finally {
    bridge.dispose();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

function invokeRawHandler(handler, { method = 'GET', url, headers = {} }) {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => handler(req, res));
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      const req = http.request({ hostname: '127.0.0.1', port, path: url, method, headers }, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          server.close(() => resolve({
            status: res.statusCode,
            headers: res.headers,
            body: Buffer.concat(chunks),
          }));
        });
      });
      req.end();
    });
  });
}

test('EtdeckBridge serves cross-platform /downloads catalog, local APK streaming, SHA-256, and config overrides', async () => {
  const tmpPlugin = fs.mkdtempSync(path.join(os.tmpdir(), 'etdeck-dl-plug-'));
  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'etdeck-dl-data-'));
  const distDir = path.join(tmpPlugin, 'dist');
  fs.mkdirSync(distDir, { recursive: true });
  const fakeApk = Buffer.from('PK\x03\x04fake-etdeck-android-arm64-apk-payload');
  const expectedSha = crypto.createHash('sha256').update(fakeApk).digest('hex');
  fs.writeFileSync(path.join(distDir, 'etdeck-android-arm64.apk'), fakeApk);

  // Also plant a symlink for linux to verify symlinks are rejected
  const secretFile = path.join(tmpData, 'secret.txt');
  fs.writeFileSync(secretFile, 'do-not-leak');
  fs.symlinkSync(secretFile, path.join(distDir, 'etdeck-bundle-linux-amd64.tar.gz'));

  const bridge = new EtdeckBridge(null, {
    pluginRoot: tmpPlugin,
    dataDir: tmpData,
    targetUrl: 'http://127.0.0.1:18510',
  });
  const handler = (req, res) => bridge.handleHttp(req, res);

  try {
    const catRes = await invokeHandler(handler, { url: `${API_PREFIX}/downloads?sha256=1` });
    assert.equal(catRes.status, 200);
    assert.equal(catRes.body.ok, true);
    const items = catRes.body.data.items;
    assert.deepEqual(items.map((x) => x.id), ['android', 'linux', 'windows', 'macos']);

    const androidItem = items.find((x) => x.id === 'android');
    assert.equal(androidItem.localAvailable, true);
    assert.equal(androidItem.localUrl, `${API_PREFIX}/downloads/android`);
    assert.equal(androidItem.localSize, fakeApk.length);
    assert.equal(androidItem.sha256, expectedSha);

    const linuxItem = items.find((x) => x.id === 'linux');
    assert.equal(linuxItem.localAvailable, false);

    // Stream local APK
    const apkRes = await invokeRawHandler(handler, { url: `${API_PREFIX}/downloads/android` });
    assert.equal(apkRes.status, 200);
    assert.equal(apkRes.headers['content-type'], 'application/vnd.android.package-archive');
    assert.match(String(apkRes.headers['content-disposition']), /etdeck-android-arm64\.apk/);
    assert.deepEqual(apkRes.body, fakeApk);

    // Symlinked linux artifact returns 404
    const symRes = await invokeHandler(handler, { url: `${API_PREFIX}/downloads/linux` });
    assert.equal(symRes.status, 404);

    // Update download config with mirror + custom Android URL
    const cfgRes = await invokeHandler(handler, {
      method: 'PUT',
      url: `${API_PREFIX}/downloads/config`,
      body: {
        releaseRepo: 'acme/custom-easytier',
        releaseTag: 'v0.2.0',
        mirrorUrl: 'https://mirror.example.com/',
        downloads: {
          android: 'https://cdn.example.com/etdeck-android-arm64.apk',
        },
      },
    });
    assert.equal(cfgRes.status, 200);
    const nextAndroid = cfgRes.body.data.items.find((x) => x.id === 'android');
    const nextWindows = cfgRes.body.data.items.find((x) => x.id === 'windows');
    assert.equal(nextAndroid.downloadUrl, 'https://cdn.example.com/etdeck-android-arm64.apk');
    assert.equal(
      nextWindows.downloadUrl,
      'https://mirror.example.com/https://github.com/acme/custom-easytier/releases/download/v0.2.0/etdeck-bundle-windows-amd64.zip',
    );

    // Reject javascript: custom URL and non-https mirror
    const badProto = await invokeHandler(handler, {
      method: 'PUT',
      url: `${API_PREFIX}/downloads/config`,
      body: { downloads: { android: 'javascript:alert(1)' } },
    });
    assert.equal(badProto.status, 400);

    const badMirror = await invokeHandler(handler, {
      method: 'PUT',
      url: `${API_PREFIX}/downloads/config`,
      body: { mirrorUrl: 'http://insecure.example.com/' },
    });
    assert.equal(badMirror.status, 400);
  } finally {
    bridge.dispose();
    fs.rmSync(tmpPlugin, { recursive: true, force: true });
    fs.rmSync(tmpData, { recursive: true, force: true });
  }
});
