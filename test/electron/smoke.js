'use strict';

// Electron 层的冒烟测试：用真实的 Electron 运行时加载真实的主进程和界面，在后台驱动界面走完整个流程。
// 不显示窗口、不占 Dock，适合在用户正常使用电脑时运行。
//
//   npm run test:electron
//
// 覆盖的是单元测试够不到的部分：主进程与界面之间的接线、导出、设置、登录二维码、界面的安全限制。
// 需要联网（会真的向 B 站请求一个视频的字幕）。通过 npm run test:electron 运行，不要直接用 node 执行。

const { app, BrowserWindow, dialog, protocol } = require('electron');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');
const { registerMediaScheme } = require('../../electron/lib/mediaProtocol');

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bili-smoke-'));
process.env.BILI_TRANSCRIPT_DATA_DIR = dataDir; // 与日常使用的数据目录隔离
process.env.BILI_TRANSCRIPT_SMOKE = '1';
// 必须在应用就绪之前设置，否则浏览器缓存等会先落到默认位置
app.setPath('userData', dataDir);
app.disableHardwareAcceleration(); // 必须在应用就绪之前调用
registerMediaScheme(protocol, app);

const VIDEO = process.env.SMOKE_VIDEO || 'BV1WU411U7Yb';
const results = [];
const watchdog = setTimeout(() => finish(new Error('冒烟测试整体超时')), 240000);

async function step(name, run) {
  const startedAt = Date.now();
  try {
    await run();
    results.push({ name, ok: true, ms: Date.now() - startedAt });
    console.log(`  ✔ ${name}（${Date.now() - startedAt} 毫秒）`);
  } catch (err) {
    results.push({ name, ok: false, error: err.message });
    console.log(`  ✖ ${name}：${err.message}`);
  }
}

function finish(err) {
  clearTimeout(watchdog);
  if (err) {
    results.push({ name: '整体', ok: false, error: err.message });
    console.log(`  ✖ 整体：${err.message}`);
  }
  const failed = results.filter((item) => !item.ok).length;
  console.log(`冒烟测试结果：${results.length - failed} 项通过，${failed} 项失败`);
  console.log(`SMOKE_RESULT ${JSON.stringify(results)}`);
  fs.rmSync(dataDir, { recursive: true, force: true });
  app.exit(failed ? 1 : 0);
}

app.whenReady().then(async () => {
  // 加载真实的主进程：它会注册所有接口并创建窗口（冒烟模式下不显示）
  require('../../electron/main.js');

  let win = null;
  for (let i = 0; i < 50 && !win; i += 1) {
    win = BrowserWindow.getAllWindows()[0] || null;
    if (!win) await new Promise((resolve) => setTimeout(resolve, 100));
  }
  if (!win) throw new Error('主进程没有创建窗口');
  if (!win.webContents.isLoading()) {
    /* 已加载 */
  } else {
    await new Promise((resolve) => win.webContents.once('did-finish-load', resolve));
  }

  const js = (code) => win.webContents.executeJavaScript(code, true);
  /** 轮询界面里的表达式，直到它返回真值。 */
  async function waitFor(label, code, { timeoutMs = 30000 } = {}) {
    const deadline = Date.now() + timeoutMs;
    let last = null;
    while (Date.now() < deadline) {
      try {
        last = await js(code);
      } catch (err) {
        last = `执行出错：${err.message}`;
      }
      if (last) return last;
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
    throw new Error(`等待超时：${label}（最后一次取到 ${JSON.stringify(last)}）`);
  }
  const visible = (id) => `!document.getElementById(${JSON.stringify(id)}).hidden`;
  const text = (id) => `document.getElementById(${JSON.stringify(id)}).textContent`;
  const submit = (value) =>
    js(
      `(() => { const input = document.getElementById('urlInput'); input.value = ${JSON.stringify(value)}; document.getElementById('extractForm').requestSubmit(); return true; })()`,
    );
  const click = (selector) => js(`document.querySelector(${JSON.stringify(selector)}).click(), true`);

  try {
    await step('界面启动，处于空状态', async () => {
      await waitFor('空状态出现', visible('emptyView'));
      const bridge = await js('Object.keys(window.bili).sort()');
      assert.deepEqual(bridge, [
        'aiCancel',
        'aiListOllama',
        'aiRun',
        'aiSaveConfig',
        'aiTest',
        'cancelAudioExtract',
        'cancelJob',
        'cancelLogin',
        'cancelModelDownload',
        'cancelUpdateDownload',
        'checkUpdate',
        'clearHistory',
        'deleteHistory',
        'deleteModel',
        'downloadBundle',
        'downloadImages',
        'downloadModel',
        'downloadResultAudio',
        'downloadUpdate',
        'downloadVideo',
        'extract',
        'extractAudio',
        'extractLocal',
        'getHistory',
        'getPathForFile',
        'getPlatformStatus',
        'getState',
        'installUpdate',
        'listHistory',
        'login',
        'logout',
        'onAiChunk',
        'onAuthQr',
        'onAuthStatus',
        'onHistoryChanged',
        'onJobFinished',
        'onMediaProgress',
        'onMenuCommand',
        'onModelProgress',
        'onPlatformChanged',
        'onProgress',
        'onQueueChanged',
        'onResult',
        'onTtsProgress',
        'onUpdateState',
        'onUserChanged',
        'openDataDir',
        'openExternal',
        'pickExportDir',
        'pickKnowledgeVault',
        'pickLocalMedia',
        'platform',
        'platformLogin',
        'platformLogout',
        'prepareOnlinePreview',
        'probeDownloadOptions',
        'probeMedia',
        'queueCancel',
        'queueCancelAll',
        'queueClearFinished',
        'queueEnqueue',
        'queueExportFolder',
        'queueExportMerged',
        'queueRemove',
        'queueRetry',
        'readClipboard',
        'registerMediaUrl',
        'saveDraft',
        'saveExport',
        'saveUpdateConfig',
        'searchHistory',
        'setSettings',
        'showInFolder',
        'switchSubtitle',
        'syncToVault',
        'ttsCancel',
        'ttsDeleteBgm',
        'ttsImportBgm',
        'ttsListFishModels',
        'ttsPreviewBgm',
        'ttsRemixBgm',
        'ttsSaveAudio',
        'ttsSaveConfig',
        'ttsSynthesize',
        'ttsTest',
        'updateHistoryTags',
      ]);
      assert.equal(await js('window.bili.platform'), process.platform, 'preload 应暴露正确的当前平台标识');
      assert.equal(await js('document.body.classList.contains("platform-" + window.bili.platform)'), true, 'body 应挂载平台类名');
      assert.equal(await js('document.title'), '视频文稿助手');
      const snapshot = await js('window.bili.getState()');
      assert.equal(snapshot.settings.model, 'large-v3-turbo-q5_0');
      assert.equal(snapshot.settings.language, 'zh');
      assert.equal(typeof snapshot.settings.update.repo, 'string');
      assert.equal('githubTokenEncrypted' in snapshot.settings.update, false, '更新配置不能向渲染层暴露密文');
      assert.equal(snapshot.speech.whisperReady, true, '应能找到识别程序');
      assert.equal(snapshot.speech.ffmpegReady, true, '应能找到解码程序');
      assert.ok(Array.isArray(snapshot.speech.models) && snapshot.speech.models.length >= 2);
      assert.ok(Array.isArray(snapshot.aiTemplates) && snapshot.aiTemplates.length >= 4);
      assert.ok(snapshot.aiPresets && snapshot.aiPresets.deepseek && snapshot.aiPresets.ollama);
      assert.equal('apiKey' in (snapshot.settings.ai || {}), false, '设置快照不应暴露明文 API Key');
      assert.equal('apiKeyEncrypted' in (snapshot.settings.tts || {}), false, '设置快照不应暴露 TTS 加密密文');
      assert.ok(Array.isArray(snapshot.ttsModels) && snapshot.ttsModels.length >= 3);
    });

    await step('界面的安全限制生效', async () => {
      assert.equal(await js('typeof window.require'), 'undefined', '界面里不能直接使用 Node');
      assert.equal(await js('typeof window.process'), 'undefined', '界面里不能访问 process');
      assert.equal(await js('typeof window.electron'), 'undefined', '界面不能绕过预加载脚本直接拿到 electron');
      const fetchResult = await js("fetch('https://www.bilibili.com/').then(() => 'ok', (err) => err.message)");
      assert.match(String(fetchResult), /Failed to fetch|Load failed/, '界面自己不能发网络请求');
      const blocked = await js("window.bili.openExternal('https://evil.example.com/')");
      assert.deepEqual(blocked, { ok: false }, '非 B 站链接不应被打开');
      const http = await js("window.bili.openExternal('http://www.bilibili.com/video/BV1WU411U7Yb/')");
      assert.deepEqual(http, { ok: false }, '只放行 https 链接');
      const clipType = await js("window.bili.readClipboard().then((t) => typeof t)");
      assert.equal(clipType, 'string', 'readClipboard 在 Electron 45 下应正常返回字符串');
    });

    await step('无法识别的输入给出中文提示，并且可以重试', async () => {
      await submit('hello world');
      await waitFor('出错提示', visible('errorView'));
      assert.equal(await js("document.getElementById('errorView').classList.contains('is-error')"), true, '错误面板应带 is-error 警示样式');
      assert.match(await js(text('errorMessage')), /没有识别到/);
      assert.equal(await js(`document.getElementById('urlInput').value`), 'hello world', '出错后保留用户的输入');
    });

    await step(`真实提取 ${VIDEO}（走 B 站字幕）`, async () => {
      await submit(VIDEO);
      await waitFor('进行中的状态', visible('statusView'), { timeoutMs: 5000 });
      assert.equal(await js("document.getElementById('extractBtn').disabled"), true, '进行中时不能重复提交');
      const outcome = await waitFor(
        '提取结果',
        `!document.getElementById('resultView').hidden ? 'result' : (!document.getElementById('errorView').hidden ? 'error: ' + document.getElementById('errorMessage').textContent : '')`,
        { timeoutMs: 90000 },
      );
      assert.equal(outcome, 'result');
      assert.equal(await js("document.getElementById('extractBtn').disabled"), false);
      assert.match(await js(text('videoTitle')), /自卑/);
      assert.match(await js(text('videoMeta')), /九哥升维/);
      const length = await js("document.getElementById('editor').textContent.length");
      assert.ok(length > 1000, `文稿应有上千字，实际 ${length}`);
      assert.match(await js(text('stats')), /共 \d+ 字/);
      assert.equal(await js("document.getElementById('cover').hidden"), false, '封面应能加载');
      assert.match(await js("document.getElementById('cover').src"), /^https:\/\/[^/]*hdslb\.com\//);
      assert.deepEqual(
        await js("[...document.querySelectorAll('.steps li')].map((item) => item.className.replace('is-', '') + ':' + item.textContent)"),
        ['done:识别链接', 'done:视频信息', 'done:查找字幕', 'done:整理文稿'],
      );
    });

    await step('切换视图、编辑文稿、复制', async () => {
      await click('.tab[data-tab="timestamped"]');
      assert.match(await js("document.getElementById('editor').textContent"), /^\[0:00\] /);
      await js(
        "(() => { const editor = document.getElementById('editor'); editor.textContent += '\\n\\n我补充的一句话。'; editor.dispatchEvent(new Event('input', { bubbles: true })); return true; })()",
      );
      assert.equal(await js("document.getElementById('dirtyTag').hidden"), false, '修改后应有“已修改”标记');
      await click('.tab[data-tab="smooth"]');
      assert.doesNotMatch(await js("document.getElementById('editor').textContent"), /^\[0:00\] /);
      await click('.tab[data-tab="timestamped"]');
      assert.match(await js("document.getElementById('editor').textContent"), /我补充的一句话。/, '两个视图各自的修改都应保留');
    });

    await step('导出 Word、Markdown、纯文本、字幕', async () => {
      let nextPath = '';
      dialog.showSaveDialog = async () => ({ canceled: false, filePath: nextPath });
      const expected = {
        docx: (data) => assert.equal(data.subarray(0, 2).toString('latin1'), 'PK'),
        md: (data) => assert.match(data.toString('utf8'), /^# .+\n\n- UP 主：/),
        txt: (data) => assert.match(data.toString('utf8'), /\n────────────────\n/),
        srt: (data) => assert.match(data.toString('utf8'), /^1\n\d{2}:\d{2}:\d{2},\d{3} --> /),
      };
      for (const [format, check] of Object.entries(expected)) {
        nextPath = path.join(dataDir, `导出测试.${format === 'docx' ? 'docx' : format}`);
        await click(`.export-bar [data-format="${format}"]`);
        await waitFor(`${format} 保存成功提示`, `!document.getElementById('toast').hidden && document.getElementById('toast').textContent.startsWith('已保存')`, {
          timeoutMs: 15000,
        });
        assert.ok(fs.existsSync(nextPath), `应生成文件：${nextPath}`);
        const data = fs.readFileSync(nextPath);
        assert.ok(data.length > 200, `${format} 文件不应为空`);
        await check(data);
        if (format === 'md') assert.match(data.toString('utf8'), /我补充的一句话。/, '导出的应是当前视图里修改后的内容');
        if (format === 'srt') assert.doesNotMatch(data.toString('utf8'), /我补充的一句话/, '字幕文件用的是原始时间轴');
      }
      dialog.showSaveDialog = async () => ({ canceled: true, filePath: undefined });
      await click('.export-bar [data-format="txt"]');
      await new Promise((resolve) => setTimeout(resolve, 600));
      assert.match(await js(text('toast')), /^已保存/, '取消保存不应显示错误');
      assert.equal(fs.readdirSync(dataDir).filter((name) => name.startsWith('导出测试')).length, 4);
    });

    await step('历史记录、查找替换与深浅色主题切换', async () => {
      assert.equal(await js("document.getElementById('historyBadge').hidden"), false, '提取成功后应记录到历史并显示数量');
      await click('#findBtn');
      assert.equal(await js("document.getElementById('findBar').hidden"), false, '应展开查找替换栏');
      await js(
        "(() => { const input = document.getElementById('findInput'); input.value = '我补充的一句话'; input.dispatchEvent(new Event('input', { bubbles: true })); return true; })()",
      );
      assert.match(await js(text('findCount')), /^1 \/ 1$/);
      await click('#findCloseBtn');
      assert.equal(await js("document.getElementById('findBar').hidden"), true);

      await click('#themeToggleBtn');
      await waitFor('深浅色主题已保存', "window.bili.getState().then((s) => s.settings.theme === 'dark' || s.settings.theme === 'light')");
    });

    await step('v2.1 面板：批量队列、专注模式、拖拽分栏、AI 极速切换与 xhslink.cn 平台识别正常', async () => {
      assert.equal(await js("document.getElementById('platformBadge').hidden"), false, '提取结果应展示平台徽章');
      await click('#queueBtn');
      assert.equal(await js("document.getElementById('queueDrawer').hidden"), false, '应展开批量任务队列抽屉');
      await click('#queueAddLinksBtn');
      assert.equal(await js("document.getElementById('batchLinksDialog').open"), true, '应打开批量粘贴链接弹窗');
      await js("document.getElementById('batchLinksDialog').close(), true");
      await click('#queueCloseBtn');
      assert.equal(await js("document.getElementById('queueDrawer').hidden"), true);

      // 专注阅读模式切换
      await click('#focusModeBtn');
      assert.equal(await js("document.body.classList.contains('is-focus-mode')"), true, '应进入专注阅读模式');
      await click('#focusModeBtn');
      assert.equal(await js("document.body.classList.contains('is-focus-mode')"), false, '应退出专注阅读模式');

      // 并排 AI 面板 + 分栏把手 + 极速/深度切换胶囊
      await click('#aiOpenBtn');
      assert.equal(await js("document.getElementById('aiPanel').hidden"), false, '应展开并排 AI 整理面板');
      assert.equal(await js("document.getElementById('splitResizer').hidden"), false, '应显示可拖拽分栏把手');
      assert.equal(await js("document.body.classList.contains('is-ai-open')"), true);
      assert.equal(await js("document.getElementById('aiSpeedToggleBtn').textContent.trim()"), '极速');
      await click('#aiSpeedToggleBtn');
      assert.equal(await js("document.getElementById('aiSpeedToggleBtn').textContent.trim()"), '深度');
      await click('#aiSpeedToggleBtn');
      assert.equal(await js("document.getElementById('aiSpeedToggleBtn').textContent.trim()"), '极速');
      await click('#aiCloseBtn');
      assert.equal(await js("document.getElementById('aiPanel').hidden"), true);
      assert.equal(await js("document.getElementById('splitResizer').hidden"), true);
      assert.equal(await js("document.body.classList.contains('is-ai-open')"), false);

      // 输入框实时识别小红书、快手、微信链接微标 + 首页 3×2 独立能力卡核验
      assert.equal(await js("document.querySelectorAll('.source-grid .source-card').length"), 6, '首页应展示 6 格等权独立能力卡');
      for (const [sampleUrl, expectedTag] of [
        ['https://xhslink.cn/o/2rbZ4koEkXI', '小红书'],
        ['https://v.kuaishou.com/abc123', '快手'],
        ['https://mp.weixin.qq.com/s/demoArticle', '微信'],
        ['https://weixin.qq.com/sph/AopWExNkc4', '微信'],
      ]) {
        await js(`(() => { const i = document.getElementById('urlInput'); i.value = ${JSON.stringify(sampleUrl)}; i.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`);
        assert.equal(await js("document.getElementById('inputPlatformTag').hidden"), false, `应显示 ${expectedTag} 平台徽标`);
        assert.equal(await js("document.getElementById('inputPlatformTag').textContent"), expectedTag);
      }
      await js("(() => { const i = document.getElementById('urlInput'); i.value = ''; i.dispatchEvent(new Event('input', { bubbles: true })); return true; })()");

      await click('#extractOptionsBtn');
      assert.equal(await js("document.getElementById('extractOptionsPopover').hidden"), false, '应展开提取选项浮层');
      await js("(() => { const fw = document.getElementById('forceWhisper'); fw.checked = true; fw.dispatchEvent(new Event('change', { bubbles: true })); return true; })()");
      assert.equal(await js("document.getElementById('extractOptionsBtn').classList.contains('is-active')"), true, '开启忽略字幕后选项按钮应高亮');
      assert.match(await js(text('extractOptionsLabel')), /重识别/);
      await js("(() => { const fw = document.getElementById('forceWhisper'); fw.checked = false; fw.dispatchEvent(new Event('change', { bubbles: true })); return true; })()");
      await click('#extractOptionsBtn');
      assert.equal(await js("document.getElementById('extractOptionsPopover').hidden"), true, '再次点击应关闭浮层');

      // 首页命令条拆分式「快捷下载 ▾」菜单展开、直接探测 B 站原视频（跳过提取文稿）
      await js("(() => { const i = document.getElementById('urlInput'); i.value = 'https://www.bilibili.com/video/BV1WU411U7Yb/'; i.dispatchEvent(new Event('input', { bubbles: true })); return true; })()");
      await click('#quickDownloadMenuBtn');
      assert.equal(await js("document.getElementById('quickDownloadMenu').hidden"), false, '应展开快捷下载下拉菜单');
      await click('[data-quick-action="video"]');
      await waitFor('快捷下载弹窗打开并探测完成', "document.getElementById('quickDownloadDialog').open && document.getElementById('quickDlLoading').hidden");
      assert.equal(await js("document.getElementById('quickDlBody').hidden"), false, '直接下载应成功探测 B 站视频而不报 -404');
      assert.equal(await js("document.getElementById('quickDlStartBtn').disabled"), false, '探测完成后开始下载按钮应可用');
      assert.ok((await js("document.getElementById('quickDlQualitySelect').options.length")) >= 1, '应展示可选视频清晰度');
      await js("document.getElementById('quickDownloadDialog').close(), true");
      await js("(() => { const i = document.getElementById('urlInput'); i.value = ''; i.dispatchEvent(new Event('input', { bubbles: true })); return true; })()");

      // 结果页吸底导出栏「下载媒体 ∨」三段式浮层（视频 MP4 / 音频 / 素材包）交互
      assert.equal(await js("document.getElementById('audioDownloadWrap').hidden"), false, 'B 站结果页应展示下载媒体入口');
      await click('#audioDownloadBtn');
      assert.equal(await js("document.getElementById('audioDownloadPopover').hidden"), false, '应向上展开媒体下载浮层');
      assert.equal(await js("document.getElementById('mediaPaneVideo').hidden"), false, '默认应展示无损无水印视频面板');
      assert.match(await js(text('videoWatermarkText')), /无水印/);
      await click('[data-media-tab="audio"]');
      assert.equal(await js("document.getElementById('mediaPaneAudio').hidden"), false, '应切换至音频面板');
      assert.match(await js(text('audioSourceHint')), /B 站高音质音轨/);
      await click('[data-audio-format="m4a"]');
      assert.equal(await js(text('audioStartDownloadLabel')), '保存 M4A 音频');
      await click('[data-audio-format="mp3"]');
      assert.equal(await js(text('audioStartDownloadLabel')), '保存 MP3 音频');
      await click('[data-media-tab="bundle"]');
      assert.equal(await js("document.getElementById('mediaPaneBundle').hidden"), false, '应切换至素材包面板');
      assert.equal(await js("document.getElementById('bundleIncKeyframes').disabled"), false, 'B 站视频素材包应允许勾选关键帧插图');
      await click('#audioDownloadBtn');
      assert.equal(await js("document.getElementById('audioDownloadPopover').hidden"), true, '再次点击应关闭媒体下载浮层');
      // 结果页轻量知识库标签添加与实时展示
      assert.equal(await js("document.getElementById('resultTagsRow').hidden"), false, '结果页应展示知识库标签行');
      await click('#addTagBtn');
      await js("(() => { const inp = document.getElementById('tagInput'); inp.value = '精选干货'; inp.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); return true; })()");
      await waitFor('标签保存并渲染', "document.getElementById('resultTagsList').textContent.includes('#精选干货')");
    });

    await step('设置：开关和识别模型能保存，重开设置页状态同步', async () => {
      await click('#settingsBtn');
      await waitFor('设置弹窗打开', "document.getElementById('settingsDialog').open");
      await js(
        "(() => { const toggle = document.getElementById('whisperToggle'); toggle.checked = false; toggle.dispatchEvent(new Event('change', { bubbles: true })); return true; })()",
      );
      await waitFor('开关设置保存', "window.bili.getState().then((snapshot) => snapshot.settings.whisperEnabled === false)");
      await js(
        "(() => { const radio = document.querySelector('#modelList input[value=\"small-q5_1\"]'); radio.checked = true; radio.dispatchEvent(new Event('change', { bubbles: true })); return true; })()",
      );
      await waitFor('模型设置保存', "window.bili.getState().then((snapshot) => snapshot.settings.model === 'small-q5_1')");
      // 关闭再重新打开，回归校验前端状态同步（不能弹回旧值）
      await js("document.getElementById('settingsDialog').close(), true");
      await click('#settingsBtn');
      await waitFor('设置弹窗重新打开', "document.getElementById('settingsDialog').open");
      assert.equal(await js("document.getElementById('whisperToggle').checked"), false, '重开设置页不应弹回旧开关状态');
      assert.equal(await js("document.querySelector('#modelList input[value=\"small-q5_1\"]').checked"), true, '重开设置页不应弹回旧模型');

      // 验证多语种、热词保存与 3 分栏切换
      await js(
        "(() => { const sel = document.getElementById('languageSelect'); sel.value = 'en'; sel.dispatchEvent(new Event('change', { bubbles: true })); const hw = document.getElementById('hotwordsInput'); hw.value = 'DeepSeek, OpenAI'; hw.dispatchEvent(new Event('change', { bubbles: true })); return true; })()",
      );
      await waitFor('语种与热词保存', "window.bili.getState().then((s) => s.settings.language === 'en' && s.settings.hotwords.includes('DeepSeek'))");

      await click('.stab[data-stab="accounts"]');
      assert.equal(await js("document.querySelector('.settings-pane[data-spane=\"accounts\"]').hidden"), false);
      await click('.stab[data-stab="ai"]');
      assert.equal(await js("document.querySelector('.settings-pane[data-spane=\"ai\"]').hidden"), false);
      // 协议自动识别提示（智谱 Anthropic 端点）
      await js("(() => { const u = document.getElementById('aiBaseUrlInput'); u.value = 'https://open.bigmodel.cn/api/anthropic'; u.dispatchEvent(new Event('input', { bubbles: true })); return true; })()");
      assert.match(await js(text('aiProtocolHint')), /Anthropic Messages 协议/);

      // 验证内置预设模板编辑、删除与一键恢复默认，以及自定义模板新增/编辑/删除
      const initialTplCount = await js("document.querySelectorAll('#aiCustomTemplateList .custom-tpl-item').length");
      assert.ok(initialTplCount >= 5, '应列出全部内置预设模板');
      await click('#aiCustomTemplateList .custom-tpl-item[data-tpl-id="polish"] [data-tpl-action="edit"]');
      assert.equal(await js("document.getElementById('addCustomTplBtn').textContent"), '保存修改');
      await js("(() => { document.getElementById('newTplName').value = '精修口播稿'; return true; })()");
      await click('#addCustomTplBtn');
      await waitFor('预设模板修改生效', "document.querySelector('#aiCustomTemplateList .custom-tpl-item[data-tpl-id=\"polish\"] .custom-tpl-name').textContent === '精修口播稿'");
      assert.equal(await js("document.getElementById('resetBuiltinTplBtn').hidden"), false, '修改预设后应显示恢复默认预设按钮');
      await click('#aiCustomTemplateList .custom-tpl-item[data-tpl-id="elder"] [data-tpl-action="delete"]');
      await waitFor('预设模板删除生效', "!document.querySelector('#aiCustomTemplateList .custom-tpl-item[data-tpl-id=\"elder\"]')");
      await click('#resetBuiltinTplBtn');
      await waitFor('恢复默认预设生效', "document.querySelector('#aiCustomTemplateList .custom-tpl-item[data-tpl-id=\"polish\"] .custom-tpl-name').textContent === '智能纠错润色' && Boolean(document.querySelector('#aiCustomTemplateList .custom-tpl-item[data-tpl-id=\"elder\"]'))");

      // 验证第 4 分栏「语音合成」与音色增删改
      await click('.stab[data-stab="tts"]');
      assert.equal(await js("document.querySelector('.settings-pane[data-spane=\"tts\"]').hidden"), false);
      await js("(() => { document.getElementById('ttsVoiceNameInput').value = '沉稳男声'; document.getElementById('ttsVoiceRefInput').value = '9a9cf47702da476aa4629e2506d4a857'; return true; })()");
      await click('#ttsSaveVoiceBtn');
      await waitFor('新增音色落盘', "document.querySelectorAll('#ttsVoiceList .custom-tpl-item').length === 1");
      await click('#ttsVoiceList .custom-tpl-item [data-voice-action="edit"]');
      await js("(() => { document.getElementById('ttsVoiceNameInput').value = '男声天涯'; return true; })()");
      await click('#ttsSaveVoiceBtn');
      await waitFor('编辑音色生效', "document.querySelector('#ttsVoiceList .custom-tpl-name').textContent === '男声天涯'");
      await click('#ttsVoiceList .custom-tpl-item [data-voice-action="delete"]');
      await waitFor('删除音色生效', "document.querySelectorAll('#ttsVoiceList .custom-tpl-item').length === 0");
      assert.equal(await js("Boolean(document.getElementById('ttsImportBgmBtn') && document.getElementById('ttsBgmList'))"), true, '语音合成页应展示背景音乐库管理区');

      await click('.stab[data-stab="general"]');
      assert.equal(await js("document.querySelector('.settings-pane[data-spane=\"general\"]').hidden"), false);

      await js(
        "(() => { const toggle = document.getElementById('whisperToggle'); toggle.checked = true; toggle.dispatchEvent(new Event('change', { bubbles: true })); const sel = document.getElementById('languageSelect'); sel.value = 'zh'; sel.dispatchEvent(new Event('change', { bubbles: true })); const hw = document.getElementById('hotwordsInput'); hw.value = ''; hw.dispatchEvent(new Event('change', { bubbles: true })); const radio = document.querySelector('#modelList input[value=\"large-v3-turbo-q5_0\"]'); radio.checked = true; radio.dispatchEvent(new Event('change', { bubbles: true })); document.getElementById('settingsDialog').close(); return true; })()",
      );
      await waitFor('设置恢复默认', "window.bili.getState().then((snapshot) => snapshot.settings.whisperEnabled === true && snapshot.settings.model === 'large-v3-turbo-q5_0' && snapshot.settings.language === 'zh')");

      // 验证结果页「生成音频」配音弹窗打开、自动同步文稿及 BGM 混音控件交互
      await click('#ttsOpenBtn');
      await waitFor('配音弹窗打开', "document.getElementById('ttsDialog').open");
      assert.ok((await js("document.getElementById('ttsTextInput').value.trim().length")) > 10, '配音弹窗应自动载入当前文稿');
      assert.match(await js(text('ttsStatsText')), /共 \d+ 字/);
      assert.equal(await js("document.getElementById('ttsBgmBody').hidden"), true, '未开启 BGM 时混音参数区应折叠');
      await js("(() => { const t = document.getElementById('ttsBgmToggle'); t.checked = true; t.dispatchEvent(new Event('change', { bubbles: true })); const r = document.getElementById('ttsBgmVolumeRange'); r.value = '25'; r.dispatchEvent(new Event('input', { bubbles: true })); return true; })()");
      assert.equal(await js("document.getElementById('ttsBgmBody').hidden"), false, '开启 BGM 后应展开混音参数区');
      assert.equal(await js(text('ttsBgmVolumeVal')), '25%', '拖动 BGM 音量滑块应实时刷新百分比');
      await js("document.getElementById('ttsDialog').close(), true");
      const bad = await js("window.bili.setSettings({ model: 'not-a-model', whisperEnabled: 'yes', theme: 'neon' })");
      assert.equal(bad.model, 'large-v3-turbo-q5_0', '非法的设置值不应被接受');
      assert.equal(bad.whisperEnabled, true);
    });

    await step('登录：通过顶栏极简账号入口直达三平台账号页并获取 B 站登录二维码', async () => {
      // 二维码没出现但界面报了错时，直接把错误文字返回，方便定位
      const visibleQr =
        "document.getElementById('qrImage').src.startsWith('data:image/png;base64,') ? 'ok' : (document.getElementById('loginStatus').classList.contains('is-error') ? 'error: ' + document.getElementById('loginStatus').textContent : '')";
      await click('#accountsBtn');
      await waitFor('直达平台账号页', "document.getElementById('settingsDialog').open && !document.querySelector('.settings-pane[data-spane=\"accounts\"]').hidden");
      await click('#accBiliLoginBtn');
      assert.equal(await js("document.getElementById('loginDialog').open"), true);
      await waitFor('二维码图片', visibleQr, { timeoutMs: 20000 });
      assert.match(await js(text('loginCountdown')), /二维码 \d+ 秒后过期/);
      // 等过至少一轮真实 3 秒 poll（验证 data.code === 86101 不会误判为登录成功并报错）
      await new Promise((resolve) => setTimeout(resolve, 3800));
      assert.equal(await js("document.getElementById('loginStatus').classList.contains('is-error')"), false, await js(text('loginStatus')));
      assert.match(await js(text('loginStatus')), /扫描二维码/);
      await js("document.getElementById('loginDialog').close(), true");
      const snapshot = await js('window.bili.getState()');
      assert.equal(snapshot.user ? snapshot.user.isLogin : false, false, '这个隔离的数据目录里不应处于登录状态');
    });

    await step('界面没有未捕获的错误', async () => {
      assert.equal(await js("document.getElementById('errorView').hidden"), true, await js(text('errorMessage')));
    });
  } catch (err) {
    results.push({ name: '意外中断', ok: false, error: err.message });
    console.log(`  ✖ 意外中断：${err.message}`);
  }
  finish();
}).catch(finish);
