'use strict';

const test = require('node:test');
const assert = require('node:assert');

const douyin = require('../electron/lib/providers/douyin');
const { detectPlatform } = require('../electron/lib/providers');

test('平台识别：准确区分抖音、小红书与 B 站', () => {
  assert.equal(detectPlatform('8.92 复制打开抖音 https://v.douyin.com/iR3abcDe/ 看看'), 'douyin');
  assert.equal(detectPlatform('https://www.douyin.com/video/7351234567890123456'), 'douyin');
  assert.equal(detectPlatform('小红书分享 http://xhslink.com/a/12345 复制打开'), 'xiaohongshu');
  assert.equal(detectPlatform('北大才女存钱攻略 https://xhslink.cn/o/2rbZ4koEkXI 看看'), 'xiaohongshu');
  assert.equal(detectPlatform('https://www.xiaohongshu.com/explore/65a1b2c3d4e5f6a7b8c9d0e1?xsec_token=abc'), 'xiaohongshu');
  assert.equal(detectPlatform('BV1WU411U7Yb'), 'bilibili');
  assert.equal(detectPlatform('https://b23.tv/abc123'), 'bilibili');
});

test('抖音链接解析：支持 App 分享口令、短链、video 链接与 modal_id', () => {
  assert.equal(douyin.isDouyinInput('https://v.douyin.com/abc_123/'), true);
  assert.equal(douyin.isDouyinInput('https://www.bilibili.com/video/BV1WU411U7Yb'), false);

  assert.deepEqual(douyin.parseDouyinInput('3.58 复制打开抖音，看看【测试】 https://v.douyin.com/iR3abcDe/'), {
    kind: 'short',
    shortUrl: 'https://v.douyin.com/iR3abcDe/',
  });
  assert.deepEqual(douyin.parseDouyinInput('https://www.douyin.com/video/7351234567890123456?from=web'), {
    kind: 'id',
    awemeId: '7351234567890123456',
    originalUrl: 'https://www.douyin.com/video/7351234567890123456',
  });
  assert.deepEqual(douyin.parseDouyinInput('https://www.douyin.com/discover?modal_id=7359876543210987654'), {
    kind: 'id',
    awemeId: '7359876543210987654',
    originalUrl: 'https://www.douyin.com/video/7359876543210987654',
  });
  assert.equal(douyin.parseDouyinInput('完全无关的文本'), null);
});

test('抖音播放地址标准化：playwm 转 play 并升级 HTTPS', () => {
  assert.equal(
    douyin.normalizePlayUrl('http://aweme.snssdk.com/aweme/v1/playwm/?video_id=abc'),
    'https://aweme.snssdk.com/aweme/v1/play/?video_id=abc',
  );
  assert.equal(
    douyin.normalizePlayUrl('//v26-web.douyinvod.com/abc/playwm/video.mp4'),
    'https://v26-web.douyinvod.com/abc/play/video.mp4',
  );
  assert.equal(douyin.normalizePlayUrl(''), '');
});

test('抖音分享页 HTML 解析：提取 _ROUTER_DATA 视频信息与去重无水印流', () => {
  const routerObj = {
    loaderData: {
      'video_(id)/page': {
        videoInfoRes: {
          item_list: [
            {
              aweme_id: '7351234567890123456',
              desc: '测试一条抖音视频  带多空格',
              duration: 45200,
              author: { nickname: '抖音创作者' },
              video: {
                cover: { url_list: ['http://p3-sign.douyinpic.com/cover.jpg'] },
                play_addr: {
                  url_list: [
                    'http://aweme.snssdk.com/aweme/v1/playwm/?video_id=v1',
                    'https://aweme.snssdk.com/aweme/v1/play/?video_id=v1',
                  ],
                },
                bit_rate: [
                  { play_addr: { url_list: ['https://v26.douyinvod.com/stream2.mp4'] } },
                ],
              },
            },
          ],
        },
      },
    },
  };
  const html = `<html><script>window._ROUTER_DATA = ${JSON.stringify(routerObj)};</script></html>`;
  const meta = douyin.parseRouterDataFromHtml(html);
  assert.ok(meta);
  assert.equal(meta.awemeId, '7351234567890123456');
  assert.equal(meta.title, '测试一条抖音视频 带多空格');
  assert.equal(meta.author, '抖音创作者');
  assert.equal(meta.duration, 45);
  assert.equal(meta.pic, 'https://p3-sign.douyinpic.com/cover.jpg');
  assert.deepEqual(meta.videoUrls, [
    'https://aweme.snssdk.com/aweme/v1/play/?video_id=v1',
    'https://v26.douyinvod.com/stream2.mp4',
  ]);
  assert.equal(meta.isImageNote, false);

  // 图文相册作品
  const imgHtml = `<script>window._ROUTER_DATA = ${JSON.stringify({
    loaderData: {
      page: {
        videoInfoRes: {
          item_list: [{ aweme_id: '7350000000000000001', desc: '相册作品', images: [{ uri: 'img1' }] }],
        },
      },
    },
  })};</script>`;
  const imgMeta = douyin.parseRouterDataFromHtml(imgHtml);
  assert.equal(imgMeta.isImageNote, true);
  assert.deepEqual(imgMeta.videoUrls, []);

  assert.equal(douyin.parseRouterDataFromHtml('<html>no data</html>'), null);
});

test('抖音短链展开与完整抓取（含直连与兜底嗅探）', async () => {
  const hops = {
    'https://v.douyin.com/hop1/': { status: 302, location: 'https://www.iesdouyin.com/share/video/7351111222233334444/?region=CN' },
  };
  const awemeId = await douyin.resolveDouyinShortUrl('https://v.douyin.com/hop1/', {
    fetchImpl: async (url) => hops[url] || { status: 404, location: null },
  });
  assert.equal(awemeId, '7351111222233334444');

  // 直连失败但 fallbackSniff 返回合法流时成功
  const sniffedMeta = await douyin.fetchDouyinVideo('https://www.douyin.com/video/7351111222233334444', {
    fetchImpl: async () => ({ ok: true, text: () => '<html>需要校验</html>' }),
    fallbackSniff: async (platform, targetUrl) => {
      assert.equal(platform, 'douyin');
      assert.equal(targetUrl, 'https://www.douyin.com/video/7351111222233334444');
      return {
        title: '兜底标题',
        author: '兜底作者',
        mediaUrls: ['https://v26.douyinvod.com/sniffed.mp4'],
        duration: 30,
      };
    },
  });
  assert.equal(sniffedMeta.title, '兜底标题');
  assert.deepEqual(sniffedMeta.videoUrls, ['https://v26.douyinvod.com/sniffed.mp4']);

  // 无流且无兜底时抛出 DOUYIN_AUTH_REQUIRED
  await assert.rejects(
    douyin.fetchDouyinVideo('https://www.douyin.com/video/7351111222233334444', {
      fetchImpl: async () => ({ ok: true, text: () => '<html>captcha</html>' }),
    }),
    (err) => err.code === 'DOUYIN_AUTH_REQUIRED',
  );
});
