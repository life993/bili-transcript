#!/usr/bin/env node
'use strict';

// 命令行入口。和桌面应用共用同一套核心逻辑与数据目录，方便调试和排查问题。
//
//   npm run cli -- extract <链接> [--page N] [--out 目录] [--no-whisper] [--model 模型]
//   npm run cli -- login [--png 二维码图片路径]
//   npm run cli -- logout | whoami | models
//   npm run cli -- model-download <模型>
//   npm run cli -- doctor [链接]

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const QRCode = require('qrcode');

const store = require('../electron/lib/store');
const asr = require('../electron/lib/asr');
const auth = require('../electron/lib/auth');
const video = require('../electron/lib/video');
const exporter = require('../electron/lib/exporter');
const { CookieJar } = require('../electron/lib/cookieJar');
const { createClient } = require('../electron/lib/client');
const { extractTranscript, toUserError } = require('../electron/lib/extract');
const { formatDuration } = require('../electron/lib/video');

const HELP = `B站文稿助手 · 命令行

用法：
  cli extract <链接或BV号> [--page N] [--out 目录] [--no-whisper] [--force-whisper] [--allow-preview] [--model 模型]
  cli login [--png 图片路径]      扫码登录（默认在终端里打印二维码）
  cli logout                      退出登录
  cli whoami                      查看当前登录状态
  cli models                      查看识别模型及下载状态
  cli model-download <模型>       预先下载识别模型
  cli doctor [链接]               环境自检；带链接时检查该视频的字幕和音频可用情况
`;

function createContext({ quiet = false } = {}) {
  const paths = store.getPaths();
  const jar = CookieJar.load(paths.cookies);
  const client = createClient({ jar, log: quiet ? () => {} : (message) => console.error(`  · ${message}`) });
  return { paths, jar, client };
}

function parseArgs(argv) {
  const positional = [];
  const flags = {};
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg.startsWith('--')) {
      const key = arg.slice(2);
      const next = argv[index + 1];
      if (next !== undefined && !next.startsWith('--')) {
        flags[key] = next;
        index += 1;
      } else {
        flags[key] = true;
      }
    } else {
      positional.push(arg);
    }
  }
  return { positional, flags };
}

function createReporter() {
  let lastPhase = null;
  return (event) => {
    if (event.phase !== lastPhase && lastPhase) console.error();
    lastPhase = event.phase;
    const label = { parse: '链接', video: '视频', subtitle: '字幕', model: '模型', audio: '音频', asr: '识别', format: '整理', done: '完成' }[event.phase] || event.phase;
    const percent = Number.isFinite(event.percent) ? ` ${Math.round(event.percent)}%` : '';
    process.stderr.write(`\r  [${label}] ${event.message}${percent}`.padEnd(56).slice(0, 56));
    if (event.state === 'done' || event.state === 'skipped' || event.state === 'error') {
      console.error();
      lastPhase = null;
    }
  };
}

async function cmdExtract({ positional, flags }) {
  const input = positional[0];
  if (!input) throw new Error('请提供视频链接。');
  const { paths, client } = createContext();
  const settings = store.loadSettings();
  const outDir = path.resolve(flags.out || path.join(os.homedir(), 'Downloads', 'B站文稿'));
  const report = createReporter();
  const result = await extractTranscript({
    client,
    input,
    page: flags.page ? Number(flags.page) : null,
    whisperEnabled: flags['no-whisper'] ? false : settings.whisperEnabled,
    forceWhisper: Boolean(flags['force-whisper']),
    allowPreview: Boolean(flags['allow-preview']),
    modelId: flags.model || settings.model,
    paths,
    whisperPath: store.getWhisperPath(),
    ffmpegPath: store.getFfmpegPath(),
    onEvent: report,
  });
  console.error();
  if (result.needsPage) {
    console.log(`《${result.video.title}》有 ${result.video.pages.length} 个分 P，请用 --page 指定：`);
    result.video.pages.forEach((page) => console.log(`  --page ${page.page}  ${page.part}（${formatDuration(page.duration)}）`));
    return;
  }
  console.error(`《${result.video.title}》 UP：${result.video.owner.name}  来源：${exporter.describeSource(result)}`);
  fs.mkdirSync(outDir, { recursive: true });
  const body = { body: result.transcript.plainText, srt: result.transcript.srt };
  for (const format of ['md', 'txt', 'docx', 'srt']) {
    const file = await exporter.renderExport(format, result, body);
    const target = path.join(outDir, `${file.suggestedName}.${file.extension}`);
    fs.writeFileSync(target, file.data);
    console.log(target);
  }
}

async function cmdLogin({ flags }) {
  const { client } = createContext({ quiet: true });
  const pngPath = flags.png ? path.resolve(flags.png) : null;
  const user = await auth.qrLogin(client, {
    onQr: async ({ url, imageDataUrl }) => {
      if (pngPath) {
        await QRCode.toFile(pngPath, url, { width: 360, margin: 2 });
        console.log(`二维码已保存到 ${pngPath}（约 3 分钟内有效）`);
      } else {
        console.log(await QRCode.toString(url, { type: 'terminal', small: true }));
      }
    },
    onStatus: (status) => console.log(`[${status.state}] ${status.message}`),
    signal: abortOnExit(),
  });
  console.log(`登录成功：${user.uname}`);
}

async function cmdLogout() {
  const { client } = createContext({ quiet: true });
  auth.logout(client);
  console.log('已退出登录，本地保存的登录凭证已清除。');
}

async function cmdWhoami() {
  const { client } = createContext({ quiet: true });
  const user = await client.getUserInfo({ force: true });
  console.log(user.isLogin ? `已登录：${user.uname}（uid ${user.mid}）` : '未登录');
}

async function cmdModels() {
  const paths = store.getPaths();
  const ffmpegPath = store.getFfmpegPath();
  const whisperPath = store.getWhisperPath();
  console.log(`ffmpeg：${ffmpegPath ? '可用' : '缺失'}`);
  console.log(`whisper-cli：${whisperPath ? '可用' : '缺失（执行 npm run build:whisper）'}`);
  for (const model of asr.listModels()) {
    const ready = asr.isModelReady(paths.modelsDir, model.id);
    console.log(`${ready ? '[已下载]' : '[未下载]'} ${model.id}  ${model.label}版  ${(model.sizeBytes / 1048576).toFixed(0)} MB  ${model.hint}`);
  }
}

async function cmdModelDownload({ positional }) {
  const paths = store.getPaths();
  const modelId = positional[0] || store.loadSettings().model;
  let last = -1;
  const modelFile = await asr.ensureModel(paths.modelsDir, modelId, {
    signal: abortOnExit(),
    onProgress: ({ received, total }) => {
      const percent = total ? Math.floor((received / total) * 100) : 0;
      if (percent !== last) {
        last = percent;
        process.stderr.write(`\r  下载中 ${percent}%`);
      }
    },
  });
  console.error(`\r  下载完成：${modelFile}`);
}

/** 环境自检：逐项检查依赖、登录状态，以及（给了链接时）该视频的字幕和音频可用情况。 */
async function cmdDoctor({ positional }) {
  const { paths, client } = createContext({ quiet: true });
  console.log(`数据目录：${paths.dataDir}`);
  console.log(`ffmpeg：${store.getFfmpegPath() || '缺失'}`);
  console.log(`whisper-cli：${store.getWhisperPath() || '缺失'}`);
  console.log(`WBI 签名：${client.hasSigner() ? '已启用' : '未启用（只使用不需要签名的接口）'}`);

  try {
    const user = await client.getUserInfo({ force: true });
    console.log(`登录状态：${user.isLogin ? `已登录（${user.uname}）` : '未登录'}`);
  } catch (err) {
    console.log(`登录状态检查失败：${err.message}`);
  }

  const input = positional[0];
  if (!input) return;
  const parsed = await video.resolveInput(client, video.parseInput(input));
  const info = await video.fetchVideo(client, parsed);
  const selected = video.selectPage(info, parsed.page);
  console.log(`视频：《${info.title}》 UP：${info.owner.name} 时长：${formatDuration(info.duration)} 分 P：${info.pages.length}`);
  if (info.access && info.access.isUpowerExclusive) {
    console.log(`权限：充电专属视频（${info.access.isUpowerPlay ? '当前账号已解锁完整播放' : '当前未登录或未充电，仅可试看'}）`);
  } else if (info.access && info.access.isUgcPay) {
    console.log(`权限：付费视频（${info.access.requiresPay ? '当前无完整观看权限' : '当前账号可完整观看'}）`);
  }
  console.log(`处理分 P：P${selected.page} ${selected.part}（cid ${selected.cid}）`);

  const { subtitles, attempts } = await video.listSubtitles(client, info, selected.cid, { includeWbi: client.hasSigner() });
  for (const attempt of attempts) {
    console.log(`字幕接口 ${attempt.label}：${attempt.ok ? `成功，返回 ${attempt.count} 条` : `失败（${attempt.message}）`}`);
  }
  for (const subtitle of subtitles) {
    console.log(`  字幕：${subtitle.lan} ${subtitle.lanDoc}${subtitle.isAi ? '（自动生成）' : ''}`);
  }
  if (!subtitles.length) console.log('  没有可用字幕');

  try {
    const { streams, meta } = await video.inspectAudioStreams(client, info, selected.cid, { pageDuration: selected.duration });
    console.log(`音频流：${streams.length} 条${meta && meta.isPreview ? `（仅试看片段：约 ${formatDuration(meta.streamDurationSec)} / 全长 ${formatDuration(meta.expectedDurationSec)}）` : '（完整）'}`);
    streams.forEach((stream) => console.log(`  ${stream.quality}  ${Math.round(stream.bandwidth / 1000)} kbps  ${stream.urls.length} 个地址`));
    if (meta && meta.isPreview) {
      console.log(`  提示：${video.formatPreviewWarning(meta, { hasFullSubtitle: subtitles.length > 0, context: 'extract' })}`);
    }
  } catch (err) {
    console.log(`音频流获取失败：${err.message}`);
  }
}

/** 终端里按 Ctrl+C 时取消进行中的网络请求。 */
function abortOnExit() {
  const controller = new AbortController();
  process.on('SIGINT', () => controller.abort());
  return controller.signal;
}

async function main() {
  const [, , command, ...rest] = process.argv;
  const args = parseArgs(rest);
  if (!command || command === 'help' || command === '--help' || command === '-h') {
    console.log(HELP);
    return;
  }
  const commands = {
    extract: cmdExtract,
    login: cmdLogin,
    logout: cmdLogout,
    whoami: cmdWhoami,
    models: cmdModels,
    'model-download': cmdModelDownload,
    doctor: cmdDoctor,
  };
  if (!commands[command]) {
    console.log(`未知命令：${command}\n`);
    console.log(HELP);
    process.exitCode = 1;
    return;
  }
  await commands[command](args);
}

main().catch((err) => {
  console.error(`\n出错：${toUserError(err).message}`);
  process.exitCode = 1;
});
