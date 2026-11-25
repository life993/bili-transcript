'use strict';

const test = require('node:test');
const assert = require('node:assert');

const ai = require('../electron/lib/ai');
const { createFakeTransport } = require('./helpers/fakeTransport');
const { isAbortError } = require('../electron/lib/safeFetch');

test('AI 地址校验：放行远程 HTTPS 与本机 Ollama，拒绝内网/元数据/明文远程/账号密码', () => {
  for (const okUrl of [
    'https://api.deepseek.com/v1',
    'https://dashscope.aliyuncs.com/compatible-mode/v1',
    'https://api.openai.com/v1',
    'http://127.0.0.1:11434/v1',
    'http://localhost:11434/v1',
    'http://[::1]:11434/v1',
  ]) {
    assert.doesNotThrow(() => ai.assertSafeAiUrl(okUrl), okUrl);
  }

  for (const badUrl of [
    'http://api.deepseek.com/v1',
    'https://169.254.169.254/latest',
    'https://10.0.0.5/v1',
    'https://192.168.1.10/v1',
    'https://service.internal/v1',
    'https://box.local/v1',
    'https://user:pass@api.openai.com/v1',
    'not-a-url',
  ]) {
    assert.throws(() => ai.assertSafeAiUrl(badUrl), badUrl);
  }

  assert.equal(ai.buildChatUrl('https://api.deepseek.com/v1/').toString(), 'https://api.deepseek.com/v1/chat/completions');
  assert.equal(
    ai.buildChatUrl('https://api.deepseek.com/v1/chat/completions').toString(),
    'https://api.deepseek.com/v1/chat/completions',
  );
  // 自动识别 Anthropic 协议端点（含智谱 Coding Plan /api/anthropic 与官方 api.anthropic.com）
  assert.equal(ai.detectAiProtocol('https://open.bigmodel.cn/api/anthropic'), 'anthropic');
  assert.equal(
    ai.buildEndpointUrl('https://open.bigmodel.cn/api/anthropic').toString(),
    'https://open.bigmodel.cn/api/anthropic/v1/messages',
  );
  assert.equal(
    ai.buildEndpointUrl('https://api.anthropic.com/v1').toString(),
    'https://api.anthropic.com/v1/messages',
  );
  assert.equal(ai.detectAiProtocol('https://open.bigmodel.cn/api/coding/paas/v4'), 'openai');
});

test('文稿分块与 API Key 脱敏', () => {
  assert.deepEqual(ai.splitIntoChunks('短文内容', 100), ['短文内容']);
  const text = `${'甲'.repeat(60)}\n\n${'乙'.repeat(60)}\n\n${'丙'.repeat(60)}`;
  const chunks = ai.splitIntoChunks(text, 100);
  assert.equal(chunks.length, 3);
  assert.equal(chunks[0], '甲'.repeat(60));
  assert.equal(chunks[2], '丙'.repeat(60));

  // 超长单段兜底切分
  const giant = ai.splitIntoChunks('字'.repeat(250), 100);
  assert.deepEqual(
    giant.map((c) => c.length),
    [100, 100, 50],
  );

  assert.equal(ai.maskApiKey(''), '');
  assert.equal(ai.maskApiKey('123456'), '12****');
  assert.equal(ai.maskApiKey('sk-1234567890abcdef'), 'sk-12…cdef');
});

test('AI 流式请求：SSE 增量拼接、不发送 Cookie、整包 JSON 兼容、拒绝重定向与错误处理', async () => {
  const sseTransport = createFakeTransport(() => ({
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
    body: [
      'data: {"choices":[{"delta":{"content":"你好"}}]}\n\n',
      'data: {"choices":[{"delta":{"cont',
      'ent":"，世界。"}}]}\n\ndata: [DONE]\n\n',
    ],
  }));
  const deltas = [];
  const out = await ai.streamOnce({
    baseUrl: 'https://api.deepseek.com/v1',
    apiKey: 'sk-test-key',
    model: 'deepseek-chat',
    systemPrompt: '润色',
    userContent: '原文',
    onDelta: (d) => deltas.push(d),
    transport: sseTransport.https,
  });
  assert.equal(out, '你好，世界。');
  assert.deepEqual(deltas, ['你好', '，世界。']);
  assert.equal(sseTransport.calls[0].headers.Authorization, 'Bearer sk-test-key');
  assert.equal(sseTransport.calls[0].headers.Cookie, undefined, '严禁向 AI 接口附带平台 Cookie');

  // 兼容整包 JSON 响应
  const jsonTransport = createFakeTransport(() => ({
    status: 200,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ choices: [{ message: { content: '整包回复' } }] }),
  }));
  const jsonOut = await ai.testAiConnection({
    baseUrl: 'http://127.0.0.1:11434/v1',
    model: 'qwen2.5:7b',
    transport: jsonTransport.http,
  });
  assert.equal(jsonOut.ok, true);
  assert.equal(jsonOut.preview, '整包回复');

  // 拒绝 302 重定向
  const redirTransport = createFakeTransport(() => ({
    status: 302,
    headers: { location: 'https://evil.example.com/v1/chat/completions' },
  }));
  await assert.rejects(
    ai.streamOnce({
      baseUrl: 'https://api.openai.com/v1',
      model: 'gpt-4o-mini',
      systemPrompt: 's',
      userContent: 'u',
      transport: redirTransport.https,
    }),
    /重定向/,
  );

  // HTTP 401 提取服务商错误原因
  const errTransport = createFakeTransport(() => ({
    status: 401,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ error: { message: 'Invalid API key' } }),
  }));
  await assert.rejects(
    ai.streamOnce({
      baseUrl: 'https://api.openai.com/v1',
      model: 'gpt-4o-mini',
      systemPrompt: 's',
      userContent: 'u',
      transport: errTransport.https,
    }),
    /HTTP 401.*Invalid API key/,
  );

  // 支持 AbortSignal
  const ac = new AbortController();
  ac.abort();
  await assert.rejects(
    ai.streamOnce({
      baseUrl: 'https://api.openai.com/v1',
      model: 'gpt-4o-mini',
      systemPrompt: 's',
      userContent: 'u',
      signal: ac.signal,
      transport: sseTransport.https,
    }),
    isAbortError,
  );
});

test('AI 模板运行（分块与非分块）与 Ollama 模型探测', async () => {
  let callCount = 0;
  const fake = createFakeTransport((url) => {
    if (url.endsWith('/api/tags')) {
      return {
        status: 200,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ models: [{ name: 'qwen2.5:7b' }, { name: 'deepseek-r1:8b' }] }),
      };
    }
    callCount += 1;
    return {
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
      body: [`data: {"choices":[{"delta":{"content":"段${callCount}"}}]}\n\ndata: [DONE]\n\n`],
    };
  });

  const models = await ai.listOllamaModels('http://127.0.0.1:11434/v1', { transport: fake.http });
  assert.deepEqual(models, ['qwen2.5:7b', 'deepseek-r1:8b']);

  // chunkable 模板按 2800 字细块切分（8000 字分成 4 块；环回 Ollama 保持串行 1 路）
  const longText = `${'甲'.repeat(4000)}\n\n${'乙'.repeat(4000)}`;
  const res = await ai.runAiTemplate({
    baseUrl: 'http://127.0.0.1:11434/v1',
    model: 'qwen2.5:7b',
    template: ai.BUILTIN_TEMPLATES.find((t) => t.id === 'polish'),
    text: longText,
    transport: fake.http,
  });
  assert.equal(callCount, 4);
  assert.equal(res, '段1\n\n段2\n\n段3\n\n段4');
});

test('Anthropic 兼容协议（智谱 /api/anthropic）：自动请求 /v1/messages、解析 SSE 与拦截 HTTP 200 业务错误', async () => {
  const anthSse = createFakeTransport(() => ({
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
    body: [
      'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"thinking_delta","thinking":"内部思考不应输出"}}\n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"润色后的"}}\n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"最终文稿。"}}\n\n',
      'event: message_stop\ndata: {"type":"message_stop"}\n\n',
    ],
  }));
  const deltas = [];
  const out = await ai.streamOnce({
    baseUrl: 'https://open.bigmodel.cn/api/anthropic',
    apiKey: 'zhipu-key',
    model: 'GLM-5.3-Flash',
    systemPrompt: '润色',
    userContent: '原文',
    onDelta: (d) => deltas.push(d),
    transport: anthSse.https,
  });
  assert.equal(anthSse.calls[0].url, 'https://open.bigmodel.cn/api/anthropic/v1/messages');
  assert.equal(anthSse.calls[0].headers['anthropic-version'], '2023-06-01');
  assert.equal(anthSse.calls[0].headers['x-api-key'], 'zhipu-key');
  assert.equal(anthSse.calls[0].headers.Authorization, 'Bearer zhipu-key');
  assert.equal(out, '润色后的最终文稿。', '应忽略 thinking_delta 只拼接 text_delta');
  assert.deepEqual(deltas, ['润色后的', '最终文稿。']);

  // 智谱/部分代理在路径错误时返回 HTTP 200 + { code: 500, msg: "404 NOT_FOUND", success: false }，绝不能假阳性
  const fake200Err = createFakeTransport(() => ({
    status: 200,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ code: 500, msg: '404 NOT_FOUND', success: false }),
  }));
  await assert.rejects(
    ai.testAiConnection({
      baseUrl: 'https://open.bigmodel.cn/api/coding/paas/v4',
      apiKey: 'k',
      model: 'GLM-5.3-Flash',
      transport: fake200Err.https,
    }),
    /404 NOT_FOUND/,
  );

  // 空流响应必须报错，禁止静默返回空文稿
  const emptySse = createFakeTransport(() => ({
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
    body: ['data: [DONE]\n\n'],
  }));
  await assert.rejects(
    ai.streamOnce({
      baseUrl: 'https://api.deepseek.com/v1',
      apiKey: 'k',
      model: 'deepseek-chat',
      systemPrompt: 's',
      userContent: 'u',
      transport: emptySse.https,
    }),
    /未返回有效正文/,
  );
});

test('AI 极速调优参数：GLM-5.3 传 low 不传 disabled、400 自动剥离重试、思考流独立回调', async () => {
  // GLM-5.3-Flash（强制思考模型）：严禁传 disabled
  assert.deepEqual(
    ai.buildSpeedTuningParams({ baseUrl: 'https://open.bigmodel.cn/api/coding/paas/v4', protocol: 'openai', model: 'GLM-5.3-Flash', speedMode: 'fast' }),
    { thinking: { type: 'enabled' }, reasoning_effort: 'low' },
  );
  // GLM-4.5-Flash（支持关闭思考）
  assert.deepEqual(
    ai.buildSpeedTuningParams({ baseUrl: 'https://open.bigmodel.cn/api/paas/v4', protocol: 'openai', model: 'glm-4.5-flash', speedMode: 'fast' }),
    { thinking: { type: 'disabled' } },
  );
  // Qwen DashScope
  assert.deepEqual(
    ai.buildSpeedTuningParams({ baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1', protocol: 'openai', model: 'qwen-plus', speedMode: 'fast' }),
    { enable_thinking: false },
  );
  // deep 模式不抑制思考
  assert.deepEqual(
    ai.buildSpeedTuningParams({ baseUrl: 'https://open.bigmodel.cn/api/paas/v4', protocol: 'openai', model: 'glm-4.5-flash', speedMode: 'deep' }),
    {},
  );

  // HTTP 400 不支持调优参数时自动剥离重试并成功；且独立触发 onThinking 不污染正文
  let attempt = 0;
  const thinkingChunks = [];
  const retryTransport = createFakeTransport(() => {
    attempt += 1;
    if (attempt === 1) {
      return { status: 400, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ error: { message: 'unknown parameter reasoning_effort' } }) };
    }
    return {
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
      body: [
        'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"thinking_delta","thinking":"正在分析结构"}}\n\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"最终精炼正文"}}\n\n',
      ],
    };
  });
  const text = await ai.streamOnce({
    baseUrl: 'https://open.bigmodel.cn/api/anthropic',
    apiKey: 'k',
    model: 'GLM-5.3-Flash',
    speedMode: 'fast',
    systemPrompt: 's',
    userContent: 'u',
    onThinking: (t) => thinkingChunks.push(t),
    transport: retryTransport.https,
  });
  assert.equal(attempt, 2, '400 后应自动无感剥离调优参数重试一次');
  assert.equal(text, '最终精炼正文');
  assert.deepEqual(thinkingChunks, ['正在分析结构']);
});

test('AI 云端多块受控并发：3 路并行乱序返回仍严格按原序流式输出', async () => {
  let reqSeq = 0;
  const delays = [60, 10, 25]; // 第 2 块和第 3 块故意比第 1 块更快返回
  const { EventEmitter } = require('node:events');
  const { Readable } = require('node:stream');
  let active = 0;
  let maxActive = 0;

  const customTransport = {
    request(_url, _opts, cb) {
      const idx = reqSeq;
      reqSeq += 1;
      const req = new EventEmitter();
      req.setTimeout = () => req;
      req.write = () => true;
      req.destroy = () => {};
      req.end = () => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        setTimeout(() => {
          const res = new Readable({ read() {} });
          res.statusCode = 200;
          res.headers = { 'content-type': 'text/event-stream' };
          cb(res);
          res.push(Buffer.from(`data: {"choices":[{"delta":{"content":"块${idx + 1}内容"}}]}\n\ndata: [DONE]\n\n`));
          res.push(null);
          active -= 1;
        }, delays[idx] || 10);
      };
      return req;
    },
  };

  const streamed = [];
  const stages = [];
  const out = await ai.runAiTemplate({
    baseUrl: 'https://api.deepseek.com/v1',
    apiKey: 'sk-test',
    model: 'deepseek-chat',
    template: ai.BUILTIN_TEMPLATES.find((t) => t.id === 'polish'),
    text: `${'甲'.repeat(1100)}\n\n${'乙'.repeat(1100)}\n\n${'丙'.repeat(1100)}`,
    chunkSize: 1200,
    concurrency: 3,
    onDelta: (d) => streamed.push(d),
    onProgress: (p) => stages.push(p.stage),
    transport: customTransport,
  });

  assert.ok(maxActive >= 2, `云端分块应并发执行，实际最大并发 ${maxActive}`);
  assert.equal(out, '块1内容\n\n块2内容\n\n块3内容');
  assert.equal(streamed.join(''), '块1内容\n\n块2内容\n\n块3内容', '乱序完成仍应按原序流式输出');
  assert.equal(stages.at(-1), 'done');
});

test('AI 整理面板回归：点击开始整理不应触发 tpl 暂时性死区报错并正确透传模板', async () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const vm = require('node:vm');

  function makeEl(id = '') {
    const listeners = {};
    const classes = new Set();
    return {
      id,
      value: '',
      textContent: '',
      hidden: false,
      disabled: false,
      title: '',
      style: {},
      dataset: {},
      scrollTop: 0,
      scrollHeight: 100,
      clientHeight: 100,
      children: [],
      classList: {
        add: (...names) => names.forEach((n) => classes.add(n)),
        remove: (...names) => names.forEach((n) => classes.delete(n)),
        toggle: (n, force) => (force === undefined ? (classes.has(n) ? classes.delete(n) : classes.add(n)) : force ? classes.add(n) : classes.delete(n)),
        contains: (n) => classes.has(n),
      },
      appendChild(child) {
        this.children.push(child);
        return child;
      },
      append(...nodes) {
        this.children.push(...nodes);
      },
      replaceChildren(...nodes) {
        this.children = [...nodes];
      },
      addEventListener(evt, fn) {
        (listeners[evt] ||= []).push(fn);
      },
      dispatch(evt) {
        return Promise.all((listeners[evt] || []).map((fn) => fn({ target: this, preventDefault() {} })));
      },
      setAttribute() {},
      querySelectorAll: () => [],
      querySelector: () => null,
    };
  }

  const runBtn = makeEl('aiRunBtn');
  const templateSelect = makeEl('aiTemplateSelect');
  const outputEl = makeEl('aiOutput');
  const statusEl = makeEl('aiStatus');
  const panel = makeEl('aiPanel');
  const sandbox = {
    window: {
      requestAnimationFrame: (fn) => setTimeout(fn, 0),
      cancelAnimationFrame: (id) => clearTimeout(id),
    },
    document: {
      createElement: (tag) => makeEl(tag),
      createDocumentFragment: () => makeEl('frag'),
      createTextNode: (t) => ({ textContent: String(t) }),
    },
    setInterval,
    clearInterval,
    setTimeout,
    clearTimeout,
    Date,
    Math,
    Promise,
  };
  sandbox.window.window = sandbox.window;
  const src = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'aiPanel.js'), 'utf8');
  vm.runInNewContext(src, sandbox);

  let receivedTpl = null;
  let aiRunPayload = null;
  const templates = [
    { id: 'summary', name: '结构化摘要', hint: '生成要点', markdownOutput: true },
    { id: 'bilingual-srt', name: '中英双语字幕', hint: '生成双语', markdownOutput: false },
  ];
  const ctrl = sandbox.window.BiliAi.createAiController({
    panel,
    templateSelect,
    speedToggleBtn: makeEl('speed'),
    viewToggleBtn: makeEl('view'),
    hintEl: makeEl('hint'),
    runBtn,
    stopBtn: makeEl('stop'),
    progressTrackEl: makeEl('track'),
    progressFillEl: makeEl('fill'),
    stateDotEl: makeEl('dot'),
    statusEl,
    metricsEl: makeEl('metrics'),
    thinkCardEl: makeEl('thinkCard'),
    thinkToggleBtn: makeEl('thinkToggle'),
    thinkLabelEl: makeEl('thinkLabel'),
    thinkBodyEl: makeEl('thinkBody'),
    outputEl,
    renderEl: makeEl('render'),
    scrollBottomBtn: makeEl('scroll'),
    copyBtn: makeEl('copy'),
    applyBtn: makeEl('apply'),
    exportDocxBtn: makeEl('docx'),
    exportMdBtn: makeEl('md'),
    closeBtn: makeEl('close'),
    configTipBtn: makeEl('configTip'),
    api: {
      aiRun: async (payload) => {
        aiRunPayload = payload;
        return { ok: true, text: '# 整理结果\n内容完成' };
      },
      aiCancel: () => {},
      copyText: async () => {},
      saveExport: async () => ({ ok: true }),
      showInFolder: () => {},
    },
    getBuiltinTemplates: () => templates,
    getAiSettings: () => ({ baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-chat', hasApiKey: true, speedMode: 'fast' }),
    getSourceText: (tpl) => {
      receivedTpl = tpl;
      return tpl && tpl.id === 'bilingual-srt' ? '1\n00:00:00,000 --> 00:00:02,000\n你好' : '这是一段原始文稿';
    },
    getCurrentTitle: () => '测试视频',
    getCurrentHistoryId: () => 'h1',
    onApplyToEditor: () => {},
    onOpenAiSettings: () => {},
    onSpeedModeChange: () => {},
    onToast: () => {},
  });

  ctrl.renderTemplates();
  templateSelect.value = 'bilingual-srt';
  await runBtn.dispatch('click');

  assert.ok(receivedTpl && receivedTpl.id === 'bilingual-srt', 'getSourceText 应拿到当前选中的模板对象');
  assert.equal(aiRunPayload.templateId, 'bilingual-srt');
  assert.match(aiRunPayload.text, /00:00:00,000/, '双语字幕模板应使用 SRT 原文');
  assert.equal(outputEl.textContent, '# 整理结果\n内容完成');
});

test('AI 全模板管理：支持编辑/删除内置预设与自定义模板并保留原 ID', () => {
  const effective = ai.resolveEffectiveTemplates({
    builtinOverrides: {
      polish: { name: '口播精修版', hint: '更适合朗读', prompt: '改写成自然口播风格' },
    },
    hiddenBuiltinIds: ['elder'],
    customTemplates: [{ id: 'custom-1', name: '小红书文案', hint: '种草风格', prompt: '写成小红书体' }],
  });
  const polish = effective.find((t) => t.id === 'polish');
  assert.ok(polish && polish.isBuiltin && polish.isCustomized);
  assert.equal(polish.name, '口播精修版');
  assert.equal(polish.prompt, '改写成自然口播风格');
  assert.equal(effective.some((t) => t.id === 'elder'), false, '被删除的内置预设不应出现');
  const custom = effective.find((t) => t.id === 'custom-1');
  assert.ok(custom && !custom.isBuiltin && custom.name === '小红书文案');
});
