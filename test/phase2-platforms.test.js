'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const providers = require('../electron/lib/providers');
const video = require('../electron/lib/video');
const safeFetch = require('../electron/lib/safeFetch');
const platformSession = require('../electron/lib/platformSession');

test('多平台自动识别：精准区分 B 站、抖音、小红书、快手与微信', () => {
  assert.equal(providers.detectPlatform('https://v.kuaishou.com/abcXYZ'), 'kuaishou');
  assert.equal(providers.detectPlatform('https://www.kuaishou.com/short-video/3x8a9b0c'), 'kuaishou');
  assert.equal(providers.detectPlatform('https://mp.weixin.qq.com/s/aBcDeFg123'), 'weixin');
  assert.equal(providers.detectPlatform('https://weixin.qq.com/sph/AopWExNkc4'), 'weixin');
  assert.equal(providers.detectPlatform('https://channels.weixin.qq.com/finder-preview/pages/sph?id=AopWExNkc4'), 'weixin');
  assert.equal(providers.detectPlatform('https://channels.weixin.qq.com/platform/post/list'), 'weixin');
  assert.equal(providers.detectPlatform('https://www.bilibili.com/list/ml123456'), 'bilibili');
});

test('快手解析：短链展开、APOLLO_STATE 无水印多码率提取与白名单放行', async () => {
  assert.deepEqual(providers.kuaishou.parseKuaishouInput('快手分享 https://v.kuaishou.com/k12345 复制打开'), {
    kind: 'short',
    shortUrl: 'https://v.kuaishou.com/k12345',
  });
  assert.equal(safeFetch.isAllowedHost('v.kuaishou.com'), true);
  assert.equal(safeFetch.isAllowedHost('txmov2.a.kwimgs.com'), true);
  assert.equal(safeFetch.isAllowedHost('v23-3.kwaicdn.com'), true);
  assert.equal(safeFetch.isAllowedHost('v1.kwaicdn.com'), true);

  const html = `<script>window.__APOLLO_STATE__=${JSON.stringify({
    defaultClient: {
      'VisionVideoDetailAuthor:u1': { id: 'u1', name: '快手创作者' },
      'VisionVideoDetailPhoto:3xTestPhoto': {
        id: '3xTestPhoto',
        caption: '快手无水印原片测试',
        duration: 28000,
        coverUrl: 'https://p1.a.yximgs.com/cover.jpg',
        photoUrl: 'https://txmov2.a.kwimgs.com/default.mp4',
        manifest: {
          adaptationSet: [
            {
              representation: [
                { width: 720, height: 1280, avgBitrate: 900000, qualityLabel: '720P', codec: 'avc', url: 'https://txmov2.a.kwimgs.com/720.mp4' },
                { width: 1080, height: 1920, avgBitrate: 2400000, qualityLabel: '1080P', codec: 'avc', url: 'https://txmov2.a.kwimgs.com/1080.mp4' },
              ],
            },
          ],
        },
      },
    },
  })};(function(){})();</script>`;

  const meta = providers.kuaishou.parseKuaishouHtml(html, '3xTestPhoto');
  assert.equal(meta.title, '快手无水印原片测试');
  assert.equal(meta.author, '快手创作者');
  assert.equal(meta.duration, 28);
  assert.equal(meta.videoQualities[0].quality, '1080P');
  assert.equal(meta.videoQualities[0].urls[0], 'https://txmov2.a.kwimgs.com/1080.mp4');
  assert.equal(meta.videoUrls[0], 'https://txmov2.a.kwimgs.com/720.mp4', '转写应优先低码率');

  // 快手 H5 分享页 window.INIT_STATE 解析（含 kwaicdn.com 多码率与 kbps 码率换算）
  const h5Html = `<script>window.INIT_STATE = ${JSON.stringify({
    'photo-key': {
      photo: {
        photoId: '3xjfh7kc5mzbmbg',
        caption: '当你在印钞厂上班时',
        userName: '一条泡泡鱼',
        duration: 28833,
        coverUrls: [{ url: 'https://p23.a.yximgs.com/cover.jpg' }],
        mainMvUrls: [{ url: 'https://txmov2.a.kwimgs.com/mv.mp4' }],
        manifest: {
          adaptationSet: [
            {
              representation: [
                { width: 1280, height: 720, avgBitrate: 1099, qualityLabel: '高清', url: 'https://v23-3.kwaicdn.com/hd.mp4' },
                { width: 1280, height: 720, avgBitrate: 651, qualityLabel: '标清', url: 'https://v23-3.kwaicdn.com/sd.mp4' },
              ],
            },
          ],
        },
      },
    },
  })};</script>`;
  const h5Meta = providers.kuaishou.parseKuaishouH5Html(h5Html, '3xjfh7kc5mzbmbg');
  assert.equal(h5Meta.title, '当你在印钞厂上班时');
  assert.equal(h5Meta.author, '一条泡泡鱼');
  assert.equal(h5Meta.duration, 29);
  assert.equal(h5Meta.videoQualities[0].urls[0], 'https://v23-3.kwaicdn.com/hd.mp4');
  assert.ok(h5Meta.videoQualities[0].estimatedBytes > 3000000, 'kbps 码率应换算为 bps 计算预估文件体积');
  assert.equal(h5Meta.videoUrls[0], 'https://v23-3.kwaicdn.com/sd.mp4', '转写应优先低码率');
});

test('微信生态合规解析：公众号文章正文/内嵌音频/高清配图提取与创作者助手未登录提示', async () => {
  assert.equal(safeFetch.isAllowedHost('mp.weixin.qq.com'), true);
  assert.equal(safeFetch.isAllowedHost('weixin.qq.com'), true);
  assert.equal(safeFetch.isAllowedHost('res.wx.qq.com'), true);
  assert.equal(safeFetch.isAllowedHost('channels.weixin.qq.com'), true);
  assert.equal(safeFetch.isAllowedHost('finder.video.qq.com'), true);

  assert.deepEqual(providers.weixin.parseWeixinInput('视频号分享 https://weixin.qq.com/sph/AopWExNkc4 看看'), {
    kind: 'sph',
    shortId: 'AopWExNkc4',
    url: 'https://weixin.qq.com/sph/AopWExNkc4',
  });
  assert.deepEqual(providers.weixin.parseWeixinInput('https://channels.weixin.qq.com/finder-preview/pages/sph?id=AopWExNkc4'), {
    kind: 'sph',
    shortId: 'AopWExNkc4',
    url: 'https://weixin.qq.com/sph/AopWExNkc4',
  });

  // 视频号官方公开预览接口：无网页视频流时，allowMetadataOnly 返回真实元信息与高清封面，提取模式抛出带作品信息的精准提示
  const sphApiJson = {
    data: {
      authorInfo: { nickname: '聊科技的老K' },
      feedInfo: {
        description: '主业失速，AI重投入？\n第二行补充说明',
        coverUrl: 'https://finder.video.qq.com/251/20304/stodownload?id=1',
        picInfo: [],
      },
    },
    errCode: 0,
  };
  const mockSphFetch = async () => ({ ok: true, status: 201, json: () => sphApiJson });
  const metaOnly = await providers.weixin.fetchWeixinContent('https://weixin.qq.com/sph/AopWExNkc4', {
    fetchImpl: mockSphFetch,
    allowMetadataOnly: true,
  });
  assert.equal(metaOnly.title, '主业失速，AI重投入？');
  assert.equal(metaOnly.author, '聊科技的老K');
  assert.equal(metaOnly.imageUrls[0], 'https://finder.video.qq.com/251/20304/stodownload?id=1');
  assert.match(metaOnly.mediaNotice, /高清封面/);

  await assert.rejects(
    () => providers.weixin.fetchWeixinContent('https://weixin.qq.com/sph/AopWExNkc4', { fetchImpl: mockSphFetch }),
    (err) => err && err.code === 'WEIXIN_SPH_WEB_RESTRICTED' && /主业失速/.test(err.message) && /聊科技的老K/.test(err.message),
  );

  const html = `
    <html>
      <head>
        <meta property="og:title" content="深入浅出架构设计" />
        <meta property="og:image" content="https://mmbiz.qpic.cn/cover.jpg" />
      </head>
      <body>
        <script>var nickname = "技术周刊";</script>
        <div id="js_content">
          <p>第一段正文内容 &amp; 架构原则。</p>
          <p>第二段正文内容，保持清晰分段。</p>
          <mpvoice voice_encode_fileid="MzI5OTk_voice_1"></mpvoice>
          <img data-src="https://mmbiz.qpic.cn/img1.jpg" />
        </div>
        <script>console.log('end');</script>
      </body>
    </html>
  `;
  const meta = providers.weixin.parseWeixinArticleHtml(html, 'https://mp.weixin.qq.com/s/test123');
  assert.equal(meta.title, '深入浅出架构设计');
  assert.equal(meta.author, '技术周刊');
  assert.equal(meta.paragraphs.length, 2);
  assert.equal(meta.paragraphs[0], '第一段正文内容 & 架构原则。');
  assert.equal(meta.audioUrls[0], 'https://res.wx.qq.com/voice/getvoice?mediaid=MzI5OTk_voice_1');
  assert.deepEqual(meta.imageUrls, ['https://mmbiz.qpic.cn/img1.jpg']);

  await assert.rejects(
    () => providers.weixin.fetchWeixinContent('https://channels.weixin.qq.com/platform/post/list'),
    (err) => err && err.code === 'WEIXIN_AUTH_REQUIRED',
  );
});

test('B 站收藏夹 / UP 主合集 / 稍后再看解析与分页拉取', async () => {
  assert.deepEqual(video.parseInput('https://www.bilibili.com/list/ml123456789'), {
    kind: 'collection',
    collectionType: 'fav',
    mediaId: 123456789,
  });
  assert.deepEqual(video.parseInput('https://space.bilibili.com/42/lists/9988?type=season'), {
    kind: 'collection',
    collectionType: 'season',
    mid: 42,
    seasonId: 9988,
  });
  assert.deepEqual(video.parseInput('https://www.bilibili.com/list/watchlater'), {
    kind: 'collection',
    collectionType: 'watchlater',
  });
  // 带 bvid 的收藏夹单视频仍优先单视频解析
  assert.equal(video.parseInput('https://www.bilibili.com/list/ml123456?bvid=BV1WU411U7Yb').kind, 'bvid');

  const mockClient = {
    callApi: async (apiPath) => {
      if (apiPath === '/x/v3/fav/resource/list') {
        return {
          info: { title: '精选干货收藏夹', upper: { name: '收藏家' } },
          has_more: false,
          medias: [
            { bvid: 'BV1aaa111111', title: '视频一', duration: 120, upper: { name: 'UP1' } },
            { bvid: 'BV1bbb222222', title: '视频二', duration: 240, upper: { name: 'UP2' } },
          ],
        };
      }
      if (apiPath === '/x/v2/history/toview') {
        return { list: [{ bvid: 'BV1ccc333333', title: '稍后再看测试', duration: 90, owner: { name: 'UP3' } }] };
      }
      return null;
    },
  };
  const fav = await video.fetchCollection(mockClient, { kind: 'collection', collectionType: 'fav', mediaId: 123 });
  assert.equal(fav.title, '精选干货收藏夹');
  assert.equal(fav.count, 2);
  assert.equal(fav.items[1].bvid, 'BV1bbb222222');

  const wl = await video.fetchCollection(mockClient, { kind: 'collection', collectionType: 'watchlater' });
  assert.equal(wl.count, 1);
  assert.equal(wl.items[0].bvid, 'BV1ccc333333');
});

test('新平台隔离会话严格校验：排除访客 Cookie 误判', () => {
  assert.equal(platformSession.evaluatePlatformCookies('kuaishou', [{ name: 'did', value: 'guest' }]).loggedIn, false);
  assert.equal(platformSession.evaluatePlatformCookies('kuaishou', [{ name: 'kuaishou.server.web_st', value: 'tok1' }]).loggedIn, true);
  assert.equal(platformSession.evaluatePlatformCookies('weixin', [{ name: 'random', value: '1' }]).loggedIn, false);
  assert.equal(platformSession.evaluatePlatformCookies('weixin', [{ name: 'finder_username', value: 'v2_xxx' }]).loggedIn, true);
});
