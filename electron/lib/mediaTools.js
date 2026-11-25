'use strict';

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { createAbortError } = require('./safeFetch');
const { renameWithRetry } = require('./fsUtil');

const DURATION_RE = /Duration:\s*(\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?/;
const TIME_RE = /time=(\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?/;

function parseClockMatch(match) {
  const h = Number(match[1]) || 0;
  const m = Number(match[2]) || 0;
  const s = Number(match[3]) || 0;
  const frac = match[4] ? Number(`0.${match[4]}`) : 0;
  return h * 3600 + m * 60 + s + frac;
}

/**
 * 解析 "mm:ss" / "hh:mm:ss" / 纯秒数 为非负秒数；无效时返回 null。
 */
function parseTimeInput(raw) {
  const text = String(raw ?? '').trim();
  if (!text) return null;
  if (/^\d+(?:\.\d+)?$/.test(text)) return Number(text);
  const parts = text.split(':').map((p) => p.trim());
  if (parts.length === 2 && parts.every((p) => /^\d+(?:\.\d+)?$/.test(p))) {
    return Number(parts[0]) * 60 + Number(parts[1]);
  }
  if (parts.length === 3 && parts.every((p) => /^\d+(?:\.\d+)?$/.test(p))) {
    return Number(parts[0]) * 3600 + Number(parts[1]) * 60 + Number(parts[2]);
  }
  return null;
}

/** 仅用自带 ffmpeg 快速探测音视频文件总时长（秒）及是否含音频轨。 */
function probeMediaInfo(ffmpegPath, filePath) {
  return new Promise((resolve) => {
    if (!ffmpegPath || !filePath || !fs.existsSync(filePath)) {
      resolve({ durationSec: 0, hasAudio: false });
      return;
    }
    const child = spawn(ffmpegPath, ['-hide_banner', '-i', filePath], { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
    let stderr = '';
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => {
      if (stderr.length < 16384) stderr += chunk;
    });
    child.on('error', () => resolve({ durationSec: 0, hasAudio: false }));
    child.on('close', () => {
      const m = stderr.match(DURATION_RE);
      const durationSec = m ? Math.round(parseClockMatch(m)) : 0;
      const hasAudio = /Stream #\d+:\d+.*Audio:/i.test(stderr);
      resolve({ durationSec, hasAudio });
    });
  });
}

/**
 * 从本地视频/音频中提取纯音频文件（MP3 或 M4A），支持起止时间切片、进度回调与原子写入。
 * preferCopy=true 且输出为完整 M4A 时优先尝试无损高速重封装，编码不兼容时自动降级 192k AAC 重编码。
 */
async function extractAudioFile({
  ffmpegPath,
  inputPath,
  outputPath,
  format = 'mp3',
  startSec = 0,
  endSec = 0,
  preferCopy = false,
  signal,
  onProgress = () => {},
}) {
  if (!ffmpegPath || !fs.existsSync(ffmpegPath)) throw new Error('找不到音频处理程序（ffmpeg）。');
  if (!inputPath || !fs.existsSync(inputPath)) throw new Error('找不到源音视频文件。');
  const ext = format === 'm4a' ? 'm4a' : 'mp3';
  const safeStart = Number.isFinite(Number(startSec)) && Number(startSec) > 0 ? Number(startSec) : 0;
  const safeEnd = Number.isFinite(Number(endSec)) && Number(endSec) > safeStart ? Number(endSec) : 0;

  const info = await probeMediaInfo(ffmpegPath, inputPath);
  const totalSec = safeEnd > safeStart ? safeEnd - safeStart : Math.max(0, info.durationSec - safeStart);

  await fsp.mkdir(path.dirname(outputPath), { recursive: true });
  const tmpPath = `${outputPath}.tmp-${process.pid}-${Date.now()}.${ext}`;

  const buildArgs = (copyMode) => {
    const args = ['-hide_banner', '-y'];
    if (safeStart > 0) args.push('-ss', String(safeStart));
    args.push('-i', inputPath);
    if (safeEnd > safeStart) args.push('-t', String(safeEnd - safeStart));
    if (ext === 'm4a') {
      if (copyMode) args.push('-vn', '-c:a', 'copy', '-movflags', '+faststart', tmpPath);
      else args.push('-vn', '-c:a', 'aac', '-b:a', '192k', '-movflags', '+faststart', tmpPath);
    } else {
      args.push('-vn', '-c:a', 'libmp3lame', '-q:a', '2', tmpPath);
    }
    return args;
  };

  const runFfmpeg = (args) =>
    new Promise((resolve, reject) => {
      const child = spawn(ffmpegPath, args, { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
      let stderrTail = '';
      const onAbort = () => {
        try {
          child.kill('SIGTERM');
        } catch {
          // 忽略已退出
        }
      };
      const cleanup = () => {
        if (signal) signal.removeEventListener('abort', onAbort);
      };
      if (signal) {
        if (signal.aborted) {
          onAbort();
          reject(createAbortError());
          return;
        }
        signal.addEventListener('abort', onAbort, { once: true });
      }
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', (chunk) => {
        stderrTail = (stderrTail + chunk).slice(-8192);
        const match = chunk.match(TIME_RE);
        if (match && totalSec > 0) {
          const cur = parseClockMatch(match);
          onProgress({ percent: Math.max(0, Math.min(99, Math.round((cur / totalSec) * 100))) });
        }
      });
      child.on('error', (err) => {
        cleanup();
        reject(new Error(`启动音频提取失败：${err.message}`));
      });
      child.on('close', (code) => {
        cleanup();
        if (signal && signal.aborted) {
          reject(createAbortError());
          return;
        }
        if (code !== 0) {
          const detail = stderrTail.trim().split('\n').slice(-2).join(' ');
          reject(new Error(`纯音频提取失败${detail ? `：${detail}` : ''}`));
          return;
        }
        resolve();
      });
    });

  try {
    const canTryCopy = ext === 'm4a' && preferCopy && safeStart === 0 && safeEnd === 0;
    if (canTryCopy) {
      try {
        await runFfmpeg(buildArgs(true));
      } catch (err) {
        if (signal && signal.aborted) throw err;
        await fsp.rm(tmpPath, { force: true }).catch(() => {});
        await runFfmpeg(buildArgs(false));
      }
    } else {
      await runFfmpeg(buildArgs(false));
    }
    await renameWithRetry(tmpPath, outputPath);
    onProgress({ percent: 100 });
    return { outputPath, durationSec: totalSec };
  } catch (err) {
    await fsp.rm(tmpPath, { force: true }).catch(() => {});
    throw err;
  }
}

module.exports = {
  parseTimeInput,
  probeMediaInfo,
  extractAudioFile,
};
