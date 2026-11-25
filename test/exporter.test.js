'use strict';

const test = require('node:test');
const assert = require('node:assert');
const zlib = require('node:zlib');

const exporter = require('../electron/lib/exporter');
const { sanitizeFilename, formatClock, formatSrtTime } = require('../electron/lib/util');

/** 从 zip（docx 就是 zip）里读出一个条目的内容，不依赖第三方库。 */
function readZipEntry(buffer, name) {
  const eocd = buffer.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  assert.ok(eocd >= 0, '不是有效的 zip 文件');
  const count = buffer.readUInt16LE(eocd + 10);
  let pointer = buffer.readUInt32LE(eocd + 16);
  for (let index = 0; index < count; index += 1) {
    assert.equal(buffer.readUInt32LE(pointer), 0x02014b50);
    const method = buffer.readUInt16LE(pointer + 10);
    const compressedSize = buffer.readUInt32LE(pointer + 20);
    const nameLength = buffer.readUInt16LE(pointer + 28);
    const extraLength = buffer.readUInt16LE(pointer + 30);
    const commentLength = buffer.readUInt16LE(pointer + 32);
    const localOffset = buffer.readUInt32LE(pointer + 42);
    const entryName = buffer.toString('utf8', pointer + 46, pointer + 46 + nameLength);
    if (entryName === name) {
      const dataStart = localOffset + 30 + buffer.readUInt16LE(localOffset + 26) + buffer.readUInt16LE(localOffset + 28);
      const data = buffer.subarray(dataStart, dataStart + compressedSize);
      return method === 0 ? data : zlib.inflateRawSync(data);
    }
    pointer += 46 + nameLength + extraLength + commentLength;
  }
  return null;
}

const result = {
  video: {
    title: '教你杀死"自卑"',
    owner: { name: '九哥' },
    duration: 319,
    url: 'https://www.bilibili.com/video/BV1WU411U7Yb/',
    pages: [{ page: 1, cid: 1, part: '全一集', duration: 319 }],
  },
  page: { page: 1, part: '全一集', cid: 1, duration: 319 },
  source: 'subtitle',
  subtitle: { lanDoc: '中文（自动生成）', isAi: true },
  model: null,
  modelLabel: null,
  transcript: { srt: '1\n00:00:00,000 --> 00:00:02,000\n第一句。\n' },
};
const content = { body: '第一段第一句。第一段第二句。\n\n第二段。', srt: result.transcript.srt };
const date = new Date(2026, 10, 23);

test('Markdown：标题、元信息、分隔线、正文', async () => {
  const file = await exporter.renderExport('md', result, content, { date });
  assert.equal(file.extension, 'md');
  assert.equal(file.suggestedName, '教你杀死 自卑', '文件名里不能出现引号');
  const text = file.data;
  assert.ok(text.startsWith('# 教你杀死"自卑"\n\n'));
  for (const line of ['- UP 主：九哥', '- 时长：5 分 19 秒', '- 文稿来源：B 站自动生成字幕（中文（自动生成）），由语音识别而来，个别字词可能有误', '- 视频链接：https://www.bilibili.com/video/BV1WU411U7Yb/', '- 整理日期：2026-11-23']) {
    assert.ok(text.includes(`\n${line}\n`), line);
  }
  assert.ok(text.includes('\n---\n\n第一段第一句。第一段第二句。\n\n第二段。\n'));
});

test('纯文本：标题、元信息、正文', async () => {
  const file = await exporter.renderExport('txt', result, content, { date });
  const lines = file.data.split('\n');
  assert.equal(lines[0], '教你杀死"自卑"');
  assert.ok(lines.includes('UP 主：九哥'));
  assert.ok(lines.includes('时长：5 分 19 秒'));
  assert.ok(file.data.endsWith('第一段第一句。第一段第二句。\n\n第二段。\n'));
});

test('字幕文件：原样输出 SRT 内容', async () => {
  const file = await exporter.renderExport('srt', result, content, { date });
  assert.equal(file.data, content.srt);
  assert.equal(file.extension, 'srt');
});

test('Word：有效的文档，含标题、14 磅正文、中文字体、页脚页码', async () => {
  const file = await exporter.renderExport('docx', result, content, { date });
  assert.equal(file.extension, 'docx');
  assert.equal(file.data.subarray(0, 2).toString('latin1'), 'PK');

  const document = readZipEntry(file.data, 'word/document.xml').toString('utf8');
  assert.ok(document.includes('教你杀死"自卑"'.replace(/"/g, '&quot;')) || document.includes('教你杀死'));
  assert.ok(document.includes('第一段第一句。第一段第二句。'));
  assert.ok(document.includes('第二段。'));
  assert.ok(document.includes('<w:sz w:val="32"/>'), '标题 16 磅');
  assert.ok(document.includes('w:line="360"'), '1.5 倍行距');
  assert.ok(document.includes('w:firstLine="560"'), '正文首行缩进两字（14 磅 × 2 = 560 缇）');
  assert.ok(document.includes('视频链接：https://www.bilibili.com/video/BV1WU411U7Yb/'));

  // 正文的默认字体和字号写在样式表里
  const styles = readZipEntry(file.data, 'word/styles.xml').toString('utf8');
  assert.ok(styles.includes('w:eastAsia="宋体"'), '正文使用中文字体');
  assert.ok(styles.includes('<w:sz w:val="28"/>'), '正文默认 14 磅（28 半磅）');

  const footer = readZipEntry(file.data, 'word/footer1.xml');
  assert.ok(footer && footer.toString('utf8').includes('PAGE'), '页脚带页码');

  const types = readZipEntry(file.data, '[Content_Types].xml').toString('utf8');
  assert.ok(types.includes('wordprocessingml.document'));
});

test('Word：带时间戳的正文不缩进，字号可以调整', async () => {
  const file = await exporter.renderExport('docx', result, { body: '[0:00] 第一句。\n[0:05] 第二句。', fontPoints: 16 }, { date });
  const document = readZipEntry(file.data, 'word/document.xml').toString('utf8');
  assert.ok(document.includes('[0:00] 第一句。'));
  assert.ok(!document.includes('w:firstLine='), '时间戳版不做首行缩进');
  const styles = readZipEntry(file.data, 'word/styles.xml').toString('utf8');
  assert.ok(styles.includes('<w:sz w:val="32"/>'), '正文字号可调（16 磅）');
  assert.ok(!styles.includes('<w:sz w:val="28"/>'));
});

test('多 P 视频的标题带分 P 名、使用分 P 时长与链接；支持隐藏头部元信息', async () => {
  const multi = exporter.buildMeta(
    {
      ...result,
      video: { ...result.video, duration: 9999, pages: [{ page: 1, duration: 100 }, { page: 2, duration: 120 }] },
      page: { page: 2, part: '第二段', duration: 120 },
      pageUrl: 'https://www.bilibili.com/video/BV1WU411U7Yb/?p=2',
    },
    date,
  );
  assert.equal(multi.title, '教你杀死"自卑"（第二段）');
  assert.equal(multi.duration, 120, '多 P 应使用当前分 P 时长而非合集总时长');
  assert.equal(multi.url, 'https://www.bilibili.com/video/BV1WU411U7Yb/?p=2', '多 P 应保留 ?p= 链接');

  const bareMd = await exporter.renderExport('md', result, { ...content, includeMeta: false }, { date });
  assert.equal(bareMd.data, '第一段第一句。第一段第二句。\n\n第二段。\n');

  const whisper = { ...result, source: 'whisper', subtitle: null, model: 'small-q5_1', modelLabel: 'Whisper 快速版' };
  assert.equal(exporter.describeSource(whisper), '本地语音识别 Whisper（Whisper 快速版），个别字词可能有误');
  const previewWhisper = {
    ...whisper,
    audioPreview: { isPreview: true, streamDurationSec: 300, expectedDurationSec: 1575 },
  };
  assert.equal(
    exporter.describeSource(previewWhisper),
    '本地语音识别 Whisper（Whisper 快速版）（仅试看片段，约 5 分钟 / 原片 26 分 15 秒），个别字词可能有误',
  );
  assert.equal(exporter.describeSource({ ...result, subtitle: { lanDoc: '中文', isAi: false } }), 'B 站字幕（中文）');
});

test('不支持的格式会报错', async () => {
  await assert.rejects(exporter.renderExport('pdf', result, content), /不支持的导出格式/);
});

test('文件名与时间格式', () => {
  assert.equal(sanitizeFilename('a/b:c*d?"<>|e'), 'a b c d     e'.replace(/\s+/g, ' ').trim());
  assert.equal(sanitizeFilename('   '), 'B站视频文稿');
  assert.equal(sanitizeFilename('.隐藏文件'), '隐藏文件');
  assert.equal(sanitizeFilename('x'.repeat(100)).length, 80);
  assert.equal(formatClock(0), '[0:00]');
  assert.equal(formatClock(319), '[5:19]');
  assert.equal(formatClock(3672), '[1:01:12]');
  assert.equal(formatClock(-5), '[0:00]');
  assert.equal(formatSrtTime(0.1), '00:00:00,100');
  assert.equal(formatSrtTime(319.456), '00:05:19,456');
});

test('多平台来源说明与多篇合并导出（Word / Markdown / TXT）', async () => {
  assert.match(exporter.describeSource({ source: 'douyin', modelLabel: '更准确' }), /抖音视频本地识别.*更准确/);
  assert.match(exporter.describeSource({ source: 'xiaohongshu', modelLabel: '快速' }), /小红书视频本地识别.*快速/);
  assert.equal(exporter.describeSource({ source: 'xhs-note' }), '小红书图文笔记');

  const entries = [
    { result: { ...result, video: { ...result.video, title: '第一章 认知升级' } }, body: '第一章正文内容。' },
    { result: { ...result, source: 'douyin', modelLabel: '更准确', video: { ...result.video, title: '第二章 实操案例' } }, body: '第二章正文内容。' },
  ];

  const mergedMd = await exporter.renderMergedExport('md', entries, { title: '学习合集', date });
  assert.equal(mergedMd.extension, 'md');
  assert.match(mergedMd.suggestedName, /学习合集.*合集共2篇/);
  assert.match(mergedMd.data, /^# 学习合集\n/);
  assert.match(mergedMd.data, /## 目录\n\n1\. 第一章 认知升级\n2\. 第二章 实操案例/);
  assert.match(mergedMd.data, /## 2\. 第二章 实操案例/);

  const mergedTxt = await exporter.renderMergedExport('txt', entries, { title: '学习合集', date });
  assert.match(mergedTxt.data, /共 2 篇/);
  assert.match(mergedTxt.data, /第一章正文内容/);
  assert.match(mergedTxt.data, /第二章正文内容/);

  const mergedDocx = await exporter.renderMergedExport('docx', entries, { title: '学习合集', date });
  assert.equal(mergedDocx.data.subarray(0, 2).toString('latin1'), 'PK');
  const docXml = readZipEntry(mergedDocx.data, 'word/document.xml').toString('utf8');
  assert.ok(docXml.includes('学习合集'));
  assert.ok(docXml.includes('目录'));
  assert.ok(docXml.includes('第一章 认知升级'));
  assert.ok(docXml.includes('第二章 实操案例'));
  assert.ok(docXml.includes('pageBreakBefore'), '合集章节应自动分页');

  await assert.rejects(exporter.renderMergedExport('srt', entries), /不支持格式/);
  await assert.rejects(exporter.renderMergedExport('md', []), /没有可以合并导出/);
});

test('Word Markdown 富排版导出：标题、粗体、列表与引用转换为原生样式且不残留原始符号', async () => {
  const mdBody = [
    '## 一句话总览',
    '核心方法是**先存后花**与`强制储蓄`。',
    '',
    '- 第一条：**明确月度固定支出**',
    '- 第二条：建立应急备用金',
    '',
    '> 金句：赚钱是能力，存钱是习惯。',
  ].join('\n');
  const file = await exporter.renderExport('docx', result, { body: mdBody, isMarkdown: true }, { date });
  const xml = readZipEntry(file.data, 'word/document.xml').toString('utf8');
  assert.ok(xml.includes('一句话总览'));
  assert.ok(xml.includes('先存后花'));
  assert.ok(xml.includes('赚钱是能力，存钱是习惯。'));
  assert.ok(xml.includes('<w:b/>'), '加粗文本与标题应渲染为 Word 粗体');
  assert.ok(!xml.includes('## 一句话总览'), '不应残留原始 Markdown 井号');
  assert.ok(!xml.includes('**先存后花**'), '不应残留原始 Markdown 星号');
});
