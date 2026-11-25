'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const store = require('./store');
const { CookieJar } = require('./cookieJar');
const { atomicWriteFileSync } = require('./fsUtil');

/**
 * 第三方平台（抖音 / 小红书）隔离分区会话管理：
 * - 使用 Electron 独立的 persist:<platform> 分区，互不干扰且与 B 站 CookieJar 物理隔离；
 * - 统一使用标准桌面 Chrome User-Agent，避免 Electron UA 触发登录/扫码页风控；
 * - 严格区分“游客访客 Cookie”与“正式登录 Cookie”（排除抖音 passport_csrf_token 与小红书 0300 游客 web_session）；
 * - 受控嗅探器严格不绕过任何验证码或登录墙。
 */
const DESKTOP_CHROME_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36';

const PLATFORMS = Object.freeze({
  douyin: {
    id: 'douyin',
    label: '抖音',
    partition: 'persist:douyin',
    loginUrl: 'https://www.douyin.com/',
    cookieUrl: 'https://www.douyin.com',
    cookieDomains: ['douyin.com', 'iesdouyin.com'],
    // 仅认真正登录态 Cookie，严禁包含访客就会下发的 passport_csrf_token / ttwid / odin_tt
    authCookies: ['sessionid', 'sessionid_ss', 'sid_tt', 'uid_tt', 'sid_guard'],
    oauthPopupHosts: ['douyin.com', 'iesdouyin.com', 'bytedance.com', 'snssdk.com', 'open.weixin.qq.com', 'wx.qq.com', 'graph.qq.com'],
    mediaHostRe: /(?:douyinvod|bytecdn|zjcdn|ibytedtos|snssdk)\./i,
  },
  xiaohongshu: {
    id: 'xiaohongshu',
    label: '小红书',
    partition: 'persist:xiaohongshu',
    loginUrl: 'https://www.xiaohongshu.com/explore',
    cookieUrl: 'https://www.xiaohongshu.com',
    cookieDomains: ['xiaohongshu.com'],
    // 小红书游客访问也会下发 0300... 开头的 web_session 和 a1，必须单独区分正式登录态
    strongAuthCookies: ['id_token', 'customer-sso-sid'],
    oauthPopupHosts: ['xiaohongshu.com', 'open.weixin.qq.com', 'wx.qq.com', 'graph.qq.com'],
    mediaHostRe: /xhscdn\.com/i,
  },
  kuaishou: {
    id: 'kuaishou',
    label: '快手',
    partition: 'persist:kuaishou',
    loginUrl: 'https://www.kuaishou.com/',
    cookieUrl: 'https://www.kuaishou.com',
    cookieDomains: ['kuaishou.com', 'chenzhongtech.com'],
    authCookies: ['kuaishou.server.web_st', 'kuaishou.server.web_ph', 'passToken', 'userId'],
    oauthPopupHosts: ['kuaishou.com', 'chenzhongtech.com', 'open.weixin.qq.com', 'wx.qq.com', 'graph.qq.com'],
    mediaHostRe: /(?:kwaicdn|kwaizt|ecukwai|gifshow|kuaishouzt|yximgs|kwimgs|kuaishou)\./i,
  },
  weixin: {
    id: 'weixin',
    label: '视频号创作者助手',
    partition: 'persist:weixin',
    loginUrl: 'https://channels.weixin.qq.com/',
    cookieUrl: 'https://channels.weixin.qq.com',
    cookieDomains: ['channels.weixin.qq.com', 'weixin.qq.com'],
    authCookies: ['sessionid', 'wxuin', 'finder_username'],
    oauthPopupHosts: ['channels.weixin.qq.com', 'mp.weixin.qq.com', 'open.weixin.qq.com', 'wx.qq.com'],
    mediaHostRe: /(?:finder\.video\.qq|vweixinf\.tc\.qq|wxapp\.tc\.qq|mpvideo\.qpic|res\.wx\.qq)\./i,
  },
});

const activeLoginWindows = new Map();

function getElectron() {
  return require('electron');
}

function getSpec(platform) {
  const spec = PLATFORMS[platform];
  if (!spec) throw new Error(`未知的平台：${platform}`);
  return spec;
}

function getPartitionSession(platform) {
  const spec = getSpec(platform);
  const { session } = getElectron();
  const ses = session.fromPartition(spec.partition);
  if (typeof ses.setUserAgent === 'function') {
    ses.setUserAgent(DESKTOP_CHROME_UA);
  }
  return ses;
}

function hashToken(value) {
  const text = String(value || '').trim();
  if (!text) return '';
  return crypto.createHash('sha256').update(text).digest('hex').slice(0, 16);
}

function isCookieActive(cookie, nowSec = Date.now() / 1000) {
  if (!cookie || typeof cookie.name !== 'string' || !String(cookie.value || '').trim()) return false;
  if (Number.isFinite(cookie.expirationDate) && cookie.expirationDate > 0 && cookie.expirationDate <= nowSec) return false;
  return true;
}

function metaFilePath() {
  return path.join(store.getDataDir(), 'platform-auth.json');
}

function loadPlatformMeta() {
  try {
    const raw = JSON.parse(fs.readFileSync(metaFilePath(), 'utf8'));
    return raw && typeof raw === 'object' ? raw : {};
  } catch {
    return {};
  }
}

function savePlatformMeta(platform, patch) {
  try {
    const file = metaFilePath();
    const all = loadPlatformMeta();
    if (!patch) delete all[platform];
    else all[platform] = { ...(all[platform] || {}), ...patch, updatedAt: Date.now() };
    atomicWriteFileSync(file, JSON.stringify(all, null, 2), { dirMode: 0o700, mode: 0o600 });
  } catch {
    // 忽略元数据写入失败，不影响主流程
  }
}

/**
 * 纯函数：根据该平台分区的 Cookie 列表与已核验的元数据判断是否处于真实登录态。
 * 严格排除抖音访客 passport_csrf_token 与小红书 0300 游客态 web_session。
 */
function evaluatePlatformCookies(platform, cookies = [], savedMeta = null, nowSec = Date.now() / 1000) {
  const spec = getSpec(platform);
  const active = (Array.isArray(cookies) ? cookies : []).filter((c) => isCookieActive(c, nowSec));
  const byName = new Map();
  for (const c of active) {
    if (!byName.has(c.name)) byName.set(c.name, String(c.value).trim());
  }

  if (Array.isArray(spec.authCookies) && spec.authCookies.length) {
    const authCookie = spec.authCookies.find((name) => byName.has(name));
    if (!authCookie) {
      return { platform: spec.id, label: spec.label, loggedIn: false, nickname: '' };
    }
    const tokenHash = hashToken(byName.get(authCookie));
    const nickname = savedMeta && savedMeta.tokenHash === tokenHash ? String(savedMeta.nickname || '') : '';
    return { platform: spec.id, label: spec.label, loggedIn: true, nickname, tokenHash };
  }

  // 小红书：先看强登录凭证（id_token / customer-sso-sid），再校验 web_session 是否为正式登录态
  const strong = spec.strongAuthCookies.find((name) => byName.has(name));
  const webSession = byName.get('web_session') || '';
  const sessionHash = hashToken(webSession);
  if (strong) {
    const nickname = savedMeta && savedMeta.nickname ? String(savedMeta.nickname) : '';
    return { platform: spec.id, label: spec.label, loggedIn: true, nickname, tokenHash: sessionHash || hashToken(byName.get(strong)) };
  }
  if (!webSession) {
    return { platform: spec.id, label: spec.label, loggedIn: false, nickname: '' };
  }
  // 曾在登录窗口内经 __INITIAL_STATE__ 实测确认过的正式会话指纹
  if (savedMeta && savedMeta.verifiedLoggedIn && savedMeta.tokenHash && savedMeta.tokenHash === sessionHash) {
    return { platform: spec.id, label: spec.label, loggedIn: true, nickname: String(savedMeta.nickname || ''), tokenHash: sessionHash };
  }
  // 小红书游客态 web_session 固定以 0300 开头；正式用户登录后签发 0400 开头
  if (webSession.startsWith('0300')) {
    return { platform: spec.id, label: spec.label, loggedIn: false, nickname: '' };
  }
  if (webSession.startsWith('0400')) {
    const nickname = savedMeta && savedMeta.nickname ? String(savedMeta.nickname) : '';
    return { platform: spec.id, label: spec.label, loggedIn: true, nickname, tokenHash: sessionHash };
  }
  return { platform: spec.id, label: spec.label, loggedIn: false, nickname: '' };
}

async function flushSessionCookies(ses) {
  try {
    if (ses && ses.cookies && typeof ses.cookies.flushStore === 'function') {
      await ses.cookies.flushStore();
    }
  } catch {
    // 忽略刷盘异常
  }
}

async function getPlatformCookies(platform) {
  const spec = getSpec(platform);
  const ses = getPartitionSession(platform);
  const all = await ses.cookies.get({});
  return all.filter((c) => {
    const host = String(c.domain || '').replace(/^\./, '').toLowerCase();
    return spec.cookieDomains.some((suffix) => host === suffix || host.endsWith(`.${suffix}`));
  });
}

/**
 * 在线二次核验抖音登录态并拉取昵称（使用隔离分区的 ses.fetch）。
 * 网络不可达时返回 { verified: false }，不影响本地严格 Cookie 判定。
 */
async function verifyDouyinOnline(ses, { timeoutMs = 5000 } = {}) {
  if (!ses || typeof ses.fetch !== 'function') return { verified: false };
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const res = await ses.fetch('https://www.douyin.com/aweme/v1/web/user/profile/self/?device_platform=webapp&aid=6383', {
      headers: {
        'User-Agent': DESKTOP_CHROME_UA,
        Referer: 'https://www.douyin.com/',
        Accept: 'application/json, text/plain, */*',
      },
      signal: ac.signal,
    });
    if (!res.ok) return { verified: false };
    const json = await res.json().catch(() => null);
    if (!json || typeof json !== 'object') return { verified: false };
    if (json.status_code === 0 && json.user && (json.user.nickname || json.user.uid)) {
      return { verified: true, loggedIn: true, nickname: String(json.user.nickname || '').trim() };
    }
    if (json.status_code === 8 || json.user === null) {
      return { verified: true, loggedIn: false, nickname: '' };
    }
    return { verified: false };
  } catch {
    return { verified: false };
  } finally {
    clearTimeout(timer);
  }
}

/** 查询某个平台分区是否处于真实登录态（支持可选在线核验）。 */
async function getPlatformStatus(platform, { verifyOnline = false } = {}) {
  const spec = getSpec(platform);
  try {
    const ses = getPartitionSession(platform);
    const cookies = await getPlatformCookies(platform);
    const savedMeta = loadPlatformMeta()[platform] || null;
    const local = evaluatePlatformCookies(platform, cookies, savedMeta);

    if (platform === 'douyin' && verifyOnline && local.loggedIn) {
      const online = await verifyDouyinOnline(ses);
      if (online.verified) {
        if (!online.loggedIn) {
          savePlatformMeta(platform, null);
          return { platform: spec.id, label: spec.label, loggedIn: false, nickname: '' };
        }
        if (online.nickname) {
          savePlatformMeta(platform, { verifiedLoggedIn: true, nickname: online.nickname, tokenHash: local.tokenHash || '' });
        }
        return { platform: spec.id, label: spec.label, loggedIn: true, nickname: online.nickname || local.nickname || '' };
      }
    }

    return { platform: spec.id, label: spec.label, loggedIn: local.loggedIn, nickname: local.nickname || '' };
  } catch {
    return { platform: spec.id, label: spec.label, loggedIn: false, nickname: '' };
  }
}

/** 读取该平台分区的 Cookie 请求头字符串，仅用于请求同一平台官方域名。 */
async function getCookieHeader(platform, url) {
  const spec = getSpec(platform);
  try {
    const ses = getPartitionSession(platform);
    const cookies = await ses.cookies.get({ url: url || spec.cookieUrl });
    return cookies
      .filter((c) => isCookieActive(c))
      .map((c) => `${c.name}=${c.value}`)
      .join('; ');
  } catch {
    return '';
  }
}

/**
 * 构造只包含该平台官方域名 Cookie 的临时 CookieJar，供 safeFetch / safeDownload 安全按域发送，
 * 避免重定向至第三方或 CDN 时泄漏登录凭证。
 */
async function getPlatformCookieJar(platform) {
  const spec = getSpec(platform);
  const jar = new CookieJar();
  try {
    const cookies = await getPlatformCookies(platform);
    const nowSec = Date.now() / 1000;
    for (const c of cookies) {
      if (!isCookieActive(c, nowSec)) continue;
      const domain = c.domain || `.${spec.cookieDomains[0]}`;
      const expires = Number.isFinite(c.expirationDate) && c.expirationDate > 0 ? Math.round(c.expirationDate * 1000) : null;
      jar.set(c.name, c.value, { domain, path: c.path || '/', expires, secure: Boolean(c.secure) });
      // 抖音分享页在 iesdouyin.com，将 .douyin.com 会话 Cookie 同步映射至 .iesdouyin.com
      if (platform === 'douyin' && domain.endsWith('douyin.com') && !domain.endsWith('iesdouyin.com')) {
        jar.set(c.name, c.value, { domain: '.iesdouyin.com', path: '/', expires, secure: Boolean(c.secure) });
      }
    }
  } catch {
    // 忽略读取异常，返回空 CookieJar
  }
  return jar;
}

/** 清除该平台的登录分区数据与本地校验元数据。 */
async function clearPlatformSession(platform) {
  const ses = getPartitionSession(platform);
  await ses.clearStorageData();
  await flushSessionCookies(ses);
  savePlatformMeta(platform, null);
  return { ok: true };
}

function isAllowedPopupUrl(spec, rawUrl) {
  try {
    const u = new URL(rawUrl);
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return false;
    const host = u.hostname.toLowerCase();
    return spec.oauthPopupHosts.some((suffix) => host === suffix || host.endsWith(`.${suffix}`));
  } catch {
    return false;
  }
}

/** 在小红书登录窗口内读取页面权威登录态（__INITIAL_STATE__.user）。 */
async function probeXhsPageAuth(win) {
  if (!win || win.isDestroyed()) return null;
  try {
    return await win.webContents.executeJavaScript(
      `(() => {
        try {
          const s = window.__INITIAL_STATE__;
          const u = s && s.user;
          if (!u) return null;
          const rawLogged = u.loggedIn && typeof u.loggedIn === 'object' ? (u.loggedIn._value ?? u.loggedIn.value) : u.loggedIn;
          const info = u.userInfo && typeof u.userInfo === 'object' ? (u.userInfo._rawValue ?? u.userInfo._value ?? u.userInfo.value ?? u.userInfo) : null;
          const guest = info ? info.guest : null;
          const nickname = info && typeof info.nickname === 'string' ? info.nickname.trim() : '';
          const userId = info && info.user_id ? String(info.user_id) : '';
          const loggedIn = rawLogged === true || (guest === false && Boolean(userId || nickname));
          return { loggedIn, nickname, userId, guest };
        } catch {
          return null;
        }
      })()`,
      true,
    );
  } catch {
    return null;
  }
}

/**
 * 打开官方网页登录窗口，让用户本人正常完成登录：
 * - 单实例复用，避免连点弹出多个窗口；
 * - 独立居中展示（不强绑 parent，避免在 macOS 上与设置模态 <dialog> 争抢层级）；
 * - 实时自动感应登录成功：写盘 Cookie、记录昵称、1.2 秒后自动关窗并返回结果；
 * - 若用户本来已登录（点“重新登录”换号），不会误自动关窗，等用户切完号关闭窗口即可。
 */
async function openLoginWindow(platform, parentWindow = null) {
  const spec = getSpec(platform);
  const existing = activeLoginWindows.get(platform);
  if (existing && existing.win && !existing.win.isDestroyed()) {
    if (existing.win.isMinimized()) existing.win.restore();
    existing.win.show();
    existing.win.focus();
    return existing.promise;
  }

  const { BrowserWindow } = getElectron();
  const ses = getPartitionSession(platform);
  const initialStatus = await getPlatformStatus(platform, { verifyOnline: true });
  const wasAlreadyLoggedIn = Boolean(initialStatus.loggedIn);

  let resolvePromise;
  const promise = new Promise((resolve) => {
    resolvePromise = resolve;
  });

  // 计算居中于主窗口的位置，而不设置 parent（避免与 <dialog showModal()> 产生焦点/层级问题）
  const width = 1080;
  const height = 740;
  const winOpts = {
    width,
    height,
    minWidth: 820,
    minHeight: 600,
    autoHideMenuBar: true,
    title: `${spec.label}网页登录（请在页面内扫码或手机登录）`,
    webPreferences: {
      session: ses,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  };
  if (parentWindow && !parentWindow.isDestroyed()) {
    try {
      const b = parentWindow.getBounds();
      winOpts.x = Math.round(b.x + (b.width - width) / 2);
      winOpts.y = Math.round(b.y + (b.height - height) / 2);
    } catch {
      // 忽略边界读取异常
    }
  }

  const win = new BrowserWindow(winOpts);
  activeLoginWindows.set(platform, { win, promise });

  // 允许微信扫码等官方 OAuth 弹窗共享同一隔离 session
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (!isAllowedPopupUrl(spec, url)) return { action: 'deny' };
    return {
      action: 'allow',
      overrideBrowserWindowOptions: {
        width: 560,
        height: 640,
        autoHideMenuBar: true,
        webPreferences: {
          session: ses,
          contextIsolation: true,
          nodeIntegration: false,
          sandbox: true,
        },
      },
    };
  });

  win.webContents.on('did-fail-load', (_event, errorCode, errorDesc, validatedUrl, isMainFrame) => {
    if (!isMainFrame || errorCode === -3 || win.isDestroyed()) return;
    const html = `<!doctype html><meta charset="utf-8"><body style="font-family:-apple-system,'Microsoft YaHei',sans-serif;padding:48px;background:#faf7f2;color:#222">
      <h2>无法打开${spec.label}登录页</h2>
      <p style="color:#666">网络错误（${errorCode}：${String(errorDesc || '').replace(/[<>&"]/g, '')}）</p>
      <p style="color:#666;font-size:13px">${String(validatedUrl || '').replace(/[<>&"]/g, '')}</p>
      <button onclick="location.href='${spec.loginUrl}'" style="padding:8px 18px;font-size:14px;cursor:pointer">重新加载</button>
    </body>`;
    win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`).catch(() => {});
  });

  let autoClosing = false;
  let pollBusy = false;
  let detectedStatus = null;

  const checkLoginSuccess = async () => {
    if (pollBusy || autoClosing || win.isDestroyed()) return;
    pollBusy = true;
    try {
      const cookies = await getPlatformCookies(platform);
      if (platform === 'douyin') {
        const local = evaluatePlatformCookies('douyin', cookies, loadPlatformMeta().douyin);
        if (!local.loggedIn) return;
        const online = await verifyDouyinOnline(ses);
        if (online.verified && !online.loggedIn) return;
        const nickname = (online.verified && online.nickname) || local.nickname || '';
        savePlatformMeta('douyin', { verifiedLoggedIn: true, nickname, tokenHash: local.tokenHash || '' });
        detectedStatus = { platform: 'douyin', label: spec.label, loggedIn: true, nickname };
      } else if (platform === 'xiaohongshu') {
        const pageAuth = await probeXhsPageAuth(win);
        const webSessionCookie = cookies.find((c) => c.name === 'web_session' && isCookieActive(c));
        const tokenHash = webSessionCookie ? hashToken(webSessionCookie.value) : '';
        const local = evaluatePlatformCookies('xiaohongshu', cookies, loadPlatformMeta().xiaohongshu);
        const isConfirmed = Boolean((pageAuth && pageAuth.loggedIn) || local.loggedIn);
        if (!isConfirmed) return;
        const nickname = (pageAuth && pageAuth.nickname) || local.nickname || '';
        savePlatformMeta('xiaohongshu', { verifiedLoggedIn: true, nickname, tokenHash });
        detectedStatus = { platform: 'xiaohongshu', label: spec.label, loggedIn: true, nickname };
      } else {
        const local = evaluatePlatformCookies(platform, cookies, loadPlatformMeta()[platform]);
        if (!local.loggedIn) return;
        savePlatformMeta(platform, { verifiedLoggedIn: true, nickname: local.nickname || '', tokenHash: local.tokenHash || '' });
        detectedStatus = { platform, label: spec.label, loggedIn: true, nickname: local.nickname || '' };
      }

      if (!wasAlreadyLoggedIn && detectedStatus && detectedStatus.loggedIn) {
        autoClosing = true;
        clearInterval(pollTimer);
        await flushSessionCookies(ses);
        if (!win.isDestroyed()) {
          const suffix = detectedStatus.nickname ? `（${detectedStatus.nickname}）` : '';
          win.setTitle(`已成功登录${spec.label}${suffix}，窗口即将自动关闭…`);
          setTimeout(() => {
            if (!win.isDestroyed()) win.close();
          }, 1200);
        }
      }
    } finally {
      pollBusy = false;
    }
  };

  const pollTimer = setInterval(checkLoginSuccess, 1500);
  win.webContents.on('did-finish-load', () => {
    setTimeout(checkLoginSuccess, 900);
  });

  win.on('closed', async () => {
    clearInterval(pollTimer);
    activeLoginWindows.delete(platform);
    await flushSessionCookies(ses);
    const finalStatus = detectedStatus && detectedStatus.loggedIn ? detectedStatus : await getPlatformStatus(platform, { verifyOnline: true });
    resolvePromise(finalStatus);
  });

  win.loadURL(spec.loginUrl, { userAgent: DESKTOP_CHROME_UA }).catch(() => {});
  return promise;
}

/**
 * 受控的隔离分区页面媒体读取器：
 * 仅在轻量直连无法拿到视频流时调用，使用同一用户登录分区加载官方页面并记录页面正常请求的媒体直链。
 * 若页面检测到验证拦截则直接退出返回 null，绝不自动绕过验证码。
 */
async function sniffMediaWithSession(platform, pageUrl, { signal, timeoutMs = 15000 } = {}) {
  const spec = getSpec(platform);
  const { BrowserWindow } = getElectron();
  const ses = getPartitionSession(platform);

  return new Promise((resolve) => {
    let settled = false;
    const mediaUrls = [];
    let win = null;
    let timer = null;

    const finish = (value) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
      try {
        ses.webRequest.onBeforeRequest(null);
      } catch {
        // 忽略清理异常
      }
      if (win && !win.isDestroyed()) win.destroy();
      resolve(value);
    };

    const onAbort = () => finish(null);
    if (signal) {
      if (signal.aborted) {
        resolve(null);
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }

    ses.webRequest.onBeforeRequest((details, callback) => {
      try {
        const u = details.url || '';
        if (
          spec.mediaHostRe.test(u) &&
          (/\.(?:mp4|m4a|m4s|flv)(?:\?|$)/i.test(u) || /\/video\/tos\/|mime_type=video|stream/i.test(u)) &&
          !mediaUrls.includes(u)
        ) {
          mediaUrls.push(u);
        }
      } catch {
        // 忽略匹配异常
      }
      callback({ cancel: false });
    });

    win = new BrowserWindow({
      width: 1200,
      height: 800,
      show: false,
      webPreferences: {
        session: ses,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    });
    win.webContents.setAudioMuted(true);

    timer = setTimeout(() => finish(mediaUrls.length ? { mediaUrls } : null), timeoutMs);

    win.webContents.on('did-finish-load', async () => {
      try {
        await new Promise((r) => setTimeout(r, 2500));
        if (settled || !win || win.isDestroyed()) return;
        const info = await win.webContents.executeJavaScript(
          `(() => {
            const url = location.href || '';
            const text = document.body ? document.body.innerText.slice(0, 800) : '';
            const title = (document.title || '').replace(/\\s*[-_|]\\s*(抖音|小红书).*$/, '').trim();
            const videos = Array.from(document.querySelectorAll('video, video source')).map((el) => el.src || el.currentSrc || '').filter((u) => /^https?:\\/\\//.test(u));
            // 排除正常页面里的“获取验证码”登录按钮，仅在真正风控页/强登录墙且无视频时判为 blocked
            const isVerifyUrl = /\\/(?:verify|captcha|login)(?:[/?#]|$)/i.test(url);
            const hasHardBlockText = /滑动验证|安全验证|完成以下验证|请完成验证|当前笔记暂时无法浏览|请先登录后查看/.test(text);
            const blocked = videos.length === 0 && (isVerifyUrl || hasHardBlockText);
            return { blocked, title, videos };
          })()`,
          true,
        );
        const merged = [...(info && Array.isArray(info.videos) ? info.videos : []), ...mediaUrls].filter(Boolean);
        if (info && info.blocked && merged.length === 0) {
          finish(null);
          return;
        }
        finish(merged.length ? { title: (info && info.title) || '', mediaUrls: Array.from(new Set(merged)) } : null);
      } catch {
        finish(mediaUrls.length ? { mediaUrls } : null);
      }
    });

    win.loadURL(pageUrl, { userAgent: DESKTOP_CHROME_UA }).catch(() => finish(null));
  });
}

module.exports = {
  DESKTOP_CHROME_UA,
  PLATFORMS,
  hashToken,
  isCookieActive,
  evaluatePlatformCookies,
  getPlatformStatus,
  getCookieHeader,
  getPlatformCookieJar,
  clearPlatformSession,
  openLoginWindow,
  sniffMediaWithSession,
};
