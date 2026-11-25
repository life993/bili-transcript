'use strict';

const crypto = require('node:crypto');

/**
 * 串行批量任务队列：支持混合入队多平台链接、多 P 分集与本地音视频文件。
 * 串行执行可避免多路本地 Whisper 互相抢占 GPU/内存，也防止触发平台并发风控。
 */
class TaskQueue {
  constructor({ runner, onChange = () => {}, onComplete = () => {} } = {}) {
    if (typeof runner !== 'function') throw new TypeError('TaskQueue 需要 runner 函数');
    this.runner = runner;
    this.onChange = onChange;
    this.onComplete = onComplete;
    this.items = [];
    this.running = false;
    this.activeAbort = null;
    this.activeId = null;
  }

  snapshot() {
    const total = this.items.length;
    const done = this.items.filter((i) => i.status === 'done').length;
    const failed = this.items.filter((i) => i.status === 'error').length;
    const pending = this.items.filter((i) => i.status === 'pending').length;
    return {
      running: this.running,
      total,
      done,
      failed,
      pending,
      activeId: this.activeId,
      items: this.items.map((item) => ({
        id: item.id,
        kind: item.kind,
        label: item.label,
        status: item.status,
        percent: item.percent,
        message: item.message,
        historyId: item.historyId,
        chars: item.chars,
        error: item.error,
        createdAt: item.createdAt,
        finishedAt: item.finishedAt,
      })),
    };
  }

  emit() {
    this.onChange(this.snapshot());
  }

  enqueue(tasks = []) {
    const added = [];
    const now = Date.now();
    for (const raw of Array.isArray(tasks) ? tasks : [tasks]) {
      if (!raw || typeof raw !== 'object') continue;
      const item = {
        id: crypto.randomUUID(),
        kind: raw.kind || 'url',
        label: String(raw.label || raw.input || raw.filePath || '任务').trim(),
        payload: raw,
        status: 'pending',
        percent: 0,
        message: '等待中',
        historyId: null,
        chars: 0,
        error: '',
        createdAt: now,
        finishedAt: 0,
      };
      this.items.push(item);
      added.push(item.id);
    }
    if (added.length) {
      this.emit();
      this._pump();
    }
    return added;
  }

  cancelItem(id) {
    const item = this.items.find((i) => i.id === id);
    if (!item) return false;
    if (item.status === 'running' && this.activeId === id && this.activeAbort) {
      this.activeAbort.abort();
      return true;
    }
    if (item.status === 'pending') {
      item.status = 'canceled';
      item.message = '已取消';
      item.finishedAt = Date.now();
      this.emit();
      return true;
    }
    return false;
  }

  cancelAll() {
    for (const item of this.items) {
      if (item.status === 'pending') {
        item.status = 'canceled';
        item.message = '已取消';
        item.finishedAt = Date.now();
      }
    }
    if (this.activeAbort) this.activeAbort.abort();
    this.emit();
  }

  retryItem(id) {
    const item = this.items.find((i) => i.id === id);
    if (!item || (item.status !== 'error' && item.status !== 'canceled')) return false;
    item.status = 'pending';
    item.percent = 0;
    item.message = '等待重试';
    item.error = '';
    item.finishedAt = 0;
    this.emit();
    this._pump();
    return true;
  }

  removeItem(id) {
    const idx = this.items.findIndex((i) => i.id === id);
    if (idx < 0 || this.items[idx].status === 'running') return false;
    this.items.splice(idx, 1);
    this.emit();
    return true;
  }

  clearFinished() {
    const before = this.items.length;
    this.items = this.items.filter((i) => i.status === 'running' || i.status === 'pending');
    if (this.items.length !== before) this.emit();
  }

  getDoneHistoryIds() {
    return this.items.filter((i) => i.status === 'done' && i.historyId).map((i) => i.historyId);
  }

  async _pump() {
    if (this.running) return;
    this.running = true;
    let processedInBatch = 0;
    try {
      for (;;) {
        const next = this.items.find((i) => i.status === 'pending');
        if (!next) break;
        processedInBatch += 1;
        this.activeId = next.id;
        this.activeAbort = new AbortController();
        next.status = 'running';
        next.percent = 0;
        next.message = '准备中';
        this.emit();

        try {
          const outcome = await this.runner(next.payload, {
            signal: this.activeAbort.signal,
            onProgress: (ev) => {
              if (!ev) return;
              if (ev.message) next.message = ev.message;
              if (Number.isFinite(ev.percent)) next.percent = Math.max(0, Math.min(100, Math.round(ev.percent)));
              this.emit();
            },
          });
          next.status = 'done';
          next.percent = 100;
          next.historyId = (outcome && outcome.historyId) || null;
          next.chars = (outcome && outcome.chars) || 0;
          if (outcome && outcome.title) next.label = outcome.title;
          next.message = next.chars ? `完成 · ${next.chars} 字` : '完成';
          next.finishedAt = Date.now();
        } catch (err) {
          if (err && err.name === 'AbortError') {
            next.status = 'canceled';
            next.message = '已取消';
          } else {
            next.status = 'error';
            next.error = (err && (err.userMessage || err.message)) || String(err || '处理失败');
            next.message = next.error;
          }
          next.finishedAt = Date.now();
        } finally {
          this.activeId = null;
          this.activeAbort = null;
          this.emit();
        }
      }
    } finally {
      this.running = false;
      this.emit();
      if (processedInBatch > 0) {
        this.onComplete(this.snapshot());
      }
    }
  }
}

module.exports = { TaskQueue };
