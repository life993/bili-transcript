#!/usr/bin/env node
'use strict';

// 开发调试工具：打印某个视频字幕的原始时间轴，用来调断句参数。
//   npm run inspect -- <链接> [--save 样本路径]
// --save 会把字幕 JSON 存下来，作为单元测试的样本。

const fs = require('node:fs');
const path = require('node:path');
const store = require('../electron/lib/store');
const video = require('../electron/lib/video');
const { CookieJar } = require('../electron/lib/cookieJar');
const { createClient } = require('../electron/lib/client');

async function main() {
  const [, , input, ...rest] = process.argv;
  if (!input) {
    console.error('用法：npm run inspect -- <链接> [--save 样本路径]');
    process.exitCode = 1;
    return;
  }
  const saveIndex = rest.indexOf('--save');
  const savePath = saveIndex >= 0 ? path.resolve(rest[saveIndex + 1]) : null;

  const jar = CookieJar.load(store.getPaths().cookies);
  const client = createClient({ jar });
  const info = await video.fetchVideo(client, video.parseInput(input));
  const page = video.selectPage(info);
  const { subtitles } = await video.listSubtitles(client, info, page.cid);
  const chosen = video.pickSubtitle(subtitles);
  if (!chosen) {
    console.error('该视频没有可用字幕');
    process.exitCode = 1;
    return;
  }
  const { status, json } = await client.fetchJson(chosen.url);
  if (!json) {
    console.error(`字幕下载失败（HTTP ${status}）`);
    process.exitCode = 1;
    return;
  }
  if (savePath) {
    fs.mkdirSync(path.dirname(savePath), { recursive: true });
    // 去掉带鉴权的下载地址，只保留内容
    fs.writeFileSync(savePath, JSON.stringify({ lang: json.lang, type: json.type, body: json.body }, null, 0));
    console.error(`已保存样本：${savePath}`);
  }

  const body = json.body || [];
  console.log(`字幕：${chosen.lanDoc}  共 ${body.length} 条`);
  console.log('序号  开始    结束    时长  与下一条的间隔  文本');
  body.forEach((line, index) => {
    const next = body[index + 1];
    const gap = next ? (next.from - line.to).toFixed(2) : '-';
    const length = (line.to - line.from).toFixed(2);
    console.log(
      `${String(index + 1).padStart(3)}  ${line.from.toFixed(2).padStart(6)}  ${line.to.toFixed(2).padStart(6)}  ${length.padStart(5)}  ${String(gap).padStart(8)}  ${line.content}`,
    );
  });
}

main().catch((err) => {
  console.error(`出错：${err.message}`);
  process.exitCode = 1;
});
