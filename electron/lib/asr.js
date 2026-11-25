'use strict';

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const { safeDownload, isAbortError, createAbortError } = require('./safeFetch');
const { throwIfAborted } = require('./util');

// 可选的识别模型。文件来自 whisper.cpp 官方仓库，大小和校验值在首次下载后已核对并固定在这里。
const MODEL_REPO = 'ggerganov/whisper.cpp';
const MODELS = Object.freeze({
  'small-q5_1': {
    id: 'small-q5_1',
    file: 'ggml-small-q5_1.bin',
    label: '快速',
    hint: '体积小、速度快，中文准确率一般',
    sizeBytes: 190085487,
    sha256: 'ae85e4a935d7a567bd102fe55afc16bb595bdb618e11b2fc7591bc08120411bb',
  },
  'large-v3-turbo-q5_0': {
    id: 'large-v3-turbo-q5_0',
    file: 'ggml-large-v3-turbo-q5_0.bin',
    label: '更准确',
    hint: '中文识别明显更准，首次需要下载约 574 MB',
    sizeBytes: 574041195,
    sha256: '394221709cd5ad1f40c46e6031ca61bce88931e6e088c188294c6d5a55ffa7e2',
  },
});
// 默认用更准确的模型：实测 5 分钟音频约 1 分钟识别完，比快速版慢一倍，但中文错字少很多
const DEFAULT_MODEL_ID = 'large-v3-turbo-q5_0';

// 支持的识别语种（与 whisper.cpp -l 参数对应）
const LANGUAGES = Object.freeze({
  zh: '中文',
  auto: '自动检测',
  en: '英文',
  ja: '日文',
});

// 引导识别模型输出简体中文、普通话口语，减少繁体和空格混入
const INITIAL_PROMPT = '以下是普通话的句子，使用简体中文。';
const TERMINAL_PUNCT = /[。！？!?…]+[”’"」』）)]*$/;

/** 组合语种默认引导语与用户自定义专业热词。 */
function buildPrompt(language = 'zh', hotwords = '') {
  const cleanedWords = String(hotwords || '')
    .split(/[\n,，、;；]+/)
    .map((w) => w.trim())
    .filter(Boolean)
    .join('、')
    .slice(0, 220);
  if (language === 'zh') {
    return cleanedWords ? `${INITIAL_PROMPT}专业术语和常见词：${cleanedWords}。` : INITIAL_PROMPT;
  }
  return cleanedWords;
}

function getModel(modelId) {
  const model = MODELS[modelId];
  if (!model) throw new Error(`未知的识别模型：${modelId}`);
  return model;
}

function listModels() {
  return Object.values(MODELS).map((model) => ({ ...model, urls: modelUrls(model) }));
}

function modelUrls(model, { mirrorFirst = false } = {}) {
  const file = encodeURIComponent(model.file);
  const official = `https://huggingface.co/${MODEL_REPO}/resolve/main/${file}`;
  const mirror = `https://hf-mirror.com/${MODEL_REPO}/resolve/main/${file}`;
  return mirrorFirst ? [mirror, official] : [official, mirror];
}

function modelPath(modelsDir, modelId) {
  return path.join(modelsDir, getModel(modelId).file);
}

/** 模型文件是否已经完整下载。 */
function isModelReady(modelsDir, modelId) {
  const target = modelPath(modelsDir, modelId);
  try {
    return fs.statSync(target).size === getModel(modelId).sizeBytes;
  } catch {
    return false;
  }
}

/** 删除已下载的模型及残留临时文件，释放磁盘空间。 */
async function deleteModel(modelsDir, modelId) {
  const target = modelPath(modelsDir, modelId);
  await fsp.rm(target, { force: true }).catch(() => {});
  await fsp.rm(`${target}.part`, { force: true }).catch(() => {});
}

/** 统计模型目录与历史记录的磁盘占用（字节）。 */
function getStorageStats(paths) {
  let modelsBytes = 0;
  try {
    for (const entry of fs.readdirSync(paths.modelsDir, { withFileTypes: true })) {
      if (!entry.isFile()) continue;
      try {
        modelsBytes += fs.statSync(path.join(paths.modelsDir, entry.name)).size;
      } catch {
        // 忽略并发删除
      }
    }
  } catch {
    modelsBytes = 0;
  }
  let historyBytes = 0;
  if (paths.history) {
    try {
      historyBytes = fs.statSync(paths.history).size;
    } catch {
      historyBytes = 0;
    }
  }
  let bgmBytes = 0;
  if (paths.bgmDir) {
    try {
      for (const entry of fs.readdirSync(paths.bgmDir, { withFileTypes: true })) {
        if (!entry.isFile()) continue;
        try {
          bgmBytes += fs.statSync(path.join(paths.bgmDir, entry.name)).size;
        } catch {
          // 忽略并发删除
        }
      }
    } catch {
      bgmBytes = 0;
    }
  }
  return { modelsBytes, historyBytes, bgmBytes, totalBytes: modelsBytes + historyBytes + bgmBytes };
}

async function sha256File(filePath, signal) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(filePath);
    const onAbort = () => stream.destroy(createAbortError());
    stream.on('data', (chunk) => {
      hash.update(chunk);
      if (signal && signal.aborted) onAbort();
    });
    stream.on('error', reject);
    stream.on('end', () => {
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve(hash.digest('hex'));
    });
    if (signal) {
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
    }
  });
}

/**
 * 确保模型文件存在（首次使用时下载，带进度与断点续传），返回模型路径。
 * 下载后会核对文件大小和校验值，不通过就删除并换下一个下载源。
 */
async function ensureModel(modelsDir, modelId, { signal, onProgress, mirrorFirst = true } = {}) {
  const model = getModel(modelId);
  const target = modelPath(modelsDir, modelId);
  if (isModelReady(modelsDir, modelId)) return target;
  fs.mkdirSync(modelsDir, { recursive: true });
  await fsp.rm(target, { force: true }); // 清掉上次大小不完整的目标文件（保留 .part 供断点续传）

  const failures = [];
  for (const url of modelUrls(model, { mirrorFirst })) {
    try {
      await safeDownload(url, target, {
        signal,
        resume: true,
        connectTimeoutMs: 15000,
        timeoutMs: 60000,
        onProgress: (progress) =>
          onProgress?.({
            received: progress.received,
            total: progress.total || model.sizeBytes,
            bytesPerSec: progress.bytesPerSec || 0,
          }),
      });
      const size = fs.statSync(target).size;
      if (size !== model.sizeBytes) throw new Error(`文件大小不对（${size} 字节，应为 ${model.sizeBytes} 字节）`);
      if (model.sha256) {
        const digest = await sha256File(target, signal);
        if (digest !== model.sha256) throw new Error('文件校验值不匹配');
      }
      onProgress?.({ received: model.sizeBytes, total: model.sizeBytes, bytesPerSec: 0 });
      return target;
    } catch (err) {
      if (isAbortError(err)) throw err;
      // 只有下载完成后校验不通过才清理目标与 .part，避免坏数据反复续传
      await fsp.rm(target, { force: true }).catch(() => {});
      if (/大小不对|校验值不匹配/.test(err.message)) {
        await fsp.rm(`${target}.part`, { force: true }).catch(() => {});
      }
      failures.push(err.message);
    }
  }
  throw new Error(`模型下载失败（${failures.join('；')}）。请检查网络后重试。`);
}

const MAX_OUTPUT_CHARS = 16384;

/** 运行外部命令，逐行回调输出；输出缓冲区有界，支持优雅取消。 */
function runProcess(command, args, { signal, onStdout, onStderr, cwd } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      ...(cwd ? { cwd } : {}),
    });
    const state = { code: null, stdout: '', stderr: '' };
    let killTimer = null;
    const onAbort = () => {
      try {
        child.kill('SIGTERM');
      } catch {
        // 忽略已退出进程
      }
      killTimer = setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {
          // 忽略已退出进程
        }
      }, 1500);
    };
    const cleanup = () => {
      if (killTimer) clearTimeout(killTimer);
      if (signal) signal.removeEventListener('abort', onAbort);
    };
    const attach = (stream, key, onLine) => {
      stream.setEncoding('utf8');
      let pending = '';
      stream.on('data', (chunk) => {
        const next = state[key] + chunk;
        state[key] = next.length > MAX_OUTPUT_CHARS ? next.slice(-MAX_OUTPUT_CHARS) : next;
        pending += chunk;
        if (!onLine) return;
        let index;
        while ((index = pending.indexOf('\n')) >= 0) {
          const line = pending.slice(0, index).replace(/\r$/, '');
          pending = pending.slice(index + 1);
          onLine(line);
        }
      });
      stream.on('end', () => {
        const tail = pending.replace(/\r$/, '');
        if (onLine && tail.trim()) onLine(tail);
      });
    };
    attach(child.stdout, 'stdout', onStdout);
    attach(child.stderr, 'stderr', onStderr);
    child.on('error', (err) => {
      cleanup();
      reject(new Error(`无法启动 ${path.basename(command)}：${err.message}`));
    });
    child.on('close', (code) => {
      cleanup();
      if (signal && signal.aborted) {
        reject(createAbortError());
        return;
      }
      state.code = code;
      resolve(state);
    });
    if (signal) {
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }
  });
}

/** 读取 WAV 文件的时长（毫秒）。 */
function readWavDurationMs(filePath) {
  const handle = fs.openSync(filePath, 'r');
  try {
    const header = Buffer.alloc(12);
    if (fs.readSync(handle, header, 0, 12, 0) !== 12 || header.toString('ascii', 0, 4) !== 'RIFF') return 0;
    let offset = 12;
    let byteRate = 0;
    const chunk = Buffer.alloc(8);
    while (fs.readSync(handle, chunk, 0, 8, offset) === 8) {
      const id = chunk.toString('ascii', 0, 4);
      const size = chunk.readUInt32LE(4);
      if (id === 'fmt ') {
        const fmt = Buffer.alloc(Math.min(size, 16));
        fs.readSync(handle, fmt, 0, fmt.length, offset + 8);
        byteRate = fmt.readUInt32LE(8);
      } else if (id === 'data') {
        return byteRate ? Math.round((size / byteRate) * 1000) : 0;
      }
      offset += 8 + size + (size % 2);
    }
    return 0;
  } finally {
    fs.closeSync(handle);
  }
}

function defaultThreads() {
  return Math.max(2, Math.min(8, os.cpus().length - 2));
}

/** 用 ffmpeg 把音频（或指定时间区间）转成识别需要的 16kHz 单声道 WAV。 */
async function decodeToWav({ ffmpegPath, inputPath, signal, workDir, startSec = 0, endSec = 0 }) {
  const safeStart = Number.isFinite(Number(startSec)) && Number(startSec) > 0 ? Number(startSec) : 0;
  const safeEnd = Number.isFinite(Number(endSec)) && Number(endSec) > safeStart ? Number(endSec) : 0;
  const wavPath = path.join(workDir, `${path.basename(inputPath, path.extname(inputPath))}-${Date.now()}.wav`);
  await fsp.rm(wavPath, { force: true });
  const args = ['-hide_banner', '-loglevel', 'error', '-y'];
  if (safeStart > 0) args.push('-ss', String(safeStart));
  args.push('-i', inputPath);
  if (safeEnd > safeStart) args.push('-t', String(safeEnd - safeStart));
  args.push('-vn', '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le', wavPath);
  const { code, stderr } = await runProcess(ffmpegPath, args, { signal });
  if (code !== 0) {
    const detail = (stderr || '').trim().split('\n').slice(-2).join(' ');
    throw new Error(`音频解码失败${detail ? `：${detail}` : ''}`);
  }
  return { wavPath, durationMs: readWavDurationMs(wavPath), offsetSec: safeStart };
}

const SEGMENT_LINE = /^\[(\d+):(\d+):(\d+)[.,](\d+)\s*-->\s*(\d+):(\d+):(\d+)[.,](\d+)\]/;
const PROGRESS_LINE = /progress\s*=\s*(\d+)\s*%/;

const GPU_FALLBACK_RE = /metal|vulkan|vk::|ggml_vulkan|cuda|opencl|gpu|flash|failed to initialize|unknown argument.*-fa/i;

/** 调用 whisper-cli 识别，返回带起止时间的文本片段。开启 Flash Attention 并在 GPU（Metal / Vulkan）异常时自动回退纯 CPU。 */
async function transcribeWav({
  whisperPath,
  modelPath,
  wavPath,
  workDir,
  threads = defaultThreads(),
  language = 'zh',
  hotwords = '',
  signal,
  onProgress,
  durationMs = 0,
  useGpu = true,
}) {
  const resolvedWhisperPath = path.resolve(whisperPath);
  const resolvedModelPath = path.resolve(modelPath);
  const resolvedWavPath = path.resolve(wavPath);
  const resolvedOutPrefix = path.resolve(path.join(workDir, 'transcript'));
  const whisperCwd = path.dirname(resolvedWhisperPath);
  await fsp.rm(`${resolvedOutPrefix}.json`, { force: true });
  const report = (percent) => {
    if (onProgress && Number.isFinite(percent)) onProgress(Math.max(0, Math.min(100, Math.round(percent))));
  };
  const lang = LANGUAGES[language] ? language : 'zh';
  const prompt = buildPrompt(lang, hotwords);
  const startedAt = Date.now();
  const buildArgs = (gpu) => [
    '-m',
    resolvedModelPath,
    '-f',
    resolvedWavPath,
    '-l',
    lang,
    '-t',
    String(threads),
    '-ojf',
    '-of',
    resolvedOutPrefix,
    '-pp',
    '-np',
    ...(gpu ? ['-fa'] : ['-ng']),
    ...(prompt ? ['--prompt', prompt] : []),
  ];
  const runOnce = (gpu) =>
    runProcess(resolvedWhisperPath, buildArgs(gpu), {
      signal,
      cwd: whisperCwd,
      onStdout: (line) => {
        const match = line.match(SEGMENT_LINE);
        if (match && durationMs > 0) {
          const startMs = (Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3])) * 1000 + Number(match[4]);
          report((startMs / durationMs) * 100);
        }
      },
      onStderr: (line) => {
        const match = line.match(PROGRESS_LINE);
        if (match) report(Number(match[1]));
      },
    });

  let { code, stderr } = await runOnce(useGpu);
  if (code !== 0 && useGpu && (GPU_FALLBACK_RE.test(stderr || '') || !fs.existsSync(`${resolvedOutPrefix}.json`))) {
    await fsp.rm(`${resolvedOutPrefix}.json`, { force: true });
    ({ code, stderr } = await runOnce(false));
  }
  if (code !== 0) {
    const detail = (stderr || '').trim().split('\n').slice(-3).join(' ');
    throw new Error(`语音识别失败${detail ? `：${detail}` : ''}`);
  }
  let json;
  try {
    json = JSON.parse(await fsp.readFile(`${resolvedOutPrefix}.json`, 'utf8'));
  } catch {
    throw new Error('语音识别没有产生结果文件。');
  }
  report(100);
  return { cues: tokensToCues(json.transcription), totalMs: Date.now() - startedAt };
}

// 识别结果里的内部标记，如 [_BEG_]、[_TT_1484]
const SPECIAL_TOKEN = /^\[_.*\]$/;
const seconds = (item, key) => Math.max(0, Number(item && item.offsets && item.offsets[key]) || 0) / 1000;

/** 段落内的文字按字数比例摊到段落的时间段上。 */
function interpolatePieces(text, start, end) {
  const chars = [...text];
  const pieces = [];
  let buffer = '';
  let pieceStart = start;
  let consumed = 0;
  for (const ch of chars) {
    buffer += ch;
    consumed += 1;
    if (TERMINAL_PUNCT.test(ch)) {
      const at = start + ((end - start) * consumed) / chars.length;
      pieces.push({ text: buffer, start: pieceStart, end: at });
      buffer = '';
      pieceStart = at;
    }
  }
  if (buffer.trim()) pieces.push({ text: buffer, start: pieceStart, end });
  return pieces;
}

/**
 * 把一段识别结果切成若干片，每片带自己的起止时间。
 * 词条能和段落文字逐一对上时，用词条的时间（精确到约 0.1 秒）；
 * 对不上时按字数比例在段落时间内摊开。
 * 对不上的情况很常见：有些模型会把一个汉字拆成半个字节的词条，这种词条单独取出来是乱码，
 * 所以正文永远以段落文字为准，词条只负责提供时间。
 */
function segmentPieces(segment) {
  const text = String((segment && segment.text) || '');
  const start = seconds(segment, 'from');
  const end = Math.max(start, seconds(segment, 'to'));
  const tokens = (Array.isArray(segment && segment.tokens) ? segment.tokens : []).filter(
    (token) => token && typeof token.text === 'string' && token.text.trim() && !SPECIAL_TOKEN.test(token.text.trim()),
  );

  const marks = [];
  let cursor = 0;
  for (const token of tokens) {
    let index = text.indexOf(token.text, cursor);
    if (index >= 0) {
      marks.push({ char: index + (token.text.length - token.text.trimStart().length), start: seconds(token, 'from'), end: seconds(token, 'to') });
      cursor = index + token.text.length;
      continue;
    }
    const trimmed = token.text.trimStart();
    index = text.indexOf(trimmed, cursor);
    if (index < 0) {
      return interpolatePieces(text, start, end);
    }
    marks.push({ char: index, start: seconds(token, 'from'), end: seconds(token, 'to') });
    cursor = index + trimmed.length;
  }
  if (!marks.length) return interpolatePieces(text, start, end);

  // 每一片从自己第一个字开始，到下一片第一个字之前结束
  return marks
    .map((mark, index) => {
      const next = index + 1 < marks.length ? marks[index + 1].char : text.length;
      return { text: text.slice(mark.char, next), start: mark.start, end: Math.max(mark.start, mark.end) };
    })
    .filter((piece) => piece.text);
}

/**
 * 把识别结果合并成带起止时间的片段，供后续断句。
 * 遇到句末标点、较长停顿或长度上限就切开，所以每个片段基本对应一句话。
 */
function tokensToCues(transcription) {
  const cues = [];
  let current = null;
  const close = () => {
    if (current && current.text.trim()) cues.push(current);
    current = null;
  };
  const push = (piece) => {
    if (!piece.text) return;
    if (current && piece.start - current.end > 1.0) close();
    if (!current) current = { start: piece.start, end: piece.end, text: '' };
    current.text += piece.text; // 原样拼接，空格清理交给文稿整理环节
    current.end = Math.max(current.end, piece.end);
    const cleaned = current.text.trimEnd();
    if (TERMINAL_PUNCT.test(cleaned) || cleaned.length >= 60) close();
  };

  for (const segment of Array.isArray(transcription) ? transcription : []) {
    if (!String((segment && segment.text) || '').trim()) continue;
    for (const piece of segmentPieces(segment)) push(piece);
  }
  close();
  return cues;
}

/** 一条龙：准备模型 → 解码 → 识别。临时文件放在 workDir，结束后清理。 */
/** 用 ffmpeg silencedetect 探测长音频中的自然停顿点（秒）。 */
async function detectSilencePoints({ ffmpegPath, inputPath, noiseDb = -35, minDurationSec = 0.6, signal } = {}) {
  if (!ffmpegPath || !inputPath || !fs.existsSync(inputPath)) return [];
  let stderr = '';
  try {
    await runProcess(
      ffmpegPath,
      ['-hide_banner', '-i', inputPath, '-af', `silencedetect=n=${noiseDb}dB:d=${minDurationSec}`, '-f', 'null', '-'],
      {
        signal,
        onStderr: (chunk) => {
          if (stderr.length < 131072) stderr += chunk;
        },
      },
    );
  } catch (err) {
    if (isAbortError(err)) throw err;
    return [];
  }
  const points = [];
  const re = /silence_end:\s*([\d.]+)\s*\|\s*silence_duration:\s*([\d.]+)/g;
  let m;
  while ((m = re.exec(stderr)) !== null) {
    const end = Number(m[1]);
    const dur = Number(m[2]);
    if (Number.isFinite(end) && Number.isFinite(dur)) {
      points.push(Math.max(0, Number((end - dur / 2).toFixed(2))));
    }
  }
  return points.sort((a, b) => a - b);
}

/**
 * 纯函数：将超长音频按自然静音停顿点划分为语义完整的若干段（默认目标 10 分钟，区间 7~15 分钟），
 * 避免单段超过 30 分钟导致 Whisper 上下文漂移或重复幻觉，同时支持流式汇报进度与精准 ETA。
 */
function planAudioSegments(
  totalSec,
  silencePoints = [],
  { longThresholdSec = 1800, chunkTargetSec = 600, minChunkSec = 420, maxChunkSec = 900 } = {},
) {
  const safeTotal = Math.max(0, Number(totalSec) || 0);
  if (safeTotal <= 0) return [];
  if (safeTotal <= longThresholdSec) return [{ startSec: 0, endSec: safeTotal }];

  const silences = (Array.isArray(silencePoints) ? silencePoints : [])
    .map(Number)
    .filter((t) => Number.isFinite(t) && t > 0 && t < safeTotal)
    .sort((a, b) => a - b);

  const segments = [];
  let cursor = 0;
  while (cursor < safeTotal - 1) {
    if (safeTotal - cursor <= maxChunkSec) {
      segments.push({ startSec: cursor, endSec: safeTotal });
      break;
    }
    const minCut = cursor + minChunkSec;
    const targetCut = cursor + chunkTargetSec;
    const maxCut = Math.min(safeTotal - 30, cursor + maxChunkSec);
    let bestCut = null;
    let bestDist = Infinity;
    for (const sp of silences) {
      if (sp < minCut || sp > maxCut) continue;
      const dist = Math.abs(sp - targetCut);
      if (dist < bestDist) {
        bestDist = dist;
        bestCut = sp;
      }
    }
    const cut = bestCut !== null ? bestCut : targetCut;
    segments.push({ startSec: cursor, endSec: cut });
    cursor = cut;
  }
  return segments;
}

const LONG_AUDIO_SPLIT_THRESHOLD_MS = 30 * 60 * 1000;

async function transcribeAudio({
  audioPath,
  modelsDir,
  modelId = DEFAULT_MODEL_ID,
  modelFile = null,
  language = 'zh',
  hotwords = '',
  startSec = 0,
  endSec = 0,
  whisperPath,
  ffmpegPath,
  workDir,
  signal,
  onEvent = () => {},
}) {
  if (!whisperPath || !fs.existsSync(whisperPath)) {
    const buildCmd = process.platform === 'win32' ? 'npm run build:whisper:win' : 'npm run build:whisper';
    throw new Error(`找不到语音识别程序（whisper-cli）。请重新安装应用，或执行 ${buildCmd}。`);
  }
  if (!ffmpegPath || !fs.existsSync(ffmpegPath)) {
    throw new Error('找不到音频解码程序（ffmpeg）。请执行 npm install 后重试。');
  }
  throwIfAborted(signal);
  fs.mkdirSync(workDir, { recursive: true });
  const model = getModel(modelId);
  const resolvedModelFile =
    modelFile && fs.existsSync(modelFile)
      ? modelFile
      : await ensureModel(modelsDir, modelId, { signal, onProgress: (progress) => onEvent({ type: 'model', ...progress }) });

  let wavPath = null;
  const chunkFiles = [];
  try {
    const decoded = await decodeToWav({ ffmpegPath, inputPath: audioPath, workDir, startSec, endSec, signal });
    wavPath = decoded.wavPath;
    const offset = decoded.offsetSec || 0;
    onEvent({ type: 'asr', durationMs: decoded.durationMs });

    // 超过 30 分钟的超长音频：按自然静音停顿点切分为 10~15 分钟语义完整段逐段识别
    if (decoded.durationMs > LONG_AUDIO_SPLIT_THRESHOLD_MS) {
      const totalSec = decoded.durationMs / 1000;
      const silences = await detectSilencePoints({ ffmpegPath, inputPath: wavPath, signal });
      const segments = planAudioSegments(totalSec, silences);
      if (segments.length > 1) {
        const allCues = [];
        let totalElapsedMs = 0;
        for (let i = 0; i < segments.length; i += 1) {
          throwIfAborted(signal);
          const seg = segments[i];
          const segDir = path.join(workDir, `seg-${i + 1}`);
          fs.mkdirSync(segDir, { recursive: true });
          const segWav = path.join(segDir, 'audio.wav');
          chunkFiles.push(segDir);
          await runProcess(
            ffmpegPath,
            ['-hide_banner', '-y', '-ss', String(seg.startSec), '-t', String(seg.endSec - seg.startSec), '-i', wavPath, '-c', 'copy', segWav],
            { signal },
          );
          const segDurMs = Math.max(1000, Math.round((seg.endSec - seg.startSec) * 1000));
          const part = await transcribeWav({
            whisperPath,
            modelPath: resolvedModelFile,
            wavPath: segWav,
            workDir: segDir,
            language,
            hotwords,
            signal,
            durationMs: segDurMs,
            onProgress: (segPct) => {
              const segWeight = (seg.endSec - seg.startSec) / totalSec;
              const basePct = (seg.startSec / totalSec) * 100;
              onEvent({
                type: 'progress',
                percent: Math.min(99, Math.round(basePct + segPct * segWeight)),
                segmentIndex: i + 1,
                segmentTotal: segments.length,
              });
            },
          });
          totalElapsedMs += part.totalMs || 0;
          const baseShift = offset + seg.startSec;
          for (const cue of part.cues) {
            allCues.push({ ...cue, start: cue.start + baseShift, end: cue.end + baseShift });
          }
        }
        onEvent({ type: 'progress', percent: 100 });
        return { cues: allCues, model, totalMs: totalElapsedMs };
      }
    }

    const recognized = await transcribeWav({
      whisperPath,
      modelPath: resolvedModelFile,
      wavPath,
      workDir,
      language,
      hotwords,
      signal,
      durationMs: decoded.durationMs,
      onProgress: (percent) => onEvent({ type: 'progress', percent }),
    });
    const cues =
      offset > 0
        ? recognized.cues.map((cue) => ({ ...cue, start: cue.start + offset, end: cue.end + offset }))
        : recognized.cues;
    return { cues, model, totalMs: recognized.totalMs };
  } finally {
    // 调试时可设置 BILI_TRANSCRIPT_KEEP_TEMP=1 保留中间文件（解码后的音频和识别结果）
    if (process.env.BILI_TRANSCRIPT_KEEP_TEMP !== '1') {
      if (wavPath) await fsp.rm(wavPath, { force: true }).catch(() => {});
      await fsp.rm(path.join(workDir, 'transcript.json'), { force: true }).catch(() => {});
      for (const segDir of chunkFiles) {
        await fsp.rm(segDir, { recursive: true, force: true }).catch(() => {});
      }
    }
  }
}

module.exports = {
  MODELS,
  LANGUAGES,
  DEFAULT_MODEL_ID,
  INITIAL_PROMPT,
  buildPrompt,
  getModel,
  listModels,
  modelUrls,
  modelPath,
  isModelReady,
  deleteModel,
  getStorageStats,
  ensureModel,
  decodeToWav,
  detectSilencePoints,
  planAudioSegments,
  transcribeWav,
  tokensToCues,
  transcribeAudio,
  readWavDurationMs,
};
