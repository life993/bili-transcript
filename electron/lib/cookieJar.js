'use strict';

const fs = require('node:fs');
const { atomicWriteFileSync } = require('./fsUtil');

/**
 * 极简 Cookie 罐：按域名隔离保存 Cookie，只发给匹配的域名。
 * B 站登录凭证（SESSDATA 等）只会随发往 *.bilibili.com 的请求带出去，不会泄漏给 CDN 或其他站点。
 */
class CookieJar {
  constructor(filePath = null) {
    this.filePath = filePath;
    /** @type {Array<{name:string, value:string, domain:string, path:string, expires:number|null, secure:boolean, hostOnly:boolean}>} */
    this.cookies = [];
    this.touched = false;
  }

  /** 从磁盘加载；文件不存在或损坏时返回空罐。 */
  static load(filePath) {
    const jar = new CookieJar(filePath);
    try {
      const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      if (Array.isArray(parsed)) jar.cookies = parsed.filter((c) => c && typeof c.name === 'string' && typeof c.value === 'string' && typeof c.domain === 'string');
    } catch {
      // 首次运行或文件损坏：从空罐开始
    }
    jar.dropExpired();
    return jar;
  }

  /** 写回磁盘（仅当内容有变化）。文件权限 0600，只有当前用户可读。 */
  save() {
    if (!this.filePath || !this.touched) return;
    atomicWriteFileSync(this.filePath, JSON.stringify(this.cookies), { dirMode: 0o700, mode: 0o600 });
    this.touched = false;
  }

  /** 直接写入一条 Cookie。 */
  set(name, value, { domain, path: cookiePath = '/', expires = null, secure = false } = {}) {
    const hostOnly = !domain.startsWith('.');
    this.cookies = this.cookies.filter((c) => !(c.name === name && c.domain === domain.replace(/^\./, '') && c.path === cookiePath));
    this.cookies.push({ name, value, domain: domain.replace(/^\./, ''), path: cookiePath, expires, secure, hostOnly });
    this.touched = true;
  }

  get(name, domain) {
    return this.cookies.find((c) => c.name === name && (c.domain === domain || c.domain === domain.replace(/^\./, ''))) || null;
  }

  /** 解析响应里的 Set-Cookie 头并保存。 */
  store(url, setCookieHeaders, now = Date.now()) {
    for (const raw of setCookieHeaders) {
      const cookie = parseSetCookie(raw, url, now);
      if (!cookie) continue;
      if (cookie.expires !== null && cookie.expires <= now) {
        // 已过期或显式删除指令（Max-Age<=0 或过去的 Expires）
        this.cookies = this.cookies.filter(
          (c) => !(c.name === cookie.name && c.domain === cookie.domain && c.path === cookie.path),
        );
        continue;
      }
      this.cookies = this.cookies.filter(
        (c) => !(c.name === cookie.name && c.domain === cookie.domain && c.path === cookie.path),
      );
      this.cookies.push(cookie);
    }
    this.touched = true;
  }

  /** 生成发给该 URL 的 Cookie 请求头；没有匹配项时返回空字符串。 */
  getCookieHeader(url, now = Date.now()) {
    const host = url.hostname.toLowerCase();
    const pathname = url.pathname || '/';
    const secure = url.protocol === 'https:';
    const parts = [];
    for (const cookie of this.cookies) {
      if (cookie.expires !== null && cookie.expires <= now) continue;
      if (cookie.secure && !secure) continue;
      if (cookie.hostOnly ? host !== cookie.domain : !(host === cookie.domain || host.endsWith(`.${cookie.domain}`))) continue;
      if (!pathMatches(pathname, cookie.path)) continue;
      parts.push(`${cookie.name}=${cookie.value}`);
    }
    return parts.join('; ');
  }

  clear() {
    if (this.cookies.length) this.touched = true;
    this.cookies = [];
  }

  dropExpired(now = Date.now()) {
    const before = this.cookies.length;
    this.cookies = this.cookies.filter((c) => c.expires === null || c.expires > now);
    if (this.cookies.length !== before) this.touched = true;
  }
}

function pathMatches(pathname, cookiePath) {
  if (pathname === cookiePath) return true;
  if (cookiePath.endsWith('/')) return pathname.startsWith(cookiePath);
  return pathname.startsWith(`${cookiePath}/`);
}

/** 解析单条 Set-Cookie。返回 null 表示格式无效。 */
function parseSetCookie(raw, requestUrl, now = Date.now()) {
  const segments = raw.split(';');
  const eq = segments[0].indexOf('=');
  if (eq <= 0) return null;
  const name = segments[0].slice(0, eq).trim();
  let value = segments[0].slice(eq + 1).trim();
  if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
    value = value.slice(1, -1);
  }
  if (!name) return null;

  const requestHost = requestUrl.hostname.toLowerCase();
  let domain = requestHost;
  let hostOnly = true;
  let cookiePath = '/';
  let expires = null;
  let hasMaxAge = false;
  let secure = false;

  for (const segment of segments.slice(1)) {
    const idx = segment.indexOf('=');
    const attr = (idx === -1 ? segment : segment.slice(0, idx)).trim().toLowerCase();
    const attrValue = idx === -1 ? '' : segment.slice(idx + 1).trim();
    if (attr === 'domain') {
      const d = attrValue.toLowerCase().replace(/^\./, '').replace(/\.$/, '');
      // 只接受当前请求域名或它的父域名，防止下游站点给无关的父域种 Cookie；
      // 只有一个标签的域名（如 com、cn）属于公共后缀，一律不接受。
      if (d.includes('.') && (requestHost === d || requestHost.endsWith(`.${d}`))) {
        domain = d;
        hostOnly = false;
      }
    } else if (attr === 'path') {
      cookiePath = attrValue.startsWith('/') ? attrValue : '/';
    } else if (attr === 'max-age') {
      if (/^-?\d+$/.test(attrValue)) {
        const seconds = Number(attrValue);
        expires = seconds <= 0 ? 0 : now + seconds * 1000;
        hasMaxAge = true;
      }
    } else if (attr === 'expires' && !hasMaxAge) {
      const t = Date.parse(attrValue);
      if (!Number.isNaN(t)) expires = t;
    } else if (attr === 'secure') {
      secure = true;
    }
  }
  return { name, value, domain, path: cookiePath, expires, secure, hostOnly };
}

module.exports = { CookieJar };
