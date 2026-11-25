(() => {
  'use strict';

  function formatClock(sec) {
    const total = Math.max(0, Math.floor(Number(sec) || 0));
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = total % 60;
    return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}` : `${m}:${String(s).padStart(2, '0')}`;
  }

  /** 解析时间戳字符串如 "[03:25]" 或 "[1:02:10]" 为秒数。 */
  function parseTimestampToken(line) {
    const m = String(line || '').match(/\[(?:(\d+):)?(\d{1,2}):(\d{2})\]/);
    if (!m) return null;
    const h = m[1] ? Number(m[1]) : 0;
    return h * 3600 + Number(m[2]) * 60 + Number(m[3]);
  }

  /**
   * 音画对照播控控制器：
   * - 本地音视频文件：底栏受控迷你播放器（bili-media:// Range 流）+ ±5s 微调快进退 + 拖拽实时预览 + 倍速调节；
   * - B 站 / 抖音 / 小红书：支持按时间戳直接跳转浏览器原视频（B 站精确到 ?t=秒数）。
   */
  function createPlayerController({
    bar,
    audioEl,
    playBtn,
    playIconEl,
    playTextEl,
    backBtn,
    forwardBtn,
    seekEl,
    timeEl,
    speedEl,
    api,
    onToast,
  }) {
    let seeking = false;

    function syncTime(overrideCurrent = null) {
      const dur = Number.isFinite(audioEl.duration) && audioEl.duration > 0 ? audioEl.duration : 0;
      const cur = overrideCurrent !== null ? overrideCurrent : audioEl.currentTime || 0;
      timeEl.textContent = `${formatClock(cur)} / ${formatClock(dur)}`;
      if (!seeking && dur > 0) {
        seekEl.value = String(Math.round((cur / dur) * 1000));
      }
    }

    function syncPlayState() {
      const paused = audioEl.paused;
      if (playTextEl) playTextEl.textContent = paused ? '播放' : '暂停';
      else playBtn.textContent = paused ? '播放' : '暂停';
      if (playIconEl) {
        const use = playIconEl.querySelector('use');
        if (use) use.setAttribute('href', paused ? '#i-play' : '#i-pause');
      }
    }

    let loadedKey = '';
    let loadingOnline = false;

    function getResultKey(result) {
      if (!result) return '';
      const v = result.video || {};
      return `${result.source || ''}:${result.localPath || v.bvid || v.aid || result.pageUrl || ''}:${(result.page && result.page.cid) || 0}`;
    }

    function reset() {
      loadedKey = '';
      loadingOnline = false;
      audioEl.pause();
      audioEl.removeAttribute('src');
      audioEl.load();
      bar.hidden = true;
      seekEl.value = '0';
      timeEl.textContent = '0:00 / 0:00';
      syncPlayState();
    }

    async function load(result) {
      if (!result || result.source !== 'local' || !result.localPath) {
        reset();
        return;
      }
      let mediaUrl = result.mediaUrl || '';
      if (!mediaUrl) {
        const reg = await api.registerMediaUrl(result.localPath);
        if (reg && reg.ok && reg.url) mediaUrl = reg.url;
      }
      if (!mediaUrl) {
        reset();
        return;
      }
      loadedKey = getResultKey(result);
      audioEl.pause();
      audioEl.src = mediaUrl;
      audioEl.playbackRate = Number(speedEl.value) || 1;
      bar.hidden = false;
      syncPlayState();
      syncTime();
    }

    function seekTo(seconds) {
      const target = Math.max(0, Number(seconds) || 0);
      if (!audioEl.src) return false;
      const playAt = () => {
        const dur = Number.isFinite(audioEl.duration) && audioEl.duration > 0 ? audioEl.duration : target;
        audioEl.currentTime = Math.min(target, dur);
        audioEl.play().catch(() => {});
      };
      if (audioEl.readyState >= 1) playAt();
      else audioEl.addEventListener('loadedmetadata', playAt, { once: true });
      return true;
    }

    function nudge(deltaSec) {
      if (!audioEl.src) return;
      const dur = Number.isFinite(audioEl.duration) && audioEl.duration > 0 ? audioEl.duration : Infinity;
      const next = Math.max(0, Math.min(dur, (audioEl.currentTime || 0) + deltaSec));
      audioEl.currentTime = next;
      syncTime(next);
    }

    async function jumpToTimestamp(result, seconds, { historyId = null, preferExternal = false } = {}) {
      if (!result || !Number.isFinite(seconds)) return;
      if (result.source === 'local') {
        if (seekTo(seconds)) onToast?.(`已跳转至 ${formatClock(seconds)} 处回听`);
        return;
      }
      const key = getResultKey(result);
      // 在线视频：按需在工作台内原位回听对照（按住 Shift/Alt 点击时直接外部浏览器打开）
      if (!preferExternal && api && typeof api.prepareOnlinePreview === 'function' && result.source !== 'xhs-note' && result.source !== 'weixin-article') {
        if (audioEl.src && loadedKey === key) {
          if (seekTo(seconds)) onToast?.(`已定位至 ${formatClock(seconds)} 原位回听`);
          return;
        }
        if (!loadingOnline) {
          loadingOnline = true;
          onToast?.(`正在加载原声，准备定位到 ${formatClock(seconds)}…`);
          try {
            const reply = await api.prepareOnlinePreview({ historyId });
            if (reply && reply.ok && reply.url) {
              loadedKey = key;
              audioEl.pause();
              audioEl.src = reply.url;
              audioEl.playbackRate = Number(speedEl.value) || 1;
              bar.hidden = false;
              syncPlayState();
              seekTo(seconds);
              onToast?.(`已开启原位回听（${formatClock(seconds)}）`);
              return;
            }
          } catch {
            // 降级外部打开
          } finally {
            loadingOnline = false;
          }
        }
      }
      if (result.pageUrl) {
        let targetUrl = result.pageUrl;
        if (!result.platform || result.platform === 'bilibili') {
          const sep = targetUrl.includes('?') ? '&' : '?';
          targetUrl = `${targetUrl}${sep}t=${Math.floor(seconds)}`;
        }
        api.openExternal(targetUrl);
        onToast?.(`已在浏览器打开原视频（${formatClock(seconds)}）`);
      }
    }

    playBtn.addEventListener('click', () => {
      if (!audioEl.src) return;
      if (audioEl.paused) audioEl.play().catch(() => {});
      else audioEl.pause();
    });
    if (backBtn) backBtn.addEventListener('click', () => nudge(-5));
    if (forwardBtn) forwardBtn.addEventListener('click', () => nudge(5));
    speedEl.addEventListener('change', () => {
      audioEl.playbackRate = Number(speedEl.value) || 1;
    });
    seekEl.addEventListener('input', () => {
      seeking = true;
      const dur = Number.isFinite(audioEl.duration) && audioEl.duration > 0 ? audioEl.duration : 0;
      if (dur > 0) syncTime((Number(seekEl.value) / 1000) * dur);
    });
    seekEl.addEventListener('change', () => {
      const dur = Number.isFinite(audioEl.duration) && audioEl.duration > 0 ? audioEl.duration : 0;
      if (dur > 0) audioEl.currentTime = (Number(seekEl.value) / 1000) * dur;
      seeking = false;
    });
    audioEl.addEventListener('timeupdate', () => syncTime());
    audioEl.addEventListener('loadedmetadata', () => syncTime());
    audioEl.addEventListener('play', syncPlayState);
    audioEl.addEventListener('pause', syncPlayState);
    audioEl.addEventListener('ended', syncPlayState);

    return {
      load,
      reset,
      seekTo,
      jumpToTimestamp,
      parseTimestampToken,
    };
  }

  window.BiliPlayer = { createPlayerController, parseTimestampToken };
})();
