'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { HistoryStore } = require('../electron/lib/history');

function makeResult(bvid, title, text = '测试正文。') {
  return {
    video: { bvid, aid: 1, title, owner: { name: 'UP主' }, duration: 60, durationText: '1 分钟', pic: '', pages: [{ page: 1, cid: 1, part: 'P1', duration: 60 }] },
    page: { page: 1, part: 'P1', cid: 1, duration: 60, durationText: '1 分钟' },
    pageUrl: `https://www.bilibili.com/video/${bvid}/`,
    source: 'subtitle',
    subtitle: { id: '1', lanDoc: '中文' },
    transcript: { plainText: text, timestamped: `[0:00] ${text}`, srt: `1\n00:00:00,000 --> 00:00:01,000\n${text}\n` },
  };
}

test('历史记录：持久化、去重更新、草稿保存、删除与上限截断', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bili-history-'));
  try {
    const file = path.join(dir, 'history.json');
    const store = new HistoryStore(file, { maxItems: 3 });

    const a = store.record(makeResult('BV1000000001', '视频一'), { sourceLabel: 'B 站字幕' });
    const b = store.record(makeResult('BV1000000002', '视频二'), { sourceLabel: 'B 站字幕' });
    assert.equal(store.list().length, 2);
    assert.equal(store.list()[0].id, b.id, '最新的排在最前');
    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    }

    // 同一视频重新提取覆盖更新并置顶，不重复创建条目
    const a2 = store.record(makeResult('BV1000000001', '视频一', '更新正文。'));
    assert.equal(a2.id, a.id);
    assert.equal(store.list().length, 2);
    assert.equal(store.list()[0].id, a.id);

    // 草稿更新落盘并可重载恢复
    assert.equal(store.updateDraft(a.id, { buffers: { smooth: '人工校对稿。', timestamped: '[0:00] 原文。' }, dirty: { smooth: true, timestamped: false } }), true);
    const reloaded = new HistoryStore(file, { maxItems: 3 });
    const entry = reloaded.get(a.id);
    assert.equal(entry.buffers.smooth, '人工校对稿。');
    assert.equal(entry.edited, true);

    // 超出 maxItems 自动淘汰最旧条目
    reloaded.record(makeResult('BV1000000003', '视频三'));
    reloaded.record(makeResult('BV1000000004', '视频四'));
    assert.equal(reloaded.list().length, 3);

    assert.equal(reloaded.remove(a.id), true);
    assert.equal(reloaded.get(a.id), null);
    reloaded.clear();
    assert.deepEqual(reloaded.list(), []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('历史记录：多平台（抖音/小红书）独立去重不互撞，支持 AI 整理结果缓存持久化', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bili-history-ai-'));
  try {
    const file = path.join(dir, 'history.json');
    const store = new HistoryStore(file);
    const dy1 = store.record({
      platform: 'douyin',
      source: 'douyin',
      pageUrl: 'https://www.douyin.com/video/111',
      video: { bvid: '', aid: 0, title: '抖音一', owner: { name: 'A' }, duration: 20, pages: [{ page: 1, cid: 0, part: '抖音一', duration: 20 }] },
      page: { page: 1, cid: 0, part: '抖音一', duration: 20 },
      transcript: { plainText: '正文一。', timestamped: '[0:00] 正文一。', srt: '' },
    });
    const dy2 = store.record({
      platform: 'douyin',
      source: 'douyin',
      pageUrl: 'https://www.douyin.com/video/222',
      video: { bvid: '', aid: 0, title: '抖音二', owner: { name: 'B' }, duration: 30, pages: [{ page: 1, cid: 0, part: '抖音二', duration: 30 }] },
      page: { page: 1, cid: 0, part: '抖音二', duration: 30 },
      transcript: { plainText: '正文二。', timestamped: '[0:00] 正文二。', srt: '' },
    });
    assert.notEqual(dy1.id, dy2.id, '不同抖音视频不应因 bvid 为空互相覆盖');
    assert.equal(store.list().length, 2);

    assert.equal(store.saveAiOutput(dy1.id, 'summary', '## 摘要\n核心结论'), true);
    const reloaded = new HistoryStore(file);
    const loaded = reloaded.get(dy1.id);
    assert.equal(loaded.aiOutputs.summary.text, '## 摘要\n核心结论');
    const metaItem = reloaded.list().find((i) => i.id === dy1.id);
    assert.equal(metaItem.platform, 'douyin');
    assert.equal(metaItem.aiCount, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
