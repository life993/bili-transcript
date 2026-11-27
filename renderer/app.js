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
  const SAFE_IMAGE_HOSTS = [
    'hdslb.com',
    'bilibili.com',
    'douyinpic.com',
    'bytecdn.cn',
    'byteimg.com',
    'pstatp.com',
    'xhscdn.com',
    'xhscdn.net',
    'yximgs.com',
    'kwimgs.com',
    'kwaicdn.com',
    'gifshow.com',
    'finder.video.qq.com',
    'mmbiz.qpic.cn',
    'wx.qlogo.cn',
  ];
  const BILI_LINK_RE =
    /(?:bilibili\.com\/(?:video|list|medialist|watchlater)\/|space\.bilibili\.com\/\d+\/(?:lists|favlist)|b23\.tv\/[A-Za-z0-9]+|bili2233\.cn\/[A-Za-z0-9]+|(?<![0-9A-Za-z])BV[0-9A-Za-z]{10}(?![0-9A-Za-z]))/i;
  const DOUYIN_LINK_RE = /(?:v\.douyin\.com\/|(?:www\.|m\.)?(?:douyin|iesdouyin)\.com\/)/i;
  const XHS_LINK_RE = /(?:xhslink\.(?:com|cn)\/|(?:www\.)?xiaohongshu\.com\/)/i;
  const KS_LINK_RE = /(?:(?:v|c)\.kuaishou\.com\/|(?:www\.|m\.|live\.)?(?:kuaishou|chenzhongtech)\.com\/)/i;
  const WX_LINK_RE = /(?:mp\.weixin\.qq\.com\/s|channels\.weixin\.qq\.com\/|weixin\.qq\.com\/sph\/)/i;
  const darkMedia = window.matchMedia('(prefers-color-scheme: dark)');

  const state = {
    version: '',
    user: null,
    platforms: {
      douyin: { platform: 'douyin', label: '抖音', loggedIn: false },
      xiaohongshu: { platform: 'xiaohongshu', label: '小红书', loggedIn: false },
      kuaishou: { platform: 'kuaishou', label: '快手', loggedIn: false },
      weixin: { platform: 'weixin', label: '视频号创作者助手', loggedIn: false },
    },
    aiPresets: {},
    aiTemplates: [],
    ttsModels: [],
    settings: {
      whisperEnabled: true,
      model: null,
      language: 'zh',
      hotwords: '',
      fontPoints: 14,
      theme: 'system',
      modelMirror: 'mirror',
      exportDir: '',
      knowledgeVaultDir: '',
      quickSave: false,
      includeMeta: true,
      aiPanelRatio: 0.44,
      ai: {
        enabled: false,
        preset: 'deepseek',
        baseUrl: '',
        model: '',
        speedMode: 'fast',
        concurrency: 3,
        hasApiKey: false,
        apiKeyMasked: '',
        builtinOverrides: {},
        hiddenBuiltinIds: [],
        customTemplates: [],
      },
      tts: {
        provider: 'fish',
        baseUrl: 'https://api.fish.audio',
        model: 's2.1-pro',
        hasApiKey: false,
        apiKeyMasked: '',
        defaultVoiceId: '',
        speed: 1.0,
        paragraphPauseSec: 0.4,
        format: 'mp3',
        voices: [],
        bgmEnabled: false,
        defaultBgmId: '',
        bgmVolume: 0.18,
        bgmDucking: true,
        bgmLoop: true,
        bgmFadeInSec: 1.5,
        bgmFadeOutSec: 2.5,
        bgmIntroSec: 0.5,
        bgmOutroSec: 2.0,
        bgmLibrary: [],
      },
      update: {
        repo: 'life993/bili-transcript-releases',
        hasToken: false,
        tokenMasked: '',
      },
    },
    update: null,
    queueRunning: false,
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
    pendingCollection: null,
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
    pagesHeading: $('#pagesHeading'),
    pagesSubhead: $('#pagesSubhead'),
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
    resultTagsRow: $('#resultTagsRow'),
    resultTagsList: $('#resultTagsList'),
    addTagBtn: $('#addTagBtn'),
    tagInput: $('#tagInput'),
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
    mediaDownloadBtnLabel: $('#mediaDownloadBtnLabel'),
    audioDownloadPopover: $('#audioDownloadPopover'),
    mediaDownloadTabs: $('#mediaDownloadTabs'),
    mediaTabButtons: $$('[data-media-tab]'),
    mediaPanes: $$('[data-media-pane]'),
    videoWatermarkText: $('#videoWatermarkText'),
    videoRefreshStreamsBtn: $('#videoRefreshStreamsBtn'),
    videoQualitySelect: $('#videoQualitySelect'),
    videoQualityHint: $('#videoQualityHint'),
    videoSliceStart: $('#videoSliceStart'),
    videoSliceEnd: $('#videoSliceEnd'),
    videoEmbedSubRow: $('#videoEmbedSubRow'),
    videoEmbedSub: $('#videoEmbedSub'),
    videoWatermarkAdvanced: $('#videoWatermarkAdvanced'),
    videoWatermarkMode: $('#videoWatermarkMode'),
    videoStartDownloadBtn: $('#videoStartDownloadBtn'),
    videoStartDownloadLabel: $('#videoStartDownloadLabel'),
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
    bundlePaneTitle: $('#bundlePaneTitle'),
    bundlePaneHint: $('#bundlePaneHint'),
    bundleOptVideo: $('#bundleOptVideo'),
    bundleOptAudio: $('#bundleOptAudio'),
    bundleOptCover: $('#bundleOptCover'),
    bundleOptSrt: $('#bundleOptSrt'),
    bundleOptMd: $('#bundleOptMd'),
    bundleOptDocx: $('#bundleOptDocx'),
    bundleOptKeyframes: $('#bundleOptKeyframes'),
    bundleIncVideo: $('#bundleIncVideo'),
    bundleIncAudio: $('#bundleIncAudio'),
    bundleIncCover: $('#bundleIncCover'),
    bundleCoverLabel: $('#bundleCoverLabel'),
    bundleIncSrt: $('#bundleIncSrt'),
    bundleIncMd: $('#bundleIncMd'),
    bundleIncDocx: $('#bundleIncDocx'),
    bundleIncKeyframes: $('#bundleIncKeyframes'),
    imagesOnlyDownloadBtn: $('#imagesOnlyDownloadBtn'),
    imagesOnlyBtnLabel: $('#imagesOnlyBtnLabel'),
    bundleStartDownloadBtn: $('#bundleStartDownloadBtn'),
    syncVaultBtn: $('#syncVaultBtn'),
    updateDot: $('#updateDot'),
    updateAvailableBtn: $('#updateAvailableBtn'),
    audioProgressPill: $('#audioProgressPill'),
    audioProgressFill: $('#audioProgressFill'),
    audioProgressText: $('#audioProgressText'),
    cancelAudioDownloadBtn: $('#cancelAudioDownloadBtn'),
    quickDownloadMenuBtn: $('#quickDownloadMenuBtn'),
    quickDownloadMenu: $('#quickDownloadMenu'),
    quickMenuItems: $$('[data-quick-action]'),
    quickDownloadDialog: $('#quickDownloadDialog'),
    quickDlHeading: $('#quickDlHeading'),
    quickDlPlatformBadge: $('#quickDlPlatformBadge'),
    quickDlLoading: $('#quickDlLoading'),
    quickDlError: $('#quickDlError'),
    quickDlErrorText: $('#quickDlErrorText'),
    quickDlErrorActions: $('#quickDlErrorActions'),
    quickDlBody: $('#quickDlBody'),
    quickDlCover: $('#quickDlCover'),
    quickDlTitle: $('#quickDlTitle'),
    quickDlMeta: $('#quickDlMeta'),
    quickDlWmText: $('#quickDlWmText'),
    quickDlVideoOptions: $('#quickDlVideoOptions'),
    quickDlQualitySelect: $('#quickDlQualitySelect'),
    quickDlSliceStart: $('#quickDlSliceStart'),
    quickDlSliceEnd: $('#quickDlSliceEnd'),
    quickDlAudioOptions: $('#quickDlAudioOptions'),
    quickDlAudioFmtButtons: $$('[data-quick-audio-fmt]'),
    quickDlM4aTag: $('#quickDlM4aTag'),
    quickDlImagesOptions: $('#quickDlImagesOptions'),
    quickDlImagesHint: $('#quickDlImagesHint'),
    quickDlProgressWrap: $('#quickDlProgressWrap'),
    quickDlProgressFill: $('#quickDlProgressFill'),
    quickDlProgressText: $('#quickDlProgressText'),
    quickDlCancelTaskBtn: $('#quickDlCancelTaskBtn'),
    quickDlToTranscriptBtn: $('#quickDlToTranscriptBtn'),
    quickDlStartBtn: $('#quickDlStartBtn'),
    quickDlStartLabel: $('#quickDlStartLabel'),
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
    knowledgeVaultText: $('#knowledgeVaultText'),
    pickKnowledgeVaultBtn: $('#pickKnowledgeVaultBtn'),
    storageStatsText: $('#storageStatsText'),
    openDataDirBtn: $('#openDataDirBtn'),
    headerCheckUpdateBtn: $('#headerCheckUpdateBtn'),
    settingsUpdateStatusText: $('#settingsUpdateStatusText'),
    settingsCheckUpdateBtn: $('#settingsCheckUpdateBtn'),
    updateTokenAdvanced: $('#updateTokenAdvanced'),
    updateTokenInput: $('#updateTokenInput'),
    updateTokenMaskedTag: $('#updateTokenMaskedTag'),
    updateSaveTokenBtn: $('#updateSaveTokenBtn'),
    updateClearTokenBtn: $('#updateClearTokenBtn'),
    updateDialog: $('#updateDialog'),
    updateDialogTitle: $('#updateDialogTitle'),
    updateVersionCompare: $('#updateVersionCompare'),
    updatePublishedAt: $('#updatePublishedAt'),
    updateOpenReleaseBtn: $('#updateOpenReleaseBtn'),
    updateReleaseNotes: $('#updateReleaseNotes'),
    updateProgressWrap: $('#updateProgressWrap'),
    updateProgressFill: $('#updateProgressFill'),
    updateProgressText: $('#updateProgressText'),
    updateProgressMeta: $('#updateProgressMeta'),
    updateAlertBox: $('#updateAlertBox'),
    updateAlertText: $('#updateAlertText'),
    updateOpenSettingsBtn: $('#updateOpenSettingsBtn'),
    updateCancelDlBtn: $('#updateCancelDlBtn'),
    updateSecondaryBtn: $('#updateSecondaryBtn'),
    updatePrimaryBtn: $('#updatePrimaryBtn'),
    accBiliStatus: $('#accBiliStatus'),
    accBiliLoginBtn: $('#accBiliLoginBtn'),
    accBiliLogoutBtn: $('#accBiliLogoutBtn'),
    accDouyinStatus: $('#accDouyinStatus'),
    accDouyinLoginBtn: $('#accDouyinLoginBtn'),
    accDouyinLogoutBtn: $('#accDouyinLogoutBtn'),
    accXhsStatus: $('#accXhsStatus'),
    accXhsLoginBtn: $('#accXhsLoginBtn'),
    accXhsLogoutBtn: $('#accXhsLogoutBtn'),
    accKsStatus: $('#accKsStatus'),
    accKsLoginBtn: $('#accKsLoginBtn'),
    accKsLogoutBtn: $('#accKsLogoutBtn'),
    accWxStatus: $('#accWxStatus'),
    accWxLoginBtn: $('#accWxLoginBtn'),
    accWxLogoutBtn: $('#accWxLogoutBtn'),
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
    resetBuiltinTplBtn: $('#resetBuiltinTplBtn'),
    tplFormModeHint: $('#tplFormModeHint'),
    newTplName: $('#newTplName'),
    newTplHint: $('#newTplHint'),
    newTplPrompt: $('#newTplPrompt'),
    addCustomTplBtn: $('#addCustomTplBtn'),
    cancelEditTplBtn: $('#cancelEditTplBtn'),
    ttsOpenBtn: $('#ttsOpenBtn'),
    aiTtsBtn: $('#aiTtsBtn'),
    ttsDialog: $('#ttsDialog'),
    ttsOpenSettingsBtn: $('#ttsOpenSettingsBtn'),
    ttsSourceButtons: $$('[data-tts-source]'),
    ttsCleanToggle: $('#ttsCleanToggle'),
    ttsStatsText: $('#ttsStatsText'),
    ttsResetTextBtn: $('#ttsResetTextBtn'),
    ttsTextInput: $('#ttsTextInput'),
    ttsVoiceSelect: $('#ttsVoiceSelect'),
    ttsFormatSelect: $('#ttsFormatSelect'),
    ttsSpeedRange: $('#ttsSpeedRange'),
    ttsSpeedVal: $('#ttsSpeedVal'),
    ttsPauseSelect: $('#ttsPauseSelect'),
    ttsErrorNotice: $('#ttsErrorNotice'),
    ttsErrorText: $('#ttsErrorText'),
    ttsErrorActions: $('#ttsErrorActions'),
    ttsProgressWrap: $('#ttsProgressWrap'),
    ttsProgressText: $('#ttsProgressText'),
    ttsProgressFill: $('#ttsProgressFill'),
    ttsCancelBtn: $('#ttsCancelBtn'),
    ttsAudioWrap: $('#ttsAudioWrap'),
    ttsAudioLabel: $('#ttsAudioLabel'),
    ttsAudioMeta: $('#ttsAudioMeta'),
    ttsAudioPlayer: $('#ttsAudioPlayer'),
    ttsPreviewBtn: $('#ttsPreviewBtn'),
    ttsSaveAudioBtn: $('#ttsSaveAudioBtn'),
    ttsGenerateBtn: $('#ttsGenerateBtn'),
    ttsBaseUrlInput: $('#ttsBaseUrlInput'),
    ttsApiKeyInput: $('#ttsApiKeyInput'),
    ttsKeyMaskedTag: $('#ttsKeyMaskedTag'),
    ttsClearKeyBtn: $('#ttsClearKeyBtn'),
    ttsModelSelect: $('#ttsModelSelect'),
    ttsCustomModelInput: $('#ttsCustomModelInput'),
    ttsDefaultFormatSelect: $('#ttsDefaultFormatSelect'),
    ttsDefaultSpeedSelect: $('#ttsDefaultSpeedSelect'),
    ttsDefaultPauseSelect: $('#ttsDefaultPauseSelect'),
    ttsSaveAndTestBtn: $('#ttsSaveAndTestBtn'),
    ttsSaveBtn: $('#ttsSaveBtn'),
    ttsTestBtn: $('#ttsTestBtn'),
    ttsTestStatus: $('#ttsTestStatus'),
    ttsImportModelsBtn: $('#ttsImportModelsBtn'),
    ttsImportPanel: $('#ttsImportPanel'),
    ttsImportSearchInput: $('#ttsImportSearchInput'),
    ttsImportFetchBtn: $('#ttsImportFetchBtn'),
    ttsImportCloseBtn: $('#ttsImportCloseBtn'),
    ttsImportStatus: $('#ttsImportStatus'),
    ttsImportList: $('#ttsImportList'),
    ttsVoiceList: $('#ttsVoiceList'),
    ttsVoicePreviewWrap: $('#ttsVoicePreviewWrap'),
    ttsVoicePreviewLabel: $('#ttsVoicePreviewLabel'),
    ttsVoicePreviewCloseBtn: $('#ttsVoicePreviewCloseBtn'),
    ttsVoicePreviewAudio: $('#ttsVoicePreviewAudio'),
    ttsVoiceFormHint: $('#ttsVoiceFormHint'),
    ttsVoiceNameInput: $('#ttsVoiceNameInput'),
    ttsVoiceRefInput: $('#ttsVoiceRefInput'),
    ttsVoiceNoteInput: $('#ttsVoiceNoteInput'),
    ttsVoiceSpeedInput: $('#ttsVoiceSpeedInput'),
    ttsSaveVoiceBtn: $('#ttsSaveVoiceBtn'),
    ttsCancelVoiceEditBtn: $('#ttsCancelVoiceEditBtn'),
    ttsImportBgmBtn: $('#ttsImportBgmBtn'),
    ttsBgmList: $('#ttsBgmList'),
    ttsBgmToggle: $('#ttsBgmToggle'),
    ttsBgmBody: $('#ttsBgmBody'),
    ttsBgmSelect: $('#ttsBgmSelect'),
    ttsBgmQuickImportBtn: $('#ttsBgmQuickImportBtn'),
    ttsBgmPreviewTrackBtn: $('#ttsBgmPreviewTrackBtn'),
    ttsBgmVolumeRange: $('#ttsBgmVolumeRange'),
    ttsBgmVolumeVal: $('#ttsBgmVolumeVal'),
    ttsBgmDuckingToggle: $('#ttsBgmDuckingToggle'),
    ttsBgmIntroSelect: $('#ttsBgmIntroSelect'),
    ttsBgmOutroSelect: $('#ttsBgmOutroSelect'),
    ttsBgmFadeInSelect: $('#ttsBgmFadeInSelect'),
    ttsBgmFadeOutSelect: $('#ttsBgmFadeOutSelect'),
    ttsBgmLoopToggle: $('#ttsBgmLoopToggle'),
    ttsRemixBtn: $('#ttsRemixBtn'),
    toast: $('#toast'),
  };

  let editingAiTpl = null; // { id, isBuiltin } | null
  let editingVoiceId = '';
  let renamingBgmId = '';
  let ttsDialogState = {
    source: 'editor',
    selectionText: '',
    running: false,
    lastFull: null,
    mixDirty: false,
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
    if (KS_LINK_RE.test(text)) return '快手';
    if (WX_LINK_RE.test(text)) return '微信';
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
      } else if (plat === '快手') {
        text = '快手';
        cls = 'is-kuaishou';
      } else if (plat === '微信') {
        text = '微信';
        cls = 'is-weixin';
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
    ttsBtn: el.aiTtsBtn,
    closeBtn: el.aiCloseBtn,
    configTipBtn: el.aiConfigTipBtn,
    api,
    getAiSettings: () => state.settings.ai,
    getBuiltinTemplates: () => state.aiTemplates,
    getSourceText: (tpl) => {
      if (tpl && tpl.id === 'bilingual-srt' && state.result && state.result.transcript && state.result.transcript.srt) {
        return state.result.transcript.srt;
      }
      return state.buffers[state.tab];
    },
    getCurrentTitle: () => (state.result && state.result.video && state.result.video.title) || '视频文稿',
    getCurrentHistoryId: () => state.historyId,
    onApplyToEditor: (nextText) => {
      state.buffers[state.tab] = nextText;
      el.editor.textContent = nextText;
      markTabDirty(state.tab);
      updateStats();
      flushDraftSave();
    },
    onSendToTts: () => openTtsDialog('ai'),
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
    else if (code === 'KUAISHOU_AUTH_REQUIRED') action = { label: '快手网页登录', run: () => triggerPlatformLogin('kuaishou') };
    else if (code === 'WEIXIN_AUTH_REQUIRED') action = { label: '登录视频号助手', run: () => triggerPlatformLogin('weixin') };
    else if (code === 'WEIXIN_SPH_WEB_RESTRICTED') {
      action = { label: '导入本地视频识别', run: () => triggerPickLocal(true) };
      secondary = { label: '登录视频号助手', run: () => triggerPlatformLogin('weixin') };
    }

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
    if (result.needsCollectionChoice && result.collection) {
      state.pendingCollection = result.collection;
      renderCollection(result.collection);
      setView('pagesView');
      return;
    }
    if (result.needsPage) {
      state.pendingCollection = null;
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
    const isCol = Boolean(state.pendingCollection);
    const unit = isCol ? '个视频' : '个分 P';
    el.pagesSelectedHint.textContent = n ? `已选中 ${n} ${unit}` : `请至少选择一${isCol ? '个视频' : '个分 P'}`;
    el.extractPageBtn.disabled = n === 0;
    if (n >= 2) {
      el.extractPagesBatchBtn.hidden = true;
      el.extractPageBtn.textContent = `批量提取已选 ${n} ${unit}`;
    } else {
      el.extractPagesBatchBtn.hidden = n === 0;
      el.extractPageBtn.textContent = isCol ? '提取选中的视频' : '提取选中的分 P';
    }
  }

  function renderPageListItems(filter = '') {
    const keyword = filter.trim().toLowerCase();
    const isCol = Boolean(state.pendingCollection);
    const list = isCol ? state.pendingCollection.items || [] : state.pendingPages;
    const matched = keyword
      ? list.filter((item) =>
          isCol
            ? `${item.index} ${item.title} ${item.author || ''} ${item.bvid || ''}`.toLowerCase().includes(keyword)
            : `p${item.page} ${item.part}`.toLowerCase().includes(keyword),
        )
      : list;
    const fragment = document.createDocumentFragment();
    matched.forEach((item, index) => {
      const label = document.createElement('label');
      label.className = 'page-option';
      const input = document.createElement('input');
      input.type = 'checkbox';
      input.name = 'page';
      if (isCol) {
        input.value = item.url || item.bvid;
        input.dataset.part = item.title;
        input.checked = index < 5;
      } else {
        input.value = String(item.page);
        input.dataset.part = item.part;
        input.checked = index === 0;
      }
      input.addEventListener('change', syncPagesSelectionUi);
      const name = document.createElement('span');
      name.className = 'page-name';
      name.textContent = isCol ? `${item.index}. ${item.title}${item.author ? ` · ${item.author}` : ''}` : `P${item.page}  ${item.part}`;
      name.title = isCol ? item.title : item.part;
      const duration = document.createElement('span');
      duration.className = 'muted small';
      duration.textContent = item.durationText || '';
      label.append(input, name, duration);
      label.addEventListener('dblclick', () => {
        if (isCol) {
          el.input.value = item.url || item.bvid;
          syncClearButton();
          start(null);
        } else {
          start(item.page);
        }
      });
      fragment.append(label);
    });
    if (!matched.length) {
      const empty = document.createElement('div');
      empty.className = 'history-empty';
      empty.textContent = isCol ? '没有匹配的视频' : '没有匹配的分 P';
      fragment.append(empty);
    }
    el.pageList.replaceChildren(fragment);
    syncPagesSelectionUi();
  }

  function renderPages(result) {
    const pages = (result.video && result.video.pages) || [];
    state.pendingCollection = null;
    state.pendingPages = pages;
    if (el.pagesHeading) {
      el.pagesHeading.textContent = `这个视频有 ${pages.length} 个分 P`;
    }
    if (el.pagesSubhead) {
      el.pagesSubhead.textContent = '单选可直接提取（或双击），多选可一键加入批量队列并合并导出。';
    }
    el.pageSearch.placeholder = '筛选分 P 标题…';
    el.pageSearch.value = '';
    el.pageSearch.hidden = pages.length <= 8;
    renderPageListItems('');
  }

  function renderCollection(collection) {
    const items = Array.isArray(collection.items) ? collection.items : [];
    const kindLabel = collection.kind === 'fav' ? '收藏夹' : collection.kind === 'watchlater' ? '稍后再看' : '合集';
    if (el.pagesHeading) {
      el.pagesHeading.textContent = `${kindLabel}「${collection.title || 'B 站列表'}」共 ${items.length} 个视频`;
    }
    if (el.pagesSubhead) {
      el.pagesSubhead.textContent = '勾选需要的视频一键加入批量提取队列，或双击单条直接提取文稿。';
    }
    el.pageSearch.placeholder = '按标题 / UP 主筛选视频…';
    el.pageSearch.value = '';
    el.pageSearch.hidden = items.length <= 6;
    renderPageListItems('');
  }

  /* ── 结果工作台 ───────────────────────────────── */

  function sourceLabel(result) {
    if (result.source === 'local') return `本地文件识别${result.modelLabel ? ` · ${result.modelLabel}` : ''}`;
    if (result.source === 'douyin') return `抖音本地识别${result.modelLabel ? ` · ${result.modelLabel}` : ''}`;
    if (result.source === 'xiaohongshu') return `小红书本地识别${result.modelLabel ? ` · ${result.modelLabel}` : ''}`;
    if (result.source === 'xhs-note') return '小红书图文笔记';
    if (result.source === 'kuaishou') return `快手本地识别${result.modelLabel ? ` · ${result.modelLabel}` : ''}`;
    if (result.source === 'weixin-article') return '微信公众号文章';
    if (result.source === 'weixin') return `微信本地识别${result.modelLabel ? ` · ${result.modelLabel}` : ''}`;
    if (result.source === 'whisper') return `本地语音识别${result.modelLabel ? ` · ${result.modelLabel}` : ''}`;
    const lan = result.subtitle && result.subtitle.lanDoc ? ` · ${result.subtitle.lanDoc}` : '';
    return `B 站字幕${lan}`;
  }

  function renderPlatformBadge(result) {
    const map = {
      bilibili: { text: 'B 站', cls: '' },
      douyin: { text: '抖音', cls: 'is-douyin' },
      xiaohongshu: { text: '小红书', cls: 'is-xiaohongshu' },
      kuaishou: { text: '快手', cls: 'is-kuaishou' },
      weixin: { text: '微信', cls: 'is-weixin' },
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
    renderResultTags();
    renderEditor();
    renderHistory();
    playerCtrl.load(result);
    syncAudioDownloadUi(result);
    setView('resultView');
  }

  function getCurrentHistoryTags() {
    if (!state.historyId) return [];
    const hit = state.history.find((item) => item.id === state.historyId);
    return hit && Array.isArray(hit.tags) ? hit.tags : [];
  }

  function renderResultTags() {
    if (!el.resultTagsRow || !el.resultTagsList) return;
    if (!state.historyId) {
      el.resultTagsRow.hidden = true;
      return;
    }
    el.resultTagsRow.hidden = false;
    const tags = getCurrentHistoryTags();
    const frag = document.createDocumentFragment();
    for (const tag of tags) {
      const chip = document.createElement('span');
      chip.className = 'kb-tag';
      const label = document.createElement('span');
      label.textContent = `#${tag}`;
      const del = document.createElement('button');
      del.type = 'button';
      del.className = 'kb-tag-del';
      del.title = `移除标签 ${tag}`;
      del.setAttribute('aria-label', `移除标签 ${tag}`);
      del.textContent = '×';
      del.addEventListener('click', async () => {
        const next = getCurrentHistoryTags().filter((t) => t !== tag);
        await api.updateHistoryTags({ id: state.historyId, tags: next });
      });
      chip.append(label, del);
      frag.append(chip);
    }
    el.resultTagsList.replaceChildren(frag);
  }

  async function commitInlineTag() {
    if (!el.tagInput || el.tagInput.hidden) return;
    const raw = el.tagInput.value.trim();
    el.tagInput.value = '';
    el.tagInput.hidden = true;
    if (el.addTagBtn) el.addTagBtn.hidden = false;
    if (!raw || !state.historyId) return;
    const incoming = raw
      .split(/[,，\s]+/)
      .map((s) => s.replace(/^#+/, '').trim())
      .filter(Boolean);
    if (!incoming.length) return;
    const merged = [...new Set([...getCurrentHistoryTags(), ...incoming])].slice(0, 12);
    const reply = await api.updateHistoryTags({ id: state.historyId, tags: merged });
    if (reply && reply.ok) renderResultTags();
  }

  /* ── 结果页全平台媒体下载中心 & 首页快捷下载 ───── */

  let selectedMediaTab = 'video';
  let selectedAudioFormat = 'mp3';
  let audioDownloading = false;
  let audioDownloadMeta = {
    supported: false,
    supportsVideo: false,
    supportsAudio: false,
    supportsImages: false,
    isImageOnly: false,
    imageCount: 0,
    watermarkFreeLabel: '',
    hint: '',
    m4aTag: '更小更保真',
    m4aHint: '',
  };
  let resultProbeState = { resultKey: '', loading: false, data: null };
  let quickDlState = {
    action: 'video',
    input: '',
    audioFormat: 'mp3',
    probed: null,
    downloading: false,
  };

  function getWatermarkRemovalSpec(mode) {
    switch (String(mode || 'none')) {
      case 'crop-bottom':
        return { mode: 'crop', bottom: 0.08 };
      case 'crop-top':
        return { mode: 'crop', top: 0.08 };
      case 'delogo-tr':
        return { mode: 'delogo', x: 0.78, y: 0.03, w: 0.19, h: 0.09 };
      case 'delogo-tl':
        return { mode: 'delogo', x: 0.03, y: 0.03, w: 0.19, h: 0.09 };
      case 'delogo-br':
        return { mode: 'delogo', x: 0.78, y: 0.87, w: 0.19, h: 0.09 };
      default:
        return null;
    }
  }

  function formatSpeedText(bytesPerSec) {
    const rate = Number(bytesPerSec) || 0;
    if (rate <= 0) return '';
    if (rate >= 1024 * 1024) return ` · ${(rate / (1024 * 1024)).toFixed(1)} MB/s`;
    if (rate >= 1024) return ` · ${Math.round(rate / 1024)} KB/s`;
    return '';
  }

  function describeAudioSource(result) {
    if (!result || typeof result !== 'object') {
      return {
        supported: false,
        supportsVideo: false,
        supportsAudio: false,
        supportsImages: false,
        isImageOnly: false,
        imageCount: 0,
        watermarkFreeLabel: '',
        hint: '',
        m4aTag: '更小更保真',
        m4aHint: '',
      };
    }
    const coverUrl = (result.video && result.video.pic) || '';
    const rawImages = Array.isArray(result.images) ? result.images.filter(Boolean) : [];
    if (result.source === 'xhs-note' || result.source === 'weixin-article') {
      const count = rawImages.length || (coverUrl ? 1 : 0);
      return {
        supported: true,
        supportsVideo: false,
        supportsAudio: false,
        supportsImages: count > 0 || Boolean(result.pageUrl || (result.video && result.video.url)),
        isImageOnly: true,
        imageCount: count,
        watermarkFreeLabel: result.source === 'weixin-article' ? '公众号高清配图' : '小红书原生无水印原图',
        hint: '纯图文内容不包含音频轨',
        m4aTag: '更小更保真',
        m4aHint: '',
      };
    }
    if (result.source === 'local') {
      const lp = String(result.localPath || '');
      const isAudioOnly = /\.(mp3|m4a|wav|flac|aac|ogg)$/i.test(lp);
      return {
        supported: Boolean(lp),
        supportsVideo: Boolean(lp) && !isAudioOnly,
        supportsAudio: Boolean(lp),
        supportsImages: false,
        isImageOnly: false,
        imageCount: 0,
        watermarkFreeLabel: '本地源文件 · 无损切片与封装',
        hint: '来源：本地源音视频文件',
        m4aTag: 'AAC 高保真',
        m4aHint: '192 kbps AAC 编码，体积比 MP3 更小、音质更保真',
      };
    }
    const platform = result.platform || (result.source === 'douyin' || result.source === 'xiaohongshu' ? result.source : 'bilibili');
    if (platform === 'douyin') {
      const ok = Boolean(result.pageUrl || (result.video && result.video.url));
      return {
        supported: ok,
        supportsVideo: ok,
        supportsAudio: ok,
        supportsImages: Boolean(coverUrl) || rawImages.length > 0,
        isImageOnly: false,
        imageCount: rawImages.length || (coverUrl ? 1 : 0),
        watermarkFreeLabel: '抖音原生无水印源流 · 100% 原始画质',
        hint: '来源：抖音原视频音轨（按需拉取提取）',
        m4aTag: 'AAC 高保真',
        m4aHint: '192 kbps AAC 编码，体积比 MP3 更小、音质更保真',
      };
    }
    if (platform === 'xiaohongshu') {
      const ok = Boolean(result.pageUrl || (result.video && result.video.url));
      return {
        supported: ok,
        supportsVideo: ok,
        supportsAudio: ok,
        supportsImages: Boolean(coverUrl) || rawImages.length > 0,
        isImageOnly: false,
        imageCount: rawImages.length || (coverUrl ? 1 : 0),
        watermarkFreeLabel: '小红书原生无水印源流 · 100% 原始画质',
        hint: '来源：小红书原视频音轨（按需拉取提取）',
        m4aTag: 'AAC 高保真',
        m4aHint: '192 kbps AAC 编码，体积比 MP3 更小、音质更保真',
      };
    }
    if (platform === 'kuaishou') {
      const ok = Boolean(result.pageUrl || (result.video && result.video.url));
      return {
        supported: ok,
        supportsVideo: ok,
        supportsAudio: ok,
        supportsImages: Boolean(coverUrl) || rawImages.length > 0,
        isImageOnly: false,
        imageCount: rawImages.length || (coverUrl ? 1 : 0),
        watermarkFreeLabel: '快手原生无水印源流 · 100% 原始画质',
        hint: '来源：快手原视频音轨（按需拉取提取）',
        m4aTag: 'AAC 高保真',
        m4aHint: '192 kbps AAC 编码，体积比 MP3 更小、音质更保真',
      };
    }
    if (platform === 'weixin') {
      const ok = Boolean(result.pageUrl || (result.video && result.video.url));
      return {
        supported: ok,
        supportsVideo: ok,
        supportsAudio: ok,
        supportsImages: Boolean(coverUrl) || rawImages.length > 0,
        isImageOnly: false,
        imageCount: rawImages.length || (coverUrl ? 1 : 0),
        watermarkFreeLabel: '微信原画媒体流',
        hint: '来源：微信音视频轨（按需拉取提取）',
        m4aTag: 'AAC 高保真',
        m4aHint: '192 kbps AAC 编码，体积比 MP3 更小、音质更保真',
      };
    }
    const v = result.video || {};
    const cid = Number((result.page && result.page.cid) || (Array.isArray(v.pages) && v.pages[0] && v.pages[0].cid) || 0);
    const ok = Boolean((v.bvid || Number(v.aid) > 0) && cid > 0);
    return {
      supported: ok,
      supportsVideo: ok,
      supportsAudio: ok,
      supportsImages: Boolean(coverUrl),
      isImageOnly: false,
      imageCount: coverUrl ? 1 : 0,
      watermarkFreeLabel: 'B 站原生无水印原流 · 零重编码封装',
      hint: '来源：B 站高音质音轨（192K / 132K 优先）',
      m4aTag: '优先无损直出',
      m4aHint: '完整下载时优先无损高速封装原音轨，零二次压缩损耗',
    };
  }

  function populateQualitySelect(selectEl, qualities = [], placeholder = '原生无水印最高画质（自动选择）') {
    if (!selectEl) return;
    const frag = document.createDocumentFragment();
    if (!Array.isArray(qualities) || !qualities.length) {
      const opt = document.createElement('option');
      opt.value = '';
      opt.textContent = placeholder;
      frag.append(opt);
      selectEl.replaceChildren(frag);
      return;
    }
    for (const q of qualities) {
      const opt = document.createElement('option');
      opt.value = q.id || '';
      opt.textContent = q.label || `${q.quality || '原画'} · ${q.codecLabel || 'H.264'}`;
      frag.append(opt);
    }
    selectEl.replaceChildren(frag);
  }

  function getResultProbeKey(result) {
    if (!result) return '';
    const v = result.video || {};
    const cid = (result.page && result.page.cid) || 0;
    return `${result.source || ''}|${v.bvid || v.aid || result.localPath || result.pageUrl || ''}|${cid}`;
  }

  function selectMediaTab(tab) {
    const allowed = ['video', 'audio', 'bundle'];
    let target = allowed.includes(tab) ? tab : 'video';
    if (audioDownloadMeta.isImageOnly) target = 'bundle';
    else if (target === 'video' && !audioDownloadMeta.supportsVideo) target = audioDownloadMeta.supportsAudio ? 'audio' : 'bundle';
    else if (target === 'audio' && !audioDownloadMeta.supportsAudio) target = 'bundle';
    selectedMediaTab = target;
    for (const btn of el.mediaTabButtons) {
      const active = btn.dataset.mediaTab === selectedMediaTab;
      btn.classList.toggle('is-selected', active);
      btn.setAttribute('aria-selected', String(active));
    }
    for (const pane of el.mediaPanes) {
      pane.hidden = pane.dataset.mediaPane !== selectedMediaTab;
    }
  }

  async function probeCurrentResultStreams(force = false) {
    if (!state.result || !audioDownloadMeta.supportsVideo) return;
    const key = getResultProbeKey(state.result);
    if (!force && resultProbeState.resultKey === key && (resultProbeState.data || resultProbeState.loading)) return;
    resultProbeState = { resultKey: key, loading: true, data: null };
    populateQualitySelect(el.videoQualitySelect, [], '正在探测可用无水印画质…');
    if (el.videoQualityHint) el.videoQualityHint.textContent = '正在获取清晰度与编码列表…';
    try {
      const reply = await api.probeDownloadOptions({ historyId: state.historyId });
      if (getResultProbeKey(state.result) !== key) return;
      if (reply && reply.ok) {
        resultProbeState = { resultKey: key, loading: false, data: reply };
        if (el.videoWatermarkText && reply.watermarkFreeLabel) {
          el.videoWatermarkText.textContent = reply.watermarkFreeLabel;
        }
        populateQualitySelect(el.videoQualitySelect, reply.videoQualities || [], '原生无水印最高画质');
        if (el.videoQualityHint) {
          const count = Array.isArray(reply.videoQualities) ? reply.videoQualities.length : 0;
          el.videoQualityHint.textContent = count > 1
            ? `已探测到 ${count} 档无水印原流，默认优先 H.264 通用兼容流`
            : '默认无损封装 MP4，保留 100% 原始画质与高音质原声';
        }
        if (reply.previewMeta && reply.previewMeta.isPreview) {
          const dur = reply.previewMeta.streamDurationSec > 0 ? `前 ${formatSecBrief(reply.previewMeta.streamDurationSec)} ` : '';
          renderAudioPreviewNotice({
            text: `当前账号仅获取到${dur}试看片段，扫码登录有权限账号后可下载完整视频与原声。`,
            actions: [{ label: '扫码登录 B 站', primary: true, run: openLogin }],
          });
        }
      } else {
        resultProbeState = { resultKey: key, loading: false, data: null };
        populateQualitySelect(el.videoQualitySelect, [], '自动选择最高画质（下载时获取）');
        if (el.videoQualityHint) {
          el.videoQualityHint.textContent = (reply && reply.error && reply.error.message) || '点击下方按钮将自动拉取最高无水印画质';
        }
      }
    } catch {
      resultProbeState = { resultKey: key, loading: false, data: null };
      populateQualitySelect(el.videoQualitySelect, [], '自动选择最高画质（下载时获取）');
    }
  }

  function closeQuickDownloadMenu() {
    if (!el.quickDownloadMenu || el.quickDownloadMenu.hidden) return;
    el.quickDownloadMenu.hidden = true;
    if (el.quickDownloadMenuBtn) el.quickDownloadMenuBtn.setAttribute('aria-expanded', 'false');
  }

  function toggleQuickDownloadMenu() {
    if (!el.quickDownloadMenu) return;
    const nextOpen = el.quickDownloadMenu.hidden;
    if (nextOpen) {
      closeExtractOptions();
      closeAudioDownloadPopover();
    }
    el.quickDownloadMenu.hidden = !nextOpen;
    if (el.quickDownloadMenuBtn) el.quickDownloadMenuBtn.setAttribute('aria-expanded', String(nextOpen));
  }

  function closeAudioDownloadPopover() {
    if (!el.audioDownloadPopover || el.audioDownloadPopover.hidden) return;
    el.audioDownloadPopover.hidden = true;
    if (el.audioDownloadBtn) el.audioDownloadBtn.setAttribute('aria-expanded', 'false');
  }

  function toggleAudioDownloadPopover() {
    if (!el.audioDownloadPopover || audioDownloading) return;
    const nextOpen = el.audioDownloadPopover.hidden;
    if (nextOpen) {
      closeExtractOptions();
      closeQuickDownloadMenu();
      probeCurrentResultStreams(false);
    }
    el.audioDownloadPopover.hidden = !nextOpen;
    if (el.audioDownloadBtn) el.audioDownloadBtn.setAttribute('aria-expanded', String(nextOpen));
  }

  function syncVideoDownloadButtonLabel() {
    if (!el.videoStartDownloadLabel) return;
    const wmMode = el.videoWatermarkMode ? el.videoWatermarkMode.value : 'none';
    el.videoStartDownloadLabel.textContent = wmMode && wmMode !== 'none' ? '重编码并保存 MP4' : '保存无水印 MP4';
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
        text: `该视频为${kind}内容，下载时将使用当前已登录 B 站账号拉取媒体流；若账号未开通权限，B 站仅下发试看片段。`,
        actions: [],
      };
    }
    return {
      text: `该视频为${kind}内容，未登录或未充电时 B 站仅下发前几分钟试看片段。`,
      actions: [{ label: '扫码登录 B 站', primary: true, run: openLogin }],
    };
  }

  function setBundleOptionEnabled(wrapEl, checkboxEl, enabled, defaultChecked) {
    if (wrapEl) wrapEl.classList.toggle('is-disabled', !enabled);
    if (checkboxEl) {
      checkboxEl.disabled = !enabled;
      checkboxEl.checked = enabled ? Boolean(defaultChecked) : false;
    }
  }

  function syncAudioDownloadUi(result) {
    audioDownloadMeta = describeAudioSource(result);
    resultProbeState = { resultKey: '', loading: false, data: null };
    const show = Boolean(audioDownloadMeta.supported);
    if (el.audioDownloadSep) el.audioDownloadSep.hidden = !show;
    if (el.audioDownloadWrap) el.audioDownloadWrap.hidden = !show;
    if (el.mediaDownloadBtnLabel) {
      el.mediaDownloadBtnLabel.textContent = audioDownloadMeta.isImageOnly ? '下载原图' : '下载媒体';
    }
    if (el.mediaDownloadTabs) {
      el.mediaDownloadTabs.hidden = audioDownloadMeta.isImageOnly;
      for (const btn of el.mediaTabButtons) {
        const key = btn.dataset.mediaTab;
        if (key === 'video') btn.disabled = !audioDownloadMeta.supportsVideo;
        else if (key === 'audio') btn.disabled = !audioDownloadMeta.supportsAudio;
        else btn.disabled = false;
      }
    }
    if (el.videoWatermarkText) {
      el.videoWatermarkText.textContent = audioDownloadMeta.watermarkFreeLabel || '原生无水印原流 · 零重编码封装';
    }
    populateQualitySelect(el.videoQualitySelect, [], '展开面板自动探测可用画质');
    if (el.videoQualityHint) {
      el.videoQualityHint.textContent = '默认无损封装 MP4，保留 100% 原始画质与高音质原声';
    }
    if (el.videoSliceStart) el.videoSliceStart.value = '';
    if (el.videoSliceEnd) el.videoSliceEnd.value = '';
    if (el.videoWatermarkMode) el.videoWatermarkMode.value = 'none';
    if (el.videoWatermarkAdvanced) el.videoWatermarkAdvanced.open = false;
    syncVideoDownloadButtonLabel();

    const hasSrt = Boolean(result && result.transcript && String(result.transcript.srt || '').trim());
    if (el.videoEmbedSubRow) el.videoEmbedSubRow.hidden = !hasSrt;
    if (el.videoEmbedSub) el.videoEmbedSub.checked = false;

    if (el.audioSourceHint) el.audioSourceHint.textContent = audioDownloadMeta.hint || '按需拉取原声并保存至本地';
    if (el.audioM4aTag) el.audioM4aTag.textContent = audioDownloadMeta.m4aTag || '更小更保真';
    renderAudioPreviewNotice(show ? buildStaticAudioAccessNotice(result) : null);
    if (el.audioSliceStart) el.audioSliceStart.value = '';
    if (el.audioSliceEnd) el.audioSliceEnd.value = '';
    selectAudioFormat(selectedAudioFormat);

    // 同步素材包选项状态
    const imgCount = audioDownloadMeta.imageCount || 0;
    if (el.bundlePaneTitle) el.bundlePaneTitle.textContent = audioDownloadMeta.isImageOnly ? '无水印原图与素材包' : '一键素材包';
    if (el.bundleCoverLabel) {
      el.bundleCoverLabel.textContent = imgCount > 1 ? `全部无水印原图（${imgCount} 张）` : '高清封面原图';
    }
    if (el.imagesOnlyDownloadBtn) el.imagesOnlyDownloadBtn.hidden = !audioDownloadMeta.supportsImages;
    if (el.imagesOnlyBtnLabel) {
      el.imagesOnlyBtnLabel.textContent = imgCount > 1 ? `仅存原图 (${imgCount})` : '仅存封面';
    }
    setBundleOptionEnabled(el.bundleOptVideo, el.bundleIncVideo, audioDownloadMeta.supportsVideo, audioDownloadMeta.supportsVideo);
    setBundleOptionEnabled(el.bundleOptAudio, el.bundleIncAudio, audioDownloadMeta.supportsAudio, audioDownloadMeta.supportsAudio);
    setBundleOptionEnabled(el.bundleOptCover, el.bundleIncCover, audioDownloadMeta.supportsImages, audioDownloadMeta.supportsImages);
    setBundleOptionEnabled(el.bundleOptSrt, el.bundleIncSrt, hasSrt, hasSrt);
    setBundleOptionEnabled(el.bundleOptMd, el.bundleIncMd, true, true);
    setBundleOptionEnabled(el.bundleOptDocx, el.bundleIncDocx, true, false);
    setBundleOptionEnabled(el.bundleOptKeyframes, el.bundleIncKeyframes, audioDownloadMeta.supportsVideo, false);

    selectMediaTab(audioDownloadMeta.isImageOnly ? 'bundle' : audioDownloadMeta.supportsVideo ? 'video' : 'audio');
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
    if (!progress) return;
    const pct = Number.isFinite(progress.percent) ? Math.max(0, Math.min(100, Math.round(progress.percent))) : 0;
    const speed = formatSpeedText(progress.bytesPerSec);
    let label = progress.label || `处理中 ${pct}%`;
    if (progress.kind === 'video') {
      if (progress.phase === 'resolve') label = '解析视频流…';
      else if (progress.phase === 'download') label = `下载视频 ${pct}%${speed}`;
      else if (progress.phase === 'mux') label = `无损封装 ${pct}%`;
      else if (progress.phase === 'encode') label = `去角标重编码 ${pct}%`;
      else if (progress.phase === 'done') label = '即将完成…';
    } else if (progress.kind === 'images') {
      label = progress.total ? `保存原图 ${progress.current || 0}/${progress.total}` : `保存原图 ${pct}%`;
    } else if (progress.kind === 'bundle') {
      label = progress.label ? `${progress.label} ${pct}%` : `打包素材 ${pct}%`;
    } else {
      const fmt = String(progress.format || selectedAudioFormat || 'mp3').toUpperCase();
      if (progress.phase === 'resolve') label = '解析音轨…';
      else if (progress.phase === 'download') label = `下载音频 ${pct}%${speed}`;
      else if (progress.phase === 'convert') label = `转码 ${fmt} ${pct}%`;
      else if (progress.phase === 'done') label = '即将完成…';
    }

    if (quickDlState.downloading) {
      if (el.quickDlProgressText) el.quickDlProgressText.textContent = label;
      if (el.quickDlProgressFill) el.quickDlProgressFill.style.width = `${pct}%`;
    }
    if (audioDownloading) {
      if (el.audioProgressText) el.audioProgressText.textContent = label;
      if (el.audioProgressFill) el.audioProgressFill.style.width = `${pct}%`;
    }
  }

  async function startResultVideoDownload({ allowPreview = false } = {}) {
    if (audioDownloading || !state.result) return;
    const rawStart = el.videoSliceStart ? el.videoSliceStart.value.trim() : '';
    const rawEnd = el.videoSliceEnd ? el.videoSliceEnd.value.trim() : '';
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

    const qualityId = el.videoQualitySelect ? el.videoQualitySelect.value : '';
    const embedSubtitle = Boolean(el.videoEmbedSub && !el.videoEmbedSubRow.hidden && el.videoEmbedSub.checked);
    const watermarkRemoval = getWatermarkRemovalSpec(el.videoWatermarkMode ? el.videoWatermarkMode.value : 'none');

    closeAudioDownloadPopover();
    hideToast();
    setAudioDownloadingState(true, '准备无损视频…', 4);
    try {
      const reply = await api.downloadVideo({
        historyId: state.historyId,
        probeToken: (resultProbeState.data && resultProbeState.data.probeToken) || '',
        qualityId,
        startSec,
        endSec,
        embedSubtitle,
        srtText: embedSubtitle && state.result && state.result.aiOutputs && state.result.aiOutputs['bilingual-srt']
          ? state.result.aiOutputs['bilingual-srt'].text
          : '',
        watermarkRemoval,
        allowPreview,
      });
      if (reply.ok) {
        renderAudioPreviewNotice(buildStaticAudioAccessNotice(state.result));
        const tag = reply.reencoded ? '已重编码保存' : '无损无水印原视频已保存';
        const qual = reply.quality ? `（${reply.quality}）` : '';
        const msg = reply.isPreview
          ? `试看片段视频已保存${reply.streamDurationSec > 0 ? `（约 ${formatSecBrief(reply.streamDurationSec)}）` : ''}：${reply.filePath}`
          : `${tag}${qual}：${reply.filePath}`;
        toast(msg, { label: '在文件夹中显示', run: () => api.showInFolder(reply.filePath) });
      } else if (reply.canceled) {
        toast('已取消视频下载');
      } else if (reply.error && reply.error.code === 'PREVIEW_AUDIO_ONLY') {
        const info = reply.error.previewInfo || {};
        const actions = [{ label: '扫码登录 B 站', primary: true, run: openLogin }];
        if (!info.sliceOutOfRange) {
          const durTag = info.streamDurationSec > 0 ? `前 ${formatSecBrief(info.streamDurationSec)} ` : '';
          actions.push({
            label: `仅下载${durTag}试看视频`,
            primary: false,
            run: () => startResultVideoDownload({ allowPreview: true }),
          });
        }
        renderAudioPreviewNotice({ text: reply.error.message, actions });
        selectMediaTab('video');
        if (el.audioDownloadPopover) el.audioDownloadPopover.hidden = false;
        if (el.audioDownloadBtn) el.audioDownloadBtn.setAttribute('aria-expanded', 'true');
      } else {
        toast(reply.error ? reply.error.message : '视频下载失败', null, { isError: true });
      }
    } finally {
      setAudioDownloadingState(false);
    }
  }

  async function startResultImagesDownload() {
    if (audioDownloading || !state.result) return;
    closeAudioDownloadPopover();
    hideToast();
    setAudioDownloadingState(true, '保存无水印原图…', 8);
    try {
      const reply = await api.downloadImages({
        historyId: state.historyId,
        probeToken: (resultProbeState.data && resultProbeState.data.probeToken) || '',
      });
      if (reply.ok) {
        const first = reply.files && reply.files[0] ? reply.files[0] : reply.outputDir;
        toast(`已保存 ${reply.count} 张无水印原图`, { label: '在文件夹中显示', run: () => api.showInFolder(first) });
      } else if (reply.canceled) {
        toast('已取消原图保存');
      } else {
        toast(reply.error ? reply.error.message : '原图保存失败', null, { isError: true });
      }
    } finally {
      setAudioDownloadingState(false);
    }
  }

  async function startResultBundleDownload({ allowPreview = false } = {}) {
    if (audioDownloading || !state.result) return;
    const include = {
      video: Boolean(el.bundleIncVideo && !el.bundleIncVideo.disabled && el.bundleIncVideo.checked),
      audio: Boolean(el.bundleIncAudio && !el.bundleIncAudio.disabled && el.bundleIncAudio.checked),
      cover: Boolean(el.bundleIncCover && !el.bundleIncCover.disabled && el.bundleIncCover.checked),
      srt: Boolean(el.bundleIncSrt && !el.bundleIncSrt.disabled && el.bundleIncSrt.checked),
      md: Boolean(el.bundleIncMd && !el.bundleIncMd.disabled && el.bundleIncMd.checked),
      docx: Boolean(el.bundleIncDocx && !el.bundleIncDocx.disabled && el.bundleIncDocx.checked),
      keyframes: Boolean(el.bundleIncKeyframes && !el.bundleIncKeyframes.disabled && el.bundleIncKeyframes.checked),
    };
    if (!Object.values(include).some(Boolean)) {
      toast('请至少勾选一项要保存的素材', null, { isError: true });
      return;
    }

    closeAudioDownloadPopover();
    hideToast();
    setAudioDownloadingState(true, '正在打包素材…', 5);
    try {
      const reply = await api.downloadBundle({
        historyId: state.historyId,
        probeToken: (resultProbeState.data && resultProbeState.data.probeToken) || '',
        qualityId: el.videoQualitySelect ? el.videoQualitySelect.value : '',
        audioFormat: selectedAudioFormat,
        include,
        body: (state.buffers && state.buffers[state.tab]) || '',
        srtText: (state.result.transcript && state.result.transcript.srt) || '',
        allowPreview,
      });
      if (reply.ok) {
        const target = (reply.files && reply.files[0]) || reply.bundleDir;
        toast(`素材包已保存（共 ${reply.count} 个文件）：${reply.bundleDir}`, {
          label: '打开文件夹',
          run: () => api.showInFolder(target),
        });
      } else if (reply.canceled) {
        toast('已取消素材包导出');
      } else if (reply.error && reply.error.code === 'PREVIEW_AUDIO_ONLY') {
        const info = reply.error.previewInfo || {};
        const actions = [{ label: '扫码登录 B 站', primary: true, run: openLogin }];
        if (!info.sliceOutOfRange) {
          actions.push({
            label: '包含试看片段继续打包',
            primary: false,
            run: () => startResultBundleDownload({ allowPreview: true }),
          });
        }
        renderAudioPreviewNotice({ text: reply.error.message, actions });
        selectMediaTab('bundle');
        if (el.audioDownloadPopover) el.audioDownloadPopover.hidden = false;
        if (el.audioDownloadBtn) el.audioDownloadBtn.setAttribute('aria-expanded', 'true');
      } else {
        toast(reply.error ? reply.error.message : '素材包保存失败', null, { isError: true });
      }
    } finally {
      setAudioDownloadingState(false);
    }
  }

  /* ── 首页快捷媒体下载弹窗 ─────────────────────── */

  function renderQuickDlError(text, actions = []) {
    if (!el.quickDlError || !el.quickDlErrorText || !el.quickDlErrorActions) return;
    if (!text) {
      el.quickDlError.hidden = true;
      el.quickDlErrorText.textContent = '';
      el.quickDlErrorActions.replaceChildren();
      return;
    }
    el.quickDlErrorText.textContent = text;
    const frag = document.createDocumentFragment();
    for (const item of actions) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `audio-preview-notice-btn${item.primary ? ' is-primary' : ''}`;
      btn.textContent = item.label;
      btn.addEventListener('click', item.run);
      frag.append(btn);
    }
    el.quickDlErrorActions.replaceChildren(frag);
    el.quickDlError.hidden = false;
  }

  function selectQuickDlAudioFmt(fmt) {
    quickDlState.audioFormat = fmt === 'm4a' ? 'm4a' : 'mp3';
    for (const btn of el.quickDlAudioFmtButtons) {
      const active = btn.dataset.quickAudioFmt === quickDlState.audioFormat;
      btn.classList.toggle('is-selected', active);
      btn.setAttribute('aria-checked', String(active));
    }
    if (quickDlState.action === 'audio' && el.quickDlStartLabel) {
      el.quickDlStartLabel.textContent = `保存 ${quickDlState.audioFormat.toUpperCase()} 音频`;
    }
  }

  function setQuickDlBusy(busy, text = '准备中…', pct = 0) {
    quickDlState.downloading = busy;
    if (el.quickDlProgressWrap) el.quickDlProgressWrap.hidden = !busy;
    if (el.quickDlProgressText && busy) el.quickDlProgressText.textContent = text;
    if (el.quickDlProgressFill) el.quickDlProgressFill.style.width = busy ? `${pct}%` : '0%';
    if (el.quickDlStartBtn) el.quickDlStartBtn.disabled = busy || !quickDlState.probed;
    if (el.quickDlToTranscriptBtn) el.quickDlToTranscriptBtn.disabled = busy;
  }

  async function openQuickDownloadDialog(action) {
    closeQuickDownloadMenu();
    let raw = el.input ? el.input.value.trim() : '';
    if (!raw) {
      const clip = await api.readClipboard().catch(() => '');
      if (clip && detectClipboardPlatform(clip)) {
        raw = clip.trim();
        el.input.value = raw;
        syncClearButton();
      }
    }
    if (!raw) {
      toast('请先在输入框粘贴视频或公众号链接');
      if (el.input) el.input.focus();
      return;
    }

    quickDlState = {
      action: action || 'video',
      input: raw,
      audioFormat: selectedAudioFormat || 'mp3',
      probed: null,
      downloading: false,
    };
    const headings = {
      video: '直接下载无损视频',
      audio: '直接下载原声音频',
      images: '保存高清封面 / 无水印原图',
    };
    if (el.quickDlHeading) el.quickDlHeading.textContent = headings[quickDlState.action] || headings.video;
    if (el.quickDlPlatformBadge) el.quickDlPlatformBadge.hidden = true;
    if (el.quickDlLoading) el.quickDlLoading.hidden = false;
    if (el.quickDlBody) el.quickDlBody.hidden = true;
    if (el.quickDlProgressWrap) el.quickDlProgressWrap.hidden = true;
    if (el.quickDlStartBtn) el.quickDlStartBtn.disabled = true;
    if (el.quickDlSliceStart) el.quickDlSliceStart.value = '';
    if (el.quickDlSliceEnd) el.quickDlSliceEnd.value = '';
    renderQuickDlError('');
    selectQuickDlAudioFmt(quickDlState.audioFormat);

    if (el.quickDownloadDialog && !el.quickDownloadDialog.open) {
      el.quickDownloadDialog.showModal();
    }

    const reply = await api.probeDownloadOptions({ input: raw });
    if (quickDlState.input !== raw) return;
    if (el.quickDlLoading) el.quickDlLoading.hidden = true;

    if (!reply || !reply.ok) {
      const err = (reply && reply.error) || { message: '解析视频链接失败，请检查链接是否有效。' };
      const actions = [];
      if (err.code === 'DOUYIN_AUTH_REQUIRED') {
        actions.push({ label: '去登录抖音', primary: true, run: () => { el.quickDownloadDialog.close(); openSettings('accounts'); } });
      } else if (err.code === 'XHS_AUTH_REQUIRED') {
        actions.push({ label: '去登录小红书', primary: true, run: () => { el.quickDownloadDialog.close(); openSettings('accounts'); } });
      } else if (err.code === 'KUAISHOU_AUTH_REQUIRED') {
        actions.push({ label: '去登录快手', primary: true, run: () => { el.quickDownloadDialog.close(); openSettings('accounts'); } });
      } else if (err.code === 'WEIXIN_AUTH_REQUIRED' || err.code === 'WEIXIN_SPH_WEB_RESTRICTED') {
        actions.push({ label: '去登录视频号助手', primary: true, run: () => { el.quickDownloadDialog.close(); openSettings('accounts'); } });
      }
      renderQuickDlError(err.message || '解析视频链接失败', actions);
      return;
    }

    quickDlState.probed = reply;
    // 图集/纯图文作品自动切至原图模式
    if (reply.isImageOnly) {
      quickDlState.action = 'images';
      if (el.quickDlHeading) el.quickDlHeading.textContent = '保存无水印原图';
    }
    if (el.quickDlPlatformBadge) {
      el.quickDlPlatformBadge.textContent = reply.platformLabel || '在线媒体';
      el.quickDlPlatformBadge.hidden = false;
    }
    if (el.quickDlCover) {
      if (reply.coverUrl) {
        setSafeImage(el.quickDlCover, reply.coverUrl);
      } else {
        el.quickDlCover.hidden = true;
      }
    }
    if (el.quickDlTitle) el.quickDlTitle.textContent = reply.title || '未命名视频';
    if (el.quickDlMeta) {
      const parts = [reply.author, reply.durationText].filter(Boolean);
      el.quickDlMeta.textContent = parts.join(' · ') || '已就绪';
    }
    if (el.quickDlWmText) el.quickDlWmText.textContent = reply.watermarkFreeLabel || '原生无水印原流';

    if (el.quickDlVideoOptions) el.quickDlVideoOptions.hidden = quickDlState.action !== 'video';
    if (el.quickDlAudioOptions) el.quickDlAudioOptions.hidden = quickDlState.action !== 'audio';
    if (el.quickDlImagesOptions) el.quickDlImagesOptions.hidden = quickDlState.action !== 'images';

    if (quickDlState.action === 'video') {
      populateQualitySelect(el.quickDlQualitySelect, reply.videoQualities || [], '原生无水印原画');
      if (el.quickDlStartLabel) el.quickDlStartLabel.textContent = '保存无水印 MP4';
      if (el.quickDlStartBtn) el.quickDlStartBtn.disabled = !reply.supportsVideo;
    } else if (quickDlState.action === 'audio') {
      if (el.quickDlM4aTag) el.quickDlM4aTag.textContent = reply.canCopyM4a ? '优先无损直出' : 'AAC 高保真';
      selectQuickDlAudioFmt(quickDlState.audioFormat);
      if (el.quickDlStartBtn) el.quickDlStartBtn.disabled = !reply.supportsAudio;
    } else {
      const count = reply.imageCount || 0;
      if (el.quickDlImagesHint) {
        el.quickDlImagesHint.textContent = count > 1
          ? `检测到 ${count} 张无水印原图，将自动创建同名文件夹保存全部高清图片。`
          : '将保存该视频的高清原图封面至所选目录。';
      }
      if (el.quickDlStartLabel) el.quickDlStartLabel.textContent = count > 1 ? `保存全部 ${count} 张原图` : '保存高清封面';
      if (el.quickDlStartBtn) el.quickDlStartBtn.disabled = !reply.supportsImages;
    }

    if (reply.previewMeta && reply.previewMeta.isPreview) {
      const dur = reply.previewMeta.streamDurationSec > 0 ? `前 ${formatSecBrief(reply.previewMeta.streamDurationSec)} ` : '';
      renderQuickDlError(
        `当前 B 站账号仅获取到${dur}试看流。建议先扫码登录已充电/有权限账号以获取完整文件。`,
        [{ label: '扫码登录 B 站', primary: true, run: () => { el.quickDownloadDialog.close(); openLogin(); } }],
      );
    } else if (
      reply.mediaNotice &&
      ((quickDlState.action === 'video' && !reply.supportsVideo) || (quickDlState.action === 'audio' && !reply.supportsAudio))
    ) {
      const noticeActions = [];
      if (reply.supportsImages) {
        noticeActions.push({
          label: '改为保存高清封面',
          primary: true,
          run: () => {
            quickDlState.action = 'images';
            if (el.quickDlHeading) el.quickDlHeading.textContent = '保存高清封面 / 无水印原图';
            if (el.quickDlVideoOptions) el.quickDlVideoOptions.hidden = true;
            if (el.quickDlAudioOptions) el.quickDlAudioOptions.hidden = true;
            if (el.quickDlImagesOptions) el.quickDlImagesOptions.hidden = false;
            const count = reply.imageCount || 1;
            if (el.quickDlImagesHint) {
              el.quickDlImagesHint.textContent =
                count > 1 ? `检测到 ${count} 张高清原图，将自动创建同名文件夹保存。` : '将保存该视频号的高清原图封面至所选目录。';
            }
            if (el.quickDlStartLabel) el.quickDlStartLabel.textContent = count > 1 ? `保存全部 ${count} 张原图` : '保存高清封面';
            if (el.quickDlStartBtn) el.quickDlStartBtn.disabled = false;
            renderQuickDlError('');
          },
        });
      }
      renderQuickDlError(reply.mediaNotice, noticeActions);
    }
    if (el.quickDlBody) el.quickDlBody.hidden = false;
  }

  async function runQuickDownload({ allowPreview = false } = {}) {
    if (quickDlState.downloading || !quickDlState.probed) return;
    const rawStart = el.quickDlSliceStart ? el.quickDlSliceStart.value.trim() : '';
    const rawEnd = el.quickDlSliceEnd ? el.quickDlSliceEnd.value.trim() : '';
    const startSec = rawStart ? parseTimeText(rawStart) : 0;
    const endSec = rawEnd ? parseTimeText(rawEnd) : 0;
    if (quickDlState.action === 'video' && (startSec === null || endSec === null)) {
      toast('时间格式不对，请输入如 01:20 或 90（秒）', null, { isError: true });
      return;
    }
    if (quickDlState.action === 'video' && endSec > 0 && endSec <= startSec) {
      toast('结束时间必须大于起始时间', null, { isError: true });
      return;
    }

    renderQuickDlError('');
    setQuickDlBusy(true, '准备保存…', 5);
    try {
      let reply;
      if (quickDlState.action === 'video') {
        reply = await api.downloadVideo({
          input: quickDlState.input,
          probeToken: quickDlState.probed.probeToken,
          qualityId: el.quickDlQualitySelect ? el.quickDlQualitySelect.value : '',
          startSec,
          endSec,
          allowPreview,
        });
      } else if (quickDlState.action === 'audio') {
        reply = await api.downloadResultAudio({
          input: quickDlState.input,
          probeToken: quickDlState.probed.probeToken,
          format: quickDlState.audioFormat,
          allowPreview,
        });
      } else {
        reply = await api.downloadImages({
          input: quickDlState.input,
          probeToken: quickDlState.probed.probeToken,
        });
      }

      if (reply && reply.ok) {
        if (el.quickDownloadDialog && el.quickDownloadDialog.open) el.quickDownloadDialog.close();
        if (quickDlState.action === 'images') {
          const target = (reply.files && reply.files[0]) || reply.outputDir;
          toast(`已保存 ${reply.count} 张无水印原图`, { label: '在文件夹中显示', run: () => api.showInFolder(target) });
        } else {
          const label = quickDlState.action === 'video' ? '无水印视频已保存' : '原声音频已保存';
          toast(`${label}：${reply.filePath}`, { label: '在文件夹中显示', run: () => api.showInFolder(reply.filePath) });
        }
      } else if (reply && reply.canceled) {
        toast('已取消下载');
      } else if (reply && reply.error && reply.error.code === 'PREVIEW_AUDIO_ONLY') {
        const info = reply.error.previewInfo || {};
        const actions = [{ label: '扫码登录 B 站', primary: true, run: () => { el.quickDownloadDialog.close(); openLogin(); } }];
        if (!info.sliceOutOfRange) {
          actions.push({
            label: '仅下载试看片段',
            primary: false,
            run: () => runQuickDownload({ allowPreview: true }),
          });
        }
        renderQuickDlError(reply.error.message, actions);
      } else {
        renderQuickDlError((reply && reply.error && reply.error.message) || '下载失败，请稍后重试。');
      }
    } finally {
      setQuickDlBusy(false);
    }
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
        selectMediaTab('audio');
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

  let historySearchTimer = 0;
  let historySearchSeq = 0;

  function renderHistoryItems(list, { count = state.history.length } = {}) {
    el.historyBadge.textContent = String(count);
    el.historyBadge.hidden = count === 0;
    el.clearHistoryBtn.disabled = count === 0;
    if (!el.emptyView.hidden) renderRecent();

    if (!list.length) {
      const empty = document.createElement('div');
      empty.className = 'history-empty';
      empty.textContent = count === 0 ? '还没有整理过的文稿' : '没有匹配的历史记录或正文内容';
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
      if (Array.isArray(item.tags) && item.tags.length) {
        for (const t of item.tags.slice(0, 3)) {
          const kbTag = document.createElement('span');
          kbTag.className = 'tag';
          kbTag.textContent = `#${t}`;
          meta.append(kbTag);
        }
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
      row.append(title, meta);
      if (item.snippet && item.matchScope === 'content') {
        const snip = document.createElement('div');
        snip.className = 'history-item-snippet';
        if (item.matchedTime) {
          const tsSpan = document.createElement('span');
          tsSpan.className = 'history-item-ts';
          tsSpan.textContent = item.matchedTime;
          snip.append(tsSpan);
        }
        snip.append(document.createTextNode(item.snippet));
        row.append(snip);
      }
      row.append(delBtn);
      frag.append(row);
    }
    el.historyList.replaceChildren(frag);
  }

  function renderHistory() {
    const keyword = el.historySearch.value.trim();
    if (!keyword) {
      historySearchSeq += 1;
      renderHistoryItems(state.history);
      return;
    }
    const lower = keyword.toLowerCase();
    // 先即时展示标题/作者本地命中，再异步补齐跨全库正文全文检索结果
    const instant = state.history.filter((item) => `${item.title} ${item.part} ${item.ownerName}`.toLowerCase().includes(lower));
    renderHistoryItems(instant);
    if (typeof api.searchHistory !== 'function') return;
    const seq = ++historySearchSeq;
    clearTimeout(historySearchTimer);
    historySearchTimer = setTimeout(async () => {
      try {
        const hits = await api.searchHistory(keyword);
        if (seq !== historySearchSeq) return;
        renderHistoryItems(Array.isArray(hits) ? hits : instant);
      } catch {
        // 忽略搜索异常
      }
    }, 160);
  }

  /* ── 登录与平台账号 ───────────────────────────── */

  function renderAccountCards() {
    const biliLogged = Boolean(state.user && state.user.isLogin);
    el.accBiliStatus.textContent = biliLogged ? `已登录：${state.user.uname}` : '未登录';
    el.accBiliStatus.classList.toggle('is-ok', biliLogged);
    el.accBiliLoginBtn.hidden = biliLogged;
    el.accBiliLogoutBtn.hidden = !biliLogged;

    const syncThirdPartyCard = (key, statusEl, loginBtn, logoutBtn, defaultOffText, loginLabel = '网页登录') => {
      if (!statusEl || !loginBtn || !logoutBtn) return;
      const info = (state.platforms && state.platforms[key]) || {};
      const logged = Boolean(info.loggedIn);
      const pending = Boolean(platformLoginPending[key]);
      statusEl.textContent =
        platformHintNote[key] ||
        (logged ? (info.nickname ? `已登录：${info.nickname}` : `已保存${info.label || ''}网页登录态`) : defaultOffText);
      statusEl.classList.toggle('is-ok', logged && !platformHintNote[key]);
      statusEl.classList.toggle('is-busy', pending);
      loginBtn.textContent = pending ? '等待登录…' : logged ? '重新登录' : loginLabel;
      loginBtn.disabled = pending;
      logoutBtn.hidden = !logged || pending;
    };

    syncThirdPartyCard('douyin', el.accDouyinStatus, el.accDouyinLoginBtn, el.accDouyinLogoutBtn, '未登录（默认先尝试免登录分享页解析）');
    syncThirdPartyCard('xiaohongshu', el.accXhsStatus, el.accXhsLoginBtn, el.accXhsLogoutBtn, '未登录（部分视频笔记需登录后提取）');
    syncThirdPartyCard('kuaishou', el.accKsStatus, el.accKsLoginBtn, el.accKsLogoutBtn, '未登录（默认先尝试免登录解析）');
    syncThirdPartyCard('weixin', el.accWxStatus, el.accWxLoginBtn, el.accWxLogoutBtn, '未登录（公众号文章无需登录，创作者后台作品需扫码）', '扫码登录');
    syncAccountsIndicator();
  }

  function syncAccountsIndicator() {
    if (!el.accountsBtn || !el.accountsDot) return;
    const active = [];
    if (state.user && state.user.isLogin) active.push(`B 站（${state.user.uname || '已登录'}）`);
    for (const [key, fallbackName] of [
      ['douyin', '抖音'],
      ['xiaohongshu', '小红书'],
      ['kuaishou', '快手'],
      ['weixin', '视频号'],
    ]) {
      const info = state.platforms && state.platforms[key];
      if (info && info.loggedIn) {
        active.push(info.nickname ? `${fallbackName}（${info.nickname}）` : fallbackName);
      }
    }
    el.accountsDot.hidden = active.length === 0;
    el.accountsBtn.title = active.length
      ? `已登录：${active.join('、')} · 点击管理平台账号`
      : '平台账号管理（B 站 / 抖音 / 小红书 / 快手 / 微信）';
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
    const s = state.storage || { modelsBytes: 0, historyBytes: 0, bgmBytes: 0, totalBytes: 0 };
    const bgmPart = s.bgmBytes > 0 ? ` · 背景音乐 ${formatBytes(s.bgmBytes)}` : '';
    el.storageStatsText.textContent = `模型 ${formatBytes(s.modelsBytes)} · 历史记录 ${formatBytes(s.historyBytes)}${bgmPart}（共 ${formatBytes(s.totalBytes)}）`;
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

  function getEffectiveAiTemplates() {
    const cfg = state.settings.ai || {};
    const overrides = cfg.builtinOverrides && typeof cfg.builtinOverrides === 'object' ? cfg.builtinOverrides : {};
    const hidden = new Set(Array.isArray(cfg.hiddenBuiltinIds) ? cfg.hiddenBuiltinIds.map(String) : []);
    const list = [];
    for (const base of state.aiTemplates || []) {
      if (hidden.has(base.id)) continue;
      const ov = overrides[base.id];
      if (ov && typeof ov === 'object') {
        list.push({
          ...base,
          name: typeof ov.name === 'string' && ov.name.trim() ? ov.name.trim() : base.name,
          hint: typeof ov.hint === 'string' ? ov.hint.trim() : base.hint,
          prompt: typeof ov.prompt === 'string' && ov.prompt.trim() ? ov.prompt.trim() : base.prompt,
          isBuiltin: true,
          isCustomized: true,
        });
      } else {
        list.push({ ...base, isBuiltin: true, isCustomized: false });
      }
    }
    const custom = Array.isArray(cfg.customTemplates) ? cfg.customTemplates : [];
    for (const tpl of custom) {
      if (!tpl || !tpl.name || !tpl.prompt) continue;
      list.push({ ...tpl, isBuiltin: false, isCustomized: false });
    }
    return list;
  }

  function resetAiTemplateForm() {
    editingAiTpl = null;
    if (el.newTplName) el.newTplName.value = '';
    if (el.newTplHint) el.newTplHint.value = '';
    if (el.newTplPrompt) el.newTplPrompt.value = '';
    if (el.addCustomTplBtn) el.addCustomTplBtn.textContent = '添加自定义模板';
    if (el.cancelEditTplBtn) el.cancelEditTplBtn.hidden = true;
    if (el.tplFormModeHint) {
      el.tplFormModeHint.textContent = '';
      el.tplFormModeHint.hidden = true;
    }
  }

  function startEditAiTemplate(tpl) {
    if (!tpl) return;
    editingAiTpl = { id: tpl.id, isBuiltin: Boolean(tpl.isBuiltin) };
    if (el.newTplName) el.newTplName.value = tpl.name || '';
    if (el.newTplHint) el.newTplHint.value = tpl.hint || '';
    if (el.newTplPrompt) el.newTplPrompt.value = tpl.prompt || '';
    if (el.addCustomTplBtn) el.addCustomTplBtn.textContent = '保存修改';
    if (el.cancelEditTplBtn) el.cancelEditTplBtn.hidden = false;
    if (el.tplFormModeHint) {
      el.tplFormModeHint.textContent = `正在编辑${tpl.isBuiltin ? '预设' : '自定义'}模板「${tpl.name}」`;
      el.tplFormModeHint.hidden = false;
    }
    renderAiTemplateList();
    if (el.newTplName) {
      el.newTplName.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      el.newTplName.focus();
    }
  }

  function renderAiTemplateList() {
    const cfg = state.settings.ai || {};
    const overrides = cfg.builtinOverrides && typeof cfg.builtinOverrides === 'object' ? cfg.builtinOverrides : {};
    const hiddenIds = Array.isArray(cfg.hiddenBuiltinIds) ? cfg.hiddenBuiltinIds : [];
    const custom = Array.isArray(cfg.customTemplates) ? cfg.customTemplates : [];
    const hasBuiltinChanges = Object.keys(overrides).length > 0 || hiddenIds.length > 0;
    if (el.resetBuiltinTplBtn) el.resetBuiltinTplBtn.hidden = !hasBuiltinChanges;

    const list = getEffectiveAiTemplates();
    const frag = document.createDocumentFragment();
    if (!list.length) {
      const empty = document.createElement('p');
      empty.className = 'muted small';
      empty.style.margin = '4px 0';
      empty.textContent = '当前没有任何整理模板，请在下方添加或点击右上角「恢复默认预设」。';
      frag.append(empty);
    }
    for (const tpl of list) {
      const row = document.createElement('div');
      row.className = 'custom-tpl-item';
      row.dataset.tplId = tpl.id;
      if (editingAiTpl && editingAiTpl.id === tpl.id) row.classList.add('is-editing');

      const main = document.createElement('div');
      main.className = 'custom-tpl-main';
      const titleRow = document.createElement('div');
      titleRow.className = 'custom-tpl-title-row';

      const name = document.createElement('span');
      name.className = 'custom-tpl-name';
      name.textContent = tpl.name;

      const badge = document.createElement('span');
      badge.className = 'custom-tpl-badge';
      if (tpl.isBuiltin) {
        badge.textContent = tpl.isCustomized ? '预设 · 已修改' : '预设';
        if (tpl.isCustomized) badge.classList.add('is-accent');
      } else {
        badge.textContent = '自定义';
      }
      titleRow.append(name, badge);

      const summary = document.createElement('span');
      summary.className = 'custom-tpl-summary';
      const previewLine = String(tpl.hint || tpl.prompt || '').replace(/\s+/g, ' ').trim();
      summary.textContent = previewLine;
      summary.title = tpl.prompt || '';

      main.append(titleRow, summary);

      const actions = document.createElement('div');
      actions.className = 'custom-tpl-actions';

      const editBtn = document.createElement('button');
      editBtn.type = 'button';
      editBtn.className = 'link small';
      editBtn.dataset.tplAction = 'edit';
      editBtn.textContent = editingAiTpl && editingAiTpl.id === tpl.id ? '编辑中' : '编辑';
      editBtn.addEventListener('click', () => startEditAiTemplate(tpl));

      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'link small';
      delBtn.dataset.tplAction = 'delete';
      delBtn.textContent = '删除';
      delBtn.addEventListener('click', async () => {
        if (tpl.isBuiltin) {
          const nextHidden = [...new Set([...hiddenIds, tpl.id])];
          const nextOverrides = { ...overrides };
          delete nextOverrides[tpl.id];
          const reply = await api.aiSaveConfig({ hiddenBuiltinIds: nextHidden, builtinOverrides: nextOverrides });
          if (reply.ok) {
            state.settings = reply.settings;
            if (editingAiTpl && editingAiTpl.id === tpl.id) resetAiTemplateForm();
            renderAiTemplateList();
            aiCtrl.renderTemplates();
            toast(`已删除预设模板「${tpl.name}」（可随时点击“恢复默认预设”找回）`);
          }
          return;
        }
        const nextList = custom.filter((t) => t.id !== tpl.id);
        const reply = await api.aiSaveConfig({ customTemplates: nextList });
        if (reply.ok) {
          state.settings = reply.settings;
          if (editingAiTpl && editingAiTpl.id === tpl.id) resetAiTemplateForm();
          renderAiTemplateList();
          aiCtrl.renderTemplates();
          toast(`已删除模板「${tpl.name}」`);
        }
      });

      actions.append(editBtn, delBtn);
      row.append(main, actions);
      frag.append(row);
    }
    el.aiCustomTemplateList.replaceChildren(frag);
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
    renderAiTemplateList();
  }

  /* ── 语音合成（Fish Audio TTS）设置与配音弹窗 ────── */

  function getTtsSettings() {
    return (state.settings && state.settings.tts) || {
      provider: 'fish',
      baseUrl: 'https://api.fish.audio',
      model: 's2.1-pro',
      hasApiKey: false,
      apiKeyMasked: '',
      defaultVoiceId: '',
      speed: 1.0,
      paragraphPauseSec: 0.4,
      format: 'mp3',
      voices: [],
      bgmEnabled: false,
      defaultBgmId: '',
      bgmVolume: 0.18,
      bgmDucking: true,
      bgmLoop: true,
      bgmFadeInSec: 1.5,
      bgmFadeOutSec: 2.5,
      bgmIntroSec: 0.5,
      bgmOutroSec: 2.0,
      bgmLibrary: [],
    };
  }

  function resolveSelectedTtsModelFromForm() {
    if (!el.ttsModelSelect) return 's2.1-pro';
    if (el.ttsModelSelect.value === 'custom') {
      return (el.ttsCustomModelInput && el.ttsCustomModelInput.value.trim()) || 's2.1-pro';
    }
    return el.ttsModelSelect.value || 's2.1-pro';
  }

  function resetTtsVoiceForm() {
    editingVoiceId = '';
    if (el.ttsVoiceNameInput) el.ttsVoiceNameInput.value = '';
    if (el.ttsVoiceRefInput) el.ttsVoiceRefInput.value = '';
    if (el.ttsVoiceNoteInput) el.ttsVoiceNoteInput.value = '';
    if (el.ttsVoiceSpeedInput) el.ttsVoiceSpeedInput.value = '';
    if (el.ttsSaveVoiceBtn) el.ttsSaveVoiceBtn.textContent = '添加音色';
    if (el.ttsCancelVoiceEditBtn) el.ttsCancelVoiceEditBtn.hidden = true;
    if (el.ttsVoiceFormHint) {
      el.ttsVoiceFormHint.textContent = '';
      el.ttsVoiceFormHint.hidden = true;
    }
  }

  function startEditTtsVoice(voice) {
    if (!voice) return;
    editingVoiceId = voice.id;
    if (el.ttsVoiceNameInput) el.ttsVoiceNameInput.value = voice.name || '';
    if (el.ttsVoiceRefInput) el.ttsVoiceRefInput.value = voice.referenceId || '';
    if (el.ttsVoiceNoteInput) el.ttsVoiceNoteInput.value = voice.note || '';
    if (el.ttsVoiceSpeedInput) el.ttsVoiceSpeedInput.value = voice.speed ? String(voice.speed) : '';
    if (el.ttsSaveVoiceBtn) el.ttsSaveVoiceBtn.textContent = '保存修改';
    if (el.ttsCancelVoiceEditBtn) el.ttsCancelVoiceEditBtn.hidden = false;
    if (el.ttsVoiceFormHint) {
      el.ttsVoiceFormHint.textContent = `正在编辑音色「${voice.name}」`;
      el.ttsVoiceFormHint.hidden = false;
    }
    renderTtsVoiceList();
    if (el.ttsVoiceNameInput) {
      el.ttsVoiceNameInput.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      el.ttsVoiceNameInput.focus();
    }
  }

  async function previewSettingsVoice(voice) {
    const cfg = getTtsSettings();
    const typedKey = el.ttsApiKeyInput ? el.ttsApiKeyInput.value.trim() : '';
    if (!typedKey && !cfg.hasApiKey) {
      toast('请先填写 Fish Audio API Key 再试听音色');
      return;
    }
    toast(`正在合成「${voice.name}」试听片段…`);
    const reply = await api.ttsSynthesize({
      baseUrl: el.ttsBaseUrlInput ? el.ttsBaseUrlInput.value.trim() : cfg.baseUrl,
      apiKey: typedKey || undefined,
      model: resolveSelectedTtsModelFromForm(),
      referenceId: voice.referenceId || '',
      speed: voice.speed || Number(el.ttsDefaultSpeedSelect ? el.ttsDefaultSpeedSelect.value : cfg.speed) || 1.0,
      text: '你好，这是当前音色的语音合成试听效果。',
      previewOnly: true,
    });
    if (reply && reply.ok && reply.mediaUrl) {
      if (el.ttsVoicePreviewLabel) el.ttsVoicePreviewLabel.textContent = `音色试听：${voice.name}`;
      if (el.ttsVoicePreviewWrap) el.ttsVoicePreviewWrap.hidden = false;
      if (el.ttsVoicePreviewAudio) {
        el.ttsVoicePreviewAudio.src = reply.mediaUrl;
        el.ttsVoicePreviewAudio.play().catch(() => {});
      }
    } else if (!reply || !reply.canceled) {
      toast((reply && reply.error && reply.error.message) || '试听失败', null, { isError: true });
    }
  }

  function renderTtsVoiceList() {
    if (!el.ttsVoiceList) return;
    const cfg = getTtsSettings();
    const voices = Array.isArray(cfg.voices) ? cfg.voices : [];
    const frag = document.createDocumentFragment();
    if (!voices.length) {
      const empty = document.createElement('p');
      empty.className = 'muted small';
      empty.style.margin = '4px 0';
      empty.textContent = '暂未添加自定义音色。可以直接在下方填写 Reference ID，或点击右上角「从 Fish Audio 导入」。';
      frag.append(empty);
    }
    for (const v of voices) {
      const row = document.createElement('div');
      row.className = 'custom-tpl-item';
      row.dataset.voiceId = v.id;
      if (editingVoiceId === v.id) row.classList.add('is-editing');

      const main = document.createElement('div');
      main.className = 'custom-tpl-main';
      const titleRow = document.createElement('div');
      titleRow.className = 'custom-tpl-title-row';

      const name = document.createElement('span');
      name.className = 'custom-tpl-name';
      name.textContent = v.name;
      titleRow.append(name);

      if (cfg.defaultVoiceId === v.id) {
        const defBadge = document.createElement('span');
        defBadge.className = 'custom-tpl-badge is-accent';
        defBadge.textContent = '默认';
        titleRow.append(defBadge);
      }
      if (v.speed) {
        const spdBadge = document.createElement('span');
        spdBadge.className = 'custom-tpl-badge';
        spdBadge.textContent = `${Number(v.speed).toFixed(2)}x`;
        titleRow.append(spdBadge);
      }

      const summary = document.createElement('span');
      summary.className = 'custom-tpl-summary';
      const refText = v.referenceId ? `ID: ${v.referenceId}` : '官方默认音色（无 Reference ID）';
      summary.textContent = v.note ? `${v.note} · ${refText}` : refText;
      summary.title = refText;

      main.append(titleRow, summary);

      const actions = document.createElement('div');
      actions.className = 'custom-tpl-actions';

      const previewBtn = document.createElement('button');
      previewBtn.type = 'button';
      previewBtn.className = 'link small';
      previewBtn.textContent = '试听';
      previewBtn.addEventListener('click', () => previewSettingsVoice(v));

      if (cfg.defaultVoiceId !== v.id) {
        const defBtn = document.createElement('button');
        defBtn.type = 'button';
        defBtn.className = 'link small';
        defBtn.textContent = '设为默认';
        defBtn.addEventListener('click', async () => {
          const reply = await api.ttsSaveConfig({ defaultVoiceId: v.id });
          if (reply.ok) {
            state.settings = reply.settings;
            renderTtsVoiceList();
            toast(`已将「${v.name}」设为默认配音音色`);
          }
        });
        actions.append(defBtn);
      }

      const editBtn = document.createElement('button');
      editBtn.type = 'button';
      editBtn.className = 'link small';
      editBtn.dataset.voiceAction = 'edit';
      editBtn.textContent = editingVoiceId === v.id ? '编辑中' : '编辑';
      editBtn.addEventListener('click', () => startEditTtsVoice(v));

      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'link small';
      delBtn.dataset.voiceAction = 'delete';
      delBtn.textContent = '删除';
      delBtn.addEventListener('click', async () => {
        const nextVoices = voices.filter((item) => item.id !== v.id);
        const reply = await api.ttsSaveConfig({ voices: nextVoices });
        if (reply.ok) {
          state.settings = reply.settings;
          if (editingVoiceId === v.id) resetTtsVoiceForm();
          renderTtsVoiceList();
          toast(`已删除音色「${v.name}」`);
        }
      });

      actions.append(previewBtn, editBtn, delBtn);
      row.append(main, actions);
      frag.append(row);
    }
    el.ttsVoiceList.replaceChildren(frag);
  }

  function renderTtsSettings() {
    if (!el.ttsBaseUrlInput) return;
    const cfg = getTtsSettings();
    el.ttsBaseUrlInput.value = cfg.baseUrl || 'https://api.fish.audio';
    el.ttsApiKeyInput.value = '';
    if (el.ttsKeyMaskedTag) el.ttsKeyMaskedTag.textContent = cfg.hasApiKey ? `（已加密保存 ${cfg.apiKeyMasked}）` : '';
    if (el.ttsClearKeyBtn) el.ttsClearKeyBtn.hidden = !cfg.hasApiKey;

    const knownModels = new Set(['s2.1-pro', 's2-pro', 's1', 'speech-1.6', 'speech-1.5']);
    const curModel = cfg.model || 's2.1-pro';
    if (el.ttsModelSelect) {
      if (knownModels.has(curModel)) {
        el.ttsModelSelect.value = curModel;
        if (el.ttsCustomModelInput) {
          el.ttsCustomModelInput.hidden = true;
          el.ttsCustomModelInput.value = '';
        }
      } else {
        el.ttsModelSelect.value = 'custom';
        if (el.ttsCustomModelInput) {
          el.ttsCustomModelInput.hidden = false;
          el.ttsCustomModelInput.value = curModel;
        }
      }
    }
    if (el.ttsDefaultFormatSelect) el.ttsDefaultFormatSelect.value = cfg.format || 'mp3';
    if (el.ttsDefaultSpeedSelect) el.ttsDefaultSpeedSelect.value = String(cfg.speed || 1);
    if (el.ttsDefaultPauseSelect) el.ttsDefaultPauseSelect.value = String(cfg.paragraphPauseSec ?? 0.4);
    if (el.ttsTestStatus) {
      el.ttsTestStatus.textContent = '';
      el.ttsTestStatus.classList.remove('is-ok', 'is-err');
    }
    renderTtsVoiceList();
    renderBgmLibrary();
  }

  async function previewBgmTrack(bgmId, target = 'settings') {
    if (!bgmId) return;
    const reply = await api.ttsPreviewBgm(bgmId);
    if (!reply || !reply.ok || !reply.mediaUrl) {
      toast((reply && reply.error && reply.error.message) || '无法试听该背景音乐', null, { isError: true });
      return;
    }
    if (target === 'dialog') {
      if (el.ttsAudioWrap) el.ttsAudioWrap.hidden = false;
      if (el.ttsAudioLabel) el.ttsAudioLabel.textContent = `背景音乐原曲试听：${reply.name || 'BGM'}`;
      if (el.ttsAudioMeta) el.ttsAudioMeta.textContent = '原曲预览';
      if (el.ttsAudioPlayer) {
        el.ttsAudioPlayer.src = reply.mediaUrl;
        el.ttsAudioPlayer.play().catch(() => {});
      }
      return;
    }
    if (el.ttsVoicePreviewLabel) el.ttsVoicePreviewLabel.textContent = `背景音乐试听：${reply.name || 'BGM'}`;
    if (el.ttsVoicePreviewWrap) el.ttsVoicePreviewWrap.hidden = false;
    if (el.ttsVoicePreviewAudio) {
      el.ttsVoicePreviewAudio.src = reply.mediaUrl;
      el.ttsVoicePreviewAudio.play().catch(() => {});
    }
  }

  function renderBgmLibrary() {
    if (!el.ttsBgmList) return;
    const cfg = getTtsSettings();
    const lib = Array.isArray(cfg.bgmLibrary) ? cfg.bgmLibrary : [];
    const frag = document.createDocumentFragment();
    if (!lib.length) {
      const empty = document.createElement('p');
      empty.className = 'muted small';
      empty.style.margin = '4px 0';
      empty.textContent = '暂未导入背景音乐。点击右上角「导入背景音乐」选择本地音频或视频即可托管入库。';
      frag.append(empty);
    }
    for (const item of lib) {
      const row = document.createElement('div');
      row.className = 'custom-tpl-item';
      row.dataset.bgmId = item.id;
      if (renamingBgmId === item.id) {
        row.classList.add('is-editing');
        const renameWrap = document.createElement('div');
        renameWrap.className = 'tts-bgm-rename-row';
        const input = document.createElement('input');
        input.type = 'text';
        input.className = 'setting-text-input';
        input.value = item.name || '';
        input.placeholder = '输入新的背景音乐名称';
        const saveBtn = document.createElement('button');
        saveBtn.type = 'button';
        saveBtn.className = 'btn btn-primary btn-small';
        saveBtn.textContent = '保存';
        const cancelBtn = document.createElement('button');
        cancelBtn.type = 'button';
        cancelBtn.className = 'btn btn-small';
        cancelBtn.textContent = '取消';
        const commitRename = async () => {
          const nextName = input.value.trim();
          if (!nextName) {
            toast('请输入有效的背景音乐名称');
            return;
          }
          const reply = await api.ttsSaveConfig({ bgmMetaUpdates: [{ id: item.id, name: nextName }] });
          if (reply.ok) {
            state.settings = reply.settings;
            renamingBgmId = '';
            renderBgmLibrary();
            populateTtsBgmSelect();
            toast(`已重命名为「${nextName}」`);
          }
        };
        saveBtn.addEventListener('click', commitRename);
        input.addEventListener('keydown', (e) => {
          if (e.key === 'Enter') {
            e.preventDefault();
            commitRename();
          } else if (e.key === 'Escape') {
            renamingBgmId = '';
            renderBgmLibrary();
          }
        });
        cancelBtn.addEventListener('click', () => {
          renamingBgmId = '';
          renderBgmLibrary();
        });
        renameWrap.append(input, saveBtn, cancelBtn);
        row.append(renameWrap);
        frag.append(row);
        setTimeout(() => input.focus(), 0);
        continue;
      }

      const main = document.createElement('div');
      main.className = 'custom-tpl-main';
      const titleRow = document.createElement('div');
      titleRow.className = 'custom-tpl-title-row';

      const name = document.createElement('span');
      name.className = 'custom-tpl-name';
      name.textContent = item.name;
      titleRow.append(name);

      if (cfg.defaultBgmId === item.id) {
        const defBadge = document.createElement('span');
        defBadge.className = 'custom-tpl-badge is-accent';
        defBadge.textContent = '默认';
        titleRow.append(defBadge);
      }

      const summary = document.createElement('span');
      summary.className = 'custom-tpl-summary';
      const metaParts = [item.durationText || '', item.sizeBytes ? formatBytes(item.sizeBytes) : ''].filter(Boolean);
      summary.textContent = metaParts.join(' · ') || '已托管';
      main.append(titleRow, summary);

      const actions = document.createElement('div');
      actions.className = 'custom-tpl-actions';

      const previewBtn = document.createElement('button');
      previewBtn.type = 'button';
      previewBtn.className = 'link small';
      previewBtn.textContent = '试听';
      previewBtn.addEventListener('click', () => previewBgmTrack(item.id, 'settings'));

      if (cfg.defaultBgmId !== item.id) {
        const defBtn = document.createElement('button');
        defBtn.type = 'button';
        defBtn.className = 'link small';
        defBtn.textContent = '设为默认';
        defBtn.addEventListener('click', async () => {
          const reply = await api.ttsSaveConfig({ defaultBgmId: item.id });
          if (reply.ok) {
            state.settings = reply.settings;
            renderBgmLibrary();
            populateTtsBgmSelect();
            toast(`已将「${item.name}」设为默认背景音乐`);
          }
        });
        actions.append(defBtn);
      }

      const renameBtn = document.createElement('button');
      renameBtn.type = 'button';
      renameBtn.className = 'link small';
      renameBtn.dataset.bgmAction = 'rename';
      renameBtn.textContent = '重命名';
      renameBtn.addEventListener('click', () => {
        renamingBgmId = item.id;
        renderBgmLibrary();
      });

      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'link small';
      delBtn.dataset.bgmAction = 'delete';
      delBtn.textContent = '删除';
      delBtn.addEventListener('click', async () => {
        const reply = await api.ttsDeleteBgm(item.id);
        if (reply && reply.ok) {
          state.settings = reply.settings;
          if (reply.storage) {
            state.storage = reply.storage;
            renderStorageSummary();
          }
          renderBgmLibrary();
          populateTtsBgmSelect();
          toast(`已删除背景音乐「${item.name}」`);
        }
      });

      actions.append(previewBtn, renameBtn, delBtn);
      row.append(main, actions);
      frag.append(row);
    }
    el.ttsBgmList.replaceChildren(frag);
  }

  async function importBgmFiles({ selectInDialog = false } = {}) {
    const reply = await api.ttsImportBgm();
    if (!reply || reply.canceled) return;
    if (!reply.ok) {
      toast((reply.error && reply.error.message) || '导入背景音乐失败', null, { isError: true });
      return;
    }
    state.settings = reply.settings;
    if (reply.storage) {
      state.storage = reply.storage;
      renderStorageSummary();
    }
    renderBgmLibrary();
    const firstImported = Array.isArray(reply.imported) && reply.imported[0] ? reply.imported[0] : null;
    populateTtsBgmSelect(selectInDialog && firstImported ? firstImported.id : '');
    if (selectInDialog && firstImported && el.ttsBgmToggle) {
      el.ttsBgmToggle.checked = true;
      syncTtsBgmPanelVisibility();
      markTtsMixDirty();
    }
    const count = Array.isArray(reply.imported) ? reply.imported.length : 1;
    toast(`已导入 ${count} 首背景音乐到 BGM 库`);
  }

  function populateTtsBgmSelect(preferredId = '') {
    if (!el.ttsBgmSelect) return;
    const cfg = getTtsSettings();
    const lib = Array.isArray(cfg.bgmLibrary) ? cfg.bgmLibrary : [];
    const prev = preferredId || el.ttsBgmSelect.value;
    const frag = document.createDocumentFragment();
    if (!lib.length) {
      const opt = document.createElement('option');
      opt.value = '';
      opt.textContent = '暂无背景音乐（点击右上角「+ 导入音乐」）';
      frag.append(opt);
    } else {
      for (const item of lib) {
        const opt = document.createElement('option');
        opt.value = item.id;
        const dur = item.durationText ? ` · ${item.durationText}` : '';
        opt.textContent = cfg.defaultBgmId === item.id ? `${item.name}（默认）${dur}` : `${item.name}${dur}`;
        frag.append(opt);
      }
    }
    el.ttsBgmSelect.replaceChildren(frag);
    if (prev && lib.some((b) => b.id === prev)) {
      el.ttsBgmSelect.value = prev;
    } else if (cfg.defaultBgmId && lib.some((b) => b.id === cfg.defaultBgmId)) {
      el.ttsBgmSelect.value = cfg.defaultBgmId;
    } else if (lib[0]) {
      el.ttsBgmSelect.value = lib[0].id;
    } else {
      el.ttsBgmSelect.value = '';
    }
    syncTtsBgmPanelVisibility();
  }

  function syncTtsBgmPanelVisibility() {
    const enabled = Boolean(el.ttsBgmToggle && el.ttsBgmToggle.checked);
    if (el.ttsBgmBody) el.ttsBgmBody.hidden = !enabled;
    const hasSelectedTrack = Boolean(el.ttsBgmSelect && el.ttsBgmSelect.value);
    if (el.ttsBgmPreviewTrackBtn) el.ttsBgmPreviewTrackBtn.hidden = !enabled || !hasSelectedTrack;
  }

  function readBgmPayloadFromDialog() {
    const enabled = Boolean(el.ttsBgmToggle && el.ttsBgmToggle.checked);
    const bgmId = el.ttsBgmSelect ? el.ttsBgmSelect.value : '';
    if (!enabled || !bgmId) return { enabled: false, bgmId: '' };
    return {
      enabled: true,
      bgmId,
      volume: Math.max(0.05, Math.min(0.6, (Number(el.ttsBgmVolumeRange ? el.ttsBgmVolumeRange.value : 18) || 18) / 100)),
      ducking: el.ttsBgmDuckingToggle ? el.ttsBgmDuckingToggle.checked : true,
      loop: el.ttsBgmLoopToggle ? el.ttsBgmLoopToggle.checked : true,
      introSec: Number(el.ttsBgmIntroSelect ? el.ttsBgmIntroSelect.value : 0.5) || 0,
      outroSec: Number(el.ttsBgmOutroSelect ? el.ttsBgmOutroSelect.value : 2.0) || 0,
      fadeInSec: Number(el.ttsBgmFadeInSelect ? el.ttsBgmFadeInSelect.value : 1.5) || 0,
      fadeOutSec: Number(el.ttsBgmFadeOutSelect ? el.ttsBgmFadeOutSelect.value : 2.5) || 0,
    };
  }

  function markTtsMixDirty() {
    const hasDry = Boolean(ttsDialogState.lastFull && ttsDialogState.lastFull.dryTempPath);
    ttsDialogState.mixDirty = hasDry;
    if (el.ttsRemixBtn) el.ttsRemixBtn.hidden = !hasDry;
  }

  function cleanTextForTtsPreview(rawText, stripMeta) {
    let text = String(rawText || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
    if (stripMeta) {
      text = text
        .replace(/^\s*\d+\s*\n\s*\d{2}:\d{2}:\d{2}[,.]\d{3}\s*-->\s*\d{2}:\d{2}:\d{2}[,.]\d{3}[^\n]*\n?/gm, '')
        .replace(/^\s*\d{2}:\d{2}:\d{2}[,.]\d{3}\s*-->\s*\d{2}:\d{2}:\d{2}[,.]\d{3}[^\n]*$/gm, '')
        .replace(/(?:\[|\()\s*\d{1,2}:\d{2}(?::\d{2})?\s*(?:\]|\))\s*/g, '')
        .replace(/```[^\n]*\n([\s\S]*?)```/g, '$1')
        .replace(/!\[[^\]]*\]\([^)]+\)/g, '')
        .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
        .replace(/^\s{0,3}#{1,6}\s+/gm, '')
        .replace(/^\s{0,3}>\s?/gm, '')
        .replace(/^\s*[-*_]{3,}\s*$/gm, '')
        .replace(/^\s*[-*+]\s+/gm, '')
        .replace(/\*\*([^*]+)\*\*/g, '$1')
        .replace(/__([^_]+)__/g, '$1')
        .replace(/~~([^~]+)~~/g, '$1')
        .replace(/`([^`]+)`/g, '$1');
    }
    return text
      .split(/\n{2,}/)
      .map((p) => p.split('\n').map((l) => l.replace(/[ \t]+/g, ' ').trim()).filter(Boolean).join('\n'))
      .filter(Boolean)
      .join('\n\n')
      .trim();
  }

  function updateTtsStats() {
    if (!el.ttsStatsText || !el.ttsTextInput) return;
    const raw = el.ttsTextInput.value || '';
    const chars = raw.replace(/\s/g, '').length;
    const speed = Number(el.ttsSpeedRange ? el.ttsSpeedRange.value : 1) || 1;
    const estSec = chars > 0 ? Math.max(1, Math.round(chars / (3.8 * speed))) : 0;
    const estLabel = estSec > 0 ? ` · 预计约 ${formatSecBrief(estSec)}` : '';
    el.ttsStatsText.textContent = `共 ${chars} 字${estLabel}`;
  }

  function renderTtsDialogError(text, actions = []) {
    if (!el.ttsErrorNotice || !el.ttsErrorText || !el.ttsErrorActions) return;
    if (!text) {
      el.ttsErrorNotice.hidden = true;
      el.ttsErrorText.textContent = '';
      el.ttsErrorActions.replaceChildren();
      return;
    }
    el.ttsErrorText.textContent = text;
    const frag = document.createDocumentFragment();
    for (const act of actions) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = act.primary ? 'btn btn-primary btn-small' : 'btn btn-small';
      btn.textContent = act.label;
      btn.addEventListener('click', act.run);
      frag.append(btn);
    }
    el.ttsErrorActions.replaceChildren(frag);
    el.ttsErrorNotice.hidden = false;
  }

  function populateTtsVoiceSelect() {
    if (!el.ttsVoiceSelect) return;
    const cfg = getTtsSettings();
    const voices = Array.isArray(cfg.voices) ? cfg.voices : [];
    const prev = el.ttsVoiceSelect.value;
    const frag = document.createDocumentFragment();
    for (const v of voices) {
      const opt = document.createElement('option');
      opt.value = v.id;
      opt.textContent = cfg.defaultVoiceId === v.id ? `${v.name}（默认）` : v.name;
      frag.append(opt);
    }
    const fallbackOpt = document.createElement('option');
    fallbackOpt.value = '';
    fallbackOpt.textContent = voices.length ? 'Fish Audio 官方默认音色' : 'Fish Audio 官方默认音色（可去设置添加克隆音色）';
    frag.append(fallbackOpt);
    el.ttsVoiceSelect.replaceChildren(frag);
    if (prev && voices.some((v) => v.id === prev)) {
      el.ttsVoiceSelect.value = prev;
    } else if (cfg.defaultVoiceId && voices.some((v) => v.id === cfg.defaultVoiceId)) {
      el.ttsVoiceSelect.value = cfg.defaultVoiceId;
    } else if (voices[0]) {
      el.ttsVoiceSelect.value = voices[0].id;
    } else {
      el.ttsVoiceSelect.value = '';
    }
  }

  function getTtsRawSourceText(source) {
    if (source === 'ai') return aiCtrl.getGeneratedText();
    if (source === 'selection') return ttsDialogState.selectionText || '';
    return state.buffers[state.tab] || (el.editor ? el.editor.textContent : '') || '';
  }

  function syncTtsTextFromSource() {
    const raw = getTtsRawSourceText(ttsDialogState.source);
    const shouldClean = el.ttsCleanToggle ? el.ttsCleanToggle.checked : true;
    if (el.ttsTextInput) el.ttsTextInput.value = cleanTextForTtsPreview(raw, shouldClean);
    updateTtsStats();
  }

  function setTtsBusy(busy, text = '准备合成…', pct = 0) {
    ttsDialogState.running = busy;
    if (el.ttsProgressWrap) el.ttsProgressWrap.hidden = !busy;
    if (el.ttsProgressText && busy) el.ttsProgressText.textContent = text;
    if (el.ttsProgressFill) el.ttsProgressFill.style.width = busy ? `${pct}%` : '0%';
    if (el.ttsPreviewBtn) el.ttsPreviewBtn.disabled = busy;
    if (el.ttsGenerateBtn) el.ttsGenerateBtn.disabled = busy;
    if (el.ttsRemixBtn) el.ttsRemixBtn.disabled = busy;
    if (el.ttsSaveAudioBtn) el.ttsSaveAudioBtn.disabled = busy || !ttsDialogState.lastFull;
  }

  function openTtsDialog(preferredSource = 'editor') {
    if (!el.ttsDialog) return;
    let selectionText = '';
    try {
      const sel = window.getSelection();
      if (sel && sel.rangeCount > 0 && el.editor && el.editor.contains(sel.anchorNode)) {
        selectionText = String(sel.toString() || '').trim();
      }
    } catch {
      selectionText = '';
    }
    const aiText = aiCtrl.getGeneratedText();
    let targetSource = preferredSource;
    if (targetSource === 'ai' && !aiText) targetSource = 'editor';
    if (targetSource === 'selection' && !selectionText) targetSource = 'editor';

    ttsDialogState = {
      source: targetSource,
      selectionText,
      running: false,
      lastFull: null,
      mixDirty: false,
    };

    for (const btn of el.ttsSourceButtons) {
      const src = btn.dataset.ttsSource;
      const disabled = (src === 'ai' && !aiText) || (src === 'selection' && !selectionText);
      btn.disabled = disabled;
      const active = src === targetSource;
      btn.classList.toggle('is-selected', active);
      btn.setAttribute('aria-selected', String(active));
    }

    const cfg = getTtsSettings();
    populateTtsVoiceSelect();
    populateTtsBgmSelect();
    const selectedVoice = (cfg.voices || []).find((v) => v.id === (el.ttsVoiceSelect && el.ttsVoiceSelect.value));
    const initSpeed = (selectedVoice && selectedVoice.speed) || cfg.speed || 1.0;
    if (el.ttsSpeedRange) el.ttsSpeedRange.value = String(initSpeed);
    if (el.ttsSpeedVal) el.ttsSpeedVal.textContent = `${Number(initSpeed).toFixed(2)}x`;
    if (el.ttsPauseSelect) el.ttsPauseSelect.value = String(cfg.paragraphPauseSec ?? 0.4);
    if (el.ttsFormatSelect) el.ttsFormatSelect.value = cfg.format || 'mp3';

    const hasBgmLib = Array.isArray(cfg.bgmLibrary) && cfg.bgmLibrary.length > 0;
    if (el.ttsBgmToggle) el.ttsBgmToggle.checked = Boolean(cfg.bgmEnabled && hasBgmLib);
    const volPct = Math.round((Number(cfg.bgmVolume ?? 0.18) || 0.18) * 100);
    if (el.ttsBgmVolumeRange) el.ttsBgmVolumeRange.value = String(Math.max(5, Math.min(60, volPct)));
    if (el.ttsBgmVolumeVal) el.ttsBgmVolumeVal.textContent = `${Math.max(5, Math.min(60, volPct))}%`;
    if (el.ttsBgmDuckingToggle) el.ttsBgmDuckingToggle.checked = cfg.bgmDucking !== false;
    if (el.ttsBgmLoopToggle) el.ttsBgmLoopToggle.checked = cfg.bgmLoop !== false;
    if (el.ttsBgmIntroSelect) el.ttsBgmIntroSelect.value = String(cfg.bgmIntroSec ?? 0.5);
    if (el.ttsBgmOutroSelect) el.ttsBgmOutroSelect.value = String(cfg.bgmOutroSec ?? 2.0);
    if (el.ttsBgmFadeInSelect) el.ttsBgmFadeInSelect.value = String(cfg.bgmFadeInSec ?? 1.5);
    if (el.ttsBgmFadeOutSelect) el.ttsBgmFadeOutSelect.value = String(cfg.bgmFadeOutSec ?? 2.5);
    syncTtsBgmPanelVisibility();

    renderTtsDialogError('');
    if (el.ttsRemixBtn) el.ttsRemixBtn.hidden = true;
    if (el.ttsAudioWrap) el.ttsAudioWrap.hidden = true;
    if (el.ttsAudioPlayer) {
      el.ttsAudioPlayer.pause();
      el.ttsAudioPlayer.removeAttribute('src');
    }
    setTtsBusy(false);
    syncTtsTextFromSource();

    if (!cfg.hasApiKey) {
      renderTtsDialogError('尚未配置 Fish Audio API Key。请先前往「设置 → 语音合成」填写密钥并配置音色。', [
        {
          label: '去配置 Fish Audio',
          primary: true,
          run: () => {
            el.ttsDialog.close();
            openSettings('tts');
          },
        },
      ]);
    }

    if (!el.ttsDialog.open) el.ttsDialog.showModal();
  }

  async function runTtsSynthesis({ previewOnly = false } = {}) {
    if (ttsDialogState.running) return;
    const cfg = getTtsSettings();
    if (!cfg.hasApiKey) {
      renderTtsDialogError('尚未配置 Fish Audio API Key。请先前往「设置 → 语音合成」填写密钥。', [
        {
          label: '去配置 Fish Audio',
          primary: true,
          run: () => {
            el.ttsDialog.close();
            openSettings('tts');
          },
        },
      ]);
      return;
    }
    const text = (el.ttsTextInput ? el.ttsTextInput.value : '').trim();
    if (!text) {
      toast('请先输入或同步需要生成语音的文稿内容');
      return;
    }

    const bgmPayload = readBgmPayloadFromDialog();
    if (el.ttsBgmToggle && el.ttsBgmToggle.checked && !bgmPayload.bgmId) {
      toast('请先导入或选择一首背景音乐，或取消勾选「附加背景音乐」');
      return;
    }

    const voiceId = el.ttsVoiceSelect ? el.ttsVoiceSelect.value : '';
    const speed = Number(el.ttsSpeedRange ? el.ttsSpeedRange.value : 1) || 1;
    const paragraphPauseSec = Number(el.ttsPauseSelect ? el.ttsPauseSelect.value : 0.4);
    const format = el.ttsFormatSelect ? el.ttsFormatSelect.value : 'mp3';
    const stripMeta = el.ttsCleanToggle ? el.ttsCleanToggle.checked : true;

    // 静默记忆本次 BGM 偏好（不阻塞合成）
    api
      .ttsSaveConfig({
        bgmEnabled: bgmPayload.enabled,
        bgmVolume: bgmPayload.enabled ? bgmPayload.volume : undefined,
        bgmDucking: bgmPayload.enabled ? bgmPayload.ducking : undefined,
        bgmLoop: bgmPayload.enabled ? bgmPayload.loop : undefined,
        bgmIntroSec: bgmPayload.enabled ? bgmPayload.introSec : undefined,
        bgmOutroSec: bgmPayload.enabled ? bgmPayload.outroSec : undefined,
        bgmFadeInSec: bgmPayload.enabled ? bgmPayload.fadeInSec : undefined,
        bgmFadeOutSec: bgmPayload.enabled ? bgmPayload.fadeOutSec : undefined,
      })
      .then((r) => {
        if (r && r.ok && r.settings) state.settings = r.settings;
      })
      .catch(() => {});

    renderTtsDialogError('');
    setTtsBusy(true, previewOnly ? '正在生成试听片段…' : '准备合成完整音频…', 6);
    try {
      const reply = await api.ttsSynthesize({
        text,
        voiceId,
        speed,
        paragraphPauseSec,
        format,
        previewOnly,
        stripTimestamps: stripMeta,
        stripMarkdown: stripMeta,
        bgm: bgmPayload,
      });
      if (reply && reply.ok) {
        if (!previewOnly) {
          ttsDialogState.lastFull = {
            tempPath: reply.tempPath,
            dryTempPath: reply.dryTempPath || '',
            format: reply.format,
            durationText: reply.durationText,
            hasBgm: Boolean(reply.hasBgm),
            voiceName: ((cfg.voices || []).find((v) => v.id === voiceId) || {}).name || '',
          };
          ttsDialogState.mixDirty = false;
          if (el.ttsRemixBtn) el.ttsRemixBtn.hidden = true;
        }
        if (el.ttsAudioWrap) el.ttsAudioWrap.hidden = false;
        if (el.ttsAudioLabel) {
          el.ttsAudioLabel.textContent = previewOnly
            ? reply.hasBgm
              ? '试听片段（含 BGM 混音）'
              : '试听片段（前 60 字）'
            : reply.hasBgm
              ? '完整配音已生成（含 BGM 混音），调整 BGM 可免费重混'
              : '完整配音已生成，可直接试听、附加 BGM 或保存';
        }
        if (el.ttsAudioMeta) {
          const metaParts = [reply.format ? reply.format.toUpperCase() : '', reply.durationText || '', reply.hasBgm ? '含 BGM' : '纯人声'].filter(Boolean);
          el.ttsAudioMeta.textContent = metaParts.join(' · ');
        }
        if (el.ttsAudioPlayer && reply.mediaUrl) {
          el.ttsAudioPlayer.src = reply.mediaUrl;
          el.ttsAudioPlayer.play().catch(() => {});
        }
        if (!previewOnly) toast('完整配音音频已生成，点击「保存音频」即可导出');
      } else if (reply && reply.canceled) {
        toast('已取消语音合成');
      } else {
        const msg = (reply && reply.error && reply.error.message) || '语音合成失败，请检查网络或 Fish Audio 密钥。';
        const actions =
          reply && reply.error && reply.error.code === 'TTS_NOT_CONFIGURED'
            ? [{ label: '去配置 Fish Audio', primary: true, run: () => { el.ttsDialog.close(); openSettings('tts'); } }]
            : [];
        renderTtsDialogError(msg, actions);
      }
    } finally {
      setTtsBusy(false);
    }
  }

  async function remixCurrentTtsAudio() {
    if (ttsDialogState.running || !ttsDialogState.lastFull || !ttsDialogState.lastFull.dryTempPath) return;
    const bgmPayload = readBgmPayloadFromDialog();
    if (el.ttsBgmToggle && el.ttsBgmToggle.checked && !bgmPayload.bgmId) {
      toast('请先导入或选择一首背景音乐，或取消勾选「附加背景音乐」');
      return;
    }
    const format = el.ttsFormatSelect ? el.ttsFormatSelect.value : 'mp3';
    renderTtsDialogError('');
    setTtsBusy(true, bgmPayload.enabled ? '正在本地混音 BGM（不消耗额度）…' : '正在本地封装纯人声（不消耗额度）…', 35);
    try {
      const reply = await api.ttsRemixBgm({
        dryTempPath: ttsDialogState.lastFull.dryTempPath,
        format,
        bgm: bgmPayload,
      });
      if (reply && reply.ok) {
        ttsDialogState.lastFull = {
          ...ttsDialogState.lastFull,
          tempPath: reply.tempPath,
          format: reply.format,
          durationText: reply.durationText,
          hasBgm: Boolean(reply.hasBgm),
        };
        ttsDialogState.mixDirty = false;
        if (el.ttsRemixBtn) el.ttsRemixBtn.hidden = true;
        if (el.ttsAudioWrap) el.ttsAudioWrap.hidden = false;
        if (el.ttsAudioLabel) {
          el.ttsAudioLabel.textContent = reply.hasBgm
            ? '本地重混完成（含 BGM 混音 · 未消耗额度）'
            : '已切换为纯人声干声（未消耗额度）';
        }
        if (el.ttsAudioMeta) {
          const metaParts = [reply.format ? reply.format.toUpperCase() : '', reply.durationText || '', reply.hasBgm ? '含 BGM' : '纯人声'].filter(Boolean);
          el.ttsAudioMeta.textContent = metaParts.join(' · ');
        }
        if (el.ttsAudioPlayer && reply.mediaUrl) {
          el.ttsAudioPlayer.src = reply.mediaUrl;
          el.ttsAudioPlayer.play().catch(() => {});
        }
        toast(reply.hasBgm ? 'BGM 重混完成，可试听或保存' : '已切换为纯人声版本');
      } else if (reply && !reply.canceled) {
        renderTtsDialogError((reply && reply.error && reply.error.message) || '本地混音失败，请稍后重试。');
      }
    } finally {
      setTtsBusy(false);
    }
  }

  function handleTtsProgress(p) {
    if (!p || !ttsDialogState.running) return;
    const pct = Math.max(0, Math.min(100, Number(p.percent) || 0));
    let label = '正在合成语音…';
    if (p.phase === 'synth') {
      label = p.previewOnly
        ? '正在合成试听片段…'
        : p.total > 1
          ? `正在合成第 ${p.current}/${p.total} 段…`
          : '正在合成语音…';
    } else if (p.phase === 'merge') {
      label = '正在插入段间停顿并拼接人声…';
    } else if (p.phase === 'mix') {
      label = '正在混音背景音乐（智能闪避与淡入淡出）…';
    } else if (p.phase === 'done') {
      label = '合成完成';
    }
    if (el.ttsProgressText) el.ttsProgressText.textContent = label;
    if (el.ttsProgressFill) el.ttsProgressFill.style.width = `${pct}%`;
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
    if (el.knowledgeVaultText) {
      el.knowledgeVaultText.textContent = state.settings.knowledgeVaultDir || '未设置（一键同步含 YAML Frontmatter 的 Markdown）';
      el.knowledgeVaultText.title = state.settings.knowledgeVaultDir || '';
    }
    renderStorageSummary();
    renderUpdateSettingsSection();
    renderAccountCards();
    renderAiSettings();
    renderTtsSettings();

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
    resetAiTemplateForm();
    resetTtsVoiceForm();
    renamingBgmId = '';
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
      closeQuickDownloadMenu();
    });
  }
  if (el.quickDownloadMenuBtn) {
    el.quickDownloadMenuBtn.addEventListener('click', (event) => {
      event.stopPropagation();
      toggleQuickDownloadMenu();
    });
  }
  if (el.quickDownloadMenu) {
    el.quickDownloadMenu.addEventListener('click', (event) => event.stopPropagation());
  }
  for (const item of el.quickMenuItems) {
    item.addEventListener('click', () => openQuickDownloadDialog(item.dataset.quickAction));
  }
  for (const btn of el.quickDlAudioFmtButtons) {
    btn.addEventListener('click', () => selectQuickDlAudioFmt(btn.dataset.quickAudioFmt));
  }
  if (el.quickDlStartBtn) {
    el.quickDlStartBtn.addEventListener('click', () => runQuickDownload());
  }
  if (el.quickDlCancelTaskBtn) {
    el.quickDlCancelTaskBtn.addEventListener('click', () => api.cancelAudioExtract());
  }
  if (el.quickDlToTranscriptBtn) {
    el.quickDlToTranscriptBtn.addEventListener('click', () => {
      if (el.quickDownloadDialog && el.quickDownloadDialog.open) el.quickDownloadDialog.close();
      if (quickDlState.input) {
        el.input.value = quickDlState.input;
        syncInputClear();
      }
      el.form.requestSubmit();
    });
  }
  if (el.quickDownloadDialog) {
    el.quickDownloadDialog.addEventListener('cancel', () => {
      if (quickDlState.downloading) api.cancelAudioExtract();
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
  for (const btn of el.mediaTabButtons) {
    btn.addEventListener('click', () => {
      if (btn.disabled) return;
      selectMediaTab(btn.dataset.mediaTab);
      if (btn.dataset.mediaTab === 'video') probeCurrentResultStreams(false);
    });
  }
  if (el.videoRefreshStreamsBtn) {
    el.videoRefreshStreamsBtn.addEventListener('click', () => probeCurrentResultStreams(true));
  }
  if (el.videoWatermarkMode) {
    el.videoWatermarkMode.addEventListener('change', syncVideoDownloadButtonLabel);
  }
  if (el.videoStartDownloadBtn) {
    el.videoStartDownloadBtn.addEventListener('click', () => startResultVideoDownload());
  }
  for (const btn of el.audioFormatButtons) {
    btn.addEventListener('click', () => selectAudioFormat(btn.dataset.audioFormat));
  }
  if (el.audioStartDownloadBtn) {
    el.audioStartDownloadBtn.addEventListener('click', () => startResultAudioDownload());
  }
  if (el.imagesOnlyDownloadBtn) {
    el.imagesOnlyDownloadBtn.addEventListener('click', () => startResultImagesDownload());
  }
  if (el.addTagBtn && el.tagInput) {
    el.addTagBtn.addEventListener('click', () => {
      el.addTagBtn.hidden = true;
      el.tagInput.hidden = false;
      el.tagInput.focus();
    });
    el.tagInput.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') {
        event.preventDefault();
        commitInlineTag();
      } else if (event.key === 'Escape') {
        event.stopPropagation();
        el.tagInput.value = '';
        el.tagInput.hidden = true;
        el.addTagBtn.hidden = false;
      }
    });
    el.tagInput.addEventListener('blur', commitInlineTag);
  }
  if (el.bundleStartDownloadBtn) {
    el.bundleStartDownloadBtn.addEventListener('click', () => startResultBundleDownload());
  }
  if (el.syncVaultBtn) {
    el.syncVaultBtn.addEventListener('click', async () => {
      if (!state.historyId) {
        toast('当前文稿尚未保存至历史记录');
        return;
      }
      closeAudioDownloadPopover();
      const reply = await api.syncToVault({ id: state.historyId, body: (state.buffers && state.buffers[state.tab]) || '' });
      if (reply && reply.ok) {
        if (reply.settings) state.settings = reply.settings;
        toast(`已同步至知识库：${reply.filename}`, { label: '在文件夹中显示', run: () => api.showInFolder(reply.filePath) });
      } else if (reply && !reply.canceled) {
        toast((reply.error && reply.error.message) || '同步到知识库失败', null, { isError: true });
      }
    });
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
        toast(`按 ${pasteKey} 粘贴 B 站视频、多 P、合集或收藏夹链接即可提取`);
      } else if (hint === 'douyin') {
        const logged = Boolean(state.platforms && state.platforms.douyin && state.platforms.douyin.loggedIn);
        toast(
          logged ? `按 ${pasteKey} 粘贴抖音分享口令或短链即可提取` : `按 ${pasteKey} 粘贴抖音分享口令即可提取（如遇验证可先登录抖音）`,
          logged ? null : { label: '管理账号', run: () => openSettings('accounts') },
        );
      } else if (hint === 'xiaohongshu') {
        const logged = Boolean(state.platforms && state.platforms.xiaohongshu && state.platforms.xiaohongshu.loggedIn);
        toast(
          logged ? `按 ${pasteKey} 粘贴小红书视频或图文分享链接即可提取` : `按 ${pasteKey} 粘贴小红书分享链接即可提取（建议先登录小红书账号）`,
          logged ? null : { label: '去登录', run: () => openSettings('accounts') },
        );
      } else if (hint === 'kuaishou') {
        const logged = Boolean(state.platforms && state.platforms.kuaishou && state.platforms.kuaishou.loggedIn);
        toast(
          logged ? `按 ${pasteKey} 粘贴快手分享口令或短链即可提取` : `按 ${pasteKey} 粘贴快手分享链接即可提取（遇风控可登录快手）`,
          logged ? null : { label: '管理账号', run: () => openSettings('accounts') },
        );
      } else if (hint === 'weixin') {
        const logged = Boolean(state.platforms && state.platforms.weixin && state.platforms.weixin.loggedIn);
        toast(
          logged
            ? `按 ${pasteKey} 粘贴微信公众号文章或视频号创作者助手链接即可提取`
            : `按 ${pasteKey} 粘贴公众号文章链接即可直提；创作者后台视频号作品可先扫码登录`,
          logged ? null : { label: '管理账号', run: () => openSettings('accounts') },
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
    const isCol = Boolean(state.pendingCollection);
    const baseInput = state.pendingPagesInput || el.input.value.trim();
    const tasks = checked.map((box) =>
      isCol
        ? {
            kind: 'url',
            input: box.value,
            label: (box.dataset.part || box.value).slice(0, 48),
            forceWhisper: el.forceWhisper.checked,
            language: state.settings.language,
            hotwords: state.settings.hotwords,
          }
        : {
            kind: 'url',
            input: baseInput,
            page: Number(box.value),
            label: `P${box.value} ${box.dataset.part || ''}`.trim(),
            forceWhisper: el.forceWhisper.checked,
            language: state.settings.language,
            hotwords: state.settings.hotwords,
          },
    );
    const reply = await api.queueEnqueue(tasks);
    if (reply.ok) {
      toast(`已将 ${reply.count} ${isCol ? '个视频' : '个分 P'}加入批量队列`);
      queueCtrl.open();
    }
  }
  el.extractPagesBatchBtn.addEventListener('click', enqueueCheckedPages);
  el.extractPageBtn.addEventListener('click', () => {
    const checked = $$('#pageList input[type="checkbox"]:checked');
    if (!checked.length) return;
    if (checked.length >= 2) {
      enqueueCheckedPages();
    } else if (state.pendingCollection) {
      el.input.value = checked[0].value;
      syncClearButton();
      start(null);
    } else {
      start(Number(checked[0].value));
    }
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
      playerCtrl.jumpToTimestamp(state.result, sec, { historyId: state.historyId, preferExternal: event.shiftKey });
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
  if (el.pickKnowledgeVaultBtn) {
    el.pickKnowledgeVaultBtn.addEventListener('click', async () => {
      const reply = await api.pickKnowledgeVault();
      if (reply && reply.ok && reply.settings) {
        state.settings = reply.settings;
        if (el.knowledgeVaultText) {
          el.knowledgeVaultText.textContent = state.settings.knowledgeVaultDir || '未设置（一键同步含 YAML Frontmatter 的 Markdown）';
          el.knowledgeVaultText.title = state.settings.knowledgeVaultDir || '';
        }
        toast('已更新 Obsidian / 本地知识库目录');
      }
    });
  }
  function renderUpdateNotes(notes) {
    if (!el.updateReleaseNotes) return;
    const text = String(notes || '').trim();
    const frag = document.createDocumentFragment();
    if (!text) {
      const p = document.createElement('p');
      p.className = 'update-notes-p muted';
      p.textContent = '本次发布未附带详细更新说明，可前往 GitHub 查看完整提交记录。';
      frag.append(p);
      el.updateReleaseNotes.replaceChildren(frag);
      return;
    }

    const lines = text.split('\n');
    let listEl = null;
    const flushList = () => {
      if (listEl) {
        frag.append(listEl);
        listEl = null;
      }
    };

    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line) {
        flushList();
        continue;
      }
      if (/^#{1,4}\s+/.test(line)) {
        flushList();
        const h = document.createElement('h4');
        h.className = 'update-notes-heading';
        h.textContent = line.replace(/^#{1,4}\s+/, '');
        frag.append(h);
        continue;
      }
      if (/^[-*•]\s+/.test(line)) {
        if (!listEl) {
          listEl = document.createElement('ul');
          listEl.className = 'update-notes-list';
        }
        const li = document.createElement('li');
        li.textContent = line.replace(/^[-*•]\s+/, '');
        listEl.append(li);
        continue;
      }
      flushList();
      const p = document.createElement('p');
      p.className = 'update-notes-p';
      p.textContent = line;
      frag.append(p);
    }
    flushList();
    el.updateReleaseNotes.replaceChildren(frag);
  }

  function formatUpdateDate(iso) {
    if (!iso) return '';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '';
    return `发布于 ${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  }

  function renderUpdateSettingsSection() {
    const updCfg = (state.settings && state.settings.update) || {};
    if (el.updateTokenMaskedTag) {
      el.updateTokenMaskedTag.textContent = updCfg.hasToken ? `（已加密保存 ${updCfg.tokenMasked}）` : '';
    }
    if (el.updateClearTokenBtn) {
      el.updateClearTokenBtn.hidden = !updCfg.hasToken;
    }
    const u = state.update;
    if (el.settingsUpdateStatusText) {
      if (!u || u.status === 'idle') {
        el.settingsUpdateStatusText.textContent = `当前版本 v${state.version || '0.0.0'} · 默认免配置检查公开分发源，支持一键重启替换`;
      } else if (u.status === 'checking') {
        el.settingsUpdateStatusText.textContent = '正在检查 GitHub Releases 最新版本…';
      } else if (u.status === 'up-to-date') {
        el.settingsUpdateStatusText.textContent = `已是最新版本（v${u.currentVersion || state.version}）`;
      } else if (u.status === 'available') {
        el.settingsUpdateStatusText.textContent = `发现新版本 v${u.latestVersion}（当前 v${u.currentVersion}）`;
      } else if (u.status === 'downloading') {
        const pct = u.progress && Number.isFinite(u.progress.percent) ? `${Math.round(u.progress.percent)}%` : '下载中';
        el.settingsUpdateStatusText.textContent = `正在下载 v${u.latestVersion} 更新包（${pct}）…`;
      } else if (u.status === 'verifying') {
        el.settingsUpdateStatusText.textContent = `正在校验 v${u.latestVersion} 安装包完整性…`;
      } else if (u.status === 'ready') {
        el.settingsUpdateStatusText.textContent = `v${u.latestVersion} 已准备就绪，可重启并更新`;
      } else if (u.status === 'installing') {
        el.settingsUpdateStatusText.textContent = '正在启动更新助手，应用即将退出并替换…';
      } else if (u.status === 'error') {
        el.settingsUpdateStatusText.textContent = u.errorMessage || '检查或下载更新失败';
      }
    }
    if (el.settingsCheckUpdateBtn) {
      const checking = u && u.status === 'checking';
      el.settingsCheckUpdateBtn.disabled = Boolean(checking);
      if (checking) el.settingsCheckUpdateBtn.textContent = '检查中…';
      else if (u && u.hasUpdate) el.settingsCheckUpdateBtn.textContent = u.status === 'ready' ? '去更新' : '查看新版';
      else el.settingsCheckUpdateBtn.textContent = '检查更新';
    }
    if (el.headerCheckUpdateBtn) {
      el.headerCheckUpdateBtn.disabled = Boolean(u && u.status === 'checking');
      el.headerCheckUpdateBtn.textContent = u && u.status === 'checking' ? '检查中…' : '检查更新';
    }
  }

  function renderUpdateUi() {
    const u = state.update;
    const hasPendingUpdate = Boolean(u && u.hasUpdate && u.latestVersion);
    if (el.updateDot) el.updateDot.hidden = !hasPendingUpdate;
    if (el.updateAvailableBtn) {
      if (hasPendingUpdate) {
        el.updateAvailableBtn.textContent = u.status === 'ready' ? `v${u.latestVersion} 就绪 · 更新 →` : `发现新版 v${u.latestVersion} →`;
        el.updateAvailableBtn.hidden = false;
      } else {
        el.updateAvailableBtn.hidden = true;
      }
    }
    renderUpdateSettingsSection();
    if (!el.updateDialog || !u) return;

    const isError = u.status === 'error';
    const isAuthIssue = u.errorCode === 'PRIVATE_OR_NOT_FOUND' || u.errorCode === 'AUTH_FAILED';
    el.updateDialogTitle.textContent = isError && !u.hasUpdate ? '检查更新失败' : u.status === 'ready' ? '更新已准备就绪' : '发现新版本';
    el.updateVersionCompare.textContent = u.hasUpdate && u.latestVersion ? `v${u.currentVersion} → v${u.latestVersion}` : `v${u.currentVersion || state.version}`;
    el.updatePublishedAt.textContent = formatUpdateDate(u.publishedAt);
    el.updateOpenReleaseBtn.hidden = !u.releaseUrl;
    renderUpdateNotes(u.notes);

    const showProgress = u.status === 'downloading' || u.status === 'verifying' || u.status === 'ready';
    el.updateProgressWrap.hidden = !showProgress;
    if (showProgress) {
      const p = u.progress || {};
      const pct = u.status === 'ready' || u.status === 'verifying' ? 100 : Math.max(0, Math.min(100, Number(p.percent) || 0));
      el.updateProgressFill.style.width = `${pct}%`;
      if (u.status === 'verifying') {
        el.updateProgressText.textContent = '正在校验安装包 SHA-256 完整性…';
        el.updateProgressMeta.textContent = p.total ? formatBytes(p.total) : '';
      } else if (u.status === 'ready') {
        el.updateProgressText.textContent = u.verified ? '下载完成，SHA-256 校验通过' : '安装包下载完成';
        el.updateProgressMeta.textContent = p.total ? formatBytes(p.total) : '';
      } else {
        const speedText = p.bytesPerSec > 0 ? ` · ${formatBytes(p.bytesPerSec)}/s` : '';
        el.updateProgressText.textContent = `正在下载更新包（${Math.round(pct)}%）${speedText}`;
        el.updateProgressMeta.textContent = p.total > 0 ? `${formatBytes(p.received || 0)} / ${formatBytes(p.total)}` : formatBytes(p.received || 0);
      }
    }

    let alertMsg = '';
    let alertClass = '';
    let showOpenSettings = false;
    if (isError && u.errorMessage) {
      alertMsg = u.errorMessage;
      alertClass = 'is-err';
      showOpenSettings = isAuthIssue;
    } else if (u.status === 'ready' && !u.canAutoInstall && u.installReason) {
      alertMsg = u.installReason;
    } else if (u.hasUpdate && !u.asset) {
      alertMsg = '当前 Release 未附带适用于本机系统的安装包，请前往 GitHub 发布页手动下载。';
    }
    el.updateAlertBox.hidden = !alertMsg;
    el.updateAlertBox.classList.remove('is-err', 'is-ok');
    if (alertClass) el.updateAlertBox.classList.add(alertClass);
    el.updateAlertText.textContent = alertMsg;
    el.updateOpenSettingsBtn.hidden = !showOpenSettings;

    const busyDl = u.status === 'downloading' || u.status === 'verifying';
    const installing = u.status === 'installing';
    el.updateCancelDlBtn.hidden = !busyDl;
    el.updateSecondaryBtn.textContent = busyDl ? '后台继续' : u.status === 'ready' ? '稍后重启' : '稍后再说';
    el.updateSecondaryBtn.disabled = installing;

    if (!u.hasUpdate) {
      el.updatePrimaryBtn.hidden = false;
      el.updatePrimaryBtn.disabled = u.status === 'checking';
      el.updatePrimaryBtn.textContent = u.status === 'checking' ? '检查中…' : '重新检查';
    } else if (!u.asset && u.releaseUrl) {
      el.updatePrimaryBtn.hidden = false;
      el.updatePrimaryBtn.disabled = false;
      el.updatePrimaryBtn.textContent = '前往 GitHub 下载';
    } else if (busyDl) {
      el.updatePrimaryBtn.hidden = false;
      el.updatePrimaryBtn.disabled = true;
      el.updatePrimaryBtn.textContent = u.status === 'verifying' ? '正在校验…' : '下载中…';
    } else if (u.status === 'ready') {
      el.updatePrimaryBtn.hidden = false;
      el.updatePrimaryBtn.disabled = false;
      el.updatePrimaryBtn.textContent = u.canAutoInstall ? '立即重启并更新' : '打开安装包';
    } else if (installing) {
      el.updatePrimaryBtn.hidden = false;
      el.updatePrimaryBtn.disabled = true;
      el.updatePrimaryBtn.textContent = '正在重启更新…';
    } else {
      el.updatePrimaryBtn.hidden = false;
      el.updatePrimaryBtn.disabled = !u.asset;
      const sizePart = u.asset && u.asset.size > 0 ? `（${formatBytes(u.asset.size)}）` : '';
      el.updatePrimaryBtn.textContent = isError ? `重试下载${sizePart}` : `立即下载更新${sizePart}`;
    }
  }

  function openUpdateDialog() {
    renderUpdateUi();
    if (el.updateDialog && !el.updateDialog.open) el.updateDialog.showModal();
  }

  async function triggerCheckUpdate({ silent = false, openDialogOnUpdate = true, force = true } = {}) {
    if (typeof api.checkUpdate !== 'function') return null;
    try {
      const info = await api.checkUpdate({ force });
      if (info && typeof info === 'object') {
        state.update = info;
        renderUpdateUi();
      }
      if (!info) return null;
      if (info.hasUpdate && info.latestVersion) {
        if (openDialogOnUpdate) openUpdateDialog();
        return info;
      }
      if (!silent) {
        if (info.status === 'error') {
          if (info.errorCode === 'PRIVATE_OR_NOT_FOUND' || info.errorCode === 'AUTH_FAILED') {
            openUpdateDialog();
          } else {
            toast(info.errorMessage || '检查更新失败', null, { isError: true });
          }
        } else {
          toast(`当前已是最新版本 v${info.currentVersion || state.version}`);
        }
      }
      return info;
    } catch (err) {
      if (!silent) toast((err && err.message) || '检查更新失败', null, { isError: true });
      return null;
    }
  }

  if (el.updateAvailableBtn) {
    el.updateAvailableBtn.addEventListener('click', () => {
      if (el.settingsDialog && el.settingsDialog.open) el.settingsDialog.close();
      openUpdateDialog();
    });
  }
  if (el.headerCheckUpdateBtn) {
    el.headerCheckUpdateBtn.addEventListener('click', () => {
      if (state.update && state.update.hasUpdate) {
        if (el.settingsDialog && el.settingsDialog.open) el.settingsDialog.close();
        openUpdateDialog();
        return;
      }
      triggerCheckUpdate({ silent: false, openDialogOnUpdate: true, force: true });
    });
  }
  if (el.settingsCheckUpdateBtn) {
    el.settingsCheckUpdateBtn.addEventListener('click', () => {
      if (state.update && state.update.hasUpdate) {
        if (el.settingsDialog && el.settingsDialog.open) el.settingsDialog.close();
        openUpdateDialog();
        return;
      }
      triggerCheckUpdate({ silent: false, openDialogOnUpdate: true, force: true });
    });
  }
  if (el.updateSaveTokenBtn) {
    el.updateSaveTokenBtn.addEventListener('click', async () => {
      const raw = (el.updateTokenInput.value || '').trim();
      if (!raw) {
        toast('请先输入 GitHub Token', null, { isError: true });
        return;
      }
      const reply = await api.saveUpdateConfig({ token: raw });
      if (reply && reply.ok) {
        state.settings = reply.settings;
        el.updateTokenInput.value = '';
        renderUpdateSettingsSection();
        toast('已加密保存 GitHub Token');
      } else {
        toast((reply && reply.error && reply.error.message) || '保存失败', null, { isError: true });
      }
    });
  }
  if (el.updateClearTokenBtn) {
    el.updateClearTokenBtn.addEventListener('click', async () => {
      const reply = await api.saveUpdateConfig({ clearToken: true });
      if (reply && reply.ok) {
        state.settings = reply.settings;
        if (el.updateTokenInput) el.updateTokenInput.value = '';
        renderUpdateSettingsSection();
        toast('已清除 GitHub Token');
      }
    });
  }
  if (el.updateOpenReleaseBtn) {
    el.updateOpenReleaseBtn.addEventListener('click', () => {
      if (state.update && state.update.releaseUrl) api.openExternal(state.update.releaseUrl);
    });
  }
  if (el.updateOpenSettingsBtn) {
    el.updateOpenSettingsBtn.addEventListener('click', async () => {
      if (el.updateDialog && el.updateDialog.open) el.updateDialog.close();
      await openSettings('general');
      if (el.updateTokenAdvanced) el.updateTokenAdvanced.open = true;
      if (el.updateTokenInput) {
        el.updateTokenInput.scrollIntoView({ block: 'center' });
        el.updateTokenInput.focus();
      }
    });
  }
  if (el.updateSecondaryBtn) {
    el.updateSecondaryBtn.addEventListener('click', () => {
      if (el.updateDialog && el.updateDialog.open) el.updateDialog.close();
    });
  }
  if (el.updateCancelDlBtn) {
    el.updateCancelDlBtn.addEventListener('click', () => {
      api.cancelUpdateDownload();
      toast('已暂停下载（保留进度，下次可断点续传）');
    });
  }
  if (el.updatePrimaryBtn) {
    el.updatePrimaryBtn.addEventListener('click', async () => {
      const u = state.update;
      if (!u || !u.hasUpdate) {
        await triggerCheckUpdate({ silent: false, openDialogOnUpdate: true, force: true });
        return;
      }
      if (!u.asset && u.releaseUrl) {
        api.openExternal(u.releaseUrl);
        return;
      }
      if (u.status === 'ready') {
        if (u.canAutoInstall && (state.busy || state.queueRunning)) {
          if (!window.confirm('当前还有正在处理的提取或队列任务，立即重启更新将会中断它们，确认继续吗？')) return;
        }
        const reply = await api.installUpdate();
        if (reply && reply.ok && reply.mode === 'manual') {
          toast('已打开更新安装包，请按提示完成覆盖安装');
          if (el.updateDialog && el.updateDialog.open) el.updateDialog.close();
        } else if (reply && !reply.ok) {
          toast((reply.error && reply.error.message) || '启动更新失败', null, { isError: true });
        }
        return;
      }
      const dl = await api.downloadUpdate();
      if (dl && !dl.ok && !dl.canceled) {
        toast((dl.error && dl.error.message) || '下载失败', null, { isError: true });
      }
    });
  }
  // 启动 5 秒后静默检查一次新版本（克制展示微标，不弹打扰窗）
  setTimeout(() => {
    triggerCheckUpdate({ silent: true, openDialogOnUpdate: false, force: false });
  }, 5000);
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
  const bindThirdPartyAccountButtons = (key, label, loginBtn, logoutBtn) => {
    if (loginBtn) loginBtn.addEventListener('click', () => triggerPlatformLogin(key));
    if (logoutBtn) {
      logoutBtn.addEventListener('click', async () => {
        platformHintNote[key] = '';
        const reply = await api.platformLogout(key);
        if (reply && reply.platforms) state.platforms = reply.platforms;
        renderAccountCards();
        toast(`已清除${label}登录态`);
      });
    }
  };
  bindThirdPartyAccountButtons('douyin', '抖音', el.accDouyinLoginBtn, el.accDouyinLogoutBtn);
  bindThirdPartyAccountButtons('xiaohongshu', '小红书', el.accXhsLoginBtn, el.accXhsLogoutBtn);
  bindThirdPartyAccountButtons('kuaishou', '快手', el.accKsLoginBtn, el.accKsLogoutBtn);
  bindThirdPartyAccountButtons('weixin', '视频号创作者助手', el.accWxLoginBtn, el.accWxLogoutBtn);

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
    const hint = el.newTplHint ? el.newTplHint.value.trim() : '';
    const prompt = el.newTplPrompt.value.trim();
    if (!name || !prompt) {
      toast('请填写模板名称与提示词要求');
      return;
    }
    const aiCfg = state.settings.ai || {};
    if (editingAiTpl && editingAiTpl.isBuiltin) {
      const prevOverrides = aiCfg.builtinOverrides && typeof aiCfg.builtinOverrides === 'object' ? aiCfg.builtinOverrides : {};
      const nextOverrides = {
        ...prevOverrides,
        [editingAiTpl.id]: { name, hint, prompt },
      };
      const reply = await api.aiSaveConfig({ builtinOverrides: nextOverrides });
      if (reply.ok) {
        state.settings = reply.settings;
        resetAiTemplateForm();
        renderAiTemplateList();
        aiCtrl.renderTemplates();
        toast(`已更新预设模板「${name}」`);
      }
      return;
    }
    const prev = Array.isArray(aiCfg.customTemplates) ? aiCfg.customTemplates : [];
    let nextList;
    if (editingAiTpl && !editingAiTpl.isBuiltin) {
      nextList = prev.map((t) =>
        t.id === editingAiTpl.id ? { ...t, name, hint: hint || '自定义模板', prompt } : t,
      );
    } else {
      nextList = [...prev, { id: `custom-${Date.now()}`, name, hint: hint || '自定义模板', prompt, chunkable: false }];
    }
    const wasEditing = Boolean(editingAiTpl);
    const reply = await api.aiSaveConfig({ customTemplates: nextList });
    if (reply.ok) {
      state.settings = reply.settings;
      resetAiTemplateForm();
      renderAiTemplateList();
      aiCtrl.renderTemplates();
      toast(wasEditing ? `已更新自定义模板「${name}」` : '已添加自定义模板');
    }
  });
  if (el.cancelEditTplBtn) {
    el.cancelEditTplBtn.addEventListener('click', () => {
      resetAiTemplateForm();
      renderAiTemplateList();
    });
  }
  if (el.resetBuiltinTplBtn) {
    el.resetBuiltinTplBtn.addEventListener('click', async () => {
      const reply = await api.aiSaveConfig({ resetBuiltinTemplates: true });
      if (reply.ok) {
        state.settings = reply.settings;
        if (editingAiTpl && editingAiTpl.isBuiltin) resetAiTemplateForm();
        renderAiTemplateList();
        aiCtrl.renderTemplates();
        toast('已恢复全部默认预设模板');
      }
    });
  }

  /* ── 语音合成（Fish Audio TTS）事件绑定 ─────────── */

  if (el.ttsOpenBtn) el.ttsOpenBtn.addEventListener('click', () => openTtsDialog('editor'));
  if (el.ttsOpenSettingsBtn) {
    el.ttsOpenSettingsBtn.addEventListener('click', () => {
      if (el.ttsDialog && el.ttsDialog.open) el.ttsDialog.close();
      openSettings('tts');
    });
  }
  for (const btn of el.ttsSourceButtons) {
    btn.addEventListener('click', () => {
      if (btn.disabled) return;
      ttsDialogState.source = btn.dataset.ttsSource || 'editor';
      for (const b of el.ttsSourceButtons) {
        const active = b === btn;
        b.classList.toggle('is-selected', active);
        b.setAttribute('aria-selected', String(active));
      }
      syncTtsTextFromSource();
    });
  }
  if (el.ttsCleanToggle) el.ttsCleanToggle.addEventListener('change', syncTtsTextFromSource);
  if (el.ttsResetTextBtn) el.ttsResetTextBtn.addEventListener('click', syncTtsTextFromSource);
  if (el.ttsTextInput) el.ttsTextInput.addEventListener('input', updateTtsStats);
  if (el.ttsSpeedRange) {
    el.ttsSpeedRange.addEventListener('input', () => {
      if (el.ttsSpeedVal) el.ttsSpeedVal.textContent = `${Number(el.ttsSpeedRange.value).toFixed(2)}x`;
      updateTtsStats();
    });
  }
  if (el.ttsVoiceSelect) {
    el.ttsVoiceSelect.addEventListener('change', () => {
      const cfg = getTtsSettings();
      const chosen = (cfg.voices || []).find((v) => v.id === el.ttsVoiceSelect.value);
      if (chosen && chosen.speed && el.ttsSpeedRange) {
        el.ttsSpeedRange.value = String(chosen.speed);
        if (el.ttsSpeedVal) el.ttsSpeedVal.textContent = `${Number(chosen.speed).toFixed(2)}x`;
        updateTtsStats();
      }
    });
  }
  if (el.ttsPreviewBtn) el.ttsPreviewBtn.addEventListener('click', () => runTtsSynthesis({ previewOnly: true }));
  if (el.ttsGenerateBtn) el.ttsGenerateBtn.addEventListener('click', () => runTtsSynthesis({ previewOnly: false }));
  if (el.ttsRemixBtn) el.ttsRemixBtn.addEventListener('click', remixCurrentTtsAudio);
  if (el.ttsCancelBtn) el.ttsCancelBtn.addEventListener('click', () => api.ttsCancel());
  if (el.ttsBgmToggle) {
    el.ttsBgmToggle.addEventListener('change', () => {
      syncTtsBgmPanelVisibility();
      markTtsMixDirty();
    });
  }
  if (el.ttsBgmSelect) {
    el.ttsBgmSelect.addEventListener('change', () => {
      syncTtsBgmPanelVisibility();
      markTtsMixDirty();
    });
  }
  if (el.ttsBgmVolumeRange) {
    el.ttsBgmVolumeRange.addEventListener('input', () => {
      if (el.ttsBgmVolumeVal) el.ttsBgmVolumeVal.textContent = `${el.ttsBgmVolumeRange.value}%`;
      markTtsMixDirty();
    });
  }
  for (const bgmCtrl of [
    el.ttsBgmDuckingToggle,
    el.ttsBgmLoopToggle,
    el.ttsBgmIntroSelect,
    el.ttsBgmOutroSelect,
    el.ttsBgmFadeInSelect,
    el.ttsBgmFadeOutSelect,
    el.ttsFormatSelect,
  ]) {
    if (bgmCtrl) bgmCtrl.addEventListener('change', markTtsMixDirty);
  }
  if (el.ttsBgmQuickImportBtn) {
    el.ttsBgmQuickImportBtn.addEventListener('click', () => importBgmFiles({ selectInDialog: true }));
  }
  if (el.ttsBgmPreviewTrackBtn) {
    el.ttsBgmPreviewTrackBtn.addEventListener('click', () => {
      const id = el.ttsBgmSelect ? el.ttsBgmSelect.value : '';
      if (id) previewBgmTrack(id, 'dialog');
    });
  }
  if (el.ttsImportBgmBtn) {
    el.ttsImportBgmBtn.addEventListener('click', () => importBgmFiles({ selectInDialog: false }));
  }
  if (el.ttsSaveAudioBtn) {
    el.ttsSaveAudioBtn.addEventListener('click', async () => {
      if (!ttsDialogState.lastFull) return;
      if (ttsDialogState.mixDirty && ttsDialogState.lastFull.dryTempPath) {
        await remixCurrentTtsAudio();
        if (ttsDialogState.mixDirty || !ttsDialogState.lastFull) return;
      }
      const title = (state.result && state.result.video && state.result.video.title) || '文稿';
      const reply = await api.ttsSaveAudio({
        tempPath: ttsDialogState.lastFull.tempPath,
        format: ttsDialogState.lastFull.format,
        title,
        voiceName: ttsDialogState.lastFull.voiceName,
        hasBgm: Boolean(ttsDialogState.lastFull.hasBgm),
      });
      if (reply && reply.ok) {
        toast(`配音已保存：${reply.filePath}`, { label: '在文件夹中显示', run: () => api.showInFolder(reply.filePath) });
      } else if (reply && !reply.canceled) {
        toast((reply.error && reply.error.message) || '保存音频失败', null, { isError: true });
      }
    });
  }
  if (el.ttsDialog) {
    el.ttsDialog.addEventListener('close', () => {
      if (el.ttsDialog.open) return;
      if (el.ttsAudioPlayer) el.ttsAudioPlayer.pause();
      if (ttsDialogState.running) api.ttsCancel();
    });
  }

  async function saveTtsConfigFromForm() {
    const patch = {
      baseUrl: (el.ttsBaseUrlInput ? el.ttsBaseUrlInput.value.trim() : '') || 'https://api.fish.audio',
      model: resolveSelectedTtsModelFromForm(),
      format: el.ttsDefaultFormatSelect ? el.ttsDefaultFormatSelect.value : 'mp3',
      speed: Number(el.ttsDefaultSpeedSelect ? el.ttsDefaultSpeedSelect.value : 1) || 1,
      paragraphPauseSec: Number(el.ttsDefaultPauseSelect ? el.ttsDefaultPauseSelect.value : 0.4),
    };
    const keyVal = el.ttsApiKeyInput ? el.ttsApiKeyInput.value.trim() : '';
    if (keyVal) patch.apiKey = keyVal;
    const reply = await api.ttsSaveConfig(patch);
    if (reply.ok) {
      state.settings = reply.settings;
      if (el.ttsApiKeyInput) el.ttsApiKeyInput.value = '';
      renderTtsSettings();
    }
    return reply;
  }

  async function testTtsConfigFromForm() {
    if (!el.ttsTestStatus) return;
    el.ttsTestStatus.textContent = '正在测试 Fish Audio 连接…';
    el.ttsTestStatus.classList.remove('is-ok', 'is-err');
    const reply = await api.ttsTest({
      baseUrl: (el.ttsBaseUrlInput ? el.ttsBaseUrlInput.value.trim() : '') || 'https://api.fish.audio',
      apiKey: el.ttsApiKeyInput ? el.ttsApiKeyInput.value.trim() : '',
    });
    if (reply.ok) {
      el.ttsTestStatus.textContent = reply.message || '连接成功';
      el.ttsTestStatus.classList.add('is-ok');
    } else {
      el.ttsTestStatus.textContent = (reply.error && reply.error.message) || '连接失败';
      el.ttsTestStatus.classList.add('is-err');
    }
  }

  if (el.ttsModelSelect) {
    el.ttsModelSelect.addEventListener('change', () => {
      if (el.ttsCustomModelInput) {
        el.ttsCustomModelInput.hidden = el.ttsModelSelect.value !== 'custom';
        if (!el.ttsCustomModelInput.hidden) el.ttsCustomModelInput.focus();
      }
    });
  }
  if (el.ttsClearKeyBtn) {
    el.ttsClearKeyBtn.addEventListener('click', async () => {
      const reply = await api.ttsSaveConfig({ clearApiKey: true });
      if (reply.ok) {
        state.settings = reply.settings;
        renderTtsSettings();
        toast('已清除 Fish Audio API Key');
      }
    });
  }
  if (el.ttsSaveAndTestBtn) {
    el.ttsSaveAndTestBtn.addEventListener('click', async () => {
      const saved = await saveTtsConfigFromForm();
      if (saved.ok) await testTtsConfigFromForm();
    });
  }
  if (el.ttsSaveBtn) {
    el.ttsSaveBtn.addEventListener('click', async () => {
      const reply = await saveTtsConfigFromForm();
      if (reply.ok) {
        if (el.ttsTestStatus) {
          el.ttsTestStatus.textContent = '配置已保存';
          el.ttsTestStatus.classList.add('is-ok');
        }
        toast('语音合成配置已保存');
      }
    });
  }
  if (el.ttsTestBtn) el.ttsTestBtn.addEventListener('click', testTtsConfigFromForm);

  async function fetchRemoteFishVoices() {
    if (!el.ttsImportStatus || !el.ttsImportList) return;
    const query = el.ttsImportSearchInput ? el.ttsImportSearchInput.value.trim() : '';
    el.ttsImportStatus.textContent = query ? `正在搜索「${query}」相关音色…` : '正在拉取您的 Fish Audio 音色列表…';
    el.ttsImportList.replaceChildren();
    const reply = await api.ttsListFishModels({
      baseUrl: el.ttsBaseUrlInput ? el.ttsBaseUrlInput.value.trim() : '',
      apiKey: el.ttsApiKeyInput ? el.ttsApiKeyInput.value.trim() : '',
      selfOnly: !query,
      query,
      pageSize: 20,
    });
    if (!reply.ok) {
      el.ttsImportStatus.textContent = (reply.error && reply.error.message) || '拉取失败';
      return;
    }
    const items = Array.isArray(reply.models) ? reply.models : [];
    if (!items.length) {
      el.ttsImportStatus.textContent = query
        ? '未搜索到匹配的公开音色，可换个关键词重试。'
        : '当前账号下暂无自建音色。可以输入关键词搜索 Fish Audio 公共音色，或直接手动粘贴 Reference ID。';
      return;
    }
    el.ttsImportStatus.textContent = `找到 ${items.length} 个音色，点击「添加」存入本地音色库：`;
    const frag = document.createDocumentFragment();
    for (const m of items) {
      const row = document.createElement('div');
      row.className = 'custom-tpl-item';
      const main = document.createElement('div');
      main.className = 'custom-tpl-main';
      const nameEl = document.createElement('span');
      nameEl.className = 'custom-tpl-name';
      nameEl.textContent = m.name;
      const summaryEl = document.createElement('span');
      summaryEl.className = 'custom-tpl-summary';
      summaryEl.textContent = [m.description, `ID: ${m.referenceId}`].filter(Boolean).join(' · ');
      main.append(nameEl, summaryEl);

      const curVoices = getTtsSettings().voices || [];
      const exists = curVoices.some((v) => v.referenceId === m.referenceId);
      const addBtn = document.createElement('button');
      addBtn.type = 'button';
      addBtn.className = 'btn btn-small';
      addBtn.textContent = exists ? '已添加' : '添加';
      addBtn.disabled = exists;
      addBtn.addEventListener('click', async () => {
        const latestVoices = getTtsSettings().voices || [];
        if (latestVoices.some((v) => v.referenceId === m.referenceId)) return;
        const newVoice = {
          id: `voice-${Date.now()}-${Math.random().toString(16).slice(2, 6)}`,
          name: m.name,
          referenceId: m.referenceId,
          note: m.description || '',
          speed: null,
        };
        const patch = { voices: [...latestVoices, newVoice] };
        if (!latestVoices.length) patch.defaultVoiceId = newVoice.id;
        const saved = await api.ttsSaveConfig(patch);
        if (saved.ok) {
          state.settings = saved.settings;
          addBtn.textContent = '已添加';
          addBtn.disabled = true;
          renderTtsVoiceList();
          toast(`已导入音色「${m.name}」`);
        }
      });
      row.append(main, addBtn);
      frag.append(row);
    }
    el.ttsImportList.replaceChildren(frag);
  }

  if (el.ttsImportModelsBtn && el.ttsImportPanel) {
    el.ttsImportModelsBtn.addEventListener('click', () => {
      el.ttsImportPanel.hidden = false;
      fetchRemoteFishVoices();
    });
  }
  if (el.ttsImportFetchBtn) el.ttsImportFetchBtn.addEventListener('click', fetchRemoteFishVoices);
  if (el.ttsImportSearchInput) {
    el.ttsImportSearchInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        fetchRemoteFishVoices();
      }
    });
  }
  if (el.ttsImportCloseBtn && el.ttsImportPanel) {
    el.ttsImportCloseBtn.addEventListener('click', () => {
      el.ttsImportPanel.hidden = true;
    });
  }
  if (el.ttsVoicePreviewCloseBtn && el.ttsVoicePreviewWrap) {
    el.ttsVoicePreviewCloseBtn.addEventListener('click', () => {
      if (el.ttsVoicePreviewAudio) el.ttsVoicePreviewAudio.pause();
      el.ttsVoicePreviewWrap.hidden = true;
    });
  }
  if (el.ttsSaveVoiceBtn) {
    el.ttsSaveVoiceBtn.addEventListener('click', async () => {
      const name = el.ttsVoiceNameInput ? el.ttsVoiceNameInput.value.trim() : '';
      const referenceId = el.ttsVoiceRefInput ? el.ttsVoiceRefInput.value.trim() : '';
      const note = el.ttsVoiceNoteInput ? el.ttsVoiceNoteInput.value.trim() : '';
      const rawSpeed = el.ttsVoiceSpeedInput ? el.ttsVoiceSpeedInput.value.trim() : '';
      if (!name) {
        toast('请填写音色名称');
        if (el.ttsVoiceNameInput) el.ttsVoiceNameInput.focus();
        return;
      }
      const speedVal = rawSpeed ? Number(rawSpeed) : null;
      if (rawSpeed && (!Number.isFinite(speedVal) || speedVal < 0.5 || speedVal > 2.0)) {
        toast('专属语速范围需在 0.5 ~ 2.0 之间');
        return;
      }
      const cfg = getTtsSettings();
      const prevVoices = Array.isArray(cfg.voices) ? cfg.voices : [];
      let nextVoices;
      const patch = {};
      if (editingVoiceId) {
        nextVoices = prevVoices.map((v) =>
          v.id === editingVoiceId ? { ...v, name, referenceId, note, speed: speedVal } : v,
        );
      } else {
        const created = {
          id: `voice-${Date.now()}-${Math.random().toString(16).slice(2, 6)}`,
          name,
          referenceId,
          note,
          speed: speedVal,
        };
        nextVoices = [...prevVoices, created];
        if (!prevVoices.length) patch.defaultVoiceId = created.id;
      }
      patch.voices = nextVoices;
      const wasEditing = Boolean(editingVoiceId);
      const reply = await api.ttsSaveConfig(patch);
      if (reply.ok) {
        state.settings = reply.settings;
        resetTtsVoiceForm();
        renderTtsVoiceList();
        toast(wasEditing ? `已更新音色「${name}」` : `已添加音色「${name}」`);
      }
    });
  }
  if (el.ttsCancelVoiceEditBtn) {
    el.ttsCancelVoiceEditBtn.addEventListener('click', () => {
      resetTtsVoiceForm();
      renderTtsVoiceList();
    });
  }
  if (el.settingsDialog) {
    el.settingsDialog.addEventListener('close', () => {
      if (el.settingsDialog.open) return;
      resetAiTemplateForm();
      resetTtsVoiceForm();
      renamingBgmId = '';
      if (el.ttsVoicePreviewAudio) el.ttsVoicePreviewAudio.pause();
    });
  }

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
      if (el.quickDownloadMenu && !el.quickDownloadMenu.hidden) closeQuickDownloadMenu();
      else if (el.audioDownloadPopover && !el.audioDownloadPopover.hidden) closeAudioDownloadPopover();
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
  api.onQueueChanged((snap) => {
    state.queueRunning = Boolean(snap && (snap.running || snap.pending > 0));
    queueCtrl.update(snap);
  });
  if (typeof api.onUpdateState === 'function') {
    api.onUpdateState((next) => {
      state.update = next;
      renderUpdateUi();
    });
  }
  api.onMediaProgress((p) => handleAudioDownloadProgress(p));
  api.onAiChunk((ev) => aiCtrl.handleChunk(ev));
  api.onTtsProgress((p) => handleTtsProgress(p));
  api.onHistoryChanged((list) => {
    state.history = Array.isArray(list) ? list : [];
    renderHistory();
    renderResultTags();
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
    else if (command === 'checkUpdate') {
      if (state.update && state.update.hasUpdate) openUpdateDialog();
      else triggerCheckUpdate({ silent: false, openDialogOnUpdate: true, force: true });
    }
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
    state.ttsModels = snapshot.ttsModels || [];
    state.history = Array.isArray(snapshot.history) ? snapshot.history : [];
    state.update = snapshot.updateState || null;
    state.queueRunning = Boolean(snapshot.queue && (snapshot.queue.running || snapshot.queue.pending > 0));
    applyTheme();
    applyFontSize();
    el.fontSize.value = String(state.settings.fontPoints);
    el.whisperToggle.checked = Boolean(state.settings.whisperEnabled);
    el.langQuickSelect.value = state.settings.language || 'zh';
    syncExtractOptionsBadge();
    renderUser({ user: snapshot.user, userKnown: snapshot.userKnown });
    renderHistory();
    renderUpdateUi();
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
