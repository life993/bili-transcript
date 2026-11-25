'use strict';

const test = require('node:test');
const assert = require('node:assert');

const ps = require('../electron/lib/platformSession');
const { CookieJar } = require('../electron/lib/cookieJar');
const { createTransportLayer } = require('../electron/lib/safeFetch');
const { createFakeTransport } = require('./helpers/fakeTransport');

test('抖音登录态判定：排除访客 passport_csrf_token 与过期 Cookie，仅认正式登录凭证', () => {
  const now = 2000000000;
  // 访客态打开首页即会下发 passport_csrf_token / ttwid / odin_tt，绝不能误判为已登录
  const guest = ps.evaluatePlatformCookies(
    'douyin',
    [
      { name: 'passport_csrf_token', value: '3834dedac57e00', domain: '.douyin.com' },
      { name: 'ttwid', value: '1%7Cabc', domain: '.douyin.com' },
      { name: 'odin_tt', value: '0822a192', domain: '.douyin.com' },
    ],
    null,
    now,
  );
  assert.equal(guest.loggedIn, false);

  // 已过期的 sessionid 也应判为未登录
  const expired = ps.evaluatePlatformCookies(
    'douyin',
    [{ name: 'sessionid', value: 'deadbeef', domain: '.douyin.com', expirationDate: now - 10 }],
    null,
    now,
  );
  assert.equal(expired.loggedIn, false);

  // 有效 sessionid 判为已登录，并能回显匹配指纹的昵称
  const tokenHash = ps.hashToken('valid_session_xyz');
  const logged = ps.evaluatePlatformCookies(
    'douyin',
    [{ name: 'sessionid', value: 'valid_session_xyz', domain: '.douyin.com', expirationDate: now + 3600 }],
    { nickname: '抖音测试用户', tokenHash },
    now,
  );
  assert.equal(logged.loggedIn, true);
  assert.equal(logged.nickname, '抖音测试用户');
});

test('小红书登录态判定：排除 0300 游客态 web_session，准确识别 0400 / id_token / 已核验指纹', () => {
  const now = 2000000000;
  // 未登录打开首页即会下发 0300 开头的游客 web_session 与 a1，绝不能误判已登录
  const guest = ps.evaluatePlatformCookies(
    'xiaohongshu',
    [
      { name: 'a1', value: '1a20c5b1', domain: '.xiaohongshu.com' },
      { name: 'web_session', value: '030037ac36613b999', domain: '.xiaohongshu.com' },
    ],
    null,
    now,
  );
  assert.equal(guest.loggedIn, false);

  // 正式用户登录后签发 0400 开头 web_session
  const user0400 = ps.evaluatePlatformCookies(
    'xiaohongshu',
    [{ name: 'web_session', value: '040069b2f11a999', domain: '.xiaohongshu.com' }],
    { nickname: '小红薯作者' },
    now,
  );
  assert.equal(user0400.loggedIn, true);
  assert.equal(user0400.nickname, '小红薯作者');

  // 或者存在 id_token 强登录态
  const withIdToken = ps.evaluatePlatformCookies(
    'xiaohongshu',
    [
      { name: 'web_session', value: '030037ac36613b999', domain: '.xiaohongshu.com' },
      { name: 'id_token', value: 'jwt-token-xxx', domain: '.xiaohongshu.com' },
    ],
    null,
    now,
  );
  assert.equal(withIdToken.loggedIn, true);

  // 或者窗口内 __INITIAL_STATE__ 实测确认过的会话指纹
  const verifiedHash = ps.hashToken('0300_special_verified');
  const byFingerprint = ps.evaluatePlatformCookies(
    'xiaohongshu',
    [{ name: 'web_session', value: '0300_special_verified', domain: '.xiaohongshu.com' }],
    { verifiedLoggedIn: true, tokenHash: verifiedHash, nickname: '已认证小红薯' },
    now,
  );
  assert.equal(byFingerprint.loggedIn, true);
  assert.equal(byFingerprint.nickname, '已认证小红薯');
});

test('平台 CookieJar 配合 safeFetch：真正发出同平台 Cookie 且绝不泄漏到其他域名', async () => {
  const transport = createFakeTransport(() => ({ status: 200, body: 'ok' }));
  const layer = createTransportLayer(transport);
  const jar = new CookieJar();
  jar.set('web_session', '040069test', { domain: '.xiaohongshu.com' });

  await layer.safeFetch('https://www.xiaohongshu.com/explore/65a1b2c3d4e5f6a7b8c9d0e1', { cookieJar: jar });
  assert.equal(transport.calls[0].headers.cookie, 'web_session=040069test');

  // 请求其他域名（如 CDN）时不会泄漏小红书登录态 Cookie
  await layer.safeFetch('https://sns-video-bd.xhscdn.com/video.mp4', { cookieJar: jar });
  assert.equal(transport.calls[1].headers.cookie, undefined);
});
