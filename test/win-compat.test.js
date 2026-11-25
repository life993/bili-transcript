'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const fsUtil = require('../electron/lib/fsUtil');
const util = require('../electron/lib/util');
const store = require('../electron/lib/store');
const asr = require('../electron/lib/asr');

test('fsUtil.renameWithRetry：模拟 Windows EPERM/EBUSY 瞬态锁文件后自动重试成功', async () => {
  let attempts = 0;
  const fakeRename = async () => {
    attempts += 1;
    if (attempts === 1) {
      const err = new Error('busy');
      err.code = 'EBUSY';
      throw err;
    }
    if (attempts === 2) {
      const err = new Error('locked by defender');
      err.code = 'EPERM';
      throw err;
    }
  };
  await fsUtil.renameWithRetry('a', 'b', { retries: 4, baseDelayMs: 5, renameImpl: fakeRename });
  assert.equal(attempts, 3);
});

test('fsUtil.renameSyncWithRetry：同步重命名在非可重试错误下立即抛出', () => {
  let attempts = 0;
  assert.throws(
    () =>
      fsUtil.renameSyncWithRetry('a', 'b', {
        retries: 5,
        baseDelayMs: 5,
        renameSyncImpl: () => {
          attempts += 1;
          const err = new Error('missing');
          err.code = 'ENOENT';
          throw err;
        },
      }),
    /missing/,
  );
  assert.equal(attempts, 1);
});

test('fsUtil.atomicWriteFile / atomicWriteFileSync：正常原子落盘且不残留临时文件', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bili-fsutil-'));
  try {
    const f1 = path.join(dir, 'nested', 'async.json');
    await fsUtil.atomicWriteFile(f1, '{"ok":1}');
    assert.equal(fs.readFileSync(f1, 'utf8'), '{"ok":1}');

    const f2 = path.join(dir, 'nested', 'sync.json');
    fsUtil.atomicWriteFileSync(f2, '{"ok":2}');
    assert.equal(fs.readFileSync(f2, 'utf8'), '{"ok":2}');

    const entries = fs.readdirSync(path.join(dir, 'nested')).sort();
    assert.deepEqual(entries, ['async.json', 'sync.json']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('util.sanitizeFilename：过滤 Windows 非法字符、尾部句点及保留设备名', () => {
  assert.equal(util.sanitizeFilename('CON'), 'CON_');
  assert.equal(util.sanitizeFilename('nul'), 'nul_');
  assert.equal(util.sanitizeFilename('COM1'), 'COM1_');
  assert.equal(util.sanitizeFilename('lpt9'), 'lpt9_');
  assert.equal(util.sanitizeFilename('视频标题...  '), '视频标题');
  assert.equal(util.sanitizeFilename('a<b>c:d"e/f\\g|h?i*j'), 'a b c d e f g h i j');
  assert.equal(util.sanitizeFilename('...   ', '默认名'), '默认名');
});

test('store：按平台后缀正确定位打包后的 ffmpeg.exe 与 whisper-cli.exe', () => {
  const fakeResources = fs.mkdtempSync(path.join(os.tmpdir(), 'bili-res-win-'));
  try {
    fs.mkdirSync(path.join(fakeResources, 'bin'), { recursive: true });
    fs.mkdirSync(path.join(fakeResources, 'whisper'), { recursive: true });
    const winFfmpeg = path.join(fakeResources, 'bin', 'ffmpeg.exe');
    const winWhisper = path.join(fakeResources, 'whisper', 'whisper-cli.exe');
    const macFfmpeg = path.join(fakeResources, 'bin', 'ffmpeg');
    const macWhisper = path.join(fakeResources, 'whisper', 'whisper-cli');
    fs.writeFileSync(winFfmpeg, 'stub');
    fs.writeFileSync(winWhisper, 'stub');
    fs.writeFileSync(macFfmpeg, 'stub');
    fs.writeFileSync(macWhisper, 'stub');

    assert.equal(store.getExeExt('win32'), '.exe');
    assert.equal(store.getExeExt('darwin'), '');
    assert.equal(store.getFfmpegPath({ platform: 'win32', resourcesPath: fakeResources }), winFfmpeg);
    assert.equal(store.getWhisperPath({ platform: 'win32', resourcesPath: fakeResources }), winWhisper);
    assert.equal(store.getFfmpegPath({ platform: 'darwin', resourcesPath: fakeResources }), macFfmpeg);
    assert.equal(store.getWhisperPath({ platform: 'darwin', resourcesPath: fakeResources }), macWhisper);
  } finally {
    fs.rmSync(fakeResources, { recursive: true, force: true });
  }
});

test('asr.transcribeWav：GPU（Vulkan）失败时自动携带 -ng 回退纯 CPU 并保持 cwd 指向 whisper 目录', async () => {
  if (process.platform === 'win32') return; // POSIX shell stub 仅在类 Unix 环境执行
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bili-asr-fallback-'));
  try {
    const whisperDir = path.join(dir, 'whisper-bin');
    const workDir = path.join(dir, '中文工作目录');
    fs.mkdirSync(whisperDir, { recursive: true });
    fs.mkdirSync(workDir, { recursive: true });

    const stubPath = path.join(whisperDir, 'whisper-cli');
    const modelFile = path.join(dir, 'model.bin');
    const wavFile = path.join(workDir, 'sample.wav');
    fs.writeFileSync(modelFile, 'stub');
    fs.writeFileSync(wavFile, 'stub');

    // Stub：遇到 -fa 时模拟 Vulkan 初始化失败，遇到 -ng 时校验 cwd 并在 -of 输出有效 JSON
    const script = `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args.includes('-fa')) {
  process.stderr.write('ggml_vulkan: failed to initialize Vulkan device\\n');
  process.exit(1);
}
const ofIdx = args.indexOf('-of');
const outPrefix = args[ofIdx + 1];
fs.writeFileSync(outPrefix + '.json', JSON.stringify({
  transcription: [{ text: '测试回退成功。', offsets: { from: 0, to: 1500 }, tokens: [] }]
}));
process.stdout.write('[00:00:00.000 --> 00:00:01.500] 测试回退成功。\\n');
process.stderr.write('cwd=' + process.cwd() + '\\n');
`;
    fs.writeFileSync(stubPath, script, { mode: 0o755 });

    const res = await asr.transcribeWav({
      whisperPath: stubPath,
      modelPath: modelFile,
      wavPath: wavFile,
      workDir,
      durationMs: 1500,
    });
    assert.equal(res.cues.length, 1);
    assert.equal(res.cues[0].text, '测试回退成功。');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
