'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const { buildTranscript, cleanText, joinText, detectMode, normalizeCues } = require('../electron/lib/transcript');

// 真实的 B 站自动字幕样本（没有标点，时间轴首尾相接）
const fixture = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'ai-zh-BV1WU411U7Yb.json'), 'utf8'));
const fixtureCues = fixture.body.map((line) => ({ start: line.from, end: line.to, text: line.content }));
const onlyText = (text) => [...text].filter((ch) => /[\u4e00-\u9fff0-9A-Za-z]/.test(ch)).join('');

test('文本清理：去掉汉字之间的空格，半角标点换全角，不动英文和数字里的标点', () => {
  assert.equal(cleanText('  今天 天气 \n 很好  '), '今天天气很好');
  assert.equal(cleanText('为什么会这样?只因'), '为什么会这样？只因');
  assert.equal(cleanText('你好,世界'), '你好，世界');
  assert.equal(cleanText('Python,写代码'), 'Python，写代码');
  assert.equal(cleanText('共 3,000 人,对吗?'), '共 3,000 人，对吗？');
  assert.equal(cleanText('8:00 出发:可以'), '8:00 出发：可以');
  assert.equal(cleanText('Hello, world! Ready?'), 'Hello, world! Ready?');
  assert.equal(cleanText(null), '');
});

test('文本拼接：中文之间不留空格，其余留一个空格', () => {
  assert.equal(joinText('中文', 'English'), '中文English');
  assert.equal(joinText('Hello', 'world'), 'Hello world');
  assert.equal(joinText('Hello', '中文'), 'Hello中文');
  assert.equal(joinText('说完了', '（补充）'), '说完了（补充）');
  assert.equal(joinText('', '开头'), '开头');
});

test('片段清洗：去空、按时间排序、丢弃与上一条重叠的重复内容', () => {
  const cues = normalizeCues([
    { start: 3, end: 4, text: ' 后面 ' },
    { start: 0, end: 1, text: '前面' },
    { start: 0.5, end: 1.2, text: '前面' },
    { start: 1, end: 2, text: '   ' },
    null,
  ]);
  assert.deepEqual(cues, [
    { start: 0, end: 1, text: '前面' },
    { start: 3, end: 4, text: '后面' },
  ]);
});

test('来源判断：没有标点的按规则补标点，带标点的只断句', () => {
  assert.equal(detectMode(fixtureCues), 'punctuate');
  assert.equal(
    detectMode([
      { start: 0, end: 1, text: '今天天气很好。' },
      { start: 1, end: 2, text: '我们去散步' },
    ]),
    'preserve',
  );
  assert.equal(detectMode([]), 'preserve');
});

test('没有标点的字幕：按规则补上逗号、句号、问号', () => {
  const result = buildTranscript([
    { start: 0, end: 1, text: '今天天气很好' },
    { start: 1, end: 2, text: '我们去公园散步' },
    { start: 2, end: 3, text: '为什么会这样' },
    { start: 3, end: 4, text: '只因下雨了' },
    { start: 4, end: 5, text: '你还会去吗' },
  ]);
  assert.deepEqual(
    result.sentences.map((sentence) => sentence.text),
    ['今天天气很好，我们去公园散步。', '为什么会这样？', '只因下雨了，你还会去吗？'],
  );
  assert.equal(result.stats.mode, 'punctuate');
});

test('真实字幕样本：标点齐全、没有丢字、分段合理', () => {
  const result = buildTranscript(fixtureCues);
  const { sentences, paragraphs } = result;

  assert.equal(result.stats.mode, 'punctuate');
  assert.ok(sentences.length >= 45 && sentences.length <= 80, `句子数量应在合理范围，实际 ${sentences.length}`);
  for (const sentence of sentences) {
    assert.match(sentence.text, /[。？]$/, `句子应以句号或问号结尾：${sentence.text}`);
    assert.ok(sentence.text.length <= 90, `句子不应过长：${sentence.text}`);
    assert.ok(sentence.end >= sentence.start);
  }
  assert.ok(sentences.some((sentence) => sentence.text === '为什么会这样？'));
  assert.ok(sentences.some((sentence) => sentence.text.endsWith('你还会紧张吗？')));

  // 除了补的标点，原文一个字都不能丢、不能改
  assert.equal(onlyText(paragraphs.join('')), onlyText(fixtureCues.map((cue) => cue.text).join('')));

  assert.ok(paragraphs.length >= 3, '应分成多个段落');
  assert.ok(paragraphs[0].startsWith('其实你所遇到的所有人并不是人'));
  assert.ok(paragraphs.some((paragraph) => paragraph.startsWith('接下来，')));
  assert.ok(paragraphs.some((paragraph) => paragraph.startsWith('第二宇宙信息，')), '“第二，宇宙信息”应作为段落开头');

  // 时间戳版：每句一行，段落之间空一行
  const lines = result.timestamped.split('\n').filter((line) => line.trim());
  assert.equal(lines.length, sentences.length);
  for (const line of lines) assert.match(line, /^\[\d{1,2}:\d{2}\] .+[。？]$/);
  assert.ok(result.timestamped.includes('\n\n'));

  // SRT：序号连续、时间码递增
  const blocks = result.srt.trim().split('\n\n');
  assert.equal(blocks.length, sentences.length);
  blocks.forEach((block, index) => {
    const [number, timing, text] = block.split('\n');
    assert.equal(Number(number), index + 1);
    assert.match(timing, /^\d{2}:\d{2}:\d{2},\d{3} --> \d{2}:\d{2}:\d{2},\d{3}$/);
    assert.equal(text, sentences[index].text);
  });
  assert.match(blocks[0], /00:00:00,100 --> /);
});

test('带标点的来源：只在原有标点和长停顿处断句，不补标点', () => {
  const result = buildTranscript([
    { start: 0, end: 1.2, text: '今天天气很好。' },
    { start: 1.2, end: 2.0, text: '我们去公园' },
    { start: 2.0, end: 3.5, text: '散步吧！' },
    { start: 4.0, end: 4.6, text: '后面隔了很久' },
    { start: 12, end: 13, text: '还有一句' },
    { start: 13, end: 15, text: '中间只停了' },
    { start: 15.2, end: 16, text: '一点点' },
  ]);
  assert.deepEqual(
    result.sentences.map((sentence) => sentence.text),
    ['今天天气很好。', '我们去公园散步吧！', '后面隔了很久。', '还有一句中间只停了一点点。'],
  );
  assert.equal(result.stats.mode, 'preserve');
});

test('连续重复和识别模型的幻听句会被丢掉', () => {
  const result = buildTranscript([
    { start: 0, end: 1, text: '谢谢观看。' },
    { start: 1, end: 2, text: '谢谢观看。' },
    { start: 2, end: 3, text: '谢谢观看。' },
    { start: 3, end: 4, text: '字幕由Amara.org社区提供。' },
    { start: 4, end: 5, text: '以下是普通话的句子，使用简体中文。' },
    { start: 5, end: 6, text: '下一条视频见。' },
  ]);
  assert.deepEqual(
    result.sentences.map((sentence) => sentence.text),
    ['谢谢观看。', '下一条视频见。'],
  );
});

test('长句断句在 40~49 字区间不会出现评分断崖', () => {
  const result = buildTranscript([
    { start: 0, end: 3, text: '今天我们来聊一个困扰很多职场新人很久而且大家平时很少认真思考的底层工作方法问题' },
    { start: 3, end: 5, text: '这个问题其实并不复杂' },
  ]);
  assert.equal(result.sentences.length, 2, '40~49 字句子边界应正常断句而非评分跌回 0');
});

test('空输入不会报错', () => {
  const result = buildTranscript([]);
  assert.deepEqual(result.paragraphs, []);
  assert.equal(result.srt, '');
  assert.equal(result.stats.chars, 0);
});
