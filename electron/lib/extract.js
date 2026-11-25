'use strict';

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');

const video = require('./video');
const asr = require('./asr');
const providers = require('./providers');
const { buildTranscript } = require('./transcript');
const { throwIfAborted } = require('./util');
const { isAbortError } = require('./safeFetch');
const { BiliError } = require('./client');

/** 提取过程中的业务错误：code 供界面判断，message 是给用户看的中文说明，extra 可携带结构化引导信息。 */
class ExtractError extends Error {
  constructor(code, message, extra = null) {
    super(message);
    this.name = 'ExtractError';
    this.code = code;
    if (extra && typeof extra === 'object') this.extra = extra;
  }
}

/** 把任意错误转换成给用户看的说明。 */
function toUserError(err) {
  if (!err) return { code: 'UNKNOWN', message: '发生未知错误。' };
  if (err.name === 'AbortError') return { code: 'ABORTED', message: '已取消。' };
  if (err instanceof ExtractError || err instanceof BiliError || err instanceof video.ParseError) {
    const base = { code: String(err.code || err.name), message: err.userMessage || err.message };
    return err.extra && typeof err.extra === 'object' ? { ...base, ...err.extra } : base;
  }
  if (err.code) return { code: String(err.code), message: err.userMessage || err.message || String(err) };
  return { code: 'UNKNOWN', message: err.message || String(err) };
}

/**
 * 一次提取的完整流程：识别链接 → 视频信息 → 字幕（没有则本地语音识别）→ 整理成文稿。
 *
 * @param {object} options
 * @param {object} options.client createClient 返回的接口客户端
 * @param {string} options.input 用户粘贴的内容
 * @param {number|null} [options.page] 指定的分 P
 * @param {boolean} [options.whisperEnabled] 没有字幕时是否启用本地语音识别
 * @param {boolean} [options.forceWhisper] 跳过字幕，强制使用本地语音识别
 * @param {string} [options.modelId] 识别模型
 * @param {{modelsDir: string, tmpDir: string}} options.paths
 * @param {(event: object) => void} [options.onEvent] 进度回调
 * @param {AbortSignal} [options.signal]
 * @param {string|null} [options.whisperPath]
 * @param {string|null} [options.ffmpegPath]
 * @returns {Promise<object>} 提取结果；多 P 视频未指定分 P 时返回 { needsPage: true, ... }
 */
async function extractTranscript(options) {
  const {
    client,
    input,
    whisperEnabled = true,
    forceWhisper = false,
    allowPreview = false,
    subtitleId = null,
    modelId,
    language = 'zh',
    hotwords = '',
    mirrorFirst = true,
    ensureModelImpl = null,
    paths,
    onEvent = () => {},
    signal,
    whisperPath,
    ffmpegPath,
    deps = {},
  } = options;
  // 语音识别相关函数可以注入，测试时用假实现
  const asrImpl = { ...asr, ...deps.asr };
  const page = options.page ?? null;
  const emit = (phase, state, message, extra = {}) => onEvent({ phase, state, message, ...extra });

  // 1. 识别链接
  emit('parse', 'start', '识别链接');
  let parsed = video.parseInput(input);
  if (parsed.kind === 'short') {
    emit('parse', 'progress', '展开短链接');
    parsed = await video.resolveInput(client, parsed, { signal });
  }
  if (parsed.kind === 'collection') {
    const labelMap = { fav: 'B 站收藏夹', season: 'UP 主合集', watchlater: '稍后再看' };
    emit('parse', 'done', labelMap[parsed.collectionType] || 'B 站视频列表');
    emit('video', 'start', '读取合集/列表视频');
    const collection = await video.fetchCollection(client, parsed, { signal });
    emit('video', 'done', `${collection.title}（共 ${collection.count} 个视频）`);
    return { needsCollectionChoice: true, collection };
  }
  emit('parse', 'done', parsed.kind === 'bvid' ? parsed.bvid : `av${parsed.aid}`);

  // 2. 视频信息
  emit('video', 'start', '获取视频信息');
  const info = await video.fetchVideo(client, parsed, { signal });
  const selected = video.selectPage(info, parsed.page ?? page);
  const base = {
    video: info,
    page: {
      page: selected.page,
      part: selected.part,
      cid: selected.cid,
      duration: selected.duration,
      durationText: selected.durationText || video.formatDuration(selected.duration),
    },
    pageUrl: info.pages.length > 1 ? `${info.url}?p=${selected.page}` : info.url,
  };
  emit('video', 'done', info.pages.length > 1 ? `共 ${info.pages.length} P` : info.title);
  // 多 P 视频且用户没有指定：先把分 P 列表交给界面选择
  if (selected.needsChoice) return { ...base, needsPage: true };

  // 3. 字幕
  let subtitles = [];
  let chapters = [];
  let attempts = [];
  let subtitleAllFailed = false;
  let subtitleLastErrorCode = '';
  if (!forceWhisper) {
    emit('subtitle', 'start', '查找字幕');
    ({
      subtitles,
      chapters = [],
      attempts,
      allFailed: subtitleAllFailed = false,
      lastErrorCode: subtitleLastErrorCode = '',
    } = await video.listSubtitles(client, info, selected.cid, { signal, includeWbi: client.hasSigner() }));
  }
  if (!chapters.length && selected.cid && typeof video.fetchVideoChapters === 'function') {
    chapters = await video.fetchVideoChapters(client, info, selected.cid, { signal });
  }
  const chosen = forceWhisper ? null : video.pickSubtitle(subtitles, subtitleId);
  let cues = null;
  let source = null;
  let subtitle = null;
  let model = null;
  let subtitleFallbackReason = '';
  let audioPreview = null;
  if (chosen) {
    emit('subtitle', 'progress', `下载字幕：${chosen.lanDoc}`);
    const downloaded = await video.downloadSubtitle(client, chosen.url, { signal });
    // 只有空白内容的字幕等同于没有字幕
    cues = downloaded.filter((cue) => cue.text.trim());
    if (cues.length) {
      source = 'subtitle';
      subtitle = chosen;
    } else {
      cues = null;
    }
  }
  if (source === 'subtitle') {
    emit('subtitle', 'done', `${chosen.lanDoc}${chosen.isAi ? '（自动生成）' : ''}，共 ${cues.length} 条`);
  } else {
    const subtitleRestricted = !forceWhisper && subtitleAllFailed;
    if (subtitleRestricted) {
      subtitleFallbackReason =
        subtitleLastErrorCode === '-101' || subtitleLastErrorCode === '-403'
          ? '字幕接口需要登录后获取，已自动改用本地语音识别'
          : '字幕接口暂不可用，已自动改用本地语音识别';
    }
    emit(
      'subtitle',
      'skipped',
      forceWhisper
        ? '已选择本地语音识别'
        : whisperEnabled
          ? subtitleFallbackReason || '没有可用字幕，改用本地语音识别'
          : subtitleRestricted
            ? '字幕接口暂不可用'
            : '没有可用字幕',
    );
    if (!whisperEnabled) {
      throw new ExtractError(
        subtitleLastErrorCode === '-101' ? '-101' : 'NO_SUBTITLE',
        subtitleRestricted
          ? '无法读取 B 站字幕接口。可以尝试扫码登录，或在设置里开启“本地语音识别”。'
          : '这个视频没有可用的字幕。可以在设置里开启“本地语音识别”，由工具把语音转成文字。',
      );
    }
    // 4. 模型
    const modelIdToUse = modelId || asrImpl.DEFAULT_MODEL_ID;
    const readyBefore = asrImpl.isModelReady(paths.modelsDir, modelIdToUse);
    emit('model', 'start', readyBefore ? '载入识别模型' : '首次使用，下载识别模型');
    const ensureFn = ensureModelImpl || asrImpl.ensureModel;
    const modelFile = await ensureFn(paths.modelsDir, modelIdToUse, {
      signal,
      mirrorFirst,
      onProgress: ({ received, total, bytesPerSec }) =>
        emit('model', 'progress', '下载识别模型', {
          percent: total ? (received / total) * 100 : 0,
          received,
          total,
          bytesPerSec,
        }),
    });
    model = asrImpl.getModel(modelIdToUse);
    emit('model', 'done', `Whisper ${model.label}版已就绪`);

    // 5. 音频
    emit('audio', 'start', '获取音频');
    const { streams, meta: streamMeta } = await video.inspectAudioStreams(client, info, selected.cid, {
      signal,
      pageDuration: selected.duration,
    });
    if (!streams.length) {
      throw new ExtractError('NO_AUDIO', '没有拿到音频流。这个视频可能需要登录后才能播放，或者不是普通的视频稿件。');
    }
    if (streamMeta && streamMeta.isPreview) {
      if (!allowPreview) {
        let hasFullSubtitle = false;
        if (forceWhisper) {
          try {
            const probeSub = await video.listSubtitles(client, info, selected.cid, {
              signal,
              includeWbi: typeof client.hasSigner === 'function' && client.hasSigner(),
            });
            hasFullSubtitle = Boolean(video.pickSubtitle(probeSub.subtitles, subtitleId));
          } catch (err) {
            if (isAbortError(err)) throw err;
            hasFullSubtitle = false;
          }
        }
        const previewInfo = {
          reason: streamMeta.reason,
          streamDurationSec: streamMeta.streamDurationSec,
          expectedDurationSec: streamMeta.expectedDurationSec,
          isUpowerExclusive: streamMeta.isUpowerExclusive,
          hasFullSubtitle,
          forceWhisper: Boolean(forceWhisper),
        };
        throw new ExtractError(
          'PREVIEW_AUDIO_ONLY',
          video.formatPreviewWarning(streamMeta, { hasFullSubtitle, context: 'extract' }),
          { previewInfo },
        );
      }
      audioPreview = {
        isPreview: true,
        reason: streamMeta.reason,
        streamDurationSec: streamMeta.streamDurationSec,
        expectedDurationSec: streamMeta.expectedDurationSec,
      };
      subtitleFallbackReason = video.formatPreviewWarning(streamMeta, { context: 'note' });
    }
    fs.mkdirSync(paths.tmpDir, { recursive: true });
    const audioPath = path.join(paths.tmpDir, `${info.bvid || info.aid}-${selected.cid}.m4s`);
    let totalMs = 0;
    try {
      await video.downloadAudio(client, streams, audioPath, {
        signal,
        onProgress: ({ received, total, bytesPerSec }) =>
          emit('audio', 'progress', '下载音频', {
            percent: total ? (received / total) * 100 : 0,
            received,
            total,
            bytesPerSec,
          }),
      });
      emit('audio', 'done', '音频已就绪');
      // 6. 识别
      emit('asr', 'start', '本地语音识别中（不联网）');
      const recognized = await asrImpl.transcribeAudio({
        audioPath,
        modelsDir: paths.modelsDir,
        modelId: modelIdToUse,
        modelFile,
        language,
        hotwords,
        whisperPath,
        ffmpegPath,
        workDir: paths.tmpDir,
        signal,
        onEvent: ({ type, percent, durationMs }) => {
          if (type === 'progress') emit('asr', 'progress', '本地语音识别中', { percent });
          else if (type === 'asr' && durationMs) emit('asr', 'progress', '本地语音识别中', { detail: durationMs });
        },
      });
      cues = recognized.cues;
      totalMs = recognized.totalMs || 0;
    } finally {
      await fsp.rm(audioPath, { force: true }).catch(() => {});
    }
    source = 'whisper';
    emit(
      'asr',
      'done',
      totalMs > 0 ? `识别出 ${cues.length} 条，耗时 ${Math.round(totalMs / 1000)} 秒` : `识别出 ${cues.length} 条`,
    );
  }

  // 7. 整理（支持 B 站官方 view_points 章节自动小标题）
  emit('format', 'start', '整理文稿');
  const transcript = buildTranscript(cues, { chapters });
  if (!transcript.sentences.length) {
    throw new ExtractError('EMPTY', '没有从音频或字幕里得到任何文字内容。这个视频可能没有人声，或者语音识别没有识别出来。');
  }
  emit(
    'format',
    'done',
    `共 ${transcript.stats.chars} 字，${transcript.stats.paragraphCount} 段${chapters.length >= 2 ? ` · ${chapters.length} 个章节` : ''}`,
  );
  throwIfAborted(signal);

  return {
    ...base,
    platform: 'bilibili',
    needsPage: false,
    source,
    subtitle,
    availableSubtitles: subtitles,
    chapters,
    subtitleFallbackReason,
    audioPreview,
    model: model ? model.id : null,
    modelLabel: model ? `Whisper ${model.label}版` : null,
    transcript,
    subtitleAttempts: attempts,
  };
}

/** 抖音 / 小红书通用媒体下载 + 本地 Whisper 转写流程。 */
async function recognizeDownloadedPlatformMedia({
  platform,
  meta,
  downloadMedia,
  modelId,
  language = 'zh',
  hotwords = '',
  mirrorFirst = true,
  ensureModelImpl = null,
  paths,
  whisperPath,
  ffmpegPath,
  signal,
  emit,
  asrImpl,
}) {
  const modelIdToUse = modelId || asrImpl.DEFAULT_MODEL_ID;
  emit('model', 'start', asrImpl.isModelReady(paths.modelsDir, modelIdToUse) ? '载入识别模型' : '首次使用，下载识别模型');
  const ensureFn = ensureModelImpl || asrImpl.ensureModel;
  const modelFile = await ensureFn(paths.modelsDir, modelIdToUse, {
    signal,
    mirrorFirst,
    onProgress: ({ received, total, bytesPerSec }) =>
      emit('model', 'progress', '下载识别模型', {
        percent: total ? (received / total) * 100 : 0,
        received,
        total,
        bytesPerSec,
      }),
  });
  const model = asrImpl.getModel(modelIdToUse);
  emit('model', 'done', `Whisper ${model.label}版已就绪`);

  emit('audio', 'start', '下载视频音轨');
  fs.mkdirSync(paths.tmpDir, { recursive: true });
  const mediaPath = path.join(paths.tmpDir, `${platform}-${meta.awemeId || meta.noteId || Date.now()}.mp4`);
  let cues = [];
  let totalMs = 0;
  let durationSec = meta.duration || 0;
  try {
    await downloadMedia(mediaPath, ({ received, total, bytesPerSec }) =>
      emit('audio', 'progress', '下载视频音轨', {
        percent: total ? (received / total) * 100 : 0,
        received,
        total,
        bytesPerSec,
      }),
    );
    emit('audio', 'done', '音轨已就绪');

    emit('asr', 'start', '本地语音识别中（不联网）');
    const recognized = await asrImpl.transcribeAudio({
      audioPath: mediaPath,
      modelsDir: paths.modelsDir,
      modelId: modelIdToUse,
      modelFile,
      language,
      hotwords,
      whisperPath,
      ffmpegPath,
      workDir: paths.tmpDir,
      signal,
      onEvent: ({ type, percent, durationMs }) => {
        if (type === 'progress') emit('asr', 'progress', '本地语音识别中', { percent });
        else if (type === 'asr' && durationMs) {
          if (!durationSec) durationSec = Math.round(durationMs / 1000);
          emit('asr', 'progress', '本地语音识别中', { detail: durationMs });
        }
      },
    });
    cues = recognized.cues;
    totalMs = recognized.totalMs || 0;
  } finally {
    await fsp.rm(mediaPath, { force: true }).catch(() => {});
  }

  emit('asr', 'done', totalMs > 0 ? `识别出 ${cues.length} 条，耗时 ${Math.round(totalMs / 1000)} 秒` : `识别出 ${cues.length} 条`);
  emit('format', 'start', '整理文稿');
  const transcript = buildTranscript(cues);
  if (!transcript.sentences.length) {
    throw new ExtractError('EMPTY', '没有从这条视频里识别出清晰人声内容。');
  }
  const finalDuration = durationSec || Math.round(transcript.stats.duration || 0);
  emit('format', 'done', `共 ${transcript.stats.chars} 字，${transcript.stats.paragraphCount} 段`);
  throwIfAborted(signal);

  return {
    platform,
    video: {
      bvid: '',
      aid: 0,
      title: meta.title,
      owner: { name: meta.author || '', mid: 0, face: '' },
      duration: finalDuration,
      durationText: video.formatDuration(finalDuration),
      pic: meta.pic || '',
      desc: meta.desc || '',
      pages: [{ page: 1, cid: 0, part: meta.title, duration: finalDuration, durationText: video.formatDuration(finalDuration) }],
      url: meta.pageUrl || '',
    },
    page: { page: 1, part: meta.title, cid: 0, duration: finalDuration, durationText: video.formatDuration(finalDuration) },
    pageUrl: meta.pageUrl || '',
    needsPage: false,
    source: platform,
    subtitle: null,
    availableSubtitles: [],
    subtitleFallbackReason: '',
    model: model.id,
    modelLabel: `Whisper ${model.label}版`,
    transcript,
    subtitleAttempts: [],
  };
}

/** 统一多平台链接提取入口：自动分流 B 站 / 抖音 / 小红书 / 快手 / 微信生态。 */
async function extractFromInput(options) {
  const platform = providers.detectPlatform(options.input);
  if (platform === 'bilibili') return extractTranscript(options);

  const {
    input,
    whisperEnabled = true,
    forceWhisper = false,
    subtitleId = null,
    modelId,
    language = 'zh',
    hotwords = '',
    mirrorFirst = true,
    ensureModelImpl = null,
    paths,
    onEvent = () => {},
    signal,
    whisperPath,
    ffmpegPath,
    getPlatformCookie = null,
    getPlatformCookieJar = null,
    fallbackSniff = null,
    deps = {},
  } = options;
  const asrImpl = { ...asr, ...deps.asr };
  const emit = (phase, state, message, extra = {}) => onEvent({ phase, state, message, ...extra });

  const platformNames = {
    douyin: '抖音',
    xiaohongshu: '小红书',
    kuaishou: '快手',
    weixin: '微信',
  };
  emit('parse', 'start', `识别${platformNames[platform] || '视频'}链接`);
  const cookieJar = typeof getPlatformCookieJar === 'function' ? await getPlatformCookieJar(platform) : null;
  const cookieHeader = !cookieJar && typeof getPlatformCookie === 'function' ? await getPlatformCookie(platform) : '';

  if (platform === 'douyin') {
    const meta = await providers.douyin.fetchDouyinVideo(input, {
      cookieJar,
      cookieHeader,
      fallbackSniff,
      signal,
      onEvent: emit,
    });
    return recognizeDownloadedPlatformMedia({
      platform: 'douyin',
      meta,
      downloadMedia: (target, onProgress) =>
        providers.douyin.downloadDouyinMedia(meta.videoUrls, target, { cookieJar, cookieHeader, signal, onProgress }),
      modelId,
      language,
      hotwords,
      mirrorFirst,
      ensureModelImpl,
      paths,
      whisperPath,
      ffmpegPath,
      signal,
      emit,
      asrImpl,
    });
  }

  if (platform === 'kuaishou') {
    const meta = await providers.kuaishou.fetchKuaishouVideo(input, {
      cookieJar,
      cookieHeader,
      fallbackSniff,
      signal,
      onEvent: emit,
    });
    return recognizeDownloadedPlatformMedia({
      platform: 'kuaishou',
      meta,
      downloadMedia: (target, onProgress) =>
        providers.kuaishou.downloadKuaishouMedia(meta.videoUrls, target, { cookieJar, cookieHeader, signal, onProgress }),
      modelId,
      language,
      hotwords,
      mirrorFirst,
      ensureModelImpl,
      paths,
      whisperPath,
      ffmpegPath,
      signal,
      emit,
      asrImpl,
    });
  }

  if (platform === 'weixin') {
    const meta = await providers.weixin.fetchWeixinContent(input, {
      cookieJar,
      cookieHeader,
      fallbackSniff,
      signal,
      onEvent: emit,
    });
    if (meta.isArticleOnly || (!meta.videoUrls.length && !meta.audioUrls.length)) {
      const paragraphs = Array.isArray(meta.paragraphs) && meta.paragraphs.length ? meta.paragraphs : [meta.title, meta.desc].filter(Boolean);
      const plainText = paragraphs.join('\n\n').trim();
      if (!plainText) throw new ExtractError('EMPTY', '这条公众号文章没有可提取的文字内容。');
      emit('format', 'start', '整理公众号文章');
      const sentences = paragraphs.map((text) => ({ start: 0, end: 0, text }));
      const transcript = {
        sentences,
        paragraphs,
        plainText,
        timestamped: plainText,
        srt: '',
        stats: {
          mode: 'note',
          cueCount: sentences.length,
          sentenceCount: sentences.length,
          paragraphCount: paragraphs.length,
          chars: plainText.replace(/\s/g, '').length,
          duration: 0,
        },
      };
      emit('format', 'done', `公众号文章共 ${transcript.stats.chars} 字`);
      return {
        platform: 'weixin',
        video: {
          bvid: '',
          aid: 0,
          title: meta.title,
          owner: { name: meta.author || '', mid: 0, face: '' },
          duration: 0,
          durationText: '',
          pic: meta.pic || '',
          desc: meta.desc || '',
          pages: [{ page: 1, cid: 0, part: meta.title, duration: 0, durationText: '' }],
          url: meta.pageUrl || '',
        },
        page: { page: 1, part: meta.title, cid: 0, duration: 0, durationText: '' },
        pageUrl: meta.pageUrl || '',
        needsPage: false,
        source: 'weixin-article',
        images: Array.isArray(meta.imageUrls) ? meta.imageUrls : [],
        subtitle: null,
        availableSubtitles: [],
        subtitleFallbackReason: '',
        model: null,
        modelLabel: null,
        transcript,
        subtitleAttempts: [],
      };
    }
    const mediaUrls = meta.videoUrls.length ? meta.videoUrls : meta.audioUrls;
    return recognizeDownloadedPlatformMedia({
      platform: 'weixin',
      meta,
      downloadMedia: (target, onProgress) =>
        providers.weixin.downloadWeixinMedia(mediaUrls, target, { cookieJar, cookieHeader, signal, onProgress }),
      modelId,
      language,
      hotwords,
      mirrorFirst,
      ensureModelImpl,
      paths,
      whisperPath,
      ffmpegPath,
      signal,
      emit,
      asrImpl,
    });
  }

  const meta = await providers.xiaohongshu.fetchXhsNote(input, {
    cookieJar,
    cookieHeader,
    fallbackSniff,
    signal,
    onEvent: emit,
  });
  if (!meta.isVideo) {
    const bodyText = [meta.title, meta.desc].filter(Boolean).join('\n\n').trim();
    if (!bodyText) throw new ExtractError('EMPTY', '这条小红书图文笔记没有可提取的文字内容。');
    emit('format', 'start', '整理图文笔记');
    const paragraphs = bodyText.split(/\n+/).map((s) => s.trim()).filter(Boolean);
    const plainText = paragraphs.join('\n\n');
    const sentences = paragraphs.map((text) => ({ start: 0, end: 0, text }));
    const transcript = {
      sentences,
      paragraphs,
      plainText,
      timestamped: plainText,
      srt: '',
      stats: {
        mode: 'note',
        cueCount: sentences.length,
        sentenceCount: sentences.length,
        paragraphCount: paragraphs.length,
        chars: plainText.replace(/\s/g, '').length,
        duration: 0,
      },
    };
    emit('format', 'done', `图文笔记共 ${transcript.stats.chars} 字`);
    return {
      platform: 'xiaohongshu',
      video: {
        bvid: '',
        aid: 0,
        title: meta.title,
        owner: { name: meta.author || '', mid: 0, face: '' },
        duration: 0,
        durationText: '',
        pic: meta.pic || '',
        desc: meta.desc || '',
        pages: [{ page: 1, cid: 0, part: meta.title, duration: 0, durationText: '' }],
        url: meta.pageUrl || '',
      },
      page: { page: 1, part: meta.title, cid: 0, duration: 0, durationText: '' },
      pageUrl: meta.pageUrl || '',
      needsPage: false,
      source: 'xhs-note',
      images: Array.isArray(meta.imageUrls) ? meta.imageUrls : [],
      subtitle: null,
      availableSubtitles: [],
      subtitleFallbackReason: '',
      model: null,
      modelLabel: null,
      transcript,
      subtitleAttempts: [],
    };
  }

  return recognizeDownloadedPlatformMedia({
    platform: 'xiaohongshu',
    meta,
    downloadMedia: (target, onProgress) =>
      providers.xiaohongshu.downloadXhsMedia(meta.videoUrls, target, { cookieJar, cookieHeader, signal, onProgress }),
    modelId,
    language,
    hotwords,
    mirrorFirst,
    ensureModelImpl,
    paths,
    whisperPath,
    ffmpegPath,
    signal,
    emit,
    asrImpl,
  });
}

/** 直接对本地音视频文件执行语音识别与文稿整理（支持语种、热词与起止时间切片）。 */
async function extractLocalMedia(options) {
  const {
    filePath,
    modelId,
    language = 'zh',
    hotwords = '',
    startSec = 0,
    endSec = 0,
    mirrorFirst = true,
    ensureModelImpl = null,
    paths,
    onEvent = () => {},
    signal,
    whisperPath,
    ffmpegPath,
    deps = {},
  } = options;
  const asrImpl = { ...asr, ...deps.asr };
  const emit = (phase, state, message, extra = {}) => onEvent({ phase, state, message, ...extra });

  if (!filePath || !fs.existsSync(filePath)) {
    throw new ExtractError('FILE_NOT_FOUND', '找不到选中的本地音视频文件。');
  }

  const title = path.basename(filePath, path.extname(filePath)) || '本地音视频文稿';
  const modelIdToUse = modelId || asrImpl.DEFAULT_MODEL_ID;
  emit('model', 'start', asrImpl.isModelReady(paths.modelsDir, modelIdToUse) ? '载入识别模型' : '首次使用，下载识别模型');
  const ensureFn = ensureModelImpl || asrImpl.ensureModel;
  const modelFile = await ensureFn(paths.modelsDir, modelIdToUse, {
    signal,
    mirrorFirst,
    onProgress: ({ received, total, bytesPerSec }) =>
      emit('model', 'progress', '下载识别模型', {
        percent: total ? (received / total) * 100 : 0,
        received,
        total,
        bytesPerSec,
      }),
  });
  const model = asrImpl.getModel(modelIdToUse);
  emit('model', 'done', `Whisper ${model.label}版已就绪`);

  emit('asr', 'start', '本地语音识别中（不联网）');
  let durationSec = 0;
  const recognized = await asrImpl.transcribeAudio({
    audioPath: filePath,
    modelsDir: paths.modelsDir,
    modelId: modelIdToUse,
    modelFile,
    language,
    hotwords,
    startSec,
    endSec,
    whisperPath,
    ffmpegPath,
    workDir: paths.tmpDir,
    signal,
    onEvent: ({ type, percent, durationMs }) => {
      if (type === 'progress') emit('asr', 'progress', '本地语音识别中', { percent });
      else if (type === 'asr' && durationMs) {
        durationSec = Math.round(durationMs / 1000);
        emit('asr', 'progress', '本地语音识别中', { detail: durationMs });
      }
    },
  });
  const totalMs = recognized.totalMs || 0;
  emit(
    'asr',
    'done',
    totalMs > 0 ? `识别出 ${recognized.cues.length} 条，耗时 ${Math.round(totalMs / 1000)} 秒` : `识别出 ${recognized.cues.length} 条`,
  );

  emit('format', 'start', '整理文稿');
  const transcript = buildTranscript(recognized.cues);
  if (!transcript.sentences.length) {
    throw new ExtractError('EMPTY', '没有从这个本地文件里识别出文字内容，请确认文件包含清晰人声。');
  }
  const finalDuration = durationSec || Math.round(transcript.stats.duration || 0);
  emit('format', 'done', `共 ${transcript.stats.chars} 字，${transcript.stats.paragraphCount} 段`);
  throwIfAborted(signal);

  return {
    platform: 'local',
    video: {
      bvid: '',
      aid: 0,
      title,
      owner: { name: '本地文件', mid: 0, face: '' },
      duration: finalDuration,
      durationText: video.formatDuration(finalDuration),
      pic: '',
      desc: '',
      pages: [{ page: 1, cid: 0, part: title, duration: finalDuration, durationText: video.formatDuration(finalDuration) }],
      url: '',
    },
    page: { page: 1, part: title, cid: 0, duration: finalDuration, durationText: video.formatDuration(finalDuration) },
    pageUrl: '',
    localPath: filePath,
    needsPage: false,
    source: 'local',
    subtitle: null,
    availableSubtitles: [],
    subtitleFallbackReason: '',
    model: model.id,
    modelLabel: `Whisper ${model.label}版`,
    transcript,
    subtitleAttempts: [],
  };
}

module.exports = { extractTranscript, extractFromInput, extractLocalMedia, ExtractError, toUserError };
