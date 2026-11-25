'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const asr = require('../electron/lib/asr');
const { isAbortError } = require('../electron/lib/safeFetch');

const token = (text, from, to) => ({ text, offsets: { from, to } });

test('识别结果 → 片段：词条和文字对得上时，用词条的精确时间', () => {
  const cues = asr.tokensToCues([
    {
      text: '今天天气很好。我们去公园散步吧！',
      offsets: { from: 0, to: 6000 },
      tokens: [token('[_BEG_]', 0, 0), token('今天', 200, 600), token('天气', 600, 1100), token('很', 1100, 1400), token('好', 1400, 1800), token('。', 1800, 2000), token('我们', 2100, 2600), token('去', 2600, 2900), token('公园', 2900, 3600), token('散步', 3600, 4400), token('吧', 4400, 4700), token('！', 4700, 4900)],
    },
  ]);
  assert.deepEqual(cues, [
    { start: 0.2, end: 2, text: '今天天气很好。' },
    { start: 2.1, end: 4.9, text: '我们去公园散步吧！' },
  ]);
});

test('识别结果 → 片段：词条是乱码（汉字被拆成半个字节）时，正文用段落文字，时间按字数摊开', () => {
  const cues = asr.tokensToCues([
    {
      text: '第一句话说完了。第二句也说完。',
      offsets: { from: 1000, to: 3000 },
      tokens: [token('[_BEG_]', 0, 0), token('�', 1000, 1200), token('��', 1200, 1400), token('[_TT_731]', 1400, 1400), token('第一句话说完了。', 1000, 3000)],
    },
  ]);
  // 第一个词条是乱码，找不到 → 整段按字数比例摊开，仍然在句号处切开
  assert.deepEqual(
    cues.map((cue) => cue.text),
    ['第一句话说完了。', '第二句也说完。'],
  );
  assert.equal(cues[0].start, 1);
  assert.equal(cues[1].end, 3);
  // 第一句 8 个字，全段 15 个字：1 秒 + 2 秒 × 8/15
  assert.ok(Math.abs(cues[0].end - (1 + (2 * 8) / 15)) < 1e-9);
  assert.equal(cues[1].start, cues[0].end);
});

test('识别结果 → 片段：没有词条信息时退回段落级；较长的停顿会切开', () => {
  const cues = asr.tokensToCues([
    { text: '没有逐词时间戳的一段', offsets: { from: 0, to: 2000 } },
    { text: '隔了很久的下一段。', offsets: { from: 9000, to: 10000 } },
    { text: '   ', offsets: { from: 10000, to: 11000 } },
    null,
  ]);
  assert.deepEqual(cues, [
    { start: 0, end: 2, text: '没有逐词时间戳的一段' },
    { start: 9, end: 10, text: '隔了很久的下一段。' },
  ]);
  assert.deepEqual(asr.tokensToCues(undefined), []);
});

test('识别结果 → 片段：内部时间标记不会漏进正文', () => {
  const cues = asr.tokensToCues([
    {
      text: '前半句。后半句。',
      offsets: { from: 0, to: 4000 },
      tokens: [token('[_BEG_]', 0, 0), token('前半句。', 0, 1500), token('[_TT_1484]', 1500, 1500), token('后半句。', 1500, 4000)],
    },
  ]);
  assert.deepEqual(
    cues.map((cue) => cue.text),
    ['前半句。', '后半句。'],
  );
  assert.equal(cues[1].start, 1.5);
});

test('模型清单与下载状态', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bili-asr-'));
  try {
    const models = asr.listModels();
    assert.ok(models.length >= 2);
    for (const model of models) {
      assert.ok(model.urls[0].startsWith('https://huggingface.co/ggerganov/whisper.cpp/resolve/main/'));
      assert.ok(model.urls[1].startsWith('https://hf-mirror.com/'));
      assert.equal(asr.isModelReady(dir, model.id), false);
    }
    assert.equal(asr.DEFAULT_MODEL_ID, 'large-v3-turbo-q5_0');
    assert.throws(() => asr.getModel('nope'), /未知的识别模型/);
    // 大小不对的残留文件不算已下载
    fs.writeFileSync(path.join(dir, asr.getModel('small-q5_1').file), 'partial');
    assert.equal(asr.isModelReady(dir, 'small-q5_1'), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('WAV 时长读取', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bili-wav-'));
  try {
    const file = path.join(dir, 'a.wav');
    // 16kHz 单声道 16 位：字节率 32000，数据 32000 字节 = 1 秒
    const header = Buffer.alloc(44);
    header.write('RIFF', 0);
    header.writeUInt32LE(36 + 32000, 4);
    header.write('WAVE', 8);
    header.write('fmt ', 12);
    header.writeUInt32LE(16, 16);
    header.writeUInt16LE(1, 20);
    header.writeUInt16LE(1, 22);
    header.writeUInt32LE(16000, 24);
    header.writeUInt32LE(32000, 28);
    header.writeUInt16LE(2, 32);
    header.writeUInt16LE(16, 34);
    header.write('data', 36);
    header.writeUInt32LE(32000, 40);
    fs.writeFileSync(file, Buffer.concat([header, Buffer.alloc(32000)]));
    assert.equal(asr.readWavDurationMs(file), 1000);
    fs.writeFileSync(path.join(dir, 'bad.wav'), 'not a wav file at all');
    assert.equal(asr.readWavDurationMs(path.join(dir, 'bad.wav')), 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('解码与识别：找不到程序时给出中文说明；可被取消', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bili-asr2-'));
  try {
    const audio = path.join(dir, 'a.m4s');
    fs.writeFileSync(audio, 'x');
    const base = { audioPath: audio, modelsDir: path.join(dir, 'models'), workDir: dir };

    await assert.rejects(asr.transcribeAudio({ ...base, whisperPath: null, ffmpegPath: '/nope/ffmpeg' }), /找不到语音识别程序/);
    await assert.rejects(asr.transcribeAudio({ ...base, whisperPath: '/nope/whisper', ffmpegPath: null }), /找不到语音识别程序/);
    assert.deepEqual(fs.readdirSync(dir), ['a.m4s'], '还没有开始下载模型或生成任何文件');

    // 程序路径指向一个真实存在的文件，这样才能走到“已取消”的判断
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(
      asr.transcribeAudio({ ...base, whisperPath: process.execPath, ffmpegPath: process.execPath, signal: controller.signal }),
      isAbortError,
    );
    assert.deepEqual(fs.readdirSync(dir), ['a.m4s']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('多语种列表与自定义热词 Prompt 组合', () => {
  assert.equal(asr.LANGUAGES.zh, '中文');
  assert.equal(asr.LANGUAGES.auto, '自动检测');
  assert.equal(asr.LANGUAGES.en, '英文');
  assert.equal(asr.LANGUAGES.ja, '日文');

  assert.match(asr.buildPrompt('zh', ''), /普通话/);
  const zhHot = asr.buildPrompt('zh', 'DeepSeek, 字节跳动、纳斯达克');
  assert.match(zhHot, /普通话/);
  assert.match(zhHot, /DeepSeek、字节跳动、纳斯达克/);

  // 非中文语种不混入中文普通话引导语
  assert.equal(asr.buildPrompt('en', ''), '');
  assert.equal(asr.buildPrompt('en', 'OpenAI, Transformer'), 'OpenAI、Transformer');
  assert.equal(asr.buildPrompt('auto', ''), '');
});
