'use strict';

const { safeFetch, safeDownload, isAbortError } = require('../safeFetch');
const { USER_AGENT } = require('../config');
const { formatDuration } = require('../video');

const WX_ARTICLE_RE = /https?:\/\/mp\.weixin\.qq\.com\/s(?:\?[^\s"'<>]+|\/[A-Za-z0-9_-]+(?:[^\s"'<>]*)?)/i;
const WX_CHANNELS_RE = /https?:\/\/channels\.weixin\.qq\.com\/[^\s"'<>]+/i;

function isWeixinInput(text) {
  const raw = String(text || '');
  return WX_ARTICLE_RE.test(raw) || WX_CHANNELS_RE.test(raw);
}

/**
 * 识别微信公众号公开文章或微信视频号创作者助手链接。
 */
function parseWeixinInput(text) {
  const raw = String(text || '').trim();
  const article = raw.match(WX_ARTICLE_RE);
  if (article) {
    return { kind: 'article', url: article[0].replace(/[，。！？、》）】」』]+$/, '') };
  }
  const channels = raw.match(WX_CHANNELS_RE);
  if (channels) {
    return { kind: 'channels', url: channels[0].replace(/[，。！？、》）】」』]+$/, '') };
  }
  return null;
}

function decodeHtmlEntities(str) {
  return String(str || '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#(\d+);/g, (_m, n) => String.fromCharCode(Number(n) || 32))
    .replace(/\\x26amp;/gi, '&')
    .replace(/\\x26/gi, '&')
    .replace(/\\\//g, '/');
}

function normalizeUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return '';
  let url = decodeHtmlEntities(rawUrl).trim();
  if (url.startsWith('//')) url = `https:${url}`;
  else if (url.startsWith('http://')) url = `https://${url.slice(7)}`;
  return url;
}

function extractMetaContent(html, prop) {
  const re1 = new RegExp(`<meta[^>]+(?:property|name)=["']${prop}["'][^>]+content=["']([^"']+)["']`, 'i');
  const re2 = new RegExp(`<meta[^>]+content=["']([^"']+)["'][^>]+(?:property|name)=["']${prop}["']`, 'i');
  const m = html.match(re1) || html.match(re2);
  return m ? decodeHtmlEntities(m[1]).trim() : '';
}

function extractJsVar(html, name) {
  const re = new RegExp(`(?:var|let|const)?\\s*${name}\\s*=\\s*["']([^"'\\n]+)["']`);
  const m = html.match(re);
  return m ? decodeHtmlEntities(m[1]).trim() : '';
}

/** 安全地从微信公众号 #js_content HTML 区块提取干净分段正文。 */
function extractArticleParagraphs(html) {
  const startMatch = html.match(/<div[^>]+id=["']js_content["'][^>]*>/i);
  if (!startMatch) return [];
  const startIdx = startMatch.index + startMatch[0].length;
  let endIdx = html.indexOf('<script', startIdx);
  const footIdx = html.indexOf('id="js_tags"', startIdx);
  if (footIdx > startIdx && (endIdx < 0 || footIdx < endIdx)) endIdx = footIdx;
  const raw = endIdx > startIdx ? html.slice(startIdx, endIdx) : html.slice(startIdx, startIdx + 200000);

  const cleaned = raw
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(?:p|div|section|h[1-6]|li|blockquote|tr)>/gi, '\n\n')
    .replace(/<[^>]+>/g, '');

  return decodeHtmlEntities(cleaned)
    .split(/\n{2,}/)
    .map((p) => p.replace(/[ \t]+/g, ' ').replace(/\n+/g, '\n').trim())
    .filter((p) => p.length > 0);
}

/** 解析微信公众号公开文章页面（提取标题、公众号名、正文段落、内嵌音频/视频与高清原图）。 */
function parseWeixinArticleHtml(html, pageUrl = '') {
  const text = String(html || '');
  const title =
    extractJsVar(text, 'msg_title') ||
    extractMetaContent(text, 'og:title') ||
    ((text.match(/<h1[^>]+id=["']activity-name["'][^>]*>([\s\S]*?)<\/h1>/i) || [])[1] || '').replace(/<[^>]+>/g, '').trim() ||
    '';
  const author =
    extractJsVar(text, 'nickname') ||
    extractMetaContent(text, 'og:article:author') ||
    ((text.match(/<a[^>]+id=["']js_name["'][^>]*>([\s\S]*?)<\/a>/i) || [])[1] || '').replace(/<[^>]+>/g, '').trim() ||
    '微信公众号';
  const pic = normalizeUrl(extractJsVar(text, 'msg_cdn_url') || extractMetaContent(text, 'og:image') || '');
  const desc = extractJsVar(text, 'msg_desc') || extractMetaContent(text, 'og:description') || '';

  const paragraphs = extractArticleParagraphs(text);

  // 内嵌公众号语音 mpvoice
  const audioUrls = [];
  const voiceRe = /voice_encode_fileid=["']([A-Za-z0-9_=-]+)["']/gi;
  let vm;
  while ((vm = voiceRe.exec(text)) !== null) {
    const voiceUrl = `https://res.wx.qq.com/voice/getvoice?mediaid=${encodeURIComponent(vm[1])}`;
    if (!audioUrls.includes(voiceUrl)) audioUrls.push(voiceUrl);
  }

  // 内嵌公开视频直链（mpvideo.qpic.cn / finder.video.qq.com）
  const videoUrls = [];
  const videoRe = /https?:\/\/(?:mpvideo\.qpic\.cn|finder\.video\.qq\.com)\/[^"'\s<>\\]+/gi;
  let vidMatch;
  while ((vidMatch = videoRe.exec(text)) !== null) {
    const u = normalizeUrl(vidMatch[0]);
    if (u && !videoUrls.includes(u)) videoUrls.push(u);
  }

  // 正文内高清图片（data-src 优先）
  const imageSeen = new Set();
  const imageUrls = [];
  const imgRe = /data-src=["'](https?:\/\/mmbiz\.qpic\.cn\/[^"']+)["']/gi;
  let im;
  while ((im = imgRe.exec(text)) !== null) {
    const u = normalizeUrl(im[1]);
    if (u && !imageSeen.has(u)) {
      imageSeen.add(u);
      imageUrls.push(u);
    }
  }
  if (!imageUrls.length && pic) imageUrls.push(pic);

  if (!title && !paragraphs.length && !videoUrls.length && !audioUrls.length) return null;

  const videoQualities = videoUrls.map((u, idx) => ({
    id: `wx-vid-${idx}`,
    quality: idx === 0 ? '公众号原画视频' : `备用清晰度 ${idx + 1}`,
    width: 0,
    height: 0,
    bandwidth: 0,
    codec: 'avc',
    codecLabel: 'H.264',
    codecDesc: '通用兼容',
    estimatedBytes: 0,
    urls: [u],
    watermarkFree: true,
  }));

  return {
    kind: 'article',
    title: title || paragraphs[0]?.slice(0, 48) || '微信公众号文章',
    author,
    pic,
    desc,
    pageUrl,
    paragraphs,
    videoUrls,
    audioUrls,
    videoQualities,
    imageUrls,
    duration: 0,
    durationText: '',
    hasMedia: videoUrls.length > 0 || audioUrls.length > 0,
    isArticleOnly: videoUrls.length === 0 && audioUrls.length === 0,
  };
}

/** 抓取微信公众号文章或视频号创作者助手内容（严守合规边界，绝不拦截客户端加密流）。 */
async function fetchWeixinContent(
  input,
  { fetchImpl = safeFetch, cookieJar = null, cookieHeader = '', fallbackSniff = null, signal, onEvent = () => {} } = {},
) {
  const parsed = parseWeixinInput(input);
  if (!parsed) {
    throw new Error('未能识别这条微信链接，请粘贴微信公众号文章链接（mp.weixin.qq.com/s/...）或视频号创作者助手链接。');
  }

  if (parsed.kind === 'channels') {
    onEvent('parse', 'done', '视频号创作者助手');
    onEvent('video', 'start', '读取创作者助手作品信息');
    if (typeof fallbackSniff === 'function') {
      const sniffed = await fallbackSniff('weixin', parsed.url, { signal });
      if (sniffed && sniffed.mediaUrls && sniffed.mediaUrls.length) {
        const meta = {
          kind: 'channels',
          title: sniffed.title || '微信视频号作品',
          author: sniffed.author || '视频号创作者',
          pic: sniffed.pic || '',
          desc: '',
          pageUrl: parsed.url,
          paragraphs: [],
          videoUrls: sniffed.mediaUrls,
          audioUrls: [],
          videoQualities: [
            {
              id: 'wx-channels-avc',
              quality: '视频号原画',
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
          imageUrls: sniffed.pic ? [sniffed.pic] : [],
          duration: sniffed.duration || 0,
          durationText: formatDuration(sniffed.duration || 0),
          hasMedia: true,
          isArticleOnly: false,
        };
        onEvent('video', 'done', meta.title);
        return meta;
      }
    }
    const err = new Error(
      '未能从视频号创作者助手读取到视频流。请先在「设置 → 平台账号」中扫码登录视频号创作者助手；若为他人转发的视频号作品，建议先保存/导出为本地视频后直接拖入窗口极速处理。',
    );
    err.code = 'WEIXIN_AUTH_REQUIRED';
    throw err;
  }

  onEvent('parse', 'done', '微信公众号文章');
  onEvent('video', 'start', '读取公众号文章内容');
  const headers = {
    'User-Agent': USER_AGENT,
    Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    'Accept-Language': 'zh-CN,zh;q=0.9',
  };
  if (cookieHeader && !cookieJar) headers.Cookie = cookieHeader;

  const res = await fetchImpl(parsed.url, { headers, cookieJar: cookieJar || undefined, signal, timeoutMs: 20000 });
  if (!res.ok) {
    throw new Error(`无法读取这条公众号文章（HTTP ${res.status}），请确认链接是否可公开访问。`);
  }
  const meta = parseWeixinArticleHtml(res.text(), parsed.url);
  if (!meta) {
    throw new Error('未能解析该微信公众号文章的正文内容（文章可能已删除、需验证或为纯跳转页）。');
  }
  onEvent('video', 'done', meta.title);
  return meta;
}

/** 下载微信公开音视频资源（公众号内嵌视频/语音或创作者助手流）。 */
async function downloadWeixinMedia(
  urls,
  filePath,
  { downloadImpl = safeDownload, cookieJar = null, cookieHeader = '', signal, onProgress } = {},
) {
  const failures = [];
  const headers = {
    'User-Agent': USER_AGENT,
    Referer: 'https://mp.weixin.qq.com/',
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
  const err = new Error(`微信媒体下载失败（${failures.slice(0, 2).join('；')}）。建议将视频保存到本地后直接拖入窗口。`);
  err.code = 'WEIXIN_DOWNLOAD_FAILED';
  throw err;
}

module.exports = {
  isWeixinInput,
  parseWeixinInput,
  parseWeixinArticleHtml,
  fetchWeixinContent,
  downloadWeixinMedia,
};
