'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { CookieJar } = require('../electron/lib/cookieJar');
const { assertSafeUrl, describeDisallowedIp, UnsafeUrlError } = require('../electron/lib/safeFetch');

test('IP 判断：各类特殊网段都能识别', () => {
  assert.equal(describeDisallowedIp('127.0.0.1'), '环回');
  assert.equal(describeDisallowedIp('10.1.2.3'), '内网');
  assert.equal(describeDisallowedIp('172.15.255.255'), null);
  assert.equal(describeDisallowedIp('172.16.0.0'), '内网');
  assert.equal(describeDisallowedIp('172.31.255.255'), '内网');
  assert.equal(describeDisallowedIp('172.32.0.0'), null);
  assert.equal(describeDisallowedIp('192.168.0.1'), '内网');
  assert.equal(describeDisallowedIp('192.169.0.1'), null);
  assert.equal(describeDisallowedIp('198.18.0.1'), '保留');
  assert.equal(describeDisallowedIp('198.20.0.1'), null);
  assert.equal(describeDisallowedIp('169.254.1.1'), '链路本地');
  assert.equal(describeDisallowedIp('8.8.8.8'), null);
  assert.equal(describeDisallowedIp('::1'), '环回');
  assert.equal(describeDisallowedIp('fc00::1'), '内网');
  assert.equal(describeDisallowedIp('fd12::1'), '内网');
  assert.equal(describeDisallowedIp('fe80::1'), '链路本地');
  assert.equal(describeDisallowedIp('ff02::1'), '组播');
  assert.equal(describeDisallowedIp('::ffff:192.168.1.1'), '内网');
  assert.equal(describeDisallowedIp('::ffff:a9fe:a9fe'), '链路本地');
  assert.equal(describeDisallowedIp('::ffff:808:808'), null);
  assert.equal(describeDisallowedIp('2400:da00::1'), null);
  // 以 "::" 开头、结尾带点分 IPv4 的写法
  assert.equal(describeDisallowedIp('::ffff:10.0.0.1'), '内网');
  assert.throws(() => assertSafeUrl('http://[::ffff:10.0.0.1]/'), UnsafeUrlError);
});

test('Cookie 罐：解析 Set-Cookie，按域名、路径、有效期、Secure 匹配', () => {
  const jar = new CookieJar();
  const passport = new URL('https://passport.bilibili.com/x/login');
  jar.store(passport, [
    'SESSDATA=abc; Domain=.bilibili.com; Path=/; Expires=Wed, 21 Oct 2099 07:28:00 GMT; HttpOnly; Secure; SameSite=None',
    'sid=xyz; Path=/x',
  ]);

  assert.equal(jar.getCookieHeader(new URL('https://api.bilibili.com/x/nav')), 'SESSDATA=abc');
  assert.equal(jar.getCookieHeader(new URL('http://api.bilibili.com/x/nav')), '', 'Secure Cookie 不能走明文 http');
  assert.equal(jar.getCookieHeader(passport), 'SESSDATA=abc; sid=xyz');
  assert.equal(jar.getCookieHeader(new URL('https://passport.bilibili.com/other')), 'SESSDATA=abc', '路径不匹配的不带');
  assert.equal(jar.getCookieHeader(new URL('https://evil.example.com/')), '', '不会发给别的域名');
  assert.equal(jar.getCookieHeader(new URL('https://notbilibili.com/')), '');
});

test('Cookie 罐：不接受给无关父域种 Cookie，过期的会被丢弃，支持删除指令', () => {
  const jar = new CookieJar();
  const www = new URL('https://www.bilibili.com/');
  jar.store(www, ['bad=1; Domain=com; Path=/', 'old=1; Path=/; Expires=Thu, 01 Jan 1970 00:00:00 GMT']);
  assert.equal(jar.getCookieHeader(new URL('https://api.bilibili.com/')), '');
  assert.equal(jar.getCookieHeader(www), 'bad=1');

  jar.store(www, ['gone=1; Path=/']);
  assert.equal(jar.getCookieHeader(www), 'bad=1; gone=1');
  jar.store(www, ['gone=; Path=/; Expires=Thu, 01 Jan 1970 00:00:00 GMT']);
  assert.equal(jar.getCookieHeader(www), 'bad=1');

  // 支持 Max-Age 优先于 Expires 以及 Max-Age=0 删除
  const now = 1_700_000_000_000;
  jar.store(www, ['token=live; Path=/; Max-Age=3600; Expires=Thu, 01 Jan 1970 00:00:00 GMT'], now);
  assert.equal(jar.getCookieHeader(www, now + 1000), 'bad=1; token=live');
  assert.equal(jar.getCookieHeader(www, now + 3601 * 1000), 'bad=1', '超过 Max-Age 应失效');
  jar.store(www, ['token=live; Path=/; Max-Age=0'], now);
  assert.equal(jar.getCookieHeader(www, now), 'bad=1', 'Max-Age=0 应立即删除');
});

test('Cookie 罐：保存到磁盘后可以原样读回，文件仅当前用户可读', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bili-jar-'));
  try {
    const file = path.join(dir, 'cookies.json');
    const jar = new CookieJar(file);
    jar.set('SESSDATA', 'secret', { domain: '.bilibili.com', secure: true });
    assert.equal(jar.save(), undefined);
    if (process.platform !== 'win32') {
      const mode = fs.statSync(file).mode & 0o777;
      assert.equal(mode, 0o600);
    }

    const loaded = CookieJar.load(file);
    assert.equal(loaded.getCookieHeader(new URL('https://api.bilibili.com/x')), 'SESSDATA=secret');
    assert.equal(CookieJar.load(path.join(dir, 'missing.json')).cookies.length, 0);

    loaded.clear();
    loaded.save();
    assert.equal(CookieJar.load(file).cookies.length, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
