'use strict';

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');

const video = require('./video');
const providers = require('./providers');
const mediaTools = require('./mediaTools');
const { ExtractError } = require('./extract');
const { sanitizeFilename, throwIfAborted } = require('./util');

/**
 * 判断结果页当前条目是否支持下载原声音频，并返回来源展示文案与封装能力。
 */
function getAudioDownloadCapability(result) {
  if (!result || typeof result !== 'object') {
    return { supported: false, sourceType: 'none', label: '', hint: '', canCopyM4a: false };
  }
  if (result.source === 'xhs-note' || result.source === 'weixin-article') {
    return {
      supported: false,
      sourceType: result.source,
      label: result.source === 'weixin-article' ? '微信公众号文章' : '小红书图文笔记',
      hint: '纯图文内容不包含音频轨',
      canCopyM4a: false,
    };
  }
  if (result.source === 'local') {
    const hasPath = typeof result.localPath === 'string' && result.localPath.trim().length > 0;
    return {
      supported: hasPath,
      sourceType: 'local',
      label: '本地源音视频',
      hint: '直接从本地音视频文件提取纯净音频轨',
      canCopyM4a: false,
    };
  }
  const platform = result.platform || (result.source === 'douyin' || result.source === 'xiaohongshu' ? result.source : 'bilibili');
  if (platform === 'bilibili') {
    const v = result.video || {};
    const access = v.access && typeof v.access === 'object' ? v.access : {};
    const cid = Number((result.page && result.page.cid) || (Array.isArray(v.pages) && v.pages[0] && v.pages[0].cid) || 0);
    const hasId = Boolean((v.bvid && String(v.bvid).trim()) || Number(v.aid) > 0);
    const expectedDurationSec = Number((result.page && result.page.duration) || v.duration || 0);
    return {
      supported: hasId && cid > 0,
      sourceType: 'bilibili',
      label: 'B 站高音质音轨',
      hint: '优先拉取高码率原声轨（192K / 132K），M4A 优先无损直出',
      canCopyM4a: true,
      isUpowerExclusive: Boolean(access.isUpowerExclusive),
      requiresCharge: Boolean(access.requiresCharge),
      requiresPay: Boolean(access.requiresPay),
      expectedDurationSec,
    };
  }
  if (platform === 'douyin') {
    const url = result.pageUrl || (result.video && result.video.url) || '';
    return {
      supported: Boolean(url),
      sourceType: 'douyin',
      label: '抖音原视频音轨',
      hint: '按需拉取原视频流并提取纯净音频',
      canCopyM4a: false,
    };
  }
  if (platform === 'xiaohongshu') {
    const url = result.pageUrl || (result.video && result.video.url) || '';
    return {
      supported: Boolean(url),
      sourceType: 'xiaohongshu',
      label: '小红书视频音轨',
      hint: '按需拉取原视频流并提取纯净音频',
      canCopyM4a: false,
    };
  }
  if (platform === 'kuaishou') {
    const url = result.pageUrl || (result.video && result.video.url) || '';
    return {
      supported: Boolean(url),
      sourceType: 'kuaishou',
      label: '快手原视频音轨',
      hint: '按需拉取快手无水印原流并提取纯净音频',
      canCopyM4a: false,
    };
  }
  if (platform === 'weixin') {
    const url = result.pageUrl || (result.video && result.video.url) || '';
    return {
      supported: Boolean(url),
      sourceType: 'weixin',
      label: '微信音视频音轨',
      hint: '按需拉取微信媒体流并提取纯净音频',
      canCopyM4a: false,
    };
  }
  return { supported: false, sourceType: 'unknown', label: '', hint: '', canCopyM4a: false };
}

/**
 * 为下载音频场景重排 B 站音轨列表：
 * 优先高码率常规高兼容 DASH 音轨（如 192K / 132K / 64K 降序），
 * 其次尝试 Hi-Res / 杜比等特殊编码，最后以单流媒体兜底。
 */
function pickDownloadStreams(streams) {
  if (!Array.isArray(streams) || !streams.length) return [];
  const standard = [];
  const special = [];
  const fallback = [];
  for (const s of streams) {
    if (!s || !Array.isArray(s.urls) || !s.urls.length) continue;
    const q = String(s.quality || '');
    if (q === '单流媒体') fallback.push(s);
    else if (/杜比|Hi-Res|无损/i.test(q)) special.push(s);
    else standard.push(s);
  }
  const byBandwidthDesc = (a, b) => (Number(b.bandwidth) || 0) - (Number(a.bandwidth) || 0);
  return [...standard.sort(byBandwidthDesc), ...special.sort(byBandwidthDesc), ...fallback.sort(byBandwidthDesc)];
}

function formatSliceTagSec(sec) {
  const total = Math.max(0, Math.floor(Number(sec) || 0));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) return `${h}h${String(m).padStart(2, '0')}m${String(s).padStart(2, '0')}s`;
  return `${String(m).padStart(2, '0')}m${String(s).padStart(2, '0')}s`;
}

/** 校验试看流是否允许继续下载；不允许或切片起始时间超出试看范围时抛出 PREVIEW_AUDIO_ONLY。 */
function assertPreviewDownloadAllowed(streamMeta, { allowPreview = false, startSec = 0 } = {}) {
  if (!streamMeta || !streamMeta.isPreview) return;
  const safeStart = Number.isFinite(Number(startSec)) && Number(startSec) > 0 ? Number(startSec) : 0;
  const sliceOutOfRange = Boolean(safeStart > 0 && streamMeta.streamDurationSec > 0 && safeStart >= streamMeta.streamDurationSec);
  if (sliceOutOfRange || !allowPreview) {
    const previewInfo = {
      reason: streamMeta.reason,
      streamDurationSec: streamMeta.streamDurationSec,
      expectedDurationSec: streamMeta.expectedDurationSec,
      isUpowerExclusive: Boolean(streamMeta.isUpowerExclusive),
      sliceOutOfRange,
    };
    throw new ExtractError(
      'PREVIEW_AUDIO_ONLY',
      video.formatPreviewWarning(streamMeta, { context: 'download', sliceOutOfRange }),
      { previewInfo },
    );
  }
}

/** 生成跨平台安全音频建议文件名（不含扩展名）。 */
function buildAudioFilename(result, { startSec = 0, endSec = 0, previewDurationSec = 0 } = {}) {
  const v = (result && result.video) || {};
  const page = (result && result.page) || {};
  const pageSuffix =
    Array.isArray(v.pages) && v.pages.length > 1 && page.page
      ? `（${page.part || `P${page.page}`}）`
      : '';
  let baseTitle = (v.title && String(v.title).trim()) || '';
  if (!baseTitle && result && result.localPath) {
    baseTitle = path.basename(result.localPath, path.extname(result.localPath));
  }
  const safeStart = Number.isFinite(Number(startSec)) && Number(startSec) > 0 ? Number(startSec) : 0;
  const safeEnd = Number.isFinite(Number(endSec)) && Number(endSec) > safeStart ? Number(endSec) : 0;
  let sliceSuffix = '';
  if (safeStart > 0 && safeEnd > 0) sliceSuffix = ` (${formatSliceTagSec(safeStart)}-${formatSliceTagSec(safeEnd)})`;
  else if (safeStart > 0) sliceSuffix = ` (${formatSliceTagSec(safeStart)}起)`;
  else if (safeEnd > 0) sliceSuffix = ` (至${formatSliceTagSec(safeEnd)})`;
  const safePreviewSec = Number.isFinite(Number(previewDurationSec)) && Number(previewDurationSec) > 0 ? Math.round(Number(previewDurationSec)) : 0;
  const previewSuffix = safePreviewSec > 0 && !sliceSuffix ? `（试看前${video.formatDuration(safePreviewSec).replace(/\s+/g, '')}）` : '';
  return sanitizeFilename(`${baseTitle || '提取音频'}${pageSuffix}${previewSuffix}${sliceSuffix}`, '提取音频');
}

/**
 * 全平台结果页音频下载统一执行器：
 * - 本地文件：直接 ffmpeg 转码 / 切片；
 * - B 站：高音质优先拉取音轨 → M4A 无损直出或 MP3 转码；
 * - 抖音 / 小红书视频：按需拉取最新视频流 → ffmpeg 抽取纯净音轨；
 * 无论成功、失败还是取消，均在 finally 清理临时媒体文件。
 */
async function downloadResultAudio({
  result,
  format = 'mp3',
  startSec = 0,
  endSec = 0,
  allowPreview = false,
  prefetchedStreams = null,
  prefetchedStreamMeta = null,
  prefetchedMediaUrls = null,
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
  const cap = getAudioDownloadCapability(result);
  if (!cap.supported) {
    throw new ExtractError('NO_AUDIO', cap.hint || '当前文稿来源不支持下载音频。');
  }
  const ext = format === 'm4a' ? 'm4a' : 'mp3';
  const safeStart = Number.isFinite(Number(startSec)) && Number(startSec) > 0 ? Number(startSec) : 0;
  const safeEnd = Number.isFinite(Number(endSec)) && Number(endSec) > safeStart ? Number(endSec) : 0;

  const videoImpl = { ...video, ...(deps.video || {}) };
  const douyinImpl = { ...providers.douyin, ...(deps.douyin || {}) };
  const xhsImpl = { ...providers.xiaohongshu, ...(deps.xiaohongshu || {}) };
  const mediaToolsImpl = { ...mediaTools, ...(deps.mediaTools || {}) };

  throwIfAborted(signal);

  if (cap.sourceType === 'local') {
    const localPath = String(result.localPath || '').trim();
    if (!localPath || !path.isAbsolute(localPath) || !fs.existsSync(localPath)) {
      throw new ExtractError('FILE_NOT_FOUND', '原本地音视频文件已被移动或删除，无法提取音频。');
    }
    onProgress({ phase: 'convert', percent: 0, format: ext });
    const out = await mediaToolsImpl.extractAudioFile({
      ffmpegPath,
      inputPath: localPath,
      outputPath,
      format: ext,
      startSec: safeStart,
      endSec: safeEnd,
      preferCopy: false,
      signal,
      onProgress: (p) => onProgress({ phase: 'convert', percent: Math.max(0, Math.min(99, Math.round(p.percent || 0))), format: ext }),
    });
    onProgress({ phase: 'done', percent: 100, format: ext });
    return { outputPath: out.outputPath, durationSec: out.durationSec, format: ext };
  }

  fs.mkdirSync(paths.tmpDir, { recursive: true });
  const tmpExt = cap.sourceType === 'bilibili' ? 'm4s' : 'mp4';
  const tmpMediaPath = path.join(paths.tmpDir, `audio-dl-${cap.sourceType}-${process.pid}-${Date.now()}.${tmpExt}`);

  const reportDownload = ({ received = 0, total = 0, bytesPerSec = 0 } = {}) => {
    const ratio = total > 0 ? Math.max(0, Math.min(1, received / total)) : 0;
    onProgress({
      phase: 'download',
      percent: Math.round(5 + ratio * 65),
      received,
      total,
      bytesPerSec,
      format: ext,
    });
  };

  let streamMeta = null;
  try {
    onProgress({ phase: 'resolve', percent: 5, format: ext });
    if (cap.sourceType === 'bilibili') {
      const v = result.video || {};
      const cid = Number((result.page && result.page.cid) || (Array.isArray(v.pages) && v.pages[0] && v.pages[0].cid) || 0);
      let rawStreams;
      if (Array.isArray(prefetchedStreams)) {
        rawStreams = prefetchedStreams;
        streamMeta = prefetchedStreamMeta || prefetchedStreams.streamMeta || null;
      } else if (deps.video && typeof deps.video.listAudioStreams === 'function' && typeof deps.video.inspectAudioStreams !== 'function') {
        rawStreams = await videoImpl.listAudioStreams(client, v, cid, { signal });
        streamMeta = (rawStreams && rawStreams.streamMeta) || null;
      } else {
        const inspected = await videoImpl.inspectAudioStreams(client, v, cid, {
          signal,
          pageDuration: cap.expectedDurationSec,
        });
        rawStreams = inspected.streams;
        streamMeta = inspected.meta;
      }
      const streams = pickDownloadStreams(rawStreams);
      if (!streams.length) {
        throw new ExtractError('NO_AUDIO', '没有获取到该视频的音频流，可能需要登录 B 站后再试。');
      }
      assertPreviewDownloadAllowed(streamMeta, { allowPreview, startSec: safeStart });
      await videoImpl.downloadAudio(client, streams, tmpMediaPath, { signal, onProgress: reportDownload });
    } else if (cap.sourceType === 'douyin') {
      const sourceUrl = result.pageUrl || (result.video && result.video.url) || '';
      const cookieJar = typeof getPlatformCookieJar === 'function' ? await getPlatformCookieJar('douyin') : null;
      const cookieHeader = !cookieJar && typeof getPlatformCookie === 'function' ? await getPlatformCookie('douyin') : '';
      const urls =
        Array.isArray(prefetchedMediaUrls) && prefetchedMediaUrls.length
          ? prefetchedMediaUrls
          : (await douyinImpl.fetchDouyinVideo(sourceUrl, { cookieJar, cookieHeader, fallbackSniff, signal })).videoUrls;
      await douyinImpl.downloadDouyinMedia(urls, tmpMediaPath, {
        cookieJar,
        cookieHeader,
        signal,
        onProgress: reportDownload,
      });
    } else if (cap.sourceType === 'xiaohongshu') {
      const sourceUrl = result.pageUrl || (result.video && result.video.url) || '';
      const cookieJar = typeof getPlatformCookieJar === 'function' ? await getPlatformCookieJar('xiaohongshu') : null;
      const cookieHeader = !cookieJar && typeof getPlatformCookie === 'function' ? await getPlatformCookie('xiaohongshu') : '';
      let urls = Array.isArray(prefetchedMediaUrls) && prefetchedMediaUrls.length ? prefetchedMediaUrls : null;
      if (!urls) {
        const meta = await xhsImpl.fetchXhsNote(sourceUrl, { cookieJar, cookieHeader, fallbackSniff, signal });
        if (!meta.isVideo || !Array.isArray(meta.videoUrls) || !meta.videoUrls.length) {
          throw new ExtractError('NO_AUDIO', '这条小红书内容不包含可下载的视频音频轨。');
        }
        urls = meta.videoUrls;
      }
      await xhsImpl.downloadXhsMedia(urls, tmpMediaPath, {
        cookieJar,
        cookieHeader,
        signal,
        onProgress: reportDownload,
      });
    } else if (cap.sourceType === 'kuaishou') {
      const sourceUrl = result.pageUrl || (result.video && result.video.url) || '';
      const cookieJar = typeof getPlatformCookieJar === 'function' ? await getPlatformCookieJar('kuaishou') : null;
      const cookieHeader = !cookieJar && typeof getPlatformCookie === 'function' ? await getPlatformCookie('kuaishou') : '';
      const urls =
        Array.isArray(prefetchedMediaUrls) && prefetchedMediaUrls.length
          ? prefetchedMediaUrls
          : (await providers.kuaishou.fetchKuaishouVideo(sourceUrl, { cookieJar, cookieHeader, fallbackSniff, signal })).videoUrls;
      await providers.kuaishou.downloadKuaishouMedia(urls, tmpMediaPath, { cookieJar, cookieHeader, signal, onProgress: reportDownload });
    } else if (cap.sourceType === 'weixin') {
      const sourceUrl = result.pageUrl || (result.video && result.video.url) || '';
      const cookieJar = typeof getPlatformCookieJar === 'function' ? await getPlatformCookieJar('weixin') : null;
      const cookieHeader = !cookieJar && typeof getPlatformCookie === 'function' ? await getPlatformCookie('weixin') : '';
      let urls = Array.isArray(prefetchedMediaUrls) && prefetchedMediaUrls.length ? prefetchedMediaUrls : null;
      if (!urls) {
        const meta = await providers.weixin.fetchWeixinContent(sourceUrl, { cookieJar, cookieHeader, fallbackSniff, signal });
        urls = meta.audioUrls.length ? meta.audioUrls : meta.videoUrls;
      }
      if (!urls.length) throw new ExtractError('NO_AUDIO', '这条微信内容不包含可下载的音视频轨。');
      await providers.weixin.downloadWeixinMedia(urls, tmpMediaPath, { cookieJar, cookieHeader, signal, onProgress: reportDownload });
    }

    throwIfAborted(signal);
    onProgress({ phase: 'convert', percent: 72, format: ext });
    const out = await mediaToolsImpl.extractAudioFile({
      ffmpegPath,
      inputPath: tmpMediaPath,
      outputPath,
      format: ext,
      startSec: safeStart,
      endSec: safeEnd,
      preferCopy: cap.canCopyM4a && ext === 'm4a',
      signal,
      onProgress: (p) => {
        const mapped = 72 + Math.round((Math.max(0, Math.min(100, p.percent || 0)) / 100) * 27);
        onProgress({ phase: 'convert', percent: Math.min(99, mapped), format: ext });
      },
    });
    onProgress({ phase: 'done', percent: 100, format: ext });
    return {
      outputPath: out.outputPath,
      durationSec: out.durationSec,
      format: ext,
      isPreview: Boolean(streamMeta && streamMeta.isPreview),
      streamDurationSec: streamMeta ? streamMeta.streamDurationSec : 0,
      expectedDurationSec: streamMeta ? streamMeta.expectedDurationSec : 0,
    };
  } finally {
    await fsp.rm(tmpMediaPath, { force: true }).catch(() => {});
  }
}

module.exports = {
  getAudioDownloadCapability,
  pickDownloadStreams,
  assertPreviewDownloadAllowed,
  buildAudioFilename,
  downloadResultAudio,
};
