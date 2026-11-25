'use strict';

const { safeFetch, safeDownload, isAbortError } = require('../safeFetch');
const { MOBILE_USER_AGENT } = require('../config');
const { formatDuration } = require('../video');

const DOUYIN_SHORT_RE = /https?:\/\/v\.douyin\.com\/[A-Za-z0-9_-]+\/?/i;
const DOUYIN_URL_RE = /https?:\/\/(?:www\.|m\.)?(?:douyin|iesdouyin)\.com\/[^\s"'<>]+/i;
const AWEME_ID_RE = /(?:\/video\/|\/note\/|\/share\/video\/|[?&]modal_id=)(\d{15,22})/;

function isDouyinInput(text) {
  const raw = String(text || '');
  return DOUYIN_SHORT_RE.test(raw) || DOUYIN_URL_RE.test(raw);
}

/**
 * 解析抖音链接或 App 分享文本。
 * @returns {{ kind: 'short', shortUrl: string } | { kind: 'id', awemeId: string, originalUrl: string }}
 */
function parseDouyinInput(text) {
  const raw = String(text || '').trim();
  const short = raw.match(DOUYIN_SHORT_RE);
  if (short) return { kind: 'short', shortUrl: short[0] };

  const full = raw.match(DOUYIN_URL_RE);
  if (full) {
    const idMatch = full[0].match(AWEME_ID_RE);
    if (idMatch) {
      return { kind: 'id', awemeId: idMatch[1], originalUrl: `https://www.douyin.com/video/${idMatch[1]}` };
    }
  }
  return null;
}

/** 从 script 文本里按括号平衡截取赋值的 JSON 对象。 */
function extractJsonAfterMarker(html, marker) {
  const idx = html.indexOf(marker);
  if (idx < 0) return null;
  const start = html.indexOf('{', idx + marker.length);
  if (start < 0) return null;
  let depth = 0;
  let inStr = false;
  let quote = '';
  let escaped = false;
  for (let i = start; i < html.length; i += 1) {
    const ch = html[i];
    if (inStr) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === quote) inStr = false;
      continue;
    }
    if (ch === '"' || ch === "'") {
      inStr = true;
      quote = ch;
    } else if (ch === '{') {
      depth += 1;
    } else if (ch === '}') {
      depth -= 1;
      if (depth === 0) {
        try {
          return JSON.parse(html.slice(start, i + 1));
        } catch {
          return null;
        }
      }
    }
  }
  return null;
}

/** 把抖音带水印地址 playwm 转为无水印 play，并升级 http -> https。 */
function normalizePlayUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return '';
  let url = rawUrl.trim();
  if (url.startsWith('//')) url = `https:${url}`;
  else if (url.startsWith('http://')) url = `https://${url.slice(7)}`;
  return url.replace('/playwm/', '/play/');
}

/** 从抖音分享页 HTML 的 _ROUTER_DATA 中提取视频元信息与无水印播放地址。 */
function parseRouterDataFromHtml(html, fallbackId = '') {
  const data = extractJsonAfterMarker(String(html || ''), 'window._ROUTER_DATA');
  if (!data || !data.loaderData || typeof data.loaderData !== 'object') return null;

  let item = null;
  for (const val of Object.values(data.loaderData)) {
    const list = val && val.videoInfoRes && Array.isArray(val.videoInfoRes.item_list) ? val.videoInfoRes.item_list : null;
    if (list && list[0]) {
      item = list[0];
      break;
    }
  }
  if (!item) return null;

  const awemeId = String(item.aweme_id || fallbackId || '');
  const title = String(item.desc || '抖音视频').replace(/\s+/g, ' ').trim() || '抖音视频';
  const author = String((item.author && item.author.nickname) || '抖音作者').trim();
  const coverList = (item.video && item.video.cover && item.video.cover.url_list) || [];
  const pic = coverList[0] ? normalizePlayUrl(coverList[0]) : '';
  const rawDuration = Number(item.duration || (item.video && item.video.duration) || 0);
  const duration = rawDuration > 1000 ? Math.round(rawDuration / 1000) : Math.round(rawDuration);

  const rawUrls = [];
  const playAddr = item.video && item.video.play_addr;
  if (playAddr && Array.isArray(playAddr.url_list)) rawUrls.push(...playAddr.url_list);
  const bitRates = item.video && Array.isArray(item.video.bit_rate) ? item.video.bit_rate : [];
  for (const br of bitRates) {
    if (br && br.play_addr && Array.isArray(br.play_addr.url_list)) rawUrls.push(...br.play_addr.url_list);
  }

  const qualityCandidates = [];
  const pushQuality = (label, urls, { width = 0, height = 0, bitrate = 0, codec = 'avc', codecLabel = 'H.264', size = 0 } = {}) => {
    const cleaned = (Array.isArray(urls) ? urls : []).map(normalizePlayUrl).filter(Boolean);
    if (!cleaned.length) return;
    qualityCandidates.push({
      label,
      width: Number(width) || 0,
      height: Number(height) || 0,
      bitrate: Number(bitrate) || 0,
      codec,
      codecLabel,
      estimatedBytes: Number(size) || (bitrate > 0 && duration > 0 ? Math.round((bitrate * duration) / 8) : 0),
      urls: [...new Set(cleaned)],
      watermarkFree: true,
    });
  };

  for (const br of bitRates) {
    if (!br || !br.play_addr || !Array.isArray(br.play_addr.url_list)) continue;
    const width = Number(br.play_addr.width || (item.video && item.video.width) || 0);
    const height = Number(br.play_addr.height || (item.video && item.video.height) || 0);
    const isH265 = br.is_h265 === 1 || br.is_bytevc1 === 1;
    const shortSide = Math.min(width || 0, height || 0) || height || width;
    const gearText = String(br.gear_name || '');
    const resLabel = shortSide >= 1080 ? '1080P 原画' : shortSide >= 720 ? '720P 高清' : shortSide >= 540 ? '540P 标清' : gearText || '原画';
    pushQuality(resLabel, br.play_addr.url_list, {
      width,
      height,
      bitrate: Number(br.bit_rate) || 0,
      codec: isH265 ? 'hevc' : 'avc',
      codecLabel: isH265 ? 'H.265' : 'H.264',
      size: Number(br.play_addr.data_size) || 0,
    });
  }

  if (playAddr && Array.isArray(playAddr.url_list)) {
    const width = Number(playAddr.width || (item.video && item.video.width) || 0);
    const height = Number(playAddr.height || (item.video && item.video.height) || 0);
    const shortSide = Math.min(width || 0, height || 0) || height || width;
    const resLabel = shortSide >= 1080 ? '1080P 原画' : shortSide >= 720 ? '720P 高清' : '原生无水印原画';
    pushQuality(resLabel, playAddr.url_list, {
      width,
      height,
      bitrate: 0,
      codec: 'avc',
      codecLabel: 'H.264',
      size: Number(playAddr.data_size) || 0,
    });
  }

  // 下载视频优先最高分辨率 / 最高码率无水印原流
  qualityCandidates.sort((a, b) => {
    const pxDiff = b.width * b.height - a.width * a.height;
    if (pxDiff !== 0) return pxDiff;
    if (b.bitrate !== a.bitrate) return b.bitrate - a.bitrate;
    return (b.codec === 'avc' ? 1 : 0) - (a.codec === 'avc' ? 1 : 0);
  });
  const seenQualityUrl = new Set();
  const videoQualities = [];
  for (const q of qualityCandidates) {
    const primary = q.urls[0];
    if (!primary || seenQualityUrl.has(primary)) continue;
    seenQualityUrl.add(primary);
    videoQualities.push({
      id: `dy-${videoQualities.length}-${q.codec}`,
      quality: q.label,
      width: q.width,
      height: q.height,
      bandwidth: q.bitrate,
      codec: q.codec,
      codecLabel: q.codecLabel,
      codecDesc: q.codec === 'hevc' ? '体积更小' : '通用兼容',
      estimatedBytes: q.estimatedBytes,
      urls: q.urls,
      watermarkFree: true,
    });
  }

  const seen = new Set();
  const videoUrls = [];
  for (const candidate of rawUrls) {
    const cleaned = normalizePlayUrl(candidate);
    if (cleaned && !seen.has(cleaned)) {
      seen.add(cleaned);
      videoUrls.push(cleaned);
    }
  }

  const rawImages = Array.isArray(item.images) ? item.images : [];
  const imageSeen = new Set();
  const imageUrls = [];
  for (const img of rawImages) {
    if (!img || typeof img !== 'object') continue;
    const candidates = [
      ...(Array.isArray(img.download_url_list) ? img.download_url_list : []),
      ...(Array.isArray(img.url_list) ? img.url_list : []),
    ];
    const picked = candidates.map(normalizePlayUrl).find((u) => u && !imageSeen.has(u));
    if (picked) {
      imageSeen.add(picked);
      imageUrls.push(picked);
    }
  }

  const isImageNote = rawImages.length > 0 && videoUrls.length === 0;
  return {
    awemeId,
    title,
    author,
    pic: pic || imageUrls[0] || '',
    duration,
    durationText: formatDuration(duration),
    pageUrl: awemeId ? `https://www.douyin.com/video/${awemeId}` : '',
    videoUrls,
    videoQualities,
    imageUrls,
    isImageNote,
  };
}

/** 展开抖音短链得到 awemeId（最多 3 跳）。 */
async function resolveDouyinShortUrl(shortUrl, { fetchImpl = safeFetch, signal, maxHops = 3 } = {}) {
  let current = shortUrl;
  for (let hop = 0; hop < maxHops; hop += 1) {
    const res = await fetchImpl(current, {
      redirect: 'manual',
      headers: { 'User-Agent': MOBILE_USER_AGENT },
      signal,
      timeoutMs: 15000,
    });
    const loc = res.location;
    if (!loc) break;
    const match = loc.match(AWEME_ID_RE);
    if (match) return match[1];
    if (!DOUYIN_SHORT_RE.test(loc) && !DOUYIN_URL_RE.test(loc)) break;
    current = loc;
  }
  return null;
}

/** 请求抖音分享页并解析视频信息与播放流；支持外部注入平台 CookieJar 或浏览器兜底。 */
async function fetchDouyinVideo(
  input,
  {
    fetchImpl = safeFetch,
    cookieJar = null,
    cookieHeader = '',
    fallbackSniff = null,
    allowImageNote = false,
    signal,
    onEvent = () => {},
  } = {},
) {
  const parsed = parseDouyinInput(input);
  if (!parsed) throw new Error('未能识别这条抖音链接，请粘贴抖音分享口令或完整视频链接。');

  let awemeId = parsed.kind === 'id' ? parsed.awemeId : null;
  if (parsed.kind === 'short') {
    onEvent('parse', 'progress', '展开抖音短链接');
    awemeId = await resolveDouyinShortUrl(parsed.shortUrl, { fetchImpl, signal });
  }
  if (!awemeId) {
    const err = new Error('无法从这条抖音短链解析出视频 ID，请检查链接是否有效或已失效。');
    err.code = 'DOUYIN_PARSE_FAILED';
    throw err;
  }
  onEvent('parse', 'done', `抖音 ${awemeId.slice(-6)}`);

  onEvent('video', 'start', '获取抖音视频信息');
  const shareUrl = `https://www.iesdouyin.com/share/video/${awemeId}/`;
  const headers = {
    'User-Agent': MOBILE_USER_AGENT,
    Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    'Accept-Language': 'zh-CN,zh;q=0.9',
  };
  if (cookieHeader && !cookieJar) headers.Cookie = cookieHeader;

  let meta = null;
  try {
    const res = await fetchImpl(shareUrl, { headers, cookieJar: cookieJar || undefined, signal, timeoutMs: 20000 });
    if (res.ok) meta = parseRouterDataFromHtml(res.text(), awemeId);
  } catch (err) {
    if (isAbortError(err)) throw err;
  }

  // 直连未拿到视频流时，尝试受控的隔离分区浏览器辅助嗅探（仅使用用户已登录的合法会话）
  if ((!meta || (!meta.isImageNote && !meta.videoUrls.length)) && typeof fallbackSniff === 'function') {
    const sniffed = await fallbackSniff('douyin', `https://www.douyin.com/video/${awemeId}`, { signal });
    if (sniffed && sniffed.mediaUrls && sniffed.mediaUrls.length) {
      meta = {
        awemeId,
        title: (meta && meta.title) || sniffed.title || '抖音视频',
        author: (meta && meta.author) || sniffed.author || '抖音作者',
        pic: (meta && meta.pic) || sniffed.pic || '',
        duration: (meta && meta.duration) || sniffed.duration || 0,
        durationText: formatDuration((meta && meta.duration) || sniffed.duration || 0),
        pageUrl: `https://www.douyin.com/video/${awemeId}`,
        videoUrls: sniffed.mediaUrls,
        videoQualities: [
          {
            id: 'dy-sniff-avc',
            quality: '原生无水印原画',
            width: 0,
            height: 0,
            bandwidth: 0,
            codec: 'avc',
            codecLabel: 'H.264',
            codecDesc: '通用兼容',
            estimatedBytes: 0,
            urls: sniffed.mediaUrls,
            watermarkFree: true,
          },
        ],
        imageUrls: (meta && meta.imageUrls) || [],
        isImageNote: false,
      };
    }
  }

  if (!meta) {
    const err = new Error('未能读取这条抖音视频信息（可能触发了平台校验或需要登录）。请点击「抖音登录」后重试，或把视频保存到本地直接拖入窗口。');
    err.code = 'DOUYIN_AUTH_REQUIRED';
    throw err;
  }
  if (meta.isImageNote && !allowImageNote) {
    const err = new Error('这条抖音链接是图文相册作品，没有可识别的语音内容。');
    err.code = 'DOUYIN_IMAGE_ONLY';
    throw err;
  }
  if (!meta.isImageNote && !meta.videoUrls.length) {
    const err = new Error('未能获取到这条抖音视频的播放流（可能受平台风控或权限限制）。可点击「抖音登录」后重试，或保存视频后拖入窗口。');
    err.code = 'DOUYIN_AUTH_REQUIRED';
    throw err;
  }

  onEvent('video', 'done', meta.title);
  return meta;
}

/** 依次尝试备用地址下载抖音视频流（供 ffmpeg 抽取音轨）。 */
async function downloadDouyinMedia(
  urls,
  filePath,
  { downloadImpl = safeDownload, cookieJar = null, cookieHeader = '', signal, onProgress } = {},
) {
  const failures = [];
  const headers = {
    'User-Agent': MOBILE_USER_AGENT,
    Referer: 'https://www.douyin.com/',
  };
  if (cookieHeader && !cookieJar) headers.Cookie = cookieHeader;
  for (const url of urls) {
    try {
      return await downloadImpl(url, filePath, {
        headers,
        cookieJar: cookieJar || undefined,
        signal,
        onProgress,
        connectTimeoutMs: 15000,
        timeoutMs: 60000,
      });
    } catch (err) {
      if (isAbortError(err)) throw err;
      failures.push(err.message);
    }
  }
  const err = new Error(`抖音视频下载失败（${failures.slice(0, 2).join('；')}）。可尝试登录后重试或保存本地后拖入窗口。`);
  err.code = 'DOUYIN_DOWNLOAD_FAILED';
  throw err;
}

module.exports = {
  isDouyinInput,
  parseDouyinInput,
  parseRouterDataFromHtml,
  normalizePlayUrl,
  resolveDouyinShortUrl,
  fetchDouyinVideo,
  downloadDouyinMedia,
};
