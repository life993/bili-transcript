'use strict';

const fs = require('node:fs');
const crypto = require('node:crypto');
const { atomicWriteFileSync } = require('./fsUtil');

const MAX_HISTORY_ITEMS = 50;

/**
 * 本地文稿历史记录管理：保存在 dataDir/history.json（权限 0600），
 * 最多保留最近 MAX_HISTORY_ITEMS 条，支持用户编辑后的草稿增量保存。
 */
class HistoryStore {
  constructor(filePath, { maxItems = MAX_HISTORY_ITEMS } = {}) {
    this.filePath = filePath;
    this.maxItems = maxItems;
    this.items = [];
    this.load();
  }

  load() {
    try {
      const parsed = JSON.parse(fs.readFileSync(this.filePath, 'utf8'));
      this.items = Array.isArray(parsed) ? parsed.filter((item) => item && typeof item.id === 'string') : [];
    } catch {
      this.items = [];
    }
    return this.items;
  }

  save() {
    if (!this.filePath) return;
    atomicWriteFileSync(this.filePath, JSON.stringify(this.items), { dirMode: 0o700, mode: 0o600 });
  }

  /** 返回按更新时间倒序排列的轻量摘要列表（不含大体积正文）。 */
  list() {
    return this.items.map((item) => ({
      id: item.id,
      title: item.title,
      part: item.part,
      ownerName: item.ownerName,
      duration: item.duration,
      durationText: item.durationText,
      pic: item.pic,
      source: item.source,
      platform: item.platform || (item.result && item.result.platform) || (item.source === 'local' ? 'local' : 'bilibili'),
      sourceLabel: item.sourceLabel,
      chars: item.chars,
      edited: Boolean(item.edited),
      aiCount: item.aiOutputs && typeof item.aiOutputs === 'object' ? Object.keys(item.aiOutputs).length : 0,
      pageUrl: item.pageUrl,
      createdAt: item.createdAt,
      updatedAt: item.updatedAt,
    }));
  }

  /** 按 ID 获取完整条目（含结果对象和草稿正文）。 */
  get(id) {
    return this.items.find((item) => item.id === id) || null;
  }

  /** 写入或更新一条提取结果，返回保存后的条目 ID。 */
  record(result, { sourceLabel = '' } = {}) {
    if (!result || !result.transcript) return null;
    const video = result.video || {};
    const page = result.page || {};
    const now = Date.now();
    const key =
      result.source === 'local'
        ? `local:${result.localPath || video.title || now}`
        : `${video.bvid || video.aid || result.pageUrl || video.url || video.title || now}:p${page.page || 1}:${result.source}:${(result.subtitle && result.subtitle.id) || result.model || ''}`;
    const existingIndex = this.items.findIndex((item) => item.key === key);
    const existing = existingIndex >= 0 ? this.items[existingIndex] : null;
    const id = existing ? existing.id : crypto.randomUUID();
    const plainText = result.transcript.plainText || '';
    const timestamped = result.transcript.timestamped || '';
    const entry = {
      id,
      key,
      title: video.title || '视频文稿',
      part: video.pages && video.pages.length > 1 ? page.part || `P${page.page || 1}` : '',
      ownerName: (video.owner && video.owner.name) || '',
      duration: page.duration || video.duration || 0,
      durationText: page.durationText || video.durationText || '',
      pic: video.pic || '',
      source: result.source,
      platform: result.platform || (result.source === 'local' ? 'local' : 'bilibili'),
      sourceLabel,
      chars: plainText.replace(/\s/g, '').length,
      edited: false,
      pageUrl: result.pageUrl || video.url || '',
      createdAt: existing ? existing.createdAt : now,
      updatedAt: now,
      result,
      buffers: { smooth: plainText, timestamped },
      dirty: { smooth: false, timestamped: false },
      aiOutputs: existing && existing.aiOutputs && typeof existing.aiOutputs === 'object' ? existing.aiOutputs : {},
    };
    if (existingIndex >= 0) this.items.splice(existingIndex, 1);
    this.items.unshift(entry);
    if (this.items.length > this.maxItems) this.items.length = this.maxItems;
    this.save();
    return entry;
  }

  /** 保存用户对某条历史文稿的实时编辑草稿。 */
  updateDraft(id, { buffers, dirty }) {
    const item = this.get(id);
    if (!item) return false;
    if (buffers && typeof buffers.smooth === 'string' && typeof buffers.timestamped === 'string') {
      item.buffers = { smooth: buffers.smooth, timestamped: buffers.timestamped };
      item.chars = (buffers.smooth || buffers.timestamped).replace(/\s/g, '').length;
    }
    if (dirty && typeof dirty === 'object') {
      item.dirty = { smooth: Boolean(dirty.smooth), timestamped: Boolean(dirty.timestamped) };
      item.edited = Boolean(item.dirty.smooth || item.dirty.timestamped);
    }
    item.updatedAt = Date.now();
    this.save();
    return true;
  }

  /** 缓存某篇历史文稿对应模板的 AI 整理结果，重新打开时直接秒回无需重跑。 */
  saveAiOutput(id, templateId, text) {
    const item = this.get(id);
    if (!item || typeof templateId !== 'string' || !templateId.trim()) return false;
    const cleaned = String(text || '').trim();
    if (!cleaned) return false;
    if (!item.aiOutputs || typeof item.aiOutputs !== 'object') item.aiOutputs = {};
    item.aiOutputs[templateId.trim()] = { text: cleaned, updatedAt: Date.now() };
    item.updatedAt = Date.now();
    this.save();
    return true;
  }

  remove(id) {
    const before = this.items.length;
    this.items = this.items.filter((item) => item.id !== id);
    if (this.items.length !== before) this.save();
    return this.items.length !== before;
  }

  clear() {
    if (!this.items.length) return;
    this.items = [];
    this.save();
  }
}

module.exports = { HistoryStore, MAX_HISTORY_ITEMS };
