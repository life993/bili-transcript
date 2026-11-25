'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { atomicWriteFileSync } = require('./fsUtil');
const { formatDate, sanitizeFilename } = require('./util');

const MAX_HISTORY_ITEMS = 1000;

function safeItemId(id) {
  return String(id || '').replace(/[^a-zA-Z0-9_-]/g, '');
}

function extractSummaryFields(entry) {
  const plain = (entry.buffers && entry.buffers.smooth) || (entry.result && entry.result.transcript && entry.result.transcript.plainText) || '';
  return {
    id: entry.id,
    key: entry.key || '',
    title: entry.title || '视频文稿',
    part: entry.part || '',
    ownerName: entry.ownerName || '',
    duration: Number(entry.duration) || 0,
    durationText: entry.durationText || '',
    pic: entry.pic || '',
    source: entry.source || '',
    platform: entry.platform || (entry.result && entry.result.platform) || (entry.source === 'local' ? 'local' : 'bilibili'),
    sourceLabel: entry.sourceLabel || '',
    chars: Number(entry.chars) || plain.replace(/\s/g, '').length,
    edited: Boolean(entry.edited),
    aiCount: entry.aiOutputs && typeof entry.aiOutputs === 'object' ? Object.keys(entry.aiOutputs).length : 0,
    tags: Array.isArray(entry.tags) ? entry.tags.filter((t) => typeof t === 'string' && t.trim()).map((t) => t.trim()) : [],
    excerpt: plain.replace(/\s+/g, ' ').trim().slice(0, 160),
    pageUrl: entry.pageUrl || '',
    createdAt: Number(entry.createdAt) || Date.now(),
    updatedAt: Number(entry.updatedAt) || Date.now(),
  };
}

function buildSearchSnippet(text, lowerQuery) {
  const clean = String(text || '').replace(/\r\n/g, '\n');
  const lower = clean.toLowerCase();
  const idx = lower.indexOf(lowerQuery);
  if (idx < 0) return { snippet: '', matchedTime: '' };
  const start = Math.max(0, idx - 34);
  const end = Math.min(clean.length, idx + lowerQuery.length + 56);
  const prefix = start > 0 ? '…' : '';
  const suffix = end < clean.length ? '…' : '';
  const snippet = `${prefix}${clean.slice(start, end).replace(/\s+/g, ' ').trim()}${suffix}`;

  // 向前查找最近的时间戳 [mm:ss] 或 [h:mm:ss]
  const before = clean.slice(Math.max(0, idx - 260), idx + lowerQuery.length);
  const tsMatches = before.match(/\[(?:\d+:)?\d{1,2}:\d{2}\]/g);
  const matchedTime = tsMatches && tsMatches.length ? tsMatches[tsMatches.length - 1] : '';
  return { snippet, matchedTime };
}

function yamlEscape(value) {
  const str = String(value ?? '').replace(/\r?\n/g, ' ').trim();
  if (!str) return '""';
  return `"${str.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

/** 生成带有标准 YAML Frontmatter 的 Obsidian / 知识库 Markdown 文本。 */
function renderKnowledgeMarkdown(entry, { bodyOverride = '' } = {}) {
  const result = (entry && entry.result) || {};
  const video = result.video || {};
  const title = (entry && entry.title) || video.title || '视频文稿';
  const author = (entry && entry.ownerName) || (video.owner && video.owner.name) || '';
  const platform = (entry && entry.platform) || result.platform || (entry && entry.source === 'local' ? 'local' : 'bilibili');
  const sourceUrl = (entry && entry.pageUrl) || result.pageUrl || video.url || '';
  const duration = (entry && entry.durationText) || video.durationText || '';
  const tags = Array.isArray(entry && entry.tags) ? entry.tags : [];
  const created = formatDate(new Date((entry && entry.createdAt) || Date.now()));
  const body =
    String(bodyOverride || '').trim() ||
    (entry && entry.buffers && (entry.buffers.smooth || entry.buffers.timestamped)) ||
    (result.transcript && result.transcript.plainText) ||
    '';

  const fm = [
    '---',
    `title: ${yamlEscape(title)}`,
    ...(author ? [`author: ${yamlEscape(author)}`] : []),
    `platform: ${yamlEscape(platform)}`,
    ...(sourceUrl ? [`source_url: ${yamlEscape(sourceUrl)}`] : []),
    ...(duration ? [`duration: ${yamlEscape(duration)}`] : []),
    `created: ${created}`,
    `tags: [${[platform, ...tags].filter(Boolean).map(yamlEscape).join(', ')}]`,
    '---',
    '',
    `# ${title}`,
    '',
    body.trim(),
    '',
  ];
  return fm.join('\n');
}

/**
 * 千篇级本地文稿知识库（分片存储 + 100% 自动兼容迁移旧版 history.json）：
 * - 索引文件：dataDir/history.json（权限 0600，仅存轻量元数据与摘要，启动加载千篇零卡顿）；
 * - 详情分片：dataDir/history-items/<id>.json（权限 0600，按需读写完整文稿、草稿与 AI 缓存）；
 * - 支持跨全库正文关键词全文检索、轻量标签管理与 Obsidian YAML Frontmatter 一键同步。
 */
class HistoryStore {
  constructor(filePath, { maxItems = MAX_HISTORY_ITEMS } = {}) {
    this.filePath = filePath;
    this.itemsDir = filePath ? path.join(path.dirname(filePath), 'history-items') : '';
    this.maxItems = maxItems;
    this.index = [];
    this.cache = new Map();
    this.load();
  }

  itemFilePath(id) {
    const safe = safeItemId(id);
    if (!this.itemsDir || !safe) return '';
    return path.join(this.itemsDir, `${safe}.json`);
  }

  writeShard(entry) {
    const shard = this.itemFilePath(entry.id);
    if (!shard) return;
    atomicWriteFileSync(shard, JSON.stringify(entry), { dirMode: 0o700, mode: 0o600 });
  }

  removeShard(id) {
    const shard = this.itemFilePath(id);
    if (!shard) return;
    try {
      fs.rmSync(shard, { force: true });
    } catch {
      // 忽略清理异常
    }
  }

  readShard(id) {
    if (this.cache.has(id)) return this.cache.get(id);
    const shard = this.itemFilePath(id);
    if (!shard || !fs.existsSync(shard)) return null;
    try {
      const parsed = JSON.parse(fs.readFileSync(shard, 'utf8'));
      if (parsed && typeof parsed.id === 'string') {
        this.cache.set(id, parsed);
        // 限制内存热缓存上限，避免长期运行内存膨胀
        if (this.cache.size > 48) {
          const oldest = this.cache.keys().next().value;
          this.cache.delete(oldest);
        }
        return parsed;
      }
    } catch {
      // 忽略损坏分片
    }
    return null;
  }

  load() {
    this.index = [];
    this.cache.clear();
    if (!this.filePath) return this.index;
    try {
      const raw = JSON.parse(fs.readFileSync(this.filePath, 'utf8'));
      // v2 分片索引格式
      if (raw && !Array.isArray(raw) && raw.version === 2 && Array.isArray(raw.items)) {
        this.index = raw.items.filter((item) => item && typeof item.id === 'string');
        return this.index;
      }
      // 兼容旧版单文件数组格式：无缝自动迁移至分片存储，零数据丢失
      if (Array.isArray(raw)) {
        const legacyItems = raw.filter((item) => item && typeof item.id === 'string');
        this.index = [];
        for (const entry of legacyItems) {
          this.writeShard(entry);
          this.cache.set(entry.id, entry);
          this.index.push(extractSummaryFields(entry));
        }
        this.saveIndex();
      }
    } catch {
      this.index = [];
    }
    return this.index;
  }

  saveIndex() {
    if (!this.filePath) return;
    const payload = { version: 2, items: this.index };
    atomicWriteFileSync(this.filePath, JSON.stringify(payload), { dirMode: 0o700, mode: 0o600 });
  }

  /** 返回按更新时间倒序排列的轻量摘要列表（不含大体积正文）。 */
  list() {
    return this.index.map((item) => ({
      id: item.id,
      title: item.title,
      part: item.part,
      ownerName: item.ownerName,
      duration: item.duration,
      durationText: item.durationText,
      pic: item.pic,
      source: item.source,
      platform: item.platform || (item.source === 'local' ? 'local' : 'bilibili'),
      sourceLabel: item.sourceLabel,
      chars: item.chars,
      edited: Boolean(item.edited),
      aiCount: Number(item.aiCount) || 0,
      tags: Array.isArray(item.tags) ? item.tags : [],
      pageUrl: item.pageUrl,
      createdAt: item.createdAt,
      updatedAt: item.updatedAt,
    }));
  }

  /** 按 ID 获取完整条目（含结果对象、草稿正文与 AI 缓存）。 */
  get(id) {
    if (!id || typeof id !== 'string') return null;
    if (!this.index.some((item) => item.id === id)) return null;
    return this.readShard(id);
  }

  /**
   * 跨全库全文检索：同时检索标题、作者、标签与所有历史分片的完整正文内容，
   * 返回命中条目、上下文高亮摘要 snippet 与最近的时间戳。
   */
  search(query, { limit = 60 } = {}) {
    const q = String(query || '').trim();
    if (!q) return this.list().slice(0, limit);
    const lower = q.toLowerCase();
    const hits = [];

    for (const meta of this.index) {
      const metaHaystack = `${meta.title || ''} ${meta.part || ''} ${meta.ownerName || ''} ${(meta.tags || []).join(' ')}`.toLowerCase();
      const metaMatched = metaHaystack.includes(lower);
      let snippet = '';
      let matchedTime = '';

      const full = this.readShard(meta.id);
      if (full) {
        const tsText = (full.buffers && full.buffers.timestamped) || (full.result && full.result.transcript && full.result.transcript.timestamped) || '';
        const smoothText = (full.buffers && full.buffers.smooth) || (full.result && full.result.transcript && full.result.transcript.plainText) || '';
        const bodyRes = buildSearchSnippet(tsText || smoothText, lower);
        if (bodyRes.snippet) {
          snippet = bodyRes.snippet;
          matchedTime = bodyRes.matchedTime;
        } else if (smoothText && tsText !== smoothText) {
          const smoothRes = buildSearchSnippet(smoothText, lower);
          snippet = smoothRes.snippet;
        }
      }

      if (metaMatched || snippet) {
        hits.push({
          ...meta,
          aiCount: Number(meta.aiCount) || 0,
          tags: Array.isArray(meta.tags) ? meta.tags : [],
          snippet: snippet || meta.excerpt || '',
          matchedTime,
          matchScope: snippet ? 'content' : 'meta',
        });
        if (hits.length >= limit) break;
      }
    }
    return hits;
  }

  /** 写入或更新一条提取结果，返回保存后的完整条目。 */
  record(result, { sourceLabel = '' } = {}) {
    if (!result || !result.transcript) return null;
    const video = result.video || {};
    const page = result.page || {};
    const now = Date.now();
    const key =
      result.source === 'local'
        ? `local:${result.localPath || video.title || now}`
        : `${video.bvid || video.aid || result.pageUrl || video.url || video.title || now}:p${page.page || 1}:${result.source}:${(result.subtitle && result.subtitle.id) || result.model || ''}`;
    const existingIndex = this.index.findIndex((item) => item.key === key);
    const existingMeta = existingIndex >= 0 ? this.index[existingIndex] : null;
    const existingFull = existingMeta ? this.readShard(existingMeta.id) : null;
    const id = existingMeta ? existingMeta.id : crypto.randomUUID();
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
      tags: (existingFull && Array.isArray(existingFull.tags) ? existingFull.tags : existingMeta && existingMeta.tags) || [],
      pageUrl: result.pageUrl || video.url || '',
      createdAt: existingMeta ? existingMeta.createdAt : now,
      updatedAt: now,
      result,
      buffers: { smooth: plainText, timestamped },
      dirty: { smooth: false, timestamped: false },
      aiOutputs: existingFull && existingFull.aiOutputs && typeof existingFull.aiOutputs === 'object' ? existingFull.aiOutputs : {},
    };

    this.writeShard(entry);
    this.cache.set(id, entry);
    if (existingIndex >= 0) this.index.splice(existingIndex, 1);
    this.index.unshift(extractSummaryFields(entry));
    while (this.index.length > this.maxItems) {
      const removed = this.index.pop();
      if (removed) {
        this.cache.delete(removed.id);
        this.removeShard(removed.id);
      }
    }
    this.saveIndex();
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
    this.writeShard(item);
    const idx = this.index.findIndex((i) => i.id === id);
    if (idx >= 0) this.index[idx] = extractSummaryFields(item);
    this.saveIndex();
    return true;
  }

  /** 更新历史条目的轻量标签列表。 */
  updateTags(id, tags) {
    const item = this.get(id);
    if (!item) return false;
    const cleaned = [...new Set((Array.isArray(tags) ? tags : []).map((t) => String(t || '').trim().slice(0, 24)).filter(Boolean))].slice(0, 12);
    item.tags = cleaned;
    item.updatedAt = Date.now();
    this.writeShard(item);
    const idx = this.index.findIndex((i) => i.id === id);
    if (idx >= 0) this.index[idx] = extractSummaryFields(item);
    this.saveIndex();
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
    this.writeShard(item);
    const idx = this.index.findIndex((i) => i.id === id);
    if (idx >= 0) this.index[idx] = extractSummaryFields(item);
    this.saveIndex();
    return true;
  }

  /** 将指定文稿同步写入 Obsidian / 本地知识库目录（带标准 YAML Frontmatter）。 */
  exportToKnowledgeBase(id, vaultDir, { bodyOverride = '' } = {}) {
    const entry = this.get(id);
    if (!entry) throw new Error('找不到指定的历史文稿。');
    const dir = String(vaultDir || '').trim();
    if (!dir || !path.isAbsolute(dir)) throw new Error('请先在设置中选择有效的本地知识库（Obsidian）文件夹。');
    const filename = `${sanitizeFilename(entry.title, '视频文稿')}.md`;
    const filePath = path.join(dir, filename);
    const md = renderKnowledgeMarkdown(entry, { bodyOverride });
    atomicWriteFileSync(filePath, md);
    return { filePath, filename };
  }

  remove(id) {
    const before = this.index.length;
    this.index = this.index.filter((item) => item.id !== id);
    if (this.index.length !== before) {
      this.cache.delete(id);
      this.removeShard(id);
      this.saveIndex();
    }
    return this.index.length !== before;
  }

  clear() {
    if (!this.index.length) return;
    for (const item of this.index) {
      this.removeShard(item.id);
    }
    this.index = [];
    this.cache.clear();
    this.saveIndex();
  }
}

module.exports = {
  HistoryStore,
  MAX_HISTORY_ITEMS,
  renderKnowledgeMarkdown,
  buildSearchSnippet,
};
