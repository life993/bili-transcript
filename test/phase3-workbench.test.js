'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const ffmpegPath = require('ffmpeg-static');

const video = require('../electron/lib/video');
const { buildTranscript } = require('../electron/lib/transcript');
const mediaTools = require('../electron/lib/mediaTools');
const exporter = require('../electron/lib/exporter');
const ai = require('../electron/lib/ai');

test('B 站官方章节 view_points 规范化与文稿自动章节分段', () => {
  const chapters = video.normalizeChapters([
    { type: 1, from: 0, to: 10, content: '非章节高能弹幕' },
    { type: 2, from: 60, to: 120, content: '核心原理拆解' },
    { type: 2, from: 0, to: 60, content: '开场引入' },
  ]);
  assert.equal(chapters.length, 2);
  assert.equal(chapters[0].title, '开场引入');
  assert.equal(chapters[1].title, '核心原理拆解');

  const cues = [
    { start: 1, end: 5, text: '大家好欢迎来到本期视频。' },
    { start: 62, end: 70, text: '接下来我们拆解最核心的底层原理。' },
  ];
  const res = buildTranscript(cues, { chapters });
  assert.match(res.plainText, /^## 开场引入\n\n大家好欢迎来到本期视频。/);
  assert.match(res.plainText, /\n\n## 核心原理拆解\n\n接下来我们拆解最核心的底层原理。/);
  assert.equal(res.stats.chapterCount, 2);
});

test('关键帧自动抽图与 Markdown / Word 原生图文并茂导出', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bili-kf-'));
  try {
    const videoPath = path.join(dir, 'demo.mp4');
    const gen = spawnSync(
      ffmpegPath,
      ['-hide_banner', '-y', '-f', 'lavfi', '-i', 'testsrc=size=320x180:rate=15:duration=4', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', videoPath],
      { windowsHide: true },
    );
    assert.equal(gen.status, 0);

    const frameDir = path.join(dir, 'frames');
    const frames = await mediaTools.captureKeyframes({
      ffmpegPath,
      inputPath: videoPath,
      timestamps: [0, 2],
      outputDir: frameDir,
      maxWidth: 320,
    });
    assert.equal(frames.length, 2);
    assert.ok(fs.existsSync(frames[0].filePath) && fs.statSync(frames[0].filePath).size > 500);

    const sampleResult = {
      source: 'subtitle',
      video: { title: '图文笔记测试', owner: { name: 'UP主' }, duration: 4, pages: [{ page: 1, cid: 1, part: 'P1', duration: 4 }] },
      page: { page: 1, cid: 1, part: 'P1', duration: 4 },
      pageUrl: 'https://www.bilibili.com/video/BV1demo',
    };
    const body = '## 第一部分\n\n第一段核心讲解内容。\n\n## 第二部分\n\n第二段实战演示内容。';
    const mdFrames = frames.map((f) => ({ ...f, relPath: `./frames/${f.filename}` }));
    const mdOut = await exporter.renderExport('md', sampleResult, { body, keyframes: mdFrames });
    assert.match(mdOut.data, /!\[关键帧 00:00\]\(\.\/frames\/frame_01_0s\.jpg\)/);
    assert.match(mdOut.data, /!\[关键帧 00:02\]\(\.\/frames\/frame_02_2s\.jpg\)/);

    const docxOut = await exporter.renderExport('docx', sampleResult, { body, keyframes: frames });
    assert.equal(docxOut.data.subarray(0, 2).toString('latin1'), 'PK');
    // docx ZIP 包内应包含原生嵌入的 JPEG 图片条目
    assert.ok(docxOut.data.includes(Buffer.from('word/media/')), 'Word 文档应原生嵌入关键帧图片');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('AI 内置模板包含双语字幕翻译 (bilingual-srt)', () => {
  const tpl = ai.BUILTIN_TEMPLATES.find((t) => t.id === 'bilingual-srt');
  assert.ok(tpl, '应包含内置双语字幕模板');
  assert.equal(tpl.srtOutput, true);
  assert.equal(tpl.chunkable, true);
});
