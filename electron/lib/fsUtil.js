'use strict';

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');

// Windows Defender 实时扫描或系统短时文件句柄占用时，覆盖重命名可能短暂抛出这些错误码
const RETRYABLE_RENAME_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);

function sleepSync(ms) {
  if (ms <= 0) return;
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      // 极少数禁用 SharedArrayBuffer 环境下的短暂退避兜底
    }
  }
}

/** 异步安全重命名：在 Windows 遇到瞬态文件锁（EPERM / EBUSY / EACCES）时做短退避重试。 */
async function renameWithRetry(src, dest, { retries = 6, baseDelayMs = 30, renameImpl = fsp.rename } = {}) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await renameImpl(src, dest);
      return;
    } catch (err) {
      if (!err || !RETRYABLE_RENAME_CODES.has(err.code) || attempt >= retries) throw err;
      await new Promise((resolve) => setTimeout(resolve, baseDelayMs * (attempt + 1)));
    }
  }
}

/** 同步安全重命名：在 Windows 遇到瞬态文件锁时做短退避重试。 */
function renameSyncWithRetry(src, dest, { retries = 5, baseDelayMs = 20, renameSyncImpl = fs.renameSync } = {}) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      renameSyncImpl(src, dest);
      return;
    } catch (err) {
      if (!err || !RETRYABLE_RENAME_CODES.has(err.code) || attempt >= retries) throw err;
      sleepSync(baseDelayMs * (attempt + 1));
    }
  }
}

function makeTempPath(targetPath) {
  const rand = Math.random().toString(16).slice(2, 6);
  return `${targetPath}.tmp-${process.pid}-${Date.now()}-${rand}`;
}

/** 异步原子写盘：先写入同目录临时文件再安全替换目标文件，异常时自动清理临时文件。 */
async function atomicWriteFile(targetPath, data, { dirMode, mode, retries, baseDelayMs } = {}) {
  await fsp.mkdir(path.dirname(targetPath), dirMode ? { recursive: true, mode: dirMode } : { recursive: true });
  const tmpPath = makeTempPath(targetPath);
  try {
    await fsp.writeFile(tmpPath, data, mode ? { mode } : undefined);
    await renameWithRetry(tmpPath, targetPath, { retries, baseDelayMs });
  } catch (err) {
    await fsp.rm(tmpPath, { force: true }).catch(() => {});
    throw err;
  }
}

/** 同步原子写盘：先写入同目录临时文件再安全替换目标文件，异常时自动清理临时文件。 */
function atomicWriteFileSync(targetPath, data, { dirMode = 0o700, mode = 0o600, retries, baseDelayMs } = {}) {
  fs.mkdirSync(path.dirname(targetPath), dirMode ? { recursive: true, mode: dirMode } : { recursive: true });
  const tmpPath = makeTempPath(targetPath);
  try {
    fs.writeFileSync(tmpPath, data, mode ? { mode } : undefined);
    renameSyncWithRetry(tmpPath, targetPath, { retries, baseDelayMs });
  } catch (err) {
    try {
      fs.rmSync(tmpPath, { force: true });
    } catch {
      // 忽略清理异常
    }
    throw err;
  }
}

module.exports = {
  RETRYABLE_RENAME_CODES,
  renameWithRetry,
  renameSyncWithRetry,
  atomicWriteFile,
  atomicWriteFileSync,
};
