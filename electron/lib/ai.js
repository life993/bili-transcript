'use strict';

const http = require('node:http');
const https = require('node:https');
const net = require('node:net');
const { describeDisallowedIp, createAbortError, isAbortError } = require('./safeFetch');

const SPEED_MODES = Object.freeze({
  fast: '极速模式（最快响应）',
  balanced: '均衡模式',
  deep: '深度思考模式',
});

const AI_PRESETS = Object.freeze({
  deepseek: {
    id: 'deepseek',
    label: 'DeepSeek',
    baseUrl: 'https://api.deepseek.com/v1',
    defaultModel: 'deepseek-chat',
    requiresKey: true,
  },
  zhipu: {
    id: 'zhipu',
    label: '智谱清言 (GLM 通用)',
    baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
    defaultModel: 'glm-4.5-flash',
    requiresKey: true,
  },
  zhipu_coding: {
    id: 'zhipu_coding',
    label: '智谱 GLM (Coding Plan)',
    baseUrl: 'https://open.bigmodel.cn/api/coding/paas/v4',
    defaultModel: 'glm-4.7',
    requiresKey: true,
  },
  qwen: {
    id: 'qwen',
    label: '通义千问 (DashScope)',
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    defaultModel: 'qwen-plus',
    requiresKey: true,
  },
  openai: {
    id: 'openai',
    label: 'OpenAI',
    baseUrl: 'https://api.openai.com/v1',
    defaultModel: 'gpt-4o-mini',
    requiresKey: true,
  },
  anthropic: {
    id: 'anthropic',
    label: 'Claude / Anthropic 兼容',
    baseUrl: 'https://api.anthropic.com/v1',
    defaultModel: 'claude-sonnet-4-5',
    requiresKey: true,
  },
  ollama: {
    id: 'ollama',
    label: '本机 Ollama（免费离线）',
    baseUrl: 'http://127.0.0.1:11434/v1',
    defaultModel: 'qwen2.5:7b',
    requiresKey: false,
  },
  custom: {
    id: 'custom',
    label: '自定义接口（自动兼容 OpenAI / Anthropic）',
    baseUrl: '',
    defaultModel: '',
    requiresKey: true,
  },
});

const BUILTIN_TEMPLATES = Object.freeze([
  {
    id: 'polish',
    name: '智能纠错润色',
    hint: '修正语音识别同音错字、去除口水词，忠实保留原意',
    chunkable: true,
    markdownOutput: false,
    prompt:
      '你是一位严谨的中文文稿编辑。请对下面由语音识别或字幕整理出来的口语逐字稿进行润色与纠错：\n' +
      '1. 修正明显的同音错别字与标点错误；\n' +
      '2. 删去无意义的口癖（如“嗯”“那个”“就是说”“然后的话”等），使行文流畅书面化；\n' +
      '3. 严格忠实于原话意思，不要增编观点、不要遗漏事实，保持合理的自然段落划分；\n' +
      '4. 直接输出整理后的正文，不要附加任何开场白、说明或多余符号。',
  },
  {
    id: 'summary',
    name: '核心摘要与大纲',
    hint: '提炼 3 句话核心结论 + 分章节要点 + 金句摘录',
    chunkable: false,
    markdownOutput: true,
    prompt:
      '你是一位专业的内容提炼专家。请阅读下面的视频文稿，用精炼高密度的中文输出 Markdown 总结（直击干货，切勿冗长复述原文）：\n' +
      '## 一句话总览\n概括核心主题。\n' +
      '## 核心结论\n用 3~5 条简短列表直击最关键结论。\n' +
      '## 分章节大纲\n按逻辑脉络拆成若干小节，每节提炼核心论点与关键例证。\n' +
      '## 金句与关键数据\n摘录最值得记住的原话或数字。',
  },
  {
    id: 'notes',
    name: '结构化学习笔记',
    hint: '按知识点归纳概念、方法论与可落地行动清单',
    chunkable: false,
    markdownOutput: true,
    prompt:
      '请把下面的视频文稿整理成一份精炼、可直接复习的中文结构化学习笔记（Markdown 格式，不要编造原文未提及的事实）：\n' +
      '- 用清晰的二级/三级标题归类知识点与方法论；\n' +
      '- 用简洁列表呈现步骤、对比与注意事项，避免大段照抄；\n' +
      '- 末尾给出「可执行行动清单」。',
  },
  {
    id: 'elder',
    name: '清晰简明读物',
    hint: '短句大白话、分段清楚、重点突出，适合打印或发给家人',
    chunkable: true,
    markdownOutput: true,
    prompt:
      '请把下面的视频文稿改写成通俗易懂、适合大字打印和家人轻松阅读的清晰中文文章：\n' +
      '1. 把长难句拆成简短通顺的句子，去掉晦涩网络黑话和口语废话；\n' +
      '2. 段落短小清晰（每段不超过 120 字），适当加二级小标题划分内容；\n' +
      '3. 保持客观准确，不夸大、不编造内容；直接输出成品正文。',
  },
  {
    id: 'bilingual-srt',
    name: '双语字幕翻译 (SRT)',
    hint: '时间轴 100% 保真，逐条生成中英双语对照 SRT（可无损内嵌进 MP4）',
    chunkable: true,
    markdownOutput: false,
    srtOutput: true,
    prompt:
      '你是一位专业影视字幕译者。请将下面标准 SRT 字幕翻译成高质量中英双语对照 SRT：\n' +
      '1. 严格保留每一条的序号与时间码（HH:MM:SS,mmm --> HH:MM:SS,mmm），绝不合并、删减或篡改时间码；\n' +
      '2. 若原文为英文/外文，每条保留原文并在下一行给出地道自然的简体中文译文；若原文为中文，则在下一行给出地道简洁的英文译文；\n' +
      '3. 只输出标准双语 SRT 纯文本，不要包裹 Markdown 代码块，不要附加任何解释说明。',
  },
]);

/**
 * 根据设置合并内置预设模板与用户自定义模板：
 * - 支持编辑内置预设（builtinOverrides）与隐藏/删除内置预设（hiddenBuiltinIds）；
 * - 保留原有模板 id，确保历史记录中已缓存的 AI 整理结果无缝兼容。
 */
function resolveEffectiveTemplates(aiSettings = {}) {
  const cfg = aiSettings && typeof aiSettings === 'object' ? aiSettings : {};
  const overrides = cfg.builtinOverrides && typeof cfg.builtinOverrides === 'object' ? cfg.builtinOverrides : {};
  const hiddenSet = new Set(Array.isArray(cfg.hiddenBuiltinIds) ? cfg.hiddenBuiltinIds.map(String) : []);
  const result = [];

  for (const base of BUILTIN_TEMPLATES) {
    if (hiddenSet.has(base.id)) continue;
    const ov = overrides[base.id];
    if (ov && typeof ov === 'object') {
      result.push({
        ...base,
        name: typeof ov.name === 'string' && ov.name.trim() ? ov.name.trim() : base.name,
        hint: typeof ov.hint === 'string' ? ov.hint.trim() : base.hint,
        prompt: typeof ov.prompt === 'string' && ov.prompt.trim() ? ov.prompt.trim() : base.prompt,
        chunkable: typeof ov.chunkable === 'boolean' ? ov.chunkable : base.chunkable,
        isBuiltin: true,
        isCustomized: true,
      });
    } else {
      result.push({ ...base, isBuiltin: true, isCustomized: false });
    }
  }

  const customList = Array.isArray(cfg.customTemplates) ? cfg.customTemplates : [];
  for (const tpl of customList) {
    if (!tpl || typeof tpl.name !== 'string' || typeof tpl.prompt !== 'string') continue;
    if (!tpl.name.trim() || !tpl.prompt.trim()) continue;
    result.push({
      ...tpl,
      id: String(tpl.id || ''),
      name: tpl.name.trim(),
      hint: typeof tpl.hint === 'string' && tpl.hint.trim() ? tpl.hint.trim() : '自定义模板',
      prompt: tpl.prompt.trim(),
      chunkable: tpl.chunkable !== false,
      isBuiltin: false,
      isCustomized: false,
    });
  }

  return result;
}

function isLoopbackHost(host) {
  return host === 'localhost' || host === '127.0.0.1' || host === '::1';
}

/**
 * 校验 AI 接口地址：
 * - 独立于音视频 safeFetch，禁止带任何平台 Cookie、不跟随重定向；
 * - 远端必须为 https 且禁止访问私有内网/链路本地/云元数据地址；
 * - 允许显式本机环回（localhost / 127.0.0.1）以支持本地 Ollama 等自托管推理服务。
 */
function assertSafeAiUrl(rawUrl) {
  let url;
  try {
    url = new URL(String(rawUrl || '').trim());
  } catch {
    throw new Error('AI 接口地址格式无效，请检查 Base URL 设置。');
  }
  if (url.username || url.password) throw new Error('AI 接口地址中不允许携带账号密码。');
  const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (isLoopbackHost(host)) {
    if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('本地 AI 服务只支持 http / https 协议。');
    return url;
  }
  if (url.protocol !== 'https:') throw new Error('远程 AI 接口必须使用 https:// 协议。');
  if (net.isIP(host) !== 0) {
    const reason = describeDisallowedIp(host);
    if (reason) throw new Error(`不允许将 AI 接口指向${reason}地址：${host}`);
  }
  if (host.endsWith('.local') || host.endsWith('.internal')) {
    throw new Error(`不允许将 AI 接口指向内网域名：${host}`);
  }
  return url;
}

/**
 * 自动识别接口协议：
 * - 域名为 api.anthropic.com，或路径包含 /anthropic 或以 /messages 结尾 → 'anthropic'
 * - 其余默认 → 'openai'
 */
function detectAiProtocol(baseUrl) {
  const url = assertSafeAiUrl(baseUrl);
  const host = url.hostname.toLowerCase();
  const cleanPath = url.pathname.replace(/\/+$/, '').toLowerCase();
  if (host === 'api.anthropic.com' || /(?:^|\/)anthropic(?:\/|$)/.test(cleanPath) || cleanPath.endsWith('/messages')) {
    return 'anthropic';
  }
  return 'openai';
}

/** 按协议构造最终请求端点 URL（OpenAI → /chat/completions，Anthropic → /v1/messages）。 */
function buildEndpointUrl(baseUrl, protocol = detectAiProtocol(baseUrl)) {
  const url = assertSafeAiUrl(baseUrl);
  const cleanPath = url.pathname.replace(/\/+$/, '');
  if (protocol === 'anthropic') {
    if (cleanPath.endsWith('/messages')) url.pathname = cleanPath;
    else if (cleanPath.endsWith('/v1')) url.pathname = `${cleanPath}/messages`;
    else url.pathname = `${cleanPath}/v1/messages`;
    return url;
  }
  url.pathname = cleanPath.endsWith('/chat/completions') ? cleanPath : `${cleanPath}/chat/completions`;
  return url;
}

function buildChatUrl(baseUrl) {
  return buildEndpointUrl(baseUrl, detectAiProtocol(baseUrl));
}

/**
 * 按模型家族与速度模式构造安全、官方支持的推理调优参数（遇不支持 400 会自动无感剥离重试）。
 * - 智谱 GLM-5.3 / 5.4 为强制思考模型，不支持 thinking.type="disabled"，仅在 OpenAI 协议传 reasoning_effort:"low"；
 * - 智谱 GLM-4.5~5.2 支持 thinking.type="disabled"；
 * - 通义千问 Qwen 支持 enable_thinking:false；
 * - Anthropic 协议下对非 deep 模式使用标准无高额思考预算请求，加速首字响应。
 */
function buildSpeedTuningParams({ baseUrl, protocol, model, speedMode = 'fast' }) {
  const mode = SPEED_MODES[speedMode] ? speedMode : 'fast';
  if (mode === 'deep') return {};
  const m = String(model || '').toLowerCase();
  let host = '';
  try {
    host = new URL(baseUrl).hostname.toLowerCase();
  } catch {
    host = '';
  }

  const isZhipu = host.includes('bigmodel.cn') || host.includes('z.ai') || /^glm-/i.test(m);
  const isGlmAlwaysThinking = /glm-5\.[3-9]|glm-[6-9]/i.test(m);
  const isGlmToggleableThinking = /glm-(?:4\.[5-9]|5(?:\.[0-2])?(?:$|[-_]))/i.test(m);
  const isQwen = host.includes('dashscope.aliyuncs.com') || /qwen/i.test(m);

  if (protocol === 'openai') {
    if (isZhipu && isGlmAlwaysThinking) {
      return {
        thinking: { type: 'enabled' },
        reasoning_effort: mode === 'fast' ? 'low' : 'medium',
      };
    }
    if (isZhipu && isGlmToggleableThinking && mode === 'fast') {
      return { thinking: { type: 'disabled' } };
    }
    if (isQwen && mode === 'fast') {
      return { enable_thinking: false };
    }
    return {};
  }

  // Anthropic Messages 协议：对强制思考 GLM-5.3+ 传紧凑 reasoning_effort（若代理不认 400 自动剥离重试）
  if (protocol === 'anthropic' && isZhipu && isGlmAlwaysThinking && mode === 'fast') {
    return { reasoning_effort: 'low' };
  }
  return {};
}

/** 按自然段落边界将超长文稿切分为不超过 maxChars 的块。 */
function splitIntoChunks(text, maxChars = 2800) {
  const cleaned = String(text || '').trim();
  if (!cleaned) return [];
  if (cleaned.length <= maxChars) return [cleaned];

  const paragraphs = cleaned.split(/\n{2,}/);
  const chunks = [];
  let current = '';
  for (const para of paragraphs) {
    if (current && current.length + para.length + 2 > maxChars) {
      chunks.push(current.trim());
      current = '';
    }
    if (para.length > maxChars) {
      if (current) {
        chunks.push(current.trim());
        current = '';
      }
      for (let i = 0; i < para.length; i += maxChars) {
        chunks.push(para.slice(i, i + maxChars));
      }
    } else {
      current = current ? `${current}\n\n${para}` : para;
    }
  }
  if (current.trim()) chunks.push(current.trim());
  return chunks;
}

/** 脱敏展示 API Key（如 sk-ab…89ef）。 */
function maskApiKey(rawKey) {
  const key = String(rawKey || '').trim();
  if (!key) return '';
  if (key.length <= 8) return `${key.slice(0, 2)}****`;
  return `${key.slice(0, 5)}…${key.slice(-4)}`;
}

/** 检查 JSON 响应中是否隐藏了业务级错误（包括部分服务商 HTTP 200 但返回 success:false / code:500 / error 的情况）。 */
function extractJsonErrorMessage(json) {
  if (!json || typeof json !== 'object') return '';
  if (json.type === 'error' || json.error) {
    const err = json.error;
    if (typeof err === 'string' && err.trim()) return err.trim();
    if (err && typeof err === 'object') {
      const msg = err.message || err.msg || err.type || '';
      if (msg) return String(msg).trim();
    }
    return '上游返回错误';
  }
  if (json.success === false) {
    const detail = json.msg || json.message || '';
    const code = json.code != null ? `code ${json.code}` : '';
    return [code, detail].filter(Boolean).join('：') || '请求失败';
  }
  if (typeof json.code === 'number' && json.code !== 0 && json.code !== 200) {
    const detail = json.msg || json.message || '';
    return `code ${json.code}${detail ? `：${detail}` : ''}`;
  }
  return '';
}

/** 从非流式整包 JSON 响应中提取正文（同时兼容 OpenAI 与 Anthropic 格式）。 */
function extractFullJsonText(json) {
  if (!json || typeof json !== 'object') return '';
  const openaiMsg = json.choices && json.choices[0] && json.choices[0].message && json.choices[0].message.content;
  if (typeof openaiMsg === 'string') return openaiMsg;
  if (Array.isArray(openaiMsg)) {
    return openaiMsg.map((part) => (part && typeof part.text === 'string' ? part.text : '')).join('');
  }
  if (Array.isArray(json.content)) {
    return json.content
      .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
      .map((block) => block.text)
      .join('');
  }
  return '';
}

/** 从单条 SSE JSON 事件中提取增量正文、增量思考流或错误（同时兼容 OpenAI 与 Anthropic 格式）。 */
function extractSseEvent(parsed) {
  if (!parsed || typeof parsed !== 'object') return { delta: '', thinking: '', error: '' };
  const errMsg = extractJsonErrorMessage(parsed);
  if (errMsg) return { delta: '', thinking: '', error: errMsg };

  // Anthropic SSE: content_block_delta -> text_delta / thinking_delta
  if (parsed.type === 'content_block_delta' && parsed.delta) {
    if (parsed.delta.type === 'text_delta' && typeof parsed.delta.text === 'string') {
      return { delta: parsed.delta.text, thinking: '', error: '' };
    }
    if (parsed.delta.type === 'thinking_delta' && typeof parsed.delta.thinking === 'string') {
      return { delta: '', thinking: parsed.delta.thinking, error: '' };
    }
    return { delta: '', thinking: '', error: '' };
  }
  // OpenAI SSE: choices[0].delta.content / reasoning_content
  const choice = parsed.choices && parsed.choices[0];
  if (choice) {
    const thinking =
      (choice.delta && typeof choice.delta.reasoning_content === 'string' && choice.delta.reasoning_content) ||
      (choice.delta && typeof choice.delta.reasoning === 'string' && choice.delta.reasoning) ||
      '';
    const delta =
      (choice.delta && typeof choice.delta.content === 'string' && choice.delta.content) ||
      (choice.message && typeof choice.message.content === 'string' && choice.message.content) ||
      '';
    return { delta, thinking, error: '' };
  }
  return { delta: '', thinking: '', error: '' };
}

/**
 * 发起单次流式对话请求（自动兼容 OpenAI 与 Anthropic Messages 协议；支持思考流上报与 400 参数自动降级重试）。
 */
async function streamOnce(options) {
  const {
    baseUrl,
    apiKey,
    model,
    systemPrompt,
    userContent,
    speedMode = 'fast',
    maxTokens = 8192,
    signal,
    onDelta,
    onThinking,
    timeoutMs = 120000,
    transport = null,
    _disableTuning = false,
  } = options;

  const protocol = detectAiProtocol(baseUrl);
  const url = buildEndpointUrl(baseUrl, protocol);
  const clientMod = transport || (url.protocol === 'https:' ? https : http);
  const tuningParams = _disableTuning ? {} : buildSpeedTuningParams({ baseUrl, protocol, model, speedMode });
  const hasTuning = Object.keys(tuningParams).length > 0;

  const bodyObj =
    protocol === 'anthropic'
      ? {
          model,
          max_tokens: maxTokens,
          stream: true,
          temperature: 0.3,
          system: systemPrompt,
          messages: [{ role: 'user', content: userContent }],
          ...tuningParams,
        }
      : {
          model,
          stream: true,
          temperature: 0.3,
          messages: [
            { role: 'system', content: systemPrompt },
            { role: 'user', content: userContent },
          ],
          ...tuningParams,
        };
  const payload = JSON.stringify(bodyObj);
  const headers = {
    'Content-Type': 'application/json',
    Accept: 'text/event-stream, application/json',
    'Content-Length': Buffer.byteLength(payload),
  };
  if (protocol === 'anthropic') {
    headers['anthropic-version'] = '2023-06-01';
    if (apiKey) {
      headers['x-api-key'] = apiKey;
      headers.Authorization = `Bearer ${apiKey}`;
    }
  } else if (apiKey) {
    headers.Authorization = `Bearer ${apiKey}`;
  }

  try {
    return await new Promise((resolve, reject) => {
      let settled = false;
      let output = '';
      const done = (err) => {
        if (settled) return;
        settled = true;
        if (signal) signal.removeEventListener('abort', onAbort);
        if (err) reject(err);
        else resolve(output);
      };

      const req = clientMod.request(url, { method: 'POST', headers }, (res) => {
        const status = res.statusCode || 0;
        if (status >= 300 && status < 400) {
          res.resume();
          done(new Error('AI 接口返回了重定向，请直接填写最终的 Base URL。'));
          return;
        }
        const contentType = String((res.headers && res.headers['content-type']) || '').toLowerCase();
        res.setEncoding('utf8');

        if (status < 200 || status >= 300) {
          let errBody = '';
          res.on('data', (chunk) => {
            if (errBody.length < 4096) errBody += chunk;
          });
          res.on('end', () => {
            let detail = '';
            try {
              const parsed = JSON.parse(errBody);
              detail = extractJsonErrorMessage(parsed) || '';
            } catch {
              detail = errBody.trim().slice(0, 160);
            }
            const err = new Error(`AI 服务返回错误（HTTP ${status}）${detail ? `：${detail}` : ''}`);
            err.httpStatus = status;
            done(err);
          });
          res.on('error', (err) => done(err));
          return;
        }

        if (contentType.includes('application/json') && !contentType.includes('text/event-stream')) {
          let raw = '';
          res.on('data', (chunk) => {
            raw += chunk;
          });
          res.on('end', () => {
            try {
              const json = JSON.parse(raw);
              const bizErr = extractJsonErrorMessage(json);
              if (bizErr) {
                done(new Error(`AI 服务返回错误：${bizErr}`));
                return;
              }
              const text = extractFullJsonText(json);
              if (!text.trim()) {
                done(new Error('AI 服务未返回有效正文内容，请检查接口地址、模型名称或套餐权限。'));
                return;
              }
              output += text;
              onDelta?.(text);
              done();
            } catch {
              done(new Error('AI 服务返回了无法解析的 JSON 响应。'));
            }
          });
          res.on('error', (err) => done(err));
          return;
        }

        let buffer = '';
        let streamError = '';
        const processLine = (line) => {
          const trimmed = line.trim();
          if (!trimmed.startsWith('data:')) return;
          const dataStr = trimmed.slice(5).trim();
          if (!dataStr || dataStr === '[DONE]') return;
          try {
            const parsed = JSON.parse(dataStr);
            const { delta, thinking, error } = extractSseEvent(parsed);
            if (error) {
              streamError = error;
              return;
            }
            if (thinking) onThinking?.(thinking);
            if (delta) {
              output += delta;
              onDelta?.(delta);
            }
          } catch {
            // 忽略非 JSON 心跳或注释行
          }
        };

        res.on('data', (chunk) => {
          buffer += chunk;
          let idx;
          while ((idx = buffer.indexOf('\n')) >= 0) {
            const line = buffer.slice(0, idx);
            buffer = buffer.slice(idx + 1);
            processLine(line);
          }
        });
        res.on('end', () => {
          if (buffer.trim()) processLine(buffer);
          if (streamError) {
            done(new Error(`AI 服务返回错误：${streamError}`));
            return;
          }
          if (!output.trim()) {
            done(new Error('AI 服务未返回有效正文内容，请检查接口地址、模型名称或账号额度。'));
            return;
          }
          done();
        });
        res.on('error', (err) => done(isAbortError(err) ? err : new Error(`AI 流式连接中断：${err.message}`)));
      });

      req.setTimeout(timeoutMs, () => req.destroy(new Error('AI 服务响应超时，请检查网络或模型服务状态。')));
      req.on('error', (err) => done(isAbortError(err) ? err : new Error(`无法连接 AI 服务：${err.message}`)));

      const onAbort = () => req.destroy(createAbortError());
      if (signal) {
        if (signal.aborted) {
          onAbort();
          return;
        }
        signal.addEventListener('abort', onAbort, { once: true });
      }

      req.write(payload);
      req.end();
    });
  } catch (err) {
    // 若上游不识别思考调优扩展参数返回 HTTP 400，自动剥离调优参数无感重试一次
    if (hasTuning && !_disableTuning && err && err.httpStatus === 400 && !(signal && signal.aborted)) {
      return streamOnce({ ...options, _disableTuning: true });
    }
    throw err;
  }
}

function sleepAbortable(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) {
      reject(createAbortError());
      return;
    }
    const timer = setTimeout(() => {
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(createAbortError());
    };
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * 运行 AI 文稿整理：
 * - 支持可分块模板的 2800 字细切块 + 云端受控并发（默认 3 路并行、有序流式汇聚、429 自动降级串行）；
 * - 本机环回（Ollama）自动保持串行 1 路不抢占本地 GPU；
 * - 实时上报 connecting / thinking / streaming / done 阶段进度与思考流。
 */
async function runAiTemplate({
  baseUrl,
  apiKey,
  model,
  template,
  text,
  speedMode = 'fast',
  concurrency = 3,
  chunkSize = 2800,
  signal,
  onDelta,
  onThinking,
  onProgress,
  transport = null,
}) {
  const cleanText = String(text || '').trim();
  if (!cleanText) throw new Error('当前文稿为空，无法进行 AI 整理。');
  if (!model || !String(model).trim()) throw new Error('请先在设置中填写或选择 AI 模型名称。');
  const parsedUrl = assertSafeAiUrl(baseUrl);
  const host = parsedUrl.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  const systemPrompt = (template && template.prompt) || BUILTIN_TEMPLATES[0].prompt;
  const chunkable = template ? template.chunkable !== false : true;

  const chunks = chunkable
    ? splitIntoChunks(cleanText, Math.max(1000, Number(chunkSize) || 2800))
    : [cleanText.length > 28000 ? `${cleanText.slice(0, 28000)}\n\n[后续内容过长已截断]` : cleanText];

  const totalChunks = chunks.length;
  const maxConc = isLoopbackHost(host) ? 1 : Math.max(1, Math.min(3, Number(concurrency) || 3));
  const workerLimit = Math.min(maxConc, totalChunks);

  let completedChunks = 0;
  let inFlightChunks = 0;
  let thinkingChars = 0;
  let outputChars = 0;
  let currentStage = 'connecting';

  const emitProgress = (stage = currentStage) => {
    currentStage = stage;
    onProgress?.({
      stage,
      chunkIndex: Math.min(frontIndex + 1, totalChunks),
      totalChunks,
      completedChunks,
      inFlightChunks,
      thinkingChars,
      outputChars,
      expectedChars: cleanText.length,
    });
  };

  let frontIndex = 0;
  const results = new Array(totalChunks).fill('');
  const pendingBuf = new Array(totalChunks).fill('');
  const finished = new Array(totalChunks).fill(false);

  emitProgress('connecting');

  // 单块路径直接直推，开销最低
  if (totalChunks === 1) {
    inFlightChunks = 1;
    emitProgress('connecting');
    const out = await streamOnce({
      baseUrl,
      apiKey,
      model,
      systemPrompt,
      userContent: chunks[0],
      speedMode,
      signal,
      transport,
      onThinking: (t) => {
        thinkingChars += t.length;
        onThinking?.(t);
        emitProgress('thinking');
      },
      onDelta: (d) => {
        outputChars += d.length;
        onDelta?.(d);
        emitProgress('streaming');
      },
    });
    inFlightChunks = 0;
    completedChunks = 1;
    emitProgress('done');
    return out.trim();
  }

  // 多块受控并发有序流式汇聚器
  const flushFrontier = () => {
    while (frontIndex < totalChunks && finished[frontIndex]) {
      if (pendingBuf[frontIndex]) {
        const piece = pendingBuf[frontIndex];
        pendingBuf[frontIndex] = '';
        onDelta?.(piece);
      }
      frontIndex += 1;
      if (frontIndex < totalChunks) {
        onDelta?.('\n\n');
        // 若新的前沿块此前已在后台缓冲了部分文本，立刻一次性推送并切换为实时流
        if (pendingBuf[frontIndex]) {
          const pre = pendingBuf[frontIndex];
          pendingBuf[frontIndex] = '';
          onDelta?.(pre);
        }
      }
    }
  };

  const innerAbort = new AbortController();
  const onOuterAbort = () => innerAbort.abort();
  if (signal) {
    if (signal.aborted) throw createAbortError();
    signal.addEventListener('abort', onOuterAbort, { once: true });
  }

  let nextCursor = 0;
  let activeAllowed = workerLimit;
  let fatalError = null;

  const runChunkWithRetry = async (idx) => {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        let localBuf = '';
        const out = await streamOnce({
          baseUrl,
          apiKey,
          model,
          systemPrompt,
          userContent: chunks[idx],
          speedMode,
          signal: innerAbort.signal,
          transport,
          onThinking: (t) => {
            thinkingChars += t.length;
            if (idx === frontIndex) onThinking?.(t);
            if (outputChars === 0) emitProgress('thinking');
            else emitProgress('streaming');
          },
          onDelta: (d) => {
            outputChars += d.length;
            localBuf += d;
            if (idx === frontIndex) {
              if (pendingBuf[idx]) {
                const carry = pendingBuf[idx];
                pendingBuf[idx] = '';
                onDelta?.(carry);
              }
              onDelta?.(d);
            } else {
              pendingBuf[idx] += d;
            }
            emitProgress('streaming');
          },
        });
        results[idx] = out.trim();
        // 确保未通过 onDelta 吐出的非流式整包文本也会入缓冲
        if (!localBuf && results[idx]) {
          outputChars += results[idx].length;
          if (idx === frontIndex) onDelta?.(results[idx]);
          else pendingBuf[idx] = results[idx];
        }
        finished[idx] = true;
        completedChunks += 1;
        flushFrontier();
        emitProgress(completedChunks === totalChunks ? 'done' : 'streaming');
        return;
      } catch (err) {
        // 遇 HTTP 429 限流时，动态降并发至 1 并退避重试一次
        if (err && err.httpStatus === 429 && attempt === 0 && !innerAbort.signal.aborted) {
          activeAllowed = 1;
          pendingBuf[idx] = '';
          await sleepAbortable(1800, innerAbort.signal);
          continue;
        }
        throw err;
      }
    }
  };

  try {
    const workers = Array.from({ length: workerLimit }, async (_unused, workerId) => {
      while (!fatalError) {
        if (workerId >= activeAllowed) return;
        const idx = nextCursor;
        if (idx >= totalChunks) return;
        nextCursor += 1;
        inFlightChunks += 1;
        emitProgress(outputChars > 0 ? 'streaming' : thinkingChars > 0 ? 'thinking' : 'connecting');
        try {
          await runChunkWithRetry(idx);
        } catch (err) {
          if (!fatalError) {
            fatalError = err;
            innerAbort.abort();
          }
          return;
        } finally {
          inFlightChunks = Math.max(0, inFlightChunks - 1);
        }
      }
    });
    await Promise.all(workers);
    if (fatalError) throw fatalError;
    return results.join('\n\n');
  } finally {
    if (signal) signal.removeEventListener('abort', onOuterAbort);
  }
}

/** 读取本机 Ollama 已拉取的模型列表（GET /api/tags）。 */
function listOllamaModels(baseUrl = 'http://127.0.0.1:11434/v1', { signal, timeoutMs = 6000, transport = null } = {}) {
  const parsed = assertSafeAiUrl(baseUrl);
  const tagsUrl = new URL('/api/tags', parsed.origin);
  const clientMod = transport || (tagsUrl.protocol === 'https:' ? https : http);
  return new Promise((resolve, reject) => {
    const req = clientMod.request(tagsUrl, { method: 'GET' }, (res) => {
      res.setEncoding('utf8');
      let body = '';
      res.on('data', (chunk) => {
        if (body.length < 262144) body += chunk;
      });
      res.on('end', () => {
        if ((res.statusCode || 0) < 200 || (res.statusCode || 0) >= 300) {
          reject(new Error(`无法获取 Ollama 模型列表（HTTP ${res.statusCode}）`));
          return;
        }
        try {
          const json = JSON.parse(body);
          const models = (Array.isArray(json.models) ? json.models : []).map((m) => String(m.name || '')).filter(Boolean);
          resolve(models);
        } catch {
          reject(new Error('Ollama 返回的数据无法解析。'));
        }
      });
    });
    req.setTimeout(timeoutMs, () => req.destroy(new Error('连接本机 Ollama 超时，请确认 Ollama 已启动。')));
    req.on('error', () => reject(new Error('未能连接到本机 Ollama，请先启动 Ollama 服务。')));
    if (signal) {
      if (signal.aborted) {
        req.destroy(createAbortError());
        return;
      }
      signal.addEventListener('abort', () => req.destroy(createAbortError()), { once: true });
    }
    req.end();
  });
}

/** 测试 AI 连接与模型可用性（必须收到真实非空回复才算通过，绝不假阳性）。 */
async function testAiConnection({ baseUrl, apiKey, model, speedMode = 'fast', signal, transport = null }) {
  if (!model || !String(model).trim()) throw new Error('请先填写模型名称。');
  const protocol = detectAiProtocol(baseUrl);
  const reply = await streamOnce({
    baseUrl,
    apiKey,
    model,
    speedMode,
    systemPrompt: '只回复“连接成功”四个字。',
    userContent: '测试连通性',
    maxTokens: 64,
    signal,
    timeoutMs: 30000,
    transport,
  });
  const preview = reply.trim().slice(0, 40);
  if (!preview) throw new Error('AI 接口已连通，但未返回任何模型回复，请检查接口协议与模型名称。');
  return { ok: true, protocol, preview };
}

module.exports = {
  SPEED_MODES,
  AI_PRESETS,
  BUILTIN_TEMPLATES,
  resolveEffectiveTemplates,
  assertSafeAiUrl,
  detectAiProtocol,
  buildEndpointUrl,
  buildChatUrl,
  buildSpeedTuningParams,
  splitIntoChunks,
  maskApiKey,
  extractJsonErrorMessage,
  streamOnce,
  runAiTemplate,
  listOllamaModels,
  testAiConnection,
};
