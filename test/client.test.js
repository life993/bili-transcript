'use strict';

const test = require('node:test');
const assert = require('node:assert');

const { createClient, BiliError, describeBiliError } = require('../electron/lib/client');
const { CookieJar } = require('../electron/lib/cookieJar');
const { createTransportLayer } = require('../electron/lib/safeFetch');
const { createFakeTransport, createFakeClock } = require('./helpers/fakeTransport');

const json = (payload, headers = {}) => ({ status: 200, headers, body: JSON.stringify(payload) });
const ok = (data) => json({ code: 0, message: '0', data });

function makeClient(routes, extra = {}) {
  const transport = createFakeTransport(routes);
  const layer = createTransportLayer(transport);
  const clock = createFakeClock();
  const jar = new CookieJar();
  const client = createClient({ jar, fetchImpl: layer.safeFetch, downloadImpl: layer.safeDownload, now: clock.now, sleep: clock.sleep, ...extra });
  return { transport, clock, jar, client };
}

test('接口客户端：发往 B 站接口的请求自动带 Referer、Cookie 和 buvid', async () => {
  const { transport, jar, client } = makeClient((url) => {
    if (url.includes('/x/frontend/finger/spi')) return ok({ b_3: 'buvid-3', b_4: 'buvid-4' });
    if (url.includes('/x/web-interface/view')) return ok({ bvid: 'BV1WU411U7Yb' });
    return json({ code: -404, message: '啥都没有' });
  });
  const data = await client.callApi('/x/web-interface/view', { params: { bvid: 'BV1WU411U7Yb' } });
  assert.deepEqual(data, { bvid: 'BV1WU411U7Yb' });

  assert.deepEqual(
    transport.calls.map((call) => new URL(call.url).pathname),
    ['/x/frontend/finger/spi', '/x/web-interface/view'],
    '首次调用会先预热取 buvid',
  );
  const view = transport.calls[1];
  assert.equal(view.headers.referer, 'https://www.bilibili.com/');
  assert.match(view.url, /bvid=BV1WU411U7Yb$/);
  assert.match(view.headers.cookie, /buvid3=buvid-3; buvid4=buvid-4/);
  assert.equal(jar.get('buvid3', 'bilibili.com').value, 'buvid-3');

  await client.callApi('/x/web-interface/view', { params: { bvid: 'BV1WU411U7Yb' } });
  assert.equal(transport.calls.length, 3, '预热只做一次');
});

test('接口客户端：请求之间保持最小间隔，防止触发风控', async () => {
  const { transport, clock, client } = makeClient(() => ok({}));
  await Promise.all([client.callApi('/a'), client.callApi('/b'), client.callApi('/c')]);
  // 三个请求并发发起：第一次调用会先预热取 buvid，然后 a、b、c 依次排队
  assert.deepEqual(
    transport.calls.map((call) => new URL(call.url).pathname).sort(),
    ['/a', '/b', '/c', '/x/frontend/finger/spi'],
  );
  // 4 个请求（含预热）在假时钟的时间线上两两相隔 450 毫秒：共 3 次等待
  assert.equal(transport.calls.length, 4);
  assert.deepEqual(clock.sleeps, [450, 450, 450]);
});

test('接口客户端：触发 -412 自动指数退避，分域独立限流，支持取消等待', async () => {
  let fail412 = true;
  const { clock, client } = makeClient((url) => {
    if (url.includes('/x/frontend/finger/spi')) return ok({ b_3: 'b', b_4: 'c' });
    if (url.includes('/hit')) return fail412 ? { status: 412, body: '' } : ok({ ok: 1 });
    return ok({ ok: 1 });
  });
  await assert.rejects(client.callApi('/hit'), (err) => err.code === -412);
  fail412 = false;
  await client.callApi('/hit');
  // 触发 412 后退避到至少 2000ms，下一个请求需要等待退避间隔
  assert.ok(clock.sleeps.some((ms) => ms >= 2000), `应触发退避等待，实际 ${JSON.stringify(clock.sleeps)}`);

  // 支持 AbortSignal 在限流前立即中断
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(client.callApi('/after', { signal: controller.signal }), (err) => err.name === 'AbortError');
});

test('接口客户端：把 B 站的错误码翻译成给用户看的中文说明', async () => {
  const { client } = makeClient((url) => {
    if (url.includes('/risk')) return json({ code: -352, message: '风控校验失败' });
    if (url.includes('/gone')) return json({ code: -404, message: '啥都没有' });
    if (url.includes('/blocked')) return { status: 412, body: '<html>blocked</html>' };
    if (url.includes('/weird')) return { status: 200, body: '<html>not json</html>' };
    if (url.includes('/empty')) return json({ foo: 'bar' });
    return json({ code: 99999, message: '新的错误' });
  });
  await assert.rejects(client.callApi('/risk'), (err) => err instanceof BiliError && err.code === -352 && /风控拦截/.test(err.userMessage));
  await assert.rejects(client.callApi('/gone'), (err) => err.code === -404 && /没有找到这个视频/.test(err.userMessage));
  await assert.rejects(client.callApi('/blocked'), (err) => err.code === -412 && /请求被 B 站拦截/.test(err.userMessage));
  await assert.rejects(client.callApi('/weird'), (err) => /无法解析/.test(err.userMessage));
  await assert.rejects(client.callApi('/empty'), (err) => /意料之外/.test(err.userMessage));
  await assert.rejects(client.callApi('/unknown'), (err) => err.code === 99999 && /代码 99999/.test(err.userMessage));
  assert.match(describeBiliError(62002), /不可见/);
});

test('接口客户端：未登录时 nav 返回 -101 不算错误，登录后能读到昵称', async () => {
  let loggedIn = false;
  const { transport, client } = makeClient((url) => {
    if (url.includes('/x/frontend/finger/spi')) return ok({ b_3: 'b', b_4: 'c' });
    if (url.includes('/x/web-interface/nav')) {
      return loggedIn
        ? ok({ isLogin: true, uname: '小明', mid: 42, face: 'https://i0.hdslb.com/face.jpg', wbi_img: { img_url: 'https://i0.hdslb.com/bfs/wbi/aaa.png', sub_url: 'https://i0.hdslb.com/bfs/wbi/bbb.png' } })
        : json({ code: -101, message: '账号未登录', data: { isLogin: false } });
    }
    return json({ code: -404, message: '' });
  });
  assert.deepEqual(await client.getUserInfo(), { isLogin: false, uname: '', face: '', mid: 0 });
  assert.deepEqual(await client.getUserInfo(), { isLogin: false, uname: '', face: '', mid: 0 });
  assert.equal(transport.calls.length, 2, '结果会缓存，不重复请求');

  loggedIn = true;
  assert.deepEqual(await client.getUserInfo({ force: true }), { isLogin: true, uname: '小明', face: 'https://i0.hdslb.com/face.jpg', mid: 42 });
  assert.equal(client.hasSigner(), false);
});

test('接口客户端：没有提供签名器时，调用需要签名的接口会给出明确说明', async () => {
  const { transport, client } = makeClient(() => ok({}));
  await assert.rejects(
    client.callApi('/x/player/wbi/v2', { params: { bvid: 'BV1', cid: 1 }, wbi: true }),
    (err) => err instanceof BiliError && /签名模块没有启用/.test(err.userMessage),
  );
  assert.equal(transport.calls.length, 0, '不应该发出请求');
});

test('接口客户端：提供了签名器时，请求会带上签名后的查询串', async () => {
  const { transport, client } = makeClient(
    (url) =>
      url.includes('/x/frontend/finger/spi')
        ? ok({ b_3: 'b', b_4: 'c' })
        : ok({ isLogin: false, wbi_img: { img_url: 'https://i0.hdslb.com/bfs/wbi/7cd08494.png', sub_url: 'https://i0.hdslb.com/bfs/wbi/4932caff.png' } }),
    { signer: (params, keys) => `${new URLSearchParams({ ...params, wts: 1 }).toString()}&w_rid=${keys.imgKey.slice(0, 4)}-${keys.subKey.slice(0, 4)}` },
  );
  assert.equal(client.hasSigner(), true);
  await client.callApi('/x/player/wbi/v2', { params: { bvid: 'BV1', cid: 1 }, wbi: true });
  const url = new URL(transport.calls.at(-1).url);
  assert.equal(url.pathname, '/x/player/wbi/v2');
  assert.equal(url.searchParams.get('w_rid'), '7cd0-4932');
  assert.equal(url.searchParams.get('bvid'), 'BV1');
});

test('接口客户端：任意地址的 JSON 请求与短链跳转解析', async () => {
  const { client } = makeClient((url) =>
    url.startsWith('https://aisubtitle.hdslb.com/')
      ? json({ body: [] })
      : { status: 302, headers: { location: 'https://www.bilibili.com/video/BV1WU411U7Yb/' } },
  );
  assert.deepEqual(await client.fetchJson('https://aisubtitle.hdslb.com/a.json'), { status: 200, json: { body: [] } });
  assert.equal(await client.resolveRedirect('https://b23.tv/abc'), 'https://www.bilibili.com/video/BV1WU411U7Yb/');
  await assert.rejects(client.fetchJson('http://169.254.169.254/latest/meta-data'), /禁止访问/);
  client.reset();
});
