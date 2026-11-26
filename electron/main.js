'use strict';

const { app, BrowserWindow, ipcMain, dialog, shell, clipboard, nativeTheme, Menu, Notification, screen, protocol, safeStorage } = require('electron');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');

const store = require('./lib/store');
const asr = require('./lib/asr');
const auth = require('./lib/auth');
const exporter = require('./lib/exporter');
const video = require('./lib/video');
const mediaTools = require('./lib/mediaTools');
const audioDownload = require('./lib/audioDownload');
const mediaDownload = require('./lib/mediaDownload');
const updater = require('./lib/updater');
const mediaProtocol = require('./lib/mediaProtocol');
const platformSession = require('./lib/platformSession');
const ai = require('./lib/ai');
const tts = require('./lib/tts');
const { TaskQueue } = require('./lib/queue');
const { buildTranscript } = require('./lib/transcript');
const { CookieJar } = require('./lib/cookieJar');
const { createClient } = require('./lib/client');
const { HistoryStore } = require('./lib/history');
const { extractFromInput, extractLocalMedia, ExtractError, toUserError } = require('./lib/extract');
const { isAllowedHost, isAbortError } = require('./lib/safeFetch');
const { sanitizeFilename } = require('./lib/util');
const { atomicWriteFile, renameWithRetry } = require('./lib/fsUtil');

// 登录凭证、设置、模型、历史记录沿用原数据目录，升级版本无缝继承
app.setPath('userData', store.getDataDir());
if (process.platform === 'win32') {
  app.setAppUserModelId('com.azuo.bilitranscript');
}
// 在 app.whenReady() 前注册受控本地流媒体协议（用于安全回听当前本地文件）
mediaProtocol.registerMediaScheme(protocol, app);

// 自动化冒烟测试模式（BILI_TRANSCRIPT_SMOKE=1）：窗口不显示、不占 Dock，由测试脚本在后台驱动界面。
const SMOKE = process.env.BILI_TRANSCRIPT_SMOKE === '1';
const APP_VERSION = (() => {
  try {
    return require('../package.json').version || app.getVersion();
  } catch {
    return app.getVersion();
  }
})();
const APP_TITLE = '视频文稿助手';
const LOCAL_MEDIA_EXTS = new Set(['.mp4', '.m4a', '.mp3', '.wav', '.mov', '.mkv', '.flac', '.aac', '.ogg', '.webm', '.flv']);
const VALID_THEMES = new Set(['system', 'light', 'dark']);
const VALID_MIRRORS = new Set(['mirror', 'official']);
const OPENABLE_SUFFIXES = [
  'bilibili.com',
  'douyin.com',
  'iesdouyin.com',
  'xiaohongshu.com',
  'kuaishou.com',
  'weixin.qq.com',
  'mp.weixin.qq.com',
  'channels.weixin.qq.com',
];

/** 只允许在系统浏览器里打开受支持的官方 https 平台页面或本应用官方 Release 页面。 */
function isOpenableUrl(raw) {
  try {
    const url = new URL(raw);
    const host = url.hostname.toLowerCase();
    if (url.protocol !== 'https:') return false;
    if (host === 'github.com' && url.pathname.startsWith('/life993/bili-transcript/releases')) return true;
    if (!isAllowedHost(host)) return false;
    return OPENABLE_SUFFIXES.some((suffix) => host === suffix || host.endsWith(`.${suffix}`));
  } catch {
    return false;
  }
}

/** 原子写盘，避免异常中断留下 0 字节半截文件，并兼容 Windows 短时文件锁重试。 */
async function writeAtomic(targetPath, data) {
  await atomicWriteFile(targetPath, data);
}

/** Windows 沉浸式标题栏覆盖层配色（与顶栏浅色/深色背景保持一致）。 */
function getTitleBarOverlay(isDark) {
  return {
    color: isDark ? '#181614' : '#f6f2ec',
    symbolColor: isDark ? '#ece6dc' : '#1d1a16',
    height: 47,
  };
}

/** 根据结果生成简洁来源标签，存入历史记录摘要。 */
function formatSourceTag(result) {
  if (!result) return '';
  if (result.source === 'local') return `本地文件${result.modelLabel ? ` · ${result.modelLabel}` : ''}`;
  if (result.source === 'douyin') return `抖音${result.modelLabel ? ` · ${result.modelLabel}` : ''}`;
  if (result.source === 'xiaohongshu') return `小红书${result.modelLabel ? ` · ${result.modelLabel}` : ''}`;
  if (result.source === 'xhs-note') return '小红书图文';
  if (result.source === 'kuaishou') return `快手${result.modelLabel ? ` · ${result.modelLabel}` : ''}`;
  if (result.source === 'weixin-article') return '微信公众号';
  if (result.source === 'weixin') return `微信${result.modelLabel ? ` · ${result.modelLabel}` : ''}`;
  if (result.source === 'whisper') {
    const previewTag = result.audioPreview && result.audioPreview.isPreview ? ' · 试看片段' : '';
    return `本地识别${result.modelLabel ? ` · ${result.modelLabel}` : ''}${previewTag}`;
  }
  const lan = result.subtitle && result.subtitle.lanDoc ? ` · ${result.subtitle.lanDoc}` : '';
  return `B 站字幕${lan}`;
}

/** 校验记忆的窗口位置是否仍落在当前可见显示器范围内。 */
function resolveWindowBounds(saved) {
  const defaults = { width: 1180, height: 820 };
  if (!saved || typeof saved !== 'object') return defaults;
  const width = Math.max(920, Math.min(2400, Number(saved.width) || defaults.width));
  const height = Math.max(640, Math.min(1600, Number(saved.height) || defaults.height));
  const x = Number(saved.x);
  const y = Number(saved.y);
  if (!Number.isFinite(x) || !Number.isFinite(y)) return { width, height };
  const visible = screen.getAllDisplays().some((display) => {
    const area = display.workArea;
    return x + width > area.x + 80 && x < area.x + area.width - 80 && y + height > area.y + 80 && y < area.y + area.height - 80;
  });
  return visible ? { width, height, x, y } : { width, height };
}

/** 快速保存/批量保存时若重名，自动追加 (2)、(3)... 防止覆盖用户旧文稿。 */
function pickUniqueFilePath(dir, baseName, ext) {
  let candidate = path.join(dir, `${baseName}.${ext}`);
  if (!fs.existsSync(candidate)) return candidate;
  for (let n = 2; n < 1000; n += 1) {
    candidate = path.join(dir, `${baseName} (${n}).${ext}`);
    if (!fs.existsSync(candidate)) return candidate;
  }
  return path.join(dir, `${baseName}-${Date.now()}.${ext}`);
}

/** 使用系统 Keychain 加密/解密 AI API Key；不支持时优雅降级。 */
function encryptApiKey(plain) {
  const raw = String(plain || '').trim();
  if (!raw) return '';
  if (!SMOKE && safeStorage && typeof safeStorage.isEncryptionAvailable === 'function' && safeStorage.isEncryptionAvailable()) {
    return `enc:${safeStorage.encryptString(raw).toString('base64')}`;
  }
  return `b64:${Buffer.from(raw, 'utf8').toString('base64')}`;
}

function decryptApiKey(stored) {
  const val = String(stored || '');
  if (!val) return '';
  try {
    if (val.startsWith('enc:') && safeStorage && typeof safeStorage.decryptString === 'function') {
      return safeStorage.decryptString(Buffer.from(val.slice(4), 'base64'));
    }
    if (val.startsWith('b64:')) {
      return Buffer.from(val.slice(4), 'base64').toString('utf8');
    }
  } catch {
    return '';
  }
  return '';
}

/** 返回对渲染层安全的设置副本（剥离加密密文，仅保留脱敏展示与标志位）。 */
function sanitizeSettingsForUi(settings) {
  const aiCfg = settings.ai || {};
  const ttsCfg = settings.tts || {};
  const updateCfg = settings.update || {};
  return {
    ...settings,
    ai: {
      enabled: Boolean(aiCfg.enabled),
      preset: aiCfg.preset || 'deepseek',
      baseUrl: aiCfg.baseUrl || '',
      model: aiCfg.model || '',
      speedMode: ai.SPEED_MODES[aiCfg.speedMode] ? aiCfg.speedMode : 'fast',
      concurrency: Number.isInteger(aiCfg.concurrency) ? Math.max(1, Math.min(3, aiCfg.concurrency)) : 3,
      hasApiKey: Boolean(aiCfg.apiKeyEncrypted),
      apiKeyMasked: aiCfg.apiKeyMasked || '',
      builtinOverrides: aiCfg.builtinOverrides && typeof aiCfg.builtinOverrides === 'object' ? aiCfg.builtinOverrides : {},
      hiddenBuiltinIds: Array.isArray(aiCfg.hiddenBuiltinIds) ? aiCfg.hiddenBuiltinIds : [],
      customTemplates: Array.isArray(aiCfg.customTemplates) ? aiCfg.customTemplates : [],
    },
    tts: {
      provider: 'fish',
      baseUrl: ttsCfg.baseUrl || tts.FISH_DEFAULT_BASE_URL,
      model: ttsCfg.model || 's2.1-pro',
      hasApiKey: Boolean(ttsCfg.apiKeyEncrypted),
      apiKeyMasked: ttsCfg.apiKeyMasked || '',
      defaultVoiceId: typeof ttsCfg.defaultVoiceId === 'string' ? ttsCfg.defaultVoiceId : '',
      speed: tts.clampSpeed(ttsCfg.speed ?? 1.0),
      paragraphPauseSec: tts.clampPauseSec(ttsCfg.paragraphPauseSec ?? 0.4),
      format: tts.normalizeFormat(ttsCfg.format || 'mp3'),
      voices: Array.isArray(ttsCfg.voices) ? ttsCfg.voices : [],
      bgmEnabled: Boolean(ttsCfg.bgmEnabled),
      defaultBgmId: typeof ttsCfg.defaultBgmId === 'string' ? ttsCfg.defaultBgmId : '',
      bgmVolume: tts.clampBgmVolume(ttsCfg.bgmVolume ?? 0.18),
      bgmDucking: ttsCfg.bgmDucking !== false,
      bgmLoop: ttsCfg.bgmLoop !== false,
      bgmFadeInSec: tts.clampFadeSec(ttsCfg.bgmFadeInSec ?? 1.5, 1.5),
      bgmFadeOutSec: tts.clampFadeSec(ttsCfg.bgmFadeOutSec ?? 2.5, 2.5),
      bgmIntroSec: tts.clampPadSec(ttsCfg.bgmIntroSec ?? 0.5, 0.5),
      bgmOutroSec: tts.clampPadSec(ttsCfg.bgmOutroSec ?? 2.0, 2.0),
      bgmLibrary: (Array.isArray(ttsCfg.bgmLibrary) ? ttsCfg.bgmLibrary : []).map((item) => ({
        ...item,
        durationText: item.durationText || video.formatDuration(item.durationSec || 0),
      })),
    },
    update: {
      repo: updateCfg.repo || updater.DEFAULT_REPO,
      hasToken: Boolean(updateCfg.githubTokenEncrypted),
      tokenMasked: updateCfg.githubTokenMasked || '',
    },
  };
}

/** 创建应用对象。窗口和界面逻辑都围绕它展开。 */
function createApp() {
  const paths = store.getPaths();
  fs.mkdirSync(paths.dataDir, { recursive: true, mode: 0o700 });
  fs.rmSync(paths.tmpDir, { recursive: true, force: true });
  updater.cleanupOldUpdates(paths.updatesDir, APP_VERSION);
  if (SMOKE && app.dock) app.dock.hide();

  const initialSettings = store.loadSettings();
  nativeTheme.themeSource = VALID_THEMES.has(initialSettings.theme) ? initialSettings.theme : 'system';

  const mediaServer = mediaProtocol.createMediaServer();
  mediaServer.installProtocol(protocol);

  const jar = CookieJar.load(paths.cookies);
  const client = createClient({ jar });
  const history = new HistoryStore(paths.history);
  const whisperPath = store.getWhisperPath();
  const ffmpegPath = store.getFfmpegPath();

  let mainWindow = null;
  let user = null;
  let userKnown = false;
  let platformStatuses = {
    douyin: { platform: 'douyin', label: '抖音', loggedIn: false },
    xiaohongshu: { platform: 'xiaohongshu', label: '小红书', loggedIn: false },
    kuaishou: { platform: 'kuaishou', label: '快手', loggedIn: false },
    weixin: { platform: 'weixin', label: '视频号创作者助手', loggedIn: false },
  };
  let job = null;
  let jobState = { active: false, startedAt: 0, steps: [], lastEvent: null };
  let currentResult = null;
  let currentHistoryId = null;
  let loginAbort = null;
  let audioExtractAbort = null;
  let aiAbort = null;
  let ttsAbort = null;
  let updateAbort = null;
  let saveBoundsTimer = null;
  const activeDownloads = new Map();
  const installInfo = updater.detectInstallMode({
    platform: process.platform,
    execPath: process.execPath,
    isPackaged: app.isPackaged,
  });
  let updateState = {
    status: 'idle',
    currentVersion: APP_VERSION,
    latestVersion: APP_VERSION,
    hasUpdate: false,
    releaseName: '',
    releaseUrl: '',
    notes: '',
    publishedAt: '',
    asset: null,
    checksumAsset: null,
    progress: null,
    downloadedPath: '',
    verified: false,
    canAutoInstall: installInfo.canAutoInstall,
    installMode: installInfo.mode,
    installReason: installInfo.reason || '',
    errorCode: '',
    errorMessage: '',
    checkedAt: 0,
  };
  const emitUpdateState = (patch) => {
    updateState = { ...updateState, ...patch };
    send('update:state', updateState);
    return updateState;
  };

  const send = (channel, payload) => {
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send(channel, payload);
  };

  const setDockProgress = (ratio) => {
    if (SMOKE || !mainWindow || mainWindow.isDestroyed()) return;
    mainWindow.setProgressBar(ratio);
  };

  const emitHistoryChanged = () => send('history:changed', history.list());

  const showSystemNotification = (title, body) => {
    if (SMOKE || !Notification.isSupported()) return;
    if (mainWindow && !mainWindow.isDestroyed() && mainWindow.isFocused()) return;
    const notice = new Notification({ title, body });
    notice.on('click', () => {
      if (!mainWindow || mainWindow.isDestroyed()) createWindow();
      if (mainWindow) {
        if (mainWindow.isMinimized()) mainWindow.restore();
        mainWindow.show();
        mainWindow.focus();
      }
    });
    notice.show();
  };

  function downloadModelShared(modelId, { signal, onProgress, mirrorFirst } = {}) {
    if (!asr.MODELS[modelId]) return Promise.reject(new Error('未知的识别模型。'));
    const settings = store.loadSettings();
    const useMirrorFirst = typeof mirrorFirst === 'boolean' ? mirrorFirst : settings.modelMirror !== 'official';

    let entry = activeDownloads.get(modelId);
    if (!entry) {
      const controller = new AbortController();
      const model = asr.getModel(modelId);
      entry = {
        abort: controller,
        listeners: new Set(),
        waiters: 0,
        progress: { received: 0, total: model.sizeBytes, bytesPerSec: 0 },
        promise: null,
      };
      activeDownloads.set(modelId, entry);
      send('model:progress', { modelId, state: 'start', ...entry.progress });

      entry.promise = asr
        .ensureModel(paths.modelsDir, modelId, {
          signal: controller.signal,
          mirrorFirst: useMirrorFirst,
          onProgress: (progress) => {
            entry.progress = progress;
            send('model:progress', { modelId, state: 'progress', ...progress });
            if (progress.total > 0) setDockProgress(Math.max(0.02, Math.min(0.99, progress.received / progress.total)));
            for (const listener of entry.listeners) {
              try {
                listener(progress);
              } catch {
                // 忽略单个监听异常
              }
            }
          },
        })
        .then((filePath) => {
          activeDownloads.delete(modelId);
          if (!job && !queue.running) setDockProgress(-1);
          send('model:progress', { modelId, state: 'done', received: model.sizeBytes, total: model.sizeBytes, bytesPerSec: 0 });
          return filePath;
        })
        .catch((err) => {
          activeDownloads.delete(modelId);
          if (!job && !queue.running) setDockProgress(-1);
          send('model:progress', { modelId, state: isAbortError(err) ? 'canceled' : 'error' });
          throw err;
        });
    }

    entry.waiters += 1;
    if (onProgress) {
      entry.listeners.add(onProgress);
      if (entry.progress) onProgress(entry.progress);
    }

    return new Promise((resolve, reject) => {
      let settled = false;
      const cleanup = () => {
        if (onProgress) entry.listeners.delete(onProgress);
        if (signal) signal.removeEventListener('abort', onCallerAbort);
      };
      const onCallerAbort = () => {
        if (settled) return;
        settled = true;
        cleanup();
        entry.waiters = Math.max(0, entry.waiters - 1);
        if (entry.waiters === 0) entry.abort.abort();
        const err = new Error('操作已取消');
        err.name = 'AbortError';
        reject(err);
      };
      if (signal) {
        if (signal.aborted) {
          onCallerAbort();
          return;
        }
        signal.addEventListener('abort', onCallerAbort, { once: true });
      }
      entry.promise.then(
        (filePath) => {
          if (settled) return;
          settled = true;
          cleanup();
          entry.waiters = Math.max(0, entry.waiters - 1);
          resolve(filePath);
        },
        (err) => {
          if (settled) return;
          settled = true;
          cleanup();
          entry.waiters = Math.max(0, entry.waiters - 1);
          reject(err);
        },
      );
    });
  }

  /** 为单个 URL 或本地文件任务执行提取（供单任务与批量队列共享）。 */
  function runSingleExtractionPayload(payload, { signal, onEvent }) {
    const settings = store.loadSettings();
    const language = asr.LANGUAGES[payload.language] ? payload.language : settings.language || 'zh';
    const hotwords = typeof payload.hotwords === 'string' ? payload.hotwords : settings.hotwords || '';
    const ensureModelImpl = (_modelsDir, modelId, opts) => downloadModelShared(modelId, opts);

    if (payload.kind === 'local') {
      return extractLocalMedia({
        filePath: payload.filePath,
        modelId: settings.model,
        language,
        hotwords,
        startSec: Number(payload.startSec) || 0,
        endSec: Number(payload.endSec) || 0,
        mirrorFirst: settings.modelMirror !== 'official',
        ensureModelImpl,
        paths,
        whisperPath,
        ffmpegPath,
        signal,
        onEvent,
      });
    }

    const forceWhisper = payload.forceWhisper === true;
    const allowPreview = payload.allowPreview === true;
    return extractFromInput({
      client,
      input: payload.input,
      page: Number.isInteger(payload.page) && payload.page > 0 ? payload.page : null,
      subtitleId: typeof payload.subtitleId === 'string' && payload.subtitleId ? payload.subtitleId : null,
      forceWhisper,
      allowPreview,
      whisperEnabled: forceWhisper || settings.whisperEnabled,
      modelId: settings.model,
      language,
      hotwords,
      mirrorFirst: settings.modelMirror !== 'official',
      ensureModelImpl,
      paths,
      whisperPath,
      ffmpegPath,
      getPlatformCookieJar: (platform) => platformSession.getPlatformCookieJar(platform),
      fallbackSniff: SMOKE ? null : (platform, pageUrl, opts) => platformSession.sniffMediaWithSession(platform, pageUrl, opts),
      signal,
      onEvent,
    });
  }

  const queue = new TaskQueue({
    runner: async (payload, { signal, onProgress }) => {
      const result = await runSingleExtractionPayload(payload, { signal, onEvent: onProgress });
      if (result.needsPage) {
        throw new Error('该多 P 视频未指定分 P，请先在主界面选择分 P 后批量加入队列。');
      }
      const entry = history.record(result, { sourceLabel: formatSourceTag(result) });
      emitHistoryChanged();
      return {
        historyId: entry ? entry.id : null,
        title: entry ? (entry.part ? `${entry.title}（${entry.part}）` : entry.title) : '',
        chars: entry ? entry.chars : 0,
      };
    },
    onChange: (snap) => {
      send('queue:changed', snap);
      if (snap.running && snap.total > 0) {
        const active = snap.items.find((i) => i.status === 'running');
        const ratio = (snap.done + snap.failed + ((active && active.percent) || 0) / 100) / snap.total;
        setDockProgress(Math.max(0.02, Math.min(0.99, ratio)));
      } else if (!job) {
        setDockProgress(-1);
      }
    },
    onComplete: (snap) => {
      setDockProgress(-1);
      showSystemNotification('批量文稿处理完成', `已完成 ${snap.done} 项${snap.failed ? `，失败 ${snap.failed} 项` : ''}，点击查看与合并导出`);
    },
  });

  const snapshot = () => {
    const settings = store.loadSettings();
    return {
      version: APP_VERSION,
      user,
      userKnown,
      platforms: platformStatuses,
      settings: sanitizeSettingsForUi(settings),
      effectiveTheme: nativeTheme.shouldUseDarkColors ? 'dark' : 'light',
      signer: client.hasSigner(),
      languages: asr.LANGUAGES,
      aiPresets: ai.AI_PRESETS,
      aiTemplates: ai.BUILTIN_TEMPLATES,
      ttsModels: tts.FISH_MODELS,
      speech: {
        whisperReady: Boolean(whisperPath),
        ffmpegReady: Boolean(ffmpegPath),
        models: asr.listModels().map((model) => {
          const active = activeDownloads.get(model.id);
          return {
            ...model,
            ready: asr.isModelReady(paths.modelsDir, model.id),
            downloading: Boolean(active),
            progress: active ? active.progress : null,
          };
        }),
      },
      storage: asr.getStorageStats(paths),
      dataDir: paths.dataDir,
      busy: Boolean(job),
      jobState: job ? jobState : null,
      lastHistoryId: currentHistoryId,
      history: history.list(),
      queue: queue.snapshot(),
      updateState,
    };
  };

  async function refreshUser() {
    try {
      user = await client.getUserInfo({ force: true });
      userKnown = true;
    } catch (err) {
      if (err && err.name === 'AbortError') return;
      user = null;
      userKnown = false;
    }
    send('user:changed', { user, userKnown });
  }

  async function refreshPlatformStatuses({ verifyOnline = false } = {}) {
    if (SMOKE) return;
    try {
      const [dy, xhs, ks, wx] = await Promise.all([
        platformSession.getPlatformStatus('douyin', { verifyOnline }),
        platformSession.getPlatformStatus('xiaohongshu', { verifyOnline }),
        platformSession.getPlatformStatus('kuaishou', { verifyOnline }),
        platformSession.getPlatformStatus('weixin', { verifyOnline }),
      ]);
      platformStatuses = { douyin: dy, xiaohongshu: xhs, kuaishou: ks, weixin: wx };
      send('platform:changed', platformStatuses);
    } catch {
      // 忽略异常
    }
  }

  function recordJobProgress(progress) {
    if (!progress) return;
    if (progress.phase && progress.phase !== 'done') {
      const idx = jobState.steps.findIndex((item) => item.phase === progress.phase);
      const nextState =
        progress.state === 'done'
          ? 'done'
          : progress.state === 'skipped'
            ? 'skipped'
            : progress.state === 'error'
              ? 'error'
              : 'active';
      if (progress.state === 'start') {
        for (const item of jobState.steps) {
          if (item.phase !== progress.phase && item.state === 'active') item.state = 'done';
        }
      }
      if (idx >= 0) jobState.steps[idx].state = nextState;
      else jobState.steps.push({ phase: progress.phase, state: nextState });
    }
    jobState.lastEvent = progress;
    if (Number.isFinite(progress.percent)) {
      setDockProgress(Math.max(0.02, Math.min(0.99, progress.percent / 100)));
    } else if (progress.state === 'start') {
      setDockProgress(2);
    }
    send('job:progress', progress);
  }

  function runExtractionTask(runner) {
    job = { abort: new AbortController() };
    jobState = { active: true, startedAt: Date.now(), steps: [], lastEvent: null };
    const signal = job.abort.signal;
    const finish = () => {
      job = null;
      jobState = { active: false, startedAt: 0, steps: [], lastEvent: null };
      if (!queue.running) setDockProgress(-1);
      send('job:finished');
    };
    runner(signal)
      .then((result) => {
        if (!result.needsPage && !result.needsCollectionChoice) {
          if (result.localPath) {
            result.mediaUrl = mediaServer.registerFile(result.localPath);
          }
          currentResult = result;
          const entry = history.record(result, { sourceLabel: formatSourceTag(result) });
          currentHistoryId = entry ? entry.id : null;
          emitHistoryChanged();
          const title = (result.video && result.video.title) || '视频文稿';
          const chars = result.transcript && result.transcript.stats ? result.transcript.stats.chars : 0;
          showSystemNotification('文稿提取完成', chars ? `《${title}》共 ${chars} 字，点击查看与导出` : `《${title}》已整理完成`);
        }
        send('job:progress', { phase: 'done', state: 'done', message: '提取完成' });
        send('job:result', { ok: true, result, historyId: currentHistoryId });
      })
      .catch((err) => {
        send('job:result', { ok: false, error: toUserError(err) });
      })
      .finally(finish);
    return { ok: true };
  }

  function setupMenu() {
    if (SMOKE) return;
    const isMac = process.platform === 'darwin';
    const template = [
      ...(isMac
        ? [
            {
              label: APP_TITLE,
              submenu: [
                { role: 'about', label: `关于 ${APP_TITLE}` },
                { label: '检查更新…', click: () => send('menu:command', 'checkUpdate') },
                { type: 'separator' },
                { label: '设置…', accelerator: 'CmdOrCtrl+,', click: () => send('menu:command', 'settings') },
                { type: 'separator' },
                { role: 'services', label: '服务' },
                { type: 'separator' },
                { role: 'hide', label: `隐藏 ${APP_TITLE}` },
                { role: 'hideOthers', label: '隐藏其他' },
                { role: 'unhide', label: '全部显示' },
                { type: 'separator' },
                { role: 'quit', label: `退出 ${APP_TITLE}` },
              ],
            },
          ]
        : []),
      {
        label: '文件',
        submenu: [
          { label: '聚焦链接输入框', accelerator: 'CmdOrCtrl+L', click: () => send('menu:command', 'focusInput') },
          { label: '导入本地音视频…', accelerator: 'CmdOrCtrl+O', click: () => send('menu:command', 'pickLocal') },
          { label: '批量任务队列', accelerator: 'CmdOrCtrl+Shift+Q', click: () => send('menu:command', 'queue') },
          { label: '历史记录', accelerator: 'CmdOrCtrl+Shift+H', click: () => send('menu:command', 'history') },
          ...(!isMac
            ? [
                { type: 'separator' },
                { label: '设置…', accelerator: 'CmdOrCtrl+,', click: () => send('menu:command', 'settings') },
                { label: '检查更新…', click: () => send('menu:command', 'checkUpdate') },
              ]
            : []),
          { type: 'separator' },
          isMac ? { role: 'close', label: '关闭窗口' } : { role: 'quit', label: '退出' },
        ],
      },
      {
        label: '编辑',
        submenu: [
          { role: 'undo', label: '撤销' },
          { role: 'redo', label: '重做' },
          { type: 'separator' },
          { role: 'cut', label: '剪切' },
          { role: 'copy', label: '复制' },
          { role: 'paste', label: '粘贴' },
          { role: 'selectAll', label: '全选' },
          { type: 'separator' },
          { label: '查找与替换', accelerator: 'CmdOrCtrl+F', click: () => send('menu:command', 'find') },
          { label: 'AI 整理文稿', accelerator: 'CmdOrCtrl+Shift+A', click: () => send('menu:command', 'ai') },
        ],
      },
      {
        label: '视图',
        submenu: [
          { label: '专注阅读模式', accelerator: 'CmdOrCtrl+Shift+F', click: () => send('menu:command', 'focusMode') },
          { label: '切换深浅色主题', accelerator: 'CmdOrCtrl+Shift+D', click: () => send('menu:command', 'toggleTheme') },
          { type: 'separator' },
          { role: 'resetZoom', label: '实际大小' },
          { role: 'zoomIn', label: '放大' },
          { role: 'zoomOut', label: '缩小' },
          { type: 'separator' },
          { role: 'togglefullscreen', label: '切换全屏' },
        ],
      },
      {
        label: '窗口',
        submenu: [
          { role: 'minimize', label: '最小化' },
          ...(isMac
            ? [{ role: 'zoom', label: '缩放' }, { type: 'separator' }, { role: 'front', label: '前置全部窗口' }]
            : [{ role: 'close', label: '关闭窗口' }]),
        ],
      },
    ];
    Menu.setApplicationMenu(Menu.buildFromTemplate(template));
  }

  function syncWindowChrome() {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    const darkBg = nativeTheme.shouldUseDarkColors;
    mainWindow.setBackgroundColor(darkBg ? '#171513' : '#f5f1ea');
    if (process.platform === 'win32' && typeof mainWindow.setTitleBarOverlay === 'function') {
      mainWindow.setTitleBarOverlay(getTitleBarOverlay(darkBg));
    }
  }

  function createWindow() {
    const settings = store.loadSettings();
    const bounds = resolveWindowBounds(settings.windowBounds);
    const darkBg = nativeTheme.shouldUseDarkColors;
    const isMac = process.platform === 'darwin';
    const isWin = process.platform === 'win32';

    const windowOptions = {
      ...bounds,
      minWidth: 940,
      minHeight: 650,
      show: false,
      title: APP_TITLE,
      backgroundColor: darkBg ? '#171513' : '#f5f1ea',
      webPreferences: {
        preload: path.join(__dirname, 'preload.js'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        spellcheck: false,
      },
    };
    if (isMac) {
      windowOptions.titleBarStyle = 'hiddenInset';
      windowOptions.trafficLightPosition = { x: 18, y: 18 };
    } else if (isWin) {
      windowOptions.titleBarStyle = 'hidden';
      windowOptions.titleBarOverlay = getTitleBarOverlay(darkBg);
      windowOptions.autoHideMenuBar = true;
    } else {
      windowOptions.autoHideMenuBar = true;
    }

    mainWindow = new BrowserWindow(windowOptions);
    mainWindow.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));
    if (!SMOKE) mainWindow.once('ready-to-show', () => mainWindow.show());

    const scheduleSaveBounds = () => {
      if (SMOKE || !mainWindow || mainWindow.isDestroyed() || mainWindow.isFullScreen() || mainWindow.isMinimized()) return;
      clearTimeout(saveBoundsTimer);
      saveBoundsTimer = setTimeout(() => {
        if (!mainWindow || mainWindow.isDestroyed()) return;
        store.saveSettings({ windowBounds: mainWindow.getBounds() });
      }, 450);
    };
    mainWindow.on('resize', scheduleSaveBounds);
    mainWindow.on('move', scheduleSaveBounds);

    if (process.env.BILI_TRANSCRIPT_DEBUG === '1') {
      mainWindow.webContents.on('console-message', (event) => {
        const detail = event && typeof event === 'object' && 'message' in event ? event : { message: String(event) };
        console.log(`[界面] ${detail.message}`);
      });
      mainWindow.webContents.on('render-process-gone', (_event, details) => console.error('[界面进程退出]', details));
    }
    mainWindow.on('closed', () => {
      clearTimeout(saveBoundsTimer);
      mainWindow = null;
    });

    mainWindow.webContents.setWindowOpenHandler(({ url }) => {
      if (isOpenableUrl(url)) shell.openExternal(url);
      return { action: 'deny' };
    });
    mainWindow.webContents.on('will-navigate', (event, url) => {
      if (url === mainWindow.webContents.getURL()) return;
      event.preventDefault();
      if (isOpenableUrl(url)) shell.openExternal(url);
    });
  }

  /* ── IPC 注册 ─────────────────────────────────── */

  ipcMain.handle('app:getState', () => snapshot());

  // B 站扫码登录
  ipcMain.handle('auth:login', () => {
    if (loginAbort) return { ok: false, error: { code: 'BUSY', message: '已经在显示登录二维码了。' } };
    loginAbort = new AbortController();
    const signal = loginAbort.signal;
    auth
      .qrLogin(client, {
        signal,
        onQr: (qr) => send('auth:qr', qr),
        onStatus: (status) => send('auth:status', status),
      })
      .then((loggedIn) => {
        user = loggedIn;
        userKnown = true;
        send('user:changed', { user, userKnown });
      })
      .catch((err) => {
        if (err && err.name === 'AbortError') return;
        send('auth:status', { state: 'error', message: toUserError(err).message });
      })
      .finally(() => {
        loginAbort = null;
      });
    return { ok: true };
  });

  ipcMain.handle('auth:cancel', () => {
    if (loginAbort) loginAbort.abort();
    loginAbort = null;
    return { ok: true };
  });

  ipcMain.handle('auth:logout', () => {
    auth.logout(client);
    user = null;
    userKnown = true;
    send('user:changed', { user, userKnown });
    return { ok: true };
  });

  // 抖音 / 小红书隔离分区登录
  ipcMain.handle('platform:status', async () => {
    await refreshPlatformStatuses({ verifyOnline: true });
    return platformStatuses;
  });

  ipcMain.handle('platform:login', async (_event, platform) => {
    if (!platformSession.PLATFORMS[platform]) return { ok: false, error: { code: 'BAD_PLATFORM', message: '不支持的平台。' } };
    try {
      const status = await platformSession.openLoginWindow(platform, mainWindow);
      platformStatuses = { ...platformStatuses, [platform]: status };
      send('platform:changed', platformStatuses);
      return { ok: true, status, platforms: platformStatuses };
    } catch (err) {
      return { ok: false, error: toUserError(err) };
    }
  });

  ipcMain.handle('platform:logout', async (_event, platform) => {
    if (!platformSession.PLATFORMS[platform]) return { ok: false, error: { code: 'BAD_PLATFORM', message: '不支持的平台。' } };
    await platformSession.clearPlatformSession(platform);
    const status = await platformSession.getPlatformStatus(platform);
    platformStatuses = { ...platformStatuses, [platform]: status };
    send('platform:changed', platformStatuses);
    return { ok: true, platforms: platformStatuses };
  });

  // 单篇提取（多平台统一入口）
  ipcMain.handle('job:extract', (_event, payload = {}) => {
    const input = typeof payload.input === 'string' ? payload.input.trim() : '';
    if (!input) return { ok: false, error: { code: 'EMPTY_INPUT', message: '请先粘贴视频链接。' } };
    if (input.length > 2000) return { ok: false, error: { code: 'INPUT_TOO_LONG', message: '输入的内容太长了，请只粘贴视频链接。' } };
    if (job) return { ok: false, error: { code: 'BUSY', message: '已有一个视频正在提取，请等它完成或先取消。' } };

    return runExtractionTask((signal) =>
      runSingleExtractionPayload(
        {
          kind: 'url',
          input,
          page: payload.page,
          subtitleId: payload.subtitleId,
          forceWhisper: payload.forceWhisper,
          allowPreview: payload.allowPreview === true,
          language: payload.language,
          hotwords: payload.hotwords,
        },
        { signal, onEvent: recordJobProgress },
      ),
    );
  });

  // 本地音视频提取（兼容传字符串路径或带切片/语种参数对象）
  ipcMain.handle('job:extractLocal', (_event, rawPayload) => {
    if (job) return { ok: false, error: { code: 'BUSY', message: '已有一个任务正在提取，请等它完成或先取消。' } };
    const payload = typeof rawPayload === 'string' ? { filePath: rawPayload } : rawPayload && typeof rawPayload === 'object' ? rawPayload : {};
    const filePath = typeof payload.filePath === 'string' ? payload.filePath.trim() : '';
    if (!filePath || !path.isAbsolute(filePath) || !fs.existsSync(filePath)) {
      return { ok: false, error: { code: 'FILE_NOT_FOUND', message: '找不到指定的本地音视频文件。' } };
    }
    const ext = path.extname(filePath).toLowerCase();
    if (!LOCAL_MEDIA_EXTS.has(ext)) {
      return { ok: false, error: { code: 'BAD_MEDIA', message: `暂不支持 ${ext || '该类型'} 文件，请拖入常见的音视频文件（MP4/MP3/M4A/WAV 等）。` } };
    }
    return runExtractionTask((signal) =>
      runSingleExtractionPayload(
        {
          kind: 'local',
          filePath,
          language: payload.language,
          hotwords: payload.hotwords,
          startSec: payload.startSec,
          endSec: payload.endSec,
        },
        { signal, onEvent: recordJobProgress },
      ),
    );
  });

  ipcMain.handle('job:switchSubtitle', async (_event, subtitleId) => {
    if (job) return { ok: false, error: { code: 'BUSY', message: '当前有任务正在进行中。' } };
    if (!currentResult || !Array.isArray(currentResult.availableSubtitles)) {
      return { ok: false, error: { code: 'NO_RESULT', message: '当前没有可切换的字幕轨道。' } };
    }
    const chosen = currentResult.availableSubtitles.find((item) => item.id === String(subtitleId));
    if (!chosen) return { ok: false, error: { code: 'BAD_SUBTITLE', message: '未找到对应的字幕轨道。' } };
    try {
      const downloaded = await video.downloadSubtitle(client, chosen.url);
      const cues = downloaded.filter((cue) => cue.text.trim());
      if (!cues.length) return { ok: false, error: { code: 'EMPTY', message: '这条字幕轨道没有文字内容。' } };
      const transcript = buildTranscript(cues);
      const next = {
        ...currentResult,
        source: 'subtitle',
        subtitle: chosen,
        model: null,
        modelLabel: null,
        transcript,
      };
      currentResult = next;
      const entry = history.record(next, { sourceLabel: formatSourceTag(next) });
      currentHistoryId = entry ? entry.id : null;
      emitHistoryChanged();
      return { ok: true, result: next, historyId: currentHistoryId };
    } catch (err) {
      return { ok: false, error: toUserError(err) };
    }
  });

  ipcMain.handle('job:cancel', () => {
    if (job) job.abort.abort();
    return { ok: true };
  });

  // 批量任务队列
  ipcMain.handle('queue:enqueue', (_event, tasks = []) => {
    const valid = [];
    for (const raw of Array.isArray(tasks) ? tasks : []) {
      if (!raw || typeof raw !== 'object') continue;
      if (raw.kind === 'local') {
        const fp = typeof raw.filePath === 'string' ? raw.filePath.trim() : '';
        if (!fp || !path.isAbsolute(fp) || !fs.existsSync(fp)) continue;
        if (!LOCAL_MEDIA_EXTS.has(path.extname(fp).toLowerCase())) continue;
        valid.push({
          kind: 'local',
          filePath: fp,
          label: raw.label || path.basename(fp),
          language: raw.language,
          hotwords: raw.hotwords,
          startSec: raw.startSec,
          endSec: raw.endSec,
        });
      } else {
        const input = typeof raw.input === 'string' ? raw.input.trim() : '';
        if (!input || input.length > 2000) continue;
        valid.push({
          kind: 'url',
          input,
          page: Number.isInteger(raw.page) && raw.page > 0 ? raw.page : null,
          label: raw.label || input.slice(0, 48),
          forceWhisper: raw.forceWhisper === true,
          language: raw.language,
          hotwords: raw.hotwords,
        });
      }
    }
    if (!valid.length) return { ok: false, error: { code: 'EMPTY_QUEUE', message: '没有可加入队列的有效链接或音视频文件。' } };
    const ids = queue.enqueue(valid);
    return { ok: true, count: ids.length, queue: queue.snapshot() };
  });

  ipcMain.handle('queue:cancel', (_event, id) => ({ ok: queue.cancelItem(String(id || '')) }));
  ipcMain.handle('queue:cancelAll', () => {
    queue.cancelAll();
    return { ok: true };
  });
  ipcMain.handle('queue:retry', (_event, id) => ({ ok: queue.retryItem(String(id || '')) }));
  ipcMain.handle('queue:remove', (_event, id) => ({ ok: queue.removeItem(String(id || '')) }));
  ipcMain.handle('queue:clearFinished', () => {
    queue.clearFinished();
    return { ok: true };
  });

  // 本地媒体探测、受控播放注册与纯音频提取
  ipcMain.handle('media:probe', async (_event, filePath) => {
    if (typeof filePath !== 'string' || !path.isAbsolute(filePath) || !fs.existsSync(filePath)) {
      return { ok: false, durationSec: 0, hasAudio: false };
    }
    const info = await mediaTools.probeMediaInfo(ffmpegPath, filePath);
    return { ok: true, ...info, durationText: video.formatDuration(info.durationSec) };
  });

  ipcMain.handle('media:register', (_event, filePath) => {
    const url = mediaServer.registerFile(filePath);
    return { ok: Boolean(url), url };
  });

  // 在线视频工作台内原位回听：按需拉取最低码率轻量音频轨缓存至 preview-cache（LRU 最多 5 条）
  ipcMain.handle('media:prepareOnlinePreview', async (_event, payload = {}) => {
    const historyEntry = payload.historyId ? history.get(payload.historyId) : null;
    const resolvedResult = (historyEntry && historyEntry.result) || currentResult || null;
    if (!resolvedResult) return { ok: false, error: { code: 'NO_RESULT', message: '当前没有可回听的视频文稿。' } };
    if (resolvedResult.source === 'local' && resolvedResult.localPath && fs.existsSync(resolvedResult.localPath)) {
      const url = mediaServer.registerFile(resolvedResult.localPath);
      return { ok: Boolean(url), url };
    }
    const cap = audioDownload.getAudioDownloadCapability(resolvedResult);
    if (!cap.supported) {
      return { ok: false, error: { code: 'NO_AUDIO', message: cap.hint || '当前内容不包含可回听的音频轨。' } };
    }
    try {
      const cacheDir = path.join(paths.tmpDir, 'preview-cache');
      await fsp.mkdir(cacheDir, { recursive: true });
      const keySource = `${cap.sourceType}-${(resolvedResult.video && (resolvedResult.video.bvid || resolvedResult.video.aid)) || resolvedResult.pageUrl || 'item'}-${(resolvedResult.page && resolvedResult.page.cid) || 0}`;
      const cacheKey = sanitizeFilename(keySource, 'preview').slice(0, 80);
      const cacheFile = path.join(cacheDir, `${cacheKey}.m4a`);
      if (!fs.existsSync(cacheFile) || fs.statSync(cacheFile).size < 1024) {
        await audioDownload.downloadResultAudio({
          result: resolvedResult,
          format: 'm4a',
          allowPreview: true,
          outputPath: cacheFile,
          client,
          paths,
          ffmpegPath,
          getPlatformCookieJar: (platform) => platformSession.getPlatformCookieJar(platform),
          fallbackSniff: SMOKE ? null : (platform, pageUrl, opts) => platformSession.sniffMediaWithSession(platform, pageUrl, opts),
        });
      }
      // LRU 清理：最多保留最近 5 条轻量预览音频缓存
      const entries = (await fsp.readdir(cacheDir))
        .map((name) => {
          const full = path.join(cacheDir, name);
          try {
            return { full, mtimeMs: fs.statSync(full).mtimeMs };
          } catch {
            return null;
          }
        })
        .filter(Boolean)
        .sort((a, b) => b.mtimeMs - a.mtimeMs);
      for (const stale of entries.slice(5)) {
        await fsp.rm(stale.full, { force: true }).catch(() => {});
      }
      const mediaUrl = mediaServer.registerFile(cacheFile);
      return { ok: Boolean(mediaUrl), url: mediaUrl };
    } catch (err) {
      return { ok: false, error: toUserError(err) };
    }
  });

  ipcMain.handle('media:extractAudio', async (_event, payload = {}) => {
    if (audioExtractAbort) return { ok: false, error: { code: 'BUSY', message: '已有纯音频正在提取中。' } };
    const inputPath = typeof payload.filePath === 'string' ? payload.filePath.trim() : '';
    if (!inputPath || !path.isAbsolute(inputPath) || !fs.existsSync(inputPath)) {
      return { ok: false, error: { code: 'FILE_NOT_FOUND', message: '找不到源音视频文件。' } };
    }
    const format = payload.format === 'm4a' ? 'm4a' : 'mp3';
    const settings = store.loadSettings();
    const defaultDir = settings.exportDir && fs.existsSync(settings.exportDir) ? settings.exportDir : app.getPath('downloads');
    const baseName = sanitizeFilename(path.basename(inputPath, path.extname(inputPath)), '提取音频');

    if (!mainWindow) return { ok: false, canceled: true };
    const { canceled, filePath } = await dialog.showSaveDialog(mainWindow, {
      title: '保存提取的纯音频',
      defaultPath: path.join(defaultDir, `${baseName}.${format}`),
      properties: ['createDirectory', 'showOverwriteConfirmation'],
    });
    if (canceled || !filePath) return { ok: false, canceled: true };

    audioExtractAbort = new AbortController();
    try {
      const out = await mediaTools.extractAudioFile({
        ffmpegPath,
        inputPath,
        outputPath: filePath,
        format,
        startSec: Number(payload.startSec) || 0,
        endSec: Number(payload.endSec) || 0,
        signal: audioExtractAbort.signal,
        onProgress: (p) => send('media:progress', p),
      });
      return { ok: true, filePath: out.outputPath };
    } catch (err) {
      return { ok: false, error: toUserError(err) };
    } finally {
      audioExtractAbort = null;
    }
  });

  let audioDialogOpening = false;

  ipcMain.handle('media:downloadResultAudio', async (_event, payload = {}) => {
    if (audioExtractAbort || audioDialogOpening) {
      return { ok: false, error: { code: 'BUSY', message: '已有媒体正在下载或处理中，请稍候。' } };
    }
    const directInput = typeof payload.input === 'string' ? payload.input.trim() : '';
    const probeToken = typeof payload.probeToken === 'string' ? payload.probeToken.trim() : '';
    const cachedProbe = probeToken ? mediaDownload.getProbeCache(probeToken) : null;
    const historyEntry = !directInput && payload.historyId ? history.get(payload.historyId) : null;
    let resolvedResult =
      (cachedProbe && cachedProbe.result) ||
      (!directInput && ((historyEntry && historyEntry.result) || currentResult || payload.result)) ||
      null;

    const format = payload.format === 'm4a' ? 'm4a' : 'mp3';
    const startSec = Number.isFinite(Number(payload.startSec)) && Number(payload.startSec) > 0 ? Number(payload.startSec) : 0;
    const endSec = Number.isFinite(Number(payload.endSec)) && Number(payload.endSec) > startSec ? Number(payload.endSec) : 0;
    const allowPreview = payload.allowPreview === true;
    const settings = store.loadSettings();
    const defaultDir = settings.exportDir && fs.existsSync(settings.exportDir) ? settings.exportDir : app.getPath('downloads');

    if (!mainWindow) return { ok: false, canceled: true };

    audioExtractAbort = new AbortController();
    try {
      let prefetchedStreams = null;
      let prefetchedStreamMeta = null;
      let prefetchedMediaUrls = null;

      if (!resolvedResult && directInput) {
        send('media:progress', { phase: 'resolve', percent: 5, format, kind: 'audio' });
        const probed = await mediaDownload.probeDownloadOptions({
          input: directInput,
          page: payload.page || null,
          client,
          ffmpegPath,
          getPlatformCookieJar: (platform) => platformSession.getPlatformCookieJar(platform),
          fallbackSniff: SMOKE ? null : (platform, pageUrl, opts) => platformSession.sniffMediaWithSession(platform, pageUrl, opts),
          signal: audioExtractAbort.signal,
        });
        resolvedResult = probed.result;
        const freshCache = mediaDownload.getProbeCache(probed.probeToken);
        if (freshCache && freshCache.sourceType === 'bilibili') {
          prefetchedStreams = freshCache.audioStreams;
          prefetchedStreamMeta = freshCache.meta;
        } else if (freshCache) {
          prefetchedMediaUrls =
            Array.isArray(freshCache.mediaUrls) && freshCache.mediaUrls.length
              ? freshCache.mediaUrls
              : (freshCache.videoStreams || []).flatMap((s) => (Array.isArray(s.urls) ? s.urls : []));
        }
      } else if (cachedProbe && cachedProbe.sourceType === 'bilibili') {
        prefetchedStreams = cachedProbe.audioStreams;
        prefetchedStreamMeta = cachedProbe.meta;
      } else if (cachedProbe) {
        prefetchedMediaUrls =
          Array.isArray(cachedProbe.mediaUrls) && cachedProbe.mediaUrls.length
            ? cachedProbe.mediaUrls
            : (cachedProbe.videoStreams || []).flatMap((s) => (Array.isArray(s.urls) ? s.urls : []));
      }

      const cap = audioDownload.getAudioDownloadCapability(resolvedResult);
      if (!cap.supported) {
        return { ok: false, error: { code: 'NO_AUDIO', message: cap.hint || '当前文稿来源不支持下载音频。' } };
      }
      if (cap.sourceType === 'local') {
        const lp = String(resolvedResult.localPath || '').trim();
        if (!lp || !path.isAbsolute(lp) || !fs.existsSync(lp)) {
          return { ok: false, error: { code: 'FILE_NOT_FOUND', message: '原本地音视频文件已被移动或删除，无法提取音频。' } };
        }
      }

      if (cap.sourceType === 'bilibili') {
        if (!Array.isArray(prefetchedStreams)) {
          send('media:progress', { phase: 'resolve', percent: 5, format, kind: 'audio' });
          const v = resolvedResult.video || {};
          const cid = Number((resolvedResult.page && resolvedResult.page.cid) || (Array.isArray(v.pages) && v.pages[0] && v.pages[0].cid) || 0);
          const inspected = await video.inspectAudioStreams(client, v, cid, {
            signal: audioExtractAbort.signal,
            pageDuration: cap.expectedDurationSec,
          });
          prefetchedStreams = inspected.streams;
          prefetchedStreamMeta = inspected.meta;
        }
        if (!prefetchedStreams.length) {
          throw new ExtractError('NO_AUDIO', '没有获取到该视频的音频流，可能需要登录 B 站后再试。');
        }
        audioDownload.assertPreviewDownloadAllowed(prefetchedStreamMeta, { allowPreview, startSec });
      }

      const previewDurationSec = prefetchedStreamMeta && prefetchedStreamMeta.isPreview ? prefetchedStreamMeta.streamDurationSec : 0;
      const suggested = audioDownload.buildAudioFilename(resolvedResult, { startSec, endSec, previewDurationSec });
      let targetPath = '';
      let quickSaved = false;
      if (settings.quickSave && !payload.forceDialog) {
        await fsp.mkdir(defaultDir, { recursive: true });
        targetPath = pickUniqueFilePath(defaultDir, suggested, format);
        quickSaved = true;
      } else {
        audioDialogOpening = true;
        try {
          const { canceled, filePath } = await dialog.showSaveDialog(mainWindow, {
            title: previewDurationSec > 0 ? '保存试看音频' : '保存原声音频',
            defaultPath: path.join(defaultDir, `${suggested}.${format}`),
            properties: ['createDirectory', 'showOverwriteConfirmation'],
            filters: [
              format === 'm4a'
                ? { name: 'M4A 音频', extensions: ['m4a'] }
                : { name: 'MP3 音频', extensions: ['mp3'] },
            ],
          });
          if (canceled || !filePath) return { ok: false, canceled: true };
          targetPath = filePath;
          const chosenDir = path.dirname(filePath);
          if (chosenDir && chosenDir !== settings.exportDir) store.saveSettings({ exportDir: chosenDir });
        } finally {
          audioDialogOpening = false;
        }
      }

      const out = await audioDownload.downloadResultAudio({
        result: resolvedResult,
        format,
        startSec,
        endSec,
        allowPreview,
        prefetchedStreams,
        prefetchedStreamMeta,
        prefetchedMediaUrls,
        outputPath: targetPath,
        client,
        paths,
        ffmpegPath,
        getPlatformCookieJar: (platform) => platformSession.getPlatformCookieJar(platform),
        fallbackSniff: SMOKE ? null : (platform, pageUrl, opts) => platformSession.sniffMediaWithSession(platform, pageUrl, opts),
        signal: audioExtractAbort.signal,
        onProgress: (p) => send('media:progress', p),
      });
      return {
        ok: true,
        filePath: out.outputPath,
        format: out.format,
        quickSaved,
        isPreview: Boolean(out.isPreview),
        streamDurationSec: out.streamDurationSec || 0,
        expectedDurationSec: out.expectedDurationSec || 0,
      };
    } catch (err) {
      if (isAbortError(err)) return { ok: false, canceled: true };
      return { ok: false, error: toUserError(err) };
    } finally {
      audioDialogOpening = false;
      audioExtractAbort = null;
    }
  });

  ipcMain.handle('media:probeDownloadOptions', async (_event, payload = {}) => {
    try {
      const directInput = typeof payload.input === 'string' ? payload.input.trim() : '';
      const historyEntry = !directInput && payload.historyId ? history.get(payload.historyId) : null;
      const resolvedResult = !directInput ? (historyEntry && historyEntry.result) || currentResult || payload.result || null : null;
      const probed = await mediaDownload.probeDownloadOptions({
        input: directInput,
        result: resolvedResult,
        page: payload.page || null,
        client,
        ffmpegPath,
        getPlatformCookieJar: (platform) => platformSession.getPlatformCookieJar(platform),
        fallbackSniff: SMOKE ? null : (platform, pageUrl, opts) => platformSession.sniffMediaWithSession(platform, pageUrl, opts),
      });
      const { result: _omitResult, ...publicData } = probed;
      return { ok: true, ...publicData };
    } catch (err) {
      if (isAbortError(err)) return { ok: false, canceled: true };
      return { ok: false, error: toUserError(err) };
    }
  });

  ipcMain.handle('media:downloadVideo', async (_event, payload = {}) => {
    if (audioExtractAbort || audioDialogOpening) {
      return { ok: false, error: { code: 'BUSY', message: '已有媒体正在下载或处理中，请稍候。' } };
    }
    if (!mainWindow) return { ok: false, canceled: true };

    const directInput = typeof payload.input === 'string' ? payload.input.trim() : '';
    const probeToken = typeof payload.probeToken === 'string' ? payload.probeToken.trim() : '';
    const qualityId = typeof payload.qualityId === 'string' ? payload.qualityId.trim() : '';
    const startSec = Number.isFinite(Number(payload.startSec)) && Number(payload.startSec) > 0 ? Number(payload.startSec) : 0;
    const endSec = Number.isFinite(Number(payload.endSec)) && Number(payload.endSec) > startSec ? Number(payload.endSec) : 0;
    const allowPreview = payload.allowPreview === true;
    const watermarkRemoval = payload.watermarkRemoval && typeof payload.watermarkRemoval === 'object' ? payload.watermarkRemoval : null;
    const historyEntry = !directInput && payload.historyId ? history.get(payload.historyId) : null;
    const baseResult = !directInput ? (historyEntry && historyEntry.result) || currentResult || payload.result || null : null;
    const subtitleSrt =
      payload.embedSubtitle === true
        ? String(payload.srtText || (baseResult && baseResult.transcript && baseResult.transcript.srt) || '').trim()
        : '';

    const settings = store.loadSettings();
    const defaultDir = settings.exportDir && fs.existsSync(settings.exportDir) ? settings.exportDir : app.getPath('downloads');

    audioExtractAbort = new AbortController();
    try {
      let activeToken = probeToken;
      let cached = mediaDownload.getProbeCache(activeToken);
      if (!cached) {
        send('media:progress', { phase: 'resolve', percent: 4, kind: 'video', format: 'mp4' });
        const probed = await mediaDownload.probeDownloadOptions({
          input: directInput,
          result: baseResult,
          page: payload.page || null,
          client,
          ffmpegPath,
          getPlatformCookieJar: (platform) => platformSession.getPlatformCookieJar(platform),
          fallbackSniff: SMOKE ? null : (platform, pageUrl, opts) => platformSession.sniffMediaWithSession(platform, pageUrl, opts),
          signal: audioExtractAbort.signal,
        });
        activeToken = probed.probeToken;
        cached = mediaDownload.getProbeCache(activeToken);
      }
      if (!cached) throw new ExtractError('NO_VIDEO', '未能获取到可下载的视频流。');
      if (cached.sourceType === 'bilibili') {
        audioDownload.assertPreviewDownloadAllowed(cached.meta, { allowPreview, startSec });
      }
      if (cached.sourceType !== 'local' && (!Array.isArray(cached.videoStreams) || !cached.videoStreams.length)) {
        throw new ExtractError('NO_VIDEO', '当前内容不包含可下载的视频流。');
      }

      const chosenStream =
        (Array.isArray(cached.videoStreams) && (cached.videoStreams.find((s) => s.id === qualityId) || cached.videoStreams[0])) || null;
      const previewDurationSec = cached.meta && cached.meta.isPreview ? cached.meta.streamDurationSec : 0;
      const suggested = mediaDownload.buildVideoFilename(cached.result || baseResult, {
        qualityLabel: chosenStream ? chosenStream.quality : '',
        startSec,
        endSec,
        previewDurationSec,
      });

      let targetPath = '';
      let quickSaved = false;
      if (settings.quickSave && !payload.forceDialog) {
        await fsp.mkdir(defaultDir, { recursive: true });
        targetPath = pickUniqueFilePath(defaultDir, suggested, 'mp4');
        quickSaved = true;
      } else {
        audioDialogOpening = true;
        try {
          const { canceled, filePath } = await dialog.showSaveDialog(mainWindow, {
            title: previewDurationSec > 0 ? '保存试看视频（MP4）' : '保存无水印原视频（MP4）',
            defaultPath: path.join(defaultDir, `${suggested}.mp4`),
            properties: ['createDirectory', 'showOverwriteConfirmation'],
            filters: [{ name: 'MP4 视频', extensions: ['mp4'] }],
          });
          if (canceled || !filePath) return { ok: false, canceled: true };
          targetPath = filePath;
          const chosenDir = path.dirname(filePath);
          if (chosenDir && chosenDir !== settings.exportDir) store.saveSettings({ exportDir: chosenDir });
        } finally {
          audioDialogOpening = false;
        }
      }

      const out = await mediaDownload.downloadResultVideo({
        result: cached.result || baseResult,
        probeToken: activeToken,
        qualityId,
        startSec,
        endSec,
        subtitleSrt,
        watermarkRemoval,
        allowPreview,
        outputPath: targetPath,
        client,
        paths,
        ffmpegPath,
        getPlatformCookieJar: (platform) => platformSession.getPlatformCookieJar(platform),
        fallbackSniff: SMOKE ? null : (platform, pageUrl, opts) => platformSession.sniffMediaWithSession(platform, pageUrl, opts),
        signal: audioExtractAbort.signal,
        onProgress: (p) => send('media:progress', p),
      });
      return {
        ok: true,
        filePath: out.outputPath,
        format: 'mp4',
        quality: out.quality || '',
        codecLabel: out.codecLabel || '',
        lossless: Boolean(out.lossless),
        reencoded: Boolean(out.reencoded),
        quickSaved,
        isPreview: Boolean(out.isPreview),
        streamDurationSec: out.streamDurationSec || 0,
        expectedDurationSec: out.expectedDurationSec || 0,
      };
    } catch (err) {
      if (isAbortError(err)) return { ok: false, canceled: true };
      return { ok: false, error: toUserError(err) };
    } finally {
      audioDialogOpening = false;
      audioExtractAbort = null;
    }
  });

  ipcMain.handle('media:downloadImages', async (_event, payload = {}) => {
    if (audioExtractAbort || audioDialogOpening) {
      return { ok: false, error: { code: 'BUSY', message: '已有媒体正在下载或处理中，请稍候。' } };
    }
    if (!mainWindow) return { ok: false, canceled: true };

    const directInput = typeof payload.input === 'string' ? payload.input.trim() : '';
    const probeToken = typeof payload.probeToken === 'string' ? payload.probeToken.trim() : '';
    const historyEntry = !directInput && payload.historyId ? history.get(payload.historyId) : null;
    const baseResult = !directInput ? (historyEntry && historyEntry.result) || currentResult || payload.result || null : null;
    const settings = store.loadSettings();
    const defaultDir = settings.exportDir && fs.existsSync(settings.exportDir) ? settings.exportDir : app.getPath('downloads');

    audioExtractAbort = new AbortController();
    try {
      let targetDir = defaultDir;
      let quickSaved = false;
      if (settings.quickSave && !payload.forceDialog) {
        await fsp.mkdir(targetDir, { recursive: true });
        quickSaved = true;
      } else {
        audioDialogOpening = true;
        try {
          const { canceled, filePaths } = await dialog.showOpenDialog(mainWindow, {
            title: '选择保存封面 / 无水印原图的文件夹',
            defaultPath: defaultDir,
            properties: ['openDirectory', 'createDirectory'],
          });
          if (canceled || !filePaths || !filePaths[0]) return { ok: false, canceled: true };
          targetDir = filePaths[0];
          if (targetDir !== settings.exportDir) store.saveSettings({ exportDir: targetDir });
        } finally {
          audioDialogOpening = false;
        }
      }

      const out = await mediaDownload.downloadImageCollection({
        result: baseResult,
        input: directInput,
        probeToken,
        targetDir,
        client,
        ffmpegPath,
        getPlatformCookieJar: (platform) => platformSession.getPlatformCookieJar(platform),
        fallbackSniff: SMOKE ? null : (platform, pageUrl, opts) => platformSession.sniffMediaWithSession(platform, pageUrl, opts),
        signal: audioExtractAbort.signal,
        onProgress: (p) => send('media:progress', p),
      });
      return { ok: true, outputDir: out.outputDir, files: out.files, count: out.count, quickSaved };
    } catch (err) {
      if (isAbortError(err)) return { ok: false, canceled: true };
      return { ok: false, error: toUserError(err) };
    } finally {
      audioDialogOpening = false;
      audioExtractAbort = null;
    }
  });

  ipcMain.handle('media:downloadBundle', async (_event, payload = {}) => {
    if (audioExtractAbort || audioDialogOpening) {
      return { ok: false, error: { code: 'BUSY', message: '已有媒体正在下载或处理中，请稍候。' } };
    }
    if (!mainWindow) return { ok: false, canceled: true };

    const historyEntry = payload.historyId ? history.get(payload.historyId) : null;
    const baseResult = (historyEntry && historyEntry.result) || currentResult || payload.result || null;
    if (!baseResult) {
      return { ok: false, error: { code: 'NO_RESULT', message: '当前没有可打包保存的文稿结果。' } };
    }
    const settings = store.loadSettings();
    const defaultDir = settings.exportDir && fs.existsSync(settings.exportDir) ? settings.exportDir : app.getPath('downloads');

    audioExtractAbort = new AbortController();
    try {
      const include = payload.include && typeof payload.include === 'object' ? payload.include : {};
      let activeToken = typeof payload.probeToken === 'string' ? payload.probeToken.trim() : '';
      let cached = mediaDownload.getProbeCache(activeToken);
      const needsBiliStream = (include.video || include.audio) && mediaDownload.getMediaDownloadCapability(baseResult).sourceType === 'bilibili';
      if (needsBiliStream && !cached) {
        send('media:progress', { phase: 'resolve', label: '检查音视频流…', percent: 4, kind: 'bundle' });
        const probed = await mediaDownload.probeDownloadOptions({
          result: baseResult,
          client,
          ffmpegPath,
          getPlatformCookieJar: (platform) => platformSession.getPlatformCookieJar(platform),
          fallbackSniff: SMOKE ? null : (platform, pageUrl, opts) => platformSession.sniffMediaWithSession(platform, pageUrl, opts),
          signal: audioExtractAbort.signal,
        });
        activeToken = probed.probeToken;
        cached = mediaDownload.getProbeCache(activeToken);
      }
      if (needsBiliStream && cached && cached.sourceType === 'bilibili') {
        audioDownload.assertPreviewDownloadAllowed(cached.meta, { allowPreview: payload.allowPreview === true });
      }

      let parentDir = defaultDir;
      let quickSaved = false;
      if (settings.quickSave && !payload.forceDialog) {
        await fsp.mkdir(parentDir, { recursive: true });
        quickSaved = true;
      } else {
        audioDialogOpening = true;
        try {
          const { canceled, filePaths } = await dialog.showOpenDialog(mainWindow, {
            title: '选择素材包保存目录（将在其中自动创建视频同名文件夹）',
            defaultPath: defaultDir,
            properties: ['openDirectory', 'createDirectory'],
          });
          if (canceled || !filePaths || !filePaths[0]) return { ok: false, canceled: true };
          parentDir = filePaths[0];
          if (parentDir !== settings.exportDir) store.saveSettings({ exportDir: parentDir });
        } finally {
          audioDialogOpening = false;
        }
      }

      const out = await mediaDownload.downloadAssetBundle({
        result: baseResult,
        probeToken: activeToken,
        parentDir,
        qualityId: typeof payload.qualityId === 'string' ? payload.qualityId : '',
        audioFormat: payload.audioFormat === 'mp3' ? 'mp3' : 'm4a',
        include,
        body: typeof payload.body === 'string' ? payload.body : '',
        srtText: typeof payload.srtText === 'string' ? payload.srtText : '',
        fontPoints: settings.docxFontSize || 14,
        includeMeta: settings.exportMeta !== false,
        allowPreview: payload.allowPreview === true,
        client,
        paths,
        ffmpegPath,
        getPlatformCookieJar: (platform) => platformSession.getPlatformCookieJar(platform),
        fallbackSniff: SMOKE ? null : (platform, pageUrl, opts) => platformSession.sniffMediaWithSession(platform, pageUrl, opts),
        signal: audioExtractAbort.signal,
        onProgress: (p) => send('media:progress', p),
      });
      return { ok: true, bundleDir: out.bundleDir, files: out.files, count: out.count, quickSaved };
    } catch (err) {
      if (isAbortError(err)) return { ok: false, canceled: true };
      return { ok: false, error: toUserError(err) };
    } finally {
      audioDialogOpening = false;
      audioExtractAbort = null;
    }
  });

  ipcMain.handle('media:cancelAudio', () => {
    if (audioExtractAbort) audioExtractAbort.abort();
    return { ok: true };
  });

  // AI 智能后处理
  ipcMain.handle('ai:saveConfig', (_event, patch = {}) => {
    const prev = store.loadSettings();
    const nextAi = { ...prev.ai };
    if (typeof patch.enabled === 'boolean') nextAi.enabled = patch.enabled;
    if (typeof patch.preset === 'string' && ai.AI_PRESETS[patch.preset]) nextAi.preset = patch.preset;
    if (typeof patch.baseUrl === 'string') nextAi.baseUrl = patch.baseUrl.trim().slice(0, 300);
    if (typeof patch.model === 'string') nextAi.model = patch.model.trim().slice(0, 120);
    if (typeof patch.speedMode === 'string' && ai.SPEED_MODES[patch.speedMode]) nextAi.speedMode = patch.speedMode;
    if (Number.isFinite(Number(patch.concurrency))) {
      nextAi.concurrency = Math.max(1, Math.min(3, Math.round(Number(patch.concurrency))));
    }
    if (typeof patch.apiKey === 'string') {
      const trimmed = patch.apiKey.trim();
      if (trimmed) {
        nextAi.apiKeyEncrypted = encryptApiKey(trimmed);
        nextAi.apiKeyMasked = ai.maskApiKey(trimmed);
      }
    }
    if (patch.clearApiKey === true) {
      nextAi.apiKeyEncrypted = '';
      nextAi.apiKeyMasked = '';
    }
    const builtinIdSet = new Set(ai.BUILTIN_TEMPLATES.map((t) => t.id));
    if (patch.resetBuiltinTemplates === true) {
      nextAi.builtinOverrides = {};
      nextAi.hiddenBuiltinIds = [];
    } else {
      if (patch.builtinOverrides && typeof patch.builtinOverrides === 'object' && !Array.isArray(patch.builtinOverrides)) {
        const cleanedOverrides = {};
        for (const [id, ov] of Object.entries(patch.builtinOverrides)) {
          if (!builtinIdSet.has(id) || !ov || typeof ov !== 'object') continue;
          const name = typeof ov.name === 'string' ? ov.name.trim().slice(0, 30) : '';
          const prompt = typeof ov.prompt === 'string' ? ov.prompt.trim().slice(0, 4000) : '';
          if (!name || !prompt) continue;
          const entry = {
            name,
            hint: typeof ov.hint === 'string' ? ov.hint.trim().slice(0, 80) : '',
            prompt,
          };
          if (typeof ov.chunkable === 'boolean') entry.chunkable = ov.chunkable;
          cleanedOverrides[id] = entry;
        }
        nextAi.builtinOverrides = cleanedOverrides;
      }
      if (Array.isArray(patch.hiddenBuiltinIds)) {
        nextAi.hiddenBuiltinIds = [...new Set(patch.hiddenBuiltinIds.map(String).filter((id) => builtinIdSet.has(id)))];
      }
    }
    if (Array.isArray(patch.customTemplates)) {
      nextAi.customTemplates = patch.customTemplates
        .filter((t) => t && typeof t.name === 'string' && typeof t.prompt === 'string' && t.name.trim() && t.prompt.trim())
        .slice(0, 30)
        .map((t) => ({
          id: String(t.id || `custom-${Date.now()}`).slice(0, 64),
          name: t.name.trim().slice(0, 30),
          hint: String(t.hint || '自定义模板').trim().slice(0, 80),
          prompt: t.prompt.trim().slice(0, 4000),
          chunkable: t.chunkable !== false,
        }));
    }
    const saved = store.saveSettings({ ai: nextAi });
    return { ok: true, settings: sanitizeSettingsForUi(saved) };
  });

  ipcMain.handle('ai:listOllama', async (_event, baseUrl) => {
    try {
      const models = await ai.listOllamaModels(baseUrl || 'http://127.0.0.1:11434/v1');
      return { ok: true, models };
    } catch (err) {
      return { ok: false, error: toUserError(err), models: [] };
    }
  });

  ipcMain.handle('ai:test', async (_event, payload = {}) => {
    const settings = store.loadSettings();
    const baseUrl = (payload.baseUrl || settings.ai.baseUrl || '').trim();
    const model = (payload.model || settings.ai.model || '').trim();
    const speedMode = ai.SPEED_MODES[payload.speedMode] ? payload.speedMode : settings.ai.speedMode || 'fast';
    const apiKey = (payload.apiKey && payload.apiKey.trim()) || decryptApiKey(settings.ai.apiKeyEncrypted);
    try {
      const res = await ai.testAiConnection({ baseUrl, apiKey, model, speedMode });
      return { ok: true, protocol: res.protocol, preview: res.preview };
    } catch (err) {
      return { ok: false, error: toUserError(err) };
    }
  });

  ipcMain.handle('ai:run', async (_event, payload = {}) => {
    if (aiAbort) return { ok: false, error: { code: 'BUSY', message: 'AI 正在生成中，请先等待或停止。' } };
    const settings = store.loadSettings();
    const aiCfg = settings.ai || {};
    const baseUrl = (aiCfg.baseUrl || '').trim();
    const model = (aiCfg.model || '').trim();
    const speedMode = ai.SPEED_MODES[payload.speedMode] ? payload.speedMode : aiCfg.speedMode || 'fast';
    const concurrency = Number.isInteger(aiCfg.concurrency) ? aiCfg.concurrency : 3;
    const apiKey = decryptApiKey(aiCfg.apiKeyEncrypted);
    if (!baseUrl || !model) {
      return { ok: false, error: { code: 'AI_NOT_CONFIGURED', message: '请先在「设置 → AI 智能整理」中配置接口地址和模型。' } };
    }
    const preset = ai.AI_PRESETS[aiCfg.preset];
    if ((!preset || preset.requiresKey) && !apiKey) {
      return { ok: false, error: { code: 'AI_NOT_CONFIGURED', message: '请先在「设置 → AI 智能整理」中填写 API Key（或切换为免费本地 Ollama）。' } };
    }

    const allTemplates = ai.resolveEffectiveTemplates(aiCfg);
    const template = allTemplates.find((t) => t.id === payload.templateId) || allTemplates[0] || ai.BUILTIN_TEMPLATES[0];
    const runId = String(payload.runId || Date.now());
    const targetHistoryId = typeof payload.historyId === 'string' && payload.historyId ? payload.historyId : currentHistoryId;

    aiAbort = new AbortController();
    try {
      const fullText = await ai.runAiTemplate({
        baseUrl,
        apiKey,
        model,
        template,
        speedMode,
        concurrency,
        text: payload.text || '',
        signal: aiAbort.signal,
        onDelta: (delta) => send('ai:chunk', { runId, type: 'delta', delta }),
        onThinking: (thinking) => send('ai:chunk', { runId, type: 'thinking', thinking }),
        onProgress: (progress) => send('ai:chunk', { runId, type: 'progress', ...progress }),
      });
      if (targetHistoryId && fullText) {
        history.saveAiOutput(targetHistoryId, template.id, fullText);
        emitHistoryChanged();
      }
      send('ai:chunk', { runId, type: 'done', text: fullText });
      return { ok: true, text: fullText, templateId: template.id };
    } catch (err) {
      const userErr = toUserError(err);
      send('ai:chunk', { runId, type: userErr.code === 'ABORTED' ? 'aborted' : 'error', error: userErr });
      return { ok: false, error: userErr };
    } finally {
      aiAbort = null;
    }
  });

  ipcMain.handle('ai:cancel', () => {
    if (aiAbort) aiAbort.abort();
    return { ok: true };
  });

  // 语音合成（Fish Audio TTS）
  ipcMain.handle('tts:saveConfig', (_event, patch = {}) => {
    const prev = store.loadSettings();
    const nextTts = { ...prev.tts };
    if (typeof patch.baseUrl === 'string') {
      const trimmed = patch.baseUrl.trim().slice(0, 300);
      nextTts.baseUrl = trimmed || tts.FISH_DEFAULT_BASE_URL;
    }
    if (typeof patch.model === 'string') {
      const trimmed = patch.model.trim().slice(0, 80);
      if (trimmed) nextTts.model = trimmed;
    }
    if (typeof patch.defaultVoiceId === 'string') {
      nextTts.defaultVoiceId = patch.defaultVoiceId.trim().slice(0, 64);
    }
    if (patch.speed !== undefined) nextTts.speed = tts.clampSpeed(patch.speed);
    if (patch.paragraphPauseSec !== undefined) nextTts.paragraphPauseSec = tts.clampPauseSec(patch.paragraphPauseSec);
    if (typeof patch.format === 'string') nextTts.format = tts.normalizeFormat(patch.format);
    if (typeof patch.apiKey === 'string') {
      const trimmed = patch.apiKey.trim();
      if (trimmed) {
        nextTts.apiKeyEncrypted = encryptApiKey(trimmed);
        nextTts.apiKeyMasked = ai.maskApiKey(trimmed);
      }
    }
    if (patch.clearApiKey === true) {
      nextTts.apiKeyEncrypted = '';
      nextTts.apiKeyMasked = '';
    }
    if (Array.isArray(patch.voices)) {
      nextTts.voices = patch.voices
        .filter((v) => v && typeof v.name === 'string' && v.name.trim())
        .slice(0, 40)
        .map((v) => ({
          id: String(v.id || `voice-${Date.now()}-${Math.random().toString(16).slice(2, 6)}`).slice(0, 64),
          name: v.name.trim().slice(0, 40),
          referenceId: typeof v.referenceId === 'string' ? v.referenceId.trim().slice(0, 128) : '',
          speed: v.speed !== undefined && v.speed !== '' && v.speed !== null ? tts.clampSpeed(v.speed) : null,
          note: typeof v.note === 'string' ? v.note.trim().slice(0, 80) : '',
        }));
      if (nextTts.defaultVoiceId && !nextTts.voices.some((v) => v.id === nextTts.defaultVoiceId)) {
        nextTts.defaultVoiceId = nextTts.voices[0] ? nextTts.voices[0].id : '';
      }
    }
    if (typeof patch.bgmEnabled === 'boolean') nextTts.bgmEnabled = patch.bgmEnabled;
    if (typeof patch.defaultBgmId === 'string') nextTts.defaultBgmId = patch.defaultBgmId.trim().slice(0, 64);
    if (patch.bgmVolume !== undefined) nextTts.bgmVolume = tts.clampBgmVolume(patch.bgmVolume);
    if (typeof patch.bgmDucking === 'boolean') nextTts.bgmDucking = patch.bgmDucking;
    if (typeof patch.bgmLoop === 'boolean') nextTts.bgmLoop = patch.bgmLoop;
    if (patch.bgmFadeInSec !== undefined) nextTts.bgmFadeInSec = tts.clampFadeSec(patch.bgmFadeInSec, 1.5);
    if (patch.bgmFadeOutSec !== undefined) nextTts.bgmFadeOutSec = tts.clampFadeSec(patch.bgmFadeOutSec, 2.5);
    if (patch.bgmIntroSec !== undefined) nextTts.bgmIntroSec = tts.clampPadSec(patch.bgmIntroSec, 0.5);
    if (patch.bgmOutroSec !== undefined) nextTts.bgmOutroSec = tts.clampPadSec(patch.bgmOutroSec, 2.0);
    // 仅允许更新已托管 BGM 条目的展示名与默认音量，禁止渲染层篡改托管文件名
    if (Array.isArray(patch.bgmMetaUpdates)) {
      const updatesById = new Map(
        patch.bgmMetaUpdates
          .filter((u) => u && typeof u.id === 'string')
          .map((u) => [u.id, u]),
      );
      nextTts.bgmLibrary = (Array.isArray(nextTts.bgmLibrary) ? nextTts.bgmLibrary : []).map((item) => {
        const u = updatesById.get(item.id);
        if (!u) return item;
        return {
          ...item,
          name: typeof u.name === 'string' && u.name.trim() ? u.name.trim().slice(0, 48) : item.name,
          defaultVolume:
            u.defaultVolume === null || u.defaultVolume === ''
              ? null
              : u.defaultVolume !== undefined
                ? tts.clampBgmVolume(u.defaultVolume)
                : item.defaultVolume,
        };
      });
    }
    const saved = store.saveSettings({ tts: nextTts });
    return { ok: true, settings: sanitizeSettingsForUi(saved) };
  });

  ipcMain.handle('tts:test', async (_event, payload = {}) => {
    const settings = store.loadSettings();
    const ttsCfg = settings.tts || {};
    const baseUrl = (typeof payload.baseUrl === 'string' && payload.baseUrl.trim()) || ttsCfg.baseUrl || tts.FISH_DEFAULT_BASE_URL;
    const apiKey = (typeof payload.apiKey === 'string' && payload.apiKey.trim()) || decryptApiKey(ttsCfg.apiKeyEncrypted);
    try {
      const res = await tts.testFishConnection({ baseUrl, apiKey });
      return { ok: true, creditText: res.creditText, message: res.message };
    } catch (err) {
      return { ok: false, error: toUserError(err) };
    }
  });

  ipcMain.handle('tts:listFishModels', async (_event, payload = {}) => {
    const settings = store.loadSettings();
    const ttsCfg = settings.tts || {};
    const baseUrl = (typeof payload.baseUrl === 'string' && payload.baseUrl.trim()) || ttsCfg.baseUrl || tts.FISH_DEFAULT_BASE_URL;
    const apiKey = (typeof payload.apiKey === 'string' && payload.apiKey.trim()) || decryptApiKey(ttsCfg.apiKeyEncrypted);
    try {
      const models = await tts.listFishModels({
        baseUrl,
        apiKey,
        selfOnly: payload.selfOnly !== false,
        query: typeof payload.query === 'string' ? payload.query : '',
        pageSize: Number(payload.pageSize) || 20,
      });
      return { ok: true, models };
    } catch (err) {
      return { ok: false, error: toUserError(err), models: [] };
    }
  });

  ipcMain.handle('tts:synthesize', async (_event, payload = {}) => {
    if (ttsAbort) return { ok: false, error: { code: 'BUSY', message: '已有语音正在合成中，请先等待或取消。' } };
    const settings = store.loadSettings();
    const ttsCfg = settings.tts || {};
    const baseUrl = (typeof payload.baseUrl === 'string' && payload.baseUrl.trim()) || ttsCfg.baseUrl || tts.FISH_DEFAULT_BASE_URL;
    const model = (typeof payload.model === 'string' && payload.model.trim()) || ttsCfg.model || 's2.1-pro';
    const apiKey = (typeof payload.apiKey === 'string' && payload.apiKey.trim()) || decryptApiKey(ttsCfg.apiKeyEncrypted);
    if (!apiKey) {
      return { ok: false, error: { code: 'TTS_NOT_CONFIGURED', message: '请先在「设置 → 语音合成」中填写 Fish Audio API Key。' } };
    }

    const voices = Array.isArray(ttsCfg.voices) ? ttsCfg.voices : [];
    const chosenVoice = payload.voiceId ? voices.find((v) => v.id === payload.voiceId) : null;
    const referenceId =
      typeof payload.referenceId === 'string'
        ? payload.referenceId.trim()
        : chosenVoice
          ? chosenVoice.referenceId
          : '';
    const speed = payload.speed !== undefined ? tts.clampSpeed(payload.speed) : tts.clampSpeed((chosenVoice && chosenVoice.speed) || ttsCfg.speed || 1.0);
    const paragraphPauseSec =
      payload.paragraphPauseSec !== undefined ? tts.clampPauseSec(payload.paragraphPauseSec) : tts.clampPauseSec(ttsCfg.paragraphPauseSec ?? 0.4);
    const previewOnly = payload.previewOnly === true;
    const format = previewOnly ? 'mp3' : tts.normalizeFormat(payload.format || ttsCfg.format || 'mp3');

    const resolveBgmPayload = (rawBgm) => {
      if (!rawBgm || rawBgm.enabled === false) return null;
      const bgmId = typeof rawBgm.bgmId === 'string' ? rawBgm.bgmId.trim() : '';
      if (!bgmId) return null;
      const entry = (Array.isArray(ttsCfg.bgmLibrary) ? ttsCfg.bgmLibrary : []).find((b) => b.id === bgmId);
      if (!entry || !entry.fileName) return null;
      const resolvedBgmDir = path.resolve(paths.bgmDir);
      const resolvedFile = path.resolve(path.join(resolvedBgmDir, path.basename(entry.fileName)));
      if (!resolvedFile.startsWith(`${resolvedBgmDir}${path.sep}`) || !fs.existsSync(resolvedFile)) {
        throw new Error(`找不到背景音乐「${entry.name}」的托管文件，请重新导入。`);
      }
      return {
        bgmId: entry.id,
        name: entry.name,
        filePath: resolvedFile,
        volume: rawBgm.volume !== undefined ? tts.clampBgmVolume(rawBgm.volume) : tts.clampBgmVolume(entry.defaultVolume ?? ttsCfg.bgmVolume ?? 0.18),
        ducking: rawBgm.ducking !== undefined ? Boolean(rawBgm.ducking) : ttsCfg.bgmDucking !== false,
        loop: rawBgm.loop !== undefined ? Boolean(rawBgm.loop) : ttsCfg.bgmLoop !== false,
        fadeInSec: rawBgm.fadeInSec !== undefined ? tts.clampFadeSec(rawBgm.fadeInSec, 1.5) : tts.clampFadeSec(ttsCfg.bgmFadeInSec ?? 1.5, 1.5),
        fadeOutSec: rawBgm.fadeOutSec !== undefined ? tts.clampFadeSec(rawBgm.fadeOutSec, 2.5) : tts.clampFadeSec(ttsCfg.bgmFadeOutSec ?? 2.5, 2.5),
        introSec: rawBgm.introSec !== undefined ? tts.clampPadSec(rawBgm.introSec, 0.5) : tts.clampPadSec(ttsCfg.bgmIntroSec ?? 0.5, 0.5),
        outroSec: rawBgm.outroSec !== undefined ? tts.clampPadSec(rawBgm.outroSec, 2.0) : tts.clampPadSec(ttsCfg.bgmOutroSec ?? 2.0, 2.0),
      };
    };

    let bgmOptions = null;
    try {
      bgmOptions = resolveBgmPayload(payload.bgm);
    } catch (err) {
      return { ok: false, error: toUserError(err) };
    }

    const ttsCacheDir = path.join(paths.tmpDir, 'tts-cache');
    await fsp.mkdir(ttsCacheDir, { recursive: true });
    const stamp = `${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 6)}`;
    const tempFile = path.join(ttsCacheDir, `tts-${previewOnly ? 'preview' : 'full'}-${stamp}.${format}`);
    const dryTempFile = previewOnly ? '' : path.join(ttsCacheDir, `tts-dry-${stamp}.mp3`);

    ttsAbort = new AbortController();
    try {
      const out = await tts.synthesizeDocument({
        baseUrl,
        apiKey,
        model,
        referenceId,
        text: typeof payload.text === 'string' ? payload.text : '',
        speed,
        paragraphPauseSec,
        format,
        previewOnly,
        stripTimestamps: payload.stripTimestamps !== false,
        stripMarkdown: payload.stripMarkdown !== false,
        outputPath: tempFile,
        dryOutputPath: dryTempFile,
        bgm: bgmOptions,
        paths,
        ffmpegPath,
        signal: ttsAbort.signal,
        onProgress: (p) => send('tts:progress', p),
      });

      // LRU 清理：最多保留最近 12 个临时合成与干声缓存文件，避免 tmpDir 堆积
      const entries = (await fsp.readdir(ttsCacheDir))
        .map((name) => {
          const full = path.join(ttsCacheDir, name);
          try {
            return { full, mtime: fs.statSync(full).mtimeMs };
          } catch {
            return null;
          }
        })
        .filter(Boolean)
        .sort((a, b) => b.mtime - a.mtime);
      for (const stale of entries.slice(12)) {
        await fsp.rm(stale.full, { force: true }).catch(() => {});
      }

      const mediaUrl = mediaServer.registerFile(out.outputPath);
      return {
        ok: true,
        tempPath: out.outputPath,
        dryTempPath: out.dryOutputPath || '',
        mediaUrl,
        durationSec: out.durationSec || 0,
        durationText: video.formatDuration(out.durationSec || 0),
        format: out.format,
        segmentCount: out.segmentCount,
        charCount: out.charCount,
        previewOnly: out.previewOnly,
        hasBgm: Boolean(out.hasBgm),
      };
    } catch (err) {
      await fsp.rm(tempFile, { force: true }).catch(() => {});
      if (dryTempFile) await fsp.rm(dryTempFile, { force: true }).catch(() => {});
      if (isAbortError(err)) return { ok: false, canceled: true };
      return { ok: false, error: toUserError(err) };
    } finally {
      ttsAbort = null;
    }
  });

  ipcMain.handle('tts:importBgm', async () => {
    if (!mainWindow) return { ok: false, canceled: true };
    const { canceled, filePaths } = await dialog.showOpenDialog(mainWindow, {
      title: '导入背景音乐（BGM）',
      properties: ['openFile', 'multiSelections'],
      filters: [
        { name: '音频文件', extensions: ['mp3', 'm4a', 'wav', 'flac', 'ogg', 'aac', 'opus'] },
        { name: '音视频文件（视频将自动提取纯音轨）', extensions: ['mp4', 'mov', 'mkv', 'webm', 'flv'] },
      ],
    });
    if (canceled || !filePaths || !filePaths.length) return { ok: false, canceled: true };

    const settings = store.loadSettings();
    const prevTts = settings.tts || {};
    const prevLib = Array.isArray(prevTts.bgmLibrary) ? [...prevTts.bgmLibrary] : [];
    const imported = [];
    const errors = [];

    for (const fp of filePaths) {
      if (prevLib.length + imported.length >= 60) break;
      try {
        const entry = await tts.importBgmFile({
          sourcePath: fp,
          bgmDir: paths.bgmDir,
          ffmpegPath,
        });
        imported.push({
          ...entry,
          durationText: video.formatDuration(entry.durationSec || 0),
        });
      } catch (err) {
        errors.push(`${path.basename(fp)}：${err.message}`);
      }
    }

    if (!imported.length) {
      return { ok: false, error: { code: 'BGM_IMPORT_FAILED', message: errors.join('；') || '导入背景音乐失败。' } };
    }

    const nextLib = [...prevLib, ...imported];
    const nextPatch = { bgmLibrary: nextLib };
    if (!prevTts.defaultBgmId && imported[0]) nextPatch.defaultBgmId = imported[0].id;
    const saved = store.saveSettings({ tts: { ...prevTts, ...nextPatch } });
    return {
      ok: true,
      imported,
      warnings: errors,
      settings: sanitizeSettingsForUi(saved),
      storage: asr.getStorageStats(paths),
    };
  });

  ipcMain.handle('tts:deleteBgm', async (_event, bgmId) => {
    const id = typeof bgmId === 'string' ? bgmId.trim() : '';
    if (!id) return { ok: false, error: { code: 'BAD_ID', message: '无效的背景音乐标识。' } };
    const settings = store.loadSettings();
    const prevTts = settings.tts || {};
    const prevLib = Array.isArray(prevTts.bgmLibrary) ? prevTts.bgmLibrary : [];
    const target = prevLib.find((b) => b.id === id);
    const nextLib = prevLib.filter((b) => b.id !== id);
    if (target && target.fileName) {
      const resolvedDir = path.resolve(paths.bgmDir);
      const resolvedFile = path.resolve(path.join(resolvedDir, path.basename(target.fileName)));
      if (resolvedFile.startsWith(`${resolvedDir}${path.sep}`)) {
        await fsp.rm(resolvedFile, { force: true }).catch(() => {});
      }
    }
    const nextDefault = prevTts.defaultBgmId === id ? (nextLib[0] ? nextLib[0].id : '') : prevTts.defaultBgmId || '';
    const saved = store.saveSettings({
      tts: { ...prevTts, bgmLibrary: nextLib, defaultBgmId: nextDefault },
    });
    return { ok: true, settings: sanitizeSettingsForUi(saved), storage: asr.getStorageStats(paths) };
  });

  ipcMain.handle('tts:previewBgm', (_event, bgmId) => {
    const id = typeof bgmId === 'string' ? bgmId.trim() : '';
    const settings = store.loadSettings();
    const lib = Array.isArray(settings.tts && settings.tts.bgmLibrary) ? settings.tts.bgmLibrary : [];
    const target = lib.find((b) => b.id === id);
    if (!target || !target.fileName) {
      return { ok: false, error: { code: 'FILE_NOT_FOUND', message: '找不到该背景音乐。' } };
    }
    const resolvedDir = path.resolve(paths.bgmDir);
    const resolvedFile = path.resolve(path.join(resolvedDir, path.basename(target.fileName)));
    if (!resolvedFile.startsWith(`${resolvedDir}${path.sep}`) || !fs.existsSync(resolvedFile)) {
      return { ok: false, error: { code: 'FILE_NOT_FOUND', message: '背景音乐托管文件已丢失，请重新导入。' } };
    }
    const mediaUrl = mediaServer.registerFile(resolvedFile);
    return { ok: Boolean(mediaUrl), mediaUrl, name: target.name };
  });

  // 零 API 消耗本地重混：直接基于缓存人声干声 + BGM 参数用 FFmpeg 秒级重新生成混音
  ipcMain.handle('tts:remixBgm', async (_event, payload = {}) => {
    if (ttsAbort) return { ok: false, error: { code: 'BUSY', message: '当前有语音合成或混音任务正在进行，请稍候。' } };
    const dryPath = typeof payload.dryTempPath === 'string' ? path.resolve(payload.dryTempPath.trim()) : '';
    const ttsCacheDir = path.resolve(path.join(paths.tmpDir, 'tts-cache'));
    if (!dryPath || !dryPath.startsWith(`${ttsCacheDir}${path.sep}`) || !fs.existsSync(dryPath)) {
      return { ok: false, error: { code: 'FILE_NOT_FOUND', message: '人声干声缓存已过期，请重新点击「生成完整音频」。' } };
    }

    const settings = store.loadSettings();
    const ttsCfg = settings.tts || {};
    const format = tts.normalizeFormat(payload.format || ttsCfg.format || 'mp3');
    const rawBgm = payload.bgm && typeof payload.bgm === 'object' ? payload.bgm : null;
    const stamp = `${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 6)}`;
    const outFile = path.join(ttsCacheDir, `tts-remix-${stamp}.${format}`);

    ttsAbort = new AbortController();
    try {
      send('tts:progress', { phase: 'mix', percent: 35, previewOnly: false, current: 1, total: 1 });
      let out;
      if (rawBgm && rawBgm.enabled !== false && rawBgm.bgmId) {
        const lib = Array.isArray(ttsCfg.bgmLibrary) ? ttsCfg.bgmLibrary : [];
        const entry = lib.find((b) => b.id === rawBgm.bgmId);
        if (!entry || !entry.fileName) {
          return { ok: false, error: { code: 'FILE_NOT_FOUND', message: '所选背景音乐不存在，请重新选择。' } };
        }
        const resolvedBgmDir = path.resolve(paths.bgmDir);
        const resolvedBgmFile = path.resolve(path.join(resolvedBgmDir, path.basename(entry.fileName)));
        if (!resolvedBgmFile.startsWith(`${resolvedBgmDir}${path.sep}`) || !fs.existsSync(resolvedBgmFile)) {
          return { ok: false, error: { code: 'FILE_NOT_FOUND', message: `背景音乐「${entry.name}」的托管文件已丢失，请重新导入。` } };
        }
        out = await tts.mixVoiceWithBgm({
          ffmpegPath,
          voicePath: dryPath,
          bgmPath: resolvedBgmFile,
          outputPath: outFile,
          format,
          bgmVolume: rawBgm.volume !== undefined ? rawBgm.volume : (entry.defaultVolume ?? ttsCfg.bgmVolume ?? 0.18),
          ducking: rawBgm.ducking !== undefined ? Boolean(rawBgm.ducking) : ttsCfg.bgmDucking !== false,
          loop: rawBgm.loop !== undefined ? Boolean(rawBgm.loop) : ttsCfg.bgmLoop !== false,
          fadeInSec: rawBgm.fadeInSec !== undefined ? rawBgm.fadeInSec : (ttsCfg.bgmFadeInSec ?? 1.5),
          fadeOutSec: rawBgm.fadeOutSec !== undefined ? rawBgm.fadeOutSec : (ttsCfg.bgmFadeOutSec ?? 2.5),
          introSec: rawBgm.introSec !== undefined ? rawBgm.introSec : (ttsCfg.bgmIntroSec ?? 0.5),
          outroSec: rawBgm.outroSec !== undefined ? rawBgm.outroSec : (ttsCfg.bgmOutroSec ?? 2.0),
          signal: ttsAbort.signal,
        });
      } else {
        out = await tts.transcodeDryVoice({
          ffmpegPath,
          voicePath: dryPath,
          outputPath: outFile,
          format,
          signal: ttsAbort.signal,
        });
      }
      send('tts:progress', { phase: 'done', percent: 100, previewOnly: false, current: 1, total: 1 });
      const mediaUrl = mediaServer.registerFile(out.outputPath);
      return {
        ok: true,
        tempPath: out.outputPath,
        dryTempPath: dryPath,
        mediaUrl,
        durationSec: out.durationSec || 0,
        durationText: video.formatDuration(out.durationSec || 0),
        format: out.format,
        hasBgm: Boolean(out.hasBgm),
      };
    } catch (err) {
      await fsp.rm(outFile, { force: true }).catch(() => {});
      if (isAbortError(err)) return { ok: false, canceled: true };
      return { ok: false, error: toUserError(err) };
    } finally {
      ttsAbort = null;
    }
  });

  ipcMain.handle('tts:saveAudio', async (_event, payload = {}) => {
    const tempPath = typeof payload.tempPath === 'string' ? path.resolve(payload.tempPath.trim()) : '';
    const ttsCacheDir = path.resolve(path.join(paths.tmpDir, 'tts-cache'));
    if (!tempPath || !tempPath.startsWith(`${ttsCacheDir}${path.sep}`) || !fs.existsSync(tempPath)) {
      return { ok: false, error: { code: 'FILE_NOT_FOUND', message: '合成的临时音频已过期或不存在，请重新生成。' } };
    }
    if (!mainWindow) return { ok: false, canceled: true };

    const ext = tts.normalizeFormat(payload.format || path.extname(tempPath).slice(1));
    const settings = store.loadSettings();
    const defaultDir = settings.exportDir && fs.existsSync(settings.exportDir) ? settings.exportDir : app.getPath('downloads');
    const suggested = tts.buildTtsFilename(payload.title || (currentResult && currentResult.video && currentResult.video.title) || '文稿', {
      voiceName: typeof payload.voiceName === 'string' ? payload.voiceName : '',
      hasBgm: payload.hasBgm === true,
    });

    let targetPath = '';
    let quickSaved = false;
    if (settings.quickSave && !payload.forceDialog) {
      await fsp.mkdir(defaultDir, { recursive: true });
      targetPath = pickUniqueFilePath(defaultDir, suggested, ext);
      quickSaved = true;
    } else {
      const filterMap = {
        mp3: { name: 'MP3 音频', extensions: ['mp3'] },
        m4a: { name: 'M4A 音频', extensions: ['m4a'] },
        wav: { name: 'WAV 音频', extensions: ['wav'] },
      };
      const { canceled, filePath } = await dialog.showSaveDialog(mainWindow, {
        title: '保存生成的配音音频',
        defaultPath: path.join(defaultDir, `${suggested}.${ext}`),
        properties: ['createDirectory', 'showOverwriteConfirmation'],
        filters: [filterMap[ext] || filterMap.mp3],
      });
      if (canceled || !filePath) return { ok: false, canceled: true };
      targetPath = filePath;
      const chosenDir = path.dirname(filePath);
      if (chosenDir && chosenDir !== settings.exportDir) store.saveSettings({ exportDir: chosenDir });
    }

    const tmpTarget = `${targetPath}.tmp-${process.pid}-${Date.now()}`;
    try {
      await fsp.mkdir(path.dirname(targetPath), { recursive: true });
      await fsp.copyFile(tempPath, tmpTarget);
      await renameWithRetry(tmpTarget, targetPath);
      return { ok: true, filePath: targetPath, format: ext, quickSaved };
    } catch (err) {
      await fsp.rm(tmpTarget, { force: true }).catch(() => {});
      return { ok: false, error: toUserError(err) };
    }
  });

  ipcMain.handle('tts:cancel', () => {
    if (ttsAbort) ttsAbort.abort();
    return { ok: true };
  });

  // 模型管理
  ipcMain.handle('model:download', (_event, modelId) => {
    if (!asr.MODELS[modelId]) return { ok: false, error: { code: 'BAD_MODEL', message: '未知的识别模型。' } };
    if (activeDownloads.has(modelId)) return { ok: false, error: { code: 'BUSY', message: '这个模型已经在下载中了。' } };
    return downloadModelShared(modelId)
      .then(() => ({ ok: true, models: snapshot().speech.models, storage: asr.getStorageStats(paths) }))
      .catch((err) => ({ ok: false, error: toUserError(err), models: snapshot().speech.models, storage: asr.getStorageStats(paths) }));
  });

  ipcMain.handle('model:cancel', (_event, modelId) => {
    const entry = activeDownloads.get(modelId);
    if (entry) entry.abort.abort();
    return { ok: true };
  });

  ipcMain.handle('model:delete', async (_event, modelId) => {
    if (!asr.MODELS[modelId]) return { ok: false, error: { code: 'BAD_MODEL', message: '未知的识别模型。' } };
    if (activeDownloads.has(modelId) || job || queue.running) {
      return { ok: false, error: { code: 'BUSY', message: '请等当前下载或识别任务结束后再删除模型。' } };
    }
    await asr.deleteModel(paths.modelsDir, modelId);
    return { ok: true, models: snapshot().speech.models, storage: asr.getStorageStats(paths) };
  });

  // 单篇 / 合并 / 批量文件夹导出
  ipcMain.handle('export:save', async (_event, payload = {}) => {
    const format = exporter.FORMATS[payload.format] ? payload.format : null;
    if (!format) return { ok: false, error: { code: 'BAD_FORMAT', message: '不支持的导出格式。' } };
    const fontPoints = [12, 14, 16, 18, 20, 22].includes(payload.fontPoints) ? payload.fontPoints : undefined;
    const settings = store.loadSettings();
    const includeMeta = typeof payload.includeMeta === 'boolean' ? payload.includeMeta : settings.includeMeta !== false;
    const historyEntry = payload.historyId ? history.get(payload.historyId) : null;
    const resolvedResult = (historyEntry && historyEntry.result) || currentResult || payload.result || {};
    const srt = payload.srt || (resolvedResult.transcript && resolvedResult.transcript.srt) || '';

    try {
      const file = await exporter.renderExport(format, resolvedResult, {
        body: payload.body,
        srt,
        fontPoints,
        includeMeta,
        isMarkdown: Boolean(payload.isMarkdown),
      });
      if (!mainWindow) return { ok: false, canceled: true };

      const defaultDir = settings.exportDir && fs.existsSync(settings.exportDir) ? settings.exportDir : app.getPath('downloads');
      const suggested = payload.titleOverride ? sanitizeFilename(payload.titleOverride) : file.suggestedName;

      if (settings.quickSave && !payload.forceDialog) {
        await fsp.mkdir(defaultDir, { recursive: true });
        const target = pickUniqueFilePath(defaultDir, suggested, file.extension);
        await writeAtomic(target, file.data);
        return { ok: true, filePath: target, quickSaved: true };
      }

      const { canceled, filePath } = await dialog.showSaveDialog(mainWindow, {
        title: '保存文稿',
        defaultPath: path.join(defaultDir, `${suggested}.${file.extension}`),
        properties: ['createDirectory', 'showOverwriteConfirmation'],
      });
      if (canceled || !filePath) return { ok: false, canceled: true };
      await writeAtomic(filePath, file.data);
      const chosenDir = path.dirname(filePath);
      if (chosenDir && chosenDir !== settings.exportDir) store.saveSettings({ exportDir: chosenDir });
      return { ok: true, filePath };
    } catch (err) {
      return { ok: false, error: toUserError(err) };
    }
  });

  ipcMain.handle('export:saveMerged', async (_event, payload = {}) => {
    const format = ['docx', 'md', 'txt'].includes(payload.format) ? payload.format : null;
    if (!format) return { ok: false, error: { code: 'BAD_FORMAT', message: '合并导出只支持 Word、Markdown 或纯文本。' } };
    const ids = Array.isArray(payload.historyIds) && payload.historyIds.length ? payload.historyIds : queue.getDoneHistoryIds();
    const entries = ids
      .map((id) => history.get(id))
      .filter((entry) => entry && entry.result)
      .map((entry) => ({
        result: entry.result,
        body: (entry.buffers && entry.buffers.smooth) || (entry.result.transcript && entry.result.transcript.plainText) || '',
      }));
    if (!entries.length) return { ok: false, error: { code: 'EMPTY', message: '队列里还没有已完成的文稿可以合并导出。' } };

    const settings = store.loadSettings();
    try {
      const file = await exporter.renderMergedExport(format, entries, {
        title: payload.title || (entries[0].result.video && entries[0].result.video.title) || '合集文稿',
        fontPoints: settings.fontPoints,
        includeMeta: settings.includeMeta !== false,
      });
      if (!mainWindow) return { ok: false, canceled: true };
      const defaultDir = settings.exportDir && fs.existsSync(settings.exportDir) ? settings.exportDir : app.getPath('downloads');
      const { canceled, filePath } = await dialog.showSaveDialog(mainWindow, {
        title: '保存合并文稿',
        defaultPath: path.join(defaultDir, `${file.suggestedName}.${file.extension}`),
        properties: ['createDirectory', 'showOverwriteConfirmation'],
      });
      if (canceled || !filePath) return { ok: false, canceled: true };
      await writeAtomic(filePath, file.data);
      return { ok: true, filePath, count: entries.length };
    } catch (err) {
      return { ok: false, error: toUserError(err) };
    }
  });

  ipcMain.handle('export:saveBatch', async (_event, payload = {}) => {
    const format = exporter.FORMATS[payload.format] ? payload.format : null;
    if (!format) return { ok: false, error: { code: 'BAD_FORMAT', message: '不支持的导出格式。' } };
    const ids = Array.isArray(payload.historyIds) && payload.historyIds.length ? payload.historyIds : queue.getDoneHistoryIds();
    const entries = ids.map((id) => history.get(id)).filter((entry) => entry && entry.result);
    if (!entries.length) return { ok: false, error: { code: 'EMPTY', message: '没有已完成的文稿可以批量导出。' } };
    if (!mainWindow) return { ok: false, canceled: true };

    const settings = store.loadSettings();
    const defaultPath = settings.exportDir && fs.existsSync(settings.exportDir) ? settings.exportDir : app.getPath('downloads');
    const { canceled, filePaths } = await dialog.showOpenDialog(mainWindow, {
      title: '选择批量导出目标文件夹',
      defaultPath,
      properties: ['openDirectory', 'createDirectory'],
    });
    if (canceled || !filePaths || !filePaths[0]) return { ok: false, canceled: true };
    const outDir = filePaths[0];
    try {
      let savedCount = 0;
      for (const entry of entries) {
        const body = (entry.buffers && entry.buffers.smooth) || (entry.result.transcript && entry.result.transcript.plainText) || '';
        const srt = (entry.result.transcript && entry.result.transcript.srt) || '';
        const file = await exporter.renderExport(format, entry.result, {
          body,
          srt,
          fontPoints: settings.fontPoints,
          includeMeta: settings.includeMeta !== false,
        });
        const target = pickUniqueFilePath(outDir, file.suggestedName, file.extension);
        await writeAtomic(target, file.data);
        savedCount += 1;
      }
      return { ok: true, outDir, count: savedCount };
    } catch (err) {
      return { ok: false, error: toUserError(err) };
    }
  });

  // 设置
  ipcMain.handle('settings:set', (_event, patch = {}) => {
    const next = {};
    if (typeof patch.whisperEnabled === 'boolean') next.whisperEnabled = patch.whisperEnabled;
    if (typeof patch.model === 'string' && asr.MODELS[patch.model]) next.model = patch.model;
    if (typeof patch.language === 'string' && asr.LANGUAGES[patch.language]) next.language = patch.language;
    if (typeof patch.hotwords === 'string') next.hotwords = patch.hotwords.slice(0, 500);
    if ([12, 14, 16, 18, 20, 22].includes(patch.fontPoints)) next.fontPoints = patch.fontPoints;
    if (typeof patch.theme === 'string' && VALID_THEMES.has(patch.theme)) {
      next.theme = patch.theme;
      nativeTheme.themeSource = patch.theme;
      syncWindowChrome();
    }
    if (typeof patch.modelMirror === 'string' && VALID_MIRRORS.has(patch.modelMirror)) next.modelMirror = patch.modelMirror;
    if (typeof patch.quickSave === 'boolean') next.quickSave = patch.quickSave;
    if (typeof patch.includeMeta === 'boolean') next.includeMeta = patch.includeMeta;
    if (Number.isFinite(Number(patch.aiPanelRatio))) {
      next.aiPanelRatio = Math.max(0.3, Math.min(0.6, Number(patch.aiPanelRatio)));
    }
    if (typeof patch.exportDir === 'string') {
      const trimmed = patch.exportDir.trim();
      if (trimmed === '' || (path.isAbsolute(trimmed) && fs.existsSync(trimmed))) next.exportDir = trimmed;
    }
    return sanitizeSettingsForUi(store.saveSettings(next));
  });

  // 历史记录（千篇级分片知识库 + 跨正文全文检索 + Obsidian YAML 同步）
  ipcMain.handle('history:list', () => history.list());

  ipcMain.handle('history:search', (_event, query) => {
    if (typeof query !== 'string') return history.list();
    return history.search(query);
  });

  ipcMain.handle('history:syncToVault', async (_event, payload = {}) => {
    const id = typeof payload.id === 'string' && payload.id ? payload.id : currentHistoryId;
    if (!id) return { ok: false, error: { code: 'NO_RESULT', message: '请先打开一篇已整理的文稿。' } };
    let settings = store.loadSettings();
    let vaultDir = settings.knowledgeVaultDir && fs.existsSync(settings.knowledgeVaultDir) ? settings.knowledgeVaultDir : '';
    if (!vaultDir) {
      if (!mainWindow) return { ok: false, canceled: true };
      const { canceled, filePaths } = await dialog.showOpenDialog(mainWindow, {
        title: '选择 Obsidian / 本地知识库文件夹（将自动记住）',
        defaultPath: settings.exportDir && fs.existsSync(settings.exportDir) ? settings.exportDir : app.getPath('documents'),
        properties: ['openDirectory', 'createDirectory'],
      });
      if (canceled || !filePaths || !filePaths[0]) return { ok: false, canceled: true };
      vaultDir = filePaths[0];
      settings = store.saveSettings({ knowledgeVaultDir: vaultDir });
    }
    try {
      const out = history.exportToKnowledgeBase(id, vaultDir, {
        bodyOverride: typeof payload.body === 'string' ? payload.body : '',
      });
      return { ok: true, filePath: out.filePath, filename: out.filename, settings: sanitizeSettingsForUi(settings) };
    } catch (err) {
      return { ok: false, error: toUserError(err) };
    }
  });

  ipcMain.handle('history:get', (_event, id) => {
    if (typeof id !== 'string') return null;
    const entry = history.get(id);
    if (!entry) return null;
    if (entry.result && entry.result.localPath && fs.existsSync(entry.result.localPath)) {
      entry.result.mediaUrl = mediaServer.registerFile(entry.result.localPath);
    }
    currentResult = entry.result;
    currentHistoryId = entry.id;
    return entry;
  });

  ipcMain.handle('history:saveDraft', (_event, payload = {}) => {
    if (!payload || typeof payload.id !== 'string') return { ok: false };
    const updated = history.updateDraft(payload.id, { buffers: payload.buffers, dirty: payload.dirty });
    if (updated) emitHistoryChanged();
    return { ok: updated };
  });

  ipcMain.handle('history:updateTags', (_event, payload = {}) => {
    if (!payload || typeof payload.id !== 'string') return { ok: false };
    const updated = history.updateTags(payload.id, Array.isArray(payload.tags) ? payload.tags : []);
    if (updated) emitHistoryChanged();
    const entry = history.get(payload.id);
    return { ok: updated, tags: (entry && entry.tags) || [] };
  });

  ipcMain.handle('history:delete', (_event, id) => {
    if (typeof id !== 'string') return { ok: false };
    const removed = history.remove(id);
    if (removed && currentHistoryId === id) currentHistoryId = null;
    if (removed) emitHistoryChanged();
    return { ok: removed, storage: asr.getStorageStats(paths) };
  });

  ipcMain.handle('history:clear', () => {
    history.clear();
    currentHistoryId = null;
    emitHistoryChanged();
    return { ok: true, storage: asr.getStorageStats(paths) };
  });

  // 实用工具
  ipcMain.handle('util:openExternal', (_event, rawUrl) => {
    if (!isOpenableUrl(String(rawUrl || ''))) return { ok: false };
    shell.openExternal(String(rawUrl));
    return { ok: true };
  });

  ipcMain.handle('util:readClipboard', async () => {
    const raw = await clipboard.readText();
    const text = typeof raw === 'string' ? raw.trim() : '';
    return text.length <= 4000 ? text : '';
  });

  ipcMain.handle('util:showInFolder', (_event, filePath) => {
    if (typeof filePath === 'string' && path.isAbsolute(filePath) && fs.existsSync(filePath)) shell.showItemInFolder(filePath);
    return { ok: true };
  });

  ipcMain.handle('util:openDataDir', async () => {
    await shell.openPath(paths.dataDir);
    return { ok: true };
  });

  ipcMain.handle('util:pickExportDir', async () => {
    if (!mainWindow) return { ok: false, canceled: true };
    const settings = store.loadSettings();
    const defaultPath = settings.exportDir && fs.existsSync(settings.exportDir) ? settings.exportDir : app.getPath('downloads');
    const { canceled, filePaths } = await dialog.showOpenDialog(mainWindow, {
      title: '选择默认导出文件夹',
      defaultPath,
      properties: ['openDirectory', 'createDirectory'],
    });
    if (canceled || !filePaths || !filePaths[0]) return { ok: false, canceled: true };
    const saved = store.saveSettings({ exportDir: filePaths[0] });
    return { ok: true, exportDir: filePaths[0], settings: sanitizeSettingsForUi(saved) };
  });

  ipcMain.handle('util:pickKnowledgeVault', async () => {
    if (!mainWindow) return { ok: false, canceled: true };
    const settings = store.loadSettings();
    const defaultPath =
      settings.knowledgeVaultDir && fs.existsSync(settings.knowledgeVaultDir) ? settings.knowledgeVaultDir : app.getPath('documents');
    const { canceled, filePaths } = await dialog.showOpenDialog(mainWindow, {
      title: '选择 Obsidian / 本地知识库文件夹',
      defaultPath,
      properties: ['openDirectory', 'createDirectory'],
    });
    if (canceled || !filePaths || !filePaths[0]) return { ok: false, canceled: true };
    const saved = store.saveSettings({ knowledgeVaultDir: filePaths[0] });
    return { ok: true, knowledgeVaultDir: filePaths[0], settings: sanitizeSettingsForUi(saved) };
  });

  ipcMain.handle('app:checkUpdate', async (_event, options = {}) => {
    if (SMOKE) {
      return {
        ...updateState,
        ok: true,
        status: 'up-to-date',
        hasUpdate: false,
        currentVersion: APP_VERSION,
        latestVersion: APP_VERSION,
      };
    }
    const force = Boolean(options && options.force);
    if (updateState.status === 'downloading' || updateState.status === 'verifying' || updateState.status === 'ready') {
      return updateState;
    }
    if (!force && updateState.checkedAt > 0 && updateState.status !== 'error') {
      return updateState;
    }
    const settings = store.loadSettings();
    const updateCfg = settings.update || {};
    const token = decryptApiKey(updateCfg.githubTokenEncrypted);
    const repo = updateCfg.repo || updater.DEFAULT_REPO;
    emitUpdateState({ status: 'checking', errorCode: '', errorMessage: '' });
    const res = await updater.checkForUpdates({
      currentVersion: APP_VERSION,
      repo,
      token,
      platform: process.platform,
      arch: process.arch,
      installMode: installInfo.mode,
    });
    if (!res.ok) {
      return emitUpdateState({
        status: 'error',
        hasUpdate: false,
        latestVersion: APP_VERSION,
        errorCode: res.errorCode || 'CHECK_FAILED',
        errorMessage: res.errorMessage || '检查更新失败',
        checkedAt: Date.now(),
      });
    }
    return emitUpdateState({
      status: res.hasUpdate ? 'available' : 'up-to-date',
      hasUpdate: res.hasUpdate,
      currentVersion: res.currentVersion,
      latestVersion: res.latestVersion,
      releaseName: res.releaseName || '',
      releaseUrl: res.releaseUrl || '',
      notes: res.notes || '',
      publishedAt: res.publishedAt || '',
      asset: res.asset || null,
      checksumAsset: res.checksumAsset || null,
      progress: null,
      downloadedPath: '',
      verified: false,
      errorCode: '',
      errorMessage: '',
      checkedAt: res.checkedAt || Date.now(),
    });
  });

  ipcMain.handle('update:saveConfig', (_event, patch = {}) => {
    const prev = store.loadSettings();
    const nextUpdate = { ...(prev.update || store.DEFAULT_UPDATE_SETTINGS) };
    if (typeof patch.repo === 'string') {
      const cleanRepo = patch.repo.trim();
      if (cleanRepo === '') {
        nextUpdate.repo = updater.DEFAULT_REPO;
      } else if (/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(cleanRepo)) {
        nextUpdate.repo = cleanRepo;
      } else {
        return { ok: false, error: { code: 'INVALID_REPO', message: '仓库格式应为 owner/repo' } };
      }
    }
    if (typeof patch.token === 'string') {
      const trimmed = patch.token.trim();
      if (trimmed) {
        nextUpdate.githubTokenEncrypted = encryptApiKey(trimmed);
        nextUpdate.githubTokenMasked = updater.maskToken(trimmed);
      }
    }
    if (patch.clearToken === true) {
      nextUpdate.githubTokenEncrypted = '';
      nextUpdate.githubTokenMasked = '';
    }
    const saved = store.saveSettings({ update: nextUpdate });
    if (updateState.status !== 'downloading' && updateState.status !== 'verifying') {
      emitUpdateState({ checkedAt: 0, errorCode: '', errorMessage: '' });
    }
    return { ok: true, settings: sanitizeSettingsForUi(saved) };
  });

  ipcMain.handle('update:download', async () => {
    if (SMOKE) return { ok: false, error: { code: 'SMOKE', message: '测试模式跳过下载' } };
    if (updateState.status === 'downloading' || updateState.status === 'verifying') {
      return { ok: true, status: updateState.status };
    }
    if (updateState.status === 'ready' && updateState.downloadedPath && fs.existsSync(updateState.downloadedPath)) {
      return { ok: true, filePath: updateState.downloadedPath, verified: updateState.verified };
    }
    if (!updateState.hasUpdate || !updateState.asset) {
      return { ok: false, error: { code: 'NO_ASSET', message: '当前版本暂无可下载的系统安装包附件' } };
    }

    const settings = store.loadSettings();
    const token = decryptApiKey((settings.update && settings.update.githubTokenEncrypted) || '');
    updateAbort = new AbortController();
    const signal = updateAbort.signal;

    emitUpdateState({
      status: 'downloading',
      progress: {
        received: 0,
        total: updateState.asset.size || 0,
        percent: 0,
        bytesPerSec: 0,
      },
      errorCode: '',
      errorMessage: '',
    });
    setDockProgress(0);

    try {
      const result = await updater.downloadUpdate({
        asset: updateState.asset,
        checksumAsset: updateState.checksumAsset,
        destDir: paths.updatesDir,
        token,
        signal,
        onProgress: (p) => {
          if (p.phase === 'verifying') {
            emitUpdateState({
              status: 'verifying',
              progress: { received: p.received, total: p.total, percent: 100, bytesPerSec: 0 },
            });
            setDockProgress(1);
            return;
          }
          emitUpdateState({
            status: 'downloading',
            progress: {
              received: p.received || 0,
              total: p.total || 0,
              percent: p.percent || 0,
              bytesPerSec: p.bytesPerSec || 0,
            },
          });
          if (p.total > 0) setDockProgress(Math.max(0.02, Math.min(0.99, (p.percent || 0) / 100)));
        },
      });
      setDockProgress(-1);
      emitUpdateState({
        status: 'ready',
        downloadedPath: result.filePath,
        verified: Boolean(result.verified),
        progress: { received: result.size, total: result.size, percent: 100, bytesPerSec: 0 },
        errorCode: '',
        errorMessage: '',
      });
      showSystemNotification('新版本已准备就绪', `${APP_TITLE} v${updateState.latestVersion} 已下载完成，可重启并更新。`);
      return { ok: true, filePath: result.filePath, verified: Boolean(result.verified), reused: Boolean(result.reused) };
    } catch (err) {
      setDockProgress(-1);
      if (err && err.name === 'AbortError') {
        emitUpdateState({ status: 'available', progress: null, errorCode: '', errorMessage: '' });
        return { ok: false, canceled: true };
      }
      const msg = err && err.message ? err.message : '更新包下载失败';
      emitUpdateState({ status: 'error', errorCode: 'DOWNLOAD_FAILED', errorMessage: msg });
      return { ok: false, error: { code: 'DOWNLOAD_FAILED', message: msg } };
    } finally {
      updateAbort = null;
    }
  });

  ipcMain.handle('update:cancel', () => {
    if (updateAbort) updateAbort.abort();
    setDockProgress(-1);
    if (updateState.hasUpdate) {
      emitUpdateState({ status: 'available', progress: null, errorCode: '', errorMessage: '' });
    }
    return { ok: true };
  });

  ipcMain.handle('update:install', async () => {
    if (SMOKE) return { ok: false };
    if (updateState.status !== 'ready' || !updateState.downloadedPath) {
      return { ok: false, error: { code: 'NOT_READY', message: '请先下载更新包' } };
    }
    const updatesRoot = path.resolve(paths.updatesDir);
    const resolvedPkg = path.resolve(String(updateState.downloadedPath));
    const insideUpdates = resolvedPkg === updatesRoot || resolvedPkg.startsWith(`${updatesRoot}${path.sep}`);
    if (!insideUpdates || !fs.existsSync(resolvedPkg)) {
      return { ok: false, error: { code: 'INVALID_PACKAGE', message: '更新安装包不存在或路径无效，请重新下载' } };
    }

    if (installInfo.canAutoInstall) {
      try {
        emitUpdateState({ status: 'installing', errorCode: '', errorMessage: '' });
        updater.spawnUpdateInstaller({
          installerPath: resolvedPkg,
          installInfo,
          currentPid: process.pid,
          tmpDir: paths.tmpDir,
        });
        setTimeout(() => app.quit(), 150);
        return { ok: true, mode: installInfo.mode, quitting: true };
      } catch (err) {
        emitUpdateState({ status: 'ready', errorCode: 'INSTALL_FAILED', errorMessage: err.message || '启动安装程序失败' });
      }
    }

    const openErr = await shell.openPath(resolvedPkg);
    if (openErr) shell.showItemInFolder(resolvedPkg);
    return { ok: true, mode: 'manual', opened: true, reason: installInfo.reason };
  });

  ipcMain.handle('util:pickLocalMedia', async (_event, allowMultiple = false) => {
    if (!mainWindow) return { ok: false, canceled: true };
    const properties = allowMultiple ? ['openFile', 'multiSelections'] : ['openFile'];
    const { canceled, filePaths } = await dialog.showOpenDialog(mainWindow, {
      title: allowMultiple ? '选择本地音视频文件（可多选）' : '选择本地音视频文件',
      properties,
      filters: [
        { name: '音视频文件', extensions: ['mp4', 'm4a', 'mp3', 'wav', 'mov', 'mkv', 'flac', 'aac', 'ogg', 'webm', 'flv'] },
      ],
    });
    if (canceled || !filePaths || !filePaths.length) return { ok: false, canceled: true };
    return { ok: true, filePath: filePaths[0], filePaths };
  });

  setupMenu();
  createWindow();
  nativeTheme.on('updated', syncWindowChrome);
  refreshUser();
  refreshPlatformStatuses();

  app.on('before-quit', () => {
    if (job) job.abort.abort();
    if (loginAbort) loginAbort.abort();
    if (audioExtractAbort) audioExtractAbort.abort();
    if (aiAbort) aiAbort.abort();
    if (updateAbort) updateAbort.abort();
    queue.cancelAll();
    mediaServer.clear();
    try {
      fs.rmSync(path.join(paths.tmpDir, 'preview-cache'), { recursive: true, force: true });
    } catch {
      // 忽略清理异常
    }
    for (const entry of activeDownloads.values()) entry.abort.abort();
  });

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
}

const isPrimary = app.requestSingleInstanceLock();
if (!isPrimary) {
  app.quit();
} else {
  app.on('second-instance', () => {
    const [window] = BrowserWindow.getAllWindows();
    if (window) {
      if (window.isMinimized()) window.restore();
      window.focus();
    }
  });
  app.whenReady().then(createApp);
  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
  });
}
