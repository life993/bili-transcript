'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ffmpegPath = require('ffmpeg-static');
const { parseTimeInput, probeMediaInfo, extractAudioFile } = require('../electron/lib/mediaTools');
const { createMediaServer, MEDIA_SCHEME } = require('../electron/lib/mediaProtocol');
const { isAbortError } = require('../electron/lib/safeFetch');

/** 生成指定秒数的 16kHz 单声道 16-bit PCM WAV 文件（带正弦波，便于真实 ffmpeg 处理）。 */
function writeTestWav(filePath, durationSec = 5) {
  const sampleRate = 16000;
  const numSamples = sampleRate * durationSec;
  const dataBytes = numSamples * 2;
  const buf = Buffer.alloc(44 + dataBytes);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(dataBytes, 40);
  for (let i = 0; i < numSamples; i += 1) {
    const val = Math.round(Math.sin((2 * Math.PI * 440 * i) / sampleRate) * 12000);
    buf.writeInt16LE(val, 44 + i * 2);
  }
  fs.writeFileSync(filePath, buf);
}

test('时间范围解析：支持纯秒数、mm:ss、hh:mm:ss 与非法值拒绝', () => {
  assert.equal(parseTimeInput('45'), 45);
  assert.equal(parseTimeInput('02:30'), 150);
  assert.equal(parseTimeInput('1:02:03'), 3723);
  assert.equal(parseTimeInput('00:10.5'), 10.5);
  assert.equal(parseTimeInput(''), null);
  assert.equal(parseTimeInput('abc'), null);
  assert.equal(parseTimeInput('-5'), null);
  assert.equal(parseTimeInput('1:2:3:4'), null);
});

test('ffmpeg 媒体探测与纯音频切片提取（MP3 / M4A / 取消）', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bili-media-'));
  try {
    const wavPath = path.join(dir, 'sample.wav');
    writeTestWav(wavPath, 5);

    const info = await probeMediaInfo(ffmpegPath, wavPath);
    assert.equal(info.durationSec, 5);
    assert.equal(info.hasAudio, true);

    const missing = await probeMediaInfo(ffmpegPath, path.join(dir, 'missing.wav'));
    assert.deepEqual(missing, { durationSec: 0, hasAudio: false });

    // 切片 1s~4s 导出 MP3
    const mp3Path = path.join(dir, 'clip.mp3');
    const mp3Progress = [];
    const mp3Res = await extractAudioFile({
      ffmpegPath,
      inputPath: wavPath,
      outputPath: mp3Path,
      format: 'mp3',
      startSec: 1,
      endSec: 4,
      onProgress: (p) => mp3Progress.push(p.percent),
    });
    assert.equal(mp3Res.outputPath, mp3Path);
    assert.ok(fs.existsSync(mp3Path) && fs.statSync(mp3Path).size > 1000);
    assert.equal(mp3Progress.at(-1), 100);
    assert.equal(fs.readdirSync(dir).some((n) => n.includes('.tmp-')), false, '不应残留临时文件');
    const mp3Info = await probeMediaInfo(ffmpegPath, mp3Path);
    assert.ok(mp3Info.durationSec >= 2 && mp3Info.durationSec <= 4, `MP3 切片时长应约 3 秒，实际 ${mp3Info.durationSec}`);

    // 切片 0s~2s 导出 M4A
    const m4aPath = path.join(dir, 'clip.m4a');
    await extractAudioFile({
      ffmpegPath,
      inputPath: wavPath,
      outputPath: m4aPath,
      format: 'm4a',
      startSec: 0,
      endSec: 2,
    });
    assert.ok(fs.existsSync(m4aPath) && fs.statSync(m4aPath).size > 1000);
    const m4aInfo = await probeMediaInfo(ffmpegPath, m4aPath);
    assert.ok(m4aInfo.durationSec >= 1 && m4aInfo.durationSec <= 3, `M4A 切片时长应约 2 秒，实际 ${m4aInfo.durationSec}`);

    // 已取消的 AbortSignal 立即退出
    const ac = new AbortController();
    ac.abort();
    await assert.rejects(
      extractAudioFile({
        ffmpegPath,
        inputPath: wavPath,
        outputPath: path.join(dir, 'aborted.mp3'),
        signal: ac.signal,
      }),
      isAbortError,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('受控本地媒体协议 bili-media://：仅允许注册 token，支持 Range 206 与越权拒绝', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bili-proto-'));
  try {
    const file = path.join(dir, 'audio.mp3');
    fs.writeFileSync(file, Buffer.from('0123456789abcdef'));

    const server = createMediaServer();
    assert.equal(server.registerFile('relative/path.mp3'), '');
    assert.equal(server.registerFile(path.join(dir, 'nope.mp3')), '');

    const mediaUrl = server.registerFile(file);
    assert.ok(mediaUrl.startsWith(`${MEDIA_SCHEME}://play/`));
    assert.equal(server.registerFile(file), mediaUrl, '同一文件复用同一 token');

    let handler = null;
    server.installProtocol({
      handle: (scheme, fn) => {
        assert.equal(scheme, MEDIA_SCHEME);
        handler = fn;
      },
    });
    assert.equal(typeof handler, 'function');

    // 200 全量读取
    const resFull = await handler(new Request(mediaUrl));
    assert.equal(resFull.status, 200);
    assert.equal(resFull.headers.get('content-type'), 'audio/mpeg');
    assert.equal(await resFull.text(), '0123456789abcdef');

    // 206 Range 读取
    const resRange = await handler(new Request(mediaUrl, { headers: { range: 'bytes=4-9' } }));
    assert.equal(resRange.status, 206);
    assert.equal(resRange.headers.get('content-range'), 'bytes 4-9/16');
    assert.equal(await resRange.text(), '456789');

    // 416 Range 越界
    const resOob = await handler(new Request(mediaUrl, { headers: { range: 'bytes=100-200' } }));
    assert.equal(resOob.status, 416);

    // 404 未注册 token / 403 非法 host
    assert.equal((await handler(new Request(`${MEDIA_SCHEME}://play/unknown`))).status, 404);
    assert.equal((await handler(new Request(`${MEDIA_SCHEME}://etc/passwd`))).status, 403);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
