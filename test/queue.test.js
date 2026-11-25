'use strict';

const test = require('node:test');
const assert = require('node:assert');

const { TaskQueue } = require('../electron/lib/queue');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test('批量任务队列：严格串行执行、单条失败不影响后续、支持重试与清理', async () => {
  let active = 0;
  let maxActive = 0;
  let failOnce = true;
  const completedSnaps = [];

  const queue = new TaskQueue({
    runner: async (payload, { onProgress }) => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      onProgress({ percent: 40, message: '识别中' });
      await sleep(15);
      active -= 1;
      if (payload.failFirst && failOnce) {
        failOnce = false;
        throw new Error('模拟网络超时');
      }
      return { historyId: `h-${payload.tag}`, title: `标题-${payload.tag}`, chars: 120 };
    },
    onComplete: (snap) => completedSnaps.push(snap),
  });

  const ids = queue.enqueue([
    { kind: 'url', label: '任务1', tag: '1' },
    { kind: 'url', label: '任务2', tag: '2', failFirst: true },
    { kind: 'local', label: '任务3', tag: '3' },
  ]);
  assert.equal(ids.length, 3);

  while (queue.running) await sleep(10);

  assert.equal(maxActive, 1, '队列必须严格串行执行');
  const snap1 = queue.snapshot();
  assert.equal(snap1.done, 2);
  assert.equal(snap1.failed, 1);
  assert.equal(snap1.items[0].label, '标题-1');
  assert.equal(snap1.items[1].status, 'error');
  assert.match(snap1.items[1].error, /模拟网络超时/);
  assert.deepEqual(queue.getDoneHistoryIds(), ['h-1', 'h-3']);
  assert.equal(completedSnaps.length, 1);

  // 重试第 2 项
  assert.equal(queue.retryItem(ids[1]), true);
  while (queue.running) await sleep(10);
  const snap2 = queue.snapshot();
  assert.equal(snap2.done, 3);
  assert.equal(snap2.failed, 0);
  assert.deepEqual(queue.getDoneHistoryIds(), ['h-1', 'h-2', 'h-3']);

  // 移除单条与清空已完成
  assert.equal(queue.removeItem(ids[0]), true);
  assert.equal(queue.snapshot().total, 2);
  queue.clearFinished();
  assert.equal(queue.snapshot().total, 0);
});

test('批量任务队列：支持取消运行中任务与待执行任务', async () => {
  const queue = new TaskQueue({
    runner: async (payload, { signal }) => {
      await new Promise((resolve, reject) => {
        const timer = setTimeout(resolve, 200);
        signal.addEventListener('abort', () => {
          clearTimeout(timer);
          const err = new Error('已取消');
          err.name = 'AbortError';
          reject(err);
        });
      });
      return { historyId: `h-${payload.tag}`, chars: 10 };
    },
  });

  const ids = queue.enqueue([
    { kind: 'url', label: 'A', tag: 'a' },
    { kind: 'url', label: 'B', tag: 'b' },
  ]);
  await sleep(15);
  // 取消待执行的 B，再取消运行中的 A
  assert.equal(queue.cancelItem(ids[1]), true);
  assert.equal(queue.cancelItem(ids[0]), true);
  while (queue.running) await sleep(10);

  const snap = queue.snapshot();
  assert.equal(snap.items[0].status, 'canceled');
  assert.equal(snap.items[1].status, 'canceled');
});
