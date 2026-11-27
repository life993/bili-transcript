'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { atomicWriteFileSync } = require('./fsUtil');

// 桌面应用和命令行共用同一个数据目录：登录凭证、设置、模型都在这里
const APP_DIR_NAME = 'bili-transcript';
const PROJECT_ROOT = path.join(__dirname, '..', '..');

const DEFAULT_AI_SETTINGS = Object.freeze({
  enabled: false,
  preset: 'deepseek',
  baseUrl: 'https://api.deepseek.com/v1',
  model: 'deepseek-chat',
  speedMode: 'fast',
  concurrency: 3,
  apiKeyEncrypted: '',
  apiKeyMasked: '',
  builtinOverrides: {},
  hiddenBuiltinIds: [],
  customTemplates: [],
});

const DEFAULT_TTS_SETTINGS = Object.freeze({
  provider: 'fish',
  baseUrl: 'https://api.fish.audio',
  model: 's2.1-pro',
  apiKeyEncrypted: '',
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
});

const DEFAULT_UPDATE_SETTINGS = Object.freeze({
  repo: 'life993/bili-transcript-releases',
  githubTokenEncrypted: '',
  githubTokenMasked: '',
});

const DEFAULT_SETTINGS = Object.freeze({
  // 没有字幕的视频是否自动改用本地语音识别
  whisperEnabled: true,
  // 语音识别模型，取值见 electron/lib/asr.js 里的 MODELS
  model: 'large-v3-turbo-q5_0',
  // 默认语音识别语种：zh / auto / en / ja
  language: 'zh',
  // 用户自定义专业热词词表（注入 Whisper --prompt）
  hotwords: '',
  // 导出 Word 和阅读时使用的字号
  fontPoints: 14,
  // 界面主题：跟随系统 / 浅色 / 深色
  theme: 'system',
  // 模型下载源偏好：mirror（国内镜像优先）/ official（官方源优先）
  modelMirror: 'mirror',
  // 记忆上次导出目录；为空时默认使用系统“下载”文件夹
  exportDir: '',
  // 导出时跳过保存弹窗，直接写入默认目录
  quickSave: false,
  // 导出 Word / Markdown / 纯文本时是否附带头部视频元信息
  includeMeta: true,
  // 可选本地知识库 / Obsidian 根目录（用于一键 YAML Frontmatter 同步）
  knowledgeVaultDir: '',
  // 记忆上次窗口尺寸与位置
  windowBounds: null,
  // 记忆并排 AI 面板占宽比例（0.30 ~ 0.60）
  aiPanelRatio: 0.44,
  // 可选 AI 后处理配置（默认关闭）
  ai: DEFAULT_AI_SETTINGS,
  // 可选语音合成（Fish Audio TTS）配置
  tts: DEFAULT_TTS_SETTINGS,
  // 应用内自动检查更新与私有仓库认证配置
  update: DEFAULT_UPDATE_SETTINGS,
});

function getDataDir() {
  if (process.env.BILI_TRANSCRIPT_DATA_DIR) return path.resolve(process.env.BILI_TRANSCRIPT_DATA_DIR);
  if (process.platform === 'darwin') return path.join(os.homedir(), 'Library', 'Application Support', APP_DIR_NAME);
  if (process.platform === 'win32') {
    return path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), APP_DIR_NAME);
  }
  return path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), APP_DIR_NAME);
}

/** 各类文件的路径。 */
function getPaths(dataDir = getDataDir()) {
  return {
    dataDir,
    cookies: path.join(dataDir, 'cookies.json'),
    settings: path.join(dataDir, 'settings.json'),
    history: path.join(dataDir, 'history.json'),
    modelsDir: path.join(dataDir, 'models'),
    bgmDir: path.join(dataDir, 'bgm'),
    updatesDir: path.join(dataDir, 'updates'),
    tmpDir: path.join(dataDir, 'tmp'),
  };
}

/**
 * 项目自带资源的路径（相对项目 resources/ 目录）。
 * 打包后位于应用的 Resources 目录，开发时位于项目的 resources/ 目录。
 */
function resolveResource(relativePath) {
  const packaged = process.resourcesPath ? path.join(process.resourcesPath, relativePath) : null;
  if (packaged && fs.existsSync(packaged)) return packaged;
  return path.join(PROJECT_ROOT, 'resources', relativePath);
}

/** 根据目标平台返回可执行文件后缀（Windows 为 .exe）。 */
function getExeExt(platform = process.platform) {
  return platform === 'win32' ? '.exe' : '';
}

/** ffmpeg 可执行文件路径；找不到时返回 null。 */
function getFfmpegPath({ platform = process.platform, resourcesPath = process.resourcesPath } = {}) {
  const exe = `ffmpeg${getExeExt(platform)}`;
  const packaged = resourcesPath ? path.join(resourcesPath, 'bin', exe) : null;
  if (packaged && fs.existsSync(packaged)) return packaged;
  try {
    const candidate = require('ffmpeg-static');
    return candidate && fs.existsSync(candidate) ? candidate : null;
  } catch {
    return null;
  }
}

/** whisper-cli 可执行文件路径；没有编译时返回 null。 */
function getWhisperPath({ platform = process.platform, resourcesPath = process.resourcesPath } = {}) {
  const rel = path.join('whisper', `whisper-cli${getExeExt(platform)}`);
  const packaged = resourcesPath ? path.join(resourcesPath, rel) : null;
  if (packaged && fs.existsSync(packaged)) return packaged;
  const candidate = path.join(PROJECT_ROOT, 'resources', rel);
  return fs.existsSync(candidate) ? candidate : null;
}

function loadSettings(dataDir = getDataDir()) {
  const file = getPaths(dataDir).settings;
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    const obj = parsed && typeof parsed === 'object' ? parsed : {};
    const updateObj = obj.update && typeof obj.update === 'object' ? { ...obj.update } : {};
    // 旧版默认值无感迁移至公开 Releases 分发仓，避免老用户升级后仍指向私有仓
    if (updateObj.repo === 'life993/bili-transcript') {
      updateObj.repo = DEFAULT_UPDATE_SETTINGS.repo;
    }
    return {
      ...DEFAULT_SETTINGS,
      ...obj,
      ai: { ...DEFAULT_AI_SETTINGS, ...(obj.ai && typeof obj.ai === 'object' ? obj.ai : {}) },
      tts: { ...DEFAULT_TTS_SETTINGS, ...(obj.tts && typeof obj.tts === 'object' ? obj.tts : {}) },
      update: { ...DEFAULT_UPDATE_SETTINGS, ...updateObj },
    };
  } catch {
    return {
      ...DEFAULT_SETTINGS,
      ai: { ...DEFAULT_AI_SETTINGS },
      tts: { ...DEFAULT_TTS_SETTINGS },
      update: { ...DEFAULT_UPDATE_SETTINGS },
    };
  }
}

function saveSettings(patch, dataDir = getDataDir()) {
  const file = getPaths(dataDir).settings;
  const prev = loadSettings(dataDir);
  const next = {
    ...prev,
    ...patch,
    ai: patch && patch.ai && typeof patch.ai === 'object' ? { ...prev.ai, ...patch.ai } : prev.ai,
    tts: patch && patch.tts && typeof patch.tts === 'object' ? { ...prev.tts, ...patch.tts } : prev.tts,
    update: patch && patch.update && typeof patch.update === 'object' ? { ...prev.update, ...patch.update } : prev.update,
  };
  atomicWriteFileSync(file, JSON.stringify(next, null, 2), { dirMode: 0o700, mode: 0o600 });
  return next;
}

module.exports = {
  APP_DIR_NAME,
  DEFAULT_SETTINGS,
  DEFAULT_AI_SETTINGS,
  DEFAULT_TTS_SETTINGS,
  DEFAULT_UPDATE_SETTINGS,
  getDataDir,
  getPaths,
  getExeExt,
  resolveResource,
  getFfmpegPath,
  getWhisperPath,
  loadSettings,
  saveSettings,
};
