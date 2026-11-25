'use strict';

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const http = require('node:http');
const https = require('node:https');
const net = require('node:net');
const path = require('node:path');
const { spawn } = require('node:child_process');

const { describeDisallowedIp, createAbortError, isAbortError } = require('./safeFetch');
const { renameWithRetry } = require('./fsUtil');
const mediaTools = require('./mediaTools');
const { sanitizeFilename } = require('./util');

const FISH_DEFAULT_BASE_URL = 'https://api.fish.audio';

const FISH_MODELS = Object.freeze([
  { id: 's2.1-pro', label: 'Fish Audio S2.1 Pro（推荐 · 最新高拟真）' },
  { id: 's2-pro', label: 'Fish Audio S2 Pro' },
  { id: 's1', label: 'Fish Audio S1（经典稳定）' },
  { id: 'speech-1.6', label: 'Speech 1.6' },
  { id: 'speech-1.5', label: 'Speech 1.5' },
]);

const TTS_FORMATS = Object.freeze(['mp3', 'm4a', 'wav']);

const BGM_DIRECT_EXTS = new Set(['.mp3', '.m4a', '.wav', '.flac', '.ogg', '.aac', '.opus']);
const BGM_MAX_DIRECT_COPY_BYTES = 30 * 1024 * 1024;

const DEFAULT_PREVIEW_TEXT = '这是一段语音合成试听示例，用于确认当前音色、语速和停顿节奏是否自然舒适。';

function isLoopbackHost(host) {
  return host === 'localhost' || host === '127.0.0.1' || host === '::1';
}

/**
 * 校验语音合成接口地址：
 * - 独立于视频平台 safeFetch，严禁携带任何平台 Cookie、不跟随重定向；
 * - 远端必须为 https 且禁止访问私有内网/保留 IP/元数据地址；
 * - 显式放行本机环回地址（localhost / 127.0.0.1 / ::1）以便自建兼容网关。
 */
function assertSafeTtsUrl(rawUrl) {
  let url;
  try {
    url = new URL(String(rawUrl || '').trim() || FISH_DEFAULT_BASE_URL);
  } catch {
    throw new Error('语音合成接口地址格式无效，请检查 Base URL 设置。');
  }
  if (url.username || url.password) throw new Error('语音合成接口地址中不允许携带账号密码。');
  const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (isLoopbackHost(host)) {
    if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('本地语音合成服务只支持 http / https 协议。');
    return url;
  }
  if (url.protocol !== 'https:') throw new Error('远程语音合成接口必须使用 https:// 协议。');
  if (net.isIP(host) !== 0) {
    const reason = describeDisallowedIp(host);
    if (reason) throw new Error(`不允许将语音合成接口指向${reason}地址：${host}`);
  }
  if (host.endsWith('.local') || host.endsWith('.internal')) {
    throw new Error(`不允许将语音合成接口指向内网域名：${host}`);
  }
  return url;
}

function buildEndpointUrl(baseUrl, pathname) {
  const parsed = assertSafeTtsUrl(baseUrl);
  const cleanBase = parsed.pathname.replace(/\/+$/, '');
  const cleanSuffix = pathname.startsWith('/') ? pathname : `/${pathname}`;
  const url = new URL(parsed.origin);
  url.pathname = `${cleanBase}${cleanSuffix}`;
  return url;
}

function clampSpeed(value) {
  const num = Number(value);
  if (!Number.isFinite(num)) return 1.0;
  return Math.max(0.5, Math.min(2.0, Math.round(num * 100) / 100));
}

function clampPauseSec(value) {
  const num = Number(value);
  if (!Number.isFinite(num) || num < 0) return 0.4;
  return Math.max(0, Math.min(2.5, Math.round(num * 100) / 100));
}

function normalizeFormat(fmt) {
  const lower = String(fmt || '').trim().toLowerCase();
  return TTS_FORMATS.includes(lower) ? lower : 'mp3';
}

function clampBgmVolume(value) {
  const num = Number(value);
  if (!Number.isFinite(num)) return 0.18;
  return Math.max(0.02, Math.min(0.8, Math.round(num * 100) / 100));
}

function clampFadeSec(value, fallback = 1.5) {
  const num = Number(value);
  if (!Number.isFinite(num) || num < 0) return fallback;
  return Math.max(0, Math.min(8, Math.round(num * 10) / 10));
}

function clampPadSec(value, fallback = 0.5) {
  const num = Number(value);
  if (!Number.isFinite(num) || num < 0) return fallback;
  return Math.max(0, Math.min(10, Math.round(num * 10) / 10));
}

function getCodecArgsForFormat(format) {
  const target = normalizeFormat(format);
  if (target === 'wav') return ['-c:a', 'pcm_s16le'];
  if (target === 'm4a') return ['-c:a', 'aac', '-b:a', '192k', '-movflags', '+faststart'];
  return ['-c:a', 'libmp3lame', '-b:a', '192k'];
}

/** 精确探测音频浮点时长（秒），用于精准计算片尾余韵与淡出起点，避免尾音被截断。 */
function probeExactDurationSec(ffmpegPath, filePath) {
  return new Promise((resolve) => {
    if (!ffmpegPath || !filePath || !fs.existsSync(filePath)) {
      resolve({ durationSec: 0, hasAudio: false });
      return;
    }
    const child = spawn(ffmpegPath, ['-hide_banner', '-i', path.resolve(filePath)], {
      stdio: ['ignore', 'ignore', 'pipe'],
      windowsHide: true,
    });
    let stderr = '';
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => {
      if (stderr.length < 16384) stderr += chunk;
    });
    child.on('error', () => resolve({ durationSec: 0, hasAudio: false }));
    child.on('close', () => {
      const m = stderr.match(/Duration:\s*(\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?/);
      const durationSec = m
        ? Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]) + (m[4] ? Number(`0.${m[4]}`) : 0)
        : 0;
      const hasAudio = /Stream #\d+:\d+.*Audio:/i.test(stderr);
      resolve({ durationSec, hasAudio });
    });
  });
}

/**
 * 清洗待配音文稿：剔除 SRT 序号/时间轴、行内时间戳与常见 Markdown 排版符号，
 * 避免语音引擎把 `[01:23]`、`##`、`**` 等元字符机械读出。
 */
function cleanTextForTts(rawText, { stripTimestamps = true, stripMarkdown = true } = {}) {
  let text = String(rawText || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');

  if (stripTimestamps) {
    // 剔除标准 SRT 时间码行及紧邻的纯数字序号行
    text = text
      .replace(/^\s*\d+\s*\n\s*\d{2}:\d{2}:\d{2}[,.]\d{3}\s*-->\s*\d{2}:\d{2}:\d{2}[,.]\d{3}[^\n]*\n?/gm, '')
      .replace(/^\s*\d{2}:\d{2}:\d{2}[,.]\d{3}\s*-->\s*\d{2}:\d{2}:\d{2}[,.]\d{3}[^\n]*$/gm, '')
      // 剔除常见 [01:23] / [01:02:03] / (01:23) 时间戳标签
      .replace(/(?:\[|\()\s*\d{1,2}:\d{2}(?::\d{2})?\s*(?:\]|\))\s*/g, '');
  }

  if (stripMarkdown) {
    text = text
      // 代码块围栏
      .replace(/```[^\n]*\n([\s\S]*?)```/g, '$1')
      // 图片 ![alt](url) 直接移除，链接 [label](url) 保留可读文字
      .replace(/!\[[^\]]*\]\([^)]+\)/g, '')
      .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
      // 标题、引用、无序/有序列表前缀、水平分隔线
      .replace(/^\s{0,3}#{1,6}\s+/gm, '')
      .replace(/^\s{0,3}>\s?/gm, '')
      .replace(/^\s*[-*_]{3,}\s*$/gm, '')
      .replace(/^\s*[-*+]\s+/gm, '')
      // 行内粗体、斜体、删除线、行内代码
      .replace(/\*\*([^*]+)\*\*/g, '$1')
      .replace(/__([^_]+)__/g, '$1')
      .replace(/~~([^~]+)~~/g, '$1')
      .replace(/`([^`]+)`/g, '$1');
  }

  return text
    .split(/\n{2,}/)
    .map((para) =>
      para
        .split('\n')
        .map((line) => line.replace(/[ \t]+/g, ' ').trim())
        .filter(Boolean)
        .join('\n'),
    )
    .filter(Boolean)
    .join('\n\n')
    .trim();
}

/** 从文稿中截取适合「试听一句」的短片段（默认 <= 60 字，尽量停在自然句末）。 */
function extractPreviewSnippet(cleanedText, maxChars = 60) {
  const flat = String(cleanedText || '').replace(/\s+/g, ' ').trim();
  if (!flat) return DEFAULT_PREVIEW_TEXT;
  if (flat.length <= maxChars) return flat;
  const slice = flat.slice(0, maxChars);
  const stopIdx = Math.max(
    slice.lastIndexOf('。'),
    slice.lastIndexOf('！'),
    slice.lastIndexOf('？'),
    slice.lastIndexOf('!'),
    slice.lastIndexOf('?'),
    slice.lastIndexOf('；'),
    slice.lastIndexOf('，'),
    slice.lastIndexOf(','),
  );
  if (stopIdx >= Math.floor(maxChars * 0.4)) {
    return slice.slice(0, stopIdx + 1).trim();
  }
  return slice.trim();
}

/**
 * 将长文稿按自然段与句末标点智能切分为适合 Fish Audio 单次合成的片段数组。
 * 每项返回 `{ text, isParagraphEnd }`，便于在自然段之间插入停顿静音。
 */
function splitTextForTts(cleanedText, maxChars = 320) {
  const paragraphs = String(cleanedText || '')
    .split(/\n{2,}/)
    .map((p) => p.replace(/\n+/g, ' ').replace(/[ \t]+/g, ' ').trim())
    .filter(Boolean);
  if (!paragraphs.length) return [];

  const limit = Math.max(80, Math.min(800, Number(maxChars) || 320));
  const segments = [];

  for (const para of paragraphs) {
    if (para.length <= limit) {
      segments.push({ text: para, isParagraphEnd: true });
      continue;
    }

    // 先按句末标点切句再贪心打包
    const rawSentences = para.match(/[^。！？!?；;]+[。！？!?；;]*\s*/g) || [para];
    const pieces = [];
    for (const s of rawSentences) {
      const trimmed = s.trim();
      if (!trimmed) continue;
      if (trimmed.length <= limit) {
        pieces.push(trimmed);
      } else {
        // 超长无句号长句再按逗号/顿号拆分或硬切
        const subParts = trimmed.match(/[^，,、]+[，,、]*\s*/g) || [trimmed];
        let buf = '';
        for (const sub of subParts) {
          if ((buf + sub).length > limit && buf) {
            pieces.push(buf.trim());
            buf = sub;
          } else {
            buf += sub;
          }
          while (buf.length > limit) {
            pieces.push(buf.slice(0, limit).trim());
            buf = buf.slice(limit);
          }
        }
        if (buf.trim()) pieces.push(buf.trim());
      }
    }

    const paraChunks = [];
    let current = '';
    for (const piece of pieces) {
      if (current && current.length + piece.length > limit) {
        paraChunks.push(current.trim());
        current = piece;
      } else {
        current = current ? `${current}${piece}` : piece;
      }
    }
    if (current.trim()) paraChunks.push(current.trim());

    for (let i = 0; i < paraChunks.length; i += 1) {
      segments.push({
        text: paraChunks[i],
        isParagraphEnd: i === paraChunks.length - 1,
      });
    }
  }

  return segments;
}

function parseErrorBody(buf, status) {
  const text = Buffer.isBuffer(buf) ? buf.toString('utf8') : String(buf || '');
  let detail = '';
  try {
    const json = JSON.parse(text);
    detail =
      (json && (json.message || json.detail || (json.error && (json.error.message || json.error)))) || '';
    if (typeof detail !== 'string') detail = JSON.stringify(detail);
  } catch {
    detail = text.trim().slice(0, 200);
  }

  if (status === 401 || status === 403) {
    return `Fish Audio API Key 无效或无权限（HTTP ${status}），请检查「设置 → 语音合成」中的密钥。`;
  }
  if (status === 402) {
    return 'Fish Audio 账户余额不足（HTTP 402），请先充值后重试。';
  }
  if (status === 422) {
    return `Fish Audio 参数校验失败（HTTP 422${detail ? `：${detail}` : ''}），请检查音色 Reference ID 或模型名称是否正确。`;
  }
  if (status === 429) {
    return 'Fish Audio 请求过于频繁或触发限流（HTTP 429），请稍后重试。';
  }
  return `Fish Audio 接口请求失败（HTTP ${status}${detail ? `：${detail}` : ''}）`;
}

function requestBuffer(url, { method = 'GET', headers = {}, body = null, signal, timeoutMs = 45000, transport = null } = {}) {
  const client = transport || (url.protocol === 'https:' ? https : http);
  return new Promise((resolve, reject) => {
    const reqHeaders = { ...headers };
    const payload = body == null ? null : Buffer.isBuffer(body) ? body : Buffer.from(String(body), 'utf8');
    if (payload) reqHeaders['Content-Length'] = String(payload.length);

    let settled = false;
    const finish = (err, value) => {
      if (settled) return;
      settled = true;
      if (signal) signal.removeEventListener('abort', onAbort);
      if (err) reject(err);
      else resolve(value);
    };

    const req = client.request(url, { method, headers: reqHeaders }, (res) => {
      const status = res.statusCode || 0;
      if (status >= 300 && status < 400) {
        res.resume();
        finish(new Error(`语音合成接口返回了不允许的重定向（HTTP ${status}），请直接填写最终 API 地址。`));
        return;
      }
      const chunks = [];
      let total = 0;
      const maxBytes = 64 * 1024 * 1024;
      res.on('data', (chunk) => {
        total += chunk.length;
        if (total > maxBytes) {
          res.destroy();
          finish(new Error('语音合成响应体超出安全上限。'));
          return;
        }
        chunks.push(chunk);
      });
      res.on('end', () => {
        finish(null, {
          status,
          headers: res.headers || {},
          body: Buffer.concat(chunks),
        });
      });
      res.on('error', (err) => finish(isAbortError(err) ? err : new Error(`接收语音数据失败：${err.message}`)));
    });

    const onAbort = () => {
      req.destroy(createAbortError());
      finish(createAbortError());
    };
    if (signal) {
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }

    req.setTimeout(timeoutMs, () => {
      req.destroy();
      finish(new Error('连接 Fish Audio 超时，请检查网络或代理设置。'));
    });
    req.on('error', (err) => finish(isAbortError(err) ? err : new Error(`连接 Fish Audio 失败：${err.message}`)));
    if (payload) req.write(payload);
    req.end();
  });
}

function sleepAbortable(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) {
      reject(createAbortError());
      return;
    }
    const timer = setTimeout(() => {
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(createAbortError());
    };
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
  });
}

/** 测试 Fish Audio API Key 连通性并读取账户余额信息（若可用）。 */
async function testFishConnection({ baseUrl = FISH_DEFAULT_BASE_URL, apiKey = '', signal, transport = null } = {}) {
  const key = String(apiKey || '').trim();
  if (!key) throw new Error('请先填写 Fish Audio API Key。');

  const creditUrl = buildEndpointUrl(baseUrl, '/wallet/self/api-credit');
  const res = await requestBuffer(creditUrl, {
    method: 'GET',
    headers: {
      Authorization: `Bearer ${key}`,
      Accept: 'application/json',
    },
    signal,
    timeoutMs: 15000,
    transport,
  });

  if (res.status >= 200 && res.status < 300) {
    let creditText = '';
    try {
      const json = JSON.parse(res.body.toString('utf8'));
      const credit = json && (json.credit ?? json.balance ?? json.api_credit);
      if (credit !== undefined && credit !== null && credit !== '') {
        creditText = `可用余额 ${credit}`;
      }
    } catch {
      // 忽略非 JSON 返回
    }
    return { ok: true, creditText, message: creditText ? `连接成功（${creditText}）` : '连接成功，API Key 有效' };
  }

  // 若第三方兼容端点不支持 wallet 接口，降级探测 /model 列表接口
  if (res.status === 404) {
    const modelUrl = buildEndpointUrl(baseUrl, '/model');
    modelUrl.searchParams.set('self', 'true');
    modelUrl.searchParams.set('page_size', '1');
    const fallback = await requestBuffer(modelUrl, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${key}`,
        Accept: 'application/json',
      },
      signal,
      timeoutMs: 15000,
      transport,
    });
    if (fallback.status >= 200 && fallback.status < 300) {
      return { ok: true, creditText: '', message: '连接成功，API Key 有效' };
    }
    throw new Error(parseErrorBody(fallback.body, fallback.status));
  }

  throw new Error(parseErrorBody(res.body, res.status));
}

/** 拉取 Fish Audio 账号内创建的音色模型（或按关键词搜索社区公开音色）。 */
async function listFishModels({
  baseUrl = FISH_DEFAULT_BASE_URL,
  apiKey = '',
  selfOnly = true,
  query = '',
  pageSize = 20,
  signal,
  transport = null,
} = {}) {
  const key = String(apiKey || '').trim();
  if (!key) throw new Error('请先填写 Fish Audio API Key。');

  const url = buildEndpointUrl(baseUrl, '/model');
  url.searchParams.set('page_size', String(Math.max(1, Math.min(50, Number(pageSize) || 20))));
  url.searchParams.set('page_number', '1');
  if (selfOnly) url.searchParams.set('self', 'true');
  else url.searchParams.set('sort_by', 'task_count');
  if (typeof query === 'string' && query.trim()) url.searchParams.set('title', query.trim());

  const res = await requestBuffer(url, {
    method: 'GET',
    headers: {
      Authorization: `Bearer ${key}`,
      Accept: 'application/json',
    },
    signal,
    timeoutMs: 18000,
    transport,
  });

  if (res.status < 200 || res.status >= 300) {
    throw new Error(parseErrorBody(res.body, res.status));
  }

  let parsed = null;
  try {
    parsed = JSON.parse(res.body.toString('utf8'));
  } catch {
    throw new Error('Fish Audio 模型列表返回格式异常。');
  }
  const items = Array.isArray(parsed && parsed.items) ? parsed.items : Array.isArray(parsed) ? parsed : [];
  return items
    .filter((item) => item && (item._id || item.id))
    .map((item) => ({
      referenceId: String(item._id || item.id).trim(),
      name: String(item.title || item.name || '未命名音色').trim().slice(0, 40),
      description: String(item.description || '').replace(/\s+/g, ' ').trim().slice(0, 100),
      languages: Array.isArray(item.languages) ? item.languages.slice(0, 5) : [],
      author: String((item.author && item.author.nickname) || '').trim(),
    }));
}

/** 调用 Fish Audio /v1/tts 合成单段音频，遇 429 自动退避重试。 */
async function synthesizeFishChunk({
  baseUrl = FISH_DEFAULT_BASE_URL,
  apiKey = '',
  model = 's2.1-pro',
  referenceId = '',
  text = '',
  speed = 1.0,
  format = 'mp3',
  mp3Bitrate = 192,
  signal,
  transport = null,
} = {}) {
  const key = String(apiKey || '').trim();
  if (!key) throw new Error('请先在「设置 → 语音合成」中配置 Fish Audio API Key。');
  const cleanText = String(text || '').trim();
  if (!cleanText) throw new Error('待合成文本为空。');

  const ttsUrl = buildEndpointUrl(baseUrl, '/v1/tts');
  const reqFormat = format === 'wav' ? 'wav' : 'mp3';
  const safeSpeed = clampSpeed(speed);
  const bodyObj = {
    text: cleanText,
    format: reqFormat,
    normalize: true,
    prosody: {
      speed: safeSpeed,
      volume: 0,
    },
  };
  if (reqFormat === 'mp3') bodyObj.mp3_bitrate = mp3Bitrate;
  const trimmedRef = String(referenceId || '').trim();
  if (trimmedRef) bodyObj.reference_id = trimmedRef;

  const headers = {
    Authorization: `Bearer ${key}`,
    'Content-Type': 'application/json',
    Accept: reqFormat === 'wav' ? 'audio/wav, application/octet-stream, */*' : 'audio/mpeg, application/octet-stream, */*',
  };
  const trimmedModel = String(model || '').trim();
  if (trimmedModel) headers.model = trimmedModel;

  const payload = JSON.stringify(bodyObj);
  let lastErr = null;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const res = await requestBuffer(ttsUrl, {
      method: 'POST',
      headers,
      body: payload,
      signal,
      timeoutMs: 60000,
      transport,
    });
    if (res.status >= 200 && res.status < 300) {
      const ct = String(res.headers['content-type'] || '').toLowerCase();
      if (ct.includes('application/json') || ct.includes('text/html') || res.body.length < 128) {
        throw new Error(parseErrorBody(res.body, res.status));
      }
      return res.body;
    }
    lastErr = new Error(parseErrorBody(res.body, res.status));
    if (res.status === 429 && attempt < 2) {
      await sleepAbortable(1200 * (attempt + 1), signal);
      continue;
    }
    throw lastErr;
  }
  throw lastErr || new Error('Fish Audio 语音合成失败。');
}

function runFfmpeg(ffmpegPath, args, { signal } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(ffmpegPath, args, { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
    let stderr = '';
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => {
      if (stderr.length < 8192) stderr += chunk;
    });

    const onAbort = () => {
      try {
        child.kill('SIGTERM');
      } catch {
        // 忽略退出异常
      }
    };
    if (signal) {
      if (signal.aborted) {
        onAbort();
        reject(createAbortError());
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }

    child.on('error', (err) => {
      if (signal) signal.removeEventListener('abort', onAbort);
      reject(new Error(`无法启动 FFmpeg：${err.message}`));
    });
    child.on('close', (code) => {
      if (signal) signal.removeEventListener('abort', onAbort);
      if (signal && signal.aborted) {
        reject(createAbortError());
        return;
      }
      if (code !== 0) {
        const tail = stderr.trim().split(/\r?\n/).slice(-3).join(' ').slice(0, 240);
        reject(new Error(`音频拼接/转码失败（FFmpeg 退出码 ${code}${tail ? `：${tail}` : ''}）`));
        return;
      }
      resolve();
    });
  });
}

/**
 * 使用内置 FFmpeg 将多个合成音频切片按自然段停顿无缝拼接并转码为 MP3 / M4A / WAV。
 */
async function concatAudioWithPauses({
  ffmpegPath,
  segmentFiles = [],
  paragraphPauseSec = 0.4,
  outputPath,
  format = 'mp3',
  workDir,
  signal,
} = {}) {
  if (!Array.isArray(segmentFiles) || !segmentFiles.length) {
    throw new Error('没有可拼接的音频切片。');
  }
  const targetFormat = normalizeFormat(format);
  const absOut = path.resolve(outputPath);
  await fsp.mkdir(path.dirname(absOut), { recursive: true });
  const tmpOut = `${absOut}.tmp-${process.pid}-${Date.now()}.${targetFormat}`;

  // 单段且格式已是目标 MP3 时直接原子复制，避免多余重编码
  if (segmentFiles.length === 1 && targetFormat === 'mp3' && segmentFiles[0].filePath.toLowerCase().endsWith('.mp3')) {
    await fsp.copyFile(segmentFiles[0].filePath, tmpOut);
    await renameWithRetry(tmpOut, absOut);
    const info = ffmpegPath ? await mediaTools.probeMediaInfo(ffmpegPath, absOut) : { durationSec: 0 };
    return { outputPath: absOut, durationSec: info.durationSec || 0, format: targetFormat };
  }

  if (!ffmpegPath || !fs.existsSync(ffmpegPath)) {
    throw new Error('缺少内置 FFmpeg，无法执行音频拼接或格式转换。');
  }

  const pauseSec = clampPauseSec(paragraphPauseSec);
  const needsPause = pauseSec > 0 && segmentFiles.some((seg, idx) => seg.isParagraphEnd && idx < segmentFiles.length - 1);
  let silencePath = '';
  const listFile = path.join(workDir, `concat-${process.pid}-${Date.now()}.txt`);

  try {
    // 统一先重采样/标准化切片，防止不同批次采样率差异导致 concat 爆音
    const normalizedEntries = [];
    for (let i = 0; i < segmentFiles.length; i += 1) {
      const seg = segmentFiles[i];
      const wavPart = path.join(workDir, `norm-${String(i).padStart(4, '0')}.wav`);
      await runFfmpeg(
        ffmpegPath,
        ['-hide_banner', '-loglevel', 'error', '-y', '-i', path.resolve(seg.filePath), '-ar', '44100', '-ac', '2', '-c:a', 'pcm_s16le', wavPart],
        { signal },
      );
      normalizedEntries.push({ filePath: wavPart, isParagraphEnd: Boolean(seg.isParagraphEnd) });
    }

    if (needsPause) {
      silencePath = path.join(workDir, `silence-${process.pid}.wav`);
      await runFfmpeg(
        ffmpegPath,
        [
          '-hide_banner',
          '-loglevel',
          'error',
          '-y',
          '-f',
          'lavfi',
          '-i',
          'anullsrc=r=44100:cl=stereo',
          '-t',
          String(pauseSec),
          '-c:a',
          'pcm_s16le',
          silencePath,
        ],
        { signal },
      );
    }

    const lines = [];
    const escapeForConcat = (p) => path.resolve(p).replace(/\\/g, '/').replace(/'/g, "'\\''");
    for (let i = 0; i < normalizedEntries.length; i += 1) {
      lines.push(`file '${escapeForConcat(normalizedEntries[i].filePath)}'`);
      if (needsPause && normalizedEntries[i].isParagraphEnd && i < normalizedEntries.length - 1) {
        lines.push(`file '${escapeForConcat(silencePath)}'`);
      }
    }
    await fsp.writeFile(listFile, `${lines.join('\n')}\n`, 'utf8');

    const codecArgs =
      targetFormat === 'wav'
        ? ['-c:a', 'pcm_s16le']
        : targetFormat === 'm4a'
          ? ['-c:a', 'aac', '-b:a', '192k', '-movflags', '+faststart']
          : ['-c:a', 'libmp3lame', '-b:a', '192k'];

    await runFfmpeg(
      ffmpegPath,
      ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'concat', '-safe', '0', '-i', listFile, ...codecArgs, tmpOut],
      { signal },
    );

    await renameWithRetry(tmpOut, absOut);
    const info = await mediaTools.probeMediaInfo(ffmpegPath, absOut);
    return { outputPath: absOut, durationSec: info.durationSec || 0, format: targetFormat };
  } catch (err) {
    await fsp.rm(tmpOut, { force: true }).catch(() => {});
    throw err;
  }
}

/**
 * 将干声直接转码/复制为目标格式（用于关闭 BGM 时的零 API 消耗重混导出）。
 */
async function transcodeDryVoice({ ffmpegPath, voicePath, outputPath, format = 'mp3', signal } = {}) {
  const absVoice = path.resolve(String(voicePath || ''));
  if (!absVoice || !fs.existsSync(absVoice)) {
    throw new Error('找不到缓存的人声干声文件，请重新生成配音。');
  }
  const targetFormat = normalizeFormat(format);
  const absOut = path.resolve(outputPath);
  await fsp.mkdir(path.dirname(absOut), { recursive: true });
  const tmpOut = `${absOut}.tmp-${process.pid}-${Date.now()}.${targetFormat}`;

  try {
    if (absVoice.toLowerCase().endsWith(`.${targetFormat}`)) {
      await fsp.copyFile(absVoice, tmpOut);
    } else {
      if (!ffmpegPath || !fs.existsSync(ffmpegPath)) {
        throw new Error('缺少内置 FFmpeg，无法转换音频格式。');
      }
      await runFfmpeg(
        ffmpegPath,
        ['-hide_banner', '-loglevel', 'error', '-y', '-i', absVoice, ...getCodecArgsForFormat(targetFormat), tmpOut],
        { signal },
      );
    }
    await renameWithRetry(tmpOut, absOut);
    const info = ffmpegPath ? await mediaTools.probeMediaInfo(ffmpegPath, absOut) : { durationSec: 0 };
    return { outputPath: absOut, durationSec: info.durationSec || 0, format: targetFormat, hasBgm: false };
  } catch (err) {
    await fsp.rm(tmpOut, { force: true }).catch(() => {});
    throw err;
  }
}

/**
 * 使用内置 FFmpeg 将纯净人声干声与背景音乐（BGM）专业混音：
 * - 支持 BGM 自动无缝循环、片头纯音乐前奏、片尾音乐余韵；
 * - 支持侧链智能人声闪避（sidechaincompress Auto-Ducking）；
 * - 支持片头淡入与片尾柔和淡出，amix normalize=0 保持人声原响度并经 alimiter 防止削波破音。
 */
async function mixVoiceWithBgm({
  ffmpegPath,
  voicePath,
  bgmPath,
  outputPath,
  format = 'mp3',
  bgmVolume = 0.18,
  ducking = true,
  loop = true,
  fadeInSec = 1.5,
  fadeOutSec = 2.5,
  introSec = 0.5,
  outroSec = 2.0,
  signal,
} = {}) {
  if (!ffmpegPath || !fs.existsSync(ffmpegPath)) {
    throw new Error('缺少内置 FFmpeg，无法执行背景音乐混音。');
  }
  const absVoice = path.resolve(String(voicePath || ''));
  const absBgm = path.resolve(String(bgmPath || ''));
  if (!absVoice || !fs.existsSync(absVoice)) {
    throw new Error('找不到缓存的人声干声文件，请重新生成配音。');
  }
  if (!absBgm || !fs.existsSync(absBgm)) {
    throw new Error('找不到选中的背景音乐文件，请确认该曲目仍在 BGM 库中。');
  }

  const voiceInfo = await probeExactDurationSec(ffmpegPath, absVoice);
  if (!voiceInfo.hasAudio || voiceInfo.durationSec <= 0) {
    throw new Error('人声音频文件无效，无法执行混音。');
  }
  const bgmInfo = await probeExactDurationSec(ffmpegPath, absBgm);
  if (!bgmInfo.hasAudio || bgmInfo.durationSec <= 0) {
    throw new Error('所选背景音乐不包含有效音频轨，请换一首音频文件。');
  }

  const targetFormat = normalizeFormat(format);
  const gain = clampBgmVolume(bgmVolume);
  const safeIntro = clampPadSec(introSec, 0.5);
  const safeOutro = clampPadSec(outroSec, 2.0);
  const totalSec = Math.max(0.2, Number((safeIntro + voiceInfo.durationSec + safeOutro).toFixed(3)));
  const effectiveBgmDur = loop ? totalSec : Math.min(totalSec, Number(bgmInfo.durationSec.toFixed(3)));
  const safeFadeIn = Math.min(clampFadeSec(fadeInSec, 1.5), Number((effectiveBgmDur / 3).toFixed(3)));
  const safeFadeOut = Math.min(clampFadeSec(fadeOutSec, 2.5), Number((effectiveBgmDur / 2).toFixed(3)));
  const fadeOutStart = Math.max(0, Number((effectiveBgmDur - safeFadeOut).toFixed(3)));
  const introMs = Math.round(safeIntro * 1000);

  const voiceChainParts = ['aformat=sample_rates=44100:channel_layouts=stereo'];
  if (introMs > 0) voiceChainParts.push(`adelay=${introMs}|${introMs}`);
  voiceChainParts.push(`apad=whole_dur=${totalSec}`, `atrim=0:${totalSec}`, 'asetpts=PTS-STARTPTS');

  const needsLoop = Boolean(loop && bgmInfo.durationSec > 0 && bgmInfo.durationSec < totalSec);
  const loopSamples = needsLoop ? Math.max(44100, Math.min(2000000000, Math.ceil((bgmInfo.durationSec + 2) * 44100))) : 0;
  const bgmBaseParts = ['aformat=sample_rates=44100:channel_layouts=stereo'];
  if (needsLoop) {
    // 在 PCM 域用 aloop 精确无缝循环，彻底避免 demuxer -stream_loop 在短 MP3 上挂起
    bgmBaseParts.push(`aloop=loop=-1:size=${loopSamples}`);
  }
  bgmBaseParts.push(`atrim=0:${effectiveBgmDur}`, 'asetpts=PTS-STARTPTS', `volume=${gain}`);
  const fadeParts = [];
  if (safeFadeIn > 0.05) fadeParts.push(`afade=t=in:st=0:d=${safeFadeIn}`);
  if (safeFadeOut > 0.05) fadeParts.push(`afade=t=out:st=${fadeOutStart}:d=${safeFadeOut}`);

  const filters = [];
  if (ducking) {
    // 使用独立的输入 2 作为侧链触发源，彻底避免 asplit + sidechaincompress + amix 环形缓冲死锁
    filters.push(`[0:a]${voiceChainParts.join(',')}[v_main]`);
    filters.push(`[2:a]${voiceChainParts.join(',')}[v_sc]`);
    filters.push(`[1:a]${bgmBaseParts.join(',')}[bgm_base]`);
    const postDuck = ['sidechaincompress=threshold=0.03:ratio=4:attack=30:release=450:makeup=1', ...fadeParts];
    filters.push(`[bgm_base][v_sc]${postDuck.join(',')}[bgm_ready]`);
  } else {
    filters.push(`[0:a]${voiceChainParts.join(',')}[v_main]`);
    const bgmAll = [...bgmBaseParts, ...fadeParts];
    filters.push(`[1:a]${bgmAll.join(',')}[bgm_ready]`);
  }
  filters.push('[v_main][bgm_ready]amix=inputs=2:duration=first:dropout_transition=0:normalize=0,alimiter=limit=0.95[out]');

  const absOut = path.resolve(outputPath);
  await fsp.mkdir(path.dirname(absOut), { recursive: true });
  const tmpOut = `${absOut}.tmp-${process.pid}-${Date.now()}.${targetFormat}`;

  const args = ['-hide_banner', '-loglevel', 'error', '-y', '-i', absVoice, '-i', absBgm];
  if (ducking) args.push('-i', absVoice);
  args.push(
    '-filter_complex',
    filters.join(';'),
    '-map',
    '[out]',
    '-t',
    String(totalSec),
    ...getCodecArgsForFormat(targetFormat),
    tmpOut,
  );

  try {
    await runFfmpeg(ffmpegPath, args, { signal });
    await renameWithRetry(tmpOut, absOut);
    const outInfo = await mediaTools.probeMediaInfo(ffmpegPath, absOut);
    return {
      outputPath: absOut,
      durationSec: outInfo.durationSec || Math.round(totalSec),
      format: targetFormat,
      hasBgm: true,
    };
  } catch (err) {
    await fsp.rm(tmpOut, { force: true }).catch(() => {});
    throw err;
  }
}

/**
 * 导入本地音频或视频（自动提取纯音轨）至应用托管 BGM 目录，确保后续移动/删除原文件不影响配音使用。
 */
async function importBgmFile({ sourcePath, bgmDir, ffmpegPath, name = '', signal } = {}) {
  const absSrc = path.resolve(String(sourcePath || '').trim());
  if (!absSrc || !fs.existsSync(absSrc)) {
    throw new Error('找不到要导入的背景音乐文件。');
  }
  const stat = await fsp.stat(absSrc);
  if (!stat.isFile() || stat.size < 128) {
    throw new Error('所选文件不是有效的音频或视频文件。');
  }

  const probe = ffmpegPath && fs.existsSync(ffmpegPath) ? await probeExactDurationSec(ffmpegPath, absSrc) : { durationSec: 0, hasAudio: true };
  if (!probe.hasAudio) {
    throw new Error('所选文件不包含音频轨，无法作为背景音乐导入。');
  }

  await fsp.mkdir(bgmDir, { recursive: true });
  const rawExt = path.extname(absSrc).toLowerCase();
  const baseName = String(name || path.basename(absSrc, rawExt) || '背景音乐').trim().slice(0, 48) || '背景音乐';
  const id = `bgm-${Date.now()}-${Math.random().toString(16).slice(2, 6)}`;
  const shouldCopyDirect = BGM_DIRECT_EXTS.has(rawExt) && stat.size <= BGM_MAX_DIRECT_COPY_BYTES;
  const targetExt = shouldCopyDirect ? rawExt : '.mp3';
  const safeSlug = sanitizeFilename(baseName, 'bgm').slice(0, 32);
  const fileName = `${id}-${safeSlug}${targetExt}`;
  const destPath = path.join(bgmDir, fileName);
  const tmpDest = `${destPath}.tmp-${process.pid}-${Date.now()}${targetExt}`;

  try {
    if (shouldCopyDirect) {
      await fsp.copyFile(absSrc, tmpDest);
    } else {
      if (!ffmpegPath || !fs.existsSync(ffmpegPath)) {
        throw new Error('缺少内置 FFmpeg，无法从视频或大文件提取背景音乐。');
      }
      await runFfmpeg(
        ffmpegPath,
        ['-hide_banner', '-loglevel', 'error', '-y', '-i', absSrc, '-vn', '-c:a', 'libmp3lame', '-b:a', '192k', tmpDest],
        { signal },
      );
    }
    await renameWithRetry(tmpDest, destPath);
    const finalStat = await fsp.stat(destPath);
    const finalInfo = ffmpegPath && fs.existsSync(ffmpegPath) ? await mediaTools.probeMediaInfo(ffmpegPath, destPath) : { durationSec: Math.round(probe.durationSec) };
    return {
      id,
      name: baseName,
      fileName,
      durationSec: finalInfo.durationSec || Math.round(probe.durationSec) || 0,
      sizeBytes: finalStat.size,
      defaultVolume: null,
      addedAt: Date.now(),
    };
  } catch (err) {
    await fsp.rm(tmpDest, { force: true }).catch(() => {});
    throw err;
  }
}

/**
 * 端到端文稿语音合成执行器：清洗 -> 分段 -> Fish Audio 逐段合成 -> FFmpeg 停顿拼接 -> 可选 BGM 混音 -> 清理临时文件。
 */
async function synthesizeDocument({
  baseUrl = FISH_DEFAULT_BASE_URL,
  apiKey = '',
  model = 's2.1-pro',
  referenceId = '',
  text = '',
  speed = 1.0,
  paragraphPauseSec = 0.4,
  format = 'mp3',
  previewOnly = false,
  stripTimestamps = true,
  stripMarkdown = true,
  outputPath,
  dryOutputPath = '',
  bgm = null,
  paths,
  ffmpegPath = '',
  signal,
  onProgress = () => {},
  transport = null,
} = {}) {
  const cleaned = cleanTextForTts(text, { stripTimestamps, stripMarkdown });
  if (!cleaned) {
    throw new Error('待配音的文稿内容为空，请确认已输入或选择有效文字。');
  }

  const targetFormat = previewOnly ? 'mp3' : normalizeFormat(format);
  const safeSpeed = clampSpeed(speed);
  const safePause = clampPauseSec(paragraphPauseSec);

  const segments = previewOnly
    ? [{ text: extractPreviewSnippet(cleaned, 60), isParagraphEnd: true }]
    : splitTextForTts(cleaned, 320);
  if (!segments.length) {
    throw new Error('待配音的文稿内容为空。');
  }

  const hasBgm = Boolean(bgm && typeof bgm.filePath === 'string' && bgm.filePath.trim());
  const baseTmp = (paths && paths.tmpDir) || path.dirname(path.resolve(outputPath));
  const workDir = path.join(baseTmp, `tts-work-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 6)}`);
  await fsp.mkdir(workDir, { recursive: true });

  try {
    const segmentFiles = [];
    for (let i = 0; i < segments.length; i += 1) {
      if (signal && signal.aborted) throw createAbortError();
      const seg = segments[i];
      onProgress({
        phase: 'synth',
        previewOnly: Boolean(previewOnly),
        current: i + 1,
        total: segments.length,
        percent: Math.max(4, Math.min(82, Math.round((i / segments.length) * 80) + 4)),
        snippet: seg.text.slice(0, 32),
      });

      const audioBuf = await synthesizeFishChunk({
        baseUrl,
        apiKey,
        model,
        referenceId,
        text: seg.text,
        speed: safeSpeed,
        format: 'mp3',
        mp3Bitrate: 192,
        signal,
        transport,
      });

      const chunkPath = path.join(workDir, `seg-${String(i).padStart(4, '0')}.mp3`);
      await fsp.writeFile(chunkPath, audioBuf);
      segmentFiles.push({ filePath: chunkPath, isParagraphEnd: seg.isParagraphEnd });
    }

    onProgress({
      phase: 'merge',
      previewOnly: Boolean(previewOnly),
      current: segments.length,
      total: segments.length,
      percent: hasBgm ? 86 : 90,
      snippet: '',
    });

    const dryTarget = dryOutputPath ? path.resolve(dryOutputPath) : hasBgm ? path.join(workDir, 'dry-voice.mp3') : path.resolve(outputPath);
    const dryFormat = hasBgm ? 'mp3' : targetFormat;
    const dryOut = await concatAudioWithPauses({
      ffmpegPath,
      segmentFiles,
      paragraphPauseSec: previewOnly ? 0 : safePause,
      outputPath: dryTarget,
      format: dryFormat,
      workDir,
      signal,
    });

    let finalOut = dryOut;
    if (hasBgm) {
      onProgress({
        phase: 'mix',
        previewOnly: Boolean(previewOnly),
        current: segments.length,
        total: segments.length,
        percent: 93,
        snippet: '',
      });
      finalOut = await mixVoiceWithBgm({
        ffmpegPath,
        voicePath: dryOut.outputPath,
        bgmPath: bgm.filePath,
        outputPath,
        format: targetFormat,
        bgmVolume: bgm.volume,
        ducking: bgm.ducking !== false,
        loop: bgm.loop !== false,
        fadeInSec: previewOnly ? Math.min(0.6, bgm.fadeInSec ?? 1.5) : bgm.fadeInSec,
        fadeOutSec: previewOnly ? Math.min(0.8, bgm.fadeOutSec ?? 2.5) : bgm.fadeOutSec,
        introSec: previewOnly ? Math.min(0.3, bgm.introSec ?? 0.5) : bgm.introSec,
        outroSec: previewOnly ? Math.min(0.8, bgm.outroSec ?? 2.0) : bgm.outroSec,
        signal,
      });
    } else if (dryOutputPath && path.resolve(dryOutputPath) !== path.resolve(outputPath)) {
      await fsp.mkdir(path.dirname(path.resolve(outputPath)), { recursive: true });
      await fsp.copyFile(dryOut.outputPath, path.resolve(outputPath));
      finalOut = { ...dryOut, outputPath: path.resolve(outputPath) };
    }

    onProgress({
      phase: 'done',
      previewOnly: Boolean(previewOnly),
      current: segments.length,
      total: segments.length,
      percent: 100,
      snippet: '',
    });

    return {
      outputPath: finalOut.outputPath,
      dryOutputPath: dryOutputPath ? dryOut.outputPath : '',
      durationSec: finalOut.durationSec,
      format: finalOut.format,
      segmentCount: segments.length,
      charCount: cleaned.replace(/\s/g, '').length,
      previewOnly: Boolean(previewOnly),
      hasBgm,
    };
  } finally {
    await fsp.rm(workDir, { recursive: true, force: true }).catch(() => {});
  }
}

/** 构造配音导出安全文件名（不含扩展名）。 */
function buildTtsFilename(title, { voiceName = '', hasBgm = false, suffix = '' } = {}) {
  const base = String(title || '文稿').trim() || '文稿';
  const voiceTag = String(voiceName || '').trim() ? `-${String(voiceName).trim()}` : '';
  const tail = suffix || (hasBgm ? '配音BGM' : '配音');
  return sanitizeFilename(`${base}${voiceTag}-${tail}`, '文稿配音');
}

module.exports = {
  FISH_DEFAULT_BASE_URL,
  FISH_MODELS,
  TTS_FORMATS,
  DEFAULT_PREVIEW_TEXT,
  assertSafeTtsUrl,
  clampSpeed,
  clampPauseSec,
  clampBgmVolume,
  clampFadeSec,
  clampPadSec,
  normalizeFormat,
  cleanTextForTts,
  extractPreviewSnippet,
  splitTextForTts,
  probeExactDurationSec,
  testFishConnection,
  listFishModels,
  synthesizeFishChunk,
  concatAudioWithPauses,
  transcodeDryVoice,
  mixVoiceWithBgm,
  importBgmFile,
  synthesizeDocument,
  buildTtsFilename,
};
