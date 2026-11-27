'use strict';

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const childProcess = require('node:child_process');

const { safeFetch, safeDownload, isAbortError } = require('./safeFetch');
const { USER_AGENT } = require('./config');
const { sanitizeFilename } = require('./util');

const DEFAULT_REPO = 'life993/bili-transcript-releases';
const MAX_RELEASE_NOTES_CHARS = 4000;
const STALE_PART_AGE_MS = 7 * 24 * 60 * 60 * 1000;

/** 比较语义化版本号：a > b 返回 1，a < b 返回 -1，相等返回 0。 */
function compareSemver(a, b) {
  const parse = (v) =>
    String(v || '')
      .trim()
      .replace(/^v/i, '')
      .split('-')[0]
      .split('.')
      .map((n) => Math.max(0, Number.parseInt(n, 10) || 0));
  const pa = parse(a);
  const pb = parse(b);
  const len = Math.max(pa.length, pb.length, 3);
  for (let i = 0; i < len; i += 1) {
    const va = pa[i] || 0;
    const vb = pb[i] || 0;
    if (va > vb) return 1;
    if (va < vb) return -1;
  }
  return 0;
}

/** 对 GitHub Token 做脱敏展示。 */
function maskToken(token) {
  const raw = String(token || '').trim();
  if (!raw) return '';
  if (raw.length <= 8) return '****';
  if (raw.startsWith('github_pat_') && raw.length > 18) {
    return `github_pat_****${raw.slice(-4)}`;
  }
  return `${raw.slice(0, 4)}****${raw.slice(-4)}`;
}

/** 解析标准 sha256sum 输出文本（支持 `<hash>  <name>` 或 `<hash> *<name>`）。 */
function parseSha256Sums(text) {
  const map = new Map();
  const lines = String(text || '').split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const match = trimmed.match(/^([a-fA-F0-9]{64})\s+[* ]?(.+)$/);
    if (!match) continue;
    const hash = match[1].toLowerCase();
    const rawName = match[2].trim();
    const baseName = path.posix.basename(rawName.replace(/\\/g, '/'));
    if (baseName) map.set(baseName, hash);
  }
  return map;
}

/** 流式计算本地文件的 SHA-256 十六进制摘要。 */
function computeFileSha256(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

function normalizeHeaderLookup(headers, name) {
  if (!headers || typeof headers !== 'object') return '';
  if (typeof headers.get === 'function') {
    return String(headers.get(name) || '');
  }
  const target = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === target) return String(Array.isArray(v) ? v[0] : v || '');
  }
  return '';
}

function isWritableDir(dirPath, fsImpl) {
  try {
    fsImpl.accessSync(dirPath, fs.constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

/** 探测当前应用运行形态与原地替换权限。 */
function detectInstallMode({
  platform = process.platform,
  execPath = process.execPath,
  isPackaged = false,
  fsImpl = fs,
} = {}) {
  if (!isPackaged) {
    return {
      mode: 'dev',
      canAutoInstall: false,
      reason: '开发模式下不支持原地替换，下载后将打开安装包所在目录',
    };
  }

  if (platform === 'darwin') {
    const appBundlePath = path.posix.resolve(execPath, '../../..');
    if (!appBundlePath.endsWith('.app')) {
      return {
        mode: 'mac-dmg',
        appBundlePath: '',
        canAutoInstall: false,
        reason: '未检测到标准 .app 应用包路径，下载后将打开 DMG 手动安装',
      };
    }
    if (appBundlePath.startsWith('/Volumes/') || appBundlePath.includes('/AppTranslocation/')) {
      return {
        mode: 'mac-dmg',
        appBundlePath,
        canAutoInstall: false,
        reason: '当前正从只读磁盘映像或临时沙盒位置运行，请先将应用拖入「应用程序」文件夹后再使用自动更新',
      };
    }
    const parentDir = path.posix.dirname(appBundlePath);
    if (!isWritableDir(parentDir, fsImpl)) {
      return {
        mode: 'mac-dmg',
        appBundlePath,
        canAutoInstall: false,
        reason: '没有当前应用所在目录的写入权限，下载后将打开 DMG 手动拖放替换',
      };
    }
    return {
      mode: 'mac-dmg',
      appBundlePath,
      canAutoInstall: true,
      reason: '',
    };
  }

  if (platform === 'win32') {
    const installDir = path.win32.dirname(execPath);
    let hasUninstaller = false;
    try {
      const entries = fsImpl.readdirSync(installDir);
      hasUninstaller = entries.some((name) => /^uninstall.*\.exe$/i.test(String(name)));
    } catch {
      hasUninstaller = false;
    }
    const mode = hasUninstaller ? 'win-nsis' : 'win-portable';
    if (!isWritableDir(installDir, fsImpl)) {
      return {
        mode,
        installDir,
        exePath: execPath,
        canAutoInstall: false,
        reason: '没有程序所在目录的写入权限，下载后将打开安装包手动更新',
      };
    }
    return {
      mode,
      installDir,
      exePath: execPath,
      canAutoInstall: true,
      reason: '',
    };
  }

  return {
    mode: 'unsupported',
    canAutoInstall: false,
    reason: '当前系统仅支持下载后手动安装更新包',
  };
}

/** 从 GitHub Release assets 中匹配当前平台与形态最合适的安装包及 SHA256SUMS.txt。 */
function selectReleaseAsset(assets, { platform = process.platform, arch = process.arch, installMode = '' } = {}) {
  const list = Array.isArray(assets)
    ? assets
        .filter((a) => a && typeof a.name === 'string' && a.name.trim())
        .map((a) => ({
          id: a.id || 0,
          name: a.name.trim(),
          size: Number(a.size) || 0,
          apiUrl: typeof a.url === 'string' ? a.url : '',
          browserDownloadUrl: typeof a.browser_download_url === 'string' ? a.browser_download_url : '',
          contentType: String(a.content_type || ''),
        }))
    : [];

  const checksumAsset = list.find((a) => a.name.toLowerCase() === 'sha256sums.txt') || null;
  const installers = list.filter((a) => {
    const lower = a.name.toLowerCase();
    return (
      !lower.endsWith('.blockmap') &&
      !lower.endsWith('.yml') &&
      !lower.endsWith('.yaml') &&
      !lower.endsWith('.txt') &&
      !lower.endsWith('.sha256') &&
      lower !== 'sha256sums.txt'
    );
  });

  let asset = null;
  if (platform === 'darwin') {
    const dmgs = installers.filter((a) => a.name.toLowerCase().endsWith('.dmg'));
    if (arch === 'arm64') {
      asset = dmgs.find((a) => /arm64/i.test(a.name)) || dmgs[0] || null;
    } else if (arch === 'x64') {
      asset = dmgs.find((a) => /x64|intel/i.test(a.name)) || dmgs.find((a) => !/arm64/i.test(a.name)) || dmgs[0] || null;
    } else {
      asset = dmgs[0] || null;
    }
  } else if (platform === 'win32') {
    const exes = installers.filter((a) => a.name.toLowerCase().endsWith('.exe'));
    const zips = installers.filter((a) => a.name.toLowerCase().endsWith('.zip'));
    if (installMode === 'win-portable') {
      asset = zips.find((a) => /win|x64/i.test(a.name)) || zips[0] || exes[0] || null;
    } else {
      asset = exes.find((a) => /setup|x64/i.test(a.name)) || exes[0] || zips[0] || null;
    }
  }

  return { asset, checksumAsset };
}

/**
 * 检查 GitHub Releases 最新版本（走 safeFetch 白名单 api.github.com）。
 * 兼容公开仓库免认证检查与私有仓库可选 Token 认证，返回完整版本、日志、安装包资产及诊断错误码。
 */
async function checkForUpdates({
  currentVersion = '0.0.0',
  repo = DEFAULT_REPO,
  token = '',
  platform = process.platform,
  arch = process.arch,
  installMode = '',
  fetchImpl = safeFetch,
  signal,
} = {}) {
  const cleanRepo = String(repo || '').trim();
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(cleanRepo)) {
    return {
      ok: false,
      hasUpdate: false,
      currentVersion,
      latestVersion: currentVersion,
      errorCode: 'INVALID_REPO',
      errorMessage: '仓库地址格式无效，应为 owner/repo',
    };
  }

  const cleanToken = String(token || '').trim();
  const baseHeaders = {
    'User-Agent': USER_AGENT,
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
  };
  const sendCheckRequest = (withAuth) => {
    const reqHeaders = { ...baseHeaders };
    if (withAuth && cleanToken) reqHeaders.Authorization = `Bearer ${cleanToken}`;
    return fetchImpl(`https://api.github.com/repos/${cleanRepo}/releases/latest`, {
      headers: reqHeaders,
      signal,
      timeoutMs: 12000,
      maxBodyBytes: 1024 * 1024,
    });
  };

  try {
    let res = await sendCheckRequest(Boolean(cleanToken));
    // 若旧 Token 对目标公开仓库无权限/失效（401/403/404），自动回退匿名请求一次
    if (!res.ok && cleanToken && [401, 403, 404].includes(Number(res.status) || 0)) {
      const anonRes = await sendCheckRequest(false);
      if (anonRes && anonRes.ok) res = anonRes;
    }
    if (!res.ok) {
      const status = Number(res.status) || 0;
      if (status === 404) {
        return {
          ok: false,
          hasUpdate: false,
          currentVersion,
          latestVersion: currentVersion,
          status,
          errorCode: cleanToken ? 'NOT_FOUND' : 'PRIVATE_OR_NOT_FOUND',
          errorMessage: cleanToken
            ? '未找到正式 Release，或当前 Token 缺少仓库 Contents 只读权限'
            : '未找到公开发布版本；若仓库为私有，请在设置中填写只读 GitHub Token',
        };
      }
      if (status === 401) {
        return {
          ok: false,
          hasUpdate: false,
          currentVersion,
          latestVersion: currentVersion,
          status,
          errorCode: 'AUTH_FAILED',
          errorMessage: 'GitHub Token 无效或已过期，请在设置中重新填写',
        };
      }
      if (status === 403) {
        const remaining = normalizeHeaderLookup(res.headers, 'x-ratelimit-remaining');
        if (remaining === '0') {
          return {
            ok: false,
            hasUpdate: false,
            currentVersion,
            latestVersion: currentVersion,
            status,
            errorCode: 'RATE_LIMITED',
            errorMessage: 'GitHub 接口请求次数达到上限，请稍后再试或配置 GitHub Token',
          };
        }
        return {
          ok: false,
          hasUpdate: false,
          currentVersion,
          latestVersion: currentVersion,
          status,
          errorCode: 'AUTH_FAILED',
          errorMessage: 'GitHub Token 权限不足（需要 Contents: Read-only 权限）',
        };
      }
      return {
        ok: false,
        hasUpdate: false,
        currentVersion,
        latestVersion: currentVersion,
        status,
        errorCode: 'HTTP_ERROR',
        errorMessage: `检查更新失败（HTTP ${status || '未知'}）`,
      };
    }

    const json = res.json();
    const tag = String((json && json.tag_name) || '').trim();
    const latestVersion = tag.replace(/^v/i, '');
    if (!latestVersion) {
      return {
        ok: false,
        hasUpdate: false,
        currentVersion,
        latestVersion: currentVersion,
        errorCode: 'INVALID_RELEASE',
        errorMessage: '发布版本标签格式异常，无法解析版本号',
      };
    }

    const hasUpdate = compareSemver(latestVersion, currentVersion) > 0;
    const htmlUrl =
      typeof json.html_url === 'string' && json.html_url.startsWith('https://github.com/') ? json.html_url : '';
    const notes = String((json && json.body) || '')
      .replace(/\r\n/g, '\n')
      .trim()
      .slice(0, MAX_RELEASE_NOTES_CHARS);
    const { asset, checksumAsset } = selectReleaseAsset(json && json.assets, { platform, arch, installMode });

    return {
      ok: true,
      hasUpdate,
      currentVersion,
      latestVersion,
      releaseName: String((json && json.name) || tag),
      releaseUrl: htmlUrl,
      notes,
      publishedAt: String((json && json.published_at) || ''),
      asset,
      checksumAsset,
      checkedAt: Date.now(),
    };
  } catch (err) {
    if (isAbortError(err)) throw err;
    return {
      ok: false,
      hasUpdate: false,
      currentVersion,
      latestVersion: currentVersion,
      errorCode: 'NETWORK_ERROR',
      errorMessage: `网络检查失败：${err && err.message ? err.message : '连接超时或不可达'}`,
    };
  }
}

function buildAssetDownloadRequest(asset, token) {
  const cleanToken = String(token || '').trim();
  if (cleanToken && asset.apiUrl) {
    return {
      url: asset.apiUrl,
      headers: {
        'User-Agent': USER_AGENT,
        Accept: 'application/octet-stream',
        'X-GitHub-Api-Version': '2022-11-28',
        Authorization: `Bearer ${cleanToken}`,
      },
    };
  }
  const fallbackUrl = asset.browserDownloadUrl || asset.apiUrl;
  return {
    url: fallbackUrl,
    headers: cleanToken
      ? {
          'User-Agent': USER_AGENT,
          Authorization: `Bearer ${cleanToken}`,
        }
      : { 'User-Agent': USER_AGENT },
  };
}

async function fetchExpectedSha256({ checksumAsset, assetName, token, fetchImpl, signal }) {
  if (!checksumAsset || (!checksumAsset.apiUrl && !checksumAsset.browserDownloadUrl)) return '';
  try {
    const req = buildAssetDownloadRequest(checksumAsset, token);
    let res = await fetchImpl(req.url, {
      headers: req.headers,
      signal,
      timeoutMs: 12000,
      maxBodyBytes: 256 * 1024,
    });
    if (!res.ok && String(token || '').trim() && checksumAsset.browserDownloadUrl) {
      res = await fetchImpl(checksumAsset.browserDownloadUrl, {
        headers: { 'User-Agent': USER_AGENT },
        signal,
        timeoutMs: 12000,
        maxBodyBytes: 256 * 1024,
      });
    }
    if (!res.ok) return '';
    const map = parseSha256Sums(res.text());
    return map.get(assetName) || '';
  } catch (err) {
    if (isAbortError(err)) throw err;
    return '';
  }
}

/**
 * 在应用内断点续传下载更新包并执行大小与 SHA-256 完整性校验。
 * 若本地已存在完整且校验通过的同版本安装包，直接复用。
 */
async function downloadUpdate({
  asset,
  checksumAsset = null,
  destDir,
  token = '',
  fetchImpl = safeFetch,
  downloadImpl = safeDownload,
  signal,
  onProgress,
} = {}) {
  if (!asset || !asset.name || (!asset.apiUrl && !asset.browserDownloadUrl)) {
    throw new Error('当前 Release 缺少适用于本机系统的安装包附件');
  }
  if (!destDir) throw new Error('缺少更新包存储目录');

  await fsp.mkdir(destDir, { recursive: true });
  const safeName = sanitizeFilename(asset.name, 'update-installer');
  const filePath = path.join(destDir, safeName);

  const expectedSha256 = await fetchExpectedSha256({
    checksumAsset,
    assetName: asset.name,
    token,
    fetchImpl,
    signal,
  });

  // 检查是否已有完整可复用的已下载安装包
  if (fs.existsSync(filePath)) {
    try {
      const stat = await fsp.stat(filePath);
      const sizeMatches = asset.size <= 0 || stat.size === asset.size;
      if (sizeMatches && stat.size > 0) {
        if (expectedSha256) {
          const existingHash = await computeFileSha256(filePath);
          if (existingHash === expectedSha256) {
            if (onProgress) {
              onProgress({
                phase: 'ready',
                received: stat.size,
                total: stat.size,
                percent: 100,
                bytesPerSec: 0,
              });
            }
            return { filePath, size: stat.size, sha256: existingHash, verified: true, reused: true };
          }
          await fsp.rm(filePath, { force: true }).catch(() => {});
        } else {
          if (onProgress) {
            onProgress({
              phase: 'ready',
              received: stat.size,
              total: stat.size,
              percent: 100,
              bytesPerSec: 0,
            });
          }
          return { filePath, size: stat.size, sha256: '', verified: false, reused: true };
        }
      } else if (asset.size > 0 && stat.size !== asset.size) {
        await fsp.rm(filePath, { force: true }).catch(() => {});
      }
    } catch {
      // 忽略旧文件异常并重新下载
    }
  }

  const req = buildAssetDownloadRequest(asset, token);
  const runDownload = (downloadUrl, headers) =>
    downloadImpl(downloadUrl, filePath, {
      resume: true,
      headers,
      signal,
      timeoutMs: 30000,
      connectTimeoutMs: 15000,
      onProgress: (p) => {
        if (!onProgress) return;
        const total = p.total || asset.size || 0;
        const received = p.received || 0;
        const percent = total > 0 ? Math.min(100, Math.round((received / total) * 1000) / 10) : 0;
        onProgress({
          phase: 'downloading',
          received,
          total,
          percent,
          bytesPerSec: p.bytesPerSec || 0,
        });
      },
    });

  try {
    await runDownload(req.url, req.headers);
  } catch (err) {
    const status = Number(err && err.status) || 0;
    const canFallbackAnon = String(token || '').trim() && asset.browserDownloadUrl && [401, 403, 404].includes(status);
    if (!canFallbackAnon) throw err;
    await runDownload(asset.browserDownloadUrl, { 'User-Agent': USER_AGENT });
  }

  const finalStat = await fsp.stat(filePath);
  if (onProgress) {
    onProgress({
      phase: 'verifying',
      received: finalStat.size,
      total: finalStat.size,
      percent: 100,
      bytesPerSec: 0,
    });
  }

  if (asset.size > 0 && finalStat.size !== asset.size) {
    await fsp.rm(filePath, { force: true }).catch(() => {});
    throw new Error(`安装包大小不匹配（预期 ${asset.size} 字节，实际 ${finalStat.size} 字节），请重试下载`);
  }

  let actualSha256 = '';
  if (expectedSha256) {
    actualSha256 = await computeFileSha256(filePath);
    if (actualSha256 !== expectedSha256) {
      await fsp.rm(filePath, { force: true }).catch(() => {});
      throw new Error('安装包 SHA-256 校验未通过，文件可能已损坏，请重试下载');
    }
  }

  return {
    filePath,
    size: finalStat.size,
    sha256: actualSha256,
    verified: Boolean(expectedSha256),
    reused: false,
  };
}

/** 生成 macOS 后台原子替换脚本（全部路径通过环境变量读取，支持中文与空格）。 */
function buildMacUpdateScript() {
  return `#!/bin/sh
set -u

log() {
  if [ -n "\${UPD_LOG:-}" ]; then
    printf '%s %s\\n' "$(date '+%Y-%m-%d %H:%M:%S')" "$1" >> "$UPD_LOG" 2>/dev/null || true
  fi
}

cleanup() {
  if [ -n "\${MNT:-}" ] && [ -d "$MNT" ]; then
    hdiutil detach "$MNT" -force >/dev/null 2>&1 || true
    rmdir "$MNT" >/dev/null 2>&1 || true
  fi
  rm -f "$0" >/dev/null 2>&1 || true
}
trap cleanup EXIT

log "等待旧进程退出 (PID=\${UPD_PID:-})"
i=0
while [ "$i" -lt 30 ]; do
  if ! kill -0 "$UPD_PID" >/dev/null 2>&1; then
    break
  fi
  sleep 0.5
  i=$((i + 1))
done

MNT=$(mktemp -d "\${TMPDIR:-/tmp}/bili-upd-mnt.XXXXXX")
log "挂载镜像: $UPD_DMG -> $MNT"
if ! hdiutil attach -nobrowse -readonly -mountpoint "$MNT" "$UPD_DMG" >/dev/null 2>&1; then
  log "DMG 挂载失败，降级打开 DMG"
  open "$UPD_DMG" >/dev/null 2>&1 || true
  exit 1
fi

APP_NAME=$(basename "$UPD_APP")
SRC_APP=""
if [ -d "$MNT/$APP_NAME" ]; then
  SRC_APP="$MNT/$APP_NAME"
else
  for candidate in "$MNT"/*.app; do
    if [ -d "$candidate" ]; then
      SRC_APP="$candidate"
      break
    fi
  done
fi

if [ -z "$SRC_APP" ] || [ ! -d "$SRC_APP" ]; then
  log "镜像内未找到 .app 包，降级打开 DMG"
  open "$UPD_DMG" >/dev/null 2>&1 || true
  exit 1
fi

STAGE="\${UPD_APP}.new.$$"
BACKUP="\${UPD_APP}.old.$$"
rm -rf "$STAGE" "$BACKUP" >/dev/null 2>&1 || true

log "复制新版应用到暂存区: $SRC_APP -> $STAGE"
if ! ditto "$SRC_APP" "$STAGE"; then
  log "ditto 复制失败，降级打开 DMG"
  rm -rf "$STAGE" >/dev/null 2>&1 || true
  open "$UPD_DMG" >/dev/null 2>&1 || true
  exit 1
fi

xattr -dr com.apple.quarantine "$STAGE" >/dev/null 2>&1 || true

log "原子替换应用包: $UPD_APP"
if ! mv "$UPD_APP" "$BACKUP"; then
  log "备份旧包失败，降级打开 DMG"
  rm -rf "$STAGE" >/dev/null 2>&1 || true
  open "$UPD_DMG" >/dev/null 2>&1 || true
  exit 1
fi

if ! mv "$STAGE" "$UPD_APP"; then
  log "写入新包失败，正在回滚"
  mv "$BACKUP" "$UPD_APP" >/dev/null 2>&1 || true
  rm -rf "$STAGE" >/dev/null 2>&1 || true
  open "$UPD_DMG" >/dev/null 2>&1 || true
  exit 1
fi

rm -rf "$BACKUP" >/dev/null 2>&1 || true
hdiutil detach "$MNT" -force >/dev/null 2>&1 || true
rmdir "$MNT" >/dev/null 2>&1 || true
MNT=""

log "启动新版应用: $UPD_APP"
open -n "$UPD_APP" >/dev/null 2>&1 || open "$UPD_APP" >/dev/null 2>&1 || true
`;
}

/** 生成 Windows NSIS 静默覆盖安装脚本（全部路径通过环境变量读取）。 */
function buildWinNsisUpdateScript() {
  return `$ErrorActionPreference = 'Stop'
$targetPid = [int]$env:UPD_PID
for ($i = 0; $i -lt 30; $i++) {
  if (-not (Get-Process -Id $targetPid -ErrorAction SilentlyContinue)) { break }
  Start-Sleep -Milliseconds 500
}
try {
  # NSIS 约定 /D= 必须是最后一个参数且不加引号，兼容含空格或中文的安装目录
  $proc = Start-Process -FilePath $env:UPD_INSTALLER -ArgumentList "/S /D=$($env:UPD_DIR)" -Wait -PassThru
  if ($proc.ExitCode -eq 0) {
    Start-Sleep -Milliseconds 500
    if (Test-Path -LiteralPath $env:UPD_EXE) {
      Start-Process -FilePath $env:UPD_EXE
    }
  } else {
    Start-Process -FilePath $env:UPD_INSTALLER
  }
} catch {
  Start-Process -FilePath $env:UPD_INSTALLER
} finally {
  Remove-Item -LiteralPath $MyInvocation.MyCommand.Path -Force -ErrorAction SilentlyContinue
}
`;
}

/** 生成 Windows 便携版 ZIP 解压覆盖更新脚本。 */
function buildWinPortableUpdateScript() {
  return `$ErrorActionPreference = 'Stop'
$targetPid = [int]$env:UPD_PID
for ($i = 0; $i -lt 30; $i++) {
  if (-not (Get-Process -Id $targetPid -ErrorAction SilentlyContinue)) { break }
  Start-Sleep -Milliseconds 500
}
$stage = Join-Path $env:TEMP ("bili-upd-" + [Guid]::NewGuid().ToString('N'))
try {
  New-Item -ItemType Directory -Path $stage -Force | Out-Null
  Expand-Archive -LiteralPath $env:UPD_ZIP -DestinationPath $stage -Force
  $exeName = [System.IO.Path]::GetFileName($env:UPD_EXE)
  $foundExe = Get-ChildItem -Path $stage -Filter $exeName -Recurse -File | Select-Object -First 1
  if (-not $foundExe) {
    $foundExe = Get-ChildItem -Path $stage -Filter '*.exe' -Recurse -File | Select-Object -First 1
  }
  $sourceDir = if ($foundExe) { $foundExe.DirectoryName } else { $stage }
  Copy-Item -Path (Join-Path $sourceDir '*') -Destination $env:UPD_DIR -Recurse -Force
  if (Test-Path -LiteralPath $env:UPD_EXE) {
    Start-Process -FilePath $env:UPD_EXE
  }
} catch {
  Start-Process explorer.exe -ArgumentList ('/select,"' + $env:UPD_ZIP + '"')
} finally {
  Remove-Item -LiteralPath $stage -Recurse -Force -ErrorAction SilentlyContinue
  Remove-Item -LiteralPath $MyInvocation.MyCommand.Path -Force -ErrorAction SilentlyContinue
}
`;
}

/** 拉起脱离主进程的平台更新安装脚本。 */
function spawnUpdateInstaller({
  installerPath,
  installInfo,
  currentPid = process.pid,
  tmpDir,
  spawnImpl = childProcess.spawn,
} = {}) {
  if (!installerPath || !fs.existsSync(installerPath)) {
    throw new Error('找不到已下载的更新安装包');
  }
  if (!installInfo || !installInfo.canAutoInstall) {
    throw new Error((installInfo && installInfo.reason) || '当前运行环境不支持自动原地替换');
  }
  if (!tmpDir) throw new Error('缺少临时脚本目录');
  fs.mkdirSync(tmpDir, { recursive: true });

  const logPath = path.join(tmpDir, 'update-helper.log');
  if (installInfo.mode === 'mac-dmg') {
    const scriptPath = path.join(tmpDir, `apply-update-${Date.now()}.sh`);
    fs.writeFileSync(scriptPath, buildMacUpdateScript(), { encoding: 'utf8', mode: 0o700 });
    const child = spawnImpl('/bin/sh', [scriptPath], {
      detached: true,
      stdio: 'ignore',
      env: {
        ...process.env,
        UPD_PID: String(currentPid),
        UPD_DMG: path.resolve(installerPath),
        UPD_APP: path.posix.resolve(installInfo.appBundlePath),
        UPD_LOG: logPath,
      },
    });
    if (child && typeof child.unref === 'function') child.unref();
    return { ok: true, mode: installInfo.mode, scriptPath };
  }

  if (installInfo.mode === 'win-nsis' || installInfo.mode === 'win-portable') {
    const isPortable = installInfo.mode === 'win-portable';
    const scriptPath = path.join(tmpDir, `apply-update-${Date.now()}.ps1`);
    const content = isPortable ? buildWinPortableUpdateScript() : buildWinNsisUpdateScript();
    // 写入 UTF-8 BOM 以确保 Windows PowerShell 5.1 正确识别中文文件名与路径
    fs.writeFileSync(scriptPath, `\uFEFF${content}`, { encoding: 'utf8' });
    const env = {
      ...process.env,
      UPD_PID: String(currentPid),
      UPD_DIR: path.win32.resolve(installInfo.installDir),
      UPD_EXE: path.win32.resolve(installInfo.exePath),
      UPD_LOG: logPath,
    };
    if (isPortable) env.UPD_ZIP = path.resolve(installerPath);
    else env.UPD_INSTALLER = path.resolve(installerPath);

    const child = spawnImpl(
      'powershell.exe',
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-File', scriptPath],
      {
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
        env,
      },
    );
    if (child && typeof child.unref === 'function') child.unref();
    return { ok: true, mode: installInfo.mode, scriptPath };
  }

  throw new Error(`不支持的自动安装模式：${installInfo.mode}`);
}

/** 启动时清理已过时的旧版安装包以及过期断点临时文件。 */
function cleanupOldUpdates(updatesDir, currentVersion) {
  if (!updatesDir || !fs.existsSync(updatesDir)) return { removed: 0 };
  let removed = 0;
  const now = Date.now();
  let entries = [];
  try {
    entries = fs.readdirSync(updatesDir);
  } catch {
    return { removed: 0 };
  }

  for (const name of entries) {
    const fullPath = path.join(updatesDir, name);
    try {
      const stat = fs.statSync(fullPath);
      if (!stat.isFile()) continue;
      if (name.endsWith('.part')) {
        if (now - stat.mtimeMs > STALE_PART_AGE_MS) {
          fs.rmSync(fullPath, { force: true });
          removed += 1;
        }
        continue;
      }
      const verMatch = name.match(/(\d+\.\d+\.\d+)/);
      if (verMatch && compareSemver(verMatch[1], currentVersion) <= 0) {
        fs.rmSync(fullPath, { force: true });
        removed += 1;
      }
    } catch {
      // 忽略单文件清理异常
    }
  }
  return { removed };
}

module.exports = {
  DEFAULT_REPO,
  compareSemver,
  maskToken,
  parseSha256Sums,
  computeFileSha256,
  detectInstallMode,
  selectReleaseAsset,
  checkForUpdates,
  downloadUpdate,
  buildMacUpdateScript,
  buildWinNsisUpdateScript,
  buildWinPortableUpdateScript,
  spawnUpdateInstaller,
  cleanupOldUpdates,
};
