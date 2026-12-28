import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const DEFAULT_RELEASE_REPO = 'wuguoqiang0820/wgq-easytier';
export const DEFAULT_EASYTIER_VERSION = '2.7.2';
const MAX_ARCHIVE_BYTES = 256 * 1024 * 1024;

export function mapGoOS(platform = process.platform) {
  if (platform === 'win32') return 'windows';
  if (platform === 'darwin') return 'darwin';
  return 'linux';
}

export function mapGoArch(arch = process.arch) {
  if (arch === 'x64') return 'amd64';
  if (arch === 'arm64') return 'arm64';
  if (arch === 'ia32') return '386';
  return arch;
}

function mapEasyTierArch(goarch) {
  if (goarch === 'amd64') return 'x86_64';
  if (goarch === 'arm64') return 'aarch64';
  return goarch;
}

export function expectedAssetName(platform = process.platform, arch = process.arch) {
  const goos = mapGoOS(platform);
  const goarch = mapGoArch(arch);
  const ext = platform === 'win32' ? '.exe' : '';
  return `etdeck-${goos}-${goarch}${ext}`;
}

export function expectedBundleAssetName(platform = process.platform, arch = process.arch) {
  const goos = mapGoOS(platform);
  const goarch = mapGoArch(arch);
  const ext = goos === 'windows' ? '.zip' : '.tar.gz';
  return `etdeck-bundle-${goos}-${goarch}${ext}`;
}

export function managedBinaryPath(dataDir, platform = process.platform) {
  const ext = platform === 'win32' ? '.exe' : '';
  return path.join(dataDir, 'bin', `etdeck${ext}`);
}

export function managedBundledDir(dataDir) {
  return path.join(dataDir, 'bundled');
}

function execFileAsync(cmd, args, opts = {}) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { encoding: 'utf8', ...opts }, (err, stdout, stderr) => {
      if (err) {
        const msg = String(stderr || stdout || err.message || err).trim();
        reject(new Error(msg || `${cmd} exited with error`));
        return;
      }
      resolve({ stdout: String(stdout || ''), stderr: String(stderr || '') });
    });
  });
}

export function hasCommandOnPath(cmdName) {
  const isWin = process.platform === 'win32';
  const names = isWin ? [cmdName, `${cmdName}.exe`, `${cmdName}.cmd`] : [cmdName];
  const dirs = String(process.env.PATH || '').split(path.delimiter).filter(Boolean);
  for (const dir of dirs) {
    for (const n of names) {
      const full = path.join(dir, n);
      try {
        if (fs.existsSync(full) && fs.statSync(full).isFile()) return true;
      } catch {}
    }
  }
  return false;
}

export function canBuildFromSource(pluginRoot) {
  try {
    return fs.existsSync(path.join(pluginRoot, 'cmd', 'etdeck', 'main.go')) && hasCommandOnPath('go');
  } catch {
    return false;
  }
}

export function applyMirror(url, mirror) {
  const m = String(mirror || '').trim();
  if (!m) return url;
  if (!/^https?:\/\//i.test(m)) return url;
  if (m.includes('{url}')) {
    return m.replace(/\{url\}/g, url);
  }
  const clean = m.endsWith('/') ? m : `${m}/`;
  return `${clean}${url}`;
}

async function fetchJSON(url, timeoutMs = 15000) {
  const res = await fetch(url, {
    headers: {
      Accept: 'application/vnd.github+json',
      'User-Agent': 'dsh-etdeck-plugin',
    },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) {
    const txt = await res.text().catch(() => '');
    throw new Error(`HTTP ${res.status} (${url}): ${txt.slice(0, 160)}`);
  }
  return res.json();
}

async function fetchText(url, timeoutMs = 15000) {
  const res = await fetch(url, {
    headers: { 'User-Agent': 'dsh-etdeck-plugin' },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} (${url})`);
  return res.text();
}

async function downloadToFileWithSha256(url, destPath, timeoutMs = 180000) {
  const res = await fetch(url, {
    headers: { 'User-Agent': 'dsh-etdeck-plugin' },
    redirect: 'follow',
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) {
    throw new Error(`下载失败 HTTP ${res.status} (${url})`);
  }
  const lenHeader = Number(res.headers.get('content-length') || 0);
  if (lenHeader > MAX_ARCHIVE_BYTES) {
    throw new Error(`文件过大 (${lenHeader} bytes)`);
  }
  const hash = crypto.createHash('sha256');
  const out = fs.createWriteStream(destPath, { mode: 0o755 });
  let written = 0;

  try {
    if (!res.body) throw new Error('响应体为空');
    for await (const chunk of res.body) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      written += buf.length;
      if (written > MAX_ARCHIVE_BYTES) {
        throw new Error(`下载体积超过上限 (${MAX_ARCHIVE_BYTES} bytes)`);
      }
      hash.update(buf);
      if (!out.write(buf)) {
        await new Promise((resolve) => out.once('drain', resolve));
      }
    }
    await new Promise((resolve, reject) => {
      out.end((err) => (err ? reject(err) : resolve()));
    });
  } catch (err) {
    try { out.destroy(); } catch {}
    try { fs.unlinkSync(destPath); } catch {}
    throw err;
  }

  if (written === 0) {
    try { fs.unlinkSync(destPath); } catch {}
    throw new Error('下载得到空文件');
  }
  return { bytes: written, sha256: hash.digest('hex') };
}

export function parseSha256Sums(text) {
  const map = new Map();
  for (const rawLine of String(text || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const m = line.match(/^([0-9a-fA-F]{64})\s+\*?(.+)$/);
    if (m) {
      const digest = m[1].toLowerCase();
      const name = path.posix.basename(m[2].trim().replace(/\\/g, '/'));
      map.set(name, digest);
    }
  }
  return map;
}

async function verifyExecutable(binPath, skipExecCheck = false) {
  if (process.platform !== 'win32') {
    fs.chmodSync(binPath, 0o755);
  }
  if (skipExecCheck) return;
  try {
    await execFileAsync(binPath, ['--help'], { timeout: 5000 });
  } catch (err) {
    throw new Error(`可执行文件校验失败: ${err.message}`);
  }
}

function copyDirRecursive(srcDir, dstDir) {
  fs.mkdirSync(dstDir, { recursive: true, mode: 0o755 });
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    const src = path.join(srcDir, entry.name);
    const dst = path.join(dstDir, entry.name);
    if (entry.isDirectory()) {
      copyDirRecursive(src, dst);
    } else if (entry.isFile()) {
      fs.copyFileSync(src, dst);
      if (process.platform !== 'win32') {
        try { fs.chmodSync(dst, 0o755); } catch {}
      }
    }
  }
}

function findFileRecursive(rootDir, targetNames) {
  const found = new Map();
  const want = new Set(targetNames);
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile() && want.has(entry.name) && !found.has(entry.name)) {
        found.set(entry.name, full);
      }
    }
  };
  walk(rootDir);
  return found;
}

async function extractArchive(archivePath, destDir) {
  fs.mkdirSync(destDir, { recursive: true });
  if (archivePath.endsWith('.tar.gz') || archivePath.endsWith('.tgz')) {
    await execFileAsync('tar', ['-xzf', archivePath, '-C', destDir], { timeout: 60000 });
    return;
  }
  if (archivePath.endsWith('.zip')) {
    if (process.platform === 'win32') {
      await execFileAsync('powershell', [
        '-NoProfile', '-Command',
        `Expand-Archive -LiteralPath '${archivePath.replace(/'/g, "''")}' -DestinationPath '${destDir.replace(/'/g, "''")}' -Force`,
      ], { timeout: 60000 });
      return;
    }
    if (hasCommandOnPath('unzip')) {
      await execFileAsync('unzip', ['-qo', archivePath, '-d', destDir], { timeout: 60000 });
      return;
    }
    if (hasCommandOnPath('python3')) {
      await execFileAsync('python3', [
        '-c',
        'import sys,zipfile; z=zipfile.ZipFile(sys.argv[1]); z.extractall(sys.argv[2]); z.close()',
        archivePath,
        destDir,
      ], { timeout: 60000 });
      return;
    }
    throw new Error('缺少 unzip / python3，无法解压 zip 归档');
  }
  throw new Error(`不支持的归档格式: ${path.basename(archivePath)}`);
}

export async function ensureEasyTierBundled(options) {
  const {
    dataDir,
    bundledDir = managedBundledDir(dataDir),
    version = DEFAULT_EASYTIER_VERSION,
    platform = process.platform,
    arch = process.arch,
    mirror = '',
    easytierBaseUrl = process.env.EASYTIER_RELEASE_BASE || 'https://github.com/EasyTier/EasyTier/releases/download',
  } = options;

  const goos = mapGoOS(platform);
  const goarch = mapGoArch(arch);
  const ext = goos === 'windows' ? '.exe' : '';
  const targetDir = path.join(bundledDir, `${goos}-${goarch}`);
  const coreDest = path.join(targetDir, `easytier-core${ext}`);
  const cliDest = path.join(targetDir, `easytier-cli${ext}`);

  if (fs.existsSync(coreDest)) {
    return { alreadyPresent: true, targetDir, corePath: coreDest, cliPath: fs.existsSync(cliDest) ? cliDest : '' };
  }

  const cleanVer = String(version || DEFAULT_EASYTIER_VERSION).replace(/^v/, '');
  const etArch = mapEasyTierArch(goarch);
  const asset = `easytier-${goos}-${etArch}-v${cleanVer}.zip`;
  const rawUrl = `${easytierBaseUrl.replace(/\/+$/, '')}/v${cleanVer}/${asset}`;
  const dlUrl = applyMirror(rawUrl, mirror);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'etdeck-et-'));
  const tmpZip = path.join(tmpDir, asset);
  const extractDir = path.join(tmpDir, 'out');
  try {
    await downloadToFileWithSha256(dlUrl, tmpZip, 180000);
    await extractArchive(tmpZip, extractDir);
    const coreName = `easytier-core${ext}`;
    const cliName = `easytier-cli${ext}`;
    const files = findFileRecursive(extractDir, [coreName, cliName]);
    const coreSrc = files.get(coreName);
    if (!coreSrc) {
      throw new Error(`归档 ${asset} 中未找到 ${coreName}`);
    }
    fs.mkdirSync(targetDir, { recursive: true, mode: 0o755 });
    fs.copyFileSync(coreSrc, coreDest);
    if (goos !== 'windows') fs.chmodSync(coreDest, 0o755);
    const cliSrc = files.get(cliName);
    if (cliSrc) {
      fs.copyFileSync(cliSrc, cliDest);
      if (goos !== 'windows') fs.chmodSync(cliDest, 0o755);
    }
    return { alreadyPresent: false, targetDir, corePath: coreDest, cliPath: cliSrc ? cliDest : '' };
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  }
}

export async function downloadReleaseBinary(options) {
  const {
    dataDir,
    repo = process.env.ETDECK_RELEASE_REPO || DEFAULT_RELEASE_REPO,
    apiBase = process.env.ETDECK_RELEASE_API_BASE || 'https://api.github.com',
    version = '',
    mirror = '',
    platform = process.platform,
    arch = process.arch,
    skipExecCheck = false,
    skipEasyTierDownload = false,
  } = options;

  const goos = mapGoOS(platform);
  const goarch = mapGoArch(arch);
  const ext = platform === 'win32' ? '.exe' : '';
  const bundleAssetName = expectedBundleAssetName(platform, arch);
  const binAssetName = expectedAssetName(platform, arch);

  const tag = version ? (version.startsWith('v') ? version : `v${version}`) : '';
  const metaUrl = tag
    ? `${apiBase.replace(/\/+$/, '')}/repos/${repo}/releases/tags/${encodeURIComponent(tag)}`
    : `${apiBase.replace(/\/+$/, '')}/repos/${repo}/releases/latest`;

  const release = await fetchJSON(metaUrl, 15000);
  const assets = Array.isArray(release.assets) ? release.assets : [];

  const bundleAsset = assets.find((a) => a && a.name === bundleAssetName);
  const binAsset = assets.find((a) => a && a.name === binAssetName);
  const chosenAsset = bundleAsset || binAsset;
  const isBundle = Boolean(bundleAsset);

  if (!chosenAsset || !chosenAsset.browser_download_url) {
    throw new Error(`Release ${release.tag_name || 'latest'} 中未找到适用于 ${goos}/${goarch} 的产物 (${bundleAssetName} 或 ${binAssetName})`);
  }

  const sumsAsset = assets.find((a) => a && /^sha256sums(\.txt)?$/i.test(String(a.name || '')));
  let expectedDigest = '';
  if (sumsAsset && sumsAsset.browser_download_url) {
    const sumsText = await fetchText(applyMirror(sumsAsset.browser_download_url, mirror), 15000);
    const map = parseSha256Sums(sumsText);
    expectedDigest = map.get(chosenAsset.name) || '';
    if (!expectedDigest) {
      throw new Error(`SHA256SUMS 中缺少 ${chosenAsset.name} 的校验值`);
    }
  }

  const destPath = managedBinaryPath(dataDir, platform);
  const bundledDir = managedBundledDir(dataDir);
  fs.mkdirSync(path.dirname(destPath), { recursive: true, mode: 0o700 });

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'etdeck-dl-'));
  const tmpFile = path.join(tmpDir, chosenAsset.name);
  const warnings = [];

  try {
    const dlUrl = applyMirror(chosenAsset.browser_download_url, mirror);
    const { bytes, sha256 } = await downloadToFileWithSha256(dlUrl, tmpFile, 180000);
    if (expectedDigest && sha256 !== expectedDigest) {
      throw new Error(`SHA256 校验失败: 期望 ${expectedDigest.slice(0, 16)}…, 实际 ${sha256.slice(0, 16)}…`);
    }

    if (isBundle) {
      const extractDir = path.join(tmpDir, 'extracted');
      await extractArchive(tmpFile, extractDir);
      const binName = `etdeck${ext}`;
      const directBin = path.join(extractDir, binName);
      const foundBin = fs.existsSync(directBin)
        ? directBin
        : findFileRecursive(extractDir, [binName]).get(binName);
      if (!foundBin) {
        throw new Error(`归档 ${chosenAsset.name} 中未找到 ${binName}`);
      }
      const stagedBin = `${destPath}.${process.pid}.${Date.now()}.tmp`;
      fs.copyFileSync(foundBin, stagedBin);
      try {
        await verifyExecutable(stagedBin, skipExecCheck);
        fs.renameSync(stagedBin, destPath);
      } catch (err) {
        try { fs.unlinkSync(stagedBin); } catch {}
        throw err;
      }
      const extractedBundled = path.join(extractDir, 'bundled');
      if (fs.existsSync(extractedBundled) && fs.statSync(extractedBundled).isDirectory()) {
        copyDirRecursive(extractedBundled, bundledDir);
      }
    } else {
      const stagedBin = `${destPath}.${process.pid}.${Date.now()}.tmp`;
      fs.copyFileSync(tmpFile, stagedBin);
      try {
        await verifyExecutable(stagedBin, skipExecCheck);
        fs.renameSync(stagedBin, destPath);
      } catch (err) {
        try { fs.unlinkSync(stagedBin); } catch {}
        throw err;
      }
      const hostBundleDir = path.join(bundledDir, `${goos}-${goarch}`);
      fs.mkdirSync(hostBundleDir, { recursive: true, mode: 0o755 });
      fs.copyFileSync(destPath, path.join(hostBundleDir, `etdeck${ext}`));
      if (goos !== 'windows') {
        try { fs.chmodSync(path.join(hostBundleDir, `etdeck${ext}`), 0o755); } catch {}
      }
    }

    if (!skipEasyTierDownload) {
      try {
        await ensureEasyTierBundled({ dataDir, bundledDir, platform, arch, mirror });
      } catch (err) {
        warnings.push(`EasyTier 核心自动下载失败（可稍后重试或手动放入 ${bundledDir}）: ${err.message}`);
      }
    }

    return {
      method: 'release',
      version: release.tag_name || tag || 'latest',
      asset: chosenAsset.name,
      isBundle,
      binary: destPath,
      bundledDir,
      bytes,
      sha256,
      verifiedSha256: Boolean(expectedDigest),
      warnings,
    };
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  }
}

export async function buildLocalBinary(options) {
  const {
    pluginRoot,
    dataDir,
    platform = process.platform,
    arch = process.arch,
    mirror = '',
    skipExecCheck = false,
    skipEasyTierDownload = false,
  } = options;

  if (!canBuildFromSource(pluginRoot)) {
    throw new Error('当前环境缺少 Go 工具链或源码目录 (cmd/etdeck)，无法本地编译');
  }

  const goos = mapGoOS(platform);
  const goarch = mapGoArch(arch);
  const ext = platform === 'win32' ? '.exe' : '';
  const destPath = managedBinaryPath(dataDir, platform);
  const bundledDir = managedBundledDir(dataDir);
  fs.mkdirSync(path.dirname(destPath), { recursive: true, mode: 0o700 });
  const tmpPath = `${destPath}.${process.pid}.${Date.now()}.tmp`;
  const warnings = [];

  try {
    await execFileAsync('go', ['build', '-trimpath', '-ldflags=-s -w', '-o', tmpPath, './cmd/etdeck'], {
      cwd: pluginRoot,
      env: { ...process.env, CGO_ENABLED: '0' },
      timeout: 180000,
    });
    await verifyExecutable(tmpPath, skipExecCheck);
    const stat = fs.statSync(tmpPath);
    const hash = crypto.createHash('sha256').update(fs.readFileSync(tmpPath)).digest('hex');
    fs.renameSync(tmpPath, destPath);

    // Populate host bundled etdeck binary so local & remote deploy can locate it.
    const hostBundleDir = path.join(bundledDir, `${goos}-${goarch}`);
    fs.mkdirSync(hostBundleDir, { recursive: true, mode: 0o755 });
    const bundledHostEtdeck = path.join(hostBundleDir, `etdeck${ext}`);
    fs.copyFileSync(destPath, bundledHostEtdeck);
    if (goos !== 'windows') {
      try { fs.chmodSync(bundledHostEtdeck, 0o755); } catch {}
    }

    if (!skipEasyTierDownload) {
      try {
        await ensureEasyTierBundled({ dataDir, bundledDir, platform, arch, mirror });
      } catch (err) {
        warnings.push(`EasyTier 核心自动下载失败（可稍后重试或手动放入 ${bundledDir}）: ${err.message}`);
      }
    }

    return {
      method: 'build',
      version: 'local-source',
      asset: path.basename(destPath),
      isBundle: false,
      binary: destPath,
      bundledDir,
      bytes: stat.size,
      sha256: hash,
      verifiedSha256: true,
      warnings,
    };
  } catch (err) {
    try { fs.unlinkSync(tmpPath); } catch {}
    throw err;
  }
}

export async function bootstrapKernel(options) {
  const mode = options.mode || 'auto';
  if (mode === 'release') {
    return downloadReleaseBinary(options);
  }
  if (mode === 'build') {
    return buildLocalBinary(options);
  }
  // mode === 'auto': prefer prebuilt GitHub Release, fall back to local Go build if available.
  let releaseErr = null;
  try {
    return await downloadReleaseBinary(options);
  } catch (err) {
    releaseErr = err;
  }
  if (canBuildFromSource(options.pluginRoot)) {
    try {
      const built = await buildLocalBinary(options);
      return { ...built, fallbackReason: String(releaseErr?.message || releaseErr) };
    } catch (buildErr) {
      throw new Error(`Release 下载失败 (${releaseErr.message})；回退本地编译也失败 (${buildErr.message})`);
    }
  }
  throw new Error(`无法自动获取 etdeck 二进制：${releaseErr.message}（可手动放置 etdeck 到 ~/.etdeck/bin/etdeck 或在源码目录执行 ./scripts/build-all.sh）`);
}
