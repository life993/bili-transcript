'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');

const video = require('./video');
const providers = require('./providers');
const mediaTools = require('./mediaTools');
const audioDownload = require('./audioDownload');
const exporter = require('./exporter');
const { ExtractError } = require('./extract');
const { safeDownload, isAbortError } = require('./safeFetch');
const { USER_AGENT, MOBILE_USER_AGENT } = require('./config');
const { atomicWriteFile } = require('./fsUtil');
const { sanitizeFilename, throwIfAborted } = require('./util');

const PROBE_CACHE_TTL_MS = 10 * 60 * 1000;
const PROBE_CACHE_MAX = 12;
const probeCache = new Map();

function pruneProbeCache() {
  const now = Date.now();
  for (const [token, entry] of probeCache.entries()) {
    if (!entry || now - entry.createdAt > PROBE_CACHE_TTL_MS) {
      probeCache.delete(token);
    }
  }
  while (probeCache.size > PROBE_CACHE_MAX) {
    const oldestKey = probeCache.keys().next().value;
    probeCache.delete(oldestKey);
  }
}

function saveProbeCache(payload) {
  pruneProbeCache();
  const token = crypto.randomBytes(12).toString('hex');
  probeCache.set(token, { ...payload, createdAt: Date.now() });
  return token;
}

function getProbeCache(token) {
  if (!token || typeof token !== 'string') return null;
  pruneProbeCache();
  return probeCache.get(token) || null;
}

function clearProbeCache() {
  probeCache.clear();
}

function formatBytesText(bytes) {
  const n = Number(bytes) || 0;
  if (n <= 0) return '';
  if (n >= 1024 * 1024 * 1024) return `约 ${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
  if (n >= 1024 * 1024) return `约 ${(n / (1024 * 1024)).toFixed(1)} MB`;
  if (n >= 1024) return `约 ${Math.round(n / 1024)} KB`;
  return `${n} B`;
}

function guessImageExt(url, contentType = '') {
  const ct = String(contentType || '').toLowerCase();
  if (ct.includes('png')) return 'png';
  if (ct.includes('webp')) return 'webp';
  if (ct.includes('gif')) return 'gif';
  if (ct.includes('jpeg') || ct.includes('jpg')) return 'jpg';
  try {
    const pathname = new URL(url).pathname.toLowerCase();
    if (pathname.endsWith('.png')) return 'png';
    if (pathname.endsWith('.webp')) return 'webp';
    if (pathname.endsWith('.gif')) return 'gif';
  } catch {
    // 忽略非法 URL
  }
  return 'jpg';
}

function pickUniqueDir(parentDir, baseName) {
  const safeBase = sanitizeFilename(baseName, '视频素材包');
  let candidate = path.join(parentDir, safeBase);
  if (!fs.existsSync(candidate)) return candidate;
  for (let i = 2; i < 1000; i += 1) {
    candidate = path.join(parentDir, `${safeBase} (${i})`);
    if (!fs.existsSync(candidate)) return candidate;
  }
  return path.join(parentDir, `${safeBase}-${Date.now()}`);
}

/**
 * 统一评估任意结果条目的媒体下载能力（无损视频、原声音频、无水印原图、一键素材包）。
 */
function getMediaDownloadCapability(result) {
  const audioCap = audioDownload.getAudioDownloadCapability(result);
  if (!result || typeof result !== 'object') {
    return {
      supported: false,
      supportsVideo: false,
      supportsAudio: false,
      supportsImages: false,
      supportsBundle: false,
      imageCount: 0,
      sourceType: 'none',
      watermarkFreeLabel: '',
      audioCap,
    };
  }
  const coverUrl = (result.video && result.video.pic) || '';
  const rawImages = Array.isArray(result.images) ? result.images.filter(Boolean) : [];
  if (result.source === 'xhs-note' || result.source === 'weixin-article') {
    const imgCount = rawImages.length || (coverUrl ? 1 : 0);
    return {
      supported: true,
      supportsVideo: false,
      supportsAudio: false,
      supportsImages: imgCount > 0 || Boolean(result.pageUrl || (result.video && result.video.url)),
      supportsBundle: true,
      imageCount: imgCount,
      sourceType: result.source,
      watermarkFreeLabel: result.source === 'weixin-article' ? '公众号高清配图' : '原生无水印原图',
      audioCap,
    };
  }
  if (result.source === 'local') {
    const hasPath = typeof result.localPath === 'string' && result.localPath.trim().length > 0;
    const ext = hasPath ? path.extname(result.localPath).toLowerCase() : '';
    const isAudioOnly = new Set(['.mp3', '.m4a', '.wav', '.flac', '.aac', '.ogg']).has(ext);
    return {
      supported: hasPath,
      supportsVideo: hasPath && !isAudioOnly,
      supportsAudio: hasPath,
      supportsImages: false,
      supportsBundle: hasPath,
      imageCount: 0,
      sourceType: 'local',
      watermarkFreeLabel: '本地原始文件',
      audioCap,
    };
  }
  const platform = result.platform || (result.source === 'douyin' || result.source === 'xiaohongshu' ? result.source : 'bilibili');
  if (platform === 'bilibili') {
    return {
      supported: audioCap.supported,
      supportsVideo: audioCap.supported,
      supportsAudio: audioCap.supported,
      supportsImages: Boolean(coverUrl),
      supportsBundle: audioCap.supported,
      imageCount: coverUrl ? 1 : 0,
      sourceType: 'bilibili',
      watermarkFreeLabel: '原生无水印原流 · 零重编码封装',
      audioCap,
    };
  }
  if (platform === 'douyin') {
    return {
      supported: audioCap.supported,
      supportsVideo: audioCap.supported,
      supportsAudio: audioCap.supported,
      supportsImages: Boolean(coverUrl) || rawImages.length > 0,
      supportsBundle: audioCap.supported,
      imageCount: rawImages.length || (coverUrl ? 1 : 0),
      sourceType: 'douyin',
      watermarkFreeLabel: '抖音原生无水印源流 · 100% 原始画质',
      audioCap,
    };
  }
  if (platform === 'xiaohongshu') {
    return {
      supported: audioCap.supported,
      supportsVideo: audioCap.supported,
      supportsAudio: audioCap.supported,
      supportsImages: Boolean(coverUrl) || rawImages.length > 0,
      supportsBundle: audioCap.supported,
      imageCount: rawImages.length || (coverUrl ? 1 : 0),
      sourceType: 'xiaohongshu',
      watermarkFreeLabel: '小红书原生无水印源流 · 100% 原始画质',
      audioCap,
    };
  }
  if (platform === 'kuaishou') {
    return {
      supported: audioCap.supported,
      supportsVideo: audioCap.supported,
      supportsAudio: audioCap.supported,
      supportsImages: Boolean(coverUrl) || rawImages.length > 0,
      supportsBundle: audioCap.supported,
      imageCount: rawImages.length || (coverUrl ? 1 : 0),
      sourceType: 'kuaishou',
      watermarkFreeLabel: '快手原生无水印源流 · 100% 原始画质',
      audioCap,
    };
  }
  if (platform === 'weixin') {
    return {
      supported: audioCap.supported,
      supportsVideo: audioCap.supported,
      supportsAudio: audioCap.supported,
      supportsImages: Boolean(coverUrl) || rawImages.length > 0,
      supportsBundle: audioCap.supported,
      imageCount: rawImages.length || (coverUrl ? 1 : 0),
      sourceType: 'weixin',
      watermarkFreeLabel: '微信原画媒体流',
      audioCap,
    };
  }
  return {
    supported: false,
    supportsVideo: false,
    supportsAudio: false,
    supportsImages: false,
    supportsBundle: false,
    imageCount: 0,
    sourceType: 'unknown',
    watermarkFreeLabel: '',
    audioCap,
  };
}

function summarizeVideoQualityForUi(stream, audioBytes = 0) {
  const totalBytes = (Number(stream.estimatedBytes) || 0) + (stream.isDurl ? 0 : Number(audioBytes) || 0);
  const dims = stream.width > 0 && stream.height > 0 ? `${stream.width}×${stream.height}` : '';
  const fps = stream.fps >= 50 ? ` ${stream.fps}fps` : '';
  return {
    id: stream.id,
    qn: stream.qn || 0,
    quality: stream.quality || '原画',
    dims,
    fps: stream.fps || 0,
    codec: stream.codec || 'avc',
    codecLabel: stream.codecLabel || 'H.264',
    codecDesc: stream.codecDesc || '',
    estimatedBytes: totalBytes,
    sizeText: formatBytesText(totalBytes),
    watermarkFree: stream.watermarkFree !== false,
    label: `${stream.quality || '原画'}${fps} · ${stream.codecLabel || 'H.264'}${totalBytes > 0 ? `（${formatBytesText(totalBytes)}）` : ''}`,
  };
}

/** 生成跨平台安全的视频建议文件名（不含扩展名）。 */
function buildVideoFilename(result, { qualityLabel = '', startSec = 0, endSec = 0, previewDurationSec = 0 } = {}) {
  const base = audioDownload.buildAudioFilename(result, { startSec, endSec, previewDurationSec });
  const cleanQuality = String(qualityLabel || '')
    .replace(/\s+/g, '')
    .replace(/[^\w\u4e00-\u9fa5+-]/g, '');
  const qSuffix = cleanQuality && !base.includes(cleanQuality) ? ` [${cleanQuality}]` : '';
  return sanitizeFilename(`${base}${qSuffix}`, '无水印视频');
}

/**
 * 探测结果页或首页原始链接的可用无水印清晰度、编码、原图与试看状态，并缓存流供下载零重复请求复用。
 */
async function probeDownloadOptions({
  input = '',
  result = null,
  page = null,
  client,
  ffmpegPath = '',
  getPlatformCookieJar = null,
  getPlatformCookie = null,
  fallbackSniff = null,
  signal,
  deps = {},
}) {
  const videoImpl = { ...video, ...(deps.video || {}) };
  const douyinImpl = { ...providers.douyin, ...(deps.douyin || {}) };
  const xhsImpl = { ...providers.xiaohongshu, ...(deps.xiaohongshu || {}) };
  const mediaToolsImpl = { ...mediaTools, ...(deps.mediaTools || {}) };

  throwIfAborted(signal);

  let resolvedResult = result;
  let sourceType = '';

  if (resolvedResult) {
    const cap = getMediaDownloadCapability(resolvedResult);
    sourceType = cap.sourceType;
  } else {
    const raw = String(input || '').trim();
    if (!raw) throw new ExtractError('EMPTY_INPUT', '请先粘贴一个视频链接。');
    const platform = providers.detectPlatform(raw);
    sourceType = platform;
    if (platform === 'bilibili') {
      const initial = videoImpl.parseInput(raw);
      const parsed = initial.kind === 'short' ? await videoImpl.resolveInput(client, initial, { signal }) : initial;
      if (parsed && parsed.kind === 'collection') {
        throw new ExtractError('COLLECTION_NOT_DIRECT', '合集、收藏夹和稍后再看链接请先点击「提取文稿」展开列表后，再选择具体视频下载。');
      }
      const info = await videoImpl.fetchVideo(client, parsed, { signal });
      const chosenPage = videoImpl.selectPage(info, page || parsed.page || 1);
      resolvedResult = {
        platform: 'bilibili',
        source: 'bilibili',
        video: info,
        page: chosenPage,
        pageUrl: info.pages.length > 1 ? `${info.url}?p=${chosenPage.page}` : info.url,
      };
    } else if (platform === 'douyin') {
      const cookieJar = typeof getPlatformCookieJar === 'function' ? await getPlatformCookieJar('douyin') : null;
      const cookieHeader = !cookieJar && typeof getPlatformCookie === 'function' ? await getPlatformCookie('douyin') : '';
      const meta = await douyinImpl.fetchDouyinVideo(raw, {
        cookieJar,
        cookieHeader,
        fallbackSniff,
        allowImageNote: true,
        signal,
      });
      resolvedResult = {
        platform: 'douyin',
        source: meta.isImageNote ? 'douyin-images' : 'douyin',
        video: {
          bvid: '',
          aid: 0,
          title: meta.title,
          owner: { name: meta.author || '', mid: 0, face: '' },
          duration: meta.duration || 0,
          durationText: meta.durationText || '',
          pic: meta.pic || '',
          pages: [{ page: 1, cid: 0, part: meta.title, duration: meta.duration || 0 }],
          url: meta.pageUrl || raw,
        },
        page: { page: 1, cid: 0, part: meta.title, duration: meta.duration || 0 },
        pageUrl: meta.pageUrl || raw,
        images: meta.imageUrls || [],
      };
      const qualities = (meta.videoQualities || []).map((q) => summarizeVideoQualityForUi(q, 0));
      const probeToken = saveProbeCache({
        sourceType: 'douyin',
        result: resolvedResult,
        videoStreams: meta.videoQualities || [],
        audioStreams: [],
        mediaUrls: meta.videoUrls || [],
        imageUrls: meta.imageUrls || [],
        coverUrl: meta.pic || '',
        meta: { isPreview: false },
      });
      return {
        probeToken,
        sourceType: 'douyin',
        platformLabel: '抖音',
        title: meta.title,
        author: meta.author || '',
        durationSec: meta.duration || 0,
        durationText: meta.durationText || video.formatDuration(meta.duration || 0),
        coverUrl: meta.pic || '',
        watermarkFree: true,
        watermarkFreeLabel: meta.isImageNote ? '抖音原生无水印图集' : '抖音原生无水印源流 · 100% 原始画质',
        isImageOnly: Boolean(meta.isImageNote),
        supportsVideo: !meta.isImageNote && qualities.length > 0,
        supportsAudio: !meta.isImageNote && (qualities.length > 0 || (meta.videoUrls && meta.videoUrls.length > 0)),
        supportsImages: Boolean((meta.imageUrls && meta.imageUrls.length) || meta.pic),
        videoQualities: qualities,
        imageCount: (meta.imageUrls && meta.imageUrls.length) || (meta.pic ? 1 : 0),
        audioHint: '抖音原视频音轨（按需拉取提取）',
        canCopyM4a: false,
        previewMeta: null,
        result: resolvedResult,
      };
    } else if (platform === 'xiaohongshu') {
      const cookieJar = typeof getPlatformCookieJar === 'function' ? await getPlatformCookieJar('xiaohongshu') : null;
      const cookieHeader = !cookieJar && typeof getPlatformCookie === 'function' ? await getPlatformCookie('xiaohongshu') : '';
      const meta = await xhsImpl.fetchXhsNote(raw, { cookieJar, cookieHeader, fallbackSniff, signal });
      resolvedResult = {
        platform: 'xiaohongshu',
        source: meta.isVideo ? 'xiaohongshu' : 'xhs-note',
        video: {
          bvid: '',
          aid: 0,
          title: meta.title,
          owner: { name: meta.author || '', mid: 0, face: '' },
          duration: meta.duration || 0,
          durationText: meta.durationText || '',
          pic: meta.pic || '',
          desc: meta.desc || '',
          pages: [{ page: 1, cid: 0, part: meta.title, duration: meta.duration || 0 }],
          url: meta.pageUrl || raw,
        },
        page: { page: 1, cid: 0, part: meta.title, duration: meta.duration || 0 },
        pageUrl: meta.pageUrl || raw,
        images: meta.imageUrls || [],
      };
      const qualities = (meta.videoQualities || []).map((q) => summarizeVideoQualityForUi(q, 0));
      const probeToken = saveProbeCache({
        sourceType: meta.isVideo ? 'xiaohongshu' : 'xhs-note',
        result: resolvedResult,
        videoStreams: meta.videoQualities || [],
        audioStreams: [],
        mediaUrls: meta.videoUrls || [],
        imageUrls: meta.imageUrls || [],
        coverUrl: meta.pic || '',
        meta: { isPreview: false },
      });
      return {
        probeToken,
        sourceType: meta.isVideo ? 'xiaohongshu' : 'xhs-note',
        platformLabel: '小红书',
        title: meta.title,
        author: meta.author || '',
        durationSec: meta.duration || 0,
        durationText: meta.durationText || video.formatDuration(meta.duration || 0),
        coverUrl: meta.pic || '',
        watermarkFree: true,
        watermarkFreeLabel: meta.isVideo ? '小红书原生无水印源流 · 100% 原始画质' : '小红书原生无水印原图',
        isImageOnly: !meta.isVideo,
        supportsVideo: Boolean(meta.isVideo && qualities.length > 0),
        supportsAudio: Boolean(meta.isVideo && (qualities.length > 0 || (meta.videoUrls && meta.videoUrls.length > 0))),
        supportsImages: Boolean((meta.imageUrls && meta.imageUrls.length) || meta.pic),
        videoQualities: qualities,
        imageCount: (meta.imageUrls && meta.imageUrls.length) || (meta.pic ? 1 : 0),
        audioHint: '小红书视频音轨（按需拉取提取）',
        canCopyM4a: false,
        previewMeta: null,
        result: resolvedResult,
      };
    } else if (platform === 'kuaishou') {
      const cookieJar = typeof getPlatformCookieJar === 'function' ? await getPlatformCookieJar('kuaishou') : null;
      const cookieHeader = !cookieJar && typeof getPlatformCookie === 'function' ? await getPlatformCookie('kuaishou') : '';
      const meta = await providers.kuaishou.fetchKuaishouVideo(raw, { cookieJar, cookieHeader, fallbackSniff, signal });
      resolvedResult = {
        platform: 'kuaishou',
        source: 'kuaishou',
        video: {
          bvid: '',
          aid: 0,
          title: meta.title,
          owner: { name: meta.author || '', mid: 0, face: '' },
          duration: meta.duration || 0,
          durationText: meta.durationText || '',
          pic: meta.pic || '',
          pages: [{ page: 1, cid: 0, part: meta.title, duration: meta.duration || 0 }],
          url: meta.pageUrl || raw,
        },
        page: { page: 1, cid: 0, part: meta.title, duration: meta.duration || 0 },
        pageUrl: meta.pageUrl || raw,
        images: meta.imageUrls || [],
      };
      const qualities = (meta.videoQualities || []).map((q) => summarizeVideoQualityForUi(q, 0));
      const probeToken = saveProbeCache({
        sourceType: 'kuaishou',
        result: resolvedResult,
        videoStreams: meta.videoQualities || [],
        audioStreams: [],
        mediaUrls: meta.videoUrls || [],
        imageUrls: meta.imageUrls || [],
        coverUrl: meta.pic || '',
        meta: { isPreview: false },
      });
      return {
        probeToken,
        sourceType: 'kuaishou',
        platformLabel: '快手',
        title: meta.title,
        author: meta.author || '',
        durationSec: meta.duration || 0,
        durationText: meta.durationText || video.formatDuration(meta.duration || 0),
        coverUrl: meta.pic || '',
        watermarkFree: true,
        watermarkFreeLabel: meta.isImageNote ? '快手原生无水印图集' : '快手原生无水印源流 · 100% 原始画质',
        isImageOnly: Boolean(meta.isImageNote),
        supportsVideo: !meta.isImageNote && qualities.length > 0,
        supportsAudio: !meta.isImageNote && (qualities.length > 0 || (meta.videoUrls && meta.videoUrls.length > 0)),
        supportsImages: Boolean((meta.imageUrls && meta.imageUrls.length) || meta.pic),
        videoQualities: qualities,
        imageCount: (meta.imageUrls && meta.imageUrls.length) || (meta.pic ? 1 : 0),
        audioHint: '快手原视频音轨（按需拉取提取）',
        canCopyM4a: false,
        previewMeta: null,
        result: resolvedResult,
      };
    } else if (platform === 'weixin') {
      const cookieJar = typeof getPlatformCookieJar === 'function' ? await getPlatformCookieJar('weixin') : null;
      const cookieHeader = !cookieJar && typeof getPlatformCookie === 'function' ? await getPlatformCookie('weixin') : '';
      const meta = await providers.weixin.fetchWeixinContent(raw, {
        cookieJar,
        cookieHeader,
        fallbackSniff,
        allowMetadataOnly: true,
        signal,
      });
      resolvedResult = {
        platform: 'weixin',
        source: meta.isArticleOnly ? 'weixin-article' : 'weixin',
        video: {
          bvid: '',
          aid: 0,
          title: meta.title,
          owner: { name: meta.author || '', mid: 0, face: '' },
          duration: meta.duration || 0,
          durationText: meta.durationText || '',
          pic: meta.pic || '',
          pages: [{ page: 1, cid: 0, part: meta.title, duration: meta.duration || 0 }],
          url: meta.pageUrl || raw,
        },
        page: { page: 1, cid: 0, part: meta.title, duration: meta.duration || 0 },
        pageUrl: meta.pageUrl || raw,
        images: meta.imageUrls || [],
      };
      const qualities = (meta.videoQualities || []).map((q) => summarizeVideoQualityForUi(q, 0));
      const mediaUrls = (meta.audioUrls && meta.audioUrls.length ? meta.audioUrls : meta.videoUrls) || [];
      const probeToken = saveProbeCache({
        sourceType: meta.isArticleOnly ? 'weixin-article' : 'weixin',
        result: resolvedResult,
        videoStreams: meta.videoQualities || [],
        audioStreams: [],
        mediaUrls,
        imageUrls: meta.imageUrls || [],
        coverUrl: meta.pic || '',
        meta: { isPreview: false },
      });
      return {
        probeToken,
        sourceType: meta.isArticleOnly ? 'weixin-article' : 'weixin',
        platformLabel: meta.kind === 'sph' ? '微信视频号' : '微信',
        title: meta.title,
        author: meta.author || '',
        durationSec: meta.duration || 0,
        durationText: meta.durationText || '',
        coverUrl: meta.pic || '',
        watermarkFree: true,
        watermarkFreeLabel: meta.isArticleOnly
          ? '公众号高清配图'
          : meta.kind === 'sph' && !meta.hasMedia
            ? '视频号高清封面'
            : '微信原画媒体流',
        isImageOnly: Boolean(meta.isArticleOnly),
        supportsVideo: qualities.length > 0,
        supportsAudio: Boolean((meta.videoUrls && meta.videoUrls.length) || (meta.audioUrls && meta.audioUrls.length)),
        supportsImages: Boolean((meta.imageUrls && meta.imageUrls.length) || meta.pic),
        videoQualities: qualities,
        imageCount: (meta.imageUrls && meta.imageUrls.length) || (meta.pic ? 1 : 0),
        audioHint: '微信音视频音轨',
        canCopyM4a: false,
        previewMeta: null,
        mediaNotice: meta.mediaNotice || '',
        result: resolvedResult,
      };
    }
  }

  // 结果页（或已解析为 resolvedResult 的 B 站链接）按 sourceType 探测真实可用流
  if (sourceType === 'bilibili') {
    const v = resolvedResult.video || {};
    const selectedPage = resolvedResult.page || (Array.isArray(v.pages) && v.pages[0]) || { page: 1, cid: 0, duration: v.duration || 0 };
    const cid = Number(selectedPage.cid) || 0;
    const pageDuration = Number(selectedPage.duration || v.duration || 0);
    const inspected = await videoImpl.inspectMediaStreams(client, v, cid, { signal, pageDuration });
    const downloadAudios = audioDownload.pickDownloadStreams(inspected.streams);
    const topAudioBytes = downloadAudios[0] ? Number(downloadAudios[0].estimatedBytes) || 0 : 0;
    const videoStreams = Array.isArray(inspected.videoStreams) ? inspected.videoStreams : [];
    const qualities = videoStreams.map((s) => summarizeVideoQualityForUi(s, topAudioBytes));
    const coverUrl = v.pic || '';
    const probeToken = saveProbeCache({
      sourceType: 'bilibili',
      result: resolvedResult,
      videoStreams,
      audioStreams: inspected.streams,
      imageUrls: coverUrl ? [coverUrl] : [],
      coverUrl,
      meta: inspected.meta,
    });
    return {
      probeToken,
      sourceType: 'bilibili',
      platformLabel: 'B 站',
      title: v.title || 'B 站视频',
      author: (v.owner && v.owner.name) || '',
      durationSec: pageDuration,
      durationText: video.formatDuration(pageDuration),
      coverUrl,
      watermarkFree: true,
      watermarkFreeLabel: 'B 站原生无水印原流 · 零重编码封装',
      isImageOnly: false,
      supportsVideo: qualities.length > 0,
      supportsAudio: inspected.streams.length > 0,
      supportsImages: Boolean(coverUrl),
      videoQualities: qualities,
      imageCount: coverUrl ? 1 : 0,
      audioHint: 'B 站高音质音轨（192K / 132K 优先，M4A 无损直出）',
      canCopyM4a: true,
      previewMeta: inspected.meta && inspected.meta.isPreview ? inspected.meta : null,
      pages: Array.isArray(v.pages) && v.pages.length > 1 ? v.pages : [],
      currentPage: selectedPage.page || 1,
      result: resolvedResult,
    };
  }

  if (sourceType === 'douyin' || sourceType === 'kuaishou' || sourceType === 'weixin') {
    const sourceUrl = resolvedResult.pageUrl || (resolvedResult.video && resolvedResult.video.url) || '';
    return probeDownloadOptions({
      input: sourceUrl,
      client,
      ffmpegPath,
      getPlatformCookieJar,
      getPlatformCookie,
      fallbackSniff,
      signal,
      deps,
    });
  }

  if (sourceType === 'weixin-article') {
    const v = resolvedResult.video || {};
    const imgs = Array.isArray(resolvedResult.images) && resolvedResult.images.length ? resolvedResult.images : v.pic ? [v.pic] : [];
    const probeToken = saveProbeCache({
      sourceType: 'weixin-article',
      result: resolvedResult,
      videoStreams: [],
      audioStreams: [],
      imageUrls: imgs,
      coverUrl: v.pic || imgs[0] || '',
      meta: { isPreview: false },
    });
    return {
      probeToken,
      sourceType: 'weixin-article',
      platformLabel: '微信',
      title: v.title || '微信公众号文章',
      author: (v.owner && v.owner.name) || '',
      durationSec: 0,
      durationText: '',
      coverUrl: v.pic || imgs[0] || '',
      watermarkFree: true,
      watermarkFreeLabel: '公众号高清配图',
      isImageOnly: true,
      supportsVideo: false,
      supportsAudio: false,
      supportsImages: imgs.length > 0,
      videoQualities: [],
      imageCount: imgs.length,
      audioHint: '纯图文内容不包含音频轨',
      canCopyM4a: false,
      previewMeta: null,
      result: resolvedResult,
    };
  }

  if (sourceType === 'xiaohongshu' || sourceType === 'xhs-note') {
    const sourceUrl = resolvedResult.pageUrl || (resolvedResult.video && resolvedResult.video.url) || '';
    if (sourceType === 'xhs-note' && Array.isArray(resolvedResult.images) && resolvedResult.images.length) {
      const v = resolvedResult.video || {};
      const probeToken = saveProbeCache({
        sourceType: 'xhs-note',
        result: resolvedResult,
        videoStreams: [],
        audioStreams: [],
        imageUrls: resolvedResult.images,
        coverUrl: v.pic || resolvedResult.images[0] || '',
        meta: { isPreview: false },
      });
      return {
        probeToken,
        sourceType: 'xhs-note',
        platformLabel: '小红书',
        title: v.title || '小红书图文笔记',
        author: (v.owner && v.owner.name) || '',
        durationSec: 0,
        durationText: '',
        coverUrl: v.pic || resolvedResult.images[0] || '',
        watermarkFree: true,
        watermarkFreeLabel: '小红书原生无水印原图',
        isImageOnly: true,
        supportsVideo: false,
        supportsAudio: false,
        supportsImages: true,
        videoQualities: [],
        imageCount: resolvedResult.images.length,
        audioHint: '纯图文笔记不包含音频轨',
        canCopyM4a: false,
        previewMeta: null,
        result: resolvedResult,
      };
    }
    return probeDownloadOptions({
      input: sourceUrl,
      client,
      ffmpegPath,
      getPlatformCookieJar,
      getPlatformCookie,
      fallbackSniff,
      signal,
      deps,
    });
  }

  if (sourceType === 'local') {
    const localPath = String(resolvedResult.localPath || '').trim();
    if (!localPath || !path.isAbsolute(localPath) || !fs.existsSync(localPath)) {
      throw new ExtractError('FILE_NOT_FOUND', '原本地音视频文件已被移动或删除。');
    }
    const info = await (typeof mediaToolsImpl.probeMediaDetails === 'function'
      ? mediaToolsImpl.probeMediaDetails(ffmpegPath, localPath)
      : mediaToolsImpl.probeMediaInfo(ffmpegPath, localPath));
    const v = resolvedResult.video || {};
    const stat = await fsp.stat(localPath).catch(() => null);
    const qualities = info.hasVideo
      ? [
          {
            id: 'local-source',
            qn: 0,
            quality: info.height ? `${info.height}P 本地源文件` : '本地源文件',
            dims: info.width && info.height ? `${info.width}×${info.height}` : '',
            fps: 0,
            codec: 'source',
            codecLabel: '原画质',
            codecDesc: '本地直通',
            estimatedBytes: stat ? stat.size : 0,
            sizeText: formatBytesText(stat ? stat.size : 0),
            watermarkFree: true,
            label: `${info.height ? `${info.height}P 本地源文件` : '本地源文件'}${stat ? `（${formatBytesText(stat.size)}）` : ''}`,
          },
        ]
      : [];
    const probeToken = saveProbeCache({
      sourceType: 'local',
      result: resolvedResult,
      localPath,
      videoStreams: [],
      audioStreams: [],
      imageUrls: [],
      coverUrl: '',
      meta: { isPreview: false },
    });
    return {
      probeToken,
      sourceType: 'local',
      platformLabel: '本地文件',
      title: v.title || path.basename(localPath, path.extname(localPath)),
      author: '',
      durationSec: info.durationSec || v.duration || 0,
      durationText: video.formatDuration(info.durationSec || v.duration || 0),
      coverUrl: '',
      watermarkFree: true,
      watermarkFreeLabel: '本地源文件 · 无损切片与封装',
      isImageOnly: false,
      supportsVideo: Boolean(info.hasVideo),
      supportsAudio: Boolean(info.hasAudio),
      supportsImages: false,
      videoQualities: qualities,
      imageCount: 0,
      audioHint: '本地源音视频文件',
      canCopyM4a: false,
      previewMeta: null,
      result: resolvedResult,
    };
  }

  throw new ExtractError('UNSUPPORTED_SOURCE', '当前内容暂不支持媒体下载。');
}

function selectVideoStream(videoStreams, qualityId = '') {
  if (!Array.isArray(videoStreams) || !videoStreams.length) return null;
  if (qualityId) {
    const exact = videoStreams.find((s) => s.id === qualityId);
    if (exact) return exact;
  }
  return videoStreams[0];
}

/**
 * 全平台无损无水印视频下载与封装执行器。
 */
async function downloadResultVideo({
  result = null,
  input = '',
  probeToken = '',
  qualityId = '',
  startSec = 0,
  endSec = 0,
  subtitleSrt = '',
  watermarkRemoval = null,
  allowPreview = false,
  outputPath,
  client,
  paths,
  ffmpegPath,
  getPlatformCookieJar = null,
  getPlatformCookie = null,
  fallbackSniff = null,
  signal,
  onProgress = () => {},
  deps = {},
}) {
  const videoImpl = { ...video, ...(deps.video || {}) };
  const douyinImpl = { ...providers.douyin, ...(deps.douyin || {}) };
  const xhsImpl = { ...providers.xiaohongshu, ...(deps.xiaohongshu || {}) };
  const mediaToolsImpl = { ...mediaTools, ...(deps.mediaTools || {}) };

  const safeStart = Number.isFinite(Number(startSec)) && Number(startSec) > 0 ? Number(startSec) : 0;
  const safeEnd = Number.isFinite(Number(endSec)) && Number(endSec) > safeStart ? Number(endSec) : 0;

  throwIfAborted(signal);
  onProgress({ phase: 'resolve', percent: 4, kind: 'video', format: 'mp4' });

  let cached = getProbeCache(probeToken);
  if (!cached) {
    const probed = await probeDownloadOptions({
      input,
      result,
      client,
      ffmpegPath,
      getPlatformCookieJar,
      getPlatformCookie,
      fallbackSniff,
      signal,
      deps,
    });
    cached = getProbeCache(probed.probeToken);
  }
  if (!cached) {
    throw new ExtractError('NO_VIDEO', '未能解析出可下载的视频流。');
  }

  const sourceType = cached.sourceType;
  const streamMeta = cached.meta || null;

  fs.mkdirSync(paths.tmpDir, { recursive: true });
  const stamp = `${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 6)}`;
  const tmpVideoPath = path.join(paths.tmpDir, `video-dl-${sourceType}-${stamp}.m4s`);
  const tmpAudioPath = path.join(paths.tmpDir, `video-aud-${sourceType}-${stamp}.m4s`);
  const tmpSubPath = path.join(paths.tmpDir, `video-sub-${stamp}.srt`);
  let hasSubFile = false;

  try {
    if (typeof subtitleSrt === 'string' && subtitleSrt.trim()) {
      await atomicWriteFile(tmpSubPath, subtitleSrt.trim() + '\n');
      hasSubFile = true;
    }

    if (sourceType === 'local') {
      const localPath = cached.localPath || (cached.result && cached.result.localPath) || '';
      if (!localPath || !fs.existsSync(localPath)) {
        throw new ExtractError('FILE_NOT_FOUND', '原本地视频文件不存在。');
      }
      onProgress({ phase: 'mux', percent: 15, kind: 'video', format: 'mp4' });
      const muxed = await mediaToolsImpl.muxVideoAndAudio({
        ffmpegPath,
        videoPath: localPath,
        outputPath,
        startSec: safeStart,
        endSec: safeEnd,
        subtitlePath: hasSubFile ? tmpSubPath : '',
        watermarkRemoval,
        signal,
        onProgress: (p) =>
          onProgress({
            phase: watermarkRemoval ? 'encode' : 'mux',
            percent: Math.max(15, Math.min(99, Math.round(15 + ((p.percent || 0) / 100) * 84))),
            kind: 'video',
            format: 'mp4',
          }),
      });
      onProgress({ phase: 'done', percent: 100, kind: 'video', format: 'mp4' });
      return {
        outputPath: muxed.outputPath,
        durationSec: muxed.durationSec,
        format: 'mp4',
        quality: '本地源文件',
        lossless: muxed.lossless,
        reencoded: muxed.reencoded,
        isPreview: false,
      };
    }

    const chosenVideo = selectVideoStream(cached.videoStreams, qualityId);
    if (!chosenVideo || !Array.isArray(chosenVideo.urls) || !chosenVideo.urls.length) {
      throw new ExtractError('NO_VIDEO', '当前内容不包含可下载的视频流。');
    }

    if (sourceType === 'bilibili') {
      audioDownload.assertPreviewDownloadAllowed(streamMeta, { allowPreview, startSec: safeStart });
      const downloadAudios = audioDownload.pickDownloadStreams(cached.audioStreams || []);
      const needAudio = !chosenVideo.isDurl && downloadAudios.length > 0;

      const prog = { vRec: 0, vTot: chosenVideo.estimatedBytes || 0, vRate: 0, aRec: 0, aTot: needAudio ? downloadAudios[0].estimatedBytes || 0 : 0, aRate: 0 };
      const emitCombined = () => {
        const received = prog.vRec + prog.aRec;
        const total = prog.vTot + prog.aTot;
        const ratio = total > 0 ? Math.max(0, Math.min(1, received / total)) : 0;
        onProgress({
          phase: 'download',
          percent: Math.round(6 + ratio * 78),
          received,
          total,
          bytesPerSec: prog.vRate + prog.aRate,
          kind: 'video',
          format: 'mp4',
        });
      };

      const tasks = [
        videoImpl.downloadMediaStream(client, [chosenVideo], tmpVideoPath, {
          signal,
          label: '视频流',
          onProgress: ({ received = 0, total = 0, bytesPerSec = 0 } = {}) => {
            prog.vRec = received;
            if (total > 0) prog.vTot = total;
            prog.vRate = bytesPerSec;
            emitCombined();
          },
        }),
      ];
      if (needAudio) {
        tasks.push(
          videoImpl.downloadAudio(client, downloadAudios, tmpAudioPath, {
            signal,
            onProgress: ({ received = 0, total = 0, bytesPerSec = 0 } = {}) => {
              prog.aRec = received;
              if (total > 0) prog.aTot = total;
              prog.aRate = bytesPerSec;
              emitCombined();
            },
          }),
        );
      }
      await Promise.all(tasks);

      throwIfAborted(signal);
      onProgress({ phase: watermarkRemoval ? 'encode' : 'mux', percent: 86, kind: 'video', format: 'mp4' });
      const muxed = await mediaToolsImpl.muxVideoAndAudio({
        ffmpegPath,
        videoPath: tmpVideoPath,
        audioPath: needAudio ? tmpAudioPath : '',
        outputPath,
        startSec: safeStart,
        endSec: safeEnd,
        subtitlePath: hasSubFile ? tmpSubPath : '',
        watermarkRemoval,
        signal,
        onProgress: (p) =>
          onProgress({
            phase: watermarkRemoval ? 'encode' : 'mux',
            percent: Math.min(99, 86 + Math.round((Math.max(0, Math.min(100, p.percent || 0)) / 100) * 13)),
            kind: 'video',
            format: 'mp4',
          }),
      });
      onProgress({ phase: 'done', percent: 100, kind: 'video', format: 'mp4' });
      return {
        outputPath: muxed.outputPath,
        durationSec: muxed.durationSec,
        format: 'mp4',
        quality: chosenVideo.quality || '原画',
        codecLabel: chosenVideo.codecLabel || 'H.264',
        lossless: muxed.lossless,
        reencoded: muxed.reencoded,
        isPreview: Boolean(streamMeta && streamMeta.isPreview),
        streamDurationSec: streamMeta ? streamMeta.streamDurationSec : 0,
        expectedDurationSec: streamMeta ? streamMeta.expectedDurationSec : 0,
      };
    }

    // 抖音 / 小红书单流无水印原片下载
    const cookieJar = typeof getPlatformCookieJar === 'function' ? await getPlatformCookieJar(sourceType) : null;
    const cookieHeader = !cookieJar && typeof getPlatformCookie === 'function' ? await getPlatformCookie(sourceType) : '';
    const reportSingle = ({ received = 0, total = 0, bytesPerSec = 0 } = {}) => {
      const ratio = total > 0 ? Math.max(0, Math.min(1, received / total)) : 0;
      onProgress({
        phase: 'download',
        percent: Math.round(6 + ratio * 78),
        received,
        total,
        bytesPerSec,
        kind: 'video',
        format: 'mp4',
      });
    };
    if (sourceType === 'douyin') {
      await douyinImpl.downloadDouyinMedia(chosenVideo.urls, tmpVideoPath, {
        cookieJar,
        cookieHeader,
        signal,
        onProgress: reportSingle,
      });
    } else if (sourceType === 'xiaohongshu') {
      await xhsImpl.downloadXhsMedia(chosenVideo.urls, tmpVideoPath, {
        cookieJar,
        cookieHeader,
        signal,
        onProgress: reportSingle,
      });
    } else if (sourceType === 'kuaishou') {
      await providers.kuaishou.downloadKuaishouMedia(chosenVideo.urls, tmpVideoPath, {
        cookieJar,
        cookieHeader,
        signal,
        onProgress: reportSingle,
      });
    } else if (sourceType === 'weixin') {
      await providers.weixin.downloadWeixinMedia(chosenVideo.urls, tmpVideoPath, {
        cookieJar,
        cookieHeader,
        signal,
        onProgress: reportSingle,
      });
    } else {
      throw new ExtractError('UNSUPPORTED_SOURCE', '暂不支持该来源的视频下载。');
    }

    throwIfAborted(signal);
    onProgress({ phase: watermarkRemoval ? 'encode' : 'mux', percent: 86, kind: 'video', format: 'mp4' });
    const muxed = await mediaToolsImpl.muxVideoAndAudio({
      ffmpegPath,
      videoPath: tmpVideoPath,
      outputPath,
      startSec: safeStart,
      endSec: safeEnd,
      subtitlePath: hasSubFile ? tmpSubPath : '',
      watermarkRemoval,
      signal,
      onProgress: (p) =>
        onProgress({
          phase: watermarkRemoval ? 'encode' : 'mux',
          percent: Math.min(99, 86 + Math.round((Math.max(0, Math.min(100, p.percent || 0)) / 100) * 13)),
          kind: 'video',
          format: 'mp4',
        }),
    });
    onProgress({ phase: 'done', percent: 100, kind: 'video', format: 'mp4' });
    return {
      outputPath: muxed.outputPath,
      durationSec: muxed.durationSec,
      format: 'mp4',
      quality: chosenVideo.quality || '原画',
      codecLabel: chosenVideo.codecLabel || 'H.264',
      lossless: muxed.lossless,
      reencoded: muxed.reencoded,
      isPreview: false,
      streamDurationSec: 0,
      expectedDurationSec: 0,
    };
  } finally {
    await fsp.rm(tmpVideoPath, { force: true }).catch(() => {});
    await fsp.rm(tmpAudioPath, { force: true }).catch(() => {});
    await fsp.rm(tmpSubPath, { force: true }).catch(() => {});
  }
}

function buildImageHeaders(sourceType, url = '') {
  if (sourceType === 'bilibili') {
    return { 'User-Agent': USER_AGENT, Referer: 'https://www.bilibili.com/' };
  }
  if (sourceType === 'douyin') {
    return { 'User-Agent': MOBILE_USER_AGENT, Referer: 'https://www.douyin.com/' };
  }
  if (sourceType === 'xiaohongshu' || sourceType === 'xhs-note') {
    return { 'User-Agent': USER_AGENT, Referer: 'https://www.xiaohongshu.com/' };
  }
  if (sourceType === 'kuaishou') {
    return { 'User-Agent': USER_AGENT, Referer: 'https://www.kuaishou.com/' };
  }
  if (sourceType === 'weixin' || sourceType === 'weixin-article') {
    const referer = /finder\.video\.qq\.com|channels\.weixin\.qq\.com/i.test(String(url || ''))
      ? 'https://channels.weixin.qq.com/'
      : 'https://mp.weixin.qq.com/';
    return { 'User-Agent': USER_AGENT, Referer: referer };
  }
  return { 'User-Agent': USER_AGENT };
}

/**
 * 保存高清封面或小红书/抖音无水印原图集合至目标文件夹。
 */
async function downloadImageCollection({
  result = null,
  input = '',
  probeToken = '',
  targetDir,
  subFolderName = '',
  client,
  ffmpegPath = '',
  getPlatformCookieJar = null,
  getPlatformCookie = null,
  fallbackSniff = null,
  signal,
  onProgress = () => {},
  deps = {},
}) {
  const downloadImpl = deps.safeDownload || safeDownload;
  throwIfAborted(signal);
  onProgress({ phase: 'resolve', percent: 5, kind: 'images' });

  let cached = getProbeCache(probeToken);
  if (!cached) {
    const probed = await probeDownloadOptions({
      input,
      result,
      client,
      ffmpegPath,
      getPlatformCookieJar,
      getPlatformCookie,
      fallbackSniff,
      signal,
      deps,
    });
    cached = getProbeCache(probed.probeToken);
  }
  const sourceType = (cached && cached.sourceType) || 'bilibili';
  const urls = [];
  if (cached && Array.isArray(cached.imageUrls) && cached.imageUrls.length) {
    urls.push(...cached.imageUrls);
  } else if (cached && cached.coverUrl) {
    urls.push(cached.coverUrl);
  }
  const uniqueUrls = [...new Set(urls.filter(Boolean))];
  if (!uniqueUrls.length) {
    throw new ExtractError('NO_IMAGES', '当前内容没有可保存的封面或原图。');
  }

  const baseTitle = sanitizeFilename(subFolderName || (cached.result && cached.result.video && cached.result.video.title) || '无水印原图', '无水印原图');
  const outDir = uniqueUrls.length > 1 ? pickUniqueDir(targetDir, `${baseTitle}（原图）`) : targetDir;
  await fsp.mkdir(outDir, { recursive: true });

  const savedFiles = [];
  for (let i = 0; i < uniqueUrls.length; i += 1) {
    throwIfAborted(signal);
    const url = uniqueUrls[i];
    const headers = buildImageHeaders(sourceType, url);
    const ext = guessImageExt(url);
    const filename =
      uniqueUrls.length === 1
        ? `${baseTitle}（高清封面）.${ext}`
        : `${String(i + 1).padStart(2, '0')}.${ext}`;
    const dest = path.join(outDir, filename);
    await downloadImpl(url, dest, { headers, signal, connectTimeoutMs: 15000, timeoutMs: 45000 });
    savedFiles.push(dest);
    onProgress({
      phase: 'images',
      percent: Math.round(10 + ((i + 1) / uniqueUrls.length) * 88),
      current: i + 1,
      total: uniqueUrls.length,
      kind: 'images',
    });
  }
  onProgress({ phase: 'done', percent: 100, kind: 'images' });
  return {
    outputDir: outDir,
    files: savedFiles,
    count: savedFiles.length,
  };
}

function computeKeyframeTimestamps(result, maxFrames = 6) {
  const chapters = Array.isArray(result && result.chapters) ? result.chapters : [];
  if (chapters.length >= 2) {
    return chapters.slice(0, 12).map((ch) => Math.max(0, Math.round((Number(ch.start) || 0) + 1)));
  }
  const duration = Math.max(
    0,
    Math.round(
      Number((result && result.page && result.page.duration) || (result && result.video && result.video.duration) || (result && result.transcript && result.transcript.stats && result.transcript.stats.duration) || 0),
    ),
  );
  if (duration <= 0) return [0];
  if (duration <= 15) return [0, Math.floor(duration / 2)];
  const count = Math.min(maxFrames, Math.max(3, Math.round(duration / 90)));
  const times = [];
  for (let i = 0; i < count; i += 1) {
    const ratio = (i + 0.5) / count;
    times.push(Math.max(0, Math.min(duration - 1, Math.round(duration * ratio))));
  }
  return [...new Set(times)];
}

/**
 * 一键导出完整素材包至独立整洁文件夹：
 * 可自由组合无损原视频、原声音频、高清封面/无水印原图、SRT 字幕、Markdown / Word 整理文稿与视频关键帧插图。
 */
async function downloadAssetBundle({
  result,
  probeToken = '',
  parentDir,
  qualityId = '',
  audioFormat = 'm4a',
  include = { video: true, audio: true, cover: true, srt: true, md: true, docx: false, keyframes: false },
  body = '',
  srtText = '',
  fontPoints = 14,
  includeMeta = true,
  allowPreview = false,
  client,
  paths,
  ffmpegPath,
  getPlatformCookieJar = null,
  getPlatformCookie = null,
  fallbackSniff = null,
  signal,
  onProgress = () => {},
  deps = {},
}) {
  if (!result || typeof result !== 'object') {
    throw new ExtractError('NO_RESULT', '当前没有可打包的文稿或媒体结果。');
  }
  const mediaToolsImpl = { ...mediaTools, ...(deps.mediaTools || {}) };
  const cap = getMediaDownloadCapability(result);
  const hasDocText = Boolean(String(body || (result.transcript && result.transcript.plainText) || '').trim());
  const wantKeyframes = Boolean(include.keyframes && cap.supportsVideo && hasDocText);
  const want = {
    video: Boolean(include.video && cap.supportsVideo),
    audio: Boolean(include.audio && cap.supportsAudio),
    cover: Boolean(include.cover && cap.supportsImages),
    keyframes: wantKeyframes,
    srt: Boolean(include.srt && String(srtText || (result.transcript && result.transcript.srt) || '').trim()),
    md: Boolean((include.md || (wantKeyframes && !include.docx)) && hasDocText),
    docx: Boolean(include.docx && hasDocText),
  };
  const stepNames = Object.entries(want)
    .filter(([, enabled]) => enabled)
    .map(([k]) => k);
  if (!stepNames.length) {
    throw new ExtractError('EMPTY_BUNDLE', '请至少勾选一项要打包保存的素材。');
  }

  throwIfAborted(signal);
  const title = sanitizeFilename((result.video && result.video.title) || '视频素材包', '视频素材包');
  const bundleDir = pickUniqueDir(parentDir, title);
  await fsp.mkdir(bundleDir, { recursive: true });

  const totalSteps = stepNames.length;
  let completedSteps = 0;
  const emitStep = (phase, label, innerPct = 0) => {
    const overall = Math.min(99, Math.round(((completedSteps + Math.max(0, Math.min(1, innerPct / 100))) / totalSteps) * 100));
    onProgress({ phase, label, percent: overall, kind: 'bundle' });
  };

  let activeProbeToken = probeToken;
  if (!activeProbeToken && (want.video || want.cover || want.keyframes)) {
    emitStep('resolve', '解析媒体信息…', 10);
    const probed = await probeDownloadOptions({
      result,
      client,
      ffmpegPath,
      getPlatformCookieJar,
      getPlatformCookie,
      fallbackSniff,
      signal,
      deps,
    });
    activeProbeToken = probed.probeToken;
  }

  const savedFiles = [];
  const docBody = String(body || (result.transcript && result.transcript.plainText) || '').trim();
  const finalSrt = String(srtText || (result.transcript && result.transcript.srt) || '').trim();
  let downloadedVideoPath = '';

  if (want.video) {
    emitStep('video', '下载无损视频…', 0);
    const videoPath = path.join(bundleDir, `${title}.mp4`);
    const out = await downloadResultVideo({
      result,
      probeToken: activeProbeToken,
      qualityId,
      allowPreview,
      outputPath: videoPath,
      client,
      paths,
      ffmpegPath,
      getPlatformCookieJar,
      getPlatformCookie,
      fallbackSniff,
      signal,
      onProgress: (p) => emitStep('video', p.phase === 'mux' ? '无损封装视频…' : '下载无损视频…', p.percent || 0),
      deps,
    });
    downloadedVideoPath = out.outputPath;
    savedFiles.push(out.outputPath);
    completedSteps += 1;
  }

  if (want.audio) {
    const ext = audioFormat === 'mp3' ? 'mp3' : 'm4a';
    emitStep('audio', `提取原声 ${ext.toUpperCase()}…`, 0);
    const audioPath = path.join(bundleDir, `${title}.${ext}`);
    const cached = getProbeCache(activeProbeToken);
    const out = await audioDownload.downloadResultAudio({
      result,
      format: ext,
      allowPreview,
      prefetchedStreams: cached && cached.sourceType === 'bilibili' ? cached.audioStreams : null,
      prefetchedStreamMeta: cached && cached.sourceType === 'bilibili' ? cached.meta : null,
      outputPath: audioPath,
      client,
      paths,
      ffmpegPath,
      getPlatformCookieJar,
      getPlatformCookie,
      fallbackSniff,
      signal,
      onProgress: (p) => emitStep('audio', `保存原声 ${ext.toUpperCase()}…`, p.percent || 0),
      deps,
    });
    savedFiles.push(out.outputPath);
    completedSteps += 1;
  }

  if (want.cover) {
    emitStep('images', '保存封面与原图…', 0);
    try {
      const imgRes = await downloadImageCollection({
        result,
        probeToken: activeProbeToken,
        targetDir: bundleDir,
        subFolderName: title,
        client,
        ffmpegPath,
        getPlatformCookieJar,
        getPlatformCookie,
        fallbackSniff,
        signal,
        onProgress: (p) => emitStep('images', '保存封面与原图…', p.percent || 0),
        deps,
      });
      savedFiles.push(...imgRes.files);
    } catch (err) {
      if (isAbortError(err)) throw err;
      if (totalSteps === 1) throw err;
    }
    completedSteps += 1;
  }

  let capturedFrames = [];
  if (want.keyframes) {
    emitStep('keyframes', '抽取视频关键帧…', 5);
    let tmpFrameVideo = '';
    try {
      let frameSourcePath = downloadedVideoPath || (cap.sourceType === 'local' ? String(result.localPath || '') : '');
      if (!frameSourcePath || !fs.existsSync(frameSourcePath)) {
        fs.mkdirSync(paths.tmpDir, { recursive: true });
        tmpFrameVideo = path.join(paths.tmpDir, `kf-src-${process.pid}-${Date.now()}.mp4`);
        const cached = getProbeCache(activeProbeToken);
        // 仅用于抽帧时优先选最低码率视频流，极大提速且省流量
        const lowestQualityId =
          cached && Array.isArray(cached.videoStreams) && cached.videoStreams.length
            ? cached.videoStreams[cached.videoStreams.length - 1].id
            : qualityId;
        await downloadResultVideo({
          result,
          probeToken: activeProbeToken,
          qualityId: lowestQualityId,
          allowPreview: true,
          outputPath: tmpFrameVideo,
          client,
          paths,
          ffmpegPath,
          getPlatformCookieJar,
          getPlatformCookie,
          fallbackSniff,
          signal,
          onProgress: (p) => emitStep('keyframes', '拉取画面抽帧…', Math.round((p.percent || 0) * 0.6)),
          deps,
        });
        frameSourcePath = tmpFrameVideo;
      }
      if (frameSourcePath && fs.existsSync(frameSourcePath)) {
        const timestamps = computeKeyframeTimestamps(result);
        const kfDir = path.join(bundleDir, 'keyframes');
        const frames = await mediaToolsImpl.captureKeyframes({
          ffmpegPath,
          inputPath: frameSourcePath,
          timestamps,
          outputDir: kfDir,
          maxWidth: 1280,
          signal,
          onProgress: (p) => emitStep('keyframes', '抽取视频关键帧…', 60 + Math.round((p.percent || 0) * 0.4)),
        });
        capturedFrames = frames.map((f) => ({ ...f, relPath: `./keyframes/${f.filename}` }));
        savedFiles.push(...frames.map((f) => f.filePath));
      }
    } catch (err) {
      if (isAbortError(err)) throw err;
    } finally {
      if (tmpFrameVideo) await fsp.rm(tmpFrameVideo, { force: true }).catch(() => {});
    }
    completedSteps += 1;
  }

  if (want.srt) {
    emitStep('export', '写入 SRT 字幕…', 50);
    const srtPath = path.join(bundleDir, `${title}.srt`);
    await atomicWriteFile(srtPath, `${finalSrt}\n`);
    savedFiles.push(srtPath);
    completedSteps += 1;
  }

  if (want.md) {
    emitStep('export', '写入 Markdown 文稿…', 50);
    const rendered = await exporter.renderExport('md', result, {
      body: docBody,
      fontPoints,
      includeMeta,
      keyframes: capturedFrames,
    });
    const mdPath = path.join(bundleDir, `${title}.md`);
    await atomicWriteFile(mdPath, rendered.data);
    savedFiles.push(mdPath);
    completedSteps += 1;
  }

  if (want.docx) {
    emitStep('export', '写入 Word 文稿…', 50);
    const rendered = await exporter.renderExport('docx', result, {
      body: docBody,
      fontPoints,
      includeMeta,
      keyframes: capturedFrames,
    });
    const docxPath = path.join(bundleDir, `${title}.docx`);
    await atomicWriteFile(docxPath, rendered.data);
    savedFiles.push(docxPath);
    completedSteps += 1;
  }

  onProgress({ phase: 'done', label: '素材包已生成', percent: 100, kind: 'bundle' });
  return {
    bundleDir,
    files: savedFiles,
    count: savedFiles.length,
    keyframesCount: capturedFrames.length,
  };
}

module.exports = {
  formatBytesText,
  guessImageExt,
  getMediaDownloadCapability,
  buildVideoFilename,
  probeDownloadOptions,
  downloadResultVideo,
  downloadImageCollection,
  downloadAssetBundle,
  getProbeCache,
  clearProbeCache,
};
