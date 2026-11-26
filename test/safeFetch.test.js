'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { assertSafeUrl, UnsafeUrlError, FetchError, createTransportLayer, isAbortError } = require('../electron/lib/safeFetch');
const { CookieJar } = require('../electron/lib/cookieJar');
const { USER_AGENT } = require('../electron/lib/config');
const { createFakeTransport } = require('./helpers/fakeTransport');

function makeLayer(routes) {
  const transport = createFakeTransport(routes);
  return { transport, layer: createTransportLayer(transport) };
}

test('地址校验：放行白名单内的 http / https 地址', () => {
  for (const url of [
    'https://api.bilibili.com/x/web-interface/nav',
    'https://passport.bilibili.com/x/passport-login/web/qrcode/generate',
    'http://www.bilibili.com/',
    'https://b23.tv/abc123',
    'https://xy123.mcdn.bilivideo.cn:4483/audio.m4s',
    'https://aisubtitle.hdslb.com/bfs/ai_subtitle/x?auth_key=1',
    'https://us.aws.cdn.hf.co/xet-bridge-us/a',
    'https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-small-q5_1.bin',
    'https://v.douyin.com/iR3abcDe/',
    'https://www.iesdouyin.com/share/video/7351234567890123456/',
    'https://v26-web.douyinvod.com/video.mp4',
    'https://xhslink.com/a/abc123',
    'https://xhslink.cn/o/2rbZ4koEkXI',
    'https://www.xiaohongshu.com/explore/65a1b2c3d4e5f6a7b8c9d0e1',
    'https://sns-video-bd.xhscdn.com/stream.mp4',
    'https://sns-video-bd.xhscdn.net/stream.mp4',
    'https://api.github.com/repos/life993/bili-transcript/releases/latest',
    'https://github.com/life993/bili-transcript/releases/download/v2.4.0/app.dmg',
    'https://objects.githubusercontent.com/github-production-release-asset/12345/app.dmg',
    'https://release-assets.githubusercontent.com/github-production-release-asset/12345/app.dmg',
  ]) {
    assert.doesNotThrow(() => assertSafeUrl(url), undefined, url);
  }
});

test('地址校验：拒绝协议不合规、本机、内网、保留地址、非白名单域名、异常端口', () => {
  const blocked = [
    ['ftp://api.bilibili.com/x', '协议'],
    ['file:///etc/passwd', '协议'],
    ['javascript:alert(1)', '协议'],
    ['http://localhost/', '本机'],
    ['http://printer.local/', '本机'],
    ['http://127.0.0.1/', '环回'],
    ['http://[::1]/', '环回'],
    ['http://10.0.0.1/', '内网'],
    ['http://172.16.5.4/', '内网'],
    ['http://192.168.1.1/', '内网'],
    ['http://100.64.0.1/', '内网'],
    ['http://169.254.169.254/latest/meta-data', '链路本地'],
    ['http://198.18.0.5/', '保留'],
    ['http://0.0.0.0/', '保留'],
    ['http://224.0.0.1/', '组播'],
    ['http://[fc00::1]/', '内网'],
    ['http://[fe80::1]/', '链路本地'],
    ['http://[::ffff:127.0.0.1]/', '环回'],
    ['http://[::ffff:a9fe:a9fe]/', '链路本地'],
    ['http://8.8.8.8/', '白名单'],
    ['http://evil.example.com/', '白名单'],
    ['http://bilibili.com.evil.example.com/', '白名单'],
    ['http://notbilibili.com/', '白名单'],
    ['http://api.bilibili.com:8080/', '端口'],
    ['https://user:pass@api.bilibili.com/', '账号'],
  ];
  for (const [url, keyword] of blocked) {
    assert.throws(
      () => assertSafeUrl(url),
      (err) => err instanceof UnsafeUrlError && err.message.includes(keyword),
      `${url} 应被拒绝（${keyword}）`,
    );
  }
});

test('请求层：自动带浏览器标识和匹配域名的 Cookie，Cookie 不发给其他域名', async () => {
  const { transport, layer } = makeLayer(() => ({ status: 200, body: 'ok' }));
  const jar = new CookieJar();
  jar.set('SESSDATA', 'secret', { domain: '.bilibili.com' });

  const res = await layer.safeFetch('https://api.bilibili.com/x', { cookieJar: jar });
  assert.equal(res.status, 200);
  assert.equal(res.ok, true);
  assert.equal(res.text(), 'ok');
  assert.equal(transport.calls[0].headers['user-agent'], USER_AGENT);
  assert.equal(transport.calls[0].headers.cookie, 'SESSDATA=secret');

  await layer.safeFetch('https://aisubtitle.hdslb.com/a.json', { cookieJar: jar });
  assert.equal(transport.calls[1].headers.cookie, undefined);
});

test('请求层：重定向逐跳校验，跳到内网地址会被拒绝', async () => {
  const { transport, layer } = makeLayer((url) =>
    url.startsWith('https://b23.tv/')
      ? { status: 302, headers: { location: 'http://127.0.0.1/secret' } }
      : { status: 200, body: 'x' },
  );
  await assert.rejects(layer.safeFetch('https://b23.tv/abc'), UnsafeUrlError);
  assert.equal(transport.calls.length, 1, '不应该向内网地址发出请求');
});

test('请求层：跟随跨域重定向，Cookie 按各自域名保存和发送', async () => {
  const { transport, layer } = makeLayer((url) => {
    if (url === 'https://passport.bilibili.com/login') {
      return {
        status: 302,
        headers: {
          location: 'https://www.bilibili.com/finish',
          'set-cookie': ['sid=abc; Domain=.bilibili.com; Path=/; Secure; HttpOnly', 'sid2=def; Path=/'],
        },
      };
    }
    return { status: 200, body: 'done', headers: { 'set-cookie': ['page=1; Path=/finish'] } };
  });
  const jar = new CookieJar();
  const res = await layer.safeFetch('https://passport.bilibili.com/login', { cookieJar: jar });
  assert.equal(res.text(), 'done');
  assert.equal(res.url, 'https://www.bilibili.com/finish');
  assert.equal(transport.calls.length, 2);
  assert.match(jar.getCookieHeader(new URL('https://api.bilibili.com/x')), /sid=abc/);
  assert.doesNotMatch(jar.getCookieHeader(new URL('https://api.bilibili.com/x')), /sid2|page/);
  assert.match(jar.getCookieHeader(new URL('https://www.bilibili.com/finish')), /sid=abc; sid2=def; page=1|sid=abc; page=1/);
});

test('请求层：POST 在 302 后改为 GET，且不带上一步的 Content-Length', async () => {
  const { transport, layer } = makeLayer((url) =>
    url.endsWith('/step2') ? { status: 200, body: '{}' } : { status: 302, headers: { location: '/step2' } },
  );
  await layer.safeFetch('https://passport.bilibili.com/step1', { method: 'POST', body: 'a=1', headers: { 'Content-Length': '3' } });
  assert.equal(transport.calls[1].method, 'GET');
  assert.equal(transport.calls[1].headers['content-length'], undefined);
});

test('请求层：manual 模式不跟随重定向，返回跳转地址', async () => {
  const { transport, layer } = makeLayer(() => ({
    status: 302,
    headers: { location: 'https://www.bilibili.com/video/BV1WU411U7Yb/?p=1' },
    body: '<html></html>',
  }));
  const res = await layer.safeFetch('https://b23.tv/abc', { redirect: 'manual' });
  assert.equal(res.status, 302);
  assert.equal(res.location, 'https://www.bilibili.com/video/BV1WU411U7Yb/?p=1');
  assert.equal(transport.calls.length, 1);
});

test('请求层：重定向次数过多、连接失败、响应体超限都会报错', async () => {
  const loop = makeLayer(() => ({ status: 302, headers: { location: '/again' } }));
  await assert.rejects(loop.layer.safeFetch('https://www.bilibili.com/again'), (err) => err instanceof FetchError && err.code === 'TOO_MANY_REDIRECTS');

  const down = makeLayer(() => undefined);
  await assert.rejects(down.layer.safeFetch('https://api.bilibili.com/x'), (err) => err instanceof FetchError && err.code === 'ENOTFOUND');

  const huge = makeLayer(() => ({ status: 200, body: 'x'.repeat(1000) }));
  await assert.rejects(huge.layer.safeFetch('https://api.bilibili.com/x', { maxBodyBytes: 100 }), (err) => err.code === 'BODY_TOO_LARGE');
});

test('请求层：请求前已取消则直接取消，不发网络请求', async () => {
  const { transport, layer } = makeLayer(() => ({ status: 200, body: 'ok' }));
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(layer.safeFetch('https://api.bilibili.com/x', { signal: controller.signal }), isAbortError);
  assert.equal(transport.calls[0].method, 'GET');
});

test('下载：写入文件并报告进度，不留下临时文件', async () => {
  const { layer } = makeLayer(() => ({ status: 200, headers: { 'content-length': '6' }, body: ['abc', 'def'] }));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bili-dl-'));
  try {
    const target = path.join(dir, 'model.bin');
    const progress = [];
    const result = await layer.safeDownload('https://huggingface.co/x/model.bin', target, { onProgress: (p) => progress.push(p) });
    assert.equal(fs.readFileSync(target, 'utf8'), 'abcdef');
    assert.equal(result.total, 6);
    assert.equal(progress.at(-1).received, 6);
    assert.equal(fs.existsSync(`${target}.part`), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('下载：HTTP 错误或传输中断时报错，并清理半截文件', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bili-dl-'));
  try {
    const missing = makeLayer(() => ({ status: 404, body: 'nope' }));
    await assert.rejects(
      missing.layer.safeDownload('https://huggingface.co/x/missing.bin', path.join(dir, 'missing.bin')),
      (err) => err instanceof FetchError && err.code === 'HTTP_ERROR' && err.status === 404,
    );
    assert.deepEqual(fs.readdirSync(dir), []);

    const broken = makeLayer(() => ({ status: 200, headers: { 'content-length': '100' }, body: ['abc'], errorAfter: true }));
    await assert.rejects(
      broken.layer.safeDownload('https://huggingface.co/x/broken.bin', path.join(dir, 'broken.bin')),
      (err) => err instanceof FetchError && err.code === 'DOWNLOAD_FAILED',
    );
    assert.deepEqual(fs.readdirSync(dir), []);

    const internal = makeLayer(() => ({ status: 200, body: 'x' }));
    await assert.rejects(internal.layer.safeDownload('http://192.168.1.1/x', path.join(dir, 'x.bin')), UnsafeUrlError);
    assert.equal(internal.transport.calls.length, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('下载：resume=true 时支持 HTTP Range 断点续传与 416 自动重置', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bili-resume-'));
  try {
    const target = path.join(dir, 'model.bin');
    fs.writeFileSync(`${target}.part`, 'abc');
    const partial = makeLayer((_url, req) => {
      if (req && req.headers && req.headers.range === 'bytes=3-') {
        return { status: 206, headers: { 'content-length': '3', 'content-range': 'bytes 3-5/6' }, body: ['def'] };
      }
      return { status: 200, headers: { 'content-length': '6' }, body: ['abcdef'] };
    });
    const res = await partial.layer.safeDownload('https://hf-mirror.com/x/model.bin', target, { resume: true });
    assert.equal(fs.readFileSync(target, 'utf8'), 'abcdef');
    assert.equal(res.received, 6);
    assert.equal(res.total, 6);

    // 416 时自动清空旧 .part 并从头重新下载
    const target2 = path.join(dir, 'reset.bin');
    fs.writeFileSync(`${target2}.part`, 'too-long-stale-data');
    let attempts = 0;
    const resetLayer = makeLayer(() => {
      attempts += 1;
      return attempts === 1
        ? { status: 416, headers: {}, body: '' }
        : { status: 200, headers: { 'content-length': '4' }, body: ['good'] };
    });
    await resetLayer.layer.safeDownload('https://hf-mirror.com/x/reset.bin', target2, { resume: true });
    assert.equal(fs.readFileSync(target2, 'utf8'), 'good');
    assert.equal(attempts, 2);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('safeFetch：POST 携带字符串 body 时自动补充准确 content-length 头', async () => {
  const payload = JSON.stringify({ shortUri: 'AopWExNkc4', label: '中文' });
  const { layer, transport } = makeLayer(() => ({ status: 201, body: '{"ok":true}' }));
  const res = await layer.safeFetch('https://channels.weixin.qq.com/finder-preview/api/feed/get_feed_info', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: payload,
  });
  assert.equal(res.ok, true);
  assert.equal(transport.calls[0].headers['content-length'], String(Buffer.byteLength(payload)));
});

test('请求层：同源重定向保留 Authorization，跨源重定向自动剥离 Authorization 并保留 Range', async () => {
  const sameOrigin = makeLayer((url) =>
    url === 'https://api.github.com/repos/a/b/releases/1'
      ? { status: 302, headers: { location: 'https://api.github.com/repos/a/b/releases/2' } }
      : { status: 200, body: '{"ok":true}' },
  );
  await sameOrigin.layer.safeFetch('https://api.github.com/repos/a/b/releases/1', {
    headers: { Authorization: 'Bearer secret-token' },
  });
  assert.equal(sameOrigin.transport.calls.length, 2);
  assert.equal(sameOrigin.transport.calls[0].headers.authorization, 'Bearer secret-token');
  assert.equal(sameOrigin.transport.calls[1].headers.authorization, 'Bearer secret-token');

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bili-cross-auth-'));
  try {
    const target = path.join(dir, 'app.dmg');
    fs.writeFileSync(`${target}.part`, 'hello');
    const crossOrigin = makeLayer((url) =>
      url.startsWith('https://api.github.com/')
        ? {
            status: 302,
            headers: { location: 'https://objects.githubusercontent.com/signed/app.dmg?sig=1' },
          }
        : { status: 206, headers: { 'content-length': '6', 'content-range': 'bytes 5-10/11' }, body: [' world'] },
    );
    await crossOrigin.layer.safeDownload('https://api.github.com/repos/a/b/releases/assets/99', target, {
      resume: true,
      headers: {
        Authorization: 'Bearer ghp_private_secret',
        Accept: 'application/octet-stream',
      },
    });
    assert.equal(crossOrigin.transport.calls.length, 2);
    assert.equal(crossOrigin.transport.calls[0].headers.authorization, 'Bearer ghp_private_secret');
    assert.equal(crossOrigin.transport.calls[0].headers.range, 'bytes=5-');
    assert.equal(crossOrigin.transport.calls[1].headers.authorization, undefined);
    assert.equal(crossOrigin.transport.calls[1].headers.range, 'bytes=5-');
    assert.equal(fs.readFileSync(target, 'utf8'), 'hello world');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
