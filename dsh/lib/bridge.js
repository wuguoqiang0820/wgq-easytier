/**
 * Attach-first, zero-startup-overhead bridge between DeepSeek Harness (DSH)
 * and the independent local `etdeck serve` background service.
 *
 * Key invariants:
 * - Zero boot overhead: does NOT spawn child processes when DSH boots.
 * - Lifecycle decoupled: DSH restart or shutdown NEVER kills the independent
 *   `etdeck serve` daemon or running EasyTier shared-intranet tunnels.
 * - Strict authentication isolation: DSH `Cookie`, `Authorization`, and `X-DSH-*`
 *   headers are ALWAYS stripped before forwarding to `etdeck`. EasyTier login never
 *   reuses DSH credentials or sessions.
 */
import { execFile, spawn } from 'node:child_process';
import crypto from 'node:crypto';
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
import {
  getDownloadCatalog,
  PLATFORM_SPECS,
  resolveLocalArtifact,
  writeDownloadConfig,
} from './downloads.js';

const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
export const API_PREFIX = '/api/etdeck';
const DEFAULT_TARGET_URL = 'http://127.0.0.1:18510';
const SYSTEMD_UNIT_NAME = 'etdeck.service';
const PORT_NOTES_FILE = 'port-notes.json';
const FORBIDDEN_NOTE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const MAX_PORT_NOTE_SCOPES = 200;
const MAX_PORT_NOTES_PER_SCOPE = 500;
const AUTH_CONSUMER_ID = 'dsh-etdeck';
const MAX_KEY_FILE_BYTES = 64 * 1024;
const MAX_HEALTH_BODY_BYTES = 16 * 1024;

const AUTH_SSH_INJECT_ROUTES = new Map([
  ['/api/v1/deploy/scan', 'ssh.scan'],
  ['/api/v1/deploy/server', 'ssh.deploy'],
  ['/api/v1/deploy/uninstall', 'ssh.uninstall'],
  ['/api/v1/deploy/register-admin', 'ssh.register-admin'],
]);
const AUTH_ACCOUNT_LOGIN_ROUTE = '/api/v1/servers/login';

const HOP_BY_HOP_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'proxy-connection',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
]);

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

function quoteSystemdEnvArg(val) {
  const s = String(val ?? '');
  if (/[\r\n\0]/.test(s)) throw new Error('环境变量包含非法控制字符');
  return `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/%/g, '%%')}"`;
}

function quoteSystemdExecArg(val) {
  const s = String(val ?? '');
  if (/[\r\n\0]/.test(s)) throw new Error('命令行参数包含非法控制字符');
  // systemd ExecStart= expands $VAR / ${VAR} even inside double quotes, so escape $ -> $$.
  return `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/%/g, '%%').replace(/\$/g, () => '$$')}"`;
}

export function escapeSystemdPath(val) {
  const raw = String(val ?? '').trim();
  if (!raw || /[\r\n\0]/.test(raw)) throw new Error('路径包含非法控制字符');
  if (raw.endsWith('\\')) throw new Error('路径不能以反斜杠结尾');
  if (raw.startsWith('-') || raw.startsWith('~')) throw new Error('路径必须为绝对路径');
  const abs = path.resolve(raw);
  if (!path.isAbsolute(abs) || abs.endsWith('\\')) throw new Error('路径必须为有效绝对路径');
  return abs.replace(/%/g, '%%');
}

export function renderSystemdUnit({ workingDir, dataDir, bundledDir, bin, listenAddr }) {
  const absBin = path.resolve(String(bin || ''));
  const absDataDir = path.resolve(String(dataDir || ''));
  const absBundledDir = path.resolve(String(bundledDir || ''));
  if (!path.isAbsolute(absBin)) throw new Error('ExecStart 二进制路径必须为绝对路径');
  return [
    '[Unit]',
    'Description=wgq-easytier (ETDeck) local control plane and shared mesh client',
    'After=network-online.target',
    '',
    '[Service]',
    'Type=simple',
    `WorkingDirectory=${escapeSystemdPath(workingDir)}`,
    `Environment=${quoteSystemdEnvArg(`ETDECK_HOME=${absDataDir}`)}`,
    `Environment=${quoteSystemdEnvArg(`ETDECK_BUNDLE_DIR=${absBundledDir}`)}`,
    `ExecStart=${quoteSystemdExecArg(absBin)} serve --addr ${quoteSystemdExecArg(listenAddr)} --home ${quoteSystemdExecArg(absDataDir)}`,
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
        const msg = String(stderr || stdout || err.message || err).trim();
        const wrapped = new Error(msg || `${cmd} exited with error`);
        wrapped.code = err.code;
        reject(wrapped);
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
  const envHome = String(process.env.ETDECK_HOME || '').trim();
  if (envHome) {
    return path.resolve(expandHomeKeyPath(envHome));
  }
  return path.join(os.homedir(), '.etdeck');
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
  const managed = managedBundledDir(dataDir);
  if (listBundledTargets(managed).length > 0) {
    return managed;
  }
  const pluginBundled = path.join(rootDir, 'bin', 'bundled');
  if (listBundledTargets(pluginBundled).length > 0) {
    return pluginBundled;
  }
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
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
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
  const envBin = String(process.env.ETDECK_BIN || '').trim();
  if (envBin) {
    try {
      if (fs.statSync(envBin).isFile()) return envBin;
    } catch {}
  }
  const ext = process.platform === 'win32' ? '.exe' : '';
  const goos = mapGoOS();
  const goarch = mapGoArch();
  const candidates = [
    managedBinaryPath(dataDir),
    path.join(rootDir, 'bin', `etdeck${ext}`),
    path.join(rootDir, 'dist', `etdeck-${goos}-${goarch}${ext}`),
    path.join(rootDir, `etdeck${ext}`),
  ];
  for (const cand of candidates) {
    try {
      if (fs.statSync(cand).isFile()) return cand;
    } catch {}
  }
  return candidates[0];
}

export class EtdeckBridge {
  constructor(ctx, options = {}) {
    this.ctx = ctx;
    this.pluginRoot = options.pluginRoot || PLUGIN_ROOT;
    this.dataDir = path.resolve(expandHomeKeyPath(options.dataDir || resolveEtdeckHome()));
    this.binaryOverride = options.binary || '';
    this.targetOverride = options.targetUrl || '';
    this.apiTokenOverride = options.apiToken || '';
    this.releaseRepo = options.releaseRepo || process.env.ETDECK_RELEASE_REPO || DEFAULT_RELEASE_REPO;
    this.releaseApiBase = options.releaseApiBase || process.env.ETDECK_RELEASE_API_BASE || 'https://api.github.com';
    this.skipExecCheck = Boolean(options.skipExecCheck);
    this.skipEasyTierDownload = Boolean(options.skipEasyTierDownload);
    this.routeDisposers = [];
    this.disposed = false;
    this._lifecycleLock = Promise.resolve();
  }

  _withLifecycleLock(fn) {
    const run = this._lifecycleLock.then(fn, fn);
    this._lifecycleLock = run.catch(() => {});
    return run;
  }

  _target() {
    return resolveTargetUrl(this.targetOverride);
  }

  _binary() {
    if (this.binaryOverride) {
      try {
        if (fs.statSync(this.binaryOverride).isFile()) return this.binaryOverride;
      } catch {}
    }
    return resolveEtdeckBinary(this.pluginRoot, this.dataDir);
  }

  _bundledDir() {
    return resolveBundledDir(this.pluginRoot, this.dataDir);
  }

  _localApiToken() {
    const explicit = String(this.apiTokenOverride || process.env.ETDECK_API_TOKEN || '').trim();
    if (explicit) return explicit;
    try {
      const tokenPath = path.join(this.dataDir, 'api.token');
      const st = fs.statSync(tokenPath);
      if (st.isFile() && st.size <= 4096) {
        return fs.readFileSync(tokenPath, 'utf8').trim();
      }
    } catch {}
    return '';
  }

  _transport(t) {
    return t.protocol === 'https:' ? https : http;
  }

  _unitPath() {
    return path.join(os.homedir(), '.config', 'systemd', 'user', SYSTEMD_UNIT_NAME);
  }

  _portNotesPath() {
    return path.join(this.dataDir, PORT_NOTES_FILE);
  }

  readPortNotes() {
    const out = Object.create(null);
    try {
      const raw = fs.readFileSync(this._portNotesPath(), 'utf8');
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        for (const [scope, entries] of Object.entries(parsed)) {
          if (!scope || FORBIDDEN_NOTE_KEYS.has(scope) || !entries || typeof entries !== 'object' || Array.isArray(entries)) {
            continue;
          }
          const cleanEntries = Object.create(null);
          for (const [k, v] of Object.entries(entries)) {
            if (!k || FORBIDDEN_NOTE_KEYS.has(k) || typeof v !== 'string') continue;
            const trimmed = v.trim().slice(0, 240);
            if (trimmed) cleanEntries[k] = trimmed;
          }
          if (Object.keys(cleanEntries).length) {
            out[scope] = cleanEntries;
          }
        }
      }
    } catch {}
    return JSON.parse(JSON.stringify(out));
  }

  updatePortNote(patch = {}) {
    const scope = String(patch?.scope || '').trim();
    const key = String(patch?.key || '').trim();
    const note = String(patch?.note ?? '').replace(/[\r\n\0]+/g, ' ').trim();
    if (!scope || scope.length > 128 || /[\r\n\0]/.test(scope) || FORBIDDEN_NOTE_KEYS.has(scope)) {
      throw new Error('无效的服务器作用域标识');
    }
    if (!key || key.length > 128 || /[\r\n\0]/.test(key) || FORBIDDEN_NOTE_KEYS.has(key)) {
      throw new Error('无效的端口标识');
    }
    if (note.length > 240) {
      throw new Error('端口用途说明不能超过 240 个字符');
    }
    const all = this.readPortNotes();
    const existedScope = Boolean(all[scope] && typeof all[scope] === 'object');
    const bucket = existedScope ? { ...all[scope] } : {};
    if (note) {
      if (!existedScope && Object.keys(all).length >= MAX_PORT_NOTE_SCOPES) {
        throw new Error(`端口用途作用域数量已达上限 (${MAX_PORT_NOTE_SCOPES})`);
      }
      if (!Object.prototype.hasOwnProperty.call(bucket, key) && Object.keys(bucket).length >= MAX_PORT_NOTES_PER_SCOPE) {
        throw new Error(`单服务器端口用途备注数量已达上限 (${MAX_PORT_NOTES_PER_SCOPE})`);
      }
      bucket[key] = note;
    } else {
      delete bucket[key];
    }
    if (Object.keys(bucket).length) {
      all[scope] = bucket;
    } else {
      delete all[scope];
    }
    fs.mkdirSync(this.dataDir, { recursive: true, mode: 0o700 });
    const notesPath = this._portNotesPath();
    const tmpPath = `${notesPath}.${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    try {
      fs.writeFileSync(tmpPath, `${JSON.stringify(all, null, 2)}\n`, { mode: 0o600 });
      fs.renameSync(tmpPath, notesPath);
    } catch (err) {
      try { fs.unlinkSync(tmpPath); } catch {}
      throw err;
    }
    return all;
  }

  _probeHealth() {
    const t = this._target();
    return new Promise((resolve) => {
      let settled = false;
      const done = (val) => {
        if (settled) return;
        settled = true;
        clearTimeout(wallTimer);
        resolve(val);
      };
      const req = this._transport(t).request(
        {
          hostname: t.hostname,
          port: t.port,
          path: '/api/v1/health',
          method: 'GET',
          headers: { host: formatHostPort(t.hostname, t.port) },
          timeout: 1800,
        },
        (res) => {
          const chunks = [];
          let total = 0;
          res.on('data', (c) => {
            total += c.length;
            if (total > MAX_HEALTH_BODY_BYTES) {
              res.destroy();
              done(null);
              return;
            }
            chunks.push(c);
          });
          res.on('end', () => {
            try {
              const j = JSON.parse(Buffer.concat(chunks).toString('utf8'));
              if (res.statusCode === 200 && j && j.ok) {
                done(j.data || j);
                return;
              }
            } catch {}
            done(null);
          });
          res.on('error', () => done(null));
          res.on('close', () => {
            if (!res.complete) done(null);
          });
        },
      );
      const wallTimer = setTimeout(() => {
        req.destroy();
        done(null);
      }, 2200);
      req.on('error', () => done(null));
      req.on('timeout', () => {
        req.destroy();
        done(null);
      });
      req.end();
    });
  }

  async _systemdStatus() {
    const unitFile = this._unitPath();
    if (process.platform !== 'linux') {
      return { supported: false, installed: false, active: false, enabled: false, unitName: SYSTEMD_UNIT_NAME, unitPath: unitFile };
    }
    const installed = fs.existsSync(unitFile);
    try {
      // Probe systemd user bus availability directly (do NOT swallow ENOENT / D-Bus failures).
      await runCmd('systemctl', ['--user', 'show-environment'], 3000);
    } catch {
      return { supported: false, installed, active: false, enabled: false, unitName: SYSTEMD_UNIT_NAME, unitPath: unitFile };
    }
    const { stdout: act } = await runCmd('systemctl', ['--user', 'is-active', SYSTEMD_UNIT_NAME], 3000).catch(() => ({ stdout: 'inactive' }));
    const { stdout: en } = await runCmd('systemctl', ['--user', 'is-enabled', SYSTEMD_UNIT_NAME], 3000).catch(() => ({ stdout: 'disabled' }));
    return {
      supported: true,
      installed,
      active: act.trim() === 'active',
      enabled: en.trim() === 'enabled',
      unitName: SYSTEMD_UNIT_NAME,
      unitPath: unitFile,
    };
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
    try {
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
    } catch {
      return {
        available: false,
        state: 'error',
        unlocked: false,
        expiresAt: null,
        sshHosts: [],
        accounts: [],
      };
    }
  }

  async _injectAuthHubIntoBody(normalizedSubPath, body) {
    if (!body || typeof body !== 'object') return body;
    const t = this._target();
    const wantsInject = Boolean(body.sshProfileId || body.accountProfileId || body.adminAccountProfileId);
    if (wantsInject && !isLoopbackHost(t.hostname) && t.protocol !== 'https:') {
      throw Object.assign(new Error('安全策略限制：禁止向非本机明文 HTTP 上游传输凭据中心密钥'), {
        statusCode: 400,
        code: 'INSECURE_TARGET',
      });
    }

    const next = { ...body };
    let injectedSshHost = '';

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
        let st;
        try {
          st = fs.statSync(expanded);
        } catch {
          throw Object.assign(new Error('凭据中心引用的私钥文件不存在或不可读'), {
            statusCode: 400,
            code: 'AUTH_KEY_FILE_MISSING',
          });
        }
        if (!st.isFile() || st.size > MAX_KEY_FILE_BYTES) {
          throw Object.assign(new Error('凭据中心引用的私钥文件类型无效或超过大小上限'), {
            statusCode: 400,
            code: 'AUTH_KEY_FILE_INVALID',
          });
        }
        effectiveKeyPem = fs.readFileSync(expanded, 'utf8');
      }

      // Clear all caller-supplied SSH auth/host-key fields before injecting vault values.
      delete next.sshProfileId;
      delete next.sshPassword;
      delete next.sshKey;
      delete next.sshKeyPass;
      delete next.sshInsecure;
      delete next.useLocalAgent;

      injectedSshHost = String(resolved.host || '').trim();
      next.host = injectedSshHost;
      next.sshPort = Number(resolved.port) || 22;
      next.sshUser = String(resolved.user || 'root').trim() || 'root';
      if (resolved.password) next.sshPassword = String(resolved.password);
      if (effectiveKeyPem) next.sshKey = effectiveKeyPem;
      if (resolved.passphrase) next.sshKeyPass = String(resolved.passphrase);
      if (resolved.sudoPassword && !next.sudoPassword) next.sudoPassword = String(resolved.sudoPassword);
      next.sshInsecure = Boolean(resolved.insecureIgnoreHostKey);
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
      if (parsedEp.host) {
        // When the vault account binds a specific endpoint, ALWAYS enforce it and reject conflicting targets.
        const reqEp = parseAccountEndpoint(next.endpoint || next.host);
        if (reqEp.host && reqEp.host.toLowerCase() !== parsedEp.host.toLowerCase()) {
          throw Object.assign(new Error(`凭据绑定地址为 ${parsedEp.host}，拒绝将其凭据发送到 ${reqEp.host}`), {
            statusCode: 403,
            code: 'AUTH_ENDPOINT_MISMATCH',
          });
        }
        next.endpoint = parsedEp.endpoint;
        next.host = parsedEp.host;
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
      if (!injectedSshHost) {
        throw Object.assign(new Error('安全策略限制：向 SSH 部署注入凭据中心管理员密码时必须同时使用凭据中心 SSH 主机'), {
          statusCode: 403,
          code: 'AUTH_SSH_PROFILE_REQUIRED',
        });
      }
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
      const parsedEp = parseAccountEndpoint(resolved.endpoint);
      if (parsedEp.host && parsedEp.host.toLowerCase() !== injectedSshHost.toLowerCase()) {
        throw Object.assign(new Error(`管理员凭据绑定主机 (${parsedEp.host}) 与目标 SSH 主机 (${injectedSshHost}) 不一致`), {
          statusCode: 403,
          code: 'AUTH_ENDPOINT_MISMATCH',
        });
      }
      delete next.adminAccountProfileId;
      next.adminUser = String(resolved.username || '').trim();
      next.adminPass = String(resolved.password || '');
    }

    // 4. Optional Account+Password injection for SSH admin registration
    if (normalizedSubPath === '/api/v1/deploy/register-admin' && next.accountProfileId) {
      if (!injectedSshHost) {
        throw Object.assign(new Error('安全策略限制：向 SSH 注册注入凭据中心密码时必须同时使用凭据中心 SSH 主机'), {
          statusCode: 403,
          code: 'AUTH_SSH_PROFILE_REQUIRED',
        });
      }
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
      const parsedEp = parseAccountEndpoint(resolved.endpoint);
      if (parsedEp.host && parsedEp.host.toLowerCase() !== injectedSshHost.toLowerCase()) {
        throw Object.assign(new Error(`账号凭据绑定主机 (${parsedEp.host}) 与目标 SSH 主机 (${injectedSshHost}) 不一致`), {
          statusCode: 403,
          code: 'AUTH_ENDPOINT_MISMATCH',
        });
      }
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
      let settled = false;
      const fail = (err) => {
        if (settled) return;
        settled = true;
        reject(err);
      };
      const succeed = (val) => {
        if (settled) return;
        settled = true;
        resolve(val);
      };
      req.on('data', (chunk) => {
        if (settled) return;
        total += chunk.length;
        if (total > maxBytes) {
          req.pause();
          fail(Object.assign(new Error('请求体过大'), { statusCode: 413 }));
          return;
        }
        chunks.push(chunk);
      });
      req.on('end', () => {
        if (settled) return;
        const text = Buffer.concat(chunks).toString('utf8').trim();
        if (!text) {
          succeed({});
          return;
        }
        try {
          succeed(JSON.parse(text));
        } catch {
          fail(Object.assign(new Error('无效的 JSON 请求体'), { statusCode: 400 }));
        }
      });
      req.on('aborted', () => fail(Object.assign(new Error('请求被客户端中止'), { statusCode: 499 })));
      req.on('error', (err) => fail(err));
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
    return this._withLifecycleLock(async () => {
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
        await this._installSystemdServiceUnlocked({ autoBootstrap: false });
      } else if (options.startAfter !== false) {
        await this._startBackgroundServiceUnlocked({ autoBootstrap: false });
      }
      const meta = await this.getMeta();
      return { ...meta, bootstrap };
    });
  }

  async startBackgroundService(options = {}) {
    return this._withLifecycleLock(() => this._startBackgroundServiceUnlocked(options));
  }

  async _startBackgroundServiceUnlocked(options = {}) {
    const t = this._target();
    if (!isLoopbackHost(t.hostname)) {
      throw new Error(`当前 ETDECK_URL (${t.origin}) 指向远端主机，无法在本机启动后台服务`);
    }
    if (await this._probeHealth()) return this.getMeta();

    const sd = await this._systemdStatus();
    if (sd.supported && sd.installed) {
      // Auto-repair legacy unit files that had quoted WorkingDirectory="..."
      try {
        if (sd.unitPath && fs.existsSync(sd.unitPath) && /^WorkingDirectory="/m.test(fs.readFileSync(sd.unitPath, 'utf8'))) {
          return this._installSystemdServiceUnlocked(options);
        }
      } catch {}
      await runCmd('systemctl', ['--user', 'start', SYSTEMD_UNIT_NAME], 10000);
      const ok = await this._waitReady(8000);
      if (!ok) {
        throw new Error(`systemd 已触发启动 ${SYSTEMD_UNIT_NAME}，但 ${t.origin} 未就绪`);
      }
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
      await new Promise((resolve, reject) => {
        child.once('error', (err) => reject(new Error(`启动 etdeck 进程失败: ${err.message}`)));
        child.once('spawn', () => resolve());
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
    return this._withLifecycleLock(() => this._installSystemdServiceUnlocked(options));
  }

  async _installSystemdServiceUnlocked(options = {}) {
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
    const tmpUnit = `${unitFile}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    try {
      fs.writeFileSync(tmpUnit, unit, { mode: 0o644 });
      fs.renameSync(tmpUnit, unitFile);
    } catch (err) {
      try { fs.unlinkSync(tmpUnit); } catch {}
      throw err;
    }
    await runCmd('systemctl', ['--user', 'daemon-reload'], 8000);
    await runCmd('systemctl', ['--user', 'enable', SYSTEMD_UNIT_NAME], 8000);
    const sd = await this._systemdStatus();
    if (sd.active) {
      await runCmd('systemctl', ['--user', 'restart', SYSTEMD_UNIT_NAME], 10000);
    } else if (!(await this._probeHealth())) {
      await runCmd('systemctl', ['--user', 'start', SYSTEMD_UNIT_NAME], 10000);
    }
    const ok = await this._waitReady(8000);
    if (!ok) {
      throw new Error(`systemd 服务 ${SYSTEMD_UNIT_NAME} 已安装，但 ${t.origin} 未就绪`);
    }
    const meta = await this.getMeta();
    return bootstrap ? { ...meta, bootstrap } : meta;
  }

  async systemdAction(action) {
    return this._withLifecycleLock(async () => {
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
      if (action !== 'stop') {
        const ok = await this._waitReady(8000);
        if (!ok) {
          throw new Error(`systemd ${action} ${SYSTEMD_UNIT_NAME} 完成，但服务未就绪`);
        }
      }
      return this.getMeta();
    });
  }

  _sendJson(res, status, payload) {
    if (res.headersSent || res.writableEnded) return;
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    });
    res.end(JSON.stringify(payload));
  }

  _proxyToUpstream(req, res, upstreamPathWithQuery, rewrittenBodyBuf = null) {
    const t = this._target();
    // STRICT AUTH ISOLATION: Strip ALL DSH auth headers, cookies, forwarding, and hop-by-hop headers!
    const connectionTokens = new Set(
      String(req.headers?.connection || '')
        .split(',')
        .map((s) => s.trim().toLowerCase())
        .filter(Boolean),
    );
    const headers = {};
    for (const [k, v] of Object.entries(req.headers || {})) {
      const low = k.toLowerCase();
      if (
        low === 'host'
        || low === 'cookie'
        || low === 'authorization'
        || low === 'origin'
        || low === 'referer'
        || low.startsWith('x-dsh-')
        || low.startsWith('x-forwarded-')
        || low.startsWith('sec-fetch-')
        || HOP_BY_HOP_HEADERS.has(low)
        || connectionTokens.has(low)
      ) {
        continue;
      }
      if (rewrittenBodyBuf && (low === 'content-length' || low === 'transfer-encoding' || low === 'content-type')) {
        continue;
      }
      if (v !== undefined) headers[k] = v;
    }
    headers.host = formatHostPort(t.hostname, t.port);
    const localToken = this._localApiToken();
    if (localToken) {
      headers['x-etdeck-token'] = localToken;
    }
    if (rewrittenBodyBuf) {
      headers['content-type'] = 'application/json; charset=utf-8';
      headers['content-length'] = String(rewrittenBodyBuf.length);
    }

    let activeUpRes = null;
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
        activeUpRes = upRes;
        // Strip Set-Cookie, CORS, and hop-by-hop headers from upstream responses to protect DSH origin.
        const resConnTokens = new Set(
          String(upRes.headers?.connection || '')
            .split(',')
            .map((s) => s.trim().toLowerCase())
            .filter(Boolean),
        );
        const safeResHeaders = { 'x-content-type-options': 'nosniff' };
        for (const [rk, rv] of Object.entries(upRes.headers || {})) {
          const low = rk.toLowerCase();
          if (
            low === 'set-cookie'
            || low.startsWith('access-control-')
            || HOP_BY_HOP_HEADERS.has(low)
            || resConnTokens.has(low)
          ) {
            continue;
          }
          if (rv !== undefined) safeResHeaders[rk] = rv;
        }
        upRes.on('error', () => {
          if (!res.destroyed) res.destroy();
        });
        if (!res.headersSent) {
          res.writeHead(upRes.statusCode || 502, safeResHeaders);
        }
        upRes.pipe(res);
      },
    );
    upReq.on('error', (err) => {
      if (res.headersSent) {
        if (!res.destroyed) res.destroy();
        return;
      }
      this._sendJson(res, 503, {
        ok: false,
        error: `本机独立 etdeck 服务 (${t.origin}) 未运行或连接中断: ${err.message}`,
      });
    });
    upReq.on('timeout', () => {
      upReq.destroy(new Error('请求超时'));
    });
    req.on('error', () => {
      upReq.destroy();
    });
    res.on('close', () => {
      if (!res.writableEnded) {
        upReq.destroy();
        if (activeUpRes) activeUpRes.destroy();
      }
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

    if (pathname !== API_PREFIX && !pathname.startsWith(`${API_PREFIX}/`)) {
      this._sendJson(res, 404, { ok: false, error: 'not found' });
      return;
    }
    const subPath = pathname.slice(API_PREFIX.length) || '/';

    try {
      if (subPath === '/meta' && req.method === 'GET') {
        this._sendJson(res, 200, { ok: true, data: await this.getMeta() });
        return;
      }
      if (subPath === '/port-notes' && req.method === 'GET') {
        this._sendJson(res, 200, { ok: true, data: this.readPortNotes() });
        return;
      }
      if (subPath === '/port-notes' && (req.method === 'PUT' || req.method === 'POST')) {
        try {
          const body = await this._readJsonBody(req, 64 * 1024);
          this._sendJson(res, 200, { ok: true, data: this.updatePortNote(body) });
        } catch (err) {
          this._sendJson(res, 400, { ok: false, error: err?.message || '无效的端口备注请求' });
        }
        return;
      }
      if (subPath === '/downloads' && req.method === 'GET') {
        const sp = new URLSearchParams(search.startsWith('?') ? search.slice(1) : search);
        const catalog = await getDownloadCatalog({
          pluginRoot: this.pluginRoot,
          dataDir: this.dataDir,
          defaultRepo: this.releaseRepo,
          localUrlPrefix: `${API_PREFIX}/downloads`,
          includeSha256: sp.get('sha256') === '1',
        });
        this._sendJson(res, 200, { ok: true, data: catalog });
        return;
      }
      if (subPath === '/downloads/config' && (req.method === 'PUT' || req.method === 'POST' || req.method === 'PATCH')) {
        try {
          const body = await this._readJsonBody(req, 64 * 1024);
          writeDownloadConfig(this.dataDir, body, this.releaseRepo);
          const catalog = await getDownloadCatalog({
            pluginRoot: this.pluginRoot,
            dataDir: this.dataDir,
            defaultRepo: this.releaseRepo,
            localUrlPrefix: `${API_PREFIX}/downloads`,
            includeSha256: false,
          });
          this._sendJson(res, 200, { ok: true, data: catalog });
        } catch (err) {
          this._sendJson(res, 400, { ok: false, error: err?.message || '无效的下载源配置' });
        }
        return;
      }
      const dlMatch = subPath.match(/^\/downloads\/([a-z0-9]+)$/);
      if (dlMatch && req.method === 'GET') {
        const platformId = dlMatch[1];
        if (!Object.prototype.hasOwnProperty.call(PLATFORM_SPECS, platformId)) {
          this._sendJson(res, 404, { ok: false, error: `未知的客户端平台: ${platformId}` });
          return;
        }
        const local = resolveLocalArtifact(platformId, {
          pluginRoot: this.pluginRoot,
          dataDir: this.dataDir,
        });
        if (!local) {
          this._sendJson(res, 404, {
            ok: false,
            error: `本机未找到 ${platformId} 安装包，请先执行构建脚本或使用 GitHub Releases 下载`,
          });
          return;
        }
        res.writeHead(200, {
          'Content-Type': local.mimeType,
          'Content-Length': String(local.size),
          'Content-Disposition': `attachment; filename="${local.filename}"`,
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
        });
        const stream = fs.createReadStream(local.path);
        stream.on('error', () => {
          if (!res.headersSent) this._sendJson(res, 500, { ok: false, error: '读取本地安装包失败' });
          else res.destroy();
        });
        res.on('close', () => {
          if (!res.writableEnded) stream.destroy();
        });
        stream.pipe(res);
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

      if (
        /[\r\n\0\\]/.test(subPath)
        || /[\r\n\0]/.test(search)
        || /%2e|%2f|%5c|%00|%0d|%0a/i.test(subPath)
        || /%00|%0d|%0a/i.test(search)
        || subPath.includes('..')
      ) {
        this._sendJson(res, 400, { ok: false, error: 'invalid request path' });
        return;
      }
      const normalizedSubPath = path.posix.normalize(subPath);
      // Strictly limit proxying to /api/v1/* — NEVER serve upstream standalone HTML/JS UI on DSH origin!
      if (normalizedSubPath !== '/api/v1' && !normalizedSubPath.startsWith('/api/v1/')) {
        this._sendJson(res, 404, { ok: false, error: '仅允许代理 /api/v1/* 接口' });
        return;
      }

      let rewrittenBodyBuf = null;
      const canInjectRoute = req.method === 'POST'
        && (AUTH_SSH_INJECT_ROUTES.has(normalizedSubPath) || normalizedSubPath === AUTH_ACCOUNT_LOGIN_ROUTE);
      if (canInjectRoute) {
        let parsedBody;
        try {
          parsedBody = await this._readJsonBody(req, 512 * 1024);
        } catch (err) {
          const code = err && typeof err.statusCode === 'number' ? err.statusCode : 400;
          this._sendJson(res, code, { ok: false, error: err?.message || '无效的 JSON 请求体' });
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
      const code = err && typeof err.statusCode === 'number' ? err.statusCode : 400;
      this._sendJson(res, code, { ok: false, error: err?.message || String(err) });
    }
  }

  start() {
    const registerOn = (targetCtx) => {
      if (this.disposed) return;
      const webServer = typeof targetCtx.get === 'function' ? targetCtx.get('webServer') : targetCtx.webServer;
      if (!webServer || typeof webServer.register !== 'function') return;
      const dispose = webServer.register({
        kind: 'prefix',
        path: API_PREFIX,
        auth: 'required',
        handler: (req, res) => this.handleHttp(req, res),
      });
      if (typeof dispose === 'function') {
        if (this.disposed) {
          try { dispose(); } catch {}
          return;
        }
        this.routeDisposers.push(dispose);
        if (targetCtx !== this.ctx && typeof targetCtx.effect === 'function') {
          targetCtx.effect(() => () => {
            try { dispose(); } catch {}
          });
        }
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
