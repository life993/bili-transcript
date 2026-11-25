'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const video = require('../electron/lib/video');

function fakeClient(handlers = {}) {
  const calls = [];
  return {
    calls,
    hasSigner: () => Boolean(handlers.hasSigner),
    async callApi(pathname, options) {
      calls.push({ type: 'api', pathname, options });
      const handler = handlers[pathname];
      if (!handler) throw new Error(`意外的接口调用：${pathname}`);
      return typeof handler === 'function' ? handler(options) : handler;
    },
    async fetchJson(url, options) {
      calls.push({ type: 'json', url, options });
      return handlers.fetchJson(url, options);
    },
    async download(url, filePath, options) {
      calls.push({ type: 'download', url, filePath, options });
      return handlers.download(url, filePath, options);
    },
    async resolveRedirect(url, options) {
      calls.push({ type: 'redirect', url, options });
      return handlers.resolveRedirect(url, options);
    },
  };
}

test('链接解析：支持完整链接、分享文本、短链、BV 号、av 号', () => {
  const cases = [
    ['https://www.bilibili.com/video/BV1WU411U7Yb/?spm_id_from=333.1387', { kind: 'bvid', bvid: 'BV1WU411U7Yb', page: null }],
    ['  BV1WU411U7Yb  ', { kind: 'bvid', bvid: 'BV1WU411U7Yb', page: null }],
    ['https://m.bilibili.com/video/BV1WU411U7Yb/?p=2&t=10', { kind: 'bvid', bvid: 'BV1WU411U7Yb', page: 2 }],
    ['https://www.bilibili.com/video/BV1WU411U7Yb/?share_source=copy_web&vd_source=x', { kind: 'bvid', bvid: 'BV1WU411U7Yb', page: null }],
    ['【视频标题】 https://b23.tv/abc123?share_source=copy_web \n (出自 bilibili)', { kind: 'short', shortUrl: 'https://b23.tv/abc123' }],
    ['https://bili2233.cn/xyz789', { kind: 'short', shortUrl: 'https://bili2233.cn/xyz789' }],
    ['av170001', { kind: 'aid', aid: 170001, page: null }],
    ['https://www.bilibili.com/video/av170001/?p=3', { kind: 'aid', aid: 170001, page: 3 }],
    ['bv1WU411U7Yb', { kind: 'bvid', bvid: 'BV1WU411U7Yb', page: null }],
    ['https://www.bilibili.com/list/watchlater?bvid=BV1WU411U7Yb&p=2', { kind: 'bvid', bvid: 'BV1WU411U7Yb', page: 2 }],
    ['https://www.bilibili.com/medialist/play/ml12345?bvid=BV1WU411U7Yb', { kind: 'bvid', bvid: 'BV1WU411U7Yb', page: null }],
  ];
  for (const [input, expected] of cases) {
    assert.deepEqual(video.parseInput(input), expected, input);
  }
  // 不会把更长串里碰巧出现的 BV 当成视频号
  assert.throws(() => video.parseInput('xBV1WU411U7Ybx'), video.ParseError);
});

test('链接解析：空输入、无法识别、不支持的内容类型会给出中文提示', () => {
  assert.throws(() => video.parseInput('   '), /请先粘贴/);
  assert.throws(() => video.parseInput('hello world'), /没有识别到/);
  assert.throws(() => video.parseInput('https://www.youtube.com/watch?v=abc'), /没有识别到/);
  assert.throws(() => video.parseInput('https://www.bilibili.com/bangumi/play/ep123'), /番剧/);
  assert.throws(() => video.parseInput('https://live.bilibili.com/123'), /番剧/);
  assert.throws(() => video.parseInput('https://www.bilibili.com/cheese/play/ep1'), /番剧/);
});

test('短链展开：拿到跳转地址后重新解析，并带上原有的分 P 参数', async () => {
  const client = fakeClient({
    resolveRedirect: () => 'https://www.bilibili.com/video/BV1WU411U7Yb/?p=2&share_source=copy',
  });
  const parsed = await video.resolveInput(client, video.parseInput('https://b23.tv/abc'));
  assert.deepEqual(parsed, { kind: 'bvid', bvid: 'BV1WU411U7Yb', page: 2 });

  const stuck = fakeClient({ resolveRedirect: () => 'https://b23.tv/loop' });
  await assert.rejects(video.resolveInput(stuck, video.parseInput('https://b23.tv/abc')), /跳转异常/);
  const empty = fakeClient({ resolveRedirect: () => null });
  await assert.rejects(video.resolveInput(empty, { kind: 'short', shortUrl: 'https://b23.tv/abc' }), /没有跳转/);
});

const viewData = {
  bvid: 'BV1WU411U7Yb',
  aid: 1906330939,
  title: ' 测试视频 ',
  duration: 319,
  pic: 'https://i0.hdslb.com/cover.jpg',
  desc: '简介',
  owner: { name: 'UP主', mid: 7, face: 'https://i1.hdslb.com/face.jpg' },
  pages: [
    { page: 1, cid: 111, part: '第一段', duration: 200 },
    { page: 2, cid: 222, part: '第二段', duration: 119 },
  ],
};

test('视频信息：整理成统一结构，多 P 视频未指定时交给界面选择', async () => {
  const client = fakeClient({ '/x/web-interface/view': viewData });
  const info = await video.fetchVideo(client, { kind: 'bvid', bvid: 'BV1WU411U7Yb' });
  assert.deepEqual(info.owner, { name: 'UP主', mid: 7, face: 'https://i1.hdslb.com/face.jpg' });
  assert.equal(info.title, '测试视频');
  assert.equal(info.url, 'https://www.bilibili.com/video/BV1WU411U7Yb/');
  assert.deepEqual(info.pages.map((page) => page.cid), [111, 222]);
  assert.deepEqual(client.calls[0].options.params, { bvid: 'BV1WU411U7Yb' });

  assert.equal(video.selectPage(info, null).needsChoice, true);
  assert.equal(video.selectPage(info, 2).cid, 222);
  assert.equal(video.selectPage(info, 2).needsChoice, false);
  assert.equal(video.selectPage(info, 9).needsChoice, true, '指定的分 P 不存在时回退为选择');
  const single = { pages: [{ page: 1, cid: 5, part: 'P1', duration: 10 }], duration: 10 };
  assert.equal(video.selectPage(single, null).needsChoice, false);
});

test('字幕选择：中文优先，人工字幕优先于自动生成', () => {
  const list = [
    { lan: 'en-US', lanDoc: '英语（美国）' },
    { lan: 'ai-en', lanDoc: '英语（自动生成）' },
    { lan: 'ai-zh', lanDoc: '中文（自动生成）' },
    { lan: 'zh-Hant', lanDoc: '中文（台湾）' },
  ];
  assert.equal(video.pickSubtitle(list).lan, 'ai-zh');
  assert.equal(video.pickSubtitle([...list, { lan: 'zh-CN', lanDoc: '中文（中国）' }]).lan, 'zh-CN');
  assert.equal(video.pickSubtitle([{ lan: 'ja', lanDoc: '日语' }]).lan, 'ja');
  assert.equal(video.pickSubtitle([]), null);
  assert.equal(video.pickSubtitle(null), null);
});

test('字幕列表：依次尝试不需要签名的接口、合并去重，并记录每次尝试的结果', async () => {
  const info = video.normalizeVideo(viewData);
  const client = fakeClient({
    '/x/v2/dm/view': { subtitle: { list: [{ id_str: '1', lan: 'ai-zh', lan_doc: '中文（自动生成）', subtitle_url: '//aisubtitle.hdslb.com/a.json', ai_type: 0 }] } },
    '/x/player/v2': {
      subtitle: {
        subtitles: [
          { id_str: '1', lan: 'ai-zh', lan_doc: '中文（自动生成）', subtitle_url: '//aisubtitle.hdslb.com/a.json' },
          { id_str: '2', lan: 'zh-CN', lan_doc: '中文', subtitle_url: 'https://aisubtitle.hdslb.com/b.json' },
        ],
      },
    },
  });
  const first = await video.listSubtitles(client, info, 111);
  assert.equal(first.subtitles.length, 1);
  assert.equal(first.subtitles[0].url, 'https://aisubtitle.hdslb.com/a.json');
  assert.equal(first.subtitles[0].isAi, true);
  assert.deepEqual(client.calls.map((call) => call.pathname), ['/x/v2/dm/view'], '第一个接口有结果就不再请求第二个');
  assert.deepEqual(client.calls[0].options.params, { type: 1, oid: 111, pid: 1906330939 });

  const empty = fakeClient({
    '/x/v2/dm/view': { subtitle: { list: [] } },
    '/x/player/v2': { subtitle: { subtitles: [{ id_str: '2', lan: 'zh-CN', lan_doc: '中文', subtitle_url: '//aisubtitle.hdslb.com/b.json' }] } },
  });
  const second = await video.listSubtitles(empty, info, 111);
  assert.equal(second.subtitles.length, 1);
  assert.equal(second.subtitles[0].isAi, false);

  const broken = fakeClient({
    '/x/v2/dm/view': () => {
      throw new Error('HTTP 502');
    },
    '/x/player/v2': { subtitle: {} },
  });
  const third = await video.listSubtitles(broken, info, 111, { includeWbi: true });
  assert.deepEqual(third.subtitles, []);
  assert.deepEqual(
    third.attempts.map((attempt) => `${attempt.label}:${attempt.ok}:${attempt.count}`),
    ['dm/view:false:0', 'player/v2:true:0'],
    '没有提供签名器时不会去调需要签名的接口',
  );
});

test('字幕下载：把接口给的字幕内容转换成带起止时间的片段', async () => {
  const client = fakeClient({
    fetchJson: () => ({ status: 200, json: { body: [{ from: 0.1, to: 2.8, content: '第一句' }, { from: 'x', to: 1, content: 42 }, null, { from: 3, to: 5, content: '  ' }] } }),
  });
  const cues = await video.downloadSubtitle(client, 'https://aisubtitle.hdslb.com/a.json');
  assert.deepEqual(cues, [
    { start: 0.1, end: 2.8, text: '第一句' },
    { start: 3, end: 5, text: '  ' },
  ]);

  const forbidden = fakeClient({ fetchJson: () => ({ status: 403, json: null }) });
  await assert.rejects(video.downloadSubtitle(forbidden, 'https://aisubtitle.hdslb.com/a.json'), /已过期/);
  const invalid = fakeClient({ fetchJson: () => ({ status: 200, json: { body: 'nope' } }) });
  await assert.rejects(video.downloadSubtitle(invalid, 'https://aisubtitle.hdslb.com/a.json'), /下载失败/);
});

test('音频流：按码率从低到高排列，主地址失败时自动换备用地址和更高码率', async () => {
  const info = video.normalizeVideo(viewData);
  const playurl = {
    dash: {
      audio: [
        { id: 30280, bandwidth: 200000, baseUrl: 'https://up.bilivideo.com/high.m4s', backupUrl: ['https://bk.bilivideo.com/high.m4s'] },
        { id: 30216, bandwidth: 50000, base_url: 'https://up.bilivideo.com/low.m4s', backup_url: ['https://bk.bilivideo.com/low.m4s'] },
        { id: 30232, bandwidth: 100000 },
      ],
    },
  };
  const client = fakeClient({ '/x/player/playurl': playurl });
  const streams = await video.listAudioStreams(client, info, 111);
  assert.deepEqual(
    streams.map((stream) => stream.quality),
    ['64K', '192K'],
  );
  assert.deepEqual(streams[0].urls, ['https://up.bilivideo.com/low.m4s', 'https://bk.bilivideo.com/low.m4s']);
  assert.deepEqual(client.calls[0].options.params, { cid: 111, qn: 80, fnval: 4048, fnver: 0, fourk: 1, bvid: 'BV1WU411U7Yb' });
  assert.equal(client.calls[0].options.headers.Referer, 'https://www.bilibili.com/video/BV1WU411U7Yb/');

  // 老视频没有 dash.audio 时，兜底返回 durl 单流媒体
  const legacyClient = fakeClient({
    '/x/player/playurl': { durl: [{ size: 1024, url: 'https://up.bilivideo.com/legacy.flv', backup_url: [] }] },
  });
  const legacyStreams = await video.listAudioStreams(legacyClient, info, 111);
  assert.equal(legacyStreams.length, 1);
  assert.equal(legacyStreams[0].urls[0], 'https://up.bilivideo.com/legacy.flv');

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bili-audio-'));
  try {
    const target = path.join(dir, 'audio.m4s');
    const failing = fakeClient({
      download: async (url, filePath) => {
        if (url.includes('up.')) throw new Error('HTTP 403');
        fs.writeFileSync(filePath, 'audio');
        return { filePath };
      },
    });
    await video.downloadAudio(failing, streams, target);
    assert.equal(fs.readFileSync(target, 'utf8'), 'audio');
    assert.deepEqual(
      failing.calls.map((call) => call.url),
      ['https://up.bilivideo.com/low.m4s', 'https://bk.bilivideo.com/low.m4s'],
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }

  const dead = fakeClient({ download: async () => {
    throw new Error('HTTP 403');
  } });
  await assert.rejects(video.downloadAudio(dead, streams, '/never/written.m4s'), /音频下载失败.*403/);
});

test('时长与文件名的展示', () => {
  assert.equal(video.formatDuration(319), '5 分 19 秒');
  assert.equal(video.formatDuration(120), '2 分钟');
  assert.equal(video.formatDuration(3672), '1 小时 1 分 12 秒');
  assert.equal(video.formatDuration(undefined), '0 秒');
});

test('充电专属与付费权限解析，以及试看截断流完整度校验', async () => {
  const chargeView = {
    ...viewData,
    bvid: 'BV1PCyZzNEbf',
    duration: 1575,
    pages: [{ page: 1, cid: 43886772814, part: '正片', duration: 1575 }],
    is_upower_exclusive: true,
    is_upower_play: false,
    is_upower_preview: true,
    rights: { ugc_pay: 0, arc_pay: 0, pay: 0, free_watch: 0 },
  };
  const info = video.normalizeVideo(chargeView);
  assert.equal(info.access.isUpowerExclusive, true);
  assert.equal(info.access.isUpowerPlay, false);
  assert.equal(info.access.requiresCharge, true);
  assert.equal(info.access.isRestricted, true);

  // 1. 复现真实充电试看响应：timelength 标为全片 1574s，但无 DASH 音轨且 durl 仅 300s
  const previewClient = fakeClient({
    '/x/player/playurl': {
      timelength: 1574166,
      durl: [{ length: 300133, size: 11416470, url: 'https://up.bilivideo.com/preview.mp4', backup_url: [] }],
    },
  });
  const previewRes = await video.inspectAudioStreams(previewClient, info, 43886772814, { pageDuration: 1575 });
  assert.equal(previewRes.streams.length, 1);
  assert.equal(previewRes.meta.isPreview, true);
  assert.equal(previewRes.meta.reason, 'charge_required');
  assert.equal(previewRes.meta.streamDurationSec, 300);
  assert.equal(previewRes.meta.expectedDurationSec, 1575);
  assert.match(video.formatPreviewWarning(previewRes.meta, { hasFullSubtitle: true, context: 'extract' }), /充电专属.*前 5 分钟.*完整 B 站字幕/);

  // 2. 显式 is_preview=1 同样识别为试看
  const explicitRes = video.parsePlayurlResult(
    {
      is_preview: 1,
      timelength: 300000,
      dash: { duration: 300, audio: [{ id: 30216, bandwidth: 50000, baseUrl: 'https://up.bilivideo.com/p.m4s' }] },
    },
    info,
    1575,
  );
  assert.equal(explicitRes.meta.isPreview, true);
  assert.equal(explicitRes.meta.reason, 'charge_required');

  // 3. 即使视频元数据是未登录时的旧快照（requiresCharge=true），只要实时 playurl 返回了完整 DASH 流，绝不误判为试看
  const unlockedRes = video.parsePlayurlResult(
    {
      timelength: 1575000,
      dash: {
        duration: 1575,
        audio: [{ id: 30280, bandwidth: 192000, baseUrl: 'https://up.bilivideo.com/full.m4s' }],
        flac: { audio: { id: 30251, bandwidth: 900000, baseUrl: 'https://up.bilivideo.com/flac.m4s' } },
      },
    },
    info,
    1575,
  );
  assert.equal(unlockedRes.meta.isPreview, false);
  assert.equal(unlockedRes.meta.reason, '');
  assert.deepEqual(
    unlockedRes.streams.map((s) => s.quality),
    ['192K', 'Hi-Res 无损'],
  );

  // 4. 短视频（< 60s）不会因微小封装时长误差被误判为试看
  const shortRes = video.parsePlayurlResult(
    { durl: [{ length: 28000, size: 1024, url: 'https://up.bilivideo.com/short.mp4' }] },
    { duration: 35 },
    35,
  );
  assert.equal(shortRes.meta.isPreview, false);
});
