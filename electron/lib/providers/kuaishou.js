'use strict';

const { safeFetch, safeDownload, isAbortError } = require('../safeFetch');
const { USER_AGENT, MOBILE_USER_AGENT } = require('../config');
const { formatDuration } = require('../video');

const KS_SHORT_RE = /https?:\/\/(?:v|c)\.kuaishou\.com\/[A-Za-z0-9/_-]+/i;
const KS_URL_RE = /https?:\/\/(?:www\.|m\.|live\.)?(?:kuaishou|chenzhongtech)\.com\/[^\s"'<>]+/i;
const KS_PHOTO_ID_RE = /(?:\/short-video\/|\/fw\/photo\/|\/photo\/|[?&]photoId=)([A-Za-z0-9_-]{6,32})/i;

function isKuaishouInput(text) {
  const raw = String(text || '');
  return KS_SHORT_RE.test(raw) || KS_URL_RE.test(raw);
}

/**
 * 解析快手分享口令或网页链接。
 */
function parseKuaishouInput(text) {
  const raw = String(text || '').trim();
  const short = raw.match(KS_SHORT_RE);
  if (short) return { kind: 'short', shortUrl: short[0].replace(/[，。！？、》）】」』]+$/, '') };

  const full = raw.match(KS_URL_RE);
  if (full) {
    const cleanUrl = full[0].replace(/[，。！？、》）】」』]+$/, '');
    const idMatch = cleanUrl.match(KS_PHOTO_ID_RE);
    if (idMatch) {
      return { kind: 'id', photoId: idMatch[1], originalUrl: `https://www.kuaishou.com/short-video/${idMatch[1]}` };
    }
    if (/\/f\/[A-Za-z0-9_-]+/i.test(cleanUrl)) {
      return { kind: 'short', shortUrl: cleanUrl };
    }
  }
  return null;
}

function normalizeUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return '';
  let url = rawUrl.trim();
  if (url.startsWith('//')) url = `https:${url}`;
  else if (url.startsWith('http://')) url = `https://${url.slice(7)}`;
  return url;
}

function extractApolloState(html) {
  const marker = 'window.__APOLLO_STATE__=';
  const idx = html.indexOf(marker);
  if (idx < 0) return null;
  const start = html.indexOf('{', idx + marker.length);
  if (start < 0) return null;
  const endMarker = ';(function()';
  let endIdx = html.indexOf(endMarker, start);
  if (endIdx < 0) endIdx = html.indexOf('</script>', start);
  const rawSlice = (endIdx >= 0 ? html.slice(start, endIdx) : html.slice(start)).trim().replace(/;\s*$/, '');
  try {
    return JSON.parse(rawSlice);
  } catch {
    return null;
  }
}

function extractInitState(html) {
  const text = String(html || '');
  const markerRe = /window\.INIT_STATE\s*=\s*/;
  const match = markerRe.exec(text);
  if (!match) return null;
  const start = text.indexOf('{', match.index + match[0].length);
  if (start < 0) return null;
  const endIdx = text.indexOf('</script>', start);
  const rawSlice = (endIdx >= 0 ? text.slice(start, endIdx) : text.slice(start)).trim().replace(/;\s*$/, '');
  try {
    return JSON.parse(rawSlice);
  } catch {
    return null;
  }
}

function normalizeBitrateBps(raw) {
  const num = Number(raw) || 0;
  if (num <= 0) return 0;
  // 快手 H5 INIT_STATE 中 avgBitrate 单位常为 kbps（如 1099），PC APOLLO_STATE 单位为 bps（如 900000）
  return num < 50000 ? Math.round(num * 1000) : Math.round(num);
}

/** 从快手 PC 页面 __APOLLO_STATE__、H5 分享页 INIT_STATE 或 GraphQL 响应节点解析无水印原流与元信息。 */
function normalizeKuaishouPhoto(photo, authorObj = null, fallbackId = '') {
  if (!photo || typeof photo !== 'object') return null;
  const photoId = String(photo.id || photo.photoId || fallbackId || '');
  const title = String(photo.caption || photo.title || '快手视频').replace(/\s+/g, ' ').trim() || '快手视频';
  const author = String((authorObj && authorObj.name) || (photo.author && photo.author.name) || photo.userName || '快手作者').trim();
  const coverFromList =
    Array.isArray(photo.coverUrls) && photo.coverUrls[0]
      ? typeof photo.coverUrls[0] === 'string'
        ? photo.coverUrls[0]
        : photo.coverUrls[0].url
      : '';
  const pic = normalizeUrl(photo.coverUrl || photo.poster || coverFromList || '');
  const rawDur = Number(photo.duration || 0);
  const duration = rawDur > 1000 ? Math.round(rawDur / 1000) : Math.round(rawDur);

  const candidates = [];
  const adaptSets =
    (photo.manifest && Array.isArray(photo.manifest.adaptationSet) && photo.manifest.adaptationSet) ||
    (photo.videoResource && photo.videoResource.h264 && Array.isArray(photo.videoResource.h264.adaptationSet) && photo.videoResource.h264.adaptationSet) ||
    [];
  for (const set of adaptSets) {
    const reps = Array.isArray(set && set.representation) ? set.representation : [];
    for (const rep of reps) {
      if (!rep) continue;
      const urls = [rep.url, ...(Array.isArray(rep.backupUrl) ? rep.backupUrl : [])].map(normalizeUrl).filter(Boolean);
      if (!urls.length) continue;
      const width = Number(rep.width) || 0;
      const height = Number(rep.height) || 0;
      const bitrate = normalizeBitrateBps(rep.avgBitrate || rep.maxBitrate || 0);
      const quality = String(rep.qualityLabel || rep.qualityType || (height ? `${height}P` : '原画'));
      const codecRaw = String(rep.codec || '').toLowerCase();
      const isHevc = codecRaw.includes('hevc') || codecRaw.includes('265');
      candidates.push({
        quality,
        width,
        height,
        bitrate,
        codec: isHevc ? 'hevc' : 'avc',
        codecLabel: isHevc ? 'H.265' : 'H.264',
        urls: [...new Set(urls)],
      });
    }
  }

  const mainMvUrls = Array.isArray(photo.mainMvUrls)
    ? photo.mainMvUrls.map((item) => normalizeUrl(typeof item === 'string' ? item : item && item.url)).filter(Boolean)
    : [];
  const directUrl = normalizeUrl(photo.photoUrl || '');
  const directBackups = Array.isArray(photo.photoH265Url) ? photo.photoH265Url.map(normalizeUrl).filter(Boolean) : [];
  const combinedDirect = [...new Set([directUrl, ...mainMvUrls, ...directBackups].filter(Boolean))];
  if (combinedDirect.length) {
    const fallbackH = Number(photo.height) || Number(photo.ext_params && photo.ext_params.h) || 0;
    const fallbackW = Number(photo.width) || Number(photo.ext_params && photo.ext_params.w) || 0;
    candidates.push({
      quality: '原生无水印原画',
      width: fallbackW,
      height: fallbackH,
      bitrate: 0,
      codec: 'avc',
      codecLabel: 'H.264',
      urls: combinedDirect,
    });
  }

  // 解析快手图集（ext_params.atlas）
  const atlas = photo.ext_params && photo.ext_params.atlas && typeof photo.ext_params.atlas === 'object' ? photo.ext_params.atlas : null;
  const atlasImages = [];
  if (atlas && Array.isArray(atlas.list) && atlas.list.length) {
    const cdnHost = Array.isArray(atlas.cdn) && atlas.cdn[0] ? String(atlas.cdn[0]).replace(/^https?:\/\//i, '').replace(/\/+$/, '') : '';
    for (const entry of atlas.list) {
      if (typeof entry !== 'string' || !entry.trim()) continue;
      if (/^https?:\/\//i.test(entry)) {
        atlasImages.push(normalizeUrl(entry));
      } else if (cdnHost) {
        atlasImages.push(normalizeUrl(`https://${cdnHost}${entry.startsWith('/') ? entry : `/${entry}`}`));
      }
    }
  }
  const imageUrls = atlasImages.length ? [...new Set(atlasImages)] : pic ? [pic] : [];

  // 下载视频按清晰度/码率降序，转写按码率升序省流量
  const descList = [...candidates].sort((a, b) => {
    const px = b.width * b.height - a.width * a.height;
    if (px !== 0) return px;
    if (b.bitrate !== a.bitrate) return b.bitrate - a.bitrate;
    return (b.codec === 'avc' ? 1 : 0) - (a.codec === 'avc' ? 1 : 0);
  });
  const seenQ = new Set();
  const videoQualities = [];
  for (const item of descList) {
    if (!item.urls[0] || seenQ.has(item.urls[0])) continue;
    seenQ.add(item.urls[0]);
    videoQualities.push({
      id: `ks-${videoQualities.length}-${item.codec}`,
      quality: item.quality,
      width: item.width,
      height: item.height,
      bandwidth: item.bitrate,
      codec: item.codec,
      codecLabel: item.codecLabel,
      codecDesc: item.codec === 'hevc' ? '体积更小' : '通用兼容',
      estimatedBytes: item.bitrate > 0 && duration > 0 ? Math.round((item.bitrate * duration) / 8) : 0,
      urls: item.urls,
      watermarkFree: true,
    });
  }

  const ascList = [...candidates].sort((a, b) => (a.bitrate || Number.MAX_SAFE_INTEGER) - (b.bitrate || Number.MAX_SAFE_INTEGER));
  const seenUrl = new Set();
  const videoUrls = [];
  for (const item of ascList) {
    for (const u of item.urls) {
      if (!seenUrl.has(u)) {
        seenUrl.add(u);
        videoUrls.push(u);
      }
    }
  }

  const isImageNote = videoUrls.length === 0 && atlasImages.length > 0;

  return {
    photoId,
    title,
    author,
    pic: pic || imageUrls[0] || '',
    duration,
    durationText: formatDuration(duration),
    pageUrl: photoId ? `https://www.kuaishou.com/short-video/${photoId}` : '',
    videoUrls,
    videoQualities,
    imageUrls,
    isImageNote,
  };
}

function parseKuaishouH5Html(html, fallbackId = '') {
  const state = extractInitState(html);
  if (!state || typeof state !== 'object') return null;
  for (const val of Object.values(state)) {
    if (!val || typeof val !== 'object') continue;
    const candidate = val.photo && typeof val.photo === 'object' ? val.photo : val;
    if (
      candidate.mainMvUrls ||
      candidate.manifest ||
      candidate.photoUrl ||
      (candidate.ext_params && candidate.ext_params.atlas)
    ) {
      const normalized = normalizeKuaishouPhoto(candidate, null, fallbackId);
      if (normalized && (normalized.videoUrls.length || normalized.isImageNote)) return normalized;
    }
  }
  return null;
}

function parseKuaishouHtml(html, fallbackId = '') {
  const state = extractApolloState(String(html || ''));
  if (!state || typeof state !== 'object') return parseKuaishouH5Html(html, fallbackId);
  const client = state.defaultClient && typeof state.defaultClient === 'object' ? state.defaultClient : state;
  let photoNode = null;
  let authorNode = null;
  for (const [key, val] of Object.entries(client)) {
    if (!val || typeof val !== 'object') continue;
    if (key.startsWith('VisionVideoDetailPhoto:')) {
      if (!fallbackId || key.endsWith(`:${fallbackId}`) || val.id === fallbackId) {
        photoNode = val;
      } else if (!photoNode) {
        photoNode = val;
      }
    } else if (key.startsWith('VisionVideoDetailAuthor:')) {
      if (!authorNode) authorNode = val;
    }
  }
  if (!photoNode) return parseKuaishouH5Html(html, fallbackId);
  return normalizeKuaishouPhoto(photoNode, authorNode, fallbackId);
}

/** 展开快手短链得到 photoId 与分享页目标地址（最多 3 跳）。 */
async function resolveKuaishouShortTarget(shortUrl, { fetchImpl = safeFetch, signal, maxHops = 3 } = {}) {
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
    const match = loc.match(KS_PHOTO_ID_RE);
    if (match) return { photoId: match[1], shareUrl: loc };
    if (!KS_SHORT_RE.test(loc) && !KS_URL_RE.test(loc)) break;
    current = loc;
  }
  return { photoId: null, shareUrl: '' };
}

/** 展开快手短链得到 photoId（最多 3 跳）。 */
async function resolveKuaishouShortUrl(shortUrl, opts = {}) {
  const target = await resolveKuaishouShortTarget(shortUrl, opts);
  return target.photoId;
}

/** 抓取快手视频元信息与无水印流；优先免登录 H5 分享页，依次回退 PC 页、GraphQL 与隔离分区会话嗅探。 */
async function fetchKuaishouVideo(
  input,
  { fetchImpl = safeFetch, cookieJar = null, cookieHeader = '', fallbackSniff = null, signal, onEvent = () => {} } = {},
) {
  const parsed = parseKuaishouInput(input);
  if (!parsed) throw new Error('未能识别这条快手链接，请粘贴快手分享口令或完整视频链接。');

  let photoId = parsed.kind === 'id' ? parsed.photoId : null;
  let shareUrl = '';
  if (parsed.kind === 'short') {
    onEvent('parse', 'progress', '展开快手短链接');
    const resolved = await resolveKuaishouShortTarget(parsed.shortUrl, { fetchImpl, signal });
    photoId = resolved.photoId;
    shareUrl = resolved.shareUrl || '';
  }
  if (!photoId) {
    const err = new Error('无法从这条快手短链解析出视频 ID，请检查链接是否有效。');
    err.code = 'KUAISHOU_PARSE_FAILED';
    throw err;
  }
  onEvent('parse', 'done', `快手 ${photoId.slice(-6)}`);

  onEvent('video', 'start', '获取快手视频信息');
  const pageUrl = `https://www.kuaishou.com/short-video/${photoId}`;
  const h5Url = shareUrl && /chenzhongtech\.com\/fw\/photo\//i.test(shareUrl) ? shareUrl : `https://v.m.chenzhongtech.com/fw/photo/${photoId}`;

  let meta = null;

  // 1. 优先抓取移动端 H5 分享页（window.INIT_STATE 免登录直出多码率无水印流与完整元信息）
  try {
    const h5Headers = {
      'User-Agent': MOBILE_USER_AGENT,
      Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      'Accept-Language': 'zh-CN,zh;q=0.9',
    };
    if (cookieHeader && !cookieJar) h5Headers.Cookie = cookieHeader;
    const h5Res = await fetchImpl(h5Url, { headers: h5Headers, cookieJar: cookieJar || undefined, signal, timeoutMs: 20000 });
    if (h5Res.ok) meta = parseKuaishouH5Html(h5Res.text(), photoId);
  } catch (err) {
    if (isAbortError(err)) throw err;
  }

  // 2. 若 H5 未取到流，再尝试 PC 网页（__APOLLO_STATE__）
  if (!meta || !meta.videoUrls.length) {
    const headers = {
      'User-Agent': USER_AGENT,
      Referer: 'https://www.kuaishou.com/',
      Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      'Accept-Language': 'zh-CN,zh;q=0.9',
    };
    if (cookieHeader && !cookieJar) headers.Cookie = cookieHeader;
    try {
      const res = await fetchImpl(pageUrl, { headers, cookieJar: cookieJar || undefined, signal, timeoutMs: 20000 });
      if (res.ok) {
        const pcMeta = parseKuaishouHtml(res.text(), photoId);
        if (pcMeta && pcMeta.videoUrls.length) meta = pcMeta;
        else if (!meta && pcMeta) meta = pcMeta;
      }
    } catch (err) {
      if (isAbortError(err)) throw err;
    }
  }

  // 若直连未取到播放流，尝试快手 Web GraphQL 接口
  if (!meta || !meta.videoUrls.length) {
    try {
      const gqlHeaders = {
        'User-Agent': USER_AGENT,
        Referer: pageUrl,
        Origin: 'https://www.kuaishou.com',
        'Content-Type': 'application/json',
      };
      if (cookieHeader && !cookieJar) gqlHeaders.Cookie = cookieHeader;
      const gqlBody = JSON.stringify({
        operationName: 'visionVideoDetail',
        variables: { photoId, page: 'detail' },
        query:
          'query visionVideoDetail($photoId: String, $page: String) { visionVideoDetail(photoId: $photoId, page: $page) { status photo { id caption duration coverUrl photoUrl manifest } author { id name } } }',
      });
      const res = await fetchImpl('https://www.kuaishou.com/graphql', {
        method: 'POST',
        headers: gqlHeaders,
        body: gqlBody,
        cookieJar: cookieJar || undefined,
        signal,
        timeoutMs: 18000,
      });
      if (res.ok) {
        const json = res.json();
        const detail = json && json.data && json.data.visionVideoDetail;
        if (detail && detail.photo) {
          meta = normalizeKuaishouPhoto(detail.photo, detail.author, photoId);
        }
      }
    } catch (err) {
      if (isAbortError(err)) throw err;
    }
  }

  // 兜底：使用已登录隔离分区会话辅助读取（绝不绕过验证码）
  if ((!meta || !meta.videoUrls.length) && typeof fallbackSniff === 'function') {
    const sniffed = await fallbackSniff('kuaishou', pageUrl, { signal });
    if (sniffed && sniffed.mediaUrls && sniffed.mediaUrls.length) {
      meta = {
        photoId,
        title: (meta && meta.title) || sniffed.title || '快手视频',
        author: (meta && meta.author) || sniffed.author || '快手作者',
        pic: (meta && meta.pic) || sniffed.pic || '',
        duration: (meta && meta.duration) || sniffed.duration || 0,
        durationText: formatDuration((meta && meta.duration) || sniffed.duration || 0),
        pageUrl,
        videoUrls: sniffed.mediaUrls,
        videoQualities: [
          {
            id: 'ks-sniff-avc',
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
        imageUrls: (meta && meta.imageUrls) || (sniffed.pic ? [sniffed.pic] : []),
        isImageNote: false,
      };
    }
  }

  if (!meta || !meta.videoUrls.length) {
    const err = new Error('未能读取这条快手视频流（可能触发了登录校验或风控）。请点击「快手登录」后重试，或把视频保存到本地直接拖入窗口。');
    err.code = 'KUAISHOU_AUTH_REQUIRED';
    throw err;
  }

  onEvent('video', 'done', meta.title);
  return meta;
}

/** 下载快手无水印视频流。 */
async function downloadKuaishouMedia(
  urls,
  filePath,
  { downloadImpl = safeDownload, cookieJar = null, cookieHeader = '', signal, onProgress } = {},
) {
  const failures = [];
  const headers = {
    'User-Agent': USER_AGENT,
    Referer: 'https://www.kuaishou.com/',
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
  const err = new Error(`快手视频下载失败（${failures.slice(0, 2).join('；')}）。可尝试登录后重试或保存本地后拖入窗口。`);
  err.code = 'KUAISHOU_DOWNLOAD_FAILED';
  throw err;
}

module.exports = {
  isKuaishouInput,
  parseKuaishouInput,
  parseKuaishouHtml,
  parseKuaishouH5Html,
  normalizeKuaishouPhoto,
  resolveKuaishouShortUrl,
  fetchKuaishouVideo,
  downloadKuaishouMedia,
};
