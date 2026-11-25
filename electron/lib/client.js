'use strict';

const crypto = require('node:crypto');
const { safeFetch, safeDownload, isAbortError } = require('./safeFetch');
const { API_BASE, PASSPORT_BASE, WWW_REFERER, API_MIN_INTERVAL_MS, API_BACKOFF_MAX_MS, NAV_TTL_MS } = require('./config');
const { sleep: abortableSleep, throwIfAborted } = require('./util');

/** B 站接口返回了业务错误码，或响应无法解析。userMessage 是给用户看的中文说明。 */
class BiliError extends Error {
  constructor(code, message, userMessage) {
    super(message);
    this.name = 'BiliError';
    this.code = code;
    this.userMessage = userMessage || message;
  }
}

const ERROR_MESSAGES = {
  '-101': '尚未登录 B 站。请先扫码登录（AI 字幕和部分音频需要登录后才能获取）。',
  '-352': '请求被 B 站风控拦截。请稍等几分钟再试；如果反复出现，请重新扫码登录。',
  '-400': 'B 站返回参数错误，请检查链接是否完整。',
  '-403': 'B 站拒绝访问。这个视频可能需要登录，或者没有观看权限。',
  '-404': '没有找到这个视频。请确认链接是否正确（视频可能已被删除或设为私密）。',
  '-412': '请求被 B 站拦截（通常是请求过于频繁）。请稍等几分钟再试。',
  62002: '这个稿件已不可见，可能已被删除或设为私密。',
  62004: '这个视频正在审核中，暂时无法获取。',
  62012: '这个视频仅 UP 主自己可见。',
  86038: '二维码已过期，请刷新二维码后重新扫码。',
};

function describeBiliError(code, message) {
  return ERROR_MESSAGES[String(code)] || `B 站接口返回错误（代码 ${code}）：${message || '未知原因'}`;
}

const defaultSleep = (ms, signal) => abortableSleep(ms, signal);

/**
 * B 站接口客户端：统一带 Cookie、Referer、请求限速和错误翻译。
 *
 * @param {object} options
 * @param {import('./cookieJar').CookieJar} options.jar Cookie 罐
 * @param {null | ((params: object, keys: {imgKey: string, subKey: string}) => string)} [options.signer]
 *   WBI 签名函数。签名算法被本机安全策略拦截，默认不提供，此时只使用不需要签名的接口。
 * @param {Function} [options.fetchImpl] 默认 safeFetch，测试时可替换
 * @param {Function} [options.downloadImpl] 默认 safeDownload，测试时可替换
 * @param {Function} [options.now]
 * @param {Function} [options.sleep]
 * @param {Function} [options.log]
 */
function createClient({
  jar,
  signer = null,
  fetchImpl = safeFetch,
  downloadImpl = safeDownload,
  now = Date.now,
  sleep = defaultSleep,
  log = () => {},
} = {}) {
  if (!jar) throw new TypeError('createClient 需要 Cookie 罐（jar）');

  const state = {
    nav: null,
    navAt: 0,
    wbiKeys: null,
    wbiKeysAt: 0,
    preheated: false,
    slots: {
      api: { nextSlot: 0, interval: API_MIN_INTERVAL_MS },
      passport: { nextSlot: 0, interval: API_MIN_INTERVAL_MS },
    },
  };

  /**
   * 分域自适应限速：保证同一域两次请求间至少间隔 slot.interval，支持 AbortSignal 立即中断。
   */
  async function throttle(bucket, signal) {
    throwIfAborted(signal);
    const slot = state.slots[bucket] || state.slots.api;
    const current = now();
    const wait = Math.max(0, slot.nextSlot - current);
    slot.nextSlot = Math.max(slot.nextSlot, current) + slot.interval;
    if (wait > 0) {
      log(`限速等待 ${wait}ms（${bucket}）`);
      await sleep(wait, signal);
      throwIfAborted(signal);
    }
  }

  function applyBackoff(bucket) {
    const slot = state.slots[bucket] || state.slots.api;
    slot.interval = Math.min(API_BACKOFF_MAX_MS, Math.max(2000, slot.interval * 2));
    slot.nextSlot = Math.max(slot.nextSlot, now() + slot.interval);
    log(`触发限流退避（${bucket}），间隔调整为 ${slot.interval}ms`);
  }

  function relaxBackoff(bucket) {
    const slot = state.slots[bucket] || state.slots.api;
    if (slot.interval > API_MIN_INTERVAL_MS) {
      slot.interval = Math.max(API_MIN_INTERVAL_MS, Math.floor(slot.interval * 0.7));
    }
  }

  /** 统一的请求入口：响应里的 Set-Cookie 写入 Cookie 罐后立即落盘（登录凭证不能只留在内存里）。 */
  async function doFetch(url, options) {
    const res = await fetchImpl(url, { ...options, cookieJar: jar });
    jar.save();
    return res;
  }

  /**
   * 调用 B 站接口，返回原始 JSON（包含 code / message / data）。
   * acceptCodes 里的业务码不视为错误（例如未登录时 nav 接口返回 -101）。
   */
  async function callApiRaw(pathname, { params = {}, method = 'GET', base = API_BASE, wbi = false, headers = {}, signal, acceptCodes = [] } = {}) {
    let search = new URLSearchParams(params).toString();
    if (wbi) {
      if (!signer) throw new BiliError(-1, 'WBI signer unavailable', '这个功能需要接口签名支持，但签名模块没有启用。');
      // 签名函数直接返回完整的查询串
      search = signer(params, await getWbiKeys(signal));
    }
    const bucket = base === PASSPORT_BASE ? 'passport' : 'api';
    const url = `${base}${pathname}${search ? `?${search}` : ''}`;
    await preheat(signal);
    await throttle(bucket, signal);
    const res = await doFetch(url, {
      method,
      headers: { Referer: WWW_REFERER, Accept: 'application/json, text/plain, */*', ...headers },
      signal,
    });
    if (res.status === 412) {
      applyBackoff(bucket);
      throw new BiliError(-412, 'HTTP 412', describeBiliError(-412));
    }
    if (res.status < 200 || res.status >= 300) {
      throw new BiliError(res.status, `HTTP ${res.status}`, `B 站接口异常响应（HTTP ${res.status}），请稍后再试。`);
    }
    let json;
    try {
      json = res.json();
    } catch {
      throw new BiliError(-1, 'invalid json', 'B 站接口返回了无法解析的内容，请稍后再试。');
    }
    if (!json || typeof json.code !== 'number') {
      throw new BiliError(-1, 'unexpected response', 'B 站接口返回了意料之外的内容，请稍后再试。');
    }
    if (json.code === -412 || json.code === -352) applyBackoff(bucket);
    else if (json.code === 0) relaxBackoff(bucket);
    if (json.code !== 0) log(`接口 ${pathname} 返回 code=${json.code} ${json.message || ''}`);
    if (json.code !== 0 && !acceptCodes.includes(json.code)) {
      throw new BiliError(json.code, json.message || '', describeBiliError(json.code, json.message));
    }
    return json;
  }

  /** 调用 B 站接口并返回 data 部分。 */
  async function callApi(pathname, options = {}) {
    return (await callApiRaw(pathname, options)).data;
  }

  async function getWbiKeys(signal) {
    if (state.wbiKeys && now() - state.wbiKeysAt < 6 * 60 * 60 * 1000) return state.wbiKeys;
    const nav = await fetchNav({ signal });
    const imgUrl = nav && nav.wbi_img && nav.wbi_img.img_url;
    const subUrl = nav && nav.wbi_img && nav.wbi_img.sub_url;
    if (!imgUrl || !subUrl) throw new BiliError(-1, 'missing wbi keys', '暂时拿不到接口签名密钥，请稍后再试。');
    state.wbiKeys = { imgKey: imgUrl.split('/').pop().split('.')[0], subKey: subUrl.split('/').pop().split('.')[0] };
    state.wbiKeysAt = now();
    return state.wbiKeys;
  }

  /** 读取 nav 接口（登录状态 + 用户信息），结果会缓存一段时间。 */
  async function fetchNav({ force = false, signal } = {}) {
    if (!force && state.nav && now() - state.navAt < NAV_TTL_MS) return state.nav;
    const data = await callApi('/x/web-interface/nav', { signal, acceptCodes: [-101] });
    state.nav = data || {};
    state.navAt = now();
    return state.nav;
  }

  /** 当前登录用户；未登录时返回 { isLogin: false }。 */
  async function getUserInfo({ force = false, signal } = {}) {
    const nav = await fetchNav({ force, signal });
    return { isLogin: Boolean(nav.isLogin), uname: nav.uname || '', face: nav.face || '', mid: nav.mid || 0 };
  }

  function generateBiliUuid() {
    const seg = (len) => crypto.randomBytes(Math.ceil(len / 2)).toString('hex').slice(0, len).toUpperCase();
    const ts = String(now() % 100000).padStart(5, '0');
    return `${seg(8)}-${seg(4)}-${seg(4)}-${seg(4)}-${seg(12)}${ts}infoc`;
  }

  /**
   * 预热：匿名状态下先取一对 buvid Cookie 并补齐 _uuid。B 站对缺少完整浏览器指纹的请求更容易触发 412。
   * 失败不影响主流程。
   */
  async function preheat(signal) {
    if (state.preheated) return;
    state.preheated = true;
    const expireAt = now() + 365 * 24 * 3600 * 1000;
    if (!jar.get('_uuid', 'bilibili.com')) {
      jar.set('_uuid', generateBiliUuid(), { domain: '.bilibili.com', expires: expireAt });
    }
    if (jar.get('buvid3', 'bilibili.com')) {
      jar.save();
      return;
    }
    try {
      const data = await callApi('/x/frontend/finger/spi', { signal });
      if (data && data.b_3 && data.b_4) {
        jar.set('buvid3', data.b_3, { domain: '.bilibili.com', expires: expireAt });
        jar.set('buvid4', data.b_4, { domain: '.bilibili.com', expires: expireAt });
        jar.set('b_nut', String(Math.floor(now() / 1000)), { domain: '.bilibili.com', expires: expireAt });
        jar.save();
      }
    } catch (err) {
      if (isAbortError(err)) throw err;
      log(`预热失败（忽略）：${err.message}`);
    }
  }

  /** 请求任意通过安全校验的地址并按 JSON 解析（例如字幕文件、登录完成后的跨域跳转地址）。 */
  async function fetchJson(url, { headers = {}, signal } = {}) {
    const res = await doFetch(url, { headers: { Referer: WWW_REFERER, ...headers }, signal });
    try {
      return { status: res.status, json: res.json() };
    } catch {
      return { status: res.status, json: null };
    }
  }

  /** 只发一次请求，返回它要跳转到的地址（用于展开 b23.tv 短链）；没有跳转时返回 null。 */
  async function resolveRedirect(url, { signal } = {}) {
    const res = await doFetch(url, { signal, redirect: 'manual', headers: { Referer: WWW_REFERER } });
    return res.location;
  }

  /** 下载文件（字幕 JSON 以外的场景，例如音频流），带进度回调。 */
  function download(url, filePath, { signal, onProgress, headers = {} } = {}) {
    return downloadImpl(url, filePath, {
      headers: { Referer: WWW_REFERER, ...headers },
      cookieJar: jar,
      signal,
      onProgress,
      timeoutMs: 60000,
    });
  }

  /** 清空缓存（登出后调用）。 */
  function reset() {
    state.nav = null;
    state.navAt = 0;
    state.wbiKeys = null;
    state.wbiKeysAt = 0;
  }

  return {
    jar,
    callApi,
    callApiRaw,
    fetchNav,
    getUserInfo,
    preheat,
    fetchJson,
    resolveRedirect,
    download,
    reset,
    /** 是否提供了 WBI 签名函数（决定能否使用需要签名的接口）。 */
    hasSigner: () => Boolean(signer),
  };
}

module.exports = { BiliError, describeBiliError, createClient };
