'use strict';

const QRCode = require('qrcode');
const { PASSPORT_BASE } = require('./config');
const { BiliError, describeBiliError } = require('./client');
const { sleep, throwIfAborted } = require('./util');

// B 站二维码有效期是 180 秒，这里提前几秒判定过期，避免在过期边缘一直轮询
const QR_TTL_MS = 172000;
const POLL_INTERVAL_MS = 3000;
// 真实接口 /x/passport-login/web/qrcode/poll 的业务状态码位于 data.code：
// 0=登录成功, 86101=未扫码, 86090=已扫码未确认, 86038=二维码已失效
const POLL_CODE = Object.freeze({ SUCCESS: 0, WAITING: 86101, SCANNED: 86090, EXPIRED: 86038 });
const COOKIE_QUERY_KEYS = ['SESSDATA', 'bili_jct', 'DedeUserID', 'DedeUserID__ckMd5'];

async function renderQrDataUrl(url) {
  return QRCode.toDataURL(url, {
    margin: 1,
    width: 240,
    errorCorrectionLevel: 'M',
    color: { dark: '#141414', light: '#ffffff' },
  });
}

/** 若跨域回调 URL 中带有登录凭证参数而响应头未种全，补种到 .bilibili.com 域下。 */
function hydrateCookiesFromCrossUrl(jar, rawUrl) {
  if (!jar || typeof rawUrl !== 'string' || !rawUrl) return;
  try {
    const parsed = new URL(rawUrl);
    const expiresSec = Number(parsed.searchParams.get('Expires'));
    const expires = Number.isFinite(expiresSec) && expiresSec > 0 ? expiresSec * 1000 : Date.now() + 180 * 24 * 3600 * 1000;
    let changed = false;
    for (const key of COOKIE_QUERY_KEYS) {
      const value = parsed.searchParams.get(key);
      if (value && !jar.get(key, 'bilibili.com')) {
        jar.set(key, value, { domain: '.bilibili.com', expires, secure: key === 'SESSDATA' });
        changed = true;
      }
    }
    if (changed) jar.save();
  } catch {
    // URL 不可解析时忽略
  }
}

/** 登录成功后的收尾：补种跨域 Cookie，并确认登录状态确实生效。 */
async function finishLogin(client, data, { onStatus, signal }) {
  // 登录凭证（SESSDATA 等）通常已经在轮询响应的 Set-Cookie 里写进了 Cookie 罐。
  // B 站新版接口的跳转地址在 data.url（旧版叫 redirect_url），访问它等同于网页版登录最后一步。
  const crossUrl = data && ((typeof data.url === 'string' && data.url) || (typeof data.redirect_url === 'string' && data.redirect_url));
  if (crossUrl) {
    hydrateCookiesFromCrossUrl(client.jar, crossUrl);
    try {
      await client.fetchJson(crossUrl, { signal });
    } catch (err) {
      if (err && err.name === 'AbortError') throw err;
      // 跨域域可能不在白名单或返回非 JSON，不致命，登录状态以下面的 nav 接口为准
    }
  }
  const user = await client.getUserInfo({ force: true, signal });
  if (!user.isLogin) {
    throw new BiliError(-101, '登录状态未生效', '扫码已确认，但登录状态没有生效，请重新扫码。');
  }
  onStatus?.({ state: 'success', message: `已登录：${user.uname}`, user });
  return user;
}

/**
 * 扫码登录：生成二维码 → 轮询扫码状态 → 登录凭证写入 Cookie 罐 → 确认登录。
 * 二维码过期会自动重新生成，最多 maxRegenerations 次。
 *
 * @param {object} client createClient 返回的接口客户端
 * @param {object} [options]
 * @param {(qr: {url: string, imageDataUrl: string, expiresAt: number}) => void} [options.onQr]
 * @param {(status: {state: string, message: string, user?: object}) => void} [options.onStatus]
 * @param {AbortSignal} [options.signal]
 * @param {Function} [options.now]
 * @param {Function} [options.sleep] 可注入以加速测试
 * @returns {Promise<{isLogin: boolean, uname: string, face: string, mid: number}>}
 */
async function qrLogin(
  client,
  { onQr, onStatus, signal, now = Date.now, sleep: sleepImpl = sleep, pollIntervalMs = POLL_INTERVAL_MS, maxRegenerations = 3 } = {},
) {
  let regenerations = 0;
  for (;;) {
    throwIfAborted(signal);
    // 这个接口只接受 GET（用 POST 会被拒绝：Method Not Allowed）
    const qr = await client.callApi('/x/passport-login/web/qrcode/generate', { base: PASSPORT_BASE, signal });
    if (!qr || !qr.url || !qr.qrcode_key) {
      throw new BiliError(-1, '二维码生成失败', 'B 站没有返回登录二维码，请稍后重试。');
    }
    const expiresAt = now() + QR_TTL_MS;
    onQr?.({ url: qr.url, imageDataUrl: await renderQrDataUrl(qr.url), expiresAt });
    onStatus?.({ state: 'waiting', message: '请用手机 B 站 App 扫描二维码' });

    // pollQr 成功时返回用户信息对象，过期时返回字符串 'expired'
    const outcome = await pollQr(client, qr.qrcode_key, { expiresAt, onStatus, signal, now, sleep: sleepImpl, pollIntervalMs });
    if (outcome !== 'expired') return outcome;

    regenerations += 1;
    if (regenerations > maxRegenerations) {
      onStatus?.({ state: 'expired', message: '二维码已过期，请点击“刷新二维码”后重新扫码' });
      throw new BiliError(POLL_CODE.EXPIRED, '二维码已过期', describeBiliError(POLL_CODE.EXPIRED));
    }
  }
}

async function pollQr(client, qrcodeKey, { expiresAt, onStatus, signal, now, sleep: sleepImpl, pollIntervalMs }) {
  while (now() < expiresAt) {
    await sleepImpl(pollIntervalMs, signal);
    throwIfAborted(signal);
    const poll = await client.callApiRaw('/x/passport-login/web/qrcode/poll', {
      params: { qrcode_key: qrcodeKey, source: 'main-fe-header' },
      base: PASSPORT_BASE,
      signal,
      acceptCodes: [POLL_CODE.WAITING, POLL_CODE.SCANNED, POLL_CODE.EXPIRED],
    });
    if (poll.code !== 0) {
      throw new BiliError(poll.code, poll.message, describeBiliError(poll.code, poll.message));
    }
    const data = poll.data && typeof poll.data === 'object' ? poll.data : {};
    const statusCode = typeof data.code === 'number' ? data.code : POLL_CODE.SUCCESS;
    const statusMsg = data.message || poll.message || '';

    if (statusCode === POLL_CODE.SUCCESS) return finishLogin(client, data, { onStatus, signal });
    if (statusCode === POLL_CODE.SCANNED) {
      onStatus?.({ state: 'scanned', message: '已扫码，请在手机上点击“确认登录”' });
    } else if (statusCode === POLL_CODE.EXPIRED) {
      return 'expired';
    } else if (statusCode !== POLL_CODE.WAITING) {
      throw new BiliError(statusCode, statusMsg, describeBiliError(statusCode, statusMsg));
    }
  }
  return 'expired';
}

/** 退出登录：清空本地保存的登录凭证。 */
function logout(client) {
  client.jar.clear();
  client.jar.save();
  client.reset();
}

module.exports = { qrLogin, logout, finishLogin, renderQrDataUrl, POLL_CODE, QR_TTL_MS };
