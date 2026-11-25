#!/usr/bin/env node
'use strict';

// 开发调试工具：用人工校对稿给自动字幕的边界打上“真实标点”标签，评估断句规则的效果。
//   npm run analyze -- <字幕样本.json> <校对稿.md>
//
// 校对稿里取“通顺阅读版”一节；脚本把两段文字按字符对齐，统计每个特征下出现句号的概率。

const fs = require('node:fs');
const { buildTranscript, STRONG_STARTER } = require('../electron/lib/transcript');

const isTextChar = (ch) => /[\u4e00-\u9fff0-9A-Za-z]/.test(ch);
const isPeriod = (ch) => /[。！？!?]/.test(ch);
const isComma = (ch) => /[，、；：,;:]/.test(ch);

/** 最长公共子序列对齐，返回 a 的每个字符对应的 b 下标（没对上为 -1）。 */
function align(a, b) {
  const n = a.length;
  const m = b.length;
  const width = m + 1;
  const dp = new Int32Array((n + 1) * width);
  for (let i = n - 1; i >= 0; i -= 1) {
    for (let j = m - 1; j >= 0; j -= 1) {
      dp[i * width + j] = a[i] === b[j] ? dp[(i + 1) * width + j + 1] + 1 : Math.max(dp[(i + 1) * width + j], dp[i * width + j + 1]);
    }
  }
  const map = new Int32Array(n).fill(-1);
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      map[i] = j;
      i += 1;
      j += 1;
    } else if (dp[(i + 1) * width + j] >= dp[i * width + j + 1]) i += 1;
    else j += 1;
  }
  return map;
}

function main() {
  const [, , fixturePath, proofPath] = process.argv;
  if (!fixturePath || !proofPath) {
    console.error('用法：npm run analyze -- <字幕样本.json> <校对稿.md>');
    process.exitCode = 1;
    return;
  }
  const fixture = JSON.parse(fs.readFileSync(fixturePath, 'utf8'));
  const cues = fixture.body.map((line) => ({ start: line.from, end: line.to, text: line.content }));

  const section = fs.readFileSync(proofPath, 'utf8').split('通顺阅读版')[1].split('带时间戳')[0];
  const manual = section
    .split('\n')
    .filter((line) => line.trim() && !line.startsWith('#') && !line.startsWith('---'))
    .join('');

  const cueText = cues.map((cue) => cue.text).join('');
  const a = [...cueText].filter(isTextChar).join('');
  const bChars = [...manual];
  const b = bChars.filter(isTextChar).join('');
  const bOrigin = bChars.flatMap((ch, index) => (isTextChar(ch) ? [index] : []));
  const aOrigin = [...cueText].flatMap((ch, index) => (isTextChar(ch) ? [index] : []));
  const map = align(a, b);

  // 每条字幕在拼接文本里的结束位置
  const bounds = [];
  let cursor = 0;
  for (const cue of cues) {
    cursor += cue.text.length;
    bounds.push(cursor);
  }

  const rows = [];
  for (let index = 0; index < cues.length - 1; index += 1) {
    const endPos = bounds[index];
    let aIndex = aOrigin.lastIndexOf(endPos - 1);
    if (aIndex < 0) aIndex = aOrigin.findIndex((pos) => pos >= endPos) - 1;
    const bIndex = aIndex >= 0 ? map[aIndex] : -1;
    let label = 'none';
    if (bIndex >= 0) {
      for (let k = bOrigin[bIndex] + 1; k < bChars.length; k += 1) {
        const ch = bChars[k];
        if (isTextChar(ch)) break;
        if (isPeriod(ch)) {
          label = 'period';
          break;
        }
        if (isComma(ch)) {
          label = 'comma';
          break;
        }
      }
    }
    const cue = cues[index];
    const next = cues[index + 1];
    rows.push({
      index,
      text: cue.text,
      next: next.text,
      label,
      gap: next.start - cue.end,
      rate: cue.text.length / Math.max(0.01, cue.end - cue.start),
      strong: STRONG_STARTER.test(next.text),
      last: cue.text[cue.text.length - 1],
      len: cue.text.length,
    });
  }

  const tally = (name, pick) => {
    const subset = rows.filter(pick);
    if (!subset.length) return;
    const count = (label) => subset.filter((row) => label === 'any' ? true : row.label === label).length;
    const pct = (label) => `${((count(label) / subset.length) * 100).toFixed(0).padStart(3)}%`;
    console.log(`${name.padEnd(34)} n=${String(subset.length).padStart(3)}  句号 ${pct('period')}  逗号 ${pct('comma')}  无标点 ${pct('none')}`);
  };

  console.log(`共 ${rows.length} 个边界`);
  tally('全部', () => true);
  tally('下一条以句首连接词开头', (row) => row.strong);
  tally('下一条不以连接词开头', (row) => !row.strong);
  tally('本条语速 < 3.6 字/秒', (row) => row.rate < 3.6);
  tally('本条语速 3.6~4.4', (row) => row.rate >= 3.6 && row.rate < 4.4);
  tally('本条语速 >= 4.4 字/秒', (row) => row.rate >= 4.4);
  tally('本条以 的/了/时/是 结尾', (row) => /[了的时是地得]/.test(row.last));
  tally('本条以 间/里/上/中/后/前 结尾', (row) => /[间里上中后前]/.test(row.last));
  tally('本条 <= 6 字', (row) => row.len <= 6);
  tally('本条 >= 14 字', (row) => row.len >= 14);
  tally('停顿 >= 0.5 秒', (row) => row.gap >= 0.5);

  // 按真实句子长度看断句概率（length = 到上一个真实句号为止的字数）
  let trueLength = 0;
  for (const row of rows) {
    row.trueLength = trueLength;
    trueLength = row.label === 'period' ? 0 : trueLength + row.len;
  }
  console.log('\n按真实句子长度（到上一个真实句号为止）：');
  for (const [name, pick] of [
    ['< 12 字', (row) => row.trueLength < 12],
    ['12~17 字', (row) => row.trueLength >= 12 && row.trueLength < 18],
    ['18~23 字', (row) => row.trueLength >= 18 && row.trueLength < 24],
    ['24~29 字', (row) => row.trueLength >= 24 && row.trueLength < 30],
    ['30~39 字', (row) => row.trueLength >= 30 && row.trueLength < 40],
    ['>= 40 字', (row) => row.trueLength >= 40],
    ['12~23 字 + 连接词', (row) => row.trueLength >= 12 && row.trueLength < 24 && row.strong],
    ['12~23 字 + 无连接词', (row) => row.trueLength >= 12 && row.trueLength < 24 && !row.strong],
    ['24~39 字 + 无连接词', (row) => row.trueLength >= 24 && row.trueLength < 40 && !row.strong],
    ['< 12 字 + 连接词', (row) => row.trueLength < 12 && row.strong],
  ]) {
    tally(name, pick);
  }

  if (process.argv.includes('--list')) {
    console.log('\n真实标点  语速 本条字幕 → 下一条');
    rows.forEach((row) => {
      console.log(`${{ period: '  句号', comma: '  逗号', none: '  无  ' }[row.label]}  ${row.rate.toFixed(1).padStart(4)}  ${row.text} → ${row.next}`);
    });
  }

  const scoreArg = process.argv.find((arg) => arg.startsWith('--score='));
  const periodScore = scoreArg ? Number(scoreArg.split('=')[1]) : 0;
  const result = buildTranscript(cues, { periodScore });
  const predicted = new Set();
  let consumed = 0;
  for (const sentence of result.sentences) {
    consumed += [...sentence.text].filter(isTextChar).length;
    predicted.add(consumed);
  }
  let offset = 0;
  let hits = 0;
  let periods = 0;
  let truePeriods = 0;
  const missed = [];
  const falseAlarms = [];
  for (const row of rows) {
    offset += row.len;
    const cut = predicted.has(offset);
    if (cut) {
      periods += 1;
      if (row.label === 'period') hits += 1;
      else falseAlarms.push(row);
    }
    if (row.label === 'period') {
      truePeriods += 1;
      if (!cut) missed.push(row);
    }
  }
  const pct = (value) => `${(value * 100).toFixed(0)}%`;
  console.log(
    `\n当前规则：断句 ${periods} 处，其中 ${hits} 处与人工校对一致 → 准确率 ${pct(periods ? hits / periods : 0)}；` +
      `人工共断句 ${truePeriods} 处 → 召回率 ${pct(truePeriods ? hits / truePeriods : 0)}`,
  );
  if (process.argv.includes('--errors')) {
    console.log('\n漏掉的句号（真实为句号，规则判为逗号）：');
    missed.forEach((row) => console.log(`  ${row.text} → ${row.next}`));
    console.log('\n误判的句号（规则判为句号，人工不是）：');
    falseAlarms.forEach((row) => console.log(`  ${row.text} → ${row.next}`));
  }
}

main();
