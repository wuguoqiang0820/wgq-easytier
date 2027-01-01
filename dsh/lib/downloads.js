/**
 * Cross-platform client download catalog for Android (arm64-v8a APK),
 * Linux, Windows, and macOS ETDeck offline bundles.
 *
 * Mirrors the `@wgq/dsh-rustdesk` download-center pattern:
 *   1. Custom per-platform mirror/direct URLs saved in `<dataDir>/downloads-config.json`
 *   2. Public GitHub Releases URLs (`https://github.com/<repo>/releases/latest/download/...`)
 *      with optional HTTPS mirror prefix
 *   3. Locally built artifacts streamed via `/api/etdeck/downloads/<platform>` with
 *      symlink rejection and lazy SHA-256 caching.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { applyMirror, DEFAULT_RELEASE_REPO } from './bootstrap.js';

export const DEFAULT_CLIENT_VERSION = '0.1.0';
export const DOWNLOAD_CONFIG_FILE = 'downloads-config.json';

const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const TAG_RE = /^v?[0-9A-Za-z][0-9A-Za-z._-]{0,63}$/;
const shaCache = new Map();

export const PLATFORM_ORDER = ['android', 'linux', 'windows', 'macos'];

export const PLATFORM_SPECS = {
  android: {
    id: 'android',
    name: 'Android 客户端 (ETDeck)',
    arch: 'arm64-v8a (APK)',
    version: DEFAULT_CLIENT_VERSION,
    releaseAsset: 'etdeck-android-arm64.apk',
    mimeType: 'application/vnd.android.package-archive',
    installHint:
      '支持 Android 8.0+ 手机/平板（独立账号 TOFU 指纹校验、固定虚拟 IP、TUN 全网互通及 No-TUN 22118 端口转发联动远程桌面）',
    localCandidates: (pluginRoot, dataDir) => [
      path.join(pluginRoot, 'dist', 'etdeck-android-arm64.apk'),
      path.join(pluginRoot, 'android', 'app', 'build', 'outputs', 'apk', 'release', 'etdeck-android-arm64.apk'),
      path.join(pluginRoot, 'android', 'app', 'build', 'outputs', 'apk', 'release', 'app-release.apk'),
      path.join(pluginRoot, 'android', 'app', 'build', 'outputs', 'apk', 'release', 'app-arm64-v8a-release.apk'),
      path.join(dataDir, 'downloads', 'etdeck-android-arm64.apk'),
    ],
  },
  linux: {
    id: 'linux',
    name: 'Linux 桌面 / 服务端',
    arch: 'x86_64 (.tar.gz 离线包)',
    version: DEFAULT_CLIENT_VERSION,
    releaseAsset: 'etdeck-bundle-linux-amd64.tar.gz',
    mimeType: 'application/gzip',
    installHint: '解压后运行 ./etdeck serve（内置 EasyTier 离线核心，亦可作为 DSH 插件独立后台服务）',
    localCandidates: (pluginRoot, dataDir) => [
      path.join(pluginRoot, 'dist', 'etdeck-bundle-linux-amd64.tar.gz'),
      path.join(dataDir, 'downloads', 'etdeck-bundle-linux-amd64.tar.gz'),
    ],
  },
  windows: {
    id: 'windows',
    name: 'Windows 客户端',
    arch: 'x64 (.zip 离线包)',
    version: DEFAULT_CLIENT_VERSION,
    releaseAsset: 'etdeck-bundle-windows-amd64.zip',
    mimeType: 'application/zip',
    installHint: '解压后运行 etdeck.exe serve 打开本地工作台，支持 TUN 全网互通与免管理员 No-TUN 端口转发',
    localCandidates: (pluginRoot, dataDir) => [
      path.join(pluginRoot, 'dist', 'etdeck-bundle-windows-amd64.zip'),
      path.join(dataDir, 'downloads', 'etdeck-bundle-windows-amd64.zip'),
    ],
  },
  macos: {
    id: 'macos',
    name: 'macOS 客户端',
    arch: 'Apple Silicon arm64 (.tar.gz)',
    version: DEFAULT_CLIENT_VERSION,
    releaseAsset: 'etdeck-bundle-darwin-arm64.tar.gz',
    mimeType: 'application/gzip',
    installHint: '解压后运行 ./etdeck serve（Apple Silicon M 系列，含内置 EasyTier 离线核心）',
    localCandidates: (pluginRoot, dataDir) => [
      path.join(pluginRoot, 'dist', 'etdeck-bundle-darwin-arm64.tar.gz'),
      path.join(dataDir, 'downloads', 'etdeck-bundle-darwin-arm64.tar.gz'),
    ],
  },
};

export function defaultDownloadConfig(defaultRepo = DEFAULT_RELEASE_REPO) {
  return {
    releaseRepo: defaultRepo || DEFAULT_RELEASE_REPO,
    releaseTag: 'latest',
    mirrorUrl: '',
    downloads: {
      android: '',
      linux: '',
      windows: '',
      macos: '',
    },
  };
}

export function validateRepo(raw) {
  const clean = String(raw || '')
    .trim()
    .replace(/^https?:\/\/github\.com\//i, '')
    .replace(/\/+$/, '');
  if (!clean) return '';
  if (!REPO_RE.test(clean) || clean.includes('..')) {
    throw new Error(`无效的 GitHub 仓库格式 (${raw})，应为 owner/repo`);
  }
  return clean;
}

export function validateTag(raw) {
  const clean = String(raw || '').trim();
  if (!clean || clean === 'latest') return 'latest';
  if (!TAG_RE.test(clean) || clean.includes('..')) {
    throw new Error(`无效的 Release Tag (${raw})`);
  }
  return clean;
}

export function validateMirrorUrl(raw) {
  const clean = String(raw || '').trim();
  if (!clean) return '';
  // Reuse bootstrap.js strict mirror validation (HTTPS only, no credentials/template/query/hash)
  applyMirror('https://github.com/test/test', clean);
  return clean;
}

export function validateCustomDownloadUrl(raw, label = '自定义直链') {
  const clean = String(raw || '').trim();
  if (!clean) return '';
  if (/[\s\r\n\0]/.test(clean)) {
    throw new Error(`${label}不能包含空白或控制字符`);
  }
  let u;
  try {
    u = new URL(clean);
  } catch {
    throw new Error(`${label}格式无效: ${clean}`);
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') {
    throw new Error(`${label}仅支持 http:// 或 https:// 协议`);
  }
  if (u.username || u.password) {
    throw new Error(`${label}不允许包含内嵌凭据`);
  }
  return u.toString();
}

export function readDownloadConfig(dataDir, defaultRepo = DEFAULT_RELEASE_REPO) {
  const fallback = defaultDownloadConfig(defaultRepo);
  const file = path.join(dataDir, DOWNLOAD_CONFIG_FILE);
  try {
    if (!fs.existsSync(file)) return fallback;
    const st = fs.lstatSync(file);
    if (!st.isFile() || st.isSymbolicLink()) return fallback;
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return fallback;
    let releaseRepo = fallback.releaseRepo;
    try {
      const r = validateRepo(parsed.releaseRepo);
      if (r) releaseRepo = r;
    } catch {}
    let releaseTag = fallback.releaseTag;
    try {
      releaseTag = validateTag(parsed.releaseTag);
    } catch {}
    let mirrorUrl = '';
    try {
      mirrorUrl = validateMirrorUrl(parsed.mirrorUrl);
    } catch {}
    const downloads = { ...fallback.downloads };
    if (parsed.downloads && typeof parsed.downloads === 'object') {
      for (const id of PLATFORM_ORDER) {
        try {
          downloads[id] = validateCustomDownloadUrl(parsed.downloads[id]);
        } catch {
          downloads[id] = '';
        }
      }
    }
    return { releaseRepo, releaseTag, mirrorUrl, downloads };
  } catch {
    return fallback;
  }
}

export function writeDownloadConfig(dataDir, patch = {}, defaultRepo = DEFAULT_RELEASE_REPO) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
    throw new Error('无效的下载配置请求体');
  }
  const current = readDownloadConfig(dataDir, defaultRepo);
  const next = {
    releaseRepo: current.releaseRepo,
    releaseTag: current.releaseTag,
    mirrorUrl: current.mirrorUrl,
    downloads: { ...current.downloads },
  };
  if (patch.releaseRepo !== undefined) {
    const r = validateRepo(patch.releaseRepo);
    next.releaseRepo = r || defaultRepo || DEFAULT_RELEASE_REPO;
  }
  if (patch.releaseTag !== undefined) {
    next.releaseTag = validateTag(patch.releaseTag);
  }
  if (patch.mirrorUrl !== undefined) {
    next.mirrorUrl = validateMirrorUrl(patch.mirrorUrl);
  }
  if (patch.downloads !== undefined) {
    if (!patch.downloads || typeof patch.downloads !== 'object' || Array.isArray(patch.downloads)) {
      throw new Error('downloads 字段格式无效');
    }
    for (const id of PLATFORM_ORDER) {
      if (Object.prototype.hasOwnProperty.call(patch.downloads, id)) {
        next.downloads[id] = validateCustomDownloadUrl(patch.downloads[id], `${id} 自定义直链`);
      }
    }
  }

  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const file = path.join(dataDir, DOWNLOAD_CONFIG_FILE);
  const tmp = `${file}.${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch (err) {
    try { fs.unlinkSync(tmp); } catch {}
    throw err;
  }
  return next;
}

function getCachedSha256(filePath, st) {
  const key = `${filePath}:${st.size}:${st.mtimeMs}`;
  return shaCache.get(key) || null;
}

export async function computeSha256Async(filePath) {
  try {
    const st = fs.lstatSync(filePath);
    if (!st.isFile() || st.isSymbolicLink()) return null;
    const key = `${filePath}:${st.size}:${st.mtimeMs}`;
    if (shaCache.has(key)) return shaCache.get(key);
    const hash = crypto.createHash('sha256');
    await new Promise((resolve, reject) => {
      const s = fs.createReadStream(filePath);
      s.on('data', (chunk) => hash.update(chunk));
      s.on('end', resolve);
      s.on('error', reject);
    });
    const hex = hash.digest('hex');
    if (shaCache.size > 64) shaCache.clear();
    shaCache.set(key, hex);
    return hex;
  } catch {
    return null;
  }
}

export function buildGithubAssetUrl(repo, tag, filename, mirrorUrl = '') {
  const cleanRepo = validateRepo(repo || DEFAULT_RELEASE_REPO) || DEFAULT_RELEASE_REPO;
  const cleanTag = validateTag(tag || 'latest');
  const rawUrl =
    cleanTag === 'latest'
      ? `https://github.com/${cleanRepo}/releases/latest/download/${filename}`
      : `https://github.com/${cleanRepo}/releases/download/${encodeURIComponent(cleanTag)}/${filename}`;
  return mirrorUrl ? applyMirror(rawUrl, mirrorUrl) : rawUrl;
}

export function resolveLocalArtifact(platformId, { pluginRoot, dataDir }) {
  const spec = PLATFORM_SPECS[platformId];
  if (!spec) return null;
  for (const candidate of spec.localCandidates(pluginRoot, dataDir)) {
    try {
      const st = fs.lstatSync(candidate);
      if (!st.isFile() || st.isSymbolicLink() || st.size <= 0) continue;
      return {
        path: candidate,
        size: st.size,
        mtime: st.mtime.toISOString(),
        filename: spec.releaseAsset,
        mimeType: spec.mimeType,
        sha256: getCachedSha256(candidate, st),
      };
    } catch {}
  }
  return null;
}

export async function getDownloadCatalog({
  pluginRoot,
  dataDir,
  defaultRepo = DEFAULT_RELEASE_REPO,
  localUrlPrefix = '/api/etdeck/downloads',
  includeSha256 = false,
}) {
  const config = readDownloadConfig(dataDir, defaultRepo);
  const releasesPage = `https://github.com/${config.releaseRepo}/releases`;
  const items = [];

  for (const id of PLATFORM_ORDER) {
    const spec = PLATFORM_SPECS[id];
    const local = resolveLocalArtifact(id, { pluginRoot, dataDir });
    let sha256 = local?.sha256 || null;
    if (includeSha256 && local && !sha256) {
      sha256 = await computeSha256Async(local.path);
    }
    const githubUrl = buildGithubAssetUrl(config.releaseRepo, config.releaseTag, spec.releaseAsset, config.mirrorUrl);
    const customUrl = config.downloads[id] || '';
    items.push({
      id: spec.id,
      name: spec.name,
      arch: spec.arch,
      version: spec.version,
      filename: spec.releaseAsset,
      installHint: spec.installHint,
      downloadUrl: customUrl || githubUrl,
      githubUrl,
      customUrl,
      localAvailable: Boolean(local),
      localUrl: local ? `${localUrlPrefix}/${spec.id}` : null,
      localSize: local ? local.size : null,
      localUpdatedAt: local ? local.mtime : null,
      sha256,
    });
  }

  return {
    repo: config.releaseRepo,
    tag: config.releaseTag,
    mirrorUrl: config.mirrorUrl,
    releasesPage,
    config,
    items,
  };
}
