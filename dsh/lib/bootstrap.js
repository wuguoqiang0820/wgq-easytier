import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import dns from 'node:dns/promises';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';

export const DEFAULT_RELEASE_REPO = 'wuguoqiang0820/wgq-easytier';
export const DEFAULT_EASYTIER_VERSION = '2.7.2';
const MAX_ARCHIVE_BYTES = 256 * 1024 * 1024;
const MAX_EXTRACTED_BYTES = 512 * 1024 * 1024;
const MAX_EXTRACTED_FILES = 256;
const MAX_REDIRECTS = 5;

const ALLOWED_BUNDLED_FILES = new Set([
  'etdeck',
  'etdeck.exe',
  'easytier-core',
  'easytier-core.exe',
  'easytier-cli',
  'easytier-cli.exe',
]);

const VERSION_RE = /^[0-9]+(\.[0-9]+)*([-.][0-9A-Za-z]+)*$/;
const TARGET_DIR_RE = /^[a-z0-9]+-[a-z0-9]+$/;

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

function mapEasyTierOS(goos) {
  if (goos === 'darwin') return 'macos';
  return goos;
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

function randomTempSuffix() {
  return `${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
}

function execFileAsync(cmd, args, opts = {}) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, ...opts }, (err, stdout, stderr) => {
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
  let names;
  if (isWin) {
    const pathext = String(process.env.PATHEXT || '.EXE;.CMD;.BAT;.COM')
      .split(';')
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean);
    names = [cmdName, ...pathext.map((ext) => `${cmdName}${ext}`)];
  } else {
    names = [cmdName];
  }
  const dirs = String(process.env.PATH || '')
    .split(path.delimiter)
    .map((d) => d.trim().replace(/^"+|"+$/g, ''))
    .filter(Boolean);
  for (const dir of dirs) {
    for (const n of names) {
      const full = path.join(dir, n);
      try {
        const st = fs.statSync(full);
        if (!st.isFile()) continue;
        if (!isWin) {
          fs.accessSync(full, fs.constants.X_OK);
        }
        return true;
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

function isPrivateOrReservedIP(ip) {
  const clean = String(ip || '').trim().replace(/^\[|\]$/g, '');
  const version = net.isIP(clean);
  if (version === 4) {
    const parts = clean.split('.').map(Number);
    if (parts.length !== 4 || parts.some((n) => Number.isNaN(n))) return true;
    const [a, b] = parts;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
    if (a === 169 && b === 254) return true; // link-local / cloud metadata
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a >= 224) return true;
    return false;
  }
  if (version === 6) {
    const low = clean.toLowerCase();
    if (low === '::' || low === '::1') return true;
    if (low.startsWith('::ffff:')) {
      return isPrivateOrReservedIP(low.slice(7));
    }
    if (/^(fc|fd|fe[89ab]|ff)/i.test(low)) return true;
    return false;
  }
  return true;
}

function isLoopbackURL(rawUrl) {
  try {
    const u = new URL(rawUrl);
    const h = u.hostname.toLowerCase().replace(/^\[|\]$/g, '');
    return h === '127.0.0.1' || h === 'localhost' || h === '::1';
  } catch {
    return false;
  }
}

async function assertSafeDownloadUrl(rawUrl, { allowLoopbackOrigin = '' } = {}) {
  let u;
  try {
    u = new URL(rawUrl);
  } catch {
    throw new Error(`无效的下载 URL: ${rawUrl}`);
  }
  if (u.username || u.password) {
    throw new Error('下载 URL 不允许包含内嵌凭据');
  }
  const allowLoopback = Boolean(allowLoopbackOrigin && u.origin === allowLoopbackOrigin && isLoopbackURL(rawUrl));
  if (u.protocol !== 'https:' && !(allowLoopback && u.protocol === 'http:')) {
    throw new Error(`安全策略限制：下载地址必须使用 https:// 协议 (${u.protocol})`);
  }
  if (allowLoopback) {
    return u;
  }
  const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (!host || host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal')) {
    throw new Error(`安全策略限制：禁止从本地/内网主机下载 (${host})`);
  }
  if (net.isIP(host)) {
    if (isPrivateOrReservedIP(host)) {
      throw new Error(`安全策略限制：禁止从私网/保留 IP 下载 (${host})`);
    }
    return u;
  }
  let records;
  try {
    records = await dns.lookup(host, { all: true });
  } catch (err) {
    throw new Error(`DNS 解析失败 (${host}): ${err.message}`);
  }
  if (!records || records.length === 0) {
    throw new Error(`DNS 未返回有效地址 (${host})`);
  }
  for (const rec of records) {
    if (isPrivateOrReservedIP(rec.address)) {
      throw new Error(`安全策略限制：下载域名 ${host} 解析到私网/保留地址 (${rec.address})，已拒绝`);
    }
  }
  return u;
}

export function applyMirror(url, mirror) {
  const m = String(mirror || '').trim();
  if (!m) return url;
  if (m.includes('{url}')) {
    throw new Error('安全策略限制：mirror 不再支持任意 {url} 模板替换，请填写 https:// 前缀镜像地址');
  }
  let mu;
  try {
    mu = new URL(m);
  } catch {
    throw new Error(`无效的镜像地址: ${m}`);
  }
  if (mu.protocol !== 'https:') {
    throw new Error('安全策略限制：镜像地址必须使用 https:// 协议');
  }
  if (mu.username || mu.password || mu.search || mu.hash) {
    throw new Error('镜像地址不能包含凭据、查询参数或锚点');
  }
  const allowedList = String(process.env.ETDECK_ALLOWED_MIRRORS || '')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  if (allowedList.length > 0 && !allowedList.includes(mu.hostname.toLowerCase())) {
    throw new Error(`镜像域名 ${mu.hostname} 不在 ETDECK_ALLOWED_MIRRORS 白名单内`);
  }
  const clean = m.endsWith('/') ? m : `${m}/`;
  return `${clean}${url}`;
}

async function safeFetch(rawUrl, { headers = {}, timeoutMs = 15000, allowLoopbackOrigin = '' } = {}) {
  let current = rawUrl;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    await assertSafeDownloadUrl(current, { allowLoopbackOrigin });
    const res = await fetch(current, {
      headers: { 'User-Agent': 'dsh-etdeck-plugin', ...headers },
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get('location');
      try { await res.body?.cancel(); } catch {}
      if (!loc) {
        throw new Error(`重定向缺少 Location 头 (${current})`);
      }
      current = new URL(loc, current).toString();
      continue;
    }
    return res;
  }
  throw new Error(`下载重定向次数超过上限 (${MAX_REDIRECTS})`);
}

async function fetchJSON(url, timeoutMs = 15000, allowLoopbackOrigin = '') {
  const res = await safeFetch(url, {
    headers: { Accept: 'application/vnd.github+json' },
    timeoutMs,
    allowLoopbackOrigin,
  });
  if (!res.ok) {
    const txt = await res.text().catch(() => '');
    throw new Error(`HTTP ${res.status} (${url}): ${txt.slice(0, 160)}`);
  }
  return res.json();
}

async function fetchText(url, timeoutMs = 15000, allowLoopbackOrigin = '') {
  const res = await safeFetch(url, { timeoutMs, allowLoopbackOrigin });
  if (!res.ok) {
    try { await res.body?.cancel(); } catch {}
    throw new Error(`HTTP ${res.status} (${url})`);
  }
  return res.text();
}

async function downloadToFileWithSha256(url, destPath, timeoutMs = 180000, allowLoopbackOrigin = '') {
  const res = await safeFetch(url, { timeoutMs, allowLoopbackOrigin });
  if (!res.ok) {
    try { await res.body?.cancel(); } catch {}
    throw new Error(`下载失败 HTTP ${res.status} (${url})`);
  }
  const lenHeader = Number(res.headers.get('content-length') || 0);
  if (lenHeader > MAX_ARCHIVE_BYTES) {
    try { await res.body?.cancel(); } catch {}
    throw new Error(`文件过大 (${lenHeader} bytes)`);
  }
  if (!res.body) {
    throw new Error('响应体为空');
  }

  const hash = crypto.createHash('sha256');
  let written = 0;
  const meter = new Transform({
    transform(chunk, _enc, cb) {
      written += chunk.length;
      if (written > MAX_ARCHIVE_BYTES) {
        cb(new Error(`下载体积超过上限 (${MAX_ARCHIVE_BYTES} bytes)`));
        return;
      }
      hash.update(chunk);
      cb(null, chunk);
    },
  });
  const out = fs.createWriteStream(destPath, { mode: 0o600 });

  try {
    await pipeline(Readable.fromWeb(res.body), meter, out);
  } catch (err) {
    try { fs.unlinkSync(destPath); } catch {}
    throw err;
  }

  if (written === 0) {
    try { fs.unlinkSync(destPath); } catch {}
    throw new Error('下载得到空文件');
  }
  return { bytes: written, sha256: hash.digest('hex') };
}

function sha256FileStream(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const rs = fs.createReadStream(filePath);
    rs.on('error', reject);
    rs.on('data', (chunk) => hash.update(chunk));
    rs.on('end', () => resolve(hash.digest('hex')));
  });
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

function copyFileAtomic(src, dst, mode = 0o755) {
  fs.mkdirSync(path.dirname(dst), { recursive: true, mode: 0o755 });
  const staged = `${dst}.${randomTempSuffix()}`;
  try {
    fs.copyFileSync(src, staged);
    if (process.platform !== 'win32') {
      fs.chmodSync(staged, mode);
    }
    fs.renameSync(staged, dst);
  } catch (err) {
    try { fs.unlinkSync(staged); } catch {}
    throw err;
  }
}

function copyAllowedBundledDir(srcDir, dstDir) {
  const srcStat = fs.lstatSync(srcDir);
  if (!srcStat.isDirectory() || srcStat.isSymbolicLink()) {
    throw new Error('归档内 bundled 目录无效或为符号链接');
  }
  fs.mkdirSync(dstDir, { recursive: true, mode: 0o755 });
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    if (entry.isSymbolicLink() || !entry.isDirectory()) continue;
    if (!TARGET_DIR_RE.test(entry.name)) continue;
    const subSrc = path.join(srcDir, entry.name);
    const subDst = path.join(dstDir, entry.name);
    if (fs.lstatSync(subSrc).isSymbolicLink()) continue;
    fs.mkdirSync(subDst, { recursive: true, mode: 0o755 });
    for (const fileEntry of fs.readdirSync(subSrc, { withFileTypes: true })) {
      if (fileEntry.isSymbolicLink() || !fileEntry.isFile()) continue;
      if (!ALLOWED_BUNDLED_FILES.has(fileEntry.name)) continue;
      const srcFile = path.join(subSrc, fileEntry.name);
      if (fs.lstatSync(srcFile).isSymbolicLink()) continue;
      const mode = fileEntry.name.endsWith('.exe') ? 0o644 : 0o755;
      copyFileAtomic(srcFile, path.join(subDst, fileEntry.name), mode);
    }
  }
}

function findFileRecursive(rootDir, targetNames) {
  const found = new Map();
  const want = new Set(targetNames);
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) continue;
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

function assertSafeArchiveMemberPath(memberName) {
  const raw = String(memberName || '').trim();
  if (!raw || raw.includes('\0') || raw.includes('\\')) {
    throw new Error(`归档包含非法路径条目: ${raw}`);
  }
  if (raw.startsWith('/') || /^[a-zA-Z]:/.test(raw)) {
    throw new Error(`归档包含绝对路径条目: ${raw}`);
  }
  const parts = raw.split('/').filter(Boolean);
  if (parts.some((p) => p === '..')) {
    throw new Error(`归档包含路径穿越条目: ${raw}`);
  }
}

async function inspectTarArchive(archivePath) {
  const { stdout } = await execFileAsync('tar', ['-tzvf', archivePath], { timeout: 60000 });
  const lines = stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (lines.length > MAX_EXTRACTED_FILES) {
    throw new Error(`tar 归档文件数量超过上限 (${lines.length} > ${MAX_EXTRACTED_FILES})`);
  }
  let totalBytes = 0;
  for (const line of lines) {
    const typeChar = line[0];
    if (typeChar !== '-' && typeChar !== 'd') {
      throw new Error(`tar 归档包含非普通文件/目录条目（疑似软链/硬链/设备文件）: ${line}`);
    }
    // GNU/BSD tar -tvf format: perms owner size date time name...
    // Size is field index 2 (GNU) or 4 (BSD/macOS: perms links owner group size month day time name).
    const cols = line.split(/\s+/);
    let sizeVal = 0;
    let namePart = '';
    if (cols.length >= 6 && /^\d+$/.test(cols[2])) {
      sizeVal = Number(cols[2]);
      namePart = cols.slice(5).join(' ');
    } else if (cols.length >= 9 && /^\d+$/.test(cols[4])) {
      sizeVal = Number(cols[4]);
      namePart = cols.slice(8).join(' ');
    } else {
      throw new Error(`无法安全解析 tar 条目元数据: ${line}`);
    }
    if (namePart.includes(' -> ')) {
      throw new Error(`tar 归档包含链接条目: ${namePart}`);
    }
    assertSafeArchiveMemberPath(namePart);
    totalBytes += sizeVal;
    if (totalBytes > MAX_EXTRACTED_BYTES) {
      throw new Error(`tar 归档解压后总大小超过上限 (${MAX_EXTRACTED_BYTES} bytes)`);
    }
  }
}

async function extractZipSafeWithPython(archivePath, destDir) {
  const pyScript = [
    'import os, sys, zipfile',
    'arc, dst, max_bytes, max_files = sys.argv[1], os.path.realpath(sys.argv[2]), int(sys.argv[3]), int(sys.argv[4])',
    'os.makedirs(dst, exist_ok=True)',
    'total, count = 0, 0',
    'with zipfile.ZipFile(arc, "r") as zf:',
    '    infos = zf.infolist()',
    '    if len(infos) > max_files: raise RuntimeError("zip entry count exceeds limit")',
    '    for info in infos:',
    '        name = info.filename',
    '        if not name or "\\x00" in name or "\\\\" in name or name.startswith("/") or name.startswith(".."): raise RuntimeError(f"unsafe path: {name}")',
    '        if (info.external_attr >> 16) & 0o170000 == 0o120000: raise RuntimeError(f"symlink rejected: {name}")',
    '        target = os.path.realpath(os.path.join(dst, name))',
    '        if target != dst and not target.startswith(dst + os.sep): raise RuntimeError(f"zip-slip rejected: {name}")',
    '        if info.is_dir():',
    '            os.makedirs(target, exist_ok=True)',
    '            continue',
    '        count += 1',
    '        os.makedirs(os.path.dirname(target), exist_ok=True)',
    '        with zf.open(info, "r") as src, open(target, "wb") as out:',
    '            while True:',
    '                chunk = src.read(65536)',
    '                if not chunk: break',
    '                total += len(chunk)',
    '                if total > max_bytes: raise RuntimeError("zip bomb size limit exceeded")',
    '                out.write(chunk)',
  ].join('\n');
  await execFileAsync('python3', ['-c', pyScript, archivePath, destDir, String(MAX_EXTRACTED_BYTES), String(MAX_EXTRACTED_FILES)], { timeout: 60000 });
}

async function extractZipSafeOnWindows(archivePath, destDir) {
  // Pass all paths via environment variables — zero PowerShell string interpolation.
  const psScript = [
    '$ErrorActionPreference = "Stop"',
    'Add-Type -AssemblyName System.IO.Compression.FileSystem',
    '$arc = $env:ETDECK_ARCHIVE',
    '$dst = [System.IO.Path]::GetFullPath($env:ETDECK_DEST)',
    'if (-not $dst.EndsWith([System.IO.Path]::DirectorySeparatorChar)) { $dst += [System.IO.Path]::DirectorySeparatorChar }',
    '$maxBytes = [int64]$env:ETDECK_MAX_BYTES',
    '$maxFiles = [int]$env:ETDECK_MAX_FILES',
    '[System.IO.Directory]::CreateDirectory($dst) | Out-Null',
    '$zip = [System.IO.Compression.ZipFile]::OpenRead($arc)',
    'try {',
    '  if ($zip.Entries.Count -gt $maxFiles) { throw "zip entry count exceeds limit" }',
    '  [int64]$total = 0',
    '  foreach ($e in $zip.Entries) {',
    '    $name = $e.FullName',
    '    if ($name -match "^[/\\\\]|^[A-Za-z]:" -or $name.Contains("..")) { throw "unsafe zip path: $name" }',
    '    $mode = ($e.ExternalAttributes -shr 16) -band 0xF000',
    '    if ($mode -eq 0xA000) { throw "symlink rejected: $name" }',
    '    $full = [System.IO.Path]::GetFullPath([System.IO.Path]::Combine($dst, $name))',
    '    if (-not $full.StartsWith($dst, [System.StringComparison]::OrdinalIgnoreCase)) { throw "zip-slip rejected: $name" }',
    '    if ($name.EndsWith("/") -or $name.EndsWith("\\")) { [System.IO.Directory]::CreateDirectory($full) | Out-Null; continue }',
    '    [System.IO.Directory]::CreateDirectory([System.IO.Path]::GetDirectoryName($full)) | Out-Null',
    '    $inStream = $e.Open()',
    '    $outStream = [System.IO.File]::Create($full)',
    '    try {',
    '      $buf = New-Object byte[] 65536',
    '      while (($read = $inStream.Read($buf, 0, $buf.Length)) -gt 0) {',
    '        $total += $read',
    '        if ($total -gt $maxBytes) { throw "zip bomb size limit exceeded" }',
    '        $outStream.Write($buf, 0, $read)',
    '      }',
    '    } finally { $inStream.Dispose(); $outStream.Dispose() }',
    '  }',
    '} finally { $zip.Dispose() }',
  ].join('\n');
  await execFileAsync('powershell', ['-NoProfile', '-NonInteractive', '-Command', psScript], {
    timeout: 60000,
    env: {
      ...process.env,
      ETDECK_ARCHIVE: archivePath,
      ETDECK_DEST: destDir,
      ETDECK_MAX_BYTES: String(MAX_EXTRACTED_BYTES),
      ETDECK_MAX_FILES: String(MAX_EXTRACTED_FILES),
    },
  });
}

async function extractArchive(archivePath, destDir) {
  fs.mkdirSync(destDir, { recursive: true });
  if (archivePath.endsWith('.tar.gz') || archivePath.endsWith('.tgz')) {
    await inspectTarArchive(archivePath);
    await execFileAsync('tar', ['-xzf', archivePath, '-C', destDir], { timeout: 60000 });
    return;
  }
  if (archivePath.endsWith('.zip')) {
    if (process.platform === 'win32') {
      await extractZipSafeOnWindows(archivePath, destDir);
      return;
    }
    if (hasCommandOnPath('python3')) {
      await extractZipSafeWithPython(archivePath, destDir);
      return;
    }
    throw new Error('缺少 python3，无法安全校验并解压 zip 归档');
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
    expectedSha256 = '',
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

  const cleanVer = String(version || DEFAULT_EASYTIER_VERSION).trim().replace(/^v/, '');
  if (!VERSION_RE.test(cleanVer) || cleanVer.includes('..')) {
    throw new Error(`无效的 EasyTier 版本号: ${version}`);
  }
  const etOS = mapEasyTierOS(goos);
  const etArch = mapEasyTierArch(goarch);
  const asset = `easytier-${etOS}-${etArch}-v${cleanVer}.zip`;
  const rawUrl = `${easytierBaseUrl.replace(/\/+$/, '')}/v${cleanVer}/${asset}`;
  const dlUrl = applyMirror(rawUrl, mirror);
  const allowLoopbackOrigin = isLoopbackURL(easytierBaseUrl) ? new URL(easytierBaseUrl).origin : '';

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'etdeck-et-'));
  const tmpZip = path.join(tmpDir, asset);
  const extractDir = path.join(tmpDir, 'out');
  try {
    const { sha256 } = await downloadToFileWithSha256(dlUrl, tmpZip, 180000, allowLoopbackOrigin);
    const envShaKey = `EASYTIER_SHA256_${etOS.toUpperCase()}_${etArch.toUpperCase()}`;
    const wantSha = String(expectedSha256 || process.env[envShaKey] || '').trim().toLowerCase();
    if (wantSha && sha256 !== wantSha) {
      throw new Error(`EasyTier 归档 SHA256 校验失败: 期望 ${wantSha.slice(0, 16)}…, 实际 ${sha256.slice(0, 16)}…`);
    }
    await extractArchive(tmpZip, extractDir);
    const coreName = `easytier-core${ext}`;
    const cliName = `easytier-cli${ext}`;
    const files = findFileRecursive(extractDir, [coreName, cliName]);
    const coreSrc = files.get(coreName);
    if (!coreSrc) {
      throw new Error(`归档 ${asset} 中未找到 ${coreName}`);
    }
    copyFileAtomic(coreSrc, coreDest, goos === 'windows' ? 0o644 : 0o755);
    const cliSrc = files.get(cliName);
    if (cliSrc) {
      copyFileAtomic(cliSrc, cliDest, goos === 'windows' ? 0o644 : 0o755);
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

  const allowLoopbackOrigin = isLoopbackURL(apiBase) ? new URL(apiBase).origin : '';

  let tag = '';
  if (version) {
    const cleanVer = String(version).trim().replace(/^v/, '');
    if (!VERSION_RE.test(cleanVer) || cleanVer.includes('..')) {
      throw new Error(`无效的 Release 版本号: ${version}`);
    }
    tag = `v${cleanVer}`;
  }
  const metaUrl = tag
    ? `${apiBase.replace(/\/+$/, '')}/repos/${repo}/releases/tags/${encodeURIComponent(tag)}`
    : `${apiBase.replace(/\/+$/, '')}/repos/${repo}/releases/latest`;

  const release = await fetchJSON(metaUrl, 15000, allowLoopbackOrigin);
  const assets = Array.isArray(release.assets) ? release.assets : [];

  const bundleAsset = assets.find((a) => a && a.name === bundleAssetName);
  const binAsset = assets.find((a) => a && a.name === binAssetName);
  const chosenAsset = bundleAsset || binAsset;
  const isBundle = Boolean(bundleAsset);

  if (!chosenAsset || !chosenAsset.browser_download_url) {
    throw new Error(`Release ${release.tag_name || 'latest'} 中未找到适用于 ${goos}/${goarch} 的产物 (${bundleAssetName} 或 ${binAssetName})`);
  }

  // ALWAYS fetch SHA256SUMS directly from the trusted Release origin (NEVER via untrusted mirror) and fail closed!
  const sumsAsset = assets.find((a) => a && /^sha256sums(\.txt)?$/i.test(String(a.name || '')));
  if (!sumsAsset || !sumsAsset.browser_download_url) {
    throw new Error(`安全策略限制：Release ${release.tag_name || 'latest'} 缺少 SHA256SUMS.txt 校验文件，拒绝安装未校验产物`);
  }
  const sumsText = await fetchText(sumsAsset.browser_download_url, 15000, allowLoopbackOrigin);
  const sumsMap = parseSha256Sums(sumsText);
  const expectedDigest = sumsMap.get(chosenAsset.name) || '';
  if (!expectedDigest) {
    throw new Error(`SHA256SUMS 中缺少 ${chosenAsset.name} 的校验值`);
  }

  const destPath = managedBinaryPath(dataDir, platform);
  const bundledDir = managedBundledDir(dataDir);
  fs.mkdirSync(path.dirname(destPath), { recursive: true, mode: 0o700 });

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'etdeck-dl-'));
  const tmpFile = path.join(tmpDir, chosenAsset.name);
  const warnings = [];

  try {
    const dlUrl = applyMirror(chosenAsset.browser_download_url, mirror);
    const { bytes, sha256 } = await downloadToFileWithSha256(dlUrl, tmpFile, 180000, allowLoopbackOrigin);
    if (sha256 !== expectedDigest) {
      throw new Error(`SHA256 校验失败: 期望 ${expectedDigest.slice(0, 16)}…, 实际 ${sha256.slice(0, 16)}…`);
    }

    if (isBundle) {
      const extractDir = path.join(tmpDir, 'extracted');
      await extractArchive(tmpFile, extractDir);
      const binName = `etdeck${ext}`;
      const directBin = path.join(extractDir, binName);
      let foundBin = '';
      try {
        const st = fs.lstatSync(directBin);
        if (st.isFile() && !st.isSymbolicLink()) foundBin = directBin;
      } catch {}
      if (!foundBin) {
        foundBin = findFileRecursive(extractDir, [binName]).get(binName) || '';
      }
      if (!foundBin) {
        throw new Error(`归档 ${chosenAsset.name} 中未找到 ${binName}`);
      }
      const stagedBin = `${destPath}.${randomTempSuffix()}`;
      fs.copyFileSync(foundBin, stagedBin);
      try {
        await verifyExecutable(stagedBin, skipExecCheck);
        fs.renameSync(stagedBin, destPath);
      } catch (err) {
        try { fs.unlinkSync(stagedBin); } catch {}
        throw err;
      }
      const extractedBundled = path.join(extractDir, 'bundled');
      try {
        const st = fs.lstatSync(extractedBundled);
        if (st.isDirectory() && !st.isSymbolicLink()) {
          copyAllowedBundledDir(extractedBundled, bundledDir);
        }
      } catch {}
    } else {
      const stagedBin = `${destPath}.${randomTempSuffix()}`;
      fs.copyFileSync(tmpFile, stagedBin);
      try {
        await verifyExecutable(stagedBin, skipExecCheck);
        fs.renameSync(stagedBin, destPath);
      } catch (err) {
        try { fs.unlinkSync(stagedBin); } catch {}
        throw err;
      }
      const hostBundleDir = path.join(bundledDir, `${goos}-${goarch}`);
      copyFileAtomic(destPath, path.join(hostBundleDir, `etdeck${ext}`), goos === 'windows' ? 0o644 : 0o755);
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
      verifiedSha256: true,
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
  const tmpPath = `${destPath}.${randomTempSuffix()}`;
  const warnings = [];

  try {
    await execFileAsync('go', ['build', '-trimpath', '-ldflags=-s -w', '-o', tmpPath, './cmd/etdeck'], {
      cwd: pluginRoot,
      env: { ...process.env, CGO_ENABLED: '0', GOOS: goos, GOARCH: goarch },
      timeout: 180000,
    });
    await verifyExecutable(tmpPath, skipExecCheck);
    const stat = fs.statSync(tmpPath);
    const hash = await sha256FileStream(tmpPath);
    fs.renameSync(tmpPath, destPath);

    // Populate host bundled etdeck binary atomically so local & remote deploy can locate it.
    const hostBundleDir = path.join(bundledDir, `${goos}-${goarch}`);
    copyFileAtomic(destPath, path.join(hostBundleDir, `etdeck${ext}`), goos === 'windows' ? 0o644 : 0o755);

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
