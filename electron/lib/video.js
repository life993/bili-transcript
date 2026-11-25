'use strict';

const { isAbortError } = require('./safeFetch');

/** 用户输入不是可识别的 B 站视频链接。 */
class ParseError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ParseError';
  }
}

const UNSUPPORTED_PATTERN =
  /bangumi\.bilibili\.com|\/bangumi\/play\/(?:ep|ss)\d+|\/cheese\/play\/|\/festival\/|\/medialist\/|live\.bilibili\.com|\/list\/ml\d+/i;
const SHORT_LINK_PATTERN = /https?:\/\/(?:b23\.tv|bili2233\.cn)\/[A-Za-z0-9]+/i;
const BVID_PATTERN = /(?<![0-9A-Za-z])(BV[0-9A-Za-z]{10})(?![0-9A-Za-z])/i;
const AID_PATTERN = /(?<![0-9A-Za-z])av(\d{1,15})(?![0-9A-Za-z])/i;
const PAGE_PATTERN = /[?&]p=(\d{1,5})/;

/**
 * 从用户输入里识别视频。支持完整链接、b23.tv 短链、App 分享文本、BV 号、av 号。
 * 收藏夹 / 稍后再看 / 合集里带有明确 bvid 参数的单视频链接也会自动放行。
 * @returns {{kind:'bvid', bvid:string, page:number|null} | {kind:'aid', aid:number, page:number|null} | {kind:'short', shortUrl:string}}
 */
function parseInput(text) {
  const raw = String(text || '').trim();
  if (!raw) throw new ParseError('请先粘贴 B 站视频链接或 BV 号。');

  const short = raw.match(SHORT_LINK_PATTERN);
  if (short) return { kind: 'short', shortUrl: short[0] };

  const pageMatch = raw.match(PAGE_PATTERN);
  const page = pageMatch && /bilibili\.com\/(?:video|list|medialist)\//i.test(raw) ? Number(pageMatch[1]) : null;

  // 先尝试提取明确的 BV 号：这样从稍后再看 / 收藏夹 / 合集点开的单视频链接（含 bvid=BV...）不会被误杀
  const bv = raw.match(BVID_PATTERN);
  if (bv && !/bangumi\.bilibili\.com|\/bangumi\/play\/|\/cheese\/play\/|live\.bilibili\.com/i.test(raw)) {
    return { kind: 'bvid', bvid: `BV${bv[1].slice(2)}`, page };
  }

  if (UNSUPPORTED_PATTERN.test(raw)) {
    throw new ParseError('目前只支持普通视频（含多 P 视频），暂不支持番剧、课程、直播和收藏夹。');
  }

  const av = raw.match(AID_PATTERN);
  if (av) return { kind: 'aid', aid: Number(av[1]), page };

  throw new ParseError('没有识别到 B 站视频。请粘贴完整的视频页地址、b23.tv 短链或分享文本，也可以直接输入 BV 号。');
}

/** 展开短链后得到最终地址（支持最多 3 跳重定向并防止死循环）。 */
async function resolveInput(client, parsed, { signal, maxHops = 3 } = {}) {
  if (parsed.kind !== 'short') return parsed;
  let current = parsed;
  const visited = new Set([current.shortUrl]);
  for (let hop = 0; hop < maxHops; hop += 1) {
    const location = await client.resolveRedirect(current.shortUrl, { signal });
    if (!location) throw new ParseError('短链没有跳转到有效页面，请换用完整的视频链接试试。');
    const next = parseInput(location);
    if (next.kind !== 'short') {
      return { ...next, page: next.page ?? parsed.page ?? null };
    }
    if (visited.has(next.shortUrl)) {
      throw new ParseError('短链跳转异常，请换用完整的视频链接试试。');
    }
    visited.add(next.shortUrl);
    current = next;
  }
  throw new ParseError('短链跳转异常，请换用完整的视频链接试试。');
}

function formatDuration(seconds) {
  const total = Math.max(0, Math.round(Number(seconds) || 0));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) return `${h} 小时 ${m} 分 ${s} 秒`;
  if (m > 0) return s > 0 ? `${m} 分 ${s} 秒` : `${m} 分钟`;
  return `${s} 秒`;
}

function normalizeVideo(data) {
  const pages = (Array.isArray(data.pages) ? data.pages : []).map((p, index) => ({
    page: Number(p.page) || index + 1,
    cid: Number(p.cid) || 0,
    part: String(p.part || `P${index + 1}`).trim(),
    duration: Number(p.duration) || 0,
    durationText: formatDuration(p.duration),
  }));
  const bvid = data.bvid || '';
  return {
    bvid,
    aid: Number(data.aid) || 0,
    title: String(data.title || '').trim(),
    owner: {
      name: (data.owner && data.owner.name) || '',
      mid: (data.owner && data.owner.mid) || 0,
      face: (data.owner && data.owner.face) || '',
    },
    duration: Number(data.duration) || 0,
    durationText: formatDuration(data.duration),
    pic: data.pic || '',
    desc: String(data.desc || ''),
    pages: pages.length ? pages : [],
    url: bvid ? `https://www.bilibili.com/video/${bvid}/` : `https://www.bilibili.com/av${data.aid}/`,
  };
}

/** 读取视频信息（标题、UP 主、时长、分 P）。该接口不需要登录。 */
async function fetchVideo(client, ref, { signal } = {}) {
  const params = ref.kind === 'aid' ? { aid: ref.aid } : { bvid: ref.bvid };
  const data = await client.callApi('/x/web-interface/view', { params, signal });
  if (!data || !(data.bvid || data.aid)) throw new ParseError('没有找到这个视频，请确认链接是否正确。');
  return normalizeVideo(data);
}

/** 根据 URL 里的 ?p= 或用户选择，确定要处理的分 P。 */
function selectPage(video, requestedPage) {
  if (!video.pages.length) return { page: 1, cid: 0, part: '', duration: video.duration, needsChoice: false };
  if (video.pages.length === 1) return { ...video.pages[0], needsChoice: false };
  if (requestedPage) {
    const hit = video.pages.find((p) => p.page === requestedPage);
    if (hit) return { ...hit, needsChoice: false };
  }
  return { ...video.pages[0], needsChoice: true };
}

function normalizeSubtitle(raw) {
  if (!raw || !raw.subtitle_url) return null;
  const url = raw.subtitle_url.startsWith('//') ? `https:${raw.subtitle_url}` : raw.subtitle_url;
  const lan = String(raw.lan || '');
  return {
    id: String(raw.id_str || raw.id || ''),
    lan,
    lanDoc: String(raw.lan_doc || lan || '字幕'),
    url,
    isAi: raw.ai_type === 1 || lan.startsWith('ai-'),
  };
}

function mergeSubtitles(...groups) {
  const seen = new Set();
  const merged = [];
  for (const group of groups) {
    for (const subtitle of group || []) {
      if (!subtitle || seen.has(subtitle.id)) continue;
      seen.add(subtitle.id);
      merged.push(subtitle);
    }
  }
  return merged;
}

/**
 * 查询该分 P 可用的字幕列表。
 * 依次尝试不需要签名的接口；调用方启用了 WBI 签名时再补充查询需要签名的新接口。
 */
async function listSubtitles(client, video, cid, { signal, includeWbi = false } = {}) {
  const attempts = [];
  const tryList = async (label, pathname, options) => {
    try {
      const data = await client.callApi(pathname, { ...options, signal });
      const list =
        (data && data.subtitle && Array.isArray(data.subtitle.subtitles) && data.subtitle.subtitles) ||
        (data && data.subtitle && Array.isArray(data.subtitle.list) && data.subtitle.list) ||
        [];
      attempts.push({ label, ok: true, count: list.length, message: '' });
      return list.map(normalizeSubtitle).filter(Boolean);
    } catch (err) {
      if (isAbortError(err)) throw err;
      attempts.push({ label, ok: false, count: 0, message: err.message, code: err.code !== undefined ? String(err.code) : '' });
      return [];
    }
  };

  const fromDmView = await tryList('dm/view', '/x/v2/dm/view', { params: { type: 1, oid: cid, pid: video.aid } });
  const merged = mergeSubtitles(fromDmView);
  if (!merged.length) {
    const fromPlayer = await tryList('player/v2', '/x/player/v2', {
      params: video.bvid ? { bvid: video.bvid, cid } : { aid: video.aid, cid },
    });
    merged.push(...mergeSubtitles(fromPlayer));
  }
  if (includeWbi && !merged.length && video.bvid && typeof client.hasSigner === 'function' && client.hasSigner()) {
    const fromWbi = await tryList('player/wbi/v2', '/x/player/wbi/v2', { params: { bvid: video.bvid, cid }, wbi: true });
    merged.push(...mergeSubtitles(fromWbi));
  }
  const allFailed = attempts.length > 0 && attempts.every((a) => !a.ok);
  const lastErrorCode = allFailed ? (attempts.findLast((a) => a.code) || {}).code || '' : '';
  return { subtitles: merged, attempts, allFailed, lastErrorCode };
}

/** 多个字幕里选最合适的：可指定字幕 ID，否则中文优先、人工字幕优先于自动生成。 */
function pickSubtitle(list, preferredId = null) {
  if (!list || !list.length) return null;
  if (preferredId) {
    const exact = list.find((item) => item.id === String(preferredId));
    if (exact) return exact;
  }
  const score = (subtitle) => {
    const lan = subtitle.lan.toLowerCase();
    const human = lan.startsWith('ai-') ? 0 : 1;
    const zh = lan === 'zh-cn' || lan === 'zh-hans' || lan === 'ai-zh' ? 3 : lan.startsWith('zh') || lan.startsWith('ai-zh') ? 2 : 0;
    return zh * 10 + human;
  };
  return [...list].sort((a, b) => score(b) - score(a))[0];
}

/** 下载字幕 JSON 并转成带起止时间的文本片段。 */
async function downloadSubtitle(client, url, { signal } = {}) {
  const { status, json } = await client.fetchJson(url, { signal });
  if (status === 403) throw new Error('字幕下载地址已过期，请重新提取一次。');
  if (!json || !Array.isArray(json.body)) throw new Error(`字幕文件下载失败（HTTP ${status}），请稍后重试。`);
  return json.body
    .filter((line) => line && typeof line.content === 'string')
    .map((line) => ({ start: Number(line.from) || 0, end: Number(line.to) || 0, text: line.content }));
}

const AUDIO_QUALITY = {
  30216: '64K',
  30232: '132K',
  30280: '192K',
  30250: '杜比全景声',
  30251: 'Hi-Res 无损',
};

/** 查询音频流，按码率从低到高排列（转写用最低码率即可，体积最小）。 */
async function listAudioStreams(client, video, cid, { signal } = {}) {
  const params = { cid, fnval: 16, fnver: 0, fourk: 1 };
  if (video.bvid) params.bvid = video.bvid;
  else params.aid = video.aid;
  let data;
  try {
    data = await client.callApi('/x/player/playurl', { params, signal });
  } catch (err) {
    if (isAbortError(err) || !client.hasSigner()) throw err;
    data = await client.callApi('/x/player/wbi/playurl', { params, signal, wbi: true });
  }
  const audio = (data && data.dash && Array.isArray(data.dash.audio) ? data.dash.audio : [])
    .map((stream) => ({
      bandwidth: Number(stream.bandwidth) || 0,
      quality: AUDIO_QUALITY[stream.id] || `${stream.id || '未知'}`,
      urls: [stream.baseUrl || stream.base_url, ...(stream.backupUrl || stream.backup_url || [])].filter(Boolean),
    }))
    .filter((stream) => stream.urls.length)
    .sort((a, b) => a.bandwidth - b.bandwidth);
  if (audio.length) return audio;
  // 部分老视频没有 DASH 音轨，兜底使用单流 durl（ffmpeg 可直接抽取音轨）
  return (data && Array.isArray(data.durl) ? data.durl : [])
    .map((item) => ({
      bandwidth: Number(item.size) || 0,
      quality: '单流媒体',
      urls: [item.url, ...(item.backup_url || [])].filter(Boolean),
    }))
    .filter((stream) => stream.urls.length);
}

/** 下载音频流；主地址失败时依次尝试备用地址和更高码率的流。 */
async function downloadAudio(client, streams, filePath, { signal, onProgress } = {}) {
  const failures = [];
  for (const stream of streams) {
    for (const url of stream.urls) {
      try {
        return await client.download(url, filePath, { signal, onProgress });
      } catch (err) {
        if (isAbortError(err)) throw err;
        failures.push(`${stream.quality}: ${err.message}`);
      }
    }
  }
  throw new Error(`音频下载失败。${failures.slice(0, 2).join('；')}`);
}

module.exports = {
  ParseError,
  parseInput,
  resolveInput,
  formatDuration,
  normalizeVideo,
  fetchVideo,
  selectPage,
  listSubtitles,
  pickSubtitle,
  downloadSubtitle,
  listAudioStreams,
  downloadAudio,
};
