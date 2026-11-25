(() => {
  'use strict';

  const STATUS_TEXT = {
    pending: '等待中',
    running: '处理中',
    done: '已完成',
    error: '失败',
    canceled: '已取消',
  };

  /**
   * 批量任务队列面板控制器：
   * 负责队列抽屉渲染、任务取消/重试/清空、多篇合并导出与批量分文件导出。
   */
  function createQueueController({
    drawer,
    backdrop,
    badgeEl,
    summaryEl,
    listEl,
    closeBtn,
    cancelAllBtn,
    clearBtn,
    mergeDocxBtn,
    mergeMdBtn,
    batchFolderBtn,
    batchFormatSelect,
    api,
    onOpenHistory,
    onToast,
  }) {
    let snapshot = { running: false, total: 0, done: 0, failed: 0, pending: 0, items: [] };

    function open() {
      backdrop.hidden = false;
      drawer.hidden = false;
      render();
    }

    function close() {
      backdrop.hidden = true;
      drawer.hidden = true;
    }

    function update(next) {
      if (!next || typeof next !== 'object') return;
      snapshot = next;
      render();
    }

    function render() {
      const { running, total, done, failed, items } = snapshot;
      badgeEl.hidden = total === 0;
      badgeEl.textContent = running ? `${done}/${total}` : String(total);
      badgeEl.classList.toggle('is-running', running);

      summaryEl.textContent = total
        ? `共 ${total} 项 · 已完成 ${done}${failed ? ` · 失败 ${failed}` : ''}${running ? ' · 执行中…' : ''}`
        : '暂无任务，可添加链接或拖入文件';

      const hasDone = done > 0;
      cancelAllBtn.disabled = !running && !items.some((i) => i.status === 'pending');
      clearBtn.disabled = !items.some((i) => i.status !== 'running' && i.status !== 'pending');
      mergeDocxBtn.disabled = !hasDone;
      mergeMdBtn.disabled = !hasDone;
      batchFormatSelect.disabled = !hasDone;
      batchFolderBtn.disabled = !hasDone;

      if (!items.length) {
        const empty = document.createElement('div');
        empty.className = 'history-empty';
        empty.textContent = '暂无批量任务';
        listEl.replaceChildren(empty);
        return;
      }

      const frag = document.createDocumentFragment();
      for (const item of items) {
        const card = document.createElement('div');
        card.className = `queue-item is-${item.status}`;

        const top = document.createElement('div');
        top.className = 'queue-item-top';
        const title = document.createElement('span');
        title.className = 'queue-item-title';
        title.textContent = item.label;
        title.title = item.label;
        const status = document.createElement('span');
        status.className = `queue-status is-${item.status}`;
        status.textContent = item.status === 'running' && item.percent > 0 ? `${item.percent}%` : STATUS_TEXT[item.status] || item.status;
        top.append(title, status);

        const msg = document.createElement('div');
        msg.className = 'queue-item-msg muted small';
        msg.textContent = item.message || '';

        const actions = document.createElement('div');
        actions.className = 'queue-item-actions';
        if (item.status === 'done' && item.historyId) {
          const openBtn = document.createElement('button');
          openBtn.type = 'button';
          openBtn.className = 'link small';
          openBtn.textContent = '查看文稿';
          openBtn.addEventListener('click', () => {
            close();
            onOpenHistory?.(item.historyId);
          });
          actions.append(openBtn);
        }
        if (item.status === 'error' || item.status === 'canceled') {
          const retryBtn = document.createElement('button');
          retryBtn.type = 'button';
          retryBtn.className = 'link small';
          retryBtn.textContent = '重试';
          retryBtn.addEventListener('click', () => api.queueRetry(item.id));
          actions.append(retryBtn);
        }
        if (item.status === 'running' || item.status === 'pending') {
          const cancelBtn = document.createElement('button');
          cancelBtn.type = 'button';
          cancelBtn.className = 'link small';
          cancelBtn.textContent = '取消';
          cancelBtn.addEventListener('click', () => api.queueCancel(item.id));
          actions.append(cancelBtn);
        } else {
          const rmBtn = document.createElement('button');
          rmBtn.type = 'button';
          rmBtn.className = 'link small';
          rmBtn.textContent = '移除';
          rmBtn.addEventListener('click', () => api.queueRemove(item.id));
          actions.append(rmBtn);
        }

        card.append(top, msg);
        if (item.status === 'running') {
          const bar = document.createElement('div');
          bar.className = 'bar';
          const fill = document.createElement('div');
          fill.className = item.percent > 0 ? 'bar-fill' : 'bar-fill is-indeterminate';
          if (item.percent > 0) fill.style.width = `${item.percent}%`;
          bar.append(fill);
          card.append(bar);
        }
        card.append(actions);
        frag.append(card);
      }
      listEl.replaceChildren(frag);
    }

    async function exportMerged(format) {
      const reply = await api.queueExportMerged({ format });
      if (reply.ok) {
        onToast?.(`已合并导出 ${reply.count} 篇：${reply.filePath}`, {
          label: '在文件夹中显示',
          run: () => api.showInFolder(reply.filePath),
        });
      } else if (!reply.canceled) {
        onToast?.(reply.error ? reply.error.message : '合并导出失败', null, { isError: true });
      }
    }

    async function exportBatchFolder() {
      const format = batchFormatSelect.value || 'docx';
      const reply = await api.queueExportFolder({ format });
      if (reply.ok) {
        onToast?.(`已批量导出 ${reply.count} 篇到文件夹`, {
          label: '打开文件夹',
          run: () => api.showInFolder(reply.outDir),
        });
      } else if (!reply.canceled) {
        onToast?.(reply.error ? reply.error.message : '批量导出失败', null, { isError: true });
      }
    }

    closeBtn.addEventListener('click', close);
    backdrop.addEventListener('click', close);
    cancelAllBtn.addEventListener('click', () => api.queueCancelAll());
    clearBtn.addEventListener('click', () => api.queueClearFinished());
    mergeDocxBtn.addEventListener('click', () => exportMerged('docx'));
    mergeMdBtn.addEventListener('click', () => exportMerged('md'));
    batchFolderBtn.addEventListener('click', exportBatchFolder);

    return {
      open,
      close,
      isOpen: () => !drawer.hidden,
      update,
      getSnapshot: () => snapshot,
    };
  }

  window.BiliQueue = { createQueueController };
})();
