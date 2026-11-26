'use strict';

const { contextBridge, ipcRenderer, webUtils } = require('electron');

// 主进程可以主动推送给界面的事件，逐个列出来；界面代码不能订阅别的通道
const EVENT_CHANNELS = new Set([
  'job:progress',
  'job:result',
  'job:finished',
  'auth:qr',
  'auth:status',
  'user:changed',
  'platform:changed',
  'model:progress',
  'history:changed',
  'queue:changed',
  'media:progress',
  'ai:chunk',
  'tts:progress',
  'update:state',
  'menu:command',
]);

/** 订阅主进程事件，返回取消订阅的函数。 */
function on(channel, callback) {
  if (!EVENT_CHANNELS.has(channel)) throw new Error(`不允许订阅的事件通道：${channel}`);
  if (typeof callback !== 'function') throw new TypeError('订阅需要回调函数');
  const listener = (_event, payload) => callback(payload);
  ipcRenderer.on(channel, listener);
  return () => ipcRenderer.removeListener(channel, listener);
}

contextBridge.exposeInMainWorld('bili', {
  platform: process.platform,

  getState: () => ipcRenderer.invoke('app:getState'),

  login: () => ipcRenderer.invoke('auth:login'),
  cancelLogin: () => ipcRenderer.invoke('auth:cancel'),
  logout: () => ipcRenderer.invoke('auth:logout'),
  onAuthQr: (callback) => on('auth:qr', callback),
  onAuthStatus: (callback) => on('auth:status', callback),
  onUserChanged: (callback) => on('user:changed', callback),

  platformLogin: (platform) => ipcRenderer.invoke('platform:login', platform),
  platformLogout: (platform) => ipcRenderer.invoke('platform:logout', platform),
  getPlatformStatus: () => ipcRenderer.invoke('platform:status'),
  onPlatformChanged: (callback) => on('platform:changed', callback),

  extract: (payload) => ipcRenderer.invoke('job:extract', payload),
  extractLocal: (payload) => ipcRenderer.invoke('job:extractLocal', payload),
  switchSubtitle: (subtitleId) => ipcRenderer.invoke('job:switchSubtitle', subtitleId),
  cancelJob: () => ipcRenderer.invoke('job:cancel'),
  onProgress: (callback) => on('job:progress', callback),
  onResult: (callback) => on('job:result', callback),
  onJobFinished: (callback) => on('job:finished', callback),

  queueEnqueue: (tasks) => ipcRenderer.invoke('queue:enqueue', tasks),
  queueCancel: (id) => ipcRenderer.invoke('queue:cancel', id),
  queueCancelAll: () => ipcRenderer.invoke('queue:cancelAll'),
  queueRetry: (id) => ipcRenderer.invoke('queue:retry', id),
  queueRemove: (id) => ipcRenderer.invoke('queue:remove', id),
  queueClearFinished: () => ipcRenderer.invoke('queue:clearFinished'),
  queueExportMerged: (payload) => ipcRenderer.invoke('export:saveMerged', payload),
  queueExportFolder: (payload) => ipcRenderer.invoke('export:saveBatch', payload),
  onQueueChanged: (callback) => on('queue:changed', callback),

  probeMedia: (filePath) => ipcRenderer.invoke('media:probe', filePath),
  probeDownloadOptions: (payload) => ipcRenderer.invoke('media:probeDownloadOptions', payload),
  extractAudio: (payload) => ipcRenderer.invoke('media:extractAudio', payload),
  downloadResultAudio: (payload) => ipcRenderer.invoke('media:downloadResultAudio', payload),
  downloadVideo: (payload) => ipcRenderer.invoke('media:downloadVideo', payload),
  downloadImages: (payload) => ipcRenderer.invoke('media:downloadImages', payload),
  downloadBundle: (payload) => ipcRenderer.invoke('media:downloadBundle', payload),
  cancelAudioExtract: () => ipcRenderer.invoke('media:cancelAudio'),
  registerMediaUrl: (filePath) => ipcRenderer.invoke('media:register', filePath),
  prepareOnlinePreview: (payload) => ipcRenderer.invoke('media:prepareOnlinePreview', payload),
  onMediaProgress: (callback) => on('media:progress', callback),

  aiRun: (payload) => ipcRenderer.invoke('ai:run', payload),
  aiCancel: () => ipcRenderer.invoke('ai:cancel'),
  aiTest: (config) => ipcRenderer.invoke('ai:test', config),
  aiListOllama: (baseUrl) => ipcRenderer.invoke('ai:listOllama', baseUrl),
  aiSaveConfig: (patch) => ipcRenderer.invoke('ai:saveConfig', patch),
  onAiChunk: (callback) => on('ai:chunk', callback),

  ttsSaveConfig: (patch) => ipcRenderer.invoke('tts:saveConfig', patch),
  ttsTest: (config) => ipcRenderer.invoke('tts:test', config),
  ttsListFishModels: (payload) => ipcRenderer.invoke('tts:listFishModels', payload),
  ttsSynthesize: (payload) => ipcRenderer.invoke('tts:synthesize', payload),
  ttsSaveAudio: (payload) => ipcRenderer.invoke('tts:saveAudio', payload),
  ttsCancel: () => ipcRenderer.invoke('tts:cancel'),
  ttsImportBgm: () => ipcRenderer.invoke('tts:importBgm'),
  ttsDeleteBgm: (id) => ipcRenderer.invoke('tts:deleteBgm', id),
  ttsPreviewBgm: (id) => ipcRenderer.invoke('tts:previewBgm', id),
  ttsRemixBgm: (payload) => ipcRenderer.invoke('tts:remixBgm', payload),
  onTtsProgress: (callback) => on('tts:progress', callback),

  downloadModel: (modelId) => ipcRenderer.invoke('model:download', modelId),
  cancelModelDownload: (modelId) => ipcRenderer.invoke('model:cancel', modelId),
  deleteModel: (modelId) => ipcRenderer.invoke('model:delete', modelId),
  onModelProgress: (callback) => on('model:progress', callback),

  saveExport: (payload) => ipcRenderer.invoke('export:save', payload),
  setSettings: (patch) => ipcRenderer.invoke('settings:set', patch),

  listHistory: () => ipcRenderer.invoke('history:list'),
  searchHistory: (query) => ipcRenderer.invoke('history:search', query),
  syncToVault: (payload) => ipcRenderer.invoke('history:syncToVault', payload),
  getHistory: (id) => ipcRenderer.invoke('history:get', id),
  saveDraft: (payload) => ipcRenderer.invoke('history:saveDraft', payload),
  updateHistoryTags: (payload) => ipcRenderer.invoke('history:updateTags', payload),
  deleteHistory: (id) => ipcRenderer.invoke('history:delete', id),
  clearHistory: () => ipcRenderer.invoke('history:clear'),
  onHistoryChanged: (callback) => on('history:changed', callback),

  openExternal: (url) => ipcRenderer.invoke('util:openExternal', url),
  readClipboard: () => ipcRenderer.invoke('util:readClipboard'),
  showInFolder: (filePath) => ipcRenderer.invoke('util:showInFolder', filePath),
  openDataDir: () => ipcRenderer.invoke('util:openDataDir'),
  pickExportDir: () => ipcRenderer.invoke('util:pickExportDir'),
  pickKnowledgeVault: () => ipcRenderer.invoke('util:pickKnowledgeVault'),
  checkUpdate: (options) => ipcRenderer.invoke('app:checkUpdate', options),
  downloadUpdate: () => ipcRenderer.invoke('update:download'),
  cancelUpdateDownload: () => ipcRenderer.invoke('update:cancel'),
  installUpdate: () => ipcRenderer.invoke('update:install'),
  saveUpdateConfig: (patch) => ipcRenderer.invoke('update:saveConfig', patch),
  onUpdateState: (callback) => on('update:state', callback),
  pickLocalMedia: (multi) => ipcRenderer.invoke('util:pickLocalMedia', multi),
  getPathForFile: (file) => (webUtils && typeof webUtils.getPathForFile === 'function' ? webUtils.getPathForFile(file) : ''),

  onMenuCommand: (callback) => on('menu:command', callback),
});
