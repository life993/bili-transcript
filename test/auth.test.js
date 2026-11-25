'use strict';

const test = require('node:test');
const assert = require('node:assert');

const auth = require('../electron/lib/auth');
const { CookieJar } = require('../electron/lib/cookieJar');
const { BiliError } = require('../electron/lib/client');
const { isAbortError, createAbortError } = require('../electron/lib/safeFetch');

const pollResp = (dataCode, message = '', extra = {}) => ({
  code: 0,
  message: 'OK',
  data: { url: '', refresh_token: '', timestamp: 0, code: dataCode, message, ...extra },
});
const WAITING = pollResp(86101, '未扫码');
const SCANNED = pollResp(86090, '二维码已扫码未确认');
const EXPIRED = pollResp(86038, '二维码已失效');
const SUCCESS = pollResp(0, '', {
  url: 'https://passport.bilibili.com/x/passport-login/web/crossDomain?DedeUserID=42&SESSDATA=abc&bili_jct=csrf123',
});

/**
 * 假的接口客户端。script 是轮询接口依次返回的结果（按位置取，不是循环使用）；
 * 每一项也可以是一个函数，用来推进假时钟或改变状态。
 * 脚本用完之后：指定了 fallback 就一直返回 fallback；没指定就直接报错，
 * 避免“一直没人扫码”的测试在空转中挂住。
 */
function makeAuthClient(script = [], { fallback = null } = {}) {
  const state = { generates: 0, polls: 0, navForced: 0, fetched: [], loggedIn: true, now: 1_000_000 };
  return {
    state,
    jar: new CookieJar(),
    reset() {
      state.navForced += 100;
    },
    async callApi(pathname, options) {
      assert.match(pathname, /qrcode\/generate$/);
      assert.equal(options.base, 'https://passport.bilibili.com');
      assert.ok(options.method === undefined || options.method === 'GET', '二维码接口只接受 GET');
      state.generates += 1;
      return {
        url: `https://passport.bilibili.com/h5-app/passport/login/scan?navhide=1&qrcode_key=key${state.generates}`,
        qrcode_key: `key${state.generates}`,
      };
    },
    async callApiRaw(pathname, options) {
      assert.match(pathname, /qrcode\/poll$/);
      assert.equal(options.base, 'https://passport.bilibili.com');
      assert.equal(options.params.qrcode_key, `key${state.generates}`, '轮询用的是当前这张二维码的 key');
      const entry = script[state.polls] !== undefined ? script[state.polls] : fallback;
      state.polls += 1;
      assert.ok(entry !== null, `轮询脚本已用完（第 ${state.polls} 次轮询）。如果这次测试需要一直等待扫码，请传入 fallback`);
      return typeof entry === 'function' ? entry(state) : entry;
    },
    async fetchJson(url) {
      state.fetched.push(url);
      return { status: 200, json: { code: 0 } };
    },
    async getUserInfo({ force }) {
      if (force) state.navForced += 1;
      return state.loggedIn ? { isLogin: true, uname: '测试用户', face: '', mid: 42 } : { isLogin: false, uname: '', face: '', mid: 0 };
    },
  };
}

const fast = { sleep: async () => {}, pollIntervalMs: 0 };

test('扫码登录：等待 → 已扫码 → 确认，最后读取用户信息', async () => {
  const client = makeAuthClient([WAITING, SCANNED, SUCCESS]);
  const qrs = [];
  const statuses = [];
  const user = await auth.qrLogin(client, {
    ...fast,
    onQr: (qr) => qrs.push(qr),
    onStatus: (status) => statuses.push(status.state),
  });
  assert.equal(user.uname, '测试用户');
  assert.deepEqual(statuses, ['waiting', 'scanned', 'success']);
  assert.equal(qrs.length, 1);
  assert.match(qrs[0].url, /qrcode_key=key1$/);
  assert.ok(qrs[0].imageDataUrl.startsWith('data:image/png;base64,'), '二维码渲染成图片');
  assert.ok(qrs[0].expiresAt > client.state.now);
  assert.deepEqual(client.state.fetched, [SUCCESS.data.url], '会访问官方给的跨域跳转地址');
  assert.equal(client.jar.get('SESSDATA', 'bilibili.com').value, 'abc', '应补种或保留登录态 Cookie');
  assert.equal(client.state.navForced, 1, '登录后强制刷新用户信息');
});

test('扫码登录：二维码过期后自动重新生成', async () => {
  const client = makeAuthClient([EXPIRED, SUCCESS]);
  const qrs = [];
  const user = await auth.qrLogin(client, { ...fast, onQr: (qr) => qrs.push(qr) });
  assert.equal(user.mid, 42);
  assert.equal(qrs.length, 2);
  assert.equal(client.state.generates, 2);
});

test('扫码登录：一直没有扫码，超过有效期也会重新生成', async () => {
  const script = [
    (state) => {
      state.now += auth.QR_TTL_MS + 1;
      return WAITING;
    },
    SUCCESS,
  ];
  const client = makeAuthClient(script);
  const user = await auth.qrLogin(client, { ...fast, now: () => client.state.now });
  assert.equal(user.uname, '测试用户');
  assert.equal(client.state.generates, 2);
});

test('扫码登录：连续过期太多次就放弃，并提示刷新二维码', async () => {
  const client = makeAuthClient([EXPIRED, EXPIRED, EXPIRED, EXPIRED]);
  const statuses = [];
  await assert.rejects(
    auth.qrLogin(client, { ...fast, onStatus: (status) => statuses.push(status.state) }),
    (err) => err instanceof BiliError && err.code === 86038 && /二维码已过期/.test(err.userMessage),
  );
  assert.equal(client.state.generates, 4);
  assert.equal(statuses.at(-1), 'expired');
});

test('扫码登录：用户取消、登录未生效、接口异常都会中断', async () => {
  const controller = new AbortController();
  const cancelled = makeAuthClient([], { fallback: WAITING });
  await assert.rejects(
    auth.qrLogin(cancelled, {
      sleep: async () => {
        controller.abort();
        throw createAbortError();
      },
      signal: controller.signal,
    }),
    isAbortError,
  );
  assert.equal(cancelled.state.navForced, 0);

  const ineffective = makeAuthClient([SUCCESS]);
  ineffective.state.loggedIn = false;
  await assert.rejects(
    auth.qrLogin(ineffective, fast),
    (err) => err instanceof BiliError && err.code === -101 && /登录状态没有生效/.test(err.userMessage),
  );

  const blocked = makeAuthClient([{ code: -412, message: '请求被拦截' }]);
  await assert.rejects(
    auth.qrLogin(blocked, fast),
    (err) => err instanceof BiliError && /请求被 B 站拦截/.test(err.userMessage),
  );

  const broken = { callApi: async () => ({}) };
  await assert.rejects(auth.qrLogin(broken, fast), (err) => err instanceof BiliError && /没有返回登录二维码/.test(err.userMessage));
});

test('退出登录：清空本地保存的登录凭证', () => {
  const client = makeAuthClient();
  client.jar.set('SESSDATA', 'abc', { domain: '.bilibili.com' });
  client.jar.set('buvid3', 'keep-me', { domain: '.bilibili.com' });
  auth.logout(client);
  assert.equal(client.jar.cookies.length, 0);
  assert.equal(client.state.navForced, 100);
});
