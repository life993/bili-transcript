'use strict';

const { safeFetch, safeDownload, isAbortError } = require('../safeFetch');
const { USER_AGENT } = require('../config');
const { formatDuration } = require('../video');

const XHS_SHORT_RE = /https?:\/\/(?:www\.)?xhslink\.(?:com|cn)\/[A-Za-z0-9/_-]+/i;
const XHS_URL_RE = /https?:\/\/(?:www\.)?xiaohongshu\.com\/[^\s"'<>]+/i;
const XHS_NOTE_ID_RE = /(?:\/explore\/|\/discovery\/item\/|\/user\/profile\/[^/]+\/)([0-9a-fA-F]{24})/;

function isXiaohongshuInput(text) {
  const raw = String(text || '');
  return XHS_SHORT_RE.test(raw) || XHS_URL_RE.test(raw);
}

/**
 * 解析小红书链接或 App 分享口令，完整保留 xsec_token / xsec_source 参数。
 */
function parseXiaohongshuInput(text) {
  const raw = String(text || '').trim();
  const short = raw.match(XHS_SHORT_RE);
  if (short) return { kind: 'short', shortUrl: short[0] };

  const full = raw.match(XHS_URL_RE);
  if (full) {
    const cleanUrl = full[0].replace(/[，。！？、》）】」』]+$/, '');
    const idMatch = cleanUrl.match(XHS_NOTE_ID_RE);
    if (idMatch) {
      return { kind: 'note', noteId: idMatch[1], url: cleanUrl };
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

/** 从 HTML 中提取 window.__INITIAL_STATE__ 并兼容 undefined 字面量。 */
function extractInitialState(html) {
  const marker = 'window.__INITIAL_STATE__=';
  const idx = html.indexOf(marker);
  if (idx < 0) return null;
  const start = html.indexOf('{', idx + marker.length);
  if (start < 0) return null;
  const scriptEnd = html.indexOf('</script>', start);
  const rawSlice = (scriptEnd >= 0 ? html.slice(start, scriptEnd) : html.slice(start)).trim().replace(/;\s*$/, '');
  // 小红书 SSR 输出的 JS 对象里常含 :undefined，先安全替换为 :null 再 JSON.parse
  const normalized = rawSlice.replace(/:\s*undefined\b/g, ':null').replace(/\[\s*undefined\b/g, '[null').replace(/,\s*undefined\b/g, ',null');
  try {
    return JSON.parse(normalized);
  } catch {
    return null;
  }
}

/** 从小红书笔记页 HTML 解析出标题、作者、视频流（或图文正文）。 */
function parseXhsNoteFromHtml(html, fallbackNoteId = '', pageUrl = '') {
  const state = extractInitialState(String(html || ''));
  if (!state || !state.note || !state.note.noteDetailMap || typeof state.note.noteDetailMap !== 'object') return null;

  const map = state.note.noteDetailMap;
  const record = (fallbackNoteId && map[fallbackNoteId]) || Object.values(map).find((entry) => entry && entry.note && entry.note.noteId);
  const note = record && record.note;
  if (!note) return null;

  const noteId = String(note.noteId || fallbackNoteId || '');
  const title = String(note.title || '').trim() || String(note.desc || '').split('\n')[0].trim().slice(0, 50) || '小红书笔记';
  const desc = String(note.desc || '').trim();
  const author = String((note.user && note.user.nickname) || '小红书作者').trim();
  const imageList = Array.isArray(note.imageList) ? note.imageList : [];
  const imageSeen = new Set();
  const imageUrls = [];
  const livePhotoUrls = [];
  for (const img of imageList) {
    if (!img || typeof img !== 'object') continue;
    const infoList = Array.isArray(img.infoList) ? img.infoList : [];
    const bestInfo = infoList.find((i) => i && i.imageScene === 'WB_DFT') || infoList[0];
    const url = normalizeUrl(img.urlDefault || (bestInfo && bestInfo.url) || img.url || '');
    if (url && !imageSeen.has(url)) {
      imageSeen.add(url);
      imageUrls.push(url);
    }
    const liveH264 = img.stream && Array.isArray(img.stream.h264) ? img.stream.h264[0] : null;
    if (liveH264 && liveH264.masterUrl) {
      const liveUrl = normalizeUrl(liveH264.masterUrl);
      if (liveUrl) livePhotoUrls.push(liveUrl);
    }
  }
  const pic = imageUrls[0] || '';
  const isVideo = note.type === 'video' || Boolean(note.video && (note.video.media || note.video.consumer));

  const streamCandidates = [];
  const stream = note.video && note.video.media && note.video.media.stream;
  const xhsCodecLabel = { h264: 'H.264', h265: 'H.265', av1: 'AV1' };
  const xhsCodecNorm = { h264: 'avc', h265: 'hevc', av1: 'av1' };
  if (stream && typeof stream === 'object') {
    for (const codec of ['h264', 'h265', 'av1']) {
      const list = Array.isArray(stream[codec]) ? stream[codec] : [];
      for (const item of list) {
        if (!item) continue;
        const bitrate = Number(item.videoBitrate || item.avgBitrate || item.size || 0);
        const width = Number(item.width) || 0;
        const height = Number(item.height) || 0;
        const size = Number(item.size) || 0;
        const urls = [item.masterUrl, ...(Array.isArray(item.backupUrls) ? item.backupUrls : [])].map(normalizeUrl).filter(Boolean);
        if (urls.length) {
          streamCandidates.push({
            bitrate,
            width,
            height,
            size,
            codec: xhsCodecNorm[codec] || 'avc',
            codecLabel: xhsCodecLabel[codec] || 'H.264',
            urls,
          });
        }
      }
    }
  }
  // 转写按码率从小到大排，减少下载体积
  const ascCandidates = [...streamCandidates].sort((a, b) => a.bitrate - b.bitrate);

  const seen = new Set();
  const videoUrls = [];
  for (const entry of ascCandidates) {
    for (const u of entry.urls) {
      if (!seen.has(u)) {
        seen.add(u);
        videoUrls.push(u);
      }
    }
  }
  const originKey = note.video && note.video.consumer && note.video.consumer.originVideoKey;
  let originFallbackUrl = '';
  if (typeof originKey === 'string' && originKey.trim()) {
    originFallbackUrl = `https://sns-video-bd.xhscdn.com/${originKey.replace(/^\/+/, '')}`;
    if (!seen.has(originFallbackUrl)) videoUrls.push(originFallbackUrl);
  }

  const rawDuration = Number(
    (note.video && note.video.capa && note.video.capa.duration) ||
      (note.video && note.video.media && note.video.media.video && note.video.media.video.duration) ||
      0,
  );
  const duration = rawDuration > 1000 ? Math.round(rawDuration / 1000) : Math.round(rawDuration);

  // 下载视频按分辨率/码率从高到低排，同画质优先 H.264 兼容流
  const descCandidates = [...streamCandidates].sort((a, b) => {
    const pxDiff = b.width * b.height - a.width * a.height;
    if (pxDiff !== 0) return pxDiff;
    if (b.bitrate !== a.bitrate) return b.bitrate - a.bitrate;
    return (b.codec === 'avc' ? 1 : 0) - (a.codec === 'avc' ? 1 : 0);
  });
  const seenQuality = new Set();
  const videoQualities = [];
  for (const entry of descCandidates) {
    const primary = entry.urls[0];
    if (!primary || seenQuality.has(primary)) continue;
    seenQuality.add(primary);
    const shortSide = Math.min(entry.width || 0, entry.height || 0) || entry.height || entry.width;
    const label = shortSide >= 1080 ? '1080P 原画' : shortSide >= 720 ? '720P 高清' : shortSide >= 540 ? '540P 标清' : '原生无水印原画';
    videoQualities.push({
      id: `xhs-${videoQualities.length}-${entry.codec}`,
      quality: label,
      width: entry.width,
      height: entry.height,
      bandwidth: entry.bitrate,
      codec: entry.codec,
      codecLabel: entry.codecLabel,
      codecDesc: entry.codec === 'hevc' ? '体积更小' : entry.codec === 'av1' ? '高压缩率' : '通用兼容',
      estimatedBytes: entry.size || (entry.bitrate > 0 && duration > 0 ? Math.round((entry.bitrate * duration) / 8) : 0),
      urls: entry.urls,
      watermarkFree: true,
    });
  }
  if (!videoQualities.length && originFallbackUrl) {
    videoQualities.push({
      id: 'xhs-origin-avc',
      quality: '原生无水印原画',
      width: 0,
      height: 0,
      bandwidth: 0,
      codec: 'avc',
      codecLabel: 'H.264',
      codecDesc: '通用兼容',
      estimatedBytes: 0,
      urls: [originFallbackUrl],
      watermarkFree: true,
    });
  }

  return {
    noteId,
    title,
    desc,
    author,
    pic,
    duration,
    durationText: formatDuration(duration),
    pageUrl: pageUrl || (noteId ? `https://www.xiaohongshu.com/explore/${noteId}` : ''),
    isVideo,
    videoUrls,
    videoQualities,
    imageUrls,
    livePhotoUrls,
  };
}

/** 展开 xhslink.com / xhslink.cn 短链，完整保留目标页 URL（含 xsec_token）。 */
async function resolveXhsShortUrl(shortUrl, { fetchImpl = safeFetch, signal, maxHops = 3 } = {}) {
  let current = shortUrl;
  for (let hop = 0; hop < maxHops; hop += 1) {
    const res = await fetchImpl(current, {
      redirect: 'manual',
      headers: { 'User-Agent': USER_AGENT },
      signal,
      timeoutMs: 15000,
    });
    const loc = res.location;
    if (!loc) break;
    if (XHS_NOTE_ID_RE.test(loc)) return loc;
    if (!XHS_SHORT_RE.test(loc) && !XHS_URL_RE.test(loc)) break;
    current = loc;
  }
  return null;
}

/** 拉取并解析小红书笔记（视频笔记返回流地址，图文笔记返回完整正文）。 */
async function fetchXhsNote(
  input,
  { fetchImpl = safeFetch, cookieJar = null, cookieHeader = '', fallbackSniff = null, signal, onEvent = () => {} } = {},
) {
  const parsed = parseXiaohongshuInput(input);
  if (!parsed) throw new Error('未能识别这条小红书链接，请粘贴小红书分享口令或笔记链接。');

  let noteUrl = parsed.kind === 'note' ? parsed.url : null;
  let noteId = parsed.kind === 'note' ? parsed.noteId : null;
  if (parsed.kind === 'short') {
    onEvent('parse', 'progress', '展开小红书短链接');
    noteUrl = await resolveXhsShortUrl(parsed.shortUrl, { fetchImpl, signal });
    const m = noteUrl && noteUrl.match(XHS_NOTE_ID_RE);
    noteId = m ? m[1] : null;
  }
  if (!noteUrl || !noteId) {
    const err = new Error('无法从这条小红书短链解析出笔记地址，请确认链接是否完整有效。');
    err.code = 'XHS_PARSE_FAILED';
    throw err;
  }
  onEvent('parse', 'done', `小红书 ${noteId.slice(-6)}`);

  onEvent('video', 'start', '获取小红书笔记信息');
  const headers = {
    'User-Agent': USER_AGENT,
    Referer: 'https://www.xiaohongshu.com/',
    Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    'Accept-Language': 'zh-CN,zh;q=0.9',
  };
  if (cookieHeader && !cookieJar) headers.Cookie = cookieHeader;

  let meta = null;
  const candidateUrls = [noteUrl];
  if (noteUrl.includes('/discovery/item/')) {
    candidateUrls.push(noteUrl.replace('/discovery/item/', '/explore/'));
  }
  for (const targetUrl of candidateUrls) {
    try {
      const res = await fetchImpl(targetUrl, { headers, cookieJar: cookieJar || undefined, signal, timeoutMs: 20000 });
      if (res.ok) meta = parseXhsNoteFromHtml(res.text(), noteId, targetUrl);
      if (meta) break;
    } catch (err) {
      if (isAbortError(err)) throw err;
    }
  }

  // 若直连因缺少登录态未拿到视频流，尝试受控的隔离分区浏览器嗅探
  if ((!meta || (meta.isVideo && !meta.videoUrls.length)) && typeof fallbackSniff === 'function') {
    const sniffed = await fallbackSniff('xiaohongshu', noteUrl, { signal });
    if (sniffed && sniffed.mediaUrls && sniffed.mediaUrls.length) {
      meta = {
        noteId,
        title: (meta && meta.title) || sniffed.title || '小红书视频',
        desc: (meta && meta.desc) || '',
        author: (meta && meta.author) || sniffed.author || '小红书作者',
        pic: (meta && meta.pic) || sniffed.pic || '',
        duration: (meta && meta.duration) || sniffed.duration || 0,
        durationText: formatDuration((meta && meta.duration) || sniffed.duration || 0),
        pageUrl: noteUrl,
        isVideo: true,
        videoUrls: sniffed.mediaUrls,
        videoQualities: [
          {
            id: 'xhs-sniff-avc',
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
        livePhotoUrls: (meta && meta.livePhotoUrls) || [],
      };
    }
  }

  if (!meta) {
    const err = new Error('未能读取这条小红书笔记（小红书通常需要登录网页态或有效分享口令）。请点击「小红书登录」后重试，或保存视频后拖入窗口。');
    err.code = 'XHS_AUTH_REQUIRED';
    throw err;
  }
  if (meta.isVideo && !meta.videoUrls.length) {
    const err = new Error('未能获取到这条小红书视频的播放地址。请点击「小红书登录」后重试，或保存视频后拖入窗口。');
    err.code = 'XHS_AUTH_REQUIRED';
    throw err;
  }

  onEvent('video', 'done', meta.title);
  return meta;
}

/** 下载小红书视频流。 */
async function downloadXhsMedia(
  urls,
  filePath,
  { downloadImpl = safeDownload, cookieJar = null, cookieHeader = '', signal, onProgress } = {},
) {
  const failures = [];
  const headers = {
    'User-Agent': USER_AGENT,
    Referer: 'https://www.xiaohongshu.com/',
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
  const err = new Error(`小红书视频下载失败（${failures.slice(0, 2).join('；')}）。可尝试登录后重试或保存本地后拖入窗口。`);
  err.code = 'XHS_DOWNLOAD_FAILED';
  throw err;
}

module.exports = {
  isXiaohongshuInput,
  parseXiaohongshuInput,
  parseXhsNoteFromHtml,
  resolveXhsShortUrl,
  fetchXhsNote,
  downloadXhsMedia,
};
