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
const mediaProtocol = require('./lib/mediaProtocol');
const platformSession = require('./lib/platformSession');
const ai = require('./lib/ai');
const { TaskQueue } = require('./lib/queue');
const { buildTranscript } = require('./lib/transcript');
const { CookieJar } = require('./lib/cookieJar');
const { createClient } = require('./lib/client');
const { HistoryStore } = require('./lib/history');
const { extractFromInput, extractLocalMedia, ExtractError, toUserError } = require('./lib/extract');
const { isAllowedHost, isAbortError } = require('./lib/safeFetch');
const { sanitizeFilename } = require('./lib/util');
const { atomicWriteFile } = require('./lib/fsUtil');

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
const OPENABLE_SUFFIXES = ['bilibili.com', 'douyin.com', 'iesdouyin.com', 'xiaohongshu.com'];

/** 只允许在系统浏览器里打开受支持的官方 https 平台页面。 */
function isOpenableUrl(raw) {
  try {
    const url = new URL(raw);
    const host = url.hostname.toLowerCase();
    if (url.protocol !== 'https:' || !isAllowedHost(host)) return false;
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
      customTemplates: Array.isArray(aiCfg.customTemplates) ? aiCfg.customTemplates : [],
    },
  };
}

/** 创建应用对象。窗口和界面逻辑都围绕它展开。 */
function createApp() {
  const paths = store.getPaths();
  fs.mkdirSync(paths.dataDir, { recursive: true, mode: 0o700 });
  fs.rmSync(paths.tmpDir, { recursive: true, force: true });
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
  };
  let job = null;
  let jobState = { active: false, startedAt: 0, steps: [], lastEvent: null };
  let currentResult = null;
  let currentHistoryId = null;
  let loginAbort = null;
  let audioExtractAbort = null;
  let aiAbort = null;
  let saveBoundsTimer = null;
  const activeDownloads = new Map();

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
      const [dy, xhs] = await Promise.all([
        platformSession.getPlatformStatus('douyin', { verifyOnline }),
        platformSession.getPlatformStatus('xiaohongshu', { verifyOnline }),
      ]);
      platformStatuses = { douyin: dy, xiaohongshu: xhs };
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
        if (!result.needsPage) {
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
          ...(!isMac ? [{ type: 'separator' }, { label: '设置…', accelerator: 'CmdOrCtrl+,', click: () => send('menu:command', 'settings') }] : []),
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
      return { ok: false, error: { code: 'BUSY', message: '已有音频正在下载或提取中，请稍候。' } };
    }
    const historyEntry = payload.historyId ? history.get(payload.historyId) : null;
    const resolvedResult = (historyEntry && historyEntry.result) || currentResult || payload.result || null;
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
      if (cap.sourceType === 'bilibili') {
        send('media:progress', { phase: 'resolve', percent: 5, format });
        const v = resolvedResult.video || {};
        const cid = Number((resolvedResult.page && resolvedResult.page.cid) || (Array.isArray(v.pages) && v.pages[0] && v.pages[0].cid) || 0);
        const inspected = await video.inspectAudioStreams(client, v, cid, {
          signal: audioExtractAbort.signal,
          pageDuration: cap.expectedDurationSec,
        });
        if (!inspected.streams.length) {
          throw new ExtractError('NO_AUDIO', '没有获取到该视频的音频流，可能需要登录 B 站后再试。');
        }
        audioDownload.assertPreviewDownloadAllowed(inspected.meta, { allowPreview, startSec });
        prefetchedStreams = inspected.streams;
        prefetchedStreamMeta = inspected.meta;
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
    if (Array.isArray(patch.customTemplates)) {
      nextAi.customTemplates = patch.customTemplates
        .filter((t) => t && typeof t.name === 'string' && typeof t.prompt === 'string' && t.name.trim() && t.prompt.trim())
        .slice(0, 20)
        .map((t) => ({
          id: String(t.id || `custom-${Date.now()}`).slice(0, 64),
          name: t.name.trim().slice(0, 30),
          hint: String(t.hint || '自定义模板').trim().slice(0, 60),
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

    const allTemplates = [...ai.BUILTIN_TEMPLATES, ...(aiCfg.customTemplates || [])];
    const template = allTemplates.find((t) => t.id === payload.templateId) || ai.BUILTIN_TEMPLATES[0];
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

  // 历史记录
  ipcMain.handle('history:list', () => history.list());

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
    queue.cancelAll();
    mediaServer.clear();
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
