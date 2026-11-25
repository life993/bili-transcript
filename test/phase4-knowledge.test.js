'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { HistoryStore, MAX_HISTORY_ITEMS } = require('../electron/lib/history');
const asr = require('../electron/lib/asr');
const updater = require('../electron/lib/updater');

test('千篇级分片知识库：旧版单文件 history.json 自动无损迁移、跨正文全文检索与 Obsidian YAML 同步', () => {
  assert.ok(MAX_HISTORY_ITEMS >= 1000);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bili-kb-'));
  try {
    const file = path.join(dir, 'history.json');
    // 1. 构造旧版数组格式 history.json，验证启动即无损迁移至分片存储
    const legacy = [
      {
        id: 'legacy-1',
        key: 'BV1Legacy1:p1:subtitle:1',
        title: '量子力学入门课',
        part: '',
        ownerName: '物理老师',
        duration: 600,
        durationText: '10 分钟',
        pic: '',
        source: 'subtitle',
        platform: 'bilibili',
        sourceLabel: 'B 站字幕',
        chars: 40,
        edited: false,
        pageUrl: 'https://www.bilibili.com/video/BV1Legacy1/',
        createdAt: 1700000000000,
        updatedAt: 1700000000000,
        result: {
          platform: 'bilibili',
          source: 'subtitle',
          video: { title: '量子力学入门课', owner: { name: '物理老师' }, duration: 600, url: 'https://www.bilibili.com/video/BV1Legacy1/' },
          transcript: { plainText: '波粒二象性是量子力学的基石概念。', timestamped: '[02:15] 波粒二象性是量子力学的基石概念。', srt: '' },
        },
        buffers: { smooth: '波粒二象性是量子力学的基石概念。', timestamped: '[02:15] 波粒二象性是量子力学的基石概念。' },
        dirty: { smooth: false, timestamped: false },
        aiOutputs: {},
      },
    ];
    fs.writeFileSync(file, JSON.stringify(legacy), 'utf8');

    const kb = new HistoryStore(file);
    assert.equal(kb.list().length, 1);
    assert.ok(fs.existsSync(path.join(dir, 'history-items', 'legacy-1.json')), '应自动拆分为独立分片文件');
    const upgradedIndex = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(upgradedIndex.version, 2, '索引文件应升级为 v2 轻量索引');
    assert.equal('buffers' in upgradedIndex.items[0], false, '轻量索引不应冗余保存大体积正文');

    // 2. 跨全库正文全文检索（标题不含「波粒二象性」，应命中正文并返回最近时间戳）
    const hits = kb.search('波粒二象性');
    assert.equal(hits.length, 1);
    assert.equal(hits[0].id, 'legacy-1');
    assert.equal(hits[0].matchScope, 'content');
    assert.equal(hits[0].matchedTime, '[02:15]');
    assert.match(hits[0].snippet, /波粒二象性/);

    // 3. 轻量标签与 Obsidian / 本地知识库 YAML Frontmatter 同步
    assert.equal(kb.updateTags('legacy-1', ['物理', '科普']), true);
    const vaultDir = path.join(dir, 'obsidian-vault');
    const exported = kb.exportToKnowledgeBase('legacy-1', vaultDir);
    assert.ok(fs.existsSync(exported.filePath));
    const md = fs.readFileSync(exported.filePath, 'utf8');
    assert.match(md, /^---\ntitle: "量子力学入门课"/);
    assert.match(md, /author: "物理老师"/);
    assert.match(md, /tags: \["bilibili", "物理", "科普"\]/);
    assert.match(md, /波粒二象性是量子力学的基石概念。/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('超长音频静音切分规划：短于 30 分钟不切，超过 30 分钟按自然停顿点切分', () => {
  assert.deepEqual(asr.planAudioSegments(1200, [300, 600, 900]), [{ startSec: 0, endSec: 1200 }]);

  // 45 分钟（2700 秒）音频，存在自然停顿点 612s、1240s、1880s
  const segs = asr.planAudioSegments(2700, [150, 612, 1240, 1880, 2500]);
  assert.ok(segs.length >= 3 && segs.length <= 5, `45 分钟应切为 3~5 段，实际 ${segs.length}`);
  assert.equal(segs[0].startSec, 0);
  assert.equal(segs[0].endSec, 612, '首段应精准落在最接近 600s 的自然静音点 612s');
  assert.equal(segs[1].startSec, 612);
  assert.equal(segs[1].endSec, 1240);
  assert.equal(segs[segs.length - 1].endSec, 2700);
});

test('应用内轻量版本检查：语义化版本比较、发现新版与异常静默降级', async () => {
  assert.equal(updater.compareSemver('2.2.0', '2.1.0'), 1);
  assert.equal(updater.compareSemver('v2.1.0', '2.1.0'), 0);
  assert.equal(updater.compareSemver('2.1.0', '2.10.0'), -1);

  const hasNew = await updater.checkForUpdates({
    currentVersion: '2.1.0',
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      json: () => ({ tag_name: 'v2.5.0', html_url: 'https://github.com/life993/bili-transcript/releases/tag/v2.5.0', body: '全新升级' }),
    }),
  });
  assert.equal(hasNew.hasUpdate, true);
  assert.equal(hasNew.latestVersion, '2.5.0');
  assert.match(hasNew.releaseUrl, /^https:\/\/github\.com\/life993\/bili-transcript\/releases\//);

  const failed = await updater.checkForUpdates({
    currentVersion: '2.5.0',
    fetchImpl: async () => {
      throw new Error('network down');
    },
  });
  assert.equal(failed.hasUpdate, false);
});
