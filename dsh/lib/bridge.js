/**
 * Attach-first, zero-startup-overhead bridge between DeepSeek Harness (DSH)
 * and the independent local `etdeck serve` background service.
 *
 * Key invariants:
 * - Zero boot overhead: does NOT spawn child processes when DSH boots.
 * - Lifecycle decoupled: DSH restart or shutdown NEVER kills the independent
 *   `etdeck serve` daemon or running EasyTier shared-intranet tunnels.
 * - Strict authentication isolation: DSH `Cookie` and `Authorization` headers
 *   are ALWAYS stripped before forwarding to `etdeck`. EasyTier login never
 *   reuses DSH credentials or sessions.
 */
import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_RELEASE_REPO,
  bootstrapKernel,
  canBuildFromSource,
  expectedAssetName,
  expectedBundleAssetName,
  managedBinaryPath,
  managedBundledDir,
  mapGoArch,
  mapGoOS,
} from './bootstrap.js';

const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
export const API_PREFIX = '/api/etdeck';
const DEFAULT_TARGET_URL = 'http://127.0.0.1:18510';
const SYSTEMD_UNIT_NAME = 'etdeck.service';
const AUTH_CONSUMER_ID = 'dsh-etdeck';

const AUTH_SSH_INJECT_ROUTES = new Map([
  ['/api/v1/deploy/scan', 'ssh.scan'],
  ['/api/v1/deploy/server', 'ssh.deploy'],
  ['/api/v1/deploy/uninstall', 'ssh.uninstall'],
  ['/api/v1/deploy/register-admin', 'ssh.register-admin'],
]);
const AUTH_ACCOUNT_LOGIN_ROUTE = '/api/v1/servers/login';

function expandHomeKeyPath(rawPath) {
  const s = String(rawPath || '').trim();
  if (!s) return '';
  if (s === '~') return os.homedir();
  if (s.startsWith('~/') || s.startsWith('~\\')) {
    return path.join(os.homedir(), s.slice(2));
  }
  return s;
}

function parseAccountEndpoint(rawEndpoint) {
  const raw = String(rawEndpoint || '').trim();
  if (!raw) return { endpoint: '', host: '', hubPort: 0 };
  if (/^https?:\/\//i.test(raw)) {
    try {
      const u = new URL(raw);
      return {
        endpoint: raw,
        host: u.hostname,
        hubPort: u.port ? Number(u.port) : (u.protocol === 'http:' ? 80 : 443),
      };
    } catch {
      return { endpoint: raw, host: '', hubPort: 0 };
    }
  }
  try {
    const u = new URL(`https://${raw}`);
    return {
      endpoint: raw,
      host: u.hostname,
      hubPort: u.port ? Number(u.port) : 0,
    };
  } catch {
    return { endpoint: raw, host: raw, hubPort: 0 };
  }
}

function isLoopbackHost(hostname) {
  const h = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  return h === '127.0.0.1' || h === 'localhost' || h === '::1';
}

function formatHostPort(hostname, port) {
  const clean = String(hostname || '127.0.0.1').replace(/^\[|\]$/g, '');
  return clean.includes(':') ? `[${clean}]:${port}` : `${clean}:${port}`;
}

function quoteSystemdArg(val) {
  const s = String(val ?? '');
  if (/[\r\n\0]/.test(s)) throw new Error('路径包含非法控制字符');
  return `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/%/g, '%%')}"`;
}

export function escapeSystemdPath(val) {
  const s = String(val ?? '').trim();
  if (!s || /[\r\n\0]/.test(s)) throw new Error('路径包含非法控制字符');
  return s.replace(/%/g, '%%');
}

export function renderSystemdUnit({ workingDir, dataDir, bundledDir, bin, listenAddr }) {
  return [
    '[Unit]',
    'Description=wgq-easytier (ETDeck) local control plane and shared mesh client',
    'After=network-online.target',
    '',
    '[Service]',
    'Type=simple',
    `WorkingDirectory=${escapeSystemdPath(workingDir)}`,
    `Environment=${quoteSystemdArg(`ETDECK_HOME=${dataDir}`)}`,
    `Environment=${quoteSystemdArg(`ETDECK_BUNDLE_DIR=${bundledDir}`)}`,
    `ExecStart=${quoteSystemdArg(bin)} serve --addr ${quoteSystemdArg(listenAddr)} --home ${quoteSystemdArg(dataDir)}`,
    'Restart=on-failure',
    'RestartSec=3s',
    '',
    '[Install]',
    'WantedBy=default.target',
    '',
  ].join('\n');
}

function runCmd(cmd, args, timeoutMs = 8000) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { timeout: timeoutMs, encoding: 'utf8' }, (err, stdout, stderr) => {
      if (err) {
        reject(new Error(String(stderr || stdout || err.message || err).trim()));
        return;
      }
      resolve({ stdout: String(stdout || ''), stderr: String(stderr || '') });
    });
  });
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

export function resolveEtdeckHome() {
  return process.env.ETDECK_HOME || path.join(os.homedir(), '.etdeck');
}

export function resolveTargetUrl(overrideUrl) {
  const raw = String(overrideUrl || process.env.ETDECK_URL || DEFAULT_TARGET_URL).trim().replace(/\/+$/, '');
  const u = new URL(raw);
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    throw new Error(`ETDECK_URL 协议不支持: ${u.protocol}`);
  }
  return {
    origin: u.origin,
    hostname: u.hostname,
    port: Number(u.port || (u.protocol === 'https:' ? 443 : 80)),
    protocol: u.protocol,
  };
}

export function resolveBundledDir(rootDir = PLUGIN_ROOT, dataDir = resolveEtdeckHome()) {
  if (process.env.ETDECK_BUNDLE_DIR && fs.existsSync(process.env.ETDECK_BUNDLE_DIR)) {
    return process.env.ETDECK_BUNDLE_DIR;
  }
  const pluginBundled = path.join(rootDir, 'bin', 'bundled');
  if (listBundledTargets(pluginBundled).length > 0) {
    return pluginBundled;
  }
  const managed = managedBundledDir(dataDir);
  if (fs.existsSync(managed)) {
    return managed;
  }
  if (fs.existsSync(pluginBundled)) {
    return pluginBundled;
  }
  return managed;
}

export function listBundledTargets(bundledDir) {
  const targets = [];
  if (!bundledDir || !fs.existsSync(bundledDir)) return targets;
  try {
    for (const entry of fs.readdirSync(bundledDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const parts = entry.name.split('-');
      if (parts.length !== 2) continue;
      const [goos, goarch] = parts;
      const ext = goos === 'windows' ? '.exe' : '';
      const dir = path.join(bundledDir, entry.name);
      const hasCore = fs.existsSync(path.join(dir, `easytier-core${ext}`));
      const hasHub = fs.existsSync(path.join(dir, `etdeck${ext}`));
      if (hasCore && hasHub) {
        targets.push(`${goos}/${goarch}`);
      }
    }
  } catch {}
  return targets.sort();
}

export function resolveEtdeckBinary(rootDir = PLUGIN_ROOT, dataDir = resolveEtdeckHome()) {
  if (process.env.ETDECK_BIN && fs.existsSync(process.env.ETDECK_BIN)) {
    return process.env.ETDECK_BIN;
  }
  const ext = process.platform === 'win32' ? '.exe' : '';
  const goos = mapGoOS();
  const goarch = mapGoArch();
  const candidates = [
    path.join(rootDir, 'bin', `etdeck${ext}`),
    path.join(rootDir, 'dist', `etdeck-${goos}-${goarch}${ext}`),
    managedBinaryPath(dataDir),
    path.join(rootDir, `etdeck${ext}`),
  ];
  for (const cand of candidates) {
    try {
      if (fs.existsSync(cand) && fs.statSync(cand).isFile()) return cand;
    } catch {}
  }
  return candidates[0];
}

export class EtdeckBridge {
  constructor(ctx, options = {}) {
    this.ctx = ctx;
    this.pluginRoot = options.pluginRoot || PLUGIN_ROOT;
    this.dataDir = options.dataDir || resolveEtdeckHome();
    this.binaryOverride = options.binary || '';
    this.targetOverride = options.targetUrl || '';
    this.releaseRepo = options.releaseRepo || process.env.ETDECK_RELEASE_REPO || DEFAULT_RELEASE_REPO;
    this.releaseApiBase = options.releaseApiBase || process.env.ETDECK_RELEASE_API_BASE || 'https://api.github.com';
    this.skipExecCheck = Boolean(options.skipExecCheck);
    this.skipEasyTierDownload = Boolean(options.skipEasyTierDownload);
    this.routeDisposers = [];
    this.disposed = false;
  }

  _target() {
    return resolveTargetUrl(this.targetOverride);
  }

  _binary() {
    return this.binaryOverride || resolveEtdeckBinary(this.pluginRoot, this.dataDir);
  }

  _bundledDir() {
    return resolveBundledDir(this.pluginRoot, this.dataDir);
  }

  _transport(t) {
    return t.protocol === 'https:' ? https : http;
  }

  _unitPath() {
    return path.join(os.homedir(), '.config', 'systemd', 'user', SYSTEMD_UNIT_NAME);
  }

  _probeHealth() {
    const t = this._target();
    return new Promise((resolve) => {
      const req = this._transport(t).request(
        {
          hostname: t.hostname,
          port: t.port,
          path: '/api/v1/health',
          method: 'GET',
          timeout: 1800,
        },
        (res) => {
          const chunks = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () => {
            try {
              const j = JSON.parse(Buffer.concat(chunks).toString('utf8'));
              if (res.statusCode === 200 && j && j.ok) {
                resolve(j.data || j);
                return;
              }
            } catch {}
            resolve(null);
          });
        },
      );
      req.on('error', () => resolve(null));
      req.on('timeout', () => {
        req.destroy();
        resolve(null);
      });
      req.end();
    });
  }

  async _systemdStatus() {
    if (process.platform !== 'linux') {
      return { supported: false, installed: false, active: false, enabled: false, unitName: SYSTEMD_UNIT_NAME };
    }
    const unitFile = this._unitPath();
    const installed = fs.existsSync(unitFile);
    try {
      const { stdout: act } = await runCmd('systemctl', ['--user', 'is-active', SYSTEMD_UNIT_NAME], 3000).catch(() => ({ stdout: 'inactive' }));
      const { stdout: en } = await runCmd('systemctl', ['--user', 'is-enabled', SYSTEMD_UNIT_NAME], 3000).catch(() => ({ stdout: 'disabled' }));
      return {
        supported: true,
        installed,
        active: act.trim() === 'active',
        enabled: en.trim() === 'enabled',
        unitName: SYSTEMD_UNIT_NAME,
      };
    } catch {
      return { supported: false, installed, active: false, enabled: false, unitName: SYSTEMD_UNIT_NAME };
    }
  }

  _resolveWgqAuth() {
    const ctx = this.ctx;
    if (!ctx || typeof ctx !== 'object') return null;
    const svc = typeof ctx.get === 'function' ? ctx.get('wgqAuth') : ctx.wgqAuth;
    if (!svc || typeof svc !== 'object' || svc.version !== 1 || typeof svc.getStatus !== 'function') {
      return null;
    }
    return svc;
  }

  _authHubSnapshot() {
    const auth = this._resolveWgqAuth();
    if (!auth) {
      return {
        available: false,
        state: 'unavailable',
        unlocked: false,
        expiresAt: null,
        sshHosts: [],
        accounts: [],
      };
    }
    const st = auth.getStatus();
    if (!st?.unlocked) {
      return {
        available: true,
        state: st?.state || 'locked',
        unlocked: false,
        expiresAt: null,
        sshHosts: [],
        accounts: [],
      };
    }
    return {
      available: true,
      state: st.state,
      unlocked: true,
      expiresAt: st.expiresAt || null,
      sshHosts: typeof auth.listSshHosts === 'function'
        ? auth.listSshHosts({ consumer: AUTH_CONSUMER_ID })
        : [],
      accounts: typeof auth.listAccounts === 'function'
        ? auth.listAccounts({
            consumer: AUTH_CONSUMER_ID,
            service: 'easytier',
            requireFields: ['username', 'password'],
          })
        : [],
    };
  }

  async _injectAuthHubIntoBody(normalizedSubPath, body) {
    if (!body || typeof body !== 'object') return body;
    const next = { ...body };

    // 1. Optional SSH credential injection (scan / deploy / uninstall / register-admin)
    const sshPurpose = AUTH_SSH_INJECT_ROUTES.get(normalizedSubPath);
    if (sshPurpose && next.sshProfileId) {
      const auth = this._resolveWgqAuth();
      if (!auth || typeof auth.resolveSshHost !== 'function') {
        throw Object.assign(new Error('未检测到凭据中心插件 (@wgq/dsh-auth)'), {
          statusCode: 503,
          code: 'AUTH_UNAVAILABLE',
        });
      }
      const profileId = String(next.sshProfileId).trim();
      const resolved = await auth.resolveSshHost(profileId, {
        consumer: AUTH_CONSUMER_ID,
        purpose: sshPurpose,
        origin: 'ui',
      });
      let effectiveKeyPem = resolved.privateKey ? String(resolved.privateKey) : '';
      if (!effectiveKeyPem && resolved.keyPath) {
        const expanded = expandHomeKeyPath(resolved.keyPath);
        if (!fs.existsSync(expanded)) {
          throw Object.assign(new Error(`凭据中心引用的私钥文件不存在: ${expanded}`), {
            statusCode: 400,
            code: 'AUTH_KEY_FILE_MISSING',
          });
        }
        effectiveKeyPem = fs.readFileSync(expanded, 'utf8');
      }

      delete next.sshProfileId;
      next.host = String(resolved.host || '').trim();
      next.sshPort = Number(resolved.port) || 22;
      next.sshUser = String(resolved.user || 'root').trim() || 'root';
      if (resolved.password) next.sshPassword = String(resolved.password);
      if (effectiveKeyPem) next.sshKey = effectiveKeyPem;
      if (resolved.passphrase) next.sshKeyPass = String(resolved.passphrase);
      if (resolved.sudoPassword && !next.sudoPassword) next.sudoPassword = String(resolved.sudoPassword);
      if (resolved.insecureIgnoreHostKey) next.sshInsecure = true;
    }

    // 2. Optional Account+Password credential injection for Hub Login
    if (normalizedSubPath === AUTH_ACCOUNT_LOGIN_ROUTE && next.accountProfileId) {
      const auth = this._resolveWgqAuth();
      if (!auth || typeof auth.resolveAccount !== 'function') {
        throw Object.assign(new Error('未检测到凭据中心插件 (@wgq/dsh-auth)'), {
          statusCode: 503,
          code: 'AUTH_UNAVAILABLE',
        });
      }
      const profileId = String(next.accountProfileId).trim();
      const resolved = await auth.resolveAccount(profileId, {
        consumer: AUTH_CONSUMER_ID,
        purpose: 'hub.login',
        origin: 'ui',
      });

      delete next.accountProfileId;
      const parsedEp = parseAccountEndpoint(resolved.endpoint);
      if (!String(next.endpoint || '').trim() && !String(next.host || '').trim()) {
        if (parsedEp.endpoint) next.endpoint = parsedEp.endpoint;
        if (parsedEp.host) next.host = parsedEp.host;
        if (parsedEp.hubPort > 0) next.hubPort = parsedEp.hubPort;
      }
      if (!String(next.name || '').trim() && resolved.name) {
        next.name = String(resolved.name);
      }
      next.username = String(resolved.username || '').trim();
      next.password = String(resolved.password || '');
    }

    // 3. Optional Account+Password injection for initial admin during SSH deploy
    if (normalizedSubPath === '/api/v1/deploy/server' && next.adminAccountProfileId) {
      const auth = this._resolveWgqAuth();
      if (!auth || typeof auth.resolveAccount !== 'function') {
        throw Object.assign(new Error('未检测到凭据中心插件 (@wgq/dsh-auth)'), {
          statusCode: 503,
          code: 'AUTH_UNAVAILABLE',
        });
      }
      const profileId = String(next.adminAccountProfileId).trim();
      const resolved = await auth.resolveAccount(profileId, {
        consumer: AUTH_CONSUMER_ID,
        purpose: 'ssh.deploy-init-admin',
        origin: 'ui',
      });
      delete next.adminAccountProfileId;
      next.adminUser = String(resolved.username || '').trim();
      next.adminPass = String(resolved.password || '');
    }

    // 4. Optional Account+Password injection for SSH admin registration
    if (normalizedSubPath === '/api/v1/deploy/register-admin' && next.accountProfileId) {
      const auth = this._resolveWgqAuth();
      if (!auth || typeof auth.resolveAccount !== 'function') {
        throw Object.assign(new Error('未检测到凭据中心插件 (@wgq/dsh-auth)'), {
          statusCode: 503,
          code: 'AUTH_UNAVAILABLE',
        });
      }
      const profileId = String(next.accountProfileId).trim();
      const resolved = await auth.resolveAccount(profileId, {
        consumer: AUTH_CONSUMER_ID,
        purpose: 'ssh.register-admin-account',
        origin: 'ui',
      });
      delete next.accountProfileId;
      next.username = String(resolved.username || '').trim();
      next.password = String(resolved.password || '');
    }

    return next;
  }

  _readJsonBody(req, maxBytes = 512 * 1024) {
    return new Promise((resolve, reject) => {
      const chunks = [];
      let total = 0;
      req.on('data', (chunk) => {
        total += chunk.length;
        if (total > maxBytes) {
          req.destroy();
          reject(new Error('请求体过大'));
          return;
        }
        chunks.push(chunk);
      });
      req.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8').trim();
        if (!text) {
          resolve({});
          return;
        }
        try {
          resolve(JSON.parse(text));
        } catch {
          reject(new Error('无效的 JSON 请求体'));
        }
      });
      req.on('error', reject);
    });
  }

  async getMeta() {
    const t = this._target();
    const bin = this._binary();
    const bundledDir = this._bundledDir();
    const bundledTargets = listBundledTargets(bundledDir);
    const binaryExists = fs.existsSync(bin);
    const [health, systemd] = await Promise.all([this._probeHealth(), this._systemdStatus()]);
    const ready = Boolean(health);
    return {
      ready,
      service: health?.service || 'wgq-easytier-etdeck',
      version: health?.version || '0.1.0',
      targetUrl: t.origin,
      isLoopback: isLoopbackHost(t.hostname),
      binary: bin,
      binaryExists,
      managedBinaryPath: managedBinaryPath(this.dataDir),
      managedBundledDir: managedBundledDir(this.dataDir),
      canLocalBuild: canBuildFromSource(this.pluginRoot),
      releaseRepo: this.releaseRepo,
      expectedAsset: expectedAssetName(),
      expectedBundleAsset: expectedBundleAssetName(),
      bundledDir,
      bundledTargets,
      dataDir: this.dataDir,
      authIsolation: 'independent-only',
      authHub: this._authHubSnapshot(),
      systemd,
      lastError: ready
        ? ''
        : (binaryExists
          ? `本机独立 etdeck 服务 (${t.origin}) 当前未运行`
          : `本机尚未安装 etdeck 二进制 (${bin})，可一键自动下载 Release 或本地编译安装`),
    };
  }

  async _waitReady(timeoutMs = 8000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (await this._probeHealth()) return true;
      await sleep(150);
    }
    return false;
  }

  async bootstrapService(options = {}) {
    const t = this._target();
    if (!isLoopbackHost(t.hostname)) {
      throw new Error(`当前 ETDECK_URL (${t.origin}) 指向远端主机，无法在本机安装内核`);
    }
    const mode = ['auto', 'release', 'build'].includes(options.mode) ? options.mode : 'auto';
    const bootstrap = await bootstrapKernel({
      mode,
      pluginRoot: this.pluginRoot,
      dataDir: this.dataDir,
      repo: this.releaseRepo,
      apiBase: this.releaseApiBase,
      version: String(options.version || '').trim(),
      mirror: String(options.mirror || '').trim(),
      skipExecCheck: this.skipExecCheck,
      skipEasyTierDownload: this.skipEasyTierDownload,
    });
    if (options.installSystemd) {
      await this.installSystemdService({ autoBootstrap: false });
    } else if (options.startAfter !== false) {
      await this.startBackgroundService({ autoBootstrap: false });
    }
    const meta = await this.getMeta();
    return { ...meta, bootstrap };
  }

  async startBackgroundService(options = {}) {
    const t = this._target();
    if (!isLoopbackHost(t.hostname)) {
      throw new Error(`当前 ETDECK_URL (${t.origin}) 指向远端主机，无法在本机启动后台服务`);
    }
    if (await this._probeHealth()) return this.getMeta();

    const sd = await this._systemdStatus();
    if (sd.supported && sd.installed) {
      // Auto-repair legacy unit files that had quoted WorkingDirectory="..."
      try {
        if (fs.existsSync(sd.unitPath) && /^WorkingDirectory="/m.test(fs.readFileSync(sd.unitPath, 'utf8'))) {
          return this.installSystemdService(options);
        }
      } catch {}
      await runCmd('systemctl', ['--user', 'start', SYSTEMD_UNIT_NAME], 10000);
      await this._waitReady(8000);
      return this.getMeta();
    }

    let bin = this._binary();
    let bootstrap = null;
    if (!fs.existsSync(bin)) {
      if (options.autoBootstrap !== false) {
        bootstrap = await bootstrapKernel({
          mode: 'auto',
          pluginRoot: this.pluginRoot,
          dataDir: this.dataDir,
          repo: this.releaseRepo,
          apiBase: this.releaseApiBase,
          mirror: String(options.mirror || '').trim(),
          skipExecCheck: this.skipExecCheck,
          skipEasyTierDownload: this.skipEasyTierDownload,
        });
        bin = this._binary();
      }
      if (!fs.existsSync(bin)) {
        throw new Error(`找不到 etdeck 二进制 (${bin})，请先在项目目录执行 ./scripts/build-all.sh`);
      }
    }
    const logDir = path.join(this.dataDir, 'logs');
    fs.mkdirSync(logDir, { recursive: true, mode: 0o700 });
    const logFd = fs.openSync(path.join(logDir, 'etdeck-serve.log'), 'a');
    try {
      const child = spawn(bin, ['serve', '--addr', formatHostPort(t.hostname, t.port), '--home', this.dataDir], {
        cwd: this.pluginRoot,
        env: { ...process.env, ETDECK_HOME: this.dataDir, ETDECK_BUNDLE_DIR: this._bundledDir() },
        detached: true,
        stdio: ['ignore', logFd, logFd],
        windowsHide: true,
      });
      child.unref();
    } finally {
      try { fs.closeSync(logFd); } catch {}
    }
    const ok = await this._waitReady(8000);
    if (!ok) {
      throw new Error(`已启动后台进程，但 ${t.origin} 暂未就绪，请检查 ${path.join(logDir, 'etdeck-serve.log')}`);
    }
    const meta = await this.getMeta();
    return bootstrap ? { ...meta, bootstrap } : meta;
  }

  async installSystemdService(options = {}) {
    if (process.platform !== 'linux') {
      throw new Error('仅 Linux 支持 systemd --user 常驻服务；其他平台可直接点击「启动后台服务」');
    }
    const t = this._target();
    if (!isLoopbackHost(t.hostname)) {
      throw new Error(`当前 ETDECK_URL (${t.origin}) 指向远端主机，无法安装本机 systemd 服务`);
    }
    let bin = this._binary();
    let bootstrap = null;
    if (!fs.existsSync(bin)) {
      if (options.autoBootstrap !== false) {
        bootstrap = await bootstrapKernel({
          mode: 'auto',
          pluginRoot: this.pluginRoot,
          dataDir: this.dataDir,
          repo: this.releaseRepo,
          apiBase: this.releaseApiBase,
          mirror: String(options.mirror || '').trim(),
          skipExecCheck: this.skipExecCheck,
          skipEasyTierDownload: this.skipEasyTierDownload,
        });
        bin = this._binary();
      }
      if (!fs.existsSync(bin)) {
        throw new Error(`找不到 etdeck 二进制 (${bin})`);
      }
    }
    const unitFile = this._unitPath();
    fs.mkdirSync(path.dirname(unitFile), { recursive: true });
    const unit = renderSystemdUnit({
      workingDir: this.pluginRoot,
      dataDir: this.dataDir,
      bundledDir: this._bundledDir(),
      bin,
      listenAddr: formatHostPort(t.hostname, t.port),
    });
    fs.writeFileSync(unitFile, unit, { mode: 0o644 });
    await runCmd('systemctl', ['--user', 'daemon-reload'], 8000);
    await runCmd('systemctl', ['--user', 'enable', SYSTEMD_UNIT_NAME], 8000);
    if (!(await this._probeHealth())) {
      await runCmd('systemctl', ['--user', 'start', SYSTEMD_UNIT_NAME], 10000);
      await this._waitReady(8000);
    }
    const meta = await this.getMeta();
    return bootstrap ? { ...meta, bootstrap } : meta;
  }

  async systemdAction(action) {
    if (process.platform !== 'linux') {
      throw new Error('仅 Linux 支持 systemd --user 管理');
    }
    if (action === 'uninstall') {
      await runCmd('systemctl', ['--user', 'disable', '--now', SYSTEMD_UNIT_NAME], 10000).catch(() => {});
      try { fs.unlinkSync(this._unitPath()); } catch {}
      await runCmd('systemctl', ['--user', 'daemon-reload'], 8000).catch(() => {});
      return this.getMeta();
    }
    if (action !== 'start' && action !== 'stop' && action !== 'restart') {
      throw new Error(`不支持的服务动作: ${action}`);
    }
    await runCmd('systemctl', ['--user', action, SYSTEMD_UNIT_NAME], 10000);
    if (action !== 'stop') await this._waitReady(8000);
    return this.getMeta();
  }

  _sendJson(res, status, payload) {
    if (res.headersSent) return;
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
    });
    res.end(JSON.stringify(payload));
  }

  _proxyToUpstream(req, res, upstreamPathWithQuery, rewrittenBodyBuf = null) {
    const t = this._target();
    // STRICT AUTH ISOLATION: Strip ALL DSH auth headers & cookies so DSH login is NEVER reused!
    const headers = {};
    for (const [k, v] of Object.entries(req.headers || {})) {
      const low = k.toLowerCase();
      if (
        low === 'host'
        || low === 'cookie'
        || low === 'authorization'
        || low === 'x-dsh-user'
        || low === 'x-dsh-token'
        || low === 'origin'
        || low === 'referer'
      ) {
        continue;
      }
      if (rewrittenBodyBuf && (low === 'content-length' || low === 'transfer-encoding' || low === 'content-type')) {
        continue;
      }
      if (v !== undefined) headers[k] = v;
    }
    headers.host = formatHostPort(t.hostname, t.port);
    if (rewrittenBodyBuf) {
      headers['content-type'] = 'application/json; charset=utf-8';
      headers['content-length'] = String(rewrittenBodyBuf.length);
    }

    const upReq = this._transport(t).request(
      {
        hostname: t.hostname,
        port: t.port,
        path: upstreamPathWithQuery,
        method: req.method,
        headers,
        timeout: 120000,
      },
      (upRes) => {
        res.writeHead(upRes.statusCode || 502, upRes.headers);
        upRes.pipe(res);
      },
    );
    upReq.on('error', (err) => {
      this._sendJson(res, 503, {
        ok: false,
        error: `本机独立 etdeck 服务 (${t.origin}) 未运行或连接中断: ${err.message}`,
      });
    });
    upReq.on('timeout', () => {
      upReq.destroy(new Error('请求超时'));
    });
    if (rewrittenBodyBuf) {
      upReq.end(rewrittenBodyBuf);
    } else {
      req.pipe(upReq);
    }
  }

  async handleHttp(req, res) {
    const rawUrl = req.url || '/';
    const qIdx = rawUrl.indexOf('?');
    const pathname = qIdx >= 0 ? rawUrl.slice(0, qIdx) : rawUrl;
    const search = qIdx >= 0 ? rawUrl.slice(qIdx) : '';
    const subPath = pathname.startsWith(API_PREFIX) ? pathname.slice(API_PREFIX.length) || '/' : pathname;

    try {
      if (subPath === '/meta' && req.method === 'GET') {
        this._sendJson(res, 200, { ok: true, data: await this.getMeta() });
        return;
      }
      if (subPath === '/service/bootstrap' && req.method === 'POST') {
        const body = await this._readJsonBody(req, 64 * 1024);
        this._sendJson(res, 200, { ok: true, data: await this.bootstrapService(body) });
        return;
      }
      if (subPath === '/service/start' && req.method === 'POST') {
        const body = await this._readJsonBody(req, 64 * 1024);
        this._sendJson(res, 200, { ok: true, data: await this.startBackgroundService(body) });
        return;
      }
      if (subPath === '/service/install-systemd' && req.method === 'POST') {
        const body = await this._readJsonBody(req, 64 * 1024);
        this._sendJson(res, 200, { ok: true, data: await this.installSystemdService(body) });
        return;
      }
      if (subPath === '/service/restart' && req.method === 'POST') {
        this._sendJson(res, 200, { ok: true, data: await this.systemdAction('restart') });
        return;
      }
      if (subPath === '/service/stop' && req.method === 'POST') {
        this._sendJson(res, 200, { ok: true, data: await this.systemdAction('stop') });
        return;
      }
      if (subPath === '/service/uninstall' && req.method === 'POST') {
        this._sendJson(res, 200, { ok: true, data: await this.systemdAction('uninstall') });
        return;
      }

      if (/[\r\n\0\\]/.test(subPath) || /%2e|%2f/i.test(subPath) || subPath.includes('..')) {
        this._sendJson(res, 400, { ok: false, error: 'invalid request path' });
        return;
      }
      const normalizedSubPath = path.posix.normalize(subPath);

      let rewrittenBodyBuf = null;
      const canInjectRoute = req.method === 'POST'
        && (AUTH_SSH_INJECT_ROUTES.has(normalizedSubPath) || normalizedSubPath === AUTH_ACCOUNT_LOGIN_ROUTE);
      if (canInjectRoute) {
        let parsedBody;
        try {
          parsedBody = await this._readJsonBody(req, 512 * 1024);
        } catch (err) {
          this._sendJson(res, 400, { ok: false, error: err?.message || '无效的 JSON 请求体' });
          return;
        }
        try {
          const finalBody = await this._injectAuthHubIntoBody(normalizedSubPath, parsedBody);
          rewrittenBodyBuf = Buffer.from(JSON.stringify(finalBody), 'utf8');
        } catch (err) {
          const code = err && typeof err.statusCode === 'number' ? err.statusCode : 500;
          this._sendJson(res, code, {
            ok: false,
            code: err?.code || 'AUTH_INJECT_ERROR',
            error: err?.message || String(err),
          });
          return;
        }
      }

      this._proxyToUpstream(req, res, normalizedSubPath + search, rewrittenBodyBuf);
    } catch (err) {
      this._sendJson(res, 400, { ok: false, error: err?.message || String(err) });
    }
  }

  start() {
    const registerOn = (targetCtx) => {
      const webServer = typeof targetCtx.get === 'function' ? targetCtx.get('webServer') : targetCtx.webServer;
      if (!webServer || typeof webServer.register !== 'function') return;
      const dispose = webServer.register({
        kind: 'prefix',
        path: API_PREFIX,
        auth: 'required',
        handler: (req, res) => this.handleHttp(req, res),
      });
      if (typeof dispose === 'function') {
        this.routeDisposers.push(dispose);
      }
    };
    if (typeof this.ctx?.inject === 'function') {
      this.ctx.inject(['webServer'], (scoped) => registerOn(scoped));
    } else if (this.ctx) {
      registerOn(this.ctx);
    }
  }

  dispose() {
    this.disposed = true;
    while (this.routeDisposers.length > 0) {
      const fn = this.routeDisposers.pop();
      try { fn(); } catch {}
    }
    // Intentionally NEVER stops the independent etdeck serve process or EasyTier tunnels!
  }
}
