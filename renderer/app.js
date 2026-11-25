(() => {
  'use strict';

  const api = window.bili;
  const PLATFORM = (api && typeof api.platform === 'string' && api.platform) || 'darwin';
  const IS_MAC = PLATFORM === 'darwin';
  document.body.classList.add(`platform-${PLATFORM}`);

  const $ = (selector, root = document) => root.querySelector(selector);
  const $$ = (selector, root = document) => Array.from(root.querySelectorAll(selector));

  function formatShortcut(text) {
    if (IS_MAC || typeof text !== 'string') return text;
    if (text.trim() === '⌘') return 'Ctrl';
    return text
      .replace(/⇧⌘\s*/g, 'Ctrl+Shift+')
      .replace(/⌘\s*/g, 'Ctrl+')
      .replace(/⇧\s*Enter/g, 'Shift+Enter')
      .replace(/⇧/g, 'Shift+')
      .replace(/⌥/g, 'Alt+');
  }

  function localizeShortcuts() {
    if (IS_MAC) return;
    for (const node of $$('[title]')) {
      const title = node.getAttribute('title');
      if (title && /[⌘⇧⌥]/.test(title)) node.setAttribute('title', formatShortcut(title));
    }
    for (const node of $$('kbd, #tsJumpHint strong')) {
      if (node.textContent && /[⌘⇧⌥]/.test(node.textContent)) {
        node.textContent = formatShortcut(node.textContent);
      }
    }
  }

  const PHASE_LABEL = {
    parse: '识别链接',
    video: '视频信息',
    subtitle: '查找字幕',
    model: '识别模型',
    audio: '获取音频',
    asr: '语音识别',
    format: '整理文稿',
  };
  const VIEWS = ['emptyView', 'statusView', 'errorView', 'pagesView', 'resultView'];
  const SAFE_IMAGE_HOSTS = ['hdslb.com', 'bilibili.com', 'douyinpic.com', 'bytecdn.cn', 'byteimg.com', 'pstatp.com', 'xhscdn.com', 'xhscdn.net'];
  const BILI_LINK_RE =
    /(?:bilibili\.com\/(?:video|list|medialist)\/|b23\.tv\/[A-Za-z0-9]+|bili2233\.cn\/[A-Za-z0-9]+|(?<![0-9A-Za-z])BV[0-9A-Za-z]{10}(?![0-9A-Za-z]))/i;
  const DOUYIN_LINK_RE = /(?:v\.douyin\.com\/|(?:www\.|m\.)?(?:douyin|iesdouyin)\.com\/)/i;
  const XHS_LINK_RE = /(?:xhslink\.(?:com|cn)\/|(?:www\.)?xiaohongshu\.com\/)/i;
  const darkMedia = window.matchMedia('(prefers-color-scheme: dark)');

  const state = {
    version: '',
    user: null,
    platforms: {
      douyin: { platform: 'douyin', label: '抖音', loggedIn: false },
      xiaohongshu: { platform: 'xiaohongshu', label: '小红书', loggedIn: false },
    },
    aiPresets: {},
    aiTemplates: [],
    settings: {
      whisperEnabled: true,
      model: null,
      language: 'zh',
      hotwords: '',
      fontPoints: 14,
      theme: 'system',
      modelMirror: 'mirror',
      exportDir: '',
      quickSave: false,
      includeMeta: true,
      aiPanelRatio: 0.44,
      ai: { enabled: false, preset: 'deepseek', baseUrl: '', model: '', speedMode: 'fast', concurrency: 3, hasApiKey: false, apiKeyMasked: '', customTemplates: [] },
    },
    speech: { whisperReady: false, ffmpegReady: false, models: [] },
    storage: { modelsBytes: 0, historyBytes: 0, totalBytes: 0 },
    history: [],
    historyId: null,
    busy: false,
    result: null,
    originals: { smooth: '', timestamped: '' },
    buffers: { smooth: '', timestamped: '' },
    dirty: { smooth: false, timestamped: false },
    tab: 'smooth',
    lastRequest: null,
    pendingPages: [],
    pendingPagesInput: '',
    pendingLocalFile: '',
    steps: new Map(),
    startedAt: 0,
    phasePerf: { phase: '', startedAt: 0, startPercent: 0 },
    clipboardCandidate: '',
    dismissedClipboard: '',
  };

  const el = {
    brandHome: $('#brandHome'),
    queueBtn: $('#queueBtn'),
    queueBadge: $('#queueBadge'),
    historyBtn: $('#historyBtn'),
    historyBadge: $('#historyBadge'),
    localMediaBtn: $('#localMediaBtn'),
    themeToggleBtn: $('#themeToggleBtn'),
    themeIcon: $('#themeIcon'),
    input: $('#urlInput'),
    inputPlatformTag: $('#inputPlatformTag'),
    clearInputBtn: $('#clearInputBtn'),
    form: $('#extractForm'),
    extractOptionsBtn: $('#extractOptionsBtn'),
    extractOptionsLabel: $('#extractOptionsLabel'),
    extractOptionsPopover: $('#extractOptionsPopover'),
    optMoreSettingsBtn: $('#optMoreSettingsBtn'),
    extractBtn: $('#extractBtn'),
    batchLinksBtn: $('#batchLinksBtn'),
    langQuickSelect: $('#langQuickSelect'),
    forceWhisper: $('#forceWhisper'),
    clipboardBanner: $('#clipboardBanner'),
    clipboardPlatform: $('#clipboardPlatform'),
    clipboardPreview: $('#clipboardPreview'),
    clipboardUseBtn: $('#clipboardUseBtn'),
    clipboardDismissBtn: $('#clipboardDismissBtn'),
    content: $('.content'),
    emptyView: $('#emptyView'),
    emptyPickLocalBtn: $('#emptyPickLocalBtn'),
    emptyBatchBtn: $('#emptyBatchBtn'),
    recentSection: $('#recentSection'),
    recentAllBtn: $('#recentAllBtn'),
    recentGrid: $('#recentGrid'),
    statusView: $('#statusView'),
    errorView: $('#errorView'),
    pagesView: $('#pagesView'),
    resultView: $('#resultView'),
    steps: $('#steps'),
    statusMessage: $('#statusMessage'),
    statusDetail: $('#statusDetail'),
    elapsed: $('#elapsed'),
    cancelBtn: $('#cancelBtn'),
    barFill: $('#barFill'),
    errorTitle: $('#errorTitle'),
    errorMessage: $('#errorMessage'),
    errorBackBtn: $('#errorBackBtn'),
    errorSecondaryBtn: $('#errorSecondaryBtn'),
    retryBtn: $('#retryBtn'),
    errorActionBtn: $('#errorActionBtn'),
    pageCount: $('#pageCount'),
    pagesSelectAllBtn: $('#pagesSelectAllBtn'),
    pagesInvertBtn: $('#pagesInvertBtn'),
    pagesSelectedHint: $('#pagesSelectedHint'),
    pageSearch: $('#pageSearch'),
    pageList: $('#pageList'),
    extractPagesBatchBtn: $('#extractPagesBatchBtn'),
    extractPageBtn: $('#extractPageBtn'),
    cover: $('#cover'),
    localBadgeIcon: $('#localBadgeIcon'),
    platformBadge: $('#platformBadge'),
    videoTitle: $('#videoTitle'),
    videoMeta: $('#videoMeta'),
    pageSwitchSelect: $('#pageSwitchSelect'),
    subtitleSwitchSelect: $('#subtitleSwitchSelect'),
    openVideoBtn: $('#openVideoBtn'),
    fallbackNote: $('#fallbackNote'),
    tabs: $$('.tab'),
    stats: $('#stats'),
    dirtyTag: $('#dirtyTag'),
    resetTextBtn: $('#resetTextBtn'),
    aiOpenBtn: $('#aiOpenBtn'),
    findBtn: $('#findBtn'),
    focusModeBtn: $('#focusModeBtn'),
    copyBtn: $('#copyBtn'),
    tsJumpHint: $('#tsJumpHint'),
    findBar: $('#findBar'),
    findInput: $('#findInput'),
    findCount: $('#findCount'),
    findPrevBtn: $('#findPrevBtn'),
    findNextBtn: $('#findNextBtn'),
    replaceInput: $('#replaceInput'),
    replaceBtn: $('#replaceBtn'),
    replaceAllBtn: $('#replaceAllBtn'),
    findCloseBtn: $('#findCloseBtn'),
    workspaceSplit: $('#workspaceSplit'),
    splitResizer: $('#splitResizer'),
    editor: $('#editor'),
    aiPanel: $('#aiPanel'),
    aiTemplateSelect: $('#aiTemplateSelect'),
    aiSpeedToggleBtn: $('#aiSpeedToggleBtn'),
    aiViewToggleBtn: $('#aiViewToggleBtn'),
    aiTemplateHint: $('#aiTemplateHint'),
    aiRunBtn: $('#aiRunBtn'),
    aiStopBtn: $('#aiStopBtn'),
    aiProgressTrack: $('#aiProgressTrack'),
    aiProgressFill: $('#aiProgressFill'),
    aiStateDot: $('#aiStateDot'),
    aiStatus: $('#aiStatus'),
    aiMetrics: $('#aiMetrics'),
    aiThinkCard: $('#aiThinkCard'),
    aiThinkToggleBtn: $('#aiThinkToggleBtn'),
    aiThinkLabel: $('#aiThinkLabel'),
    aiThinkBody: $('#aiThinkBody'),
    aiOutputRender: $('#aiOutputRender'),
    aiOutput: $('#aiOutput'),
    aiScrollBottomBtn: $('#aiScrollBottomBtn'),
    aiCopyBtn: $('#aiCopyBtn'),
    aiApplyBtn: $('#aiApplyBtn'),
    aiExportDocxBtn: $('#aiExportDocxBtn'),
    aiExportMdBtn: $('#aiExportMdBtn'),
    aiCloseBtn: $('#aiCloseBtn'),
    aiConfigTipBtn: $('#aiConfigTipBtn'),
    playerBar: $('#playerBar'),
    localAudio: $('#localAudio'),
    playerPlayBtn: $('#playerPlayBtn'),
    playerPlayIcon: $('#playerPlayIcon'),
    playerPlayText: $('#playerPlayText'),
    playerBackBtn: $('#playerBackBtn'),
    playerForwardBtn: $('#playerForwardBtn'),
    playerSeek: $('#playerSeek'),
    playerTime: $('#playerTime'),
    playerSpeed: $('#playerSpeed'),
    audioDownloadSep: $('#audioDownloadSep'),
    audioDownloadWrap: $('#audioDownloadWrap'),
    audioDownloadBtn: $('#audioDownloadBtn'),
    audioDownloadPopover: $('#audioDownloadPopover'),
    audioSourceHint: $('#audioSourceHint'),
    audioPreviewNotice: $('#audioPreviewNotice'),
    audioPreviewNoticeText: $('#audioPreviewNoticeText'),
    audioPreviewNoticeActions: $('#audioPreviewNoticeActions'),
    audioM4aTag: $('#audioM4aTag'),
    audioFormatHint: $('#audioFormatHint'),
    audioFormatButtons: $$('[data-audio-format]'),
    audioSliceStart: $('#audioSliceStart'),
    audioSliceEnd: $('#audioSliceEnd'),
    audioStartDownloadBtn: $('#audioStartDownloadBtn'),
    audioStartDownloadLabel: $('#audioStartDownloadLabel'),
    audioProgressPill: $('#audioProgressPill'),
    audioProgressFill: $('#audioProgressFill'),
    audioProgressText: $('#audioProgressText'),
    cancelAudioDownloadBtn: $('#cancelAudioDownloadBtn'),
    exportButtons: $$('.export-bar [data-format]'),
    fontSize: $('#fontSize'),
    drawerBackdrop: $('#drawerBackdrop'),
    historyDrawer: $('#historyDrawer'),
    historySearch: $('#historySearch'),
    historyList: $('#historyList'),
    clearHistoryBtn: $('#clearHistoryBtn'),
    closeHistoryBtn: $('#closeHistoryBtn'),
    queueBackdrop: $('#queueBackdrop'),
    queueDrawer: $('#queueDrawer'),
    queueSummary: $('#queueSummary'),
    queueList: $('#queueList'),
    queueCloseBtn: $('#queueCloseBtn'),
    queueCancelAllBtn: $('#queueCancelAllBtn'),
    queueClearBtn: $('#queueClearBtn'),
    queueAddLinksBtn: $('#queueAddLinksBtn'),
    queueAddFilesBtn: $('#queueAddFilesBtn'),
    queueMergeDocxBtn: $('#queueMergeDocxBtn'),
    queueMergeMdBtn: $('#queueMergeMdBtn'),
    queueBatchFormat: $('#queueBatchFormat'),
    queueBatchFolderBtn: $('#queueBatchFolderBtn'),
    dropOverlay: $('#dropOverlay'),
    localMediaDialog: $('#localMediaDialog'),
    localFileTitle: $('#localFileTitle'),
    localFileDuration: $('#localFileDuration'),
    sliceStartInput: $('#sliceStartInput'),
    sliceEndInput: $('#sliceEndInput'),
    localExtractMp3Btn: $('#localExtractMp3Btn'),
    localExtractM4aBtn: $('#localExtractM4aBtn'),
    localAddQueueBtn: $('#localAddQueueBtn'),
    localStartTranscribeBtn: $('#localStartTranscribeBtn'),
    batchLinksDialog: $('#batchLinksDialog'),
    batchLinksInput: $('#batchLinksInput'),
    batchLinksSubmitBtn: $('#batchLinksSubmitBtn'),
    accountsBtn: $('#accountsBtn'),
    accountsDot: $('#accountsDot'),
    settingsBtn: $('#settingsBtn'),
    loginDialog: $('#loginDialog'),
    qrImage: $('#qrImage'),
    qrMask: $('#qrMask'),
    loginStatus: $('#loginStatus'),
    loginCountdown: $('#loginCountdown'),
    refreshQrBtn: $('#refreshQrBtn'),
    settingsDialog: $('#settingsDialog'),
    settingsTabs: $$('.stab'),
    settingsPanes: $$('.settings-pane'),
    appVersion: $('#appVersion'),
    themeSelect: $('#themeSelect'),
    whisperToggle: $('#whisperToggle'),
    languageSelect: $('#languageSelect'),
    hotwordsInput: $('#hotwordsInput'),
    mirrorSelect: $('#mirrorSelect'),
    modelList: $('#modelList'),
    speechUnavailable: $('#speechUnavailable'),
    includeMetaToggle: $('#includeMetaToggle'),
    quickSaveToggle: $('#quickSaveToggle'),
    exportDirText: $('#exportDirText'),
    pickExportDirBtn: $('#pickExportDirBtn'),
    storageStatsText: $('#storageStatsText'),
    openDataDirBtn: $('#openDataDirBtn'),
    accBiliStatus: $('#accBiliStatus'),
    accBiliLoginBtn: $('#accBiliLoginBtn'),
    accBiliLogoutBtn: $('#accBiliLogoutBtn'),
    accDouyinStatus: $('#accDouyinStatus'),
    accDouyinLoginBtn: $('#accDouyinLoginBtn'),
    accDouyinLogoutBtn: $('#accDouyinLogoutBtn'),
    accXhsStatus: $('#accXhsStatus'),
    accXhsLoginBtn: $('#accXhsLoginBtn'),
    accXhsLogoutBtn: $('#accXhsLogoutBtn'),
    aiPresetSelect: $('#aiPresetSelect'),
    aiBaseUrlInput: $('#aiBaseUrlInput'),
    aiProtocolHint: $('#aiProtocolHint'),
    aiKeyGroup: $('#aiKeyGroup'),
    aiKeyMaskedTag: $('#aiKeyMaskedTag'),
    aiClearKeyBtn: $('#aiClearKeyBtn'),
    aiApiKeyInput: $('#aiApiKeyInput'),
    aiModelInput: $('#aiModelInput'),
    aiDetectOllamaBtn: $('#aiDetectOllamaBtn'),
    aiOllamaModelsSelect: $('#aiOllamaModelsSelect'),
    aiSpeedModeSelect: $('#aiSpeedModeSelect'),
    aiConcurrencySelect: $('#aiConcurrencySelect'),
    aiSaveAndTestBtn: $('#aiSaveAndTestBtn'),
    aiSaveBtn: $('#aiSaveBtn'),
    aiTestBtn: $('#aiTestBtn'),
    aiTestStatus: $('#aiTestStatus'),
    aiCustomTemplateList: $('#aiCustomTemplateList'),
    newTplName: $('#newTplName'),
    newTplPrompt: $('#newTplPrompt'),
    addCustomTplBtn: $('#addCustomTplBtn'),
    toast: $('#toast'),
  };

  let toastTimer = 0;
  let elapsedTimer = 0;
  let countdownTimer = 0;
  let editDebounceTimer = 0;
  let hotwordsTimer = 0;
  let qrExpiresAt = 0;
  let dragDepth = 0;

  /* ── 通用与格式化 ─────────────────────────────── */

  function formatBytes(bytes) {
    const n = Number(bytes) || 0;
    if (n < 1024) return `${n} B`;
    if (n < 1048576) return `${(n / 1024).toFixed(1)} KB`;
    if (n < 1073741824) return `${(n / 1048576).toFixed(n >= 104857600 ? 0 : 1)} MB`;
    return `${(n / 1073741824).toFixed(2)} GB`;
  }

  function formatEta(seconds) {
    const s = Math.max(1, Math.round(seconds));
    if (s < 60) return `预计还需 ${s} 秒`;
    const m = Math.floor(s / 60);
    const rem = s % 60;
    return rem ? `预计还需 ${m} 分 ${rem} 秒` : `预计还需 ${m} 分钟`;
  }

  function formatRelativeTime(timestamp) {
    const diffSec = Math.max(0, Math.floor((Date.now() - Number(timestamp || 0)) / 1000));
    if (diffSec < 60) return '刚刚';
    if (diffSec < 3600) return `${Math.floor(diffSec / 60)} 分钟前`;
    if (diffSec < 86400) return `${Math.floor(diffSec / 3600)} 小时前`;
    const days = Math.floor(diffSec / 86400);
    if (days === 1) return '昨天';
    if (days < 7) return `${days} 天前`;
    const d = new Date(timestamp);
    return `${d.getMonth() + 1}/${d.getDate()}`;
  }

  function parseTimeText(raw) {
    const text = String(raw || '').trim();
    if (!text) return 0;
    if (/^\d+(?:\.\d+)?$/.test(text)) return Number(text);
    const parts = text.split(':').map((p) => p.trim());
    if (parts.length === 2 && parts.every((p) => /^\d+(?:\.\d+)?$/.test(p))) {
      return Number(parts[0]) * 60 + Number(parts[1]);
    }
    if (parts.length === 3 && parts.every((p) => /^\d+(?:\.\d+)?$/.test(p))) {
      return Number(parts[0]) * 3600 + Number(parts[1]) * 60 + Number(parts[2]);
    }
    return NaN;
  }

  function detectClipboardPlatform(text) {
    if (DOUYIN_LINK_RE.test(text)) return '抖音';
    if (XHS_LINK_RE.test(text)) return '小红书';
    if (BILI_LINK_RE.test(text)) return 'B 站';
    return '';
  }

  function setView(id) {
    for (const view of VIEWS) el[view].hidden = view !== id;
    document.body.classList.toggle('is-workspace', id !== 'emptyView');
    document.body.classList.toggle('is-result', id === 'resultView');
    if (id !== 'resultView') {
      findCtrl.close();
      aiCtrl.close();
      document.body.classList.remove('is-ai-open', 'is-focus-mode');
      if (el.splitResizer) el.splitResizer.hidden = true;
      if (el.focusModeBtn) el.focusModeBtn.setAttribute('aria-pressed', 'false');
      playerCtrl.reset();
    }
    if (id === 'emptyView') renderRecent();
    el.content.scrollTo({ top: 0 });
  }

  function hideToast() {
    try {
      if (typeof el.toast.hidePopover === 'function' && el.toast.matches(':popover-open')) {
        el.toast.hidePopover();
      }
    } catch {
      // 忽略 popover 关闭异常
    }
    el.toast.hidden = true;
    el.toast.classList.remove('is-error');
    clearTimeout(toastTimer);
  }

  function toast(message, action = null, { isError = false } = {}) {
    hideToast();
    el.toast.classList.toggle('is-error', isError);
    el.toast.replaceChildren(document.createTextNode(message));
    if (action) {
      const button = document.createElement('button');
      button.className = 'link';
      button.textContent = action.label;
      button.addEventListener('click', () => {
        hideToast();
        action.run();
      });
      el.toast.append(button);
    }
    el.toast.hidden = false;
    try {
      if (typeof el.toast.showPopover === 'function') el.toast.showPopover();
    } catch {
      // 降级为常规 fixed 展示
    }
    const schedule = () => {
      clearTimeout(toastTimer);
      toastTimer = setTimeout(hideToast, action ? 7000 : isError ? 4500 : 2800);
    };
    schedule();
    el.toast.onmouseenter = () => clearTimeout(toastTimer);
    el.toast.onmouseleave = schedule;
  }

  function resolveTheme(preference) {
    if (preference === 'dark' || preference === 'light') return preference;
    return darkMedia.matches ? 'dark' : 'light';
  }

  function applyTheme() {
    const resolved = resolveTheme(state.settings.theme);
    document.documentElement.dataset.theme = resolved;
    const use = el.themeIcon.querySelector('use');
    if (use) use.setAttribute('href', resolved === 'dark' ? '#i-sun' : '#i-moon');
  }

  async function toggleThemeQuick() {
    const current = resolveTheme(state.settings.theme);
    const next = current === 'dark' ? 'light' : 'dark';
    state.settings = await api.setSettings({ theme: next });
    applyTheme();
    if (el.settingsDialog.open) el.themeSelect.value = state.settings.theme;
  }

  function applyFontSize() {
    document.documentElement.style.setProperty('--reader-size', `${state.settings.fontPoints + 4}px`);
  }

  function syncClearButton() {
    const val = el.input.value;
    el.clearInputBtn.hidden = !val;
    if (!el.inputPlatformTag) return;
    const trimmed = val.trim();
    if (!trimmed) {
      el.inputPlatformTag.hidden = true;
      el.input.classList.remove('has-platform-tag');
      return;
    }
    const lines = trimmed.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
    let text = '';
    let cls = '';
    if (lines.length >= 2 && lines.some((l) => detectClipboardPlatform(l))) {
      text = `${lines.length} 条链接`;
      cls = 'is-batch';
    } else {
      const plat = detectClipboardPlatform(trimmed);
      if (plat === '抖音') {
        text = '抖音';
        cls = 'is-douyin';
      } else if (plat === '小红书') {
        text = '小红书';
        cls = 'is-xiaohongshu';
      } else if (plat === 'B 站') {
        text = 'B 站';
        cls = 'is-bilibili';
      }
    }
    if (!text) {
      el.inputPlatformTag.hidden = true;
      el.input.classList.remove('has-platform-tag');
      return;
    }
    el.inputPlatformTag.textContent = text;
    el.inputPlatformTag.className = `input-platform-tag ${cls}`;
    el.inputPlatformTag.hidden = false;
    el.input.classList.add('has-platform-tag');
  }

  function setSafeImage(image, url) {
    let safe = null;
    try {
      const parsed = new URL(url);
      const host = parsed.hostname.toLowerCase();
      if (
        SAFE_IMAGE_HOSTS.some((suffix) => host === suffix || host.endsWith(`.${suffix}`)) &&
        (parsed.protocol === 'https:' || parsed.protocol === 'http:')
      ) {
        parsed.protocol = 'https:';
        safe = parsed.toString();
      }
    } catch {
      safe = null;
    }
    if (safe) {
      image.src = safe;
      image.hidden = false;
    } else {
      image.removeAttribute('src');
      image.hidden = true;
    }
  }

  /* ── 子控制器初始化 ───────────────────────────── */

  function readEditorText() {
    return el.editor.textContent.replace(/\r\n/g, '\n');
  }

  const findCtrl = window.BiliSearch.createFindController({
    bar: el.findBar,
    findInput: el.findInput,
    replaceInput: el.replaceInput,
    countEl: el.findCount,
    prevBtn: el.findPrevBtn,
    nextBtn: el.findNextBtn,
    replaceBtn: el.replaceBtn,
    replaceAllBtn: el.replaceAllBtn,
    closeBtn: el.findCloseBtn,
    getEditor: () => el.editor,
    getText: () => state.buffers[state.tab],
    setText: (nextText) => {
      state.buffers[state.tab] = nextText;
      el.editor.textContent = nextText;
      markTabDirty(state.tab);
      updateStats();
      scheduleDraftSave();
    },
    onToast: (msg) => toast(msg),
  });

  const playerCtrl = window.BiliPlayer.createPlayerController({
    bar: el.playerBar,
    audioEl: el.localAudio,
    playBtn: el.playerPlayBtn,
    playIconEl: el.playerPlayIcon,
    playTextEl: el.playerPlayText,
    backBtn: el.playerBackBtn,
    forwardBtn: el.playerForwardBtn,
    seekEl: el.playerSeek,
    timeEl: el.playerTime,
    speedEl: el.playerSpeed,
    api,
    onToast: toast,
  });

  const queueCtrl = window.BiliQueue.createQueueController({
    drawer: el.queueDrawer,
    backdrop: el.queueBackdrop,
    badgeEl: el.queueBadge,
    summaryEl: el.queueSummary,
    listEl: el.queueList,
    closeBtn: el.queueCloseBtn,
    cancelAllBtn: el.queueCancelAllBtn,
    clearBtn: el.queueClearBtn,
    mergeDocxBtn: el.queueMergeDocxBtn,
    mergeMdBtn: el.queueMergeMdBtn,
    batchFolderBtn: el.queueBatchFolderBtn,
    batchFormatSelect: el.queueBatchFormat,
    api,
    onOpenHistory: (id) => openHistoryItem(id),
    onToast: toast,
  });

  const aiCtrl = window.BiliAi.createAiController({
    panel: el.aiPanel,
    templateSelect: el.aiTemplateSelect,
    speedToggleBtn: el.aiSpeedToggleBtn,
    viewToggleBtn: el.aiViewToggleBtn,
    hintEl: el.aiTemplateHint,
    runBtn: el.aiRunBtn,
    stopBtn: el.aiStopBtn,
    progressTrackEl: el.aiProgressTrack,
    progressFillEl: el.aiProgressFill,
    stateDotEl: el.aiStateDot,
    statusEl: el.aiStatus,
    metricsEl: el.aiMetrics,
    thinkCardEl: el.aiThinkCard,
    thinkToggleBtn: el.aiThinkToggleBtn,
    thinkLabelEl: el.aiThinkLabel,
    thinkBodyEl: el.aiThinkBody,
    outputEl: el.aiOutput,
    renderEl: el.aiOutputRender,
    scrollBottomBtn: el.aiScrollBottomBtn,
    copyBtn: el.aiCopyBtn,
    applyBtn: el.aiApplyBtn,
    exportDocxBtn: el.aiExportDocxBtn,
    exportMdBtn: el.aiExportMdBtn,
    closeBtn: el.aiCloseBtn,
    configTipBtn: el.aiConfigTipBtn,
    api,
    getAiSettings: () => state.settings.ai,
    getBuiltinTemplates: () => state.aiTemplates,
    getSourceText: () => state.buffers[state.tab],
    getCurrentTitle: () => (state.result && state.result.video && state.result.video.title) || '视频文稿',
    getCurrentHistoryId: () => state.historyId,
    onApplyToEditor: (nextText) => {
      state.buffers[state.tab] = nextText;
      el.editor.textContent = nextText;
      markTabDirty(state.tab);
      updateStats();
      flushDraftSave();
    },
    onOpenAiSettings: () => openSettings('ai'),
    onSpeedModeChange: async (mode) => {
      const reply = await api.aiSaveConfig({ speedMode: mode });
      if (reply && reply.ok && reply.settings) {
        state.settings = reply.settings;
      }
    },
    onToast: toast,
  });

  function applyAiPanelRatio(ratio = state.settings.aiPanelRatio || 0.44) {
    const safe = Math.max(0.3, Math.min(0.6, Number(ratio) || 0.44));
    if (el.aiPanel) {
      el.aiPanel.style.flexBasis = `${Math.round(safe * 100)}%`;
    }
  }

  function syncAiSplitClass() {
    const open = aiCtrl.isOpen();
    document.body.classList.toggle('is-ai-open', open);
    if (el.splitResizer) el.splitResizer.hidden = !open;
    if (open) applyAiPanelRatio();
  }

  function toggleFocusMode() {
    if (el.resultView.hidden) return;
    const next = !document.body.classList.contains('is-focus-mode');
    document.body.classList.toggle('is-focus-mode', next);
    if (el.focusModeBtn) el.focusModeBtn.setAttribute('aria-pressed', String(next));
    toast(next ? `已进入专注阅读模式（${formatShortcut('⇧⌘F')} 退出）` : '已恢复标准工作台');
  }

  /* ── 剪贴板智能感知 ───────────────────────────── */

  function hideClipboardBanner() {
    el.clipboardBanner.hidden = true;
    state.clipboardCandidate = '';
  }

  async function checkClipboardHint() {
    if (state.busy || el.loginDialog.open || el.settingsDialog.open || el.batchLinksDialog.open) return;
    try {
      const text = await api.readClipboard();
      if (!text || text === el.input.value.trim() || text === state.dismissedClipboard) return;
      const platformName = detectClipboardPlatform(text);
      if (!platformName) return;
      state.clipboardCandidate = text;
      el.clipboardPlatform.textContent = ` ${platformName} `;
      el.clipboardPreview.textContent = text.length > 48 ? `${text.slice(0, 48)}…` : text;
      el.clipboardBanner.hidden = false;
    } catch {
      // 忽略剪贴板读取失败
    }
  }

  /* ── 提取流程 ─────────────────────────────────── */

  function syncExtractOptionsBadge() {
    if (!el.extractOptionsBtn || !el.extractOptionsLabel) return;
    const langMap = { zh: '中文', auto: '自动', en: '英文', ja: '日文' };
    const lang = state.settings.language || 'zh';
    const force = Boolean(el.forceWhisper && el.forceWhisper.checked);
    const parts = [];
    if (lang !== 'zh') parts.push(langMap[lang] || lang);
    if (force) parts.push('重识别');
    el.extractOptionsBtn.classList.toggle('is-active', parts.length > 0);
    el.extractOptionsLabel.textContent = parts.length ? parts.join(' · ') : '选项';
  }

  function closeExtractOptions() {
    if (!el.extractOptionsPopover || el.extractOptionsPopover.hidden) return;
    el.extractOptionsPopover.hidden = true;
    if (el.extractOptionsBtn) el.extractOptionsBtn.setAttribute('aria-expanded', 'false');
  }

  function toggleExtractOptions() {
    if (!el.extractOptionsPopover) return;
    const nextOpen = el.extractOptionsPopover.hidden;
    el.extractOptionsPopover.hidden = !nextOpen;
    if (el.extractOptionsBtn) el.extractOptionsBtn.setAttribute('aria-expanded', String(nextOpen));
  }

  function setBusy(busy) {
    state.busy = busy;
    if (busy) closeExtractOptions();
    el.extractBtn.disabled = busy;
    el.input.disabled = busy;
    if (el.extractOptionsBtn) el.extractOptionsBtn.disabled = busy;
    el.forceWhisper.disabled = busy;
    el.localMediaBtn.disabled = busy;
    el.clearInputBtn.disabled = busy;
    el.cancelBtn.hidden = !busy;
  }

  function startTimer(baseStartedAt = Date.now()) {
    stopTimer();
    state.startedAt = baseStartedAt;
    const tick = () => {
      const seconds = Math.max(0, Math.round((Date.now() - state.startedAt) / 1000));
      el.elapsed.textContent = seconds >= 1 ? `已用时 ${seconds} 秒` : '';
    };
    tick();
    elapsedTimer = setInterval(tick, 1000);
  }

  function stopTimer() {
    clearInterval(elapsedTimer);
    elapsedTimer = 0;
    el.elapsed.textContent = '';
  }

  function renderSteps() {
    const existingNodes = new Map();
    for (const child of Array.from(el.steps.children)) {
      existingNodes.set(child.dataset.phase, child);
    }
    let position = 0;
    for (const [phase, step] of state.steps) {
      let item = existingNodes.get(phase);
      const nextClass = `is-${step.state}`;
      if (!item) {
        item = document.createElement('li');
        item.dataset.phase = phase;
        item.className = nextClass;
        const dot = document.createElement('span');
        dot.className = 'step-dot';
        item.append(dot, document.createTextNode(PHASE_LABEL[phase]));
        el.steps.append(item);
      } else if (item.className !== nextClass) {
        item.className = nextClass;
      }
      if (el.steps.children[position] !== item) {
        el.steps.insertBefore(item, el.steps.children[position] || null);
      }
      existingNodes.delete(phase);
      position += 1;
    }
    for (const stale of existingNodes.values()) stale.remove();
  }

  function updateProgressDetail(event) {
    const percent = Number.isFinite(event.percent) ? Math.max(0, Math.min(100, event.percent)) : null;
    if (event.state !== 'progress' || percent === null) {
      el.statusDetail.textContent = '';
      return;
    }
    const parts = [`${Math.round(percent)}%`];
    if (Number.isFinite(event.bytesPerSec) && event.bytesPerSec > 0) {
      parts.push(`${formatBytes(event.bytesPerSec)}/s`);
      if (event.total > event.received) parts.push(formatEta((event.total - event.received) / event.bytesPerSec));
    } else if (event.phase === 'asr' && percent >= 4 && percent < 99) {
      if (state.phasePerf.phase !== 'asr') {
        state.phasePerf = { phase: 'asr', startedAt: Date.now(), startPercent: percent };
      } else {
        const dt = (Date.now() - state.phasePerf.startedAt) / 1000;
        const dp = percent - state.phasePerf.startPercent;
        if (dt >= 3 && dp >= 2) {
          const eta = ((100 - percent) / dp) * dt;
          if (eta >= 2 && eta < 7200) parts.push(formatEta(eta));
        }
      }
    }
    el.statusDetail.textContent = parts.join(' · ');
  }

  function handleProgress(event) {
    if (!event || !PHASE_LABEL[event.phase]) return;
    let step = state.steps.get(event.phase);
    if (!step) {
      step = { state: 'pending' };
      state.steps.set(event.phase, step);
    }
    if (event.state === 'done') step.state = 'done';
    else if (event.state === 'skipped') step.state = 'skipped';
    else if (event.state === 'error') step.state = 'error';
    else step.state = 'active';
    if (event.state === 'start') {
      state.phasePerf = { phase: event.phase, startedAt: Date.now(), startPercent: 0 };
      for (const [phase, other] of state.steps) {
        if (phase !== event.phase && other.state === 'active') other.state = 'done';
      }
    }
    renderSteps();

    const percent = Number.isFinite(event.percent) ? event.percent : null;
    if (event.state === 'progress' && percent !== null) {
      el.barFill.classList.remove('is-indeterminate');
      el.barFill.style.width = `${Math.max(0, Math.min(100, percent))}%`;
    } else if (event.state === 'start' || event.state === 'skipped') {
      el.barFill.classList.add('is-indeterminate');
      el.barFill.style.width = '';
    }
    el.statusMessage.textContent = event.message || PHASE_LABEL[event.phase];
    updateProgressDetail(event);
  }

  const platformLoginPending = { douyin: false, xiaohongshu: false };
  const platformHintNote = { douyin: '', xiaohongshu: '' };

  async function triggerPlatformLogin(platform) {
    if (platformLoginPending[platform]) return;
    const label = platform === 'douyin' ? '抖音' : '小红书';
    platformLoginPending[platform] = true;
    platformHintNote[platform] = `已打开${label}官方登录窗口，请在窗口中完成扫码或手机登录…`;
    renderAccountCards();
    toast(`正在打开${label}官方网页登录窗口，登录后将自动同步状态`);
    try {
      const reply = await api.platformLogin(platform);
      if (reply && reply.platforms) state.platforms = reply.platforms;
      if (reply && reply.ok && reply.status && reply.status.loggedIn) {
        platformHintNote[platform] = '';
        const nick = reply.status.nickname ? `（${reply.status.nickname}）` : '';
        toast(`${label}登录成功${nick}，现在可以点击重试`);
      } else if (reply && !reply.ok) {
        platformHintNote[platform] = (reply.error && reply.error.message) || `${label}登录失败，请重试`;
      } else {
        platformHintNote[platform] = `未检测到${label}登录态（请在弹出的官方窗口内完成登录后再关闭）`;
      }
    } catch {
      platformHintNote[platform] = `打开${label}登录窗口失败，请重试`;
    } finally {
      platformLoginPending[platform] = false;
      renderAccountCards();
    }
  }

  function formatSecBrief(seconds) {
    const total = Math.max(0, Math.round(Number(seconds) || 0));
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = total % 60;
    if (h > 0) return `${h} 小时 ${m} 分 ${s} 秒`;
    if (m > 0) return s > 0 ? `${m} 分 ${s} 秒` : `${m} 分钟`;
    return `${s} 秒`;
  }

  function showError(error, { retry = true } = {}) {
    const code = String((error && error.code) || '');
    el.errorTitle.textContent = code === 'PREVIEW_AUDIO_ONLY' ? '仅获取到试看音频' : '没能完成提取';
    el.errorMessage.textContent = (error && error.message) || '发生了未知错误。';
    el.retryBtn.hidden = !retry || !state.lastRequest;
    el.errorBackBtn.hidden = !state.result;
    let action = null;
    let secondary = null;
    if (code === 'PREVIEW_AUDIO_ONLY') {
      const previewInfo = (error && error.previewInfo) || {};
      const targetPage = state.lastRequest ? state.lastRequest.page : null;
      if (previewInfo.hasFullSubtitle) {
        action = { label: '改用完整字幕提取', run: () => start(targetPage, { forceWhisperOverride: false }) };
        secondary = { label: '扫码登录 B 站', run: openLogin };
      } else {
        action = { label: '扫码登录 B 站', run: openLogin };
        secondary = { label: '仅识别试看片段', run: () => start(targetPage, { allowPreview: true }) };
      }
    } else if (code === 'NO_SUBTITLE') action = { label: '打开设置', run: () => openSettings('general') };
    else if (code === '-101' || code === '-403' || code === '-352' || code === 'NO_AUDIO') action = { label: '扫码登录 B 站', run: openLogin };
    else if (code === 'DOUYIN_AUTH_REQUIRED') action = { label: '抖音网页登录', run: () => triggerPlatformLogin('douyin') };
    else if (code === 'XHS_AUTH_REQUIRED') action = { label: '小红书网页登录', run: () => triggerPlatformLogin('xiaohongshu') };

    el.errorActionBtn.hidden = !action;
    el.errorActionBtn.textContent = action ? action.label : '';
    el.errorActionBtn.onclick = action ? action.run : null;
    if (el.errorSecondaryBtn) {
      el.errorSecondaryBtn.hidden = !secondary;
      el.errorSecondaryBtn.textContent = secondary ? secondary.label : '';
      el.errorSecondaryBtn.onclick = secondary ? secondary.run : null;
    }
    setView('errorView');
  }

  function restorePrevious() {
    if (state.result) showResult();
    else setView('emptyView');
  }

  function applyLoadedResult(result, { historyId = null, buffers = null, dirty = null, aiOutputs = null } = {}) {
    state.result = result;
    state.historyId = historyId;
    const origSmooth = (result.transcript && result.transcript.plainText) || '';
    const origTs = (result.transcript && result.transcript.timestamped) || '';
    state.originals = { smooth: origSmooth, timestamped: origTs };
    state.buffers = buffers ? { smooth: buffers.smooth, timestamped: buffers.timestamped } : { smooth: origSmooth, timestamped: origTs };
    state.dirty = dirty ? { smooth: Boolean(dirty.smooth), timestamped: Boolean(dirty.timestamped) } : { smooth: false, timestamped: false };
    if (aiOutputs && Object.keys(aiOutputs).length) {
      aiCtrl.loadCachedOutputs(aiOutputs);
    } else {
      aiCtrl.resetOutput();
    }
    showResult();
  }

  function handleResult(payload) {
    stopTimer();
    setBusy(false);
    el.statusDetail.textContent = '';
    if (!payload.ok) {
      if (payload.error && payload.error.code === 'ABORTED') {
        restorePrevious();
        toast('已取消');
      } else {
        showError(payload.error);
      }
      return;
    }
    const result = payload.result;
    if (result.needsPage) {
      state.pendingPagesInput = (result.video && result.video.url) || el.input.value.trim();
      renderPages(result);
      setView('pagesView');
      return;
    }
    applyLoadedResult(result, { historyId: payload.historyId || null });
  }

  function prepareStatusView(initialMessage) {
    hideToast();
    hideClipboardBanner();
    state.steps = new Map();
    state.phasePerf = { phase: '', startedAt: 0, startPercent: 0 };
    el.steps.replaceChildren();
    el.statusMessage.textContent = initialMessage;
    el.statusDetail.textContent = '';
    el.barFill.classList.add('is-indeterminate');
    el.barFill.style.width = '';
    setBusy(true);
    setView('statusView');
    startTimer();
  }

  async function enqueueMultiLinks(lines) {
    const tasks = lines.map((line) => ({
      kind: 'url',
      input: line,
      label: line.slice(0, 48),
      forceWhisper: el.forceWhisper.checked,
      language: state.settings.language,
      hotwords: state.settings.hotwords,
    }));
    const reply = await api.queueEnqueue(tasks);
    if (reply.ok) {
      toast(`已将 ${reply.count} 条链接加入批量队列`);
      queueCtrl.open();
    } else {
      toast(reply.error ? reply.error.message : '加入队列失败', null, { isError: true });
    }
  }

  async function start(page = null, options = {}) {
    syncClearButton();
    const raw = el.input.value.trim();
    if (!raw) {
      toast('请先粘贴视频链接');
      el.input.focus();
      return;
    }
    if (state.busy) return;
    // 检测多行链接（每行含 URL 或 BV 号），自动转批量队列
    const lines = raw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    if (lines.length >= 2 && lines.filter((l) => detectClipboardPlatform(l)).length >= 2) {
      await enqueueMultiLinks(lines);
      return;
    }

    flushDraftSave();
    const forceWhisper = typeof options.forceWhisperOverride === 'boolean' ? options.forceWhisperOverride : el.forceWhisper.checked;
    const allowPreview = options.allowPreview === true;
    state.lastRequest = { kind: 'video', input: raw, page };
    prepareStatusView('正在识别链接');
    const reply = await api.extract({
      input: raw,
      page,
      forceWhisper,
      allowPreview,
      language: state.settings.language,
      hotwords: state.settings.hotwords,
    });
    if (!reply.ok) {
      stopTimer();
      setBusy(false);
      showError(reply.error);
    }
  }

  async function startLocal(filePath, { startSec = 0, endSec = 0 } = {}) {
    if (!filePath || state.busy) return;
    flushDraftSave();
    state.lastRequest = { kind: 'local', filePath, startSec, endSec };
    prepareStatusView('准备识别本地音视频');
    const reply = await api.extractLocal({
      filePath,
      language: state.settings.language,
      hotwords: state.settings.hotwords,
      startSec,
      endSec,
    });
    if (!reply.ok) {
      stopTimer();
      setBusy(false);
      showError(reply.error);
    }
  }

  /* ── 本地音视频高级弹窗（切片 / 抽音频 / 队列） ── */

  async function openLocalMediaDialog(filePath) {
    state.pendingLocalFile = filePath;
    const baseName = filePath.split(/[/\\]/).pop() || filePath;
    el.localFileTitle.textContent = baseName;
    el.localFileDuration.textContent = '正在读取音视频信息…';
    el.sliceStartInput.value = '';
    el.sliceEndInput.value = '';
    if (!el.localMediaDialog.open) el.localMediaDialog.showModal();
    const probe = await api.probeMedia(filePath);
    if (probe && probe.ok && probe.durationSec > 0) {
      el.localFileDuration.textContent = `总时长：${probe.durationText}`;
    } else {
      el.localFileDuration.textContent = '已就绪，可直接转文稿或提取纯音频';
    }
  }

  function readSliceRange() {
    const s = parseTimeText(el.sliceStartInput.value);
    const e = parseTimeText(el.sliceEndInput.value);
    if (Number.isNaN(s) || Number.isNaN(e)) {
      toast('时间格式有误，请使用 分:秒（如 02:30）或纯秒数', null, { isError: true });
      return null;
    }
    if (e > 0 && e <= s) {
      toast('结束时间必须大于开始时间', null, { isError: true });
      return null;
    }
    return { startSec: s, endSec: e };
  }

  /* ── 分 P 选择（支持单提 + 多选批量入队） ─────── */

  function syncPagesSelectionUi() {
    const checked = $$('#pageList input[type="checkbox"]:checked');
    const n = checked.length;
    el.pagesSelectedHint.textContent = n ? `已选中 ${n} 个分 P` : '请至少选择一个分 P';
    el.extractPageBtn.disabled = n === 0;
    if (n >= 2) {
      el.extractPagesBatchBtn.hidden = true;
      el.extractPageBtn.textContent = `批量提取已选 ${n} 个分 P`;
    } else {
      el.extractPagesBatchBtn.hidden = n === 0;
      el.extractPageBtn.textContent = '提取选中的分 P';
    }
  }

  function renderPageListItems(filter = '') {
    const keyword = filter.trim().toLowerCase();
    const pages = keyword
      ? state.pendingPages.filter((p) => `p${p.page} ${p.part}`.toLowerCase().includes(keyword))
      : state.pendingPages;
    const fragment = document.createDocumentFragment();
    pages.forEach((page, index) => {
      const label = document.createElement('label');
      label.className = 'page-option';
      const input = document.createElement('input');
      input.type = 'checkbox';
      input.name = 'page';
      input.value = String(page.page);
      input.dataset.part = page.part;
      input.checked = index === 0;
      input.addEventListener('change', syncPagesSelectionUi);
      const name = document.createElement('span');
      name.className = 'page-name';
      name.textContent = `P${page.page}  ${page.part}`;
      name.title = page.part;
      const duration = document.createElement('span');
      duration.className = 'muted small';
      duration.textContent = page.durationText || '';
      label.append(input, name, duration);
      label.addEventListener('dblclick', () => start(page.page));
      fragment.append(label);
    });
    if (!pages.length) {
      const empty = document.createElement('div');
      empty.className = 'history-empty';
      empty.textContent = '没有匹配的分 P';
      fragment.append(empty);
    }
    el.pageList.replaceChildren(fragment);
    syncPagesSelectionUi();
  }

  function renderPages(result) {
    const pages = (result.video && result.video.pages) || [];
    state.pendingPages = pages;
    el.pageCount.textContent = String(pages.length);
    el.pageSearch.value = '';
    el.pageSearch.hidden = pages.length <= 8;
    renderPageListItems('');
  }

  /* ── 结果工作台 ───────────────────────────────── */

  function sourceLabel(result) {
    if (result.source === 'local') return `本地文件识别${result.modelLabel ? ` · ${result.modelLabel}` : ''}`;
    if (result.source === 'douyin') return `抖音本地识别${result.modelLabel ? ` · ${result.modelLabel}` : ''}`;
    if (result.source === 'xiaohongshu') return `小红书本地识别${result.modelLabel ? ` · ${result.modelLabel}` : ''}`;
    if (result.source === 'xhs-note') return '小红书图文笔记';
    if (result.source === 'whisper') return `本地语音识别${result.modelLabel ? ` · ${result.modelLabel}` : ''}`;
    const lan = result.subtitle && result.subtitle.lanDoc ? ` · ${result.subtitle.lanDoc}` : '';
    return `B 站字幕${lan}`;
  }

  function renderPlatformBadge(result) {
    const map = {
      bilibili: { text: 'B 站', cls: '' },
      douyin: { text: '抖音', cls: 'is-douyin' },
      xiaohongshu: { text: '小红书', cls: 'is-xiaohongshu' },
      local: { text: '本地', cls: 'is-local' },
    };
    const key = result.platform || (result.source === 'local' ? 'local' : 'bilibili');
    const spec = map[key];
    if (!spec) {
      el.platformBadge.hidden = true;
      return;
    }
    el.platformBadge.textContent = spec.text;
    el.platformBadge.className = `platform-badge${spec.cls ? ` ${spec.cls}` : ''}`;
    el.platformBadge.hidden = false;
  }

  function updateDirtyIndicators() {
    const tabDirty = Boolean(state.dirty[state.tab]);
    el.dirtyTag.hidden = !tabDirty;
    el.resetTextBtn.hidden = !tabDirty;
  }

  function markTabDirty(tab) {
    state.dirty[tab] = state.buffers[tab] !== state.originals[tab];
    updateDirtyIndicators();
  }

  function updateStats() {
    const chars = state.buffers[state.tab].replace(/\s/g, '').length;
    if (chars) {
      const readMinutes = Math.max(1, Math.round(chars / 450));
      el.stats.textContent = `共 ${chars} 字 · 约需阅读 ${readMinutes} 分钟`;
    } else {
      el.stats.textContent = '内容为空';
    }
    el.copyBtn.disabled = !chars;
    for (const button of el.exportButtons) button.disabled = !chars;
  }

  function renderEditor() {
    el.editor.textContent = state.buffers[state.tab];
    el.editor.classList.toggle('is-timestamped', state.tab === 'timestamped');
    const isTs = state.tab === 'timestamped';
    el.tsJumpHint.hidden = !isTs || (state.result && state.result.source === 'xhs-note');
    for (const tab of el.tabs) tab.setAttribute('aria-selected', String(tab.dataset.tab === state.tab));
    updateDirtyIndicators();
    updateStats();
    findCtrl.refresh();
  }

  function renderInlineSelectors(result) {
    const video = result.video || {};
    const pages = Array.isArray(video.pages) ? video.pages : [];
    if (pages.length > 1 && result.source !== 'local') {
      const frag = document.createDocumentFragment();
      for (const page of pages) {
        const opt = document.createElement('option');
        opt.value = String(page.page);
        opt.textContent = `P${page.page} ${page.part}`;
        opt.selected = result.page && page.page === result.page.page;
        frag.append(opt);
      }
      el.pageSwitchSelect.replaceChildren(frag);
      el.pageSwitchSelect.hidden = false;
    } else {
      el.pageSwitchSelect.hidden = true;
    }

    const subs = Array.isArray(result.availableSubtitles) ? result.availableSubtitles : [];
    if (subs.length > 1 && result.source === 'subtitle') {
      const frag = document.createDocumentFragment();
      for (const sub of subs) {
        const opt = document.createElement('option');
        opt.value = sub.id;
        opt.textContent = `字幕：${sub.lanDoc}`;
        opt.selected = result.subtitle && sub.id === result.subtitle.id;
        frag.append(opt);
      }
      el.subtitleSwitchSelect.replaceChildren(frag);
      el.subtitleSwitchSelect.hidden = false;
    } else {
      el.subtitleSwitchSelect.hidden = true;
    }
  }

  function showResult() {
    const result = state.result;
    const video = result.video || {};
    const isLocal = result.source === 'local';

    if (isLocal) {
      el.cover.hidden = true;
      el.localBadgeIcon.hidden = false;
      el.openVideoBtn.hidden = true;
    } else {
      el.localBadgeIcon.hidden = true;
      setSafeImage(el.cover, video.pic || '');
      el.openVideoBtn.hidden = !result.pageUrl;
    }

    renderPlatformBadge(result);
    el.videoTitle.textContent = video.title || '视频文稿';
    el.videoTitle.title = video.title || '';
    const durationDisplay = (result.page && result.page.durationText) || video.durationText || '';
    el.videoMeta.textContent = [
      video.owner && video.owner.name,
      durationDisplay,
      sourceLabel(result),
      result.page && result.page.part && video.pages && video.pages.length > 1 ? result.page.part : '',
    ]
      .filter(Boolean)
      .join(' · ');

    if (result.subtitleFallbackReason) {
      el.fallbackNote.textContent = result.subtitleFallbackReason;
      el.fallbackNote.hidden = false;
    } else {
      el.fallbackNote.hidden = true;
    }

    renderInlineSelectors(result);
    renderEditor();
    renderHistory();
    playerCtrl.load(result);
    syncAudioDownloadUi(result);
    setView('resultView');
  }

  /* ── 结果页全平台原声音频下载 ─────────────────── */

  let selectedAudioFormat = 'mp3';
  let audioDownloading = false;
  let audioDownloadMeta = { supported: false, hint: '', m4aTag: '更小更保真', m4aHint: '' };

  function describeAudioSource(result) {
    if (!result || typeof result !== 'object' || result.source === 'xhs-note') {
      return { supported: false, hint: '', m4aTag: '更小更保真', m4aHint: '' };
    }
    if (result.source === 'local') {
      return {
        supported: Boolean(result.localPath),
        hint: '来源：本地源音视频文件',
        m4aTag: 'AAC 高保真',
        m4aHint: '192 kbps AAC 编码，体积比 MP3 更小、音质更保真',
      };
    }
    const platform = result.platform || (result.source === 'douyin' || result.source === 'xiaohongshu' ? result.source : 'bilibili');
    if (platform === 'douyin') {
      return {
        supported: Boolean(result.pageUrl || (result.video && result.video.url)),
        hint: '来源：抖音原视频音轨（按需拉取提取）',
        m4aTag: 'AAC 高保真',
        m4aHint: '192 kbps AAC 编码，体积比 MP3 更小、音质更保真',
      };
    }
    if (platform === 'xiaohongshu') {
      return {
        supported: Boolean(result.pageUrl || (result.video && result.video.url)),
        hint: '来源：小红书原视频音轨（按需拉取提取）',
        m4aTag: 'AAC 高保真',
        m4aHint: '192 kbps AAC 编码，体积比 MP3 更小、音质更保真',
      };
    }
    const v = result.video || {};
    const cid = Number((result.page && result.page.cid) || (Array.isArray(v.pages) && v.pages[0] && v.pages[0].cid) || 0);
    return {
      supported: Boolean((v.bvid || Number(v.aid) > 0) && cid > 0),
      hint: '来源：B 站高音质音轨（192K / 132K 优先）',
      m4aTag: '优先无损直出',
      m4aHint: '完整下载时优先无损高速封装原音轨，零二次压缩损耗',
    };
  }

  function closeAudioDownloadPopover() {
    if (!el.audioDownloadPopover || el.audioDownloadPopover.hidden) return;
    el.audioDownloadPopover.hidden = true;
    if (el.audioDownloadBtn) el.audioDownloadBtn.setAttribute('aria-expanded', 'false');
  }

  function toggleAudioDownloadPopover() {
    if (!el.audioDownloadPopover || audioDownloading) return;
    const nextOpen = el.audioDownloadPopover.hidden;
    if (nextOpen) closeExtractOptions();
    el.audioDownloadPopover.hidden = !nextOpen;
    if (el.audioDownloadBtn) el.audioDownloadBtn.setAttribute('aria-expanded', String(nextOpen));
  }

  function selectAudioFormat(format) {
    selectedAudioFormat = format === 'm4a' ? 'm4a' : 'mp3';
    for (const btn of el.audioFormatButtons) {
      const active = btn.dataset.audioFormat === selectedAudioFormat;
      btn.classList.toggle('is-selected', active);
      btn.setAttribute('aria-checked', String(active));
    }
    if (el.audioFormatHint) {
      el.audioFormatHint.textContent =
        selectedAudioFormat === 'm4a'
          ? audioDownloadMeta.m4aHint || '192 kbps AAC 编码，体积更小、音质更保真'
          : '约 192 kbps，兼容微信、手机与所有剪辑软件';
    }
    if (el.audioStartDownloadLabel) {
      el.audioStartDownloadLabel.textContent = `保存 ${selectedAudioFormat.toUpperCase()} 音频`;
    }
  }

  function renderAudioPreviewNotice(notice) {
    if (!el.audioPreviewNotice || !el.audioPreviewNoticeText || !el.audioPreviewNoticeActions) return;
    if (!notice || !notice.text) {
      el.audioPreviewNotice.hidden = true;
      el.audioPreviewNoticeText.textContent = '';
      el.audioPreviewNoticeActions.replaceChildren();
      return;
    }
    el.audioPreviewNoticeText.textContent = notice.text;
    const frag = document.createDocumentFragment();
    for (const item of notice.actions || []) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `audio-preview-notice-btn${item.primary ? ' is-primary' : ''}`;
      btn.textContent = item.label;
      btn.addEventListener('click', item.run);
      frag.append(btn);
    }
    el.audioPreviewNoticeActions.replaceChildren(frag);
    el.audioPreviewNotice.hidden = false;
  }

  function buildStaticAudioAccessNotice(result) {
    if (!result || typeof result !== 'object') return null;
    const platform = result.platform || (result.source === 'douyin' || result.source === 'xiaohongshu' ? result.source : 'bilibili');
    if (platform !== 'bilibili') return null;
    const access = result.video && result.video.access && typeof result.video.access === 'object' ? result.video.access : null;
    if (!access || (!access.requiresCharge && !access.requiresPay)) return null;
    const kind = access.isUpowerExclusive ? 'UP 主充电专属' : '付费专属';
    const loggedIn = Boolean(state.user && state.user.isLogin);
    if (loggedIn) {
      return {
        text: `该视频为${kind}内容，下载时将使用当前已登录 B 站账号拉取音轨；若账号未开通权限，B 站仅下发试看片段。`,
        actions: [],
      };
    }
    return {
      text: `该视频为${kind}内容，未登录或未充电时 B 站仅下发前几分钟试看音频。`,
      actions: [{ label: '扫码登录 B 站', primary: true, run: openLogin }],
    };
  }

  function syncAudioDownloadUi(result) {
    audioDownloadMeta = describeAudioSource(result);
    const show = Boolean(audioDownloadMeta.supported);
    if (el.audioDownloadSep) el.audioDownloadSep.hidden = !show;
    if (el.audioDownloadWrap) el.audioDownloadWrap.hidden = !show;
    if (el.audioSourceHint) el.audioSourceHint.textContent = audioDownloadMeta.hint || '按需拉取原声并保存至本地';
    if (el.audioM4aTag) el.audioM4aTag.textContent = audioDownloadMeta.m4aTag || '更小更保真';
    renderAudioPreviewNotice(show ? buildStaticAudioAccessNotice(result) : null);
    if (el.audioSliceStart) el.audioSliceStart.value = '';
    if (el.audioSliceEnd) el.audioSliceEnd.value = '';
    selectAudioFormat(selectedAudioFormat);
    if (!audioDownloading) closeAudioDownloadPopover();
  }

  function setAudioDownloadingState(active, text = '准备中…', percent = 0) {
    audioDownloading = active;
    if (el.audioDownloadBtn) el.audioDownloadBtn.hidden = active;
    if (el.audioProgressPill) el.audioProgressPill.hidden = !active;
    if (el.audioProgressText && active) el.audioProgressText.textContent = text;
    if (el.audioProgressFill) el.audioProgressFill.style.width = active ? `${Math.max(0, Math.min(100, percent))}%` : '0%';
  }

  function handleAudioDownloadProgress(progress) {
    if (!audioDownloading || !progress) return;
    const pct = Number.isFinite(progress.percent) ? Math.max(0, Math.min(100, Math.round(progress.percent))) : 0;
    const fmt = String(progress.format || selectedAudioFormat || 'mp3').toUpperCase();
    let label = `处理中 ${pct}%`;
    if (progress.phase === 'resolve') label = '解析音轨…';
    else if (progress.phase === 'download') label = `下载音频 ${pct}%`;
    else if (progress.phase === 'convert') label = `转码 ${fmt} ${pct}%`;
    else if (progress.phase === 'done') label = '即将完成…';
    if (el.audioProgressText) el.audioProgressText.textContent = label;
    if (el.audioProgressFill) el.audioProgressFill.style.width = `${pct}%`;
  }

  async function startResultAudioDownload({ allowPreview = false } = {}) {
    if (audioDownloading || !state.result) return;
    const rawStart = el.audioSliceStart ? el.audioSliceStart.value.trim() : '';
    const rawEnd = el.audioSliceEnd ? el.audioSliceEnd.value.trim() : '';
    const startSec = rawStart ? parseTimeText(rawStart) : 0;
    const endSec = rawEnd ? parseTimeText(rawEnd) : 0;
    if (startSec === null || endSec === null) {
      toast('时间格式不对，请输入如 01:20 或 90（秒）', null, { isError: true });
      return;
    }
    if (endSec > 0 && endSec <= startSec) {
      toast('结束时间必须大于起始时间', null, { isError: true });
      return;
    }

    closeAudioDownloadPopover();
    hideToast();
    setAudioDownloadingState(true, '准备保存…', 4);
    try {
      const reply = await api.downloadResultAudio({
        historyId: state.historyId,
        format: selectedAudioFormat,
        startSec,
        endSec,
        allowPreview,
      });
      if (reply.ok) {
        renderAudioPreviewNotice(buildStaticAudioAccessNotice(state.result));
        const msg = reply.isPreview
          ? `试看片段音频已保存${reply.streamDurationSec > 0 ? `（约 ${formatSecBrief(reply.streamDurationSec)}）` : ''}：${reply.filePath}`
          : `原声音频已保存：${reply.filePath}`;
        toast(msg, { label: '在文件夹中显示', run: () => api.showInFolder(reply.filePath) });
      } else if (reply.canceled) {
        toast('已取消音频下载');
      } else if (reply.error && reply.error.code === 'PREVIEW_AUDIO_ONLY') {
        const info = reply.error.previewInfo || {};
        const actions = [{ label: '扫码登录 B 站', primary: true, run: openLogin }];
        if (!info.sliceOutOfRange) {
          const durTag = info.streamDurationSec > 0 ? `前 ${formatSecBrief(info.streamDurationSec)} ` : '';
          actions.push({
            label: `仅下载${durTag}试看音频`,
            primary: false,
            run: () => startResultAudioDownload({ allowPreview: true }),
          });
        }
        renderAudioPreviewNotice({ text: reply.error.message, actions });
        if (el.audioDownloadPopover) el.audioDownloadPopover.hidden = false;
        if (el.audioDownloadBtn) el.audioDownloadBtn.setAttribute('aria-expanded', 'true');
      } else {
        toast(reply.error ? reply.error.message : '音频下载失败', null, { isError: true });
      }
    } finally {
      setAudioDownloadingState(false);
    }
  }

  function flushDraftSave() {
    clearTimeout(editDebounceTimer);
    editDebounceTimer = 0;
    if (!state.historyId || !state.result) return;
    api.saveDraft({ id: state.historyId, buffers: state.buffers, dirty: state.dirty });
  }

  function scheduleDraftSave() {
    clearTimeout(editDebounceTimer);
    editDebounceTimer = setTimeout(() => {
      updateStats();
      flushDraftSave();
    }, 180);
  }

  async function exportAs(format) {
    const body = state.buffers[state.tab].trim();
    if (!body) {
      toast('文稿是空的，没有可以导出的内容');
      return;
    }
    hideToast();
    const reply = await api.saveExport({
      format,
      historyId: state.historyId,
      body,
      fontPoints: Number(el.fontSize.value),
      includeMeta: state.settings.includeMeta,
    });
    if (reply.ok) {
      toast(`已保存：${reply.filePath}`, { label: '在文件夹中显示', run: () => api.showInFolder(reply.filePath) });
    } else if (!reply.canceled) {
      toast(reply.error ? reply.error.message : '保存失败', null, { isError: true });
    }
  }

  /* ── 历史记录抽屉与首页最近记录 ───────────────── */

  function openHistory() {
    queueCtrl.close();
    el.drawerBackdrop.hidden = false;
    el.historyDrawer.hidden = false;
    renderHistory();
    el.historySearch.focus();
  }

  function closeHistory() {
    el.drawerBackdrop.hidden = true;
    el.historyDrawer.hidden = true;
  }

  async function openHistoryItem(id) {
    if (state.busy) {
      toast('当前正在提取文稿，请稍候');
      return;
    }
    flushDraftSave();
    const entry = await api.getHistory(id);
    if (!entry || !entry.result) {
      toast('这条历史记录已不存在');
      return;
    }
    closeHistory();
    if (entry.pageUrl) {
      el.input.value = entry.pageUrl;
      syncClearButton();
    }
    applyLoadedResult(entry.result, {
      historyId: entry.id,
      buffers: entry.buffers,
      dirty: entry.dirty,
      aiOutputs: entry.aiOutputs || null,
    });
  }

  function makeMiniPlatformBadge(platform) {
    const map = {
      bilibili: { text: 'B 站', cls: '' },
      douyin: { text: '抖音', cls: 'is-douyin' },
      xiaohongshu: { text: '小红书', cls: 'is-xiaohongshu' },
      local: { text: '本地', cls: 'is-local' },
    };
    const spec = map[platform] || map.bilibili;
    const span = document.createElement('span');
    span.className = `platform-badge is-mini${spec.cls ? ` ${spec.cls}` : ''}`;
    span.textContent = spec.text;
    return span;
  }

  function renderRecent() {
    const recent = state.history.slice(0, 3);
    el.recentSection.hidden = recent.length === 0;
    if (!recent.length) return;
    const frag = document.createDocumentFragment();
    for (const item of recent) {
      const card = document.createElement('button');
      card.type = 'button';
      card.className = 'recent-card';
      const head = document.createElement('div');
      head.className = 'recent-card-head';
      head.append(makeMiniPlatformBadge(item.platform));
      if (item.aiCount > 0) {
        const aiTag = document.createElement('span');
        aiTag.className = 'tag is-ai-tag';
        aiTag.textContent = 'AI';
        head.append(aiTag);
      }
      const title = document.createElement('div');
      title.className = 'recent-card-title';
      title.textContent = item.part ? `${item.title}（${item.part}）` : item.title;
      const meta = document.createElement('div');
      meta.className = 'recent-card-meta';
      meta.textContent = [item.ownerName, item.chars ? `${item.chars} 字` : '', formatRelativeTime(item.updatedAt)]
        .filter(Boolean)
        .join(' · ');
      card.append(head, title, meta);
      card.addEventListener('click', () => openHistoryItem(item.id));
      frag.append(card);
    }
    el.recentGrid.replaceChildren(frag);
  }

  function renderHistory() {
    const count = state.history.length;
    el.historyBadge.textContent = String(count);
    el.historyBadge.hidden = count === 0;
    el.clearHistoryBtn.disabled = count === 0;
    if (!el.emptyView.hidden) renderRecent();

    const keyword = el.historySearch.value.trim().toLowerCase();
    const list = keyword
      ? state.history.filter((item) => `${item.title} ${item.part} ${item.ownerName}`.toLowerCase().includes(keyword))
      : state.history;

    if (!list.length) {
      const empty = document.createElement('div');
      empty.className = 'history-empty';
      empty.textContent = count === 0 ? '还没有整理过的文稿' : '没有匹配的历史记录';
      el.historyList.replaceChildren(empty);
      return;
    }

    const frag = document.createDocumentFragment();
    for (const item of list) {
      const row = document.createElement('div');
      row.className = `history-item${item.id === state.historyId ? ' is-active' : ''}`;
      row.tabIndex = 0;
      row.setAttribute('role', 'button');

      const title = document.createElement('div');
      title.className = 'history-item-title';
      title.textContent = item.part ? `${item.title}（${item.part}）` : item.title;

      const meta = document.createElement('div');
      meta.className = 'history-item-meta';
      const parts = [item.ownerName, item.chars ? `${item.chars} 字` : '', formatRelativeTime(item.updatedAt)].filter(Boolean);
      meta.append(makeMiniPlatformBadge(item.platform), document.createTextNode(parts.join(' · ')));
      if (item.aiCount > 0) {
        const aiTag = document.createElement('span');
        aiTag.className = 'tag is-ai-tag';
        aiTag.textContent = `AI×${item.aiCount}`;
        meta.append(aiTag);
      }
      if (item.edited) {
        const tag = document.createElement('span');
        tag.className = 'tag';
        tag.textContent = '已修改';
        meta.append(tag);
      }

      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'btn btn-danger-ghost btn-small btn-icon history-delete';
      delBtn.title = '删除这条记录';
      delBtn.setAttribute('aria-label', '删除');
      const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
      svg.setAttribute('class', 'icon');
      const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
      use.setAttribute('href', '#i-trash');
      svg.append(use);
      delBtn.append(svg);
      delBtn.addEventListener('click', async (event) => {
        event.stopPropagation();
        const reply = await api.deleteHistory(item.id);
        if (reply.storage) state.storage = reply.storage;
      });

      row.addEventListener('click', () => openHistoryItem(item.id));
      row.addEventListener('keydown', (event) => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          openHistoryItem(item.id);
        }
      });
      row.append(title, meta, delBtn);
      frag.append(row);
    }
    el.historyList.replaceChildren(frag);
  }

  /* ── 登录与平台账号 ───────────────────────────── */

  function renderAccountCards() {
    const biliLogged = Boolean(state.user && state.user.isLogin);
    el.accBiliStatus.textContent = biliLogged ? `已登录：${state.user.uname}` : '未登录';
    el.accBiliStatus.classList.toggle('is-ok', biliLogged);
    el.accBiliLoginBtn.hidden = biliLogged;
    el.accBiliLogoutBtn.hidden = !biliLogged;

    const dy = state.platforms.douyin || {};
    const dyLogged = Boolean(dy.loggedIn);
    const dyPending = Boolean(platformLoginPending.douyin);
    el.accDouyinStatus.textContent =
      platformHintNote.douyin ||
      (dyLogged
        ? dy.nickname
          ? `已登录：${dy.nickname}`
          : '已保存抖音网页登录态'
        : '未登录（默认先尝试免登录分享页解析）');
    el.accDouyinStatus.classList.toggle('is-ok', dyLogged && !platformHintNote.douyin);
    el.accDouyinStatus.classList.toggle('is-busy', dyPending);
    el.accDouyinLoginBtn.textContent = dyPending ? '等待登录…' : dyLogged ? '重新登录' : '网页登录';
    el.accDouyinLoginBtn.disabled = dyPending;
    el.accDouyinLogoutBtn.hidden = !dyLogged || dyPending;

    const xhs = state.platforms.xiaohongshu || {};
    const xhsLogged = Boolean(xhs.loggedIn);
    const xhsPending = Boolean(platformLoginPending.xiaohongshu);
    el.accXhsStatus.textContent =
      platformHintNote.xiaohongshu ||
      (xhsLogged
        ? xhs.nickname
          ? `已登录：${xhs.nickname}`
          : '已保存小红书网页登录态'
        : '未登录（部分视频笔记需登录后提取）');
    el.accXhsStatus.classList.toggle('is-ok', xhsLogged && !platformHintNote.xiaohongshu);
    el.accXhsStatus.classList.toggle('is-busy', xhsPending);
    el.accXhsLoginBtn.textContent = xhsPending ? '等待登录…' : xhsLogged ? '重新登录' : '网页登录';
    el.accXhsLoginBtn.disabled = xhsPending;
    el.accXhsLogoutBtn.hidden = !xhsLogged || xhsPending;
    syncAccountsIndicator();
  }

  function syncAccountsIndicator() {
    if (!el.accountsBtn || !el.accountsDot) return;
    const active = [];
    if (state.user && state.user.isLogin) active.push(`B 站（${state.user.uname || '已登录'}）`);
    if (state.platforms.douyin && state.platforms.douyin.loggedIn) {
      active.push(state.platforms.douyin.nickname ? `抖音（${state.platforms.douyin.nickname}）` : '抖音');
    }
    if (state.platforms.xiaohongshu && state.platforms.xiaohongshu.loggedIn) {
      active.push(state.platforms.xiaohongshu.nickname ? `小红书（${state.platforms.xiaohongshu.nickname}）` : '小红书');
    }
    el.accountsDot.hidden = active.length === 0;
    el.accountsBtn.title = active.length
      ? `已登录：${active.join('、')} · 点击管理平台账号`
      : '平台账号管理（B 站 / 抖音 / 小红书）';
  }

  function renderUser(payload) {
    const user = payload && payload.user;
    state.user = user || null;
    renderAccountCards();
    syncAccountsIndicator();
    if (state.result) renderAudioPreviewNotice(buildStaticAudioAccessNotice(state.result));
  }

  function setLoginStatus(text, isError = false) {
    el.loginStatus.textContent = text;
    el.loginStatus.classList.toggle('is-error', isError);
  }

  function startCountdown() {
    clearInterval(countdownTimer);
    const tick = () => {
      const left = qrExpiresAt - Date.now();
      if (left <= 0) {
        el.loginCountdown.textContent = '';
        el.qrMask.hidden = false;
        clearInterval(countdownTimer);
        return;
      }
      el.loginCountdown.textContent = `二维码 ${Math.ceil(left / 1000)} 秒后过期`;
    };
    el.qrMask.hidden = true;
    tick();
    if (qrExpiresAt - Date.now() > 0) countdownTimer = setInterval(tick, 1000);
  }

  async function requestLogin() {
    clearInterval(countdownTimer);
    el.qrImage.removeAttribute('src');
    el.qrMask.hidden = true;
    el.loginCountdown.textContent = '';
    setLoginStatus('正在生成二维码…');
    await api.cancelLogin();
    const reply = await api.login();
    if (!reply.ok) setLoginStatus(reply.error ? reply.error.message : '无法开始登录', true);
  }

  function openLogin() {
    if (!el.loginDialog.open) el.loginDialog.showModal();
    requestLogin();
  }

  /* ── 设置弹窗（含 AI 配置与自定义模板） ──────── */

  function switchSettingsTab(tabName = 'general') {
    for (const btn of el.settingsTabs) btn.setAttribute('aria-selected', String(btn.dataset.stab === tabName));
    for (const pane of el.settingsPanes) pane.hidden = pane.dataset.spane !== tabName;
    if (tabName === 'accounts') {
      api
        .getPlatformStatus()
        .then((statuses) => {
          if (statuses) {
            state.platforms = statuses;
            renderAccountCards();
          }
        })
        .catch(() => {});
    }
  }

  function renderStorageSummary() {
    const s = state.storage || { modelsBytes: 0, historyBytes: 0, totalBytes: 0 };
    el.storageStatsText.textContent = `模型 ${formatBytes(s.modelsBytes)} · 历史记录 ${formatBytes(s.historyBytes)}（共 ${formatBytes(s.totalBytes)}）`;
  }

  function updateAiProtocolHint() {
    if (!el.aiProtocolHint) return;
    const raw = (el.aiBaseUrlInput.value || '').trim();
    if (!raw) {
      el.aiProtocolHint.textContent = '支持自动识别 OpenAI (/chat/completions) 与 Anthropic (/v1/messages) 协议';
      return;
    }
    try {
      const u = new URL(raw);
      const host = u.hostname.toLowerCase();
      const p = u.pathname.replace(/\/+$/, '').toLowerCase();
      const isAnthropic = host === 'api.anthropic.com' || /(?:^|\/)anthropic(?:\/|$)/.test(p) || p.endsWith('/messages');
      el.aiProtocolHint.textContent = isAnthropic
        ? '自动识别：Anthropic Messages 协议（将请求 /v1/messages，并实时展示思考进度）'
        : '自动识别：OpenAI 兼容协议（将请求 /chat/completions）';
    } catch {
      el.aiProtocolHint.textContent = '请输入有效的 https:// 接口地址（本机 Ollama 可用 http://127.0.0.1:11434/v1）';
    }
  }

  function renderAiSettings() {
    const cfg = state.settings.ai || {};
    const preset = cfg.preset || 'deepseek';
    el.aiPresetSelect.value = preset;
    el.aiBaseUrlInput.value = cfg.baseUrl || (state.aiPresets[preset] && state.aiPresets[preset].baseUrl) || '';
    el.aiModelInput.value = cfg.model || (state.aiPresets[preset] && state.aiPresets[preset].defaultModel) || '';
    if (el.aiSpeedModeSelect) el.aiSpeedModeSelect.value = cfg.speedMode || 'fast';
    if (el.aiConcurrencySelect) el.aiConcurrencySelect.value = String(cfg.concurrency || 3);
    el.aiApiKeyInput.value = '';
    el.aiKeyMaskedTag.textContent = cfg.hasApiKey ? `（已加密保存 ${cfg.apiKeyMasked}）` : '';
    el.aiClearKeyBtn.hidden = !cfg.hasApiKey;
    el.aiDetectOllamaBtn.hidden = preset !== 'ollama';
    el.aiOllamaModelsSelect.hidden = true;
    el.aiTestStatus.textContent = '';
    el.aiTestStatus.classList.remove('is-ok', 'is-err');
    updateAiProtocolHint();

    const custom = Array.isArray(cfg.customTemplates) ? cfg.customTemplates : [];
    const frag = document.createDocumentFragment();
    for (const tpl of custom) {
      const row = document.createElement('div');
      row.className = 'custom-tpl-item';
      const name = document.createElement('span');
      name.textContent = tpl.name;
      const del = document.createElement('button');
      del.type = 'button';
      del.className = 'link small';
      del.textContent = '删除';
      del.addEventListener('click', async () => {
        const nextList = custom.filter((t) => t.id !== tpl.id);
        const reply = await api.aiSaveConfig({ customTemplates: nextList });
        if (reply.ok) {
          state.settings = reply.settings;
          renderAiSettings();
          aiCtrl.renderTemplates();
        }
      });
      row.append(name, del);
      frag.append(row);
    }
    el.aiCustomTemplateList.replaceChildren(frag);
  }

  function renderSettings() {
    el.appVersion.textContent = state.version ? `v${state.version}` : '';
    el.themeSelect.value = state.settings.theme || 'system';
    el.whisperToggle.checked = Boolean(state.settings.whisperEnabled);
    el.languageSelect.value = state.settings.language || 'zh';
    el.langQuickSelect.value = state.settings.language || 'zh';
    el.hotwordsInput.value = state.settings.hotwords || '';
    el.mirrorSelect.value = state.settings.modelMirror || 'mirror';
    el.includeMetaToggle.checked = state.settings.includeMeta !== false;
    el.quickSaveToggle.checked = Boolean(state.settings.quickSave);
    el.exportDirText.textContent = state.settings.exportDir || '系统「下载」文件夹';
    el.exportDirText.title = state.settings.exportDir || '';
    renderStorageSummary();
    renderAccountCards();
    renderAiSettings();

    const { whisperReady, ffmpegReady, models } = state.speech;
    const missing = [whisperReady ? '' : '识别程序', ffmpegReady ? '' : '音频解码程序'].filter(Boolean);
    el.speechUnavailable.hidden = missing.length === 0;
    el.speechUnavailable.textContent = missing.length ? `语音识别需要的${missing.join('和')}不完整，请重新安装应用。` : '';

    const fragment = document.createDocumentFragment();
    for (const model of models) {
      const block = document.createElement('label');
      block.className = 'model';
      block.dataset.modelId = model.id;

      const head = document.createElement('div');
      head.className = 'model-head';
      const radio = document.createElement('input');
      radio.type = 'radio';
      radio.name = 'model';
      radio.value = model.id;
      radio.checked = model.id === state.settings.model;
      radio.addEventListener('change', async () => {
        state.settings = await api.setSettings({ model: model.id });
      });
      const name = document.createElement('span');
      name.className = 'model-name';
      name.textContent = `Whisper ${model.label}版`;
      head.append(radio, name);

      const desc = document.createElement('p');
      desc.className = 'model-desc';
      desc.textContent = `${model.hint}（约 ${Math.round(model.sizeBytes / 1048576)} MB）`;

      const foot = document.createElement('div');
      foot.className = 'model-foot';
      if (model.ready) {
        const badge = document.createElement('span');
        badge.className = 'badge';
        badge.textContent = '已下载';
        const delBtn = document.createElement('button');
        delBtn.type = 'button';
        delBtn.className = 'btn btn-danger-ghost btn-small';
        delBtn.textContent = '删除';
        delBtn.addEventListener('click', async (event) => {
          event.preventDefault();
          event.stopPropagation();
          if (!window.confirm(`确定删除 Whisper ${model.label}版 模型以释放约 ${Math.round(model.sizeBytes / 1048576)} MB 空间吗？`)) return;
          const reply = await api.deleteModel(model.id);
          if (reply.ok) {
            state.speech.models = reply.models;
            if (reply.storage) state.storage = reply.storage;
            renderSettings();
            toast('已删除模型');
          } else {
            toast(reply.error ? reply.error.message : '删除失败', null, { isError: true });
          }
        });
        foot.append(badge, delBtn);
      } else {
        const bar = document.createElement('div');
        bar.className = 'bar';
        const fill = document.createElement('div');
        fill.className = 'bar-fill';
        const p = model.progress;
        const pct = p && p.total ? Math.max(0, Math.min(100, (p.received / p.total) * 100)) : 0;
        fill.style.width = `${pct}%`;
        bar.append(fill);

        const pText = document.createElement('span');
        pText.className = 'model-progress-text';
        pText.textContent = model.downloading ? `${Math.round(pct)}%` : '';

        const actionBtn = document.createElement('button');
        actionBtn.type = 'button';
        actionBtn.className = 'btn btn-small';
        if (model.downloading) {
          actionBtn.textContent = '取消';
          actionBtn.addEventListener('click', (event) => {
            event.preventDefault();
            event.stopPropagation();
            api.cancelModelDownload(model.id);
          });
        } else {
          actionBtn.textContent = '现在下载';
          actionBtn.addEventListener('click', async (event) => {
            event.preventDefault();
            event.stopPropagation();
            model.downloading = true;
            renderSettings();
            const reply = await api.downloadModel(model.id);
            if (reply.models) state.speech.models = reply.models;
            if (reply.storage) state.storage = reply.storage;
            renderSettings();
            if (!reply.ok && (!reply.error || reply.error.code !== 'ABORTED')) {
              toast(reply.error ? reply.error.message : '下载失败', null, { isError: true });
            } else if (!reply.ok && reply.error && reply.error.code === 'ABORTED') {
              toast('已暂停模型下载（下次将断点续传）');
            }
          });
        }
        foot.append(bar, pText, actionBtn);
      }
      block.append(head, desc, foot);
      fragment.append(block);
    }
    el.modelList.replaceChildren(fragment);
  }

  async function openSettings(tabName = 'general') {
    const snap = await api.getState();
    state.settings = snap.settings;
    state.speech = snap.speech;
    state.storage = snap.storage || state.storage;
    state.platforms = snap.platforms || state.platforms;
    state.version = snap.version || state.version;
    renderSettings();
    switchSettingsTab(tabName);
    if (!el.settingsDialog.open) el.settingsDialog.showModal();
  }

  /* ── 事件绑定 ─────────────────────────────────── */

  el.brandHome.addEventListener('click', () => {
    if (state.busy) return;
    flushDraftSave();
    setView('emptyView');
    el.input.focus();
  });

  el.queueBtn.addEventListener('click', () => {
    closeHistory();
    queueCtrl.open();
  });
  el.historyBtn.addEventListener('click', openHistory);
  el.recentAllBtn.addEventListener('click', openHistory);
  el.closeHistoryBtn.addEventListener('click', closeHistory);
  el.drawerBackdrop.addEventListener('click', closeHistory);
  el.historySearch.addEventListener('input', renderHistory);
  el.clearHistoryBtn.addEventListener('click', async () => {
    if (!state.history.length) return;
    if (!window.confirm('确定清空全部历史记录吗？')) return;
    const reply = await api.clearHistory();
    if (reply.storage) state.storage = reply.storage;
    toast('已清空历史记录');
  });

  async function triggerPickLocal(multi = true) {
    if (state.busy) return;
    const reply = await api.pickLocalMedia(multi);
    if (!reply || !reply.ok) return;
    const files = Array.isArray(reply.filePaths) && reply.filePaths.length ? reply.filePaths : [reply.filePath];
    if (files.length >= 2) {
      const tasks = files.map((fp) => ({ kind: 'local', filePath: fp, language: state.settings.language, hotwords: state.settings.hotwords }));
      const enq = await api.queueEnqueue(tasks);
      if (enq.ok) {
        toast(`已将 ${enq.count} 个本地音视频加入批量队列`);
        queueCtrl.open();
      }
    } else if (files[0]) {
      openLocalMediaDialog(files[0]);
    }
  }
  el.localMediaBtn.addEventListener('click', () => triggerPickLocal(true));
  el.emptyPickLocalBtn.addEventListener('click', () => triggerPickLocal(true));
  el.queueAddFilesBtn.addEventListener('click', () => triggerPickLocal(true));

  function openBatchLinksDialog() {
    el.batchLinksInput.value = '';
    if (!el.batchLinksDialog.open) el.batchLinksDialog.showModal();
    el.batchLinksInput.focus();
  }
  el.batchLinksBtn.addEventListener('click', () => {
    closeExtractOptions();
    openBatchLinksDialog();
  });
  if (el.optMoreSettingsBtn) {
    el.optMoreSettingsBtn.addEventListener('click', () => {
      closeExtractOptions();
      openSettings('general');
    });
  }
  if (el.extractOptionsBtn) {
    el.extractOptionsBtn.addEventListener('click', (event) => {
      event.stopPropagation();
      toggleExtractOptions();
    });
  }
  if (el.extractOptionsPopover) {
    el.extractOptionsPopover.addEventListener('click', (event) => event.stopPropagation());
    document.addEventListener('click', () => {
      closeExtractOptions();
      closeAudioDownloadPopover();
    });
  }
  if (el.audioDownloadBtn) {
    el.audioDownloadBtn.addEventListener('click', (event) => {
      event.stopPropagation();
      toggleAudioDownloadPopover();
    });
  }
  if (el.audioDownloadPopover) {
    el.audioDownloadPopover.addEventListener('click', (event) => event.stopPropagation());
  }
  for (const btn of el.audioFormatButtons) {
    btn.addEventListener('click', () => selectAudioFormat(btn.dataset.audioFormat));
  }
  if (el.audioStartDownloadBtn) {
    el.audioStartDownloadBtn.addEventListener('click', () => startResultAudioDownload());
  }
  if (el.cancelAudioDownloadBtn) {
    el.cancelAudioDownloadBtn.addEventListener('click', () => api.cancelAudioExtract());
  }
  el.forceWhisper.addEventListener('change', syncExtractOptionsBadge);
  el.emptyBatchBtn.addEventListener('click', openBatchLinksDialog);
  for (const card of $$('.source-card[data-source-hint]')) {
    card.addEventListener('click', () => {
      const hint = card.dataset.sourceHint;
      const pasteKey = formatShortcut('⌘V');
      el.input.focus();
      el.input.select();
      if (hint === 'bilibili') {
        toast(`按 ${pasteKey} 粘贴 B 站视频链接、b23.tv 短链或 BV 号即可提取`);
      } else if (hint === 'douyin') {
        const logged = Boolean(state.platforms && state.platforms.douyin && state.platforms.douyin.loggedIn);
        toast(
          logged ? `按 ${pasteKey} 粘贴抖音分享口令或短链即可提取` : `按 ${pasteKey} 粘贴抖音分享口令即可提取（如遇验证可先登录抖音）`,
          logged ? null : { label: '管理账号', onClick: () => openSettings('accounts') },
        );
      } else if (hint === 'xiaohongshu') {
        const logged = Boolean(state.platforms && state.platforms.xiaohongshu && state.platforms.xiaohongshu.loggedIn);
        toast(
          logged ? `按 ${pasteKey} 粘贴小红书视频或图文分享链接即可提取` : `按 ${pasteKey} 粘贴小红书分享链接即可提取（建议先登录小红书账号）`,
          logged ? null : { label: '去登录', onClick: () => openSettings('accounts') },
        );
      }
    });
  }
  el.queueAddLinksBtn.addEventListener('click', openBatchLinksDialog);
  el.batchLinksSubmitBtn.addEventListener('click', async () => {
    const lines = el.batchLinksInput.value.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    if (!lines.length) {
      toast('请先粘贴至少一条视频链接');
      return;
    }
    el.batchLinksDialog.close();
    await enqueueMultiLinks(lines);
  });

  // 本地文件弹窗按钮
  el.localStartTranscribeBtn.addEventListener('click', () => {
    const range = readSliceRange();
    if (!range) return;
    el.localMediaDialog.close();
    startLocal(state.pendingLocalFile, range);
  });
  el.localAddQueueBtn.addEventListener('click', async () => {
    const range = readSliceRange();
    if (!range) return;
    el.localMediaDialog.close();
    const reply = await api.queueEnqueue([
      {
        kind: 'local',
        filePath: state.pendingLocalFile,
        language: state.settings.language,
        hotwords: state.settings.hotwords,
        ...range,
      },
    ]);
    if (reply.ok) {
      toast('已加入批量队列');
      queueCtrl.open();
    }
  });
  async function extractLocalDialogAudio(format) {
    const range = readSliceRange();
    if (!range) return;
    el.localMediaDialog.close();
    toast(`正在提取纯音频（${format.toUpperCase()}）…`);
    const reply = await api.extractAudio({ filePath: state.pendingLocalFile, format, ...range });
    if (reply.ok) {
      toast(`纯音频已保存：${reply.filePath}`, { label: '在文件夹中显示', run: () => api.showInFolder(reply.filePath) });
    } else if (!reply.canceled) {
      toast(reply.error ? reply.error.message : '音频提取失败', null, { isError: true });
    }
  }
  el.localExtractMp3Btn.addEventListener('click', () => extractLocalDialogAudio('mp3'));
  el.localExtractM4aBtn.addEventListener('click', () => extractLocalDialogAudio('m4a'));

  el.themeToggleBtn.addEventListener('click', toggleThemeQuick);
  darkMedia.addEventListener('change', () => {
    if (state.settings.theme === 'system') applyTheme();
  });

  el.form.addEventListener('submit', (event) => {
    event.preventDefault();
    const lines = el.input.value
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
    if (lines.length >= 2 && lines.some((l) => detectClipboardPlatform(l))) {
      el.batchLinksInput.value = lines.join('\n');
      el.batchLinksDialog.showModal();
      return;
    }
    start();
  });
  el.input.addEventListener('input', syncClearButton);
  el.input.addEventListener('paste', (event) => {
    const pasted = event.clipboardData ? event.clipboardData.getData('text') : '';
    const lines = pasted
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
    if (lines.length >= 2 && lines.filter((l) => detectClipboardPlatform(l)).length >= 2) {
      event.preventDefault();
      el.batchLinksInput.value = lines.join('\n');
      el.batchLinksDialog.showModal();
      toast(`检测到 ${lines.length} 条链接，已为您切换到批量导入`);
    }
  });
  el.clearInputBtn.addEventListener('click', () => {
    el.input.value = '';
    syncClearButton();
    el.input.focus();
  });

  el.langQuickSelect.addEventListener('change', async () => {
    state.settings = await api.setSettings({ language: el.langQuickSelect.value });
    el.languageSelect.value = state.settings.language;
    syncExtractOptionsBadge();
  });

  el.clipboardUseBtn.addEventListener('click', () => {
    if (!state.clipboardCandidate) return;
    el.input.value = state.clipboardCandidate;
    syncClearButton();
    hideClipboardBanner();
    start();
  });
  el.clipboardDismissBtn.addEventListener('click', () => {
    state.dismissedClipboard = state.clipboardCandidate;
    hideClipboardBanner();
  });

  el.cancelBtn.addEventListener('click', () => api.cancelJob());
  el.errorBackBtn.addEventListener('click', restorePrevious);
  el.retryBtn.addEventListener('click', () => {
    if (!state.lastRequest) return;
    if (state.lastRequest.kind === 'local') {
      startLocal(state.lastRequest.filePath, { startSec: state.lastRequest.startSec, endSec: state.lastRequest.endSec });
    } else {
      start(state.lastRequest.page);
    }
  });

  // 多 P 面板
  el.pageSearch.addEventListener('input', () => renderPageListItems(el.pageSearch.value));
  el.pagesSelectAllBtn.addEventListener('click', () => {
    for (const box of $$('#pageList input[type="checkbox"]')) box.checked = true;
    syncPagesSelectionUi();
  });
  el.pagesInvertBtn.addEventListener('click', () => {
    for (const box of $$('#pageList input[type="checkbox"]')) box.checked = !box.checked;
    syncPagesSelectionUi();
  });

  async function enqueueCheckedPages() {
    const checked = $$('#pageList input[type="checkbox"]:checked');
    if (!checked.length) return;
    const baseInput = state.pendingPagesInput || el.input.value.trim();
    const tasks = checked.map((box) => ({
      kind: 'url',
      input: baseInput,
      page: Number(box.value),
      label: `P${box.value} ${box.dataset.part || ''}`.trim(),
      forceWhisper: el.forceWhisper.checked,
      language: state.settings.language,
      hotwords: state.settings.hotwords,
    }));
    const reply = await api.queueEnqueue(tasks);
    if (reply.ok) {
      toast(`已将 ${reply.count} 个分 P 加入批量队列`);
      queueCtrl.open();
    }
  }
  el.extractPagesBatchBtn.addEventListener('click', enqueueCheckedPages);
  el.extractPageBtn.addEventListener('click', () => {
    const checked = $$('#pageList input[type="checkbox"]:checked');
    if (!checked.length) return;
    if (checked.length >= 2) enqueueCheckedPages();
    else start(Number(checked[0].value));
  });

  el.pageSwitchSelect.addEventListener('change', () => {
    const nextPage = Number(el.pageSwitchSelect.value);
    if (!nextPage || !state.result || !state.result.video) return;
    const baseUrl = state.result.video.url || el.input.value.trim();
    if (!baseUrl) return;
    el.input.value = baseUrl;
    syncClearButton();
    start(nextPage);
  });

  el.subtitleSwitchSelect.addEventListener('change', async () => {
    const subtitleId = el.subtitleSwitchSelect.value;
    if (!subtitleId) return;
    flushDraftSave();
    el.subtitleSwitchSelect.disabled = true;
    const reply = await api.switchSubtitle(subtitleId);
    el.subtitleSwitchSelect.disabled = false;
    if (reply.ok) {
      applyLoadedResult(reply.result, { historyId: reply.historyId });
      toast(`已切换至：${reply.result.subtitle.lanDoc}`);
    } else {
      toast(reply.error ? reply.error.message : '切换字幕失败', null, { isError: true });
      renderInlineSelectors(state.result);
    }
  });

  for (const tab of el.tabs) {
    tab.addEventListener('click', () => {
      if (state.tab === tab.dataset.tab) return;
      state.tab = tab.dataset.tab;
      renderEditor();
    });
  }

  el.editor.addEventListener('input', () => {
    state.buffers[state.tab] = readEditorText();
    markTabDirty(state.tab);
    scheduleDraftSave();
  });

  // 带时间戳视图下按住 Cmd/Ctrl 点击时间戳即可跳转原视频对应秒数或本地回听
  el.editor.addEventListener('click', (event) => {
    if (state.tab !== 'timestamped' || !(event.metaKey || event.ctrlKey)) return;
    const sel = window.getSelection();
    const anchor = sel && sel.anchorNode;
    if (!anchor) return;
    const full = el.editor.textContent;
    const range = document.caretRangeFromPoint ? document.caretRangeFromPoint(event.clientX, event.clientY) : null;
    let offset = 0;
    if (range && range.startContainer && range.startContainer.nodeType === Node.TEXT_NODE) {
      const walker = document.createTreeWalker(el.editor, NodeFilter.SHOW_TEXT);
      let node = walker.nextNode();
      while (node && node !== range.startContainer) {
        offset += node.nodeValue.length;
        node = walker.nextNode();
      }
      offset += range.startOffset;
    }
    const lineStart = full.lastIndexOf('\n', Math.max(0, offset - 1)) + 1;
    const lineEnd = full.indexOf('\n', offset);
    const line = full.slice(lineStart, lineEnd >= 0 ? lineEnd : full.length);
    const sec = playerCtrl.parseTimestampToken(line);
    if (sec !== null) {
      event.preventDefault();
      playerCtrl.jumpToTimestamp(state.result, sec);
    }
  });

  el.resetTextBtn.addEventListener('click', () => {
    if (!state.dirty[state.tab]) return;
    state.buffers[state.tab] = state.originals[state.tab];
    state.dirty[state.tab] = false;
    renderEditor();
    flushDraftSave();
    toast('已恢复原文');
  });

  el.aiOpenBtn.addEventListener('click', () => {
    if (aiCtrl.isOpen()) aiCtrl.close();
    else aiCtrl.open();
    syncAiSplitClass();
  });
  el.aiCloseBtn.addEventListener('click', syncAiSplitClass);

  el.findBtn.addEventListener('click', () => {
    if (findCtrl.isOpen()) findCtrl.close();
    else findCtrl.open();
  });
  if (el.focusModeBtn) el.focusModeBtn.addEventListener('click', toggleFocusMode);

  // 可拖拽调节左右分栏宽度（文稿区 ↔ AI 整理面板）
  if (el.splitResizer && el.workspaceSplit) {
    let draggingSplit = false;
    el.splitResizer.addEventListener('pointerdown', (event) => {
      draggingSplit = true;
      el.splitResizer.classList.add('is-dragging');
      document.body.classList.add('is-resizing');
      el.splitResizer.setPointerCapture(event.pointerId);
    });
    el.splitResizer.addEventListener('pointermove', (event) => {
      if (!draggingSplit) return;
      const rect = el.workspaceSplit.getBoundingClientRect();
      if (rect.width <= 0) return;
      const rightWidth = rect.right - event.clientX;
      const ratio = Math.max(0.3, Math.min(0.6, rightWidth / rect.width));
      state.settings.aiPanelRatio = ratio;
      applyAiPanelRatio(ratio);
    });
    const finishSplitDrag = () => {
      if (!draggingSplit) return;
      draggingSplit = false;
      el.splitResizer.classList.remove('is-dragging');
      document.body.classList.remove('is-resizing');
      api.setSettings({ aiPanelRatio: state.settings.aiPanelRatio });
    };
    el.splitResizer.addEventListener('pointerup', finishSplitDrag);
    el.splitResizer.addEventListener('pointercancel', finishSplitDrag);
    el.splitResizer.addEventListener('dblclick', () => {
      state.settings.aiPanelRatio = 0.44;
      applyAiPanelRatio(0.44);
      api.setSettings({ aiPanelRatio: 0.44 });
    });
  }

  el.copyBtn.addEventListener('click', async () => {
    const text = state.buffers[state.tab];
    if (!text.trim()) return;
    try {
      await navigator.clipboard.writeText(text);
      el.copyBtn.classList.add('is-copied');
      const use = el.copyBtn.querySelector('use');
      if (use) use.setAttribute('href', '#i-check');
      setTimeout(() => {
        el.copyBtn.classList.remove('is-copied');
        if (use) use.setAttribute('href', '#i-copy');
      }, 1500);
      toast(`已复制全文（${state.tab === 'smooth' ? '通顺文稿' : '带时间戳'}）`);
    } catch {
      toast('复制失败，请在文稿里全选后手动复制');
    }
  });

  for (const button of el.exportButtons) {
    button.addEventListener('click', () => exportAs(button.dataset.format));
  }

  el.fontSize.addEventListener('change', async () => {
    state.settings = await api.setSettings({ fontPoints: Number(el.fontSize.value) });
    applyFontSize();
  });

  el.openVideoBtn.addEventListener('click', () => {
    if (state.result && state.result.pageUrl) api.openExternal(state.result.pageUrl);
  });

  // 账号与设置弹窗事件
  if (el.accountsBtn) el.accountsBtn.addEventListener('click', () => openSettings('accounts'));
  el.refreshQrBtn.addEventListener('click', requestLogin);
  el.loginDialog.addEventListener('close', () => {
    clearInterval(countdownTimer);
    api.cancelLogin();
  });

  el.settingsBtn.addEventListener('click', () => openSettings('general'));
  for (const tab of el.settingsTabs) {
    tab.addEventListener('click', () => switchSettingsTab(tab.dataset.stab));
  }
  el.themeSelect.addEventListener('change', async () => {
    state.settings = await api.setSettings({ theme: el.themeSelect.value });
    applyTheme();
  });
  el.whisperToggle.addEventListener('change', async () => {
    state.settings = await api.setSettings({ whisperEnabled: el.whisperToggle.checked });
  });
  el.languageSelect.addEventListener('change', async () => {
    state.settings = await api.setSettings({ language: el.languageSelect.value });
    el.langQuickSelect.value = state.settings.language;
    syncExtractOptionsBadge();
  });
  el.hotwordsInput.addEventListener('input', () => {
    clearTimeout(hotwordsTimer);
    hotwordsTimer = setTimeout(async () => {
      state.settings = await api.setSettings({ hotwords: el.hotwordsInput.value });
    }, 350);
  });
  el.hotwordsInput.addEventListener('change', async () => {
    clearTimeout(hotwordsTimer);
    state.settings = await api.setSettings({ hotwords: el.hotwordsInput.value });
  });
  el.mirrorSelect.addEventListener('change', async () => {
    state.settings = await api.setSettings({ modelMirror: el.mirrorSelect.value });
  });
  el.includeMetaToggle.addEventListener('change', async () => {
    state.settings = await api.setSettings({ includeMeta: el.includeMetaToggle.checked });
  });
  el.quickSaveToggle.addEventListener('change', async () => {
    state.settings = await api.setSettings({ quickSave: el.quickSaveToggle.checked });
  });
  el.pickExportDirBtn.addEventListener('click', async () => {
    const reply = await api.pickExportDir();
    if (reply && reply.ok && reply.settings) {
      state.settings = reply.settings;
      el.exportDirText.textContent = state.settings.exportDir || '系统「下载」文件夹';
      el.exportDirText.title = state.settings.exportDir || '';
    }
  });
  el.openDataDirBtn.addEventListener('click', () => api.openDataDir());

  // 设置页账号管理
  el.accBiliLoginBtn.addEventListener('click', () => {
    el.settingsDialog.close();
    openLogin();
  });
  el.accBiliLogoutBtn.addEventListener('click', async () => {
    await api.logout();
    toast('已退出 B 站登录');
  });
  el.accDouyinLoginBtn.addEventListener('click', () => triggerPlatformLogin('douyin'));
  el.accDouyinLogoutBtn.addEventListener('click', async () => {
    platformHintNote.douyin = '';
    const reply = await api.platformLogout('douyin');
    if (reply && reply.platforms) state.platforms = reply.platforms;
    renderAccountCards();
    toast('已清除抖音登录态');
  });
  el.accXhsLoginBtn.addEventListener('click', () => triggerPlatformLogin('xiaohongshu'));
  el.accXhsLogoutBtn.addEventListener('click', async () => {
    platformHintNote.xiaohongshu = '';
    const reply = await api.platformLogout('xiaohongshu');
    if (reply && reply.platforms) state.platforms = reply.platforms;
    renderAccountCards();
    toast('已清除小红书登录态');
  });

  // 设置页 AI 配置
  el.aiPresetSelect.addEventListener('change', () => {
    const preset = state.aiPresets[el.aiPresetSelect.value];
    if (preset && preset.baseUrl) el.aiBaseUrlInput.value = preset.baseUrl;
    if (preset && preset.defaultModel) el.aiModelInput.value = preset.defaultModel;
    el.aiDetectOllamaBtn.hidden = el.aiPresetSelect.value !== 'ollama';
    el.aiOllamaModelsSelect.hidden = true;
    updateAiProtocolHint();
  });
  el.aiBaseUrlInput.addEventListener('input', updateAiProtocolHint);
  el.aiDetectOllamaBtn.addEventListener('click', async () => {
    el.aiTestStatus.textContent = '正在扫描本机 Ollama 模型…';
    const reply = await api.aiListOllama(el.aiBaseUrlInput.value || 'http://127.0.0.1:11434/v1');
    if (reply.ok && reply.models.length) {
      const frag = document.createDocumentFragment();
      for (const name of reply.models) {
        const opt = document.createElement('option');
        opt.value = name;
        opt.textContent = name;
        frag.append(opt);
      }
      el.aiOllamaModelsSelect.replaceChildren(frag);
      el.aiOllamaModelsSelect.hidden = false;
      el.aiModelInput.value = reply.models[0];
      el.aiTestStatus.textContent = `检测到 ${reply.models.length} 个本机模型`;
    } else {
      el.aiOllamaModelsSelect.hidden = true;
      el.aiTestStatus.textContent = (reply.error && reply.error.message) || '未检测到已下载的 Ollama 模型';
    }
  });
  el.aiOllamaModelsSelect.addEventListener('change', () => {
    el.aiModelInput.value = el.aiOllamaModelsSelect.value;
  });
  el.aiClearKeyBtn.addEventListener('click', async () => {
    const reply = await api.aiSaveConfig({ clearApiKey: true });
    if (reply.ok) {
      state.settings = reply.settings;
      renderAiSettings();
      toast('已清除 API Key');
    }
  });
  async function saveAiConfigFromForm() {
    const reply = await api.aiSaveConfig({
      enabled: true,
      preset: el.aiPresetSelect.value,
      baseUrl: el.aiBaseUrlInput.value,
      model: el.aiModelInput.value,
      speedMode: el.aiSpeedModeSelect ? el.aiSpeedModeSelect.value : 'fast',
      concurrency: el.aiConcurrencySelect ? Number(el.aiConcurrencySelect.value) : 3,
      apiKey: el.aiApiKeyInput.value,
    });
    if (reply.ok) {
      state.settings = reply.settings;
      renderAiSettings();
      aiCtrl.syncSpeedButton();
    }
    return reply;
  }

  async function testAiConfigFromForm() {
    el.aiTestStatus.textContent = '正在测试连接…';
    el.aiTestStatus.classList.remove('is-ok', 'is-err');
    el.aiTestBtn.disabled = true;
    if (el.aiSaveAndTestBtn) el.aiSaveAndTestBtn.disabled = true;
    const reply = await api.aiTest({
      baseUrl: el.aiBaseUrlInput.value,
      model: el.aiModelInput.value,
      speedMode: el.aiSpeedModeSelect ? el.aiSpeedModeSelect.value : 'fast',
      apiKey: el.aiApiKeyInput.value,
    });
    el.aiTestBtn.disabled = false;
    if (el.aiSaveAndTestBtn) el.aiSaveAndTestBtn.disabled = false;
    const protoLabel = reply.protocol === 'anthropic' ? 'Anthropic 协议' : 'OpenAI 协议';
    el.aiTestStatus.textContent = reply.ok
      ? `连接正常（${protoLabel} · 回复：${reply.preview}）`
      : (reply.error && reply.error.message) || '连接失败';
    el.aiTestStatus.classList.toggle('is-ok', Boolean(reply.ok));
    el.aiTestStatus.classList.toggle('is-err', !reply.ok);
    return reply;
  }

  if (el.aiSaveAndTestBtn) {
    el.aiSaveAndTestBtn.addEventListener('click', async () => {
      const saved = await saveAiConfigFromForm();
      if (!saved.ok) return;
      const tested = await testAiConfigFromForm();
      if (tested.ok) toast('AI 配置已保存且连接正常');
    });
  }
  el.aiSaveBtn.addEventListener('click', async () => {
    const reply = await saveAiConfigFromForm();
    if (reply.ok) {
      el.aiTestStatus.textContent = '配置已保存';
      el.aiTestStatus.classList.add('is-ok');
      toast('AI 配置已保存');
    }
  });
  el.aiTestBtn.addEventListener('click', testAiConfigFromForm);
  el.addCustomTplBtn.addEventListener('click', async () => {
    const name = el.newTplName.value.trim();
    const prompt = el.newTplPrompt.value.trim();
    if (!name || !prompt) {
      toast('请填写模板名称与提示词要求');
      return;
    }
    const prev = (state.settings.ai && state.settings.ai.customTemplates) || [];
    const nextList = [...prev, { id: `custom-${Date.now()}`, name, hint: '自定义模板', prompt, chunkable: false }];
    const reply = await api.aiSaveConfig({ customTemplates: nextList });
    if (reply.ok) {
      state.settings = reply.settings;
      el.newTplName.value = '';
      el.newTplPrompt.value = '';
      renderAiSettings();
      aiCtrl.renderTemplates();
      toast('已添加自定义模板');
    }
  });

  /* ── 拖放本地音视频文件（支持单文件弹窗 / 多文件批量队列） */

  const hasDraggedFiles = (event) =>
    Boolean(event.dataTransfer && Array.from(event.dataTransfer.types || []).includes('Files'));

  window.addEventListener('dragenter', (event) => {
    if (!hasDraggedFiles(event) || state.busy) return;
    event.preventDefault();
    dragDepth += 1;
    el.dropOverlay.hidden = false;
  });
  window.addEventListener('dragover', (event) => {
    if (!hasDraggedFiles(event) || state.busy) return;
    event.preventDefault();
  });
  window.addEventListener('dragleave', (event) => {
    if (!hasDraggedFiles(event)) return;
    dragDepth = Math.max(0, dragDepth - 1);
    if (dragDepth === 0) el.dropOverlay.hidden = true;
  });
  window.addEventListener('drop', async (event) => {
    dragDepth = 0;
    el.dropOverlay.hidden = true;
    if (!hasDraggedFiles(event) || state.busy) return;
    event.preventDefault();
    const files = Array.from((event.dataTransfer && event.dataTransfer.files) || []);
    const paths = files.map((f) => api.getPathForFile(f)).filter(Boolean);
    if (!paths.length) {
      toast('无法读取拖入文件的本地路径，请尝试点击顶部「本地文件」导入');
      return;
    }
    if (paths.length >= 2) {
      const tasks = paths.map((fp) => ({ kind: 'local', filePath: fp, language: state.settings.language, hotwords: state.settings.hotwords }));
      const reply = await api.queueEnqueue(tasks);
      if (reply.ok) {
        toast(`已将 ${reply.count} 个本地音视频加入批量队列`);
        queueCtrl.open();
      } else {
        toast(reply.error ? reply.error.message : '没有可支持的音视频文件', null, { isError: true });
      }
      return;
    }
    openLocalMediaDialog(paths[0]);
  });

  /* ── 快捷键与窗口事件 ─────────────────────────── */

  window.addEventListener('focus', checkClipboardHint);
  window.addEventListener('keydown', (event) => {
    const mod = event.metaKey || event.ctrlKey;
    if (mod && event.shiftKey && event.key.toLowerCase() === 'f' && !el.resultView.hidden) {
      event.preventDefault();
      toggleFocusMode();
    } else if (mod && !event.shiftKey && event.key.toLowerCase() === 'f' && !el.resultView.hidden) {
      event.preventDefault();
      findCtrl.open();
    } else if (event.key === 'Escape') {
      if (el.audioDownloadPopover && !el.audioDownloadPopover.hidden) closeAudioDownloadPopover();
      else if (el.extractOptionsPopover && !el.extractOptionsPopover.hidden) closeExtractOptions();
      else if (!el.historyDrawer.hidden) closeHistory();
      else if (queueCtrl.isOpen()) queueCtrl.close();
      else if (document.body.classList.contains('is-focus-mode')) toggleFocusMode();
    }
  });
  window.addEventListener('beforeunload', flushDraftSave);

  /* ── 主进程推送订阅 ───────────────────────────── */

  api.onProgress(handleProgress);
  api.onResult(handleResult);
  api.onUserChanged(renderUser);
  api.onPlatformChanged((statuses) => {
    state.platforms = statuses || state.platforms;
    renderAccountCards();
  });
  api.onQueueChanged((snap) => queueCtrl.update(snap));
  api.onMediaProgress((p) => handleAudioDownloadProgress(p));
  api.onAiChunk((ev) => aiCtrl.handleChunk(ev));
  api.onHistoryChanged((list) => {
    state.history = Array.isArray(list) ? list : [];
    renderHistory();
  });
  api.onAuthQr((qr) => {
    if (typeof qr.imageDataUrl === 'string' && qr.imageDataUrl.startsWith('data:image/png;base64,')) el.qrImage.src = qr.imageDataUrl;
    qrExpiresAt = Number(qr.expiresAt) || 0;
    startCountdown();
  });
  api.onAuthStatus((status) => {
    if (!status) return;
    const isError = status.state === 'error';
    setLoginStatus(status.message || '', isError);
    if (status.state === 'expired') el.qrMask.hidden = false;
    if (status.state === 'success') setTimeout(() => el.loginDialog.close(), 700);
  });
  api.onModelProgress((progress) => {
    if (!progress || !progress.modelId) return;
    const model = state.speech.models.find((m) => m.id === progress.modelId);
    if (model) {
      if (progress.state === 'done') {
        model.ready = true;
        model.downloading = false;
        model.progress = null;
        if (el.settingsDialog.open) renderSettings();
        return;
      }
      if (progress.state === 'canceled' || progress.state === 'error') {
        model.downloading = false;
        model.progress = null;
        if (el.settingsDialog.open) renderSettings();
        return;
      }
      model.downloading = true;
      model.progress = progress;
    }
    if (!progress.total) return;
    const pct = Math.max(0, Math.min(100, (progress.received / progress.total) * 100));
    const card = el.modelList.querySelector(`[data-model-id="${progress.modelId}"]`);
    if (!card) return;
    const fill = card.querySelector('.bar-fill');
    if (fill) fill.style.width = `${pct}%`;
    const pText = card.querySelector('.model-progress-text');
    if (pText) {
      const speed = progress.bytesPerSec > 0 ? ` · ${formatBytes(progress.bytesPerSec)}/s` : '';
      pText.textContent = `${Math.round(pct)}%${speed}`;
    }
  });
  api.onMenuCommand((command) => {
    if (command === 'settings') openSettings('general');
    else if (command === 'history') openHistory();
    else if (command === 'queue') {
      closeHistory();
      queueCtrl.open();
    } else if (command === 'ai' && !el.resultView.hidden) {
      if (aiCtrl.isOpen()) aiCtrl.close();
      else aiCtrl.open();
      syncAiSplitClass();
    } else if (command === 'find' && !el.resultView.hidden) findCtrl.open();
    else if (command === 'focusMode' && !el.resultView.hidden) toggleFocusMode();
    else if (command === 'focusInput') {
      el.input.focus();
      el.input.select();
    } else if (command === 'pickLocal') triggerPickLocal(true);
    else if (command === 'toggleTheme') toggleThemeQuick();
  });

  function surfaceError(where, err) {
    const message = err && err.message ? err.message : String(err);
    console.error(where, err);
    if (state.busy) return;
    if (state.result && !el.resultView.hidden) {
      toast(`界面异常（${where}）：${message}`, null, { isError: true });
      return;
    }
    el.errorMessage.textContent = `界面出了点问题（${where}）：${message}`;
    el.retryBtn.hidden = true;
    el.errorActionBtn.hidden = true;
    if (el.errorSecondaryBtn) el.errorSecondaryBtn.hidden = true;
    el.errorBackBtn.hidden = !state.result;
    setView('errorView');
  }
  window.addEventListener('error', (event) => surfaceError('脚本错误', event.error || event.message));
  window.addEventListener('unhandledrejection', (event) => surfaceError('未处理的异常', event.reason));

  localizeShortcuts();

  async function init() {
    const snapshot = await api.getState();
    state.version = snapshot.version || '';
    state.settings = { ...state.settings, ...(snapshot.settings || {}) };
    state.speech = snapshot.speech;
    state.storage = snapshot.storage || state.storage;
    state.platforms = snapshot.platforms || state.platforms;
    state.aiPresets = snapshot.aiPresets || {};
    state.aiTemplates = snapshot.aiTemplates || [];
    state.history = Array.isArray(snapshot.history) ? snapshot.history : [];
    applyTheme();
    applyFontSize();
    el.fontSize.value = String(state.settings.fontPoints);
    el.whisperToggle.checked = Boolean(state.settings.whisperEnabled);
    el.langQuickSelect.value = state.settings.language || 'zh';
    syncExtractOptionsBadge();
    renderUser({ user: snapshot.user, userKnown: snapshot.userKnown });
    renderHistory();
    queueCtrl.update(snapshot.queue);
    aiCtrl.renderTemplates();

    if (snapshot.busy && snapshot.jobState) {
      state.steps = new Map((snapshot.jobState.steps || []).map((s) => [s.phase, { state: s.state }]));
      renderSteps();
      setBusy(true);
      setView('statusView');
      startTimer(snapshot.jobState.startedAt || Date.now());
      if (snapshot.jobState.lastEvent) handleProgress(snapshot.jobState.lastEvent);
    } else if (snapshot.lastHistoryId) {
      const entry = await api.getHistory(snapshot.lastHistoryId);
      if (entry && entry.result) {
        applyLoadedResult(entry.result, { historyId: entry.id, buffers: entry.buffers, dirty: entry.dirty, aiOutputs: entry.aiOutputs || null });
      } else {
        setView('emptyView');
      }
    } else {
      setView('emptyView');
      el.input.focus();
    }
  }

  init().catch((err) => {
    el.errorMessage.textContent = `界面启动失败：${err && err.message ? err.message : err}`;
    el.retryBtn.hidden = true;
    el.errorActionBtn.hidden = true;
    if (el.errorSecondaryBtn) el.errorSecondaryBtn.hidden = true;
    setView('errorView');
  });
})();
