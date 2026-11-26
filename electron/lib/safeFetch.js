'use strict';

const http = require('node:http');
const https = require('node:https');
const net = require('node:net');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { pipeline } = require('node:stream/promises');
const { ALLOWED_HOST_SUFFIXES, ALLOWED_PORTS, USER_AGENT } = require('./config');
const { renameWithRetry } = require('./fsUtil');

/** 地址没有通过安全校验（协议、host、端口不合规）。 */
class UnsafeUrlError extends Error {
  constructor(message) {
    super(message);
    this.name = 'UnsafeUrlError';
  }
}

/** 网络层错误：连接失败、超时等。 */
class FetchError extends Error {
  constructor(message, { code = 'FETCH_FAILED', status = 0 } = {}) {
    super(message);
    this.name = 'FetchError';
    this.code = code;
    this.status = status;
  }
}

function createAbortError() {
  const err = new Error('操作已取消');
  err.name = 'AbortError';
  return err;
}

function isAbortError(err) {
  return Boolean(err) && err.name === 'AbortError';
}

/** host 是否命中域名白名单（完全相等，或以 ".后缀" 结尾）。 */
function isAllowedHost(host) {
  return ALLOWED_HOST_SUFFIXES.some((suffix) => host === suffix || host.endsWith(`.${suffix}`));
}

/**
 * 判断一个字面量 IP 是否属于禁止访问的范围：本机、环回、内网、链路本地、保留、组播。
 * 返回说明文字；允许访问时返回 null。
 */
function describeDisallowedIp(input) {
  const version = net.isIP(input);
  if (version === 4) return describeIPv4(input);
  if (version === 6) return describeIPv6(input);
  return '无法识别的';
}

function describeIPv4(ip) {
  const m = ip.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!m) return null;
  const n = ((Number(m[1]) << 24) | (Number(m[2]) << 16) | (Number(m[3]) << 8) | Number(m[4])) >>> 0;
  const inCidr = (base, bits) => {
    const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0;
    return (n & mask) >>> 0 === (base & mask) >>> 0;
  };
  if (inCidr(0x00000000, 8)) return '保留';
  if (inCidr(0x0a000000, 8)) return '内网';
  if (inCidr(0x64400000, 10)) return '内网';
  if (inCidr(0x7f000000, 8)) return '环回';
  if (inCidr(0xa9fe0000, 16)) return '链路本地';
  if (inCidr(0xac100000, 12)) return '内网';
  if (inCidr(0xc0000000, 24)) return '保留';
  if (inCidr(0xc0000200, 24)) return '保留';
  if (inCidr(0xc0a80000, 16)) return '内网';
  if (inCidr(0xc6120000, 15)) return '保留';
  if (inCidr(0xc6336400, 24)) return '保留';
  if (inCidr(0xcb007100, 24)) return '保留';
  if (inCidr(0xe0000000, 4)) return '组播';
  if (inCidr(0xf0000000, 4)) return '保留';
  return null;
}

/** 把各种写法的 IPv6 展开成 8 个 16 位整数。 */
function expandIPv6(ip) {
  const halves = ip.toLowerCase().split('::');
  const head = halves[0] ? halves[0].split(':') : [];
  const tail = halves.length > 1 && halves[1] ? halves[1].split(':') : [];
  const toNum = (part) => {
    if (part === '') return [0]; // 地址以 "::" 开头时，前半段是空串
    if (part.includes('.')) {
      // 结尾的 IPv4 点分形式：拆成两组
      const o = part.split('.').map(Number);
      return [((o[0] << 8) | o[1]) >>> 0, ((o[2] << 8) | o[3]) >>> 0];
    }
    return [Number.parseInt(part, 16)];
  };
  const headNums = head.flatMap(toNum);
  const tailNums = tail.flatMap(toNum);
  const missing = Math.max(0, 8 - headNums.length - tailNums.length);
  return [...headNums, ...new Array(missing).fill(0), ...tailNums].slice(0, 8);
}

function describeIPv6(ip) {
  const h = expandIPv6(ip);
  if (h.length < 8) return '无法识别的';
  const isZero = (from, to) => h.slice(from, to).every((x) => x === 0);
  if (isZero(0, 8)) return '保留';
  if (isZero(0, 7) && h[7] === 1) return '环回';
  if (isZero(0, 5) && h[5] === 0xffff) {
    // ::ffff:a.b.c.d：IPv4 映射地址，按内嵌的 IPv4 判断
    const embedded = [h[6] >> 8, h[6] & 0xff, h[7] >> 8, h[7] & 0xff].join('.');
    return describeIPv4(embedded);
  }
  if ((h[0] & 0xfe00) === 0xfc00) return '内网';
  if ((h[0] & 0xffc0) === 0xfe80) return '链路本地';
  if ((h[0] & 0xff00) === 0xff00) return '组播';
  return null;
}

const LOCAL_HOSTNAME_SUFFIXES = ['.localhost', '.local', '.internal', '.arpa'];

/**
 * 发请求前的地址校验：
 *  - 只允许 http / https；
 *  - 不允许在地址里携带账号密码；
 *  - 只允许常用端口；
 *  - host 是 localhost 等本机名，或是环回 / 内网 / 保留 / 组播地址时拒绝；
 *  - host 必须命中域名白名单。
 * 校验做在地址里的 host 上，而不是 DNS 解析结果上：部分网络环境（如代理的 fake-ip 模式）
 * 会把所有域名解析成保留网段，若按解析结果判断会误伤全部正常请求。
 */
function assertSafeUrl(rawUrl) {
  let url;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new UnsafeUrlError(`无法解析的地址：${rawUrl}`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new UnsafeUrlError(`只允许 http / https 协议：${url.protocol}`);
  }
  if (url.username !== '' || url.password !== '') {
    throw new UnsafeUrlError('地址中不允许携带账号或密码');
  }
  // Node 的 URL 对 IPv6 会保留方括号，这里统一去掉
  const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase().replace(/\.$/, '');
  if (host === '') throw new UnsafeUrlError('地址缺少 host');

  const port = url.port === '' ? (url.protocol === 'https:' ? 443 : 80) : Number(url.port);
  if (!ALLOWED_PORTS.includes(port)) throw new UnsafeUrlError(`不允许访问端口 ${port}`);

  if (net.isIP(host) === 0) {
    if (host === 'localhost' || LOCAL_HOSTNAME_SUFFIXES.some((suffix) => host.endsWith(suffix))) {
      throw new UnsafeUrlError(`禁止访问本机或内网主机名：${host}`);
    }
  } else {
    const reason = describeDisallowedIp(host);
    if (reason) throw new UnsafeUrlError(`禁止访问${reason}地址：${host}`);
  }

  if (!isAllowedHost(host)) throw new UnsafeUrlError(`域名不在白名单内：${host}`);
  return { url, host, port };
}

function getNormalizedOrigin(urlObj) {
  const host = urlObj.hostname.replace(/^\[|\]$/g, '').toLowerCase().replace(/\.$/, '');
  const port = urlObj.port === '' ? (urlObj.protocol === 'https:' ? '443' : '80') : urlObj.port;
  return `${urlObj.protocol}//${host}:${port}`;
}

function stripCrossOriginAuthHeaders(headers) {
  const cleaned = {};
  for (const [key, value] of Object.entries(headers || {})) {
    const lower = key.toLowerCase();
    if (lower === 'authorization' || lower === 'proxy-authorization') continue;
    cleaned[key] = value;
  }
  return cleaned;
}

function buildRequestHeaders(baseHeaders, target, cookieJar) {
  const headers = {};
  for (const [key, value] of Object.entries(baseHeaders)) {
    const lower = key.toLowerCase();
    // 这些头由每一跳请求自己决定，不沿用调用方或上一跳的
    if (lower === 'host' || lower === 'connection' || lower === 'content-length' || lower === 'transfer-encoding' || lower === 'cookie') continue;
    headers[lower] = value;
  }
  if (!headers['user-agent']) headers['user-agent'] = USER_AGENT;
  if (cookieJar) {
    const cookie = cookieJar.getCookieHeader(target.url);
    if (cookie) headers.cookie = cookie;
  }
  return headers;
}

/**
 * 创建请求层。传输实现（http / https 模块）可以注入，测试时用假实现，不触碰真实网络。
 * 返回的 safeFetch / safeDownload 是这个工具所有出站请求的唯一通道。
 */
function createTransportLayer({ http: httpImpl = http, https: httpsImpl = https } = {}) {
  function requestOnce(target, { method, headers, body, signal, timeoutMs, connectTimeoutMs }) {
    return new Promise((resolve, reject) => {
      const transport = target.url.protocol === 'https:' ? httpsImpl : httpImpl;
      const initialTimeout = connectTimeoutMs || timeoutMs;
      const req = transport.request(target.url, { method, headers }, (res) => {
        // 收到响应头后切换为传输空闲超时，避免连接慢的源卡死太久
        if (timeoutMs && timeoutMs !== initialTimeout && typeof req.setTimeout === 'function') {
          req.setTimeout(timeoutMs);
        }
        resolve(res);
      });
      let settled = false;
      const fail = (err) => {
        if (settled) return;
        settled = true;
        reject(err);
      };
      req.setTimeout(initialTimeout, () => req.destroy(new FetchError(`连接超时（${target.host}）`, { code: 'TIMEOUT' })));
      req.on('error', (err) =>
        fail(isAbortError(err) ? err : new FetchError(`无法连接 ${target.host}：${err.message}`, { code: err.code || 'CONNECT_FAILED' })),
      );
      const onAbort = () => req.destroy(createAbortError());
      if (signal) {
        if (signal.aborted) {
          onAbort();
          return;
        }
        signal.addEventListener('abort', onAbort, { once: true });
        req.on('close', () => signal.removeEventListener('abort', onAbort));
      }
      if (body) req.write(body);
      req.end();
    });
  }

  /**
   * 处理地址校验与重定向，返回尚未读取正文的响应。
   * 每一跳重定向都会重新做地址校验；Cookie 只会按每一跳的目标域名重新匹配。
   */
  async function openResponse(rawUrl, options) {
    const {
      method = 'GET',
      headers = {},
      body,
      cookieJar,
      signal,
      maxRedirects = 5,
      timeoutMs = 30000,
      connectTimeoutMs = 0,
      redirect = 'follow',
    } = options;
    let currentUrl = rawUrl;
    let currentMethod = method;
    let currentBody = body;
    let currentHeaders = { ...headers };
    let res;

    for (let hop = 0; ; hop += 1) {
      const target = assertSafeUrl(currentUrl);
      const reqHeaders = buildRequestHeaders(currentHeaders, target, cookieJar);
      if (currentBody !== undefined && currentBody !== null) {
        if (typeof currentBody === 'string' || Buffer.isBuffer(currentBody) || ArrayBuffer.isView(currentBody)) {
          reqHeaders['content-length'] = String(Buffer.byteLength(currentBody));
        }
      }
      res = await requestOnce(target, {
        method: currentMethod,
        headers: reqHeaders,
        body: currentBody,
        signal,
        timeoutMs,
        connectTimeoutMs,
      });

      const setCookies = res.headers['set-cookie'];
      if (cookieJar && Array.isArray(setCookies) && setCookies.length) cookieJar.store(target.url, setCookies);

      const status = res.statusCode || 0;
      const location = res.headers.location;
      if (status < 300 || status >= 400 || !location || redirect === 'manual') break;

      res.resume(); // 丢掉跳转页正文，释放连接
      if (hop >= maxRedirects) throw new FetchError('重定向次数过多', { code: 'TOO_MANY_REDIRECTS', status });
      const nextUrlObj = new URL(location, currentUrl);
      // 跨源重定向时自动剥离鉴权头（如 GitHub API 302 跳转至预签名 CDN），防止 Token 泄露或引发 S3 400；保留 Range 支持断点续传
      if (getNormalizedOrigin(nextUrlObj) !== getNormalizedOrigin(target.url)) {
        currentHeaders = stripCrossOriginAuthHeaders(currentHeaders);
      }
      currentUrl = nextUrlObj.toString();
      if (status === 303 || ((status === 301 || status === 302) && currentMethod === 'POST')) {
        currentMethod = 'GET';
        currentBody = undefined;
      }
    }

    // 走到这里响应正文尚未读取，由调用方负责读取或销毁
    const finalUrl = new URL(currentUrl);
    return {
      res,
      status: res.statusCode || 0,
      ok: (res.statusCode || 0) >= 200 && (res.statusCode || 0) < 300,
      headers: res.headers,
      url: currentUrl,
      location: res.headers.location ? new URL(res.headers.location, finalUrl).toString() : null,
    };
  }

  async function readBody(res, maxBytes, signal) {
    const onAbort = () => res.destroy(createAbortError());
    if (signal) {
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
    }
    try {
      const chunks = [];
      let total = 0;
    for await (const chunk of res) {
      total += chunk.length;
      if (total > maxBytes) {
        // 必须抛出而不是跳出循环：跳出循环会被当成正常读完
        res.destroy(new FetchError(`响应体超过大小限制（${maxBytes} 字节）`, { code: 'BODY_TOO_LARGE' }));
        throw new FetchError(`响应体超过大小限制（${maxBytes} 字节）`, { code: 'BODY_TOO_LARGE' });
      }
      chunks.push(chunk);
    }
      return Buffer.concat(chunks);
    } finally {
      if (signal) signal.removeEventListener('abort', onAbort);
    }
  }

  /**
   * 发请求并把正文读进内存，返回 { status, ok, headers, url, body, location }。
   * 获取接口 JSON 等小响应用这个。
   */
  async function safeFetch(rawUrl, options = {}) {
    const { signal, maxBodyBytes = 64 * 1024 * 1024 } = options;
    const opened = await openResponse(rawUrl, options);
    let body;
    try {
      body = await readBody(opened.res, maxBodyBytes, signal);
    } catch (err) {
      opened.res.destroy();
      throw err;
    }
    return {
      status: opened.status,
      ok: opened.ok,
      headers: opened.headers,
      url: opened.url,
      location: opened.location,
      body,
      text: () => body.toString('utf8'),
      json: () => JSON.parse(body.toString('utf8')),
    };
  }

  /**
   * 发请求并把正文流式写入文件（先写临时文件，成功后改名，不会留下半截文件）。
   * resume=true 时自动检测已有 .part 文件并通过 HTTP Range 断点续传。
   * onProgress({ received, total, bytesPerSec }) 用于展示下载进度和速率。
   */
  async function safeDownload(rawUrl, filePath, options = {}) {
    const { signal, onProgress, resume = false, headers = {} } = options;
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const tmp = `${filePath}.part`;

    let existingBytes = 0;
    if (resume) {
      try {
        existingBytes = fs.statSync(tmp).size;
      } catch {
        existingBytes = 0;
      }
    }

    const requestHeaders = existingBytes > 0 ? { ...headers, Range: `bytes=${existingBytes}-` } : { ...headers };
    let opened = await openResponse(rawUrl, { ...options, headers: requestHeaders });

    // 416 表示本地 .part 长度超出远端范围：清掉临时文件并从头重下
    if (opened.status === 416 && existingBytes > 0) {
      opened.res.destroy();
      await fsp.rm(tmp, { force: true }).catch(() => {});
      existingBytes = 0;
      opened = await openResponse(rawUrl, { ...options, headers });
    }

    if (!opened.ok) {
      opened.res.destroy();
      if (!resume) await fsp.rm(tmp, { force: true }).catch(() => {});
      throw new FetchError(`下载失败：HTTP ${opened.status}`, { code: 'HTTP_ERROR', status: opened.status });
    }

    const isPartial = opened.status === 206 && existingBytes > 0;
    const baseOffset = isPartial ? existingBytes : 0;
    let total = 0;
    if (isPartial && typeof opened.headers['content-range'] === 'string') {
      const match = opened.headers['content-range'].match(/\/(\d+)$/);
      if (match) total = Number(match[1]) || 0;
    }
    if (!total) {
      const contentLen = Number(opened.headers['content-length']) || 0;
      total = contentLen ? contentLen + baseOffset : 0;
    }

    let received = baseOffset;
    let lastReport = Date.now();
    let sampleAt = lastReport;
    let sampleBytes = received;
    let bytesPerSec = 0;
    const source = opened.res;
    if (onProgress && baseOffset > 0) onProgress({ received, total, bytesPerSec: 0 });
    source.on('data', (chunk) => {
      received += chunk.length;
      if (!onProgress) return;
      const time = Date.now();
      if (time - lastReport > 150 || (total > 0 && received === total)) {
        const dt = (time - sampleAt) / 1000;
        if (dt >= 0.4) {
          bytesPerSec = Math.round((received - sampleBytes) / dt);
          sampleAt = time;
          sampleBytes = received;
        }
        lastReport = time;
        onProgress({ received, total, bytesPerSec });
      }
    });
    try {
      await pipeline(source, fs.createWriteStream(tmp, { flags: isPartial ? 'a' : 'w' }), { signal });
      if (onProgress) onProgress({ received, total, bytesPerSec });
      await renameWithRetry(tmp, filePath);
    } catch (err) {
      source.destroy();
      // 非续传模式下失败立刻清理临时文件；续传模式下保留 .part 方便下次继续下载
      if (!resume) await fsp.rm(tmp, { force: true }).catch(() => {});
      throw isAbortError(err) ? err : new FetchError(`下载中断：${err.message}`, { code: 'DOWNLOAD_FAILED' });
    }
    return { filePath, received, total, url: opened.url };
  }

  return { requestOnce, openResponse, safeFetch, safeDownload };
}

const defaultLayer = createTransportLayer();

module.exports = {
  UnsafeUrlError,
  FetchError,
  createAbortError,
  isAbortError,
  assertSafeUrl,
  isAllowedHost,
  describeDisallowedIp,
  createTransportLayer,
  safeFetch: defaultLayer.safeFetch,
  safeDownload: defaultLayer.safeDownload,
};
