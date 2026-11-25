'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { extractTranscript, ExtractError, toUserError } = require('../electron/lib/extract');
const { createAbortError } = require('../electron/lib/safeFetch');

const viewData = {
  bvid: 'BV1WU411U7Yb',
  aid: 1906330939,
  title: '测试视频',
  duration: 10,
  owner: { name: 'UP主', mid: 7, face: '' },
  pages: [{ page: 1, cid: 111, part: '全一集', duration: 10 }],
};
const SUBTITLE = { subtitle: { list: [{ id_str: '9', lan: 'ai-zh', lan_doc: '中文（自动生成）', subtitle_url: '//aisubtitle.hdslb.com/s.json' }] } };
const NO_SUBTITLE = { subtitle: { list: [] } };
const AUDIO = { dash: { audio: [{ id: 30216, bandwidth: 50000, baseUrl: 'https://up.bilivideo.com/low.m4s', backupUrl: [] }] } };

const SUBTITLE_FILES = {
  '/s.json': { status: 200, json: { body: [{ from: 0, to: 1, content: '第一句' }, { from: 1, to: 2, content: '第二句' }] } },
  '/blank.json': { status: 200, json: { body: [{ from: 0, to: 1, content: '   ' }] } },
};

/** 假的接口客户端：按接口路径给出预设响应，overrides 可以覆盖。 */
function fakeClient(overrides = {}) {
  const presets = {
    '/x/frontend/finger/spi': { b_3: 'b', b_4: 'c' },
    '/x/web-interface/view': viewData,
    '/x/v2/dm/view': SUBTITLE,
    '/x/player/playurl': AUDIO,
    ...overrides,
  };
  const calls = [];
  return {
    calls,
    hasSigner: () => false,
    async callApi(pathname, options) {
      calls.push(pathname);
      const preset = presets[pathname];
      if (preset === undefined) throw new Error(`意外的接口调用：${pathname}`);
      return typeof preset === 'function' ? preset(options) : preset;
    },
    async fetchJson(url) {
      const file = new URL(url).pathname;
      calls.push(`json ${file}`);
      return SUBTITLE_FILES[file] || { status: 404, json: null };
    },
    async download(url, filePath) {
      calls.push(`download ${url}`);
      if (url.includes('fail')) throw new Error('HTTP 403');
      fs.writeFileSync(filePath, 'audio');
      return { filePath };
    },
  };
}

/** 假的语音识别：记录调用，不真的跑模型。 */
function fakeAsr(extra = {}) {
  const log = [];
  return {
    log,
    asr: {
      DEFAULT_MODEL_ID: 'fake-model',
      isModelReady: () => true,
      ensureModel: async (modelsDir, modelId) => {
        log.push(['ensureModel', modelId]);
        return '/fake/model.bin';
      },
      getModel: (id) => ({ id, label: '测试' }),
      transcribeAudio: async ({ audioPath, modelId, whisperPath, ffmpegPath }) => {
        log.push(['transcribe', fs.existsSync(audioPath), modelId, whisperPath, ffmpegPath]);
        return {
          cues: [
            { start: 0, end: 2, text: '识别出来的第一句。' },
            { start: 2, end: 4, text: '识别出来的第二句。' },
          ],
          model: { id: 'fake-model', label: '测试' },
          totalMs: 1234,
        };
      },
      ...extra,
    },
  };
}

function setup(overrides = {}, asrExtra = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bili-extract-'));
  const paths = { modelsDir: path.join(tmp, 'models'), tmpDir: path.join(tmp, 'tmp') };
  const client = fakeClient(overrides);
  const asr = fakeAsr(asrExtra);
  return { tmp, paths, client, asr };
}

function cleanup(tmp) {
  fs.rmSync(tmp, { recursive: true, force: true });
}

test('有字幕的视频：直接用字幕整理，不触发语音识别', async () => {
  const { tmp, paths, client, asr } = setup();
  try {
    const events = [];
    const result = await extractTranscript({
      client,
      input: 'https://www.bilibili.com/video/BV1WU411U7Yb/',
      paths,
      deps: asr,
      onEvent: (event) => events.push(event),
    });
    assert.equal(result.needsPage, false);
    assert.equal(result.source, 'subtitle');
    assert.equal(result.subtitle.lan, 'ai-zh');
    assert.equal(result.video.title, '测试视频');
    assert.equal(result.page.cid, 111);
    assert.equal(result.pageUrl, 'https://www.bilibili.com/video/BV1WU411U7Yb/');
    assert.equal(result.transcript.plainText, '第一句，第二句。');
    assert.equal(result.model, null);
    assert.deepEqual(asr.log, []);
    assert.deepEqual(
      events.map((event) => `${event.phase}:${event.state}`),
      ['parse:start', 'parse:done', 'video:start', 'video:done', 'subtitle:start', 'subtitle:progress', 'subtitle:done', 'format:start', 'format:done'],
    );
  } finally {
    cleanup(tmp);
  }
});

test('没有字幕的视频：自动改用本地语音识别，结束后清理临时音频', async () => {
  const { tmp, paths, client, asr } = setup({ '/x/v2/dm/view': NO_SUBTITLE, '/x/player/v2': { subtitle: { subtitles: [] } } });
  try {
    const events = [];
    const result = await extractTranscript({
      client,
      input: 'BV1WU411U7Yb',
      paths,
      deps: asr,
      whisperPath: '/fake/whisper-cli',
      ffmpegPath: '/fake/ffmpeg',
      onEvent: (event) => events.push(event),
    });
    assert.equal(result.source, 'whisper');
    assert.equal(result.subtitle, null);
    assert.equal(result.model, 'fake-model');
    assert.equal(result.modelLabel, 'Whisper 测试版');
    assert.equal(result.transcript.plainText, '识别出来的第一句。识别出来的第二句。');
    assert.deepEqual(asr.log, [
      ['ensureModel', 'fake-model'],
      ['transcribe', true, 'fake-model', '/fake/whisper-cli', '/fake/ffmpeg'],
    ]);
    assert.deepEqual(fs.readdirSync(paths.tmpDir), [], '临时音频已清理');
    assert.ok(client.calls.includes('/x/player/playurl'));
    assert.ok(!client.calls.some((call) => call.includes('wbi')), '没有签名器时不会调用需要签名的接口');

    // 假的语音识别不发进度事件，所以识别阶段只有“开始”和“完成”
    const phases = events.map((event) => event.phase);
    assert.deepEqual(phases, ['parse', 'parse', 'video', 'video', 'subtitle', 'subtitle', 'model', 'model', 'audio', 'audio', 'asr', 'asr', 'format', 'format']);
    assert.ok(events.some((event) => event.phase === 'subtitle' && event.state === 'skipped'), '字幕阶段标记为跳过');
    assert.ok(events.some((event) => event.phase === 'model' && event.state === 'done'), '模型阶段显式报完成');
    assert.ok(events.some((event) => event.phase === 'asr' && event.state === 'done' && /耗时 1 秒/.test(event.message)));
  } finally {
    cleanup(tmp);
  }
});

test('“强制语音识别”会跳过字幕查找', async () => {
  const { tmp, paths, client, asr } = setup();
  try {
    const result = await extractTranscript({
      client,
      input: 'BV1WU411U7Yb',
      paths,
      deps: asr,
      forceWhisper: true,
      whisperPath: '/fake/whisper-cli',
      ffmpegPath: '/fake/ffmpeg',
    });
    assert.equal(result.source, 'whisper');
    assert.ok(!client.calls.includes('/x/v2/dm/view'));
  } finally {
    cleanup(tmp);
  }
});

test('没有字幕且关闭了语音识别：给出可操作的提示', async () => {
  const { tmp, paths, client, asr } = setup({ '/x/v2/dm/view': NO_SUBTITLE, '/x/player/v2': { subtitle: {} } });
  try {
    await assert.rejects(
      extractTranscript({ client, input: 'BV1WU411U7Yb', paths, deps: asr, whisperEnabled: false }),
      (err) => err instanceof ExtractError && err.code === 'NO_SUBTITLE' && /本地语音识别/.test(err.message),
    );
    assert.deepEqual(asr.log, []);
  } finally {
    cleanup(tmp);
  }
});

test('多 P 视频没有指定分 P 时，先返回分 P 列表', async () => {
  const multi = { ...viewData, pages: [...viewData.pages, { page: 2, cid: 222, part: '第二段', duration: 5 }] };
  const { tmp, paths, client } = setup({ '/x/web-interface/view': multi });
  try {
    const result = await extractTranscript({ client, input: 'BV1WU411U7Yb', paths });
    assert.equal(result.needsPage, true);
    assert.equal(result.video.pages.length, 2);
    assert.deepEqual(client.calls, ['/x/web-interface/view'], '选好分 P 之前不继续往下走');

    const chosen = await extractTranscript({ client, input: 'https://www.bilibili.com/video/BV1WU411U7Yb/?p=2', paths, page: 1 });
    assert.equal(chosen.page.cid, 222, '链接里的 ?p= 优先于界面选择');
  } finally {
    cleanup(tmp);
  }
});

test('各类失败都会变成带中文说明的错误', async () => {
  const { tmp, paths, client, asr } = setup({
    '/x/v2/dm/view': { subtitle: { list: [{ ...SUBTITLE.subtitle.list[0], subtitle_url: '//aisubtitle.hdslb.com/blank.json' }] } },
  });
  try {
    await assert.rejects(extractTranscript({ client, input: 'hello', paths }), (err) => /没有识别到/.test(err.message));
    assert.equal(toUserError(new Error('boom')).message, 'boom');
    assert.equal(toUserError(createAbortError()).code, 'ABORTED');
    assert.equal(toUserError(null).code, 'UNKNOWN');

    const empty = await extractTranscript({ client, input: 'BV1WU411U7Yb', paths, deps: asr, whisperEnabled: false }).catch((err) => err);
    assert.ok(empty instanceof ExtractError);
    assert.equal(empty.code, 'NO_SUBTITLE', '字幕文件里没有文字，等同于没有字幕');
  } finally {
    cleanup(tmp);
  }
});

test('音频主地址失败时换备用地址；取消操作会立即中断', async () => {
  const { tmp, paths, client, asr } = setup({
    '/x/v2/dm/view': NO_SUBTITLE,
    '/x/player/v2': { subtitle: {} },
    '/x/player/playurl': { dash: { audio: [{ id: 30216, bandwidth: 1, baseUrl: 'https://up.bilivideo.com/fail.m4s', backupUrl: ['https://bk.bilivideo.com/ok.m4s'] }] } },
  });
  try {
    const result = await extractTranscript({
      client,
      input: 'BV1WU411U7Yb',
      paths,
      deps: asr,
      whisperPath: '/w',
      ffmpegPath: '/f',
    });
    assert.equal(result.source, 'whisper');
    assert.deepEqual(
      client.calls.filter((call) => call.startsWith('download')),
      ['download https://up.bilivideo.com/fail.m4s', 'download https://bk.bilivideo.com/ok.m4s'],
    );
  } finally {
    cleanup(tmp);
  }

  const noAudio = setup({ '/x/v2/dm/view': NO_SUBTITLE, '/x/player/v2': { subtitle: {} }, '/x/player/playurl': { dash: {} } });
  try {
    const err = await extractTranscript({
      client: noAudio.client,
      input: 'BV1WU411U7Yb',
      paths: noAudio.paths,
      deps: noAudio.asr,
      whisperPath: '/w',
      ffmpegPath: '/f',
    }).catch((error) => error);
    assert.ok(err instanceof ExtractError);
    assert.equal(err.code, 'NO_AUDIO');
    assert.match(toUserError(err).message, /没有拿到音频流/);
  } finally {
    cleanup(noAudio.tmp);
  }

  const aborted = setup();
  try {
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(
      extractTranscript({ client: aborted.client, input: 'BV1WU411U7Yb', paths: aborted.paths, signal: controller.signal }),
      (error) => error.name === 'AbortError',
    );
    assert.equal(toUserError({ name: 'AbortError' }).message, '已取消。');
  } finally {
    cleanup(aborted.tmp);
  }
});

test('充电专属试看视频：勾选忽略字幕时拦截残缺识别并提示改用完整字幕；显式允许时标注试看来源', async () => {
  const chargeView = {
    ...viewData,
    bvid: 'BV1PCyZzNEbf',
    duration: 1575,
    pages: [{ page: 1, cid: 111, part: '全一集', duration: 1575 }],
    is_upower_exclusive: true,
    is_upower_play: false,
    is_upower_preview: true,
  };
  const previewPlayurl = {
    timelength: 1574166,
    durl: [{ length: 300133, size: 11416470, url: 'https://up.bilivideo.com/preview.mp4', backup_url: [] }],
  };

  // 1. 默认未勾选忽略字幕：直接拿到完整字幕并保留充电专属权限元数据
  const subCase = setup({ '/x/web-interface/view': chargeView, '/x/player/playurl': previewPlayurl });
  try {
    const res = await extractTranscript({ client: subCase.client, input: 'BV1PCyZzNEbf', paths: subCase.paths, deps: subCase.asr });
    assert.equal(res.source, 'subtitle');
    assert.equal(res.video.access.requiresCharge, true);
    assert.equal(res.audioPreview, null);
    assert.deepEqual(subCase.asr.log, []);
  } finally {
    cleanup(subCase.tmp);
  }

  // 2. 勾选忽略字幕且存在完整字幕：检测到 5 分钟试看流立即中断，提示改用完整字幕
  const blockedWithSub = setup({ '/x/web-interface/view': chargeView, '/x/player/playurl': previewPlayurl });
  try {
    const err = await extractTranscript({
      client: blockedWithSub.client,
      input: 'BV1PCyZzNEbf',
      paths: blockedWithSub.paths,
      deps: blockedWithSub.asr,
      forceWhisper: true,
      whisperPath: '/w',
      ffmpegPath: '/f',
    }).catch((e) => e);
    assert.ok(err instanceof ExtractError);
    assert.equal(err.code, 'PREVIEW_AUDIO_ONLY');
    const userErr = toUserError(err);
    assert.equal(userErr.code, 'PREVIEW_AUDIO_ONLY');
    assert.equal(userErr.previewInfo.hasFullSubtitle, true);
    assert.equal(userErr.previewInfo.streamDurationSec, 300);
    assert.equal(userErr.previewInfo.expectedDurationSec, 1575);
    assert.match(userErr.message, /完整 B 站字幕/);
    assert.ok(!blockedWithSub.asr.log.some((entry) => entry[0] === 'transcribe'), '拦截后不应执行语音转写');
  } finally {
    cleanup(blockedWithSub.tmp);
  }

  // 3. 无字幕且仅试看流：拦截并告知 hasFullSubtitle=false
  const blockedNoSub = setup({
    '/x/web-interface/view': chargeView,
    '/x/v2/dm/view': NO_SUBTITLE,
    '/x/player/v2': { subtitle: {} },
    '/x/player/playurl': previewPlayurl,
  });
  try {
    const err = await extractTranscript({
      client: blockedNoSub.client,
      input: 'BV1PCyZzNEbf',
      paths: blockedNoSub.paths,
      deps: blockedNoSub.asr,
      whisperPath: '/w',
      ffmpegPath: '/f',
    }).catch((e) => e);
    assert.ok(err instanceof ExtractError);
    assert.equal(err.code, 'PREVIEW_AUDIO_ONLY');
    assert.equal(toUserError(err).previewInfo.hasFullSubtitle, false);
  } finally {
    cleanup(blockedNoSub.tmp);
  }

  // 4. 显式 allowPreview=true：允许识别试看片段并在结果中清晰标注
  const allowed = setup({
    '/x/web-interface/view': chargeView,
    '/x/v2/dm/view': NO_SUBTITLE,
    '/x/player/v2': { subtitle: {} },
    '/x/player/playurl': previewPlayurl,
  });
  try {
    const res = await extractTranscript({
      client: allowed.client,
      input: 'BV1PCyZzNEbf',
      paths: allowed.paths,
      deps: allowed.asr,
      allowPreview: true,
      whisperPath: '/w',
      ffmpegPath: '/f',
    });
    assert.equal(res.source, 'whisper');
    assert.equal(res.audioPreview.isPreview, true);
    assert.equal(res.audioPreview.streamDurationSec, 300);
    assert.equal(res.audioPreview.expectedDurationSec, 1575);
    assert.match(res.subtitleFallbackReason, /前 5 分钟试看片段.*26 分 15 秒/);
  } finally {
    cleanup(allowed.tmp);
  }
});
