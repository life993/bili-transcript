'use strict';

const test = require('node:test');
const assert = require('node:assert');

const xhs = require('../electron/lib/providers/xiaohongshu');

test('小红书链接解析：支持 App 分享口令、xhslink.com / xhslink.cn 短链并完整保留 xsec_token', () => {
  assert.equal(xhs.isXiaohongshuInput('http://xhslink.com/a/abc123'), true);
  assert.equal(xhs.isXiaohongshuInput('https://xhslink.cn/o/2rbZ4koEkXI'), true);
  assert.equal(xhs.isXiaohongshuInput('https://www.douyin.com/video/123'), false);

  assert.deepEqual(xhs.parseXiaohongshuInput('98 分享笔记 http://xhslink.com/o/AbC123 复制打开'), {
    kind: 'short',
    shortUrl: 'http://xhslink.com/o/AbC123',
  });
  assert.deepEqual(
    xhs.parseXiaohongshuInput('北大才女李雪琴存钱攻略，她也太会赚💰了吧！ https://xhslink.cn/o/2rbZ4koEkXI 先复制文字，再进【小红书】看看'),
    {
      kind: 'short',
      shortUrl: 'https://xhslink.cn/o/2rbZ4koEkXI',
    },
  );

  const full = xhs.parseXiaohongshuInput(
    '看这个：https://www.xiaohongshu.com/explore/65a1b2c3d4e5f6a7b8c9d0e1?xsec_token=AB12_xyz&xsec_source=pc_feed。',
  );
  assert.deepEqual(full, {
    kind: 'note',
    noteId: '65a1b2c3d4e5f6a7b8c9d0e1',
    url: 'https://www.xiaohongshu.com/explore/65a1b2c3d4e5f6a7b8c9d0e1?xsec_token=AB12_xyz&xsec_source=pc_feed',
  });
  assert.equal(xhs.parseXiaohongshuInput('无效文本'), null);
});

test('小红书 HTML 解析：兼容 undefined 字面量、按低码率优先排序并支持纯图文笔记', () => {
  const noteId = '65a1b2c3d4e5f6a7b8c9d0e1';
  const videoHtml = `<script>window.__INITIAL_STATE__={"note":{"noteDetailMap":{"${noteId}":{"extra":undefined,"arr":[undefined,1],"note":{"noteId":"${noteId}","type":"video","title":"小红书测试视频","desc":"简介说明","user":{"nickname":"小红薯"},"imageList":[{"urlDefault":"http://sns-img.xhscdn.com/cover.jpg"}],"video":{"capa":{"duration":62},"consumer":{"originVideoKey":"spectrum/origin.mp4"},"media":{"stream":{"h264":[{"videoBitrate":2000,"masterUrl":"http://sns-video.xhscdn.com/high.mp4"},{"videoBitrate":600,"masterUrl":"https://sns-video.xhscdn.com/low.mp4","backupUrls":["//sns-video.xhscdn.com/low-bak.mp4"]}]}}}}}}}}; </script>`;

  const videoMeta = xhs.parseXhsNoteFromHtml(videoHtml, noteId);
  assert.ok(videoMeta);
  assert.equal(videoMeta.title, '小红书测试视频');
  assert.equal(videoMeta.author, '小红薯');
  assert.equal(videoMeta.isVideo, true);
  assert.equal(videoMeta.duration, 62);
  assert.equal(videoMeta.pic, 'https://sns-img.xhscdn.com/cover.jpg');
  // 低码率 600 排在 2000 前面，末尾附带 originVideoKey 兜底地址
  assert.deepEqual(videoMeta.videoUrls, [
    'https://sns-video.xhscdn.com/low.mp4',
    'https://sns-video.xhscdn.com/low-bak.mp4',
    'https://sns-video.xhscdn.com/high.mp4',
    'https://sns-video-bd.xhscdn.com/spectrum/origin.mp4',
  ]);

  // 纯图文笔记
  const textHtml = `<script>window.__INITIAL_STATE__={"note":{"noteDetailMap":{"${noteId}":{"note":{"noteId":"${noteId}","type":"normal","title":"","desc":"第一行作为标题\\n\\n这里是小红书纯图文正文内容。","user":{"nickname":"图文博主"},"imageList":[]}}}}};</script>`;
  const textMeta = xhs.parseXhsNoteFromHtml(textHtml, noteId);
  assert.ok(textMeta);
  assert.equal(textMeta.isVideo, false);
  assert.equal(textMeta.title, '第一行作为标题');
  assert.match(textMeta.desc, /纯图文正文内容/);
  assert.deepEqual(textMeta.videoUrls, []);
});

test('小红书短链展开与抓取：保留 xsec_token 且登录缺失时报错或走兜底', async () => {
  const target = 'https://www.xiaohongshu.com/explore/65a1b2c3d4e5f6a7b8c9d0e1?xsec_token=KEEP_ME';
  const resolved = await xhs.resolveXhsShortUrl('http://xhslink.com/a/test', {
    fetchImpl: async () => ({ status: 302, location: target }),
  });
  assert.equal(resolved, target);

  // 未登录且无兜底时抛出 XHS_AUTH_REQUIRED
  await assert.rejects(
    xhs.fetchXhsNote(target, {
      fetchImpl: async () => ({ ok: true, text: () => '<html>请先登录</html>' }),
    }),
    (err) => err.code === 'XHS_AUTH_REQUIRED',
  );

  // 有兜底嗅探时成功
  const sniffed = await xhs.fetchXhsNote(target, {
    fetchImpl: async () => ({ ok: true, text: () => '<html>need login</html>' }),
    fallbackSniff: async (platform, url) => {
      assert.equal(platform, 'xiaohongshu');
      assert.equal(url, target);
      return { title: '嗅探视频', author: '作者', mediaUrls: ['https://sns-video.xhscdn.com/a.mp4'], duration: 15 };
    },
  });
  assert.equal(sniffed.isVideo, true);
  assert.equal(sniffed.title, '嗅探视频');
});
