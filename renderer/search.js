(() => {
  'use strict';

  /**
   * 轻量级编辑器查找与替换控制器：
   * 直接在纯文本缓冲区与 contenteditable="plaintext-only" 上定位选区，
   * 不引入富文本 DOM 污染，兼容大篇幅文稿与原生撤销栈。
   */
  function createFindController({ bar, findInput, replaceInput, countEl, prevBtn, nextBtn, replaceBtn, replaceAllBtn, closeBtn, getEditor, getText, setText, onToast }) {
    let matches = [];
    let currentIndex = -1;

    function computeMatches() {
      const query = findInput.value;
      const text = getText();
      matches = [];
      if (query) {
        const lowerText = text.toLowerCase();
        const lowerQuery = query.toLowerCase();
        let pos = 0;
        while (pos <= lowerText.length - lowerQuery.length) {
          const hit = lowerText.indexOf(lowerQuery, pos);
          if (hit === -1) break;
          matches.push({ start: hit, end: hit + query.length });
          pos = hit + Math.max(1, lowerQuery.length);
        }
      }
      if (!matches.length) currentIndex = -1;
      else if (currentIndex < 0 || currentIndex >= matches.length) currentIndex = 0;
      renderCount();
    }

    function renderCount() {
      const query = findInput.value;
      const hasMatches = matches.length > 0;
      if (!query) {
        countEl.textContent = '';
      } else if (!hasMatches) {
        countEl.textContent = '0 / 0';
      } else {
        countEl.textContent = `${currentIndex + 1} / ${matches.length}`;
      }
      prevBtn.disabled = !hasMatches;
      nextBtn.disabled = !hasMatches;
      replaceBtn.disabled = !hasMatches;
      replaceAllBtn.disabled = !hasMatches;
    }

    function clearHighlights() {
      if (typeof CSS !== 'undefined' && CSS.highlights) {
        CSS.highlights.delete('bili-find');
        CSS.highlights.delete('bili-find-current');
      }
    }

    /** 把字符偏移列表映射为 DOM Range，并用 CSS Custom Highlight API 渲染全量与当前命中高亮。 */
    function buildRangesAndHighlight() {
      clearHighlights();
      const editor = getEditor();
      if (!editor || !matches.length) return [];

      const textNodes = [];
      const walker = document.createTreeWalker(editor, NodeFilter.SHOW_TEXT);
      let cursor = 0;
      let node = walker.nextNode();
      while (node) {
        const len = node.nodeValue.length;
        textNodes.push({ node, start: cursor, end: cursor + len });
        cursor += len;
        node = walker.nextNode();
      }
      if (!textNodes.length) return [];

      const locate = (pos) => {
        let lo = 0;
        let hi = textNodes.length - 1;
        while (lo <= hi) {
          const mid = (lo + hi) >> 1;
          const item = textNodes[mid];
          if (pos < item.start) hi = mid - 1;
          else if (pos > item.end) lo = mid + 1;
          else return { node: item.node, offset: pos - item.start };
        }
        const last = textNodes[textNodes.length - 1];
        return { node: last.node, offset: last.node.nodeValue.length };
      };

      const ranges = [];
      for (const hit of matches) {
        const s = locate(hit.start);
        const e = locate(hit.end);
        const range = document.createRange();
        range.setStart(s.node, s.offset);
        range.setEnd(e.node, e.offset);
        ranges.push(range);
      }

      if (typeof CSS !== 'undefined' && CSS.highlights && typeof Highlight === 'function') {
        const otherRanges = ranges.filter((_r, idx) => idx !== currentIndex);
        if (otherRanges.length) CSS.highlights.set('bili-find', new Highlight(...otherRanges));
        if (currentIndex >= 0 && ranges[currentIndex]) {
          CSS.highlights.set('bili-find-current', new Highlight(ranges[currentIndex]));
        }
      }
      return ranges;
    }

    function jump(step = 0) {
      if (!matches.length) {
        clearHighlights();
        return;
      }
      currentIndex = (currentIndex + step + matches.length) % matches.length;
      renderCount();
      const ranges = buildRangesAndHighlight();
      const range = ranges[currentIndex];
      const editor = getEditor();
      if (!range || !editor) return;

      // 当 CSS Highlight 不可用时回退到原生选区高亮
      if (!(typeof CSS !== 'undefined' && CSS.highlights && typeof Highlight === 'function')) {
        const selection = window.getSelection();
        selection.removeAllRanges();
        selection.addRange(range);
      }

      const rect = range.getBoundingClientRect();
      const editorRect = editor.getBoundingClientRect();
      if (rect.height > 0 && (rect.top < editorRect.top + 32 || rect.bottom > editorRect.bottom - 32)) {
        const delta = rect.top - editorRect.top - editorRect.height * 0.35;
        editor.scrollTop += delta;
      }
    }

    function replaceOne() {
      if (!matches.length || currentIndex < 0) return;
      const target = matches[currentIndex];
      const text = getText();
      const replacement = replaceInput.value;
      const nextText = `${text.slice(0, target.start)}${replacement}${text.slice(target.end)}`;
      setText(nextText);
      computeMatches();
      if (matches.length) {
        if (currentIndex >= matches.length) currentIndex = 0;
        jump(0);
      }
    }

    function replaceAll() {
      const query = findInput.value;
      if (!query || !matches.length) return;
      const count = matches.length;
      const text = getText();
      const replacement = replaceInput.value;
      let cursor = 0;
      let out = '';
      for (const hit of matches) {
        out += text.slice(cursor, hit.start) + replacement;
        cursor = hit.end;
      }
      out += text.slice(cursor);
      setText(out);
      computeMatches();
      onToast?.(`已替换 ${count} 处`);
    }

    function open() {
      bar.hidden = false;
      const sel = window.getSelection();
      const selected = sel ? sel.toString().trim() : '';
      if (selected && selected.length <= 40 && !selected.includes('\n')) {
        findInput.value = selected;
      }
      computeMatches();
      findInput.focus();
      findInput.select();
    }

    function close() {
      bar.hidden = true;
      matches = [];
      currentIndex = -1;
      clearHighlights();
      renderCount();
    }

    findInput.addEventListener('input', () => {
      currentIndex = 0;
      computeMatches();
      if (matches.length) jump(0);
      else clearHighlights();
    });
    findInput.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') {
        event.preventDefault();
        jump(event.shiftKey ? -1 : 1);
      } else if (event.key === 'Escape') {
        event.preventDefault();
        close();
        getEditor()?.focus();
      }
    });
    replaceInput.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') {
        event.preventDefault();
        replaceOne();
      } else if (event.key === 'Escape') {
        event.preventDefault();
        close();
        getEditor()?.focus();
      }
    });

    prevBtn.addEventListener('click', () => jump(-1));
    nextBtn.addEventListener('click', () => jump(1));
    replaceBtn.addEventListener('click', replaceOne);
    replaceAllBtn.addEventListener('click', replaceAll);
    closeBtn.addEventListener('click', () => {
      close();
      getEditor()?.focus();
    });

    return {
      open,
      close,
      isOpen: () => !bar.hidden,
      refresh: () => {
        if (!bar.hidden) computeMatches();
      },
    };
  }

  window.BiliSearch = { createFindController };
})();
