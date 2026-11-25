(() => {
  'use strict';

  function formatElapsed(ms) {
    const totalSec = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
    const m = Math.floor(totalSec / 60);
    const s = totalSec % 60;
    return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  }

  /** 将行内 **粗体** 与 `代码` 安全构造为 DOM 片段（严禁 innerHTML）。 */
  function appendInlineMarkdown(parent, text) {
    const tokenRe = /(\*\*([^*]+)\*\*|`([^`]+)`)/g;
    let last = 0;
    let match;
    while ((match = tokenRe.exec(text)) !== null) {
      if (match.index > last) parent.append(document.createTextNode(text.slice(last, match.index)));
      if (match[2] != null) {
        const strong = document.createElement('strong');
        strong.textContent = match[2];
        parent.append(strong);
      } else if (match[3] != null) {
        const code = document.createElement('code');
        code.textContent = match[3];
        parent.append(code);
      }
      last = match.index + match[0].length;
    }
    if (last < text.length) parent.append(document.createTextNode(text.slice(last)));
  }

  /** 纯 DOM 轻量 Markdown 渲染器（零 innerHTML / 零 XSS 风险），用于把 AI 摘要/笔记渲染成精致纸感排版。 */
  function renderMarkdownToFragment(text) {
    const frag = document.createDocumentFragment();
    const lines = String(text || '').replace(/\r\n/g, '\n').split('\n');
    let listEl = null;
    let listType = '';

    const flushList = () => {
      if (listEl) {
        frag.append(listEl);
        listEl = null;
        listType = '';
      }
    };

    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line) {
        flushList();
        continue;
      }
      if (/^[-*_]{3,}$/.test(line)) {
        flushList();
        frag.append(document.createElement('hr'));
        continue;
      }
      const heading = line.match(/^(#{1,3})\s+(.+)$/);
      if (heading) {
        flushList();
        const tag = heading[1].length === 1 ? 'h3' : heading[1].length === 2 ? 'h4' : 'h5';
        const el = document.createElement(tag);
        appendInlineMarkdown(el, heading[2].trim());
        frag.append(el);
        continue;
      }
      const quote = line.match(/^>\s*(.+)$/);
      if (quote) {
        flushList();
        const bq = document.createElement('blockquote');
        appendInlineMarkdown(bq, quote[1].trim());
        frag.append(bq);
        continue;
      }
      const bullet = line.match(/^[-*•]\s+(.+)$/);
      if (bullet) {
        if (listType !== 'ul') {
          flushList();
          listEl = document.createElement('ul');
          listType = 'ul';
        }
        const li = document.createElement('li');
        appendInlineMarkdown(li, bullet[1].trim());
        listEl.append(li);
        continue;
      }
      const ordered = line.match(/^\d+[.、]\s*(.+)$/);
      if (ordered) {
        if (listType !== 'ol') {
          flushList();
          listEl = document.createElement('ol');
          listType = 'ol';
        }
        const li = document.createElement('li');
        appendInlineMarkdown(li, ordered[1].trim());
        listEl.append(li);
        continue;
      }
      flushList();
      const p = document.createElement('p');
      appendInlineMarkdown(p, line);
      frag.append(p);
    }
    flushList();
    return frag;
  }

  function looksLikeMarkdown(text) {
    const t = String(text || '');
    return /(?:^|\n)#{1,3}\s+\S/.test(t) || /\*\*[^*\n]+\*\*/.test(t) || /(?:^|\n)[-*•]\s+\S/.test(t);
  }

  /**
   * AI 智能后处理并排工作面板控制器（v2.1）：
   * - 流光进度条 + 实时阶段/耗时/字速/分块遥测；
   * - 可折叠「深度思考过程」卡片，让 GLM-5.3 / DeepSeek-R1 思考等待完全透明；
   * - 极速/深度模式快捷切换；
   * - requestAnimationFrame 合并增量刷新 + 智能贴底滚动；
   * - 纯 DOM 安全 Markdown 精美排版 / 原文编辑双视图 + 历史结果自动缓存恢复。
   */
  function createAiController({
    panel,
    templateSelect,
    speedToggleBtn,
    viewToggleBtn,
    hintEl,
    runBtn,
    stopBtn,
    progressTrackEl,
    progressFillEl,
    stateDotEl,
    statusEl,
    metricsEl,
    thinkCardEl,
    thinkToggleBtn,
    thinkLabelEl,
    thinkBodyEl,
    outputEl,
    renderEl,
    scrollBottomBtn,
    copyBtn,
    applyBtn,
    exportDocxBtn,
    exportMdBtn,
    ttsBtn,
    closeBtn,
    configTipBtn,
    api,
    getAiSettings,
    getBuiltinTemplates,
    getSourceText,
    getCurrentTitle,
    getCurrentHistoryId,
    onApplyToEditor,
    onSendToTts,
    onOpenAiSettings,
    onSpeedModeChange,
    onToast,
  }) {
    let running = false;
    let activeRunId = '';
    let generatedText = '';
    let thinkingText = '';
    let thinkingExpanded = false;
    let viewMode = 'edit'; // 'edit' | 'preview'
    let speedOverride = ''; // '' 表示沿用设置，'fast' | 'deep'
    let cachedOutputs = {}; // { [templateId]: { text, updatedAt } }

    let startedAt = 0;
    let firstTokenAt = 0;
    let thinkStartedAt = 0;
    let thinkEndedAt = 0;
    let timerId = null;
    let rafId = 0;
    let textDirty = false;
    let thinkDirty = false;
    let autoFollow = true;
    let progressMeta = {
      stage: 'idle',
      chunkIndex: 1,
      totalChunks: 1,
      completedChunks: 0,
      inFlightChunks: 0,
      thinkingChars: 0,
      outputChars: 0,
      expectedChars: 0,
    };

    function allTemplates() {
      const cfg = getAiSettings() || {};
      const builtin = getBuiltinTemplates() || [];
      const overrides = cfg.builtinOverrides && typeof cfg.builtinOverrides === 'object' ? cfg.builtinOverrides : {};
      const hidden = new Set(Array.isArray(cfg.hiddenBuiltinIds) ? cfg.hiddenBuiltinIds.map(String) : []);
      const mergedBuiltin = [];
      for (const base of builtin) {
        if (!base || hidden.has(base.id)) continue;
        const ov = overrides[base.id];
        if (ov && typeof ov === 'object') {
          mergedBuiltin.push({
            ...base,
            name: typeof ov.name === 'string' && ov.name.trim() ? ov.name.trim() : base.name,
            hint: typeof ov.hint === 'string' ? ov.hint.trim() : base.hint,
            prompt: typeof ov.prompt === 'string' && ov.prompt.trim() ? ov.prompt.trim() : base.prompt,
            isBuiltin: true,
            isCustomized: true,
          });
        } else {
          mergedBuiltin.push({ ...base, isBuiltin: true, isCustomized: false });
        }
      }
      const custom = (Array.isArray(cfg.customTemplates) ? cfg.customTemplates : []).map((t) => ({
        ...t,
        isBuiltin: false,
        isCustomized: false,
      }));
      return [...mergedBuiltin, ...custom];
    }

    function currentTemplate() {
      return allTemplates().find((t) => t.id === templateSelect.value) || allTemplates()[0] || null;
    }

    function effectiveSpeedMode() {
      if (speedOverride) return speedOverride;
      const cfg = getAiSettings() || {};
      return cfg.speedMode || 'fast';
    }

    function syncSpeedButton() {
      if (!speedToggleBtn) return;
      const mode = effectiveSpeedMode();
      const isDeep = mode === 'deep';
      speedToggleBtn.dataset.mode = mode;
      speedToggleBtn.classList.toggle('is-deep', isDeep);
      speedToggleBtn.textContent = isDeep ? '深度' : '极速';
      speedToggleBtn.title = isDeep
        ? '当前为深度思考模式（更细致但耗时较长），点击切回极速模式'
        : '当前为极速模式（低思考延迟 + 长文并发加速），点击可切换深度思考模式';
    }

    function applyViewMode(nextMode) {
      viewMode = nextMode === 'preview' ? 'preview' : 'edit';
      const hasContent = Boolean(generatedText.trim());
      const showPreview = viewMode === 'preview' && hasContent && !running;
      if (renderEl) {
        renderEl.hidden = !showPreview;
        if (showPreview) renderEl.replaceChildren(renderMarkdownToFragment(generatedText));
      }
      outputEl.hidden = showPreview;
      if (viewToggleBtn) {
        viewToggleBtn.hidden = !hasContent || running;
        viewToggleBtn.textContent = showPreview ? '编辑' : '排版';
        viewToggleBtn.title = showPreview ? '切换为纯文本编辑模式' : '切换为精美阅读排版预览';
      }
    }

    function renderTemplates() {
      const list = allTemplates();
      const prev = templateSelect.value;
      const frag = document.createDocumentFragment();
      if (!list.length) {
        const opt = document.createElement('option');
        opt.value = '';
        opt.textContent = '暂无模板（请点击「配置」添加或恢复默认）';
        frag.append(opt);
      } else {
        for (const tpl of list) {
          const opt = document.createElement('option');
          opt.value = tpl.id;
          const hasCache = Boolean(cachedOutputs && cachedOutputs[tpl.id] && cachedOutputs[tpl.id].text);
          opt.textContent = hasCache ? `${tpl.name} · 已生成` : tpl.name;
          frag.append(opt);
        }
      }
      templateSelect.replaceChildren(frag);
      if (prev && list.some((t) => t.id === prev)) templateSelect.value = prev;
      else if (list[0]) templateSelect.value = list[0].id;
      updateHint();
      syncSpeedButton();
      syncButtons();
    }

    function updateHint() {
      const tpl = currentTemplate();
      hintEl.textContent = (tpl && tpl.hint) || '';
    }

    function setStateDot(state) {
      if (!stateDotEl) return;
      stateDotEl.className = 'ai-state-dot';
      if (state) stateDotEl.classList.add(`is-${state}`);
    }

    function updateMetricsAndProgress() {
      if (!running) return;
      const now = Date.now();
      const elapsedMs = Math.max(0, now - startedAt);
      const chars = generatedText.replace(/\s/g, '').length;
      const parts = [formatElapsed(elapsedMs)];
      if (chars > 0) {
        parts.push(`${chars} 字`);
        const genSec = firstTokenAt ? Math.max(0.5, (now - firstTokenAt) / 1000) : Math.max(1, elapsedMs / 1000);
        parts.push(`${Math.round(chars / genSec)} 字/秒`);
      } else if (progressMeta.thinkingChars > 0) {
        parts.push(`思考 ${progressMeta.thinkingChars} 字`);
      }
      if (metricsEl) metricsEl.textContent = parts.join(' · ');

      if (!progressTrackEl || !progressFillEl) return;
      progressTrackEl.hidden = false;
      const { stage, totalChunks, completedChunks, expectedChars } = progressMeta;
      if (stage === 'connecting' || (stage === 'thinking' && chars === 0)) {
        progressFillEl.classList.add('is-indeterminate');
        progressFillEl.style.width = '';
      } else {
        progressFillEl.classList.remove('is-indeterminate');
        let ratio = 0.1;
        if (totalChunks > 1) {
          const base = completedChunks / totalChunks;
          const partial = expectedChars > 0 ? Math.min(0.95, chars / Math.max(expectedChars * 0.85, 400)) : 0;
          ratio = Math.max(base, partial);
        } else {
          const target = Math.max(expectedChars * 0.45, 500);
          ratio = Math.min(0.95, 0.12 + (chars / target) * 0.82);
        }
        progressFillEl.style.width = `${Math.max(8, Math.min(96, Math.round(ratio * 100)))}%`;
      }
    }

    function updateThinkCard() {
      if (!thinkCardEl || !thinkLabelEl || !thinkBodyEl) return;
      const tChars = thinkingText.replace(/\s/g, '').length;
      if (!tChars) {
        thinkCardEl.hidden = true;
        return;
      }
      thinkCardEl.hidden = false;
      const thinkMs = thinkStartedAt ? Math.max(1000, (thinkEndedAt || Date.now()) - thinkStartedAt) : 0;
      const secText = `${Math.max(1, Math.round(thinkMs / 1000))}s`;
      if (running && !generatedText.trim()) {
        thinkLabelEl.textContent = `模型深度思考中 · 已思考 ${tChars} 字 · ${secText}`;
        thinkCardEl.classList.add('is-active');
      } else {
        thinkLabelEl.textContent = `已完成深度思考（${tChars} 字 · ${secText}）`;
        thinkCardEl.classList.remove('is-active');
      }
      thinkBodyEl.hidden = !thinkingExpanded;
      if (thinkToggleBtn) thinkToggleBtn.setAttribute('aria-expanded', String(thinkingExpanded));
    }

    function scheduleDomFlush() {
      if (rafId) return;
      rafId = window.requestAnimationFrame(() => {
        rafId = 0;
        if (textDirty) {
          textDirty = false;
          outputEl.textContent = generatedText;
          if (autoFollow) {
            outputEl.scrollTop = outputEl.scrollHeight;
            if (scrollBottomBtn) scrollBottomBtn.hidden = true;
          } else if (scrollBottomBtn) {
            scrollBottomBtn.hidden = false;
          }
        }
        if (thinkDirty && thinkBodyEl) {
          thinkDirty = false;
          thinkBodyEl.textContent = thinkingText;
          if (thinkingExpanded) thinkBodyEl.scrollTop = thinkBodyEl.scrollHeight;
          updateThinkCard();
        }
      });
    }

    function syncButtons() {
      const hasOutput = Boolean(generatedText.trim());
      const hasTemplate = allTemplates().length > 0;
      runBtn.hidden = running;
      runBtn.disabled = running || !hasTemplate;
      stopBtn.hidden = !running;
      templateSelect.disabled = running || !hasTemplate;
      if (speedToggleBtn) speedToggleBtn.disabled = running;
      copyBtn.disabled = running || !hasOutput;
      applyBtn.disabled = running || !hasOutput;
      exportDocxBtn.disabled = running || !hasOutput;
      exportMdBtn.disabled = running || !hasOutput;
      if (ttsBtn) ttsBtn.disabled = running || !hasOutput;
      if (viewToggleBtn) viewToggleBtn.hidden = running || !hasOutput;
    }

    function restoreCachedForSelectedTemplate() {
      if (running) return;
      const tpl = currentTemplate();
      const cached = tpl && cachedOutputs && cachedOutputs[tpl.id];
      thinkingText = '';
      thinkingExpanded = false;
      updateThinkCard();
      if (progressTrackEl) progressTrackEl.hidden = true;
      if (metricsEl) metricsEl.textContent = '';
      if (cached && cached.text) {
        generatedText = cached.text;
        outputEl.textContent = generatedText;
        statusEl.classList.remove('is-err');
        setStateDot('ok');
        const chars = generatedText.replace(/\s/g, '').length;
        statusEl.textContent = `已恢复上次整理结果 · 共 ${chars} 字`;
        applyViewMode(tpl.markdownOutput || looksLikeMarkdown(generatedText) ? 'preview' : 'edit');
      } else {
        generatedText = '';
        outputEl.textContent = '';
        statusEl.classList.remove('is-err');
        setStateDot('');
        statusEl.textContent = '选择模板后点击「开始整理」';
        applyViewMode('edit');
      }
      syncButtons();
    }

    function open() {
      renderTemplates();
      panel.hidden = false;
      syncSpeedButton();
      if (!running && !generatedText.trim()) restoreCachedForSelectedTemplate();
      syncButtons();
    }

    function close() {
      if (running) api.aiCancel();
      panel.hidden = true;
    }

    async function startRun() {
      if (running) return;
      const aiCfg = getAiSettings() || {};
      if (!aiCfg.baseUrl || !aiCfg.model || (aiCfg.preset !== 'ollama' && !aiCfg.hasApiKey)) {
        onToast?.('请先在「设置 → AI 智能整理」配置模型或本地 Ollama');
        onOpenAiSettings?.();
        return;
      }
      const tpl = currentTemplate();
      const sourceText = String(getSourceText(tpl) || '').trim();
      if (!sourceText) {
        onToast?.('当前文稿为空，无法进行 AI 整理');
        return;
      }
      running = true;
      activeRunId = String(Date.now());
      generatedText = '';
      thinkingText = '';
      thinkingExpanded = false;
      autoFollow = true;
      startedAt = Date.now();
      firstTokenAt = 0;
      thinkStartedAt = 0;
      thinkEndedAt = 0;
      progressMeta = {
        stage: 'connecting',
        chunkIndex: 1,
        totalChunks: 1,
        completedChunks: 0,
        inFlightChunks: 1,
        thinkingChars: 0,
        outputChars: 0,
        expectedChars: sourceText.length,
      };

      applyViewMode('edit');
      outputEl.textContent = '';
      if (scrollBottomBtn) scrollBottomBtn.hidden = true;
      if (thinkCardEl) thinkCardEl.hidden = true;
      if (thinkBodyEl) thinkBodyEl.textContent = '';
      statusEl.classList.remove('is-err');
      setStateDot('busy');
      const modeText = effectiveSpeedMode() === 'deep' ? '深度模式' : '极速模式';
      statusEl.textContent = `正在连接 ${aiCfg.model}（${modeText}）…`;
      if (metricsEl) metricsEl.textContent = '00:00';
      if (progressTrackEl && progressFillEl) {
        progressTrackEl.hidden = false;
        progressFillEl.classList.add('is-indeterminate');
        progressFillEl.style.width = '';
      }
      clearInterval(timerId);
      timerId = setInterval(updateMetricsAndProgress, 500);
      syncButtons();

      const reply = await api.aiRun({
        runId: activeRunId,
        templateId: templateSelect.value,
        speedMode: effectiveSpeedMode(),
        historyId: getCurrentHistoryId ? getCurrentHistoryId() : null,
        text: sourceText,
      });

      running = false;
      clearInterval(timerId);
      timerId = null;
      if (rafId) {
        window.cancelAnimationFrame(rafId);
        rafId = 0;
      }
      if (thinkStartedAt && !thinkEndedAt) thinkEndedAt = Date.now();

      if (reply.ok) {
        generatedText = reply.text || generatedText;
        outputEl.textContent = generatedText;
        if (tpl) {
          cachedOutputs = { ...cachedOutputs, [tpl.id]: { text: generatedText, updatedAt: Date.now() } };
          renderTemplates();
        }
        statusEl.classList.remove('is-err');
        setStateDot('ok');
        const elapsed = formatElapsed(Date.now() - startedAt);
        const chars = generatedText.replace(/\s/g, '').length;
        statusEl.textContent = `整理完成 · 共 ${chars} 字`;
        if (metricsEl) metricsEl.textContent = `耗时 ${elapsed}`;
        if (progressTrackEl && progressFillEl) {
          progressFillEl.classList.remove('is-indeterminate');
          progressFillEl.style.width = '100%';
          setTimeout(() => {
            if (!running && progressTrackEl) progressTrackEl.hidden = true;
          }, 800);
        }
        updateThinkCard();
        applyViewMode((tpl && tpl.markdownOutput) || looksLikeMarkdown(generatedText) ? 'preview' : 'edit');
      } else if (reply.error && reply.error.code === 'ABORTED') {
        statusEl.classList.remove('is-err');
        setStateDot('');
        statusEl.textContent = generatedText.trim() ? '已停止生成（保留已输出内容）' : '已停止生成';
        if (progressTrackEl) progressTrackEl.hidden = true;
        updateThinkCard();
      } else {
        statusEl.classList.add('is-err');
        setStateDot('err');
        statusEl.textContent = (reply.error && reply.error.message) || 'AI 整理失败';
        if (progressTrackEl) progressTrackEl.hidden = true;
        onToast?.(statusEl.textContent, null, { isError: true });
      }
      syncButtons();
    }

    function handleChunk(event) {
      if (!event || event.runId !== activeRunId) return;
      if (event.type === 'thinking' && event.thinking) {
        if (!thinkStartedAt) thinkStartedAt = Date.now();
        thinkingText += event.thinking;
        thinkDirty = true;
        if (!generatedText.trim()) {
          statusEl.textContent = '模型正在深度思考（完成后自动流式输出正文）…';
        }
        scheduleDomFlush();
        return;
      }
      if (event.type === 'delta' && event.delta) {
        if (!firstTokenAt) {
          firstTokenAt = Date.now();
          if (thinkStartedAt && !thinkEndedAt) {
            thinkEndedAt = Date.now();
            thinkingExpanded = false;
            updateThinkCard();
          }
        }
        generatedText += event.delta;
        textDirty = true;
        scheduleDomFlush();
        return;
      }
      if (event.type === 'progress') {
        progressMeta = { ...progressMeta, ...event };
        const { stage, chunkIndex, totalChunks, inFlightChunks } = progressMeta;
        if (stage === 'thinking' && !generatedText.trim()) {
          statusEl.textContent =
            totalChunks > 1
              ? `第 ${chunkIndex}/${totalChunks} 段思考中${inFlightChunks > 1 ? ` · ${inFlightChunks} 路并行` : ''}…`
              : '模型正在深度思考…';
        } else if (stage === 'streaming') {
          statusEl.textContent =
            totalChunks > 1
              ? `第 ${chunkIndex}/${totalChunks} 段流式生成中${inFlightChunks > 1 ? ` · 后台并行加速` : ''}…`
              : '正在流式生成正文…';
        }
        updateMetricsAndProgress();
      }
    }

    async function exportAiOutput(format) {
      const body = generatedText.trim() || outputEl.textContent.trim();
      if (!body) return;
      const tpl = currentTemplate();
      const suffix = tpl ? `-${tpl.name}` : '-AI整理';
      const reply = await api.saveExport({
        format,
        body,
        isMarkdown: format === 'docx' && ((tpl && tpl.markdownOutput) || looksLikeMarkdown(body)),
        titleOverride: `${getCurrentTitle() || '视频文稿'}${suffix}`,
      });
      if (reply.ok) {
        onToast?.(`已保存：${reply.filePath}`, { label: '在文件夹中显示', run: () => api.showInFolder(reply.filePath) });
      } else if (!reply.canceled) {
        onToast?.(reply.error ? reply.error.message : '保存失败', null, { isError: true });
      }
    }

    templateSelect.addEventListener('change', () => {
      updateHint();
      restoreCachedForSelectedTemplate();
    });
    if (speedToggleBtn) {
      speedToggleBtn.addEventListener('click', async () => {
        if (running) return;
        const next = effectiveSpeedMode() === 'deep' ? 'fast' : 'deep';
        speedOverride = next;
        syncSpeedButton();
        onSpeedModeChange?.(next);
        onToast?.(next === 'fast' ? '已切换至极速模式（更快出字 + 长文并发）' : '已切换至深度思考模式（更细致但耗时略长）');
      });
    }
    if (viewToggleBtn) {
      viewToggleBtn.addEventListener('click', () => {
        applyViewMode(viewMode === 'preview' ? 'edit' : 'preview');
      });
    }
    if (thinkToggleBtn) {
      thinkToggleBtn.addEventListener('click', () => {
        thinkingExpanded = !thinkingExpanded;
        updateThinkCard();
        if (thinkingExpanded && thinkBodyEl) {
          thinkBodyEl.textContent = thinkingText;
          thinkBodyEl.scrollTop = thinkBodyEl.scrollHeight;
        }
      });
    }
    outputEl.addEventListener('scroll', () => {
      if (!running) return;
      const gap = outputEl.scrollHeight - outputEl.scrollTop - outputEl.clientHeight;
      autoFollow = gap < 36;
      if (scrollBottomBtn) scrollBottomBtn.hidden = autoFollow;
    });
    if (scrollBottomBtn) {
      scrollBottomBtn.addEventListener('click', () => {
        autoFollow = true;
        outputEl.scrollTop = outputEl.scrollHeight;
        scrollBottomBtn.hidden = true;
      });
    }
    runBtn.addEventListener('click', startRun);
    stopBtn.addEventListener('click', () => api.aiCancel());
    closeBtn.addEventListener('click', close);
    configTipBtn.addEventListener('click', () => onOpenAiSettings?.());
    outputEl.addEventListener('input', () => {
      generatedText = outputEl.textContent;
      syncButtons();
    });
    copyBtn.addEventListener('click', async () => {
      const text = generatedText.trim() || outputEl.textContent.trim();
      if (!text) return;
      try {
        await navigator.clipboard.writeText(text);
        const orig = copyBtn.textContent;
        copyBtn.textContent = '✓ 已复制';
        copyBtn.classList.add('is-copied');
        setTimeout(() => {
          copyBtn.textContent = orig;
          copyBtn.classList.remove('is-copied');
        }, 1500);
        onToast?.('已复制 AI 整理结果');
      } catch {
        onToast?.('复制失败，请手动全选复制');
      }
    });
    applyBtn.addEventListener('click', () => {
      const text = generatedText.trim() || outputEl.textContent.trim();
      if (!text) return;
      onApplyToEditor?.(text);
      onToast?.('已应用到正文（可随时点击“恢复原文”撤回）');
    });
    exportDocxBtn.addEventListener('click', () => exportAiOutput('docx'));
    exportMdBtn.addEventListener('click', () => exportAiOutput('md'));
    if (ttsBtn) {
      ttsBtn.addEventListener('click', () => {
        const body = generatedText.trim() || outputEl.textContent.trim();
        if (!body) return;
        onSendToTts?.(body);
      });
    }

    return {
      open,
      close,
      isOpen: () => !panel.hidden,
      getGeneratedText: () => generatedText.trim() || outputEl.textContent.trim(),
      renderTemplates,
      syncSpeedButton,
      handleChunk,
      loadCachedOutputs: (outputs = {}) => {
        cachedOutputs = outputs && typeof outputs === 'object' ? { ...outputs } : {};
        renderTemplates();
        if (!running) restoreCachedForSelectedTemplate();
      },
      resetOutput: () => {
        if (!running) {
          cachedOutputs = {};
          generatedText = '';
          thinkingText = '';
          thinkingExpanded = false;
          outputEl.textContent = '';
          if (renderEl) renderEl.replaceChildren();
          updateThinkCard();
          if (progressTrackEl) progressTrackEl.hidden = true;
          if (metricsEl) metricsEl.textContent = '';
          setStateDot('');
          statusEl.classList.remove('is-err');
          statusEl.textContent = '选择模板后点击「开始整理」';
          renderTemplates();
          applyViewMode('edit');
          syncButtons();
        }
      },
    };
  }

  window.BiliAi = { createAiController, renderMarkdownToFragment };
})();
