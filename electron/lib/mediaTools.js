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

/** 探测音视频文件完整媒体详情（时长、音视频轨、画面宽高）。 */
function probeMediaDetails(ffmpegPath, filePath) {
  return new Promise((resolve) => {
    if (!ffmpegPath || !filePath || !fs.existsSync(filePath)) {
      resolve({ durationSec: 0, hasAudio: false, hasVideo: false, width: 0, height: 0 });
      return;
    }
    const child = spawn(ffmpegPath, ['-hide_banner', '-i', filePath], { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
    let stderr = '';
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => {
      if (stderr.length < 16384) stderr += chunk;
    });
    child.on('error', () => resolve({ durationSec: 0, hasAudio: false, hasVideo: false, width: 0, height: 0 }));
    child.on('close', () => {
      const m = stderr.match(DURATION_RE);
      const durationSec = m ? Math.round(parseClockMatch(m)) : 0;
      const hasAudio = /Stream #\d+:\d+.*Audio:/i.test(stderr);
      const videoLineMatch = stderr.match(/Stream #\d+:\d+.*Video:[^\n]+/i);
      const hasVideo = Boolean(videoLineMatch);
      let width = 0;
      let height = 0;
      if (videoLineMatch) {
        const resMatch = videoLineMatch[0].match(/,\s*(\d{2,5})x(\d{2,5})(?:\s|,|\[|$)/);
        if (resMatch) {
          width = Number(resMatch[1]) || 0;
          height = Number(resMatch[2]) || 0;
        }
      }
      resolve({ durationSec, hasAudio, hasVideo, width, height });
    });
  });
}

function clampRatio(val, min = 0, max = 0.4) {
  const num = Number(val);
  if (!Number.isFinite(num) || num <= min) return min;
  return Math.min(max, num);
}

/**
 * 根据严格校验后的去角标参数构造安全的 FFmpeg `-vf` 滤镜表达式。
 * 支持两类可选高级处理（默认关闭，开启后会触发重编码）：
 * - crop：按比例裁剪四边（0~0.35），确保宽高为偶数；
 * - delogo：按画面归一化坐标 (x, y, w, h) 淡化静态角标。
 */
function buildWatermarkFilter(watermarkRemoval, { width = 0, height = 0 } = {}) {
  if (!watermarkRemoval || typeof watermarkRemoval !== 'object') return '';
  const mode = String(watermarkRemoval.mode || '').toLowerCase();
  if (mode === 'crop') {
    const top = clampRatio(watermarkRemoval.top, 0, 0.35);
    const bottom = clampRatio(watermarkRemoval.bottom, 0, 0.35);
    const left = clampRatio(watermarkRemoval.left, 0, 0.35);
    const right = clampRatio(watermarkRemoval.right, 0, 0.35);
    if (top + bottom >= 0.6 || left + right >= 0.6) {
      throw new Error('裁剪比例过大，请保持保留画面大于 40%。');
    }
    if (top === 0 && bottom === 0 && left === 0 && right === 0) return '';
    const wRatio = Number((1 - left - right).toFixed(4));
    const hRatio = Number((1 - top - bottom).toFixed(4));
    const xRatio = Number(left.toFixed(4));
    const yRatio = Number(top.toFixed(4));
    return `crop=trunc(iw*${wRatio}/2)*2:trunc(ih*${hRatio}/2)*2:trunc(iw*${xRatio}/2)*2:trunc(ih*${yRatio}/2)*2`;
  }
  if (mode === 'delogo') {
    if (width <= 16 || height <= 16) {
      throw new Error('无法读取源视频分辨率，暂不支持按区域淡化角标，请改用边缘裁剪模式。');
    }
    const rx = clampRatio(watermarkRemoval.x, 0, 0.95);
    const ry = clampRatio(watermarkRemoval.y, 0, 0.95);
    const rw = clampRatio(watermarkRemoval.w, 0.02, 0.6);
    const rh = clampRatio(watermarkRemoval.h, 0.02, 0.4);
    const x = Math.max(1, Math.min(width - 4, Math.round(rx * width)));
    const y = Math.max(1, Math.min(height - 4, Math.round(ry * height)));
    const w = Math.max(4, Math.min(width - x - 1, Math.round(rw * width)));
    const h = Math.max(4, Math.min(height - y - 1, Math.round(rh * height)));
    return `delogo=x=${x}:y=${y}:w=${w}:h=${h}`;
  }
  return '';
}

function runFfmpegCommand(ffmpegPath, args, { totalSec = 0, signal, onProgress = () => {}, errorPrefix = '音视频处理失败' } = {}) {
  return new Promise((resolve, reject) => {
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
      reject(new Error(`启动音视频处理失败：${err.message}`));
    });
    child.on('close', (code) => {
      cleanup();
      if (signal && signal.aborted) {
        reject(createAbortError());
        return;
      }
      if (code !== 0) {
        const detail = stderrTail.trim().split('\n').slice(-2).join(' ');
        reject(new Error(`${errorPrefix}${detail ? `：${detail}` : ''}`));
        return;
      }
      resolve();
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

/**
 * 无损混流封装视频与音频为标准 MP4（支持单流重封装、B 站音画分离无损混流、时间切片、软字幕嵌入与可选去角标重编码）。
 * 默认走 `-c:v copy -c:a copy -movflags +faststart`，零画质损失、秒级完成；
 * 开启 watermarkRemoval 时自动执行安全滤镜重编码，并明示 reencoded: true。
 */
async function muxVideoAndAudio({
  ffmpegPath,
  videoPath,
  audioPath = '',
  outputPath,
  startSec = 0,
  endSec = 0,
  subtitlePath = '',
  watermarkRemoval = null,
  signal,
  onProgress = () => {},
}) {
  if (!ffmpegPath || !fs.existsSync(ffmpegPath)) throw new Error('找不到音视频处理程序（ffmpeg）。');
  if (!videoPath || !fs.existsSync(videoPath)) throw new Error('找不到源视频文件。');
  const hasSeparateAudio = Boolean(audioPath && fs.existsSync(audioPath));
  const hasSubtitle = Boolean(subtitlePath && fs.existsSync(subtitlePath));
  const safeStart = Number.isFinite(Number(startSec)) && Number(startSec) > 0 ? Number(startSec) : 0;
  const safeEnd = Number.isFinite(Number(endSec)) && Number(endSec) > safeStart ? Number(endSec) : 0;

  const info = await probeMediaDetails(ffmpegPath, videoPath);
  const totalSec = safeEnd > safeStart ? safeEnd - safeStart : Math.max(0, info.durationSec - safeStart);
  const vf = buildWatermarkFilter(watermarkRemoval, info);
  const mustReencodeVideo = Boolean(vf);

  await fsp.mkdir(path.dirname(outputPath), { recursive: true });
  const tmpPath = `${outputPath}.tmp-${process.pid}-${Date.now()}.mp4`;

  const buildArgs = ({ reencodeVideo = false, reencodeAudio = false } = {}) => {
    const args = ['-hide_banner', '-y'];
    const sliceDur = safeEnd > safeStart ? String(safeEnd - safeStart) : '';

    if (safeStart > 0) args.push('-ss', String(safeStart));
    args.push('-i', videoPath);

    let nextIdx = 1;
    let audioInputIdx = -1;
    if (hasSeparateAudio) {
      if (safeStart > 0) args.push('-ss', String(safeStart));
      args.push('-i', audioPath);
      audioInputIdx = nextIdx;
      nextIdx += 1;
    }

    let subInputIdx = -1;
    if (hasSubtitle) {
      if (safeStart > 0) args.push('-ss', String(safeStart));
      args.push('-i', subtitlePath);
      subInputIdx = nextIdx;
      nextIdx += 1;
    }

    if (sliceDur) args.push('-t', sliceDur);

    args.push('-map', '0:v:0');
    if (audioInputIdx >= 0) args.push('-map', `${audioInputIdx}:a:0`);
    else args.push('-map', '0:a?');

    if (subInputIdx >= 0) {
      args.push('-map', `${subInputIdx}:0`);
    }

    if (reencodeVideo) {
      if (vf) args.push('-vf', vf);
      args.push('-c:v', 'libx264', '-crf', '18', '-preset', 'veryfast', '-pix_fmt', 'yuv420p');
    } else {
      args.push('-c:v', 'copy');
    }

    if (reencodeAudio) {
      args.push('-c:a', 'aac', '-b:a', '192k');
    } else {
      args.push('-c:a', 'copy');
    }

    if (subInputIdx >= 0) {
      args.push('-c:s', 'mov_text', '-metadata:s:s:0', 'language=zho');
    }

    if (safeStart > 0 || safeEnd > 0) {
      args.push('-avoid_negative_ts', 'make_zero');
    }
    args.push('-shortest', '-movflags', '+faststart', tmpPath);
    return args;
  };

  let reencoded = mustReencodeVideo;
  try {
    if (mustReencodeVideo) {
      try {
        await runFfmpegCommand(ffmpegPath, buildArgs({ reencodeVideo: true, reencodeAudio: false }), {
          totalSec,
          signal,
          onProgress,
          errorPrefix: '视频重编码处理失败',
        });
      } catch (err) {
        if (signal && signal.aborted) throw err;
        await fsp.rm(tmpPath, { force: true }).catch(() => {});
        await runFfmpegCommand(ffmpegPath, buildArgs({ reencodeVideo: true, reencodeAudio: true }), {
          totalSec,
          signal,
          onProgress,
          errorPrefix: '视频重编码处理失败',
        });
      }
    } else {
      try {
        await runFfmpegCommand(ffmpegPath, buildArgs({ reencodeVideo: false, reencodeAudio: false }), {
          totalSec,
          signal,
          onProgress,
          errorPrefix: '视频无损封装失败',
        });
      } catch (err) {
        if (signal && signal.aborted) throw err;
        // 某些特殊音频流（如 FLAC/杜比或非 MP4 容器切片）先尝试仅音频转 AAC、视频继续零损耗直通
        await fsp.rm(tmpPath, { force: true }).catch(() => {});
        try {
          await runFfmpegCommand(ffmpegPath, buildArgs({ reencodeVideo: false, reencodeAudio: true }), {
            totalSec,
            signal,
            onProgress,
            errorPrefix: '视频封装失败',
          });
        } catch (err2) {
          if (signal && signal.aborted) throw err2;
          await fsp.rm(tmpPath, { force: true }).catch(() => {});
          reencoded = true;
          await runFfmpegCommand(ffmpegPath, buildArgs({ reencodeVideo: true, reencodeAudio: true }), {
            totalSec,
            signal,
            onProgress,
            errorPrefix: '视频兼容封装失败',
          });
        }
      }
    }
    await renameWithRetry(tmpPath, outputPath);
    onProgress({ percent: 100 });
    return { outputPath, durationSec: totalSec, reencoded, lossless: !reencoded };
  } catch (err) {
    await fsp.rm(tmpPath, { force: true }).catch(() => {});
    throw err;
  }
}

function formatFrameClock(sec) {
  const total = Math.max(0, Math.floor(Number(sec) || 0));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}` : `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

/**
 * 基于给定时间戳列表从视频中极速抽取高质量 JPEG 关键帧，用于图文并茂 Markdown / Word 笔记。
 */
async function captureKeyframes({
  ffmpegPath,
  inputPath,
  timestamps = [],
  outputDir,
  maxWidth = 1280,
  signal,
  onProgress = () => {},
}) {
  if (!ffmpegPath || !fs.existsSync(ffmpegPath)) throw new Error('找不到音视频处理程序（ffmpeg）。');
  if (!inputPath || !fs.existsSync(inputPath)) throw new Error('找不到源视频文件，无法抽取关键帧。');
  const cleanTimes = [...new Set((Array.isArray(timestamps) ? timestamps : []).map((t) => Math.max(0, Math.round(Number(t) || 0))))]
    .sort((a, b) => a - b)
    .slice(0, 24);
  if (!cleanTimes.length) return [];

  const safeWidth = Math.max(320, Math.min(1920, Math.round(Number(maxWidth) || 1280)));
  await fsp.mkdir(outputDir, { recursive: true });
  const results = [];

  for (let i = 0; i < cleanTimes.length; i += 1) {
    if (signal && signal.aborted) throw createAbortError();
    const sec = cleanTimes[i];
    const filename = `frame_${String(i + 1).padStart(2, '0')}_${sec}s.jpg`;
    const outputPath = path.join(outputDir, filename);
    const tmpPath = `${outputPath}.tmp-${process.pid}-${Date.now()}.jpg`;
    const args = [
      '-hide_banner',
      '-y',
      '-ss',
      String(sec),
      '-i',
      inputPath,
      '-frames:v',
      '1',
      '-vf',
      `scale='min(${safeWidth},iw)':-2`,
      '-q:v',
      '3',
      tmpPath,
    ];
    try {
      await runFfmpegCommand(ffmpegPath, args, { signal, errorPrefix: '关键帧截图失败' });
      if (fs.existsSync(tmpPath) && fs.statSync(tmpPath).size > 200) {
        await renameWithRetry(tmpPath, outputPath);
        results.push({
          timeSec: sec,
          timeLabel: formatFrameClock(sec),
          filename,
          filePath: outputPath,
        });
      } else {
        await fsp.rm(tmpPath, { force: true }).catch(() => {});
      }
    } catch (err) {
      await fsp.rm(tmpPath, { force: true }).catch(() => {});
      if (signal && signal.aborted) throw err;
    }
    onProgress({ current: i + 1, total: cleanTimes.length, percent: Math.round(((i + 1) / cleanTimes.length) * 100) });
  }
  return results;
}

module.exports = {
  parseTimeInput,
  probeMediaInfo,
  probeMediaDetails,
  buildWatermarkFilter,
  extractAudioFile,
  muxVideoAndAudio,
  captureKeyframes,
};
