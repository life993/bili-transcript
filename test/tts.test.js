'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { Readable } = require('node:stream');
const { spawnSync } = require('node:child_process');

const tts = require('../electron/lib/tts');
const store = require('../electron/lib/store');

function createFakeTransport(handler) {
  const calls = [];
  const impl = {
    request(url, opts, cb) {
      const req = new EventEmitter();
      const chunks = [];
      req.setTimeout = () => req;
      req.destroy = () => {};
      req.write = (buf) => {
        chunks.push(Buffer.isBuffer(buf) ? buf : Buffer.from(String(buf)));
        return true;
      };
      req.end = () => {
        const bodyBuf = Buffer.concat(chunks);
        const call = { url: String(url), method: opts.method, headers: opts.headers || {}, body: bodyBuf.toString('utf8') };
        calls.push(call);
        Promise.resolve(handler(call)).then((spec) => {
          const res = new Readable({ read() {} });
          res.statusCode = spec.status || 200;
          res.headers = spec.headers || {};
          cb(res);
          const payload = Buffer.isBuffer(spec.body) ? spec.body : Buffer.from(String(spec.body || ''));
          if (payload.length) res.push(payload);
          res.push(null);
        });
      };
      return req;
    },
  };
  return { impl, calls };
}

test('TTS 地址安全校验：强制远端 HTTPS、拦截内网/保留 IP/账号密码、放行本机环回', () => {
  assert.equal(tts.assertSafeTtsUrl('https://api.fish.audio').origin, 'https://api.fish.audio');
  assert.equal(tts.assertSafeTtsUrl('http://127.0.0.1:8080').origin, 'http://127.0.0.1:8080');
  assert.throws(() => tts.assertSafeTtsUrl('http://api.fish.audio'), /https/);
  assert.throws(() => tts.assertSafeTtsUrl('https://192.168.1.5/v1/tts'), /地址/);
  assert.throws(() => tts.assertSafeTtsUrl('https://169.254.169.254/latest'), /地址/);
  assert.throws(() => tts.assertSafeTtsUrl('https://user:pass@api.fish.audio'), /账号密码/);
  assert.throws(() => tts.assertSafeTtsUrl('https://tts.internal/v1/tts'), /内网域名/);
});

test('TTS 文稿清洗、试听截断与长文稿分段（保留自然段停顿标记）', () => {
  const dirty = [
    '1',
    '00:00:00,000 --> 00:00:03,000',
    '## **标题** [00:01] 你好，欢迎收看 [B站](https://www.bilibili.com)！',
    '',
    '> - 这是第二段 `代码` 内容。',
    '---',
    '这是第三段。',
  ].join('\n');

  const cleaned = tts.cleanTextForTts(dirty);
  assert.equal(cleaned.includes('00:00:00,000'), false);
  assert.equal(cleaned.includes('[00:01]'), false);
  assert.equal(cleaned.includes('##'), false);
  assert.equal(cleaned.includes('**'), false);
  assert.match(cleaned, /标题 你好，欢迎收看 B站！/);
  assert.match(cleaned, /这是第二段 代码 内容。/);

  const snippet = tts.extractPreviewSnippet('第一句话很短。第二句话稍微长一点，用来测试是否会在自然句末截断。第三句话不会被包含进来。', 35);
  assert.equal(snippet, '第一句话很短。第二句话稍微长一点，用来测试是否会在自然句末截断。');

  const longPara = `${'这是一段用来测试长文切分的句子。'.repeat(18)}\n\n第二自然段结束。`;
  const segs = tts.splitTextForTts(longPara, 100);
  assert.ok(segs.length >= 3, '超长段落应拆分成多段');
  assert.equal(segs.at(-1).text, '第二自然段结束。');
  assert.equal(segs.at(-1).isParagraphEnd, true);
  assert.equal(segs[0].isParagraphEnd, false, '段内拆分中间切片不应触发段间大停顿');
});

test('Fish Audio API：连通性测试、音色列表拉取、单段合成与 429 自动退避重试', async () => {
  const testMock = createFakeTransport((call) => {
    if (call.url.includes('/wallet/self/api-credit')) {
      assert.equal(call.headers.Authorization, 'Bearer fish-secret-key');
      return { status: 200, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ credit: '12.50' }) };
    }
    if (call.url.includes('/model?')) {
      return {
        status: 200,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          items: [{ _id: 'ref1234567890abcdef', title: '男声天涯', description: '沉稳解说', languages: ['zh'] }],
        }),
      };
    }
    return { status: 404, body: '{}' };
  });

  const conn = await tts.testFishConnection({ apiKey: 'fish-secret-key', transport: testMock.impl });
  assert.equal(conn.ok, true);
  assert.match(conn.message, /12\.50/);

  const models = await tts.listFishModels({ apiKey: 'fish-secret-key', selfOnly: true, transport: testMock.impl });
  assert.equal(models.length, 1);
  assert.equal(models[0].referenceId, 'ref1234567890abcdef');
  assert.equal(models[0].name, '男声天涯');

  let synthAttempt = 0;
  const fakeAudio = Buffer.concat([Buffer.from('ID3'), Buffer.alloc(512, 0xaa)]);
  const synthMock = createFakeTransport((call) => {
    synthAttempt += 1;
    assert.equal(call.method, 'POST');
    assert.equal(call.headers.model, 's2.1-pro');
    const body = JSON.parse(call.body);
    assert.equal(body.reference_id, 'ref1234567890abcdef');
    assert.equal(body.prosody.speed, 1.15);
    if (synthAttempt === 1) return { status: 429, headers: { 'content-type': 'application/json' }, body: '{"message":"rate limit"}' };
    return { status: 200, headers: { 'content-type': 'audio/mpeg' }, body: fakeAudio };
  });

  const buf = await tts.synthesizeFishChunk({
    apiKey: 'fish-secret-key',
    model: 's2.1-pro',
    referenceId: 'ref1234567890abcdef',
    text: '测试合成',
    speed: 1.15,
    transport: synthMock.impl,
  });
  assert.equal(synthAttempt, 2, '429 应自动退避重试');
  assert.equal(buf.length, fakeAudio.length);
});

test('synthesizeDocument：端到端多段合成 + FFmpeg 段间停顿拼接（MP3/M4A/WAV）与临时清理', async () => {
  const ffmpegPath = store.getFfmpegPath();
  assert.ok(ffmpegPath && fs.existsSync(ffmpegPath), '应具备内置 ffmpeg');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bili-tts-e2e-'));
  const paths = { tmpDir: path.join(dir, 'tmp') };
  fs.mkdirSync(paths.tmpDir, { recursive: true });

  try {
    // 用 ffmpeg 生成一小段真实有效 MP3 作为假 Fish Audio 返回
    const sampleMp3 = path.join(dir, 'sample.mp3');
    const gen = spawnSync(
      ffmpegPath,
      ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=0.4', '-c:a', 'libmp3lame', '-b:a', '128k', sampleMp3],
      { windowsHide: true },
    );
    assert.equal(gen.status, 0);
    const sampleBuf = fs.readFileSync(sampleMp3);

    const mock = createFakeTransport(() => ({
      status: 200,
      headers: { 'content-type': 'audio/mpeg' },
      body: sampleBuf,
    }));

    const outM4a = path.join(dir, 'out.m4a');
    const phases = [];
    const res = await tts.synthesizeDocument({
      apiKey: 'sk-test',
      model: 's2.1-pro',
      referenceId: 'voice-ref-1',
      text: '第一自然段内容。\n\n第二自然段内容。',
      speed: 1.0,
      paragraphPauseSec: 0.4,
      format: 'm4a',
      outputPath: outM4a,
      paths,
      ffmpegPath,
      onProgress: (p) => phases.push(p.phase),
      transport: mock.impl,
    });

    assert.equal(res.segmentCount, 2);
    assert.equal(res.format, 'm4a');
    assert.ok(fs.existsSync(outM4a) && fs.statSync(outM4a).size > 2000, '应输出有效拼接 M4A 文件');
    assert.ok(res.durationSec >= 1, `拼接两段 0.4s + 0.4s 停顿后总时长应约 1 秒，实际 ${res.durationSec}`);
    assert.equal(phases.at(-1), 'done');
    assert.equal(fs.readdirSync(paths.tmpDir).length, 0, '合成完成后 tmpDir 不应残留临时目录');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('BGM 混音与托管入库：智能人声闪避、短曲循环、前奏余韵淡入淡出、零额度重混与视频抽音轨入库', async () => {
  const ffmpegPath = store.getFfmpegPath();
  assert.ok(ffmpegPath && fs.existsSync(ffmpegPath), '应具备内置 ffmpeg');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bili-bgm-e2e-'));
  const paths = { tmpDir: path.join(dir, 'tmp'), bgmDir: path.join(dir, 'bgm') };
  fs.mkdirSync(paths.tmpDir, { recursive: true });
  fs.mkdirSync(paths.bgmDir, { recursive: true });

  try {
    // 1. 生成人声测试样音（1.2s, 440Hz）与短背景音乐（0.6s, 220Hz）和带音频的 MP4 视频
    const voiceMp3 = path.join(dir, 'voice.mp3');
    const shortBgmMp3 = path.join(dir, 'short-bgm.mp3');
    const videoWithAudio = path.join(dir, 'clip.mp4');

    assert.equal(
      spawnSync(ffmpegPath, ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1.2', '-c:a', 'libmp3lame', '-b:a', '128k', voiceMp3], { windowsHide: true }).status,
      0,
    );
    assert.equal(
      spawnSync(ffmpegPath, ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'sine=frequency=220:duration=0.6', '-c:a', 'libmp3lame', '-b:a', '128k', shortBgmMp3], { windowsHide: true }).status,
      0,
    );
    assert.equal(
      spawnSync(
        ffmpegPath,
        [
          '-hide_banner', '-loglevel', 'error', '-y',
          '-f', 'lavfi', '-i', 'color=c=black:s=160x90:d=0.8',
          '-f', 'lavfi', '-i', 'sine=frequency=330:duration=0.8',
          '-c:v', 'mpeg4', '-c:a', 'aac', '-shortest', videoWithAudio,
        ],
        { windowsHide: true },
      ).status,
      0,
    );

    // 2. 托管导入：MP3 直接复制入库，MP4 自动提取为 MP3 音轨入库
    const impAudio = await tts.importBgmFile({ sourcePath: shortBgmMp3, bgmDir: paths.bgmDir, ffmpegPath, name: '舒缓轻音乐' });
    assert.equal(impAudio.name, '舒缓轻音乐');
    assert.ok(impAudio.fileName.endsWith('.mp3'));
    assert.ok(fs.existsSync(path.join(paths.bgmDir, impAudio.fileName)));

    const impVideo = await tts.importBgmFile({ sourcePath: videoWithAudio, bgmDir: paths.bgmDir, ffmpegPath });
    assert.ok(impVideo.fileName.endsWith('.mp3'), '导入视频作为 BGM 应自动抽取为纯 MP3 音轨');
    assert.ok(fs.existsSync(path.join(paths.bgmDir, impVideo.fileName)));

    // 3. 开启智能人声闪避 + 自动循环 + 片头前奏 0.5s + 片尾余韵 1.0s + 淡入淡出
    const bgmHostedPath = path.join(paths.bgmDir, impAudio.fileName);
    const mixedM4a = path.join(dir, 'mixed-duck.m4a');
    const duckOut = await tts.mixVoiceWithBgm({
      ffmpegPath,
      voicePath: voiceMp3,
      bgmPath: bgmHostedPath,
      outputPath: mixedM4a,
      format: 'm4a',
      bgmVolume: 0.18,
      ducking: true,
      loop: true,
      fadeInSec: 0.5,
      fadeOutSec: 0.8,
      introSec: 0.5,
      outroSec: 1.0,
    });
    assert.equal(duckOut.hasBgm, true);
    assert.equal(duckOut.format, 'm4a');
    assert.ok(fs.existsSync(mixedM4a) && fs.statSync(mixedM4a).size > 4000);
    const exactMixed = await tts.probeExactDurationSec(ffmpegPath, mixedM4a);
    assert.ok(
      exactMixed.durationSec >= 2.4 && exactMixed.durationSec <= 3.1,
      `0.5s 前奏 + 1.2s 人声 + 1.0s 余韵总时长应约 2.7s，实际 ${exactMixed.durationSec}s`,
    );

    // 4. 关闭闪避输出 WAV
    const mixedWav = path.join(dir, 'mixed-plain.wav');
    const wavOut = await tts.mixVoiceWithBgm({
      ffmpegPath,
      voicePath: voiceMp3,
      bgmPath: bgmHostedPath,
      outputPath: mixedWav,
      format: 'wav',
      bgmVolume: 0.15,
      ducking: false,
      loop: true,
      introSec: 0,
      outroSec: 0.5,
    });
    assert.equal(wavOut.format, 'wav');
    assert.ok(fs.existsSync(mixedWav) && fs.statSync(mixedWav).size > 20000);

    // 5. synthesizeDocument 保留 dryOutputPath + 零额度二次重混（含关闭 BGM 转纯人声）
    const voiceBuf = fs.readFileSync(voiceMp3);
    const mock = createFakeTransport(() => ({
      status: 200,
      headers: { 'content-type': 'audio/mpeg' },
      body: voiceBuf,
    }));
    const fullOutPath = path.join(dir, 'full-bgm.mp3');
    const dryOutPath = path.join(dir, 'dry-cache.mp3');
    const phases = [];
    const synthRes = await tts.synthesizeDocument({
      apiKey: 'sk-test',
      model: 's2.1-pro',
      text: '这是一段配音加背景音乐端到端测试。',
      format: 'mp3',
      outputPath: fullOutPath,
      dryOutputPath: dryOutPath,
      bgm: { filePath: bgmHostedPath, volume: 0.2, ducking: true, loop: true, introSec: 0.3, outroSec: 0.6 },
      paths,
      ffmpegPath,
      onProgress: (p) => phases.push(p.phase),
      transport: mock.impl,
    });
    assert.equal(synthRes.hasBgm, true);
    assert.ok(fs.existsSync(dryOutPath), '应保留干声缓存供零额度重混');
    assert.ok(phases.includes('mix'), '应上报混音阶段进度');
    assert.equal(fs.readdirSync(paths.tmpDir).length, 0, 'tmpDir 不应残留临时目录');

    // 基于干声零网络转回纯干声 M4A
    const dryM4a = path.join(dir, 'dry-only.m4a');
    const dryRes = await tts.transcodeDryVoice({ ffmpegPath, voicePath: dryOutPath, outputPath: dryM4a, format: 'm4a' });
    assert.equal(dryRes.hasBgm, false);
    assert.ok(fs.existsSync(dryM4a) && fs.statSync(dryM4a).size > 1000);
    assert.equal(mock.calls.length, 1, '重混与切换纯干声不应触发任何额外 API 请求');

    // 文件名包含 BGM 标识
    assert.match(tts.buildTtsFilename('测试标题', { voiceName: '男声', hasBgm: true }), /配音BGM$/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
