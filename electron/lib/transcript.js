'use strict';

const { formatClock, formatSrtTime } = require('./util');

/**
 * 整理参数（时间单位均为秒）。
 */
const DEFAULT_OPTIONS = Object.freeze({
  pauseGap: 0.6, // 字幕之间的真实停顿超过这个时长，强烈提示一句话说完了
  longGap: 0.8, // 带标点来源里：没有标点但停顿很长，也视为句子结束
  periodScore: 0.3, // 边界的断句得分达到这个值就补句号，否则补逗号（在样本上扫过的均衡点）
  hardSentenceChars: 50, // 句子绝对上限
  paragraphGap: 2.5, // 超过这个停顿视为换段（讲者常在换段时并不停顿，所以阈值放得较高）
  softParagraphChars: 240, // 段落到了这个长度，遇到新起一句的话就换段
  maxParagraphChars: 300,
  maxParagraphSeconds: 75,
  minParagraphChars: 40, // 遇到段落起始词时，当前段落至少这么长才换段
});

const TERMINAL_PUNCT = /[。！？!?…]+[”’"」』）)]*$/;
const TRAILING_PUNCT = /[，、；：,;:。！？!?…】]$/;
const CJK_CLASS = '\\u2e80-\\u9fff\\uf900-\\ufaff\\ufe30-\\ufe4f\\uff00-\\uffef\\u3000-\\u303f';
// 汉字与汉字之间的空格（识别模型常见的输出习惯），去掉
const SPACE_BETWEEN_CJK = new RegExp(`([${CJK_CLASS}])[ \\t]+(?=[${CJK_CLASS}])`, 'g');

// 很可能开启一个新句子的开头词（实测：这类边界约 75% 是句号）
const STRONG_STARTER =
  /^(那么|所以说|所以|因此|但是|但|可是|然而|不过|而且|并且|其实|实际上|事实上|当然|比如|比如说|例如|接下来|然后|同时|与此同时|首先|其次|再说|总之|另外|此外|也就是说|换句话说|有一天|之前|后来|为什么|什么是|怎么会|怎么|如何|第[一二三四五六七八九十百]+[点个章节条]|有句话|所谓|记住|大家|人生|甚至|更会|好啦|好了|对了)/;
// 引出从句的词：前后都可能断句，权重较低
const MEDIUM_STARTER =
  /^(如果|当|因为|由于|一旦|只要|无论|不管|即便|哪怕|除非|就是|就如|如同|除了|对于|关于|通过|按照|根据|直到|自从|在|从|向|把|被|而|以|让|使)/;
// 以代词或泛指名词开头，略微偏向新句子
const CLAUSE_START = /^(你|我|他|她|它|我们|你们|他们|她们|它们|这|那|其|此|人们|大家|人生|宇宙|其他|别人|谁|什么)/;
// 以这些字结尾时话还没说完（实测：这类边界约 94% 是逗号）。
// 只收录几乎只作虚词用的字；“机会、重要、功能、存在”这类实词的字尾不能算。
const CONTINUATION_END = /(的|地|得|了|时|是|和|与|或|把|而|及|将|让|使|给|从|跟|般|像|也|都|没)$/;
// 序号开头的短标题（自动字幕常把“第二，宇宙信息”并成一条）
const ORDINAL_HEADING = /^第[一二三四五六七八九十]+[^\s，。、点个章节条0-9]{2,6}$/;
// 整理成句子后，以序号标题开头的那一句
const ORDINAL_SENTENCE = /^第[一二三四五六七八九十]+[^\s，。、点个章节条0-9]{2,6}[，,]/;
// 很可能开启一个新段落的开头词
const PARAGRAPH_STARTER =
  /^(第[一二三四五六七八九十百]+[点个章节部分]|首先|其次|最后|另外|此外|接下来|综上所述|总结一下|总的来说)/;
/** 说完一句话就结束的疑问句 */
const QUESTION_END = /(吗|呢|对不对|好不好|是不是|行不行|可以吗|有没有|多少|为什么|怎么办|怎么样|怎样|啥)$/;
const QUESTION_START = /^(为什么|什么是|怎么会|怎么才能|怎么去|怎么办|凭什么)/;

// 中文文本里把半角标点换成全角（识别模型常输出半角）。
// 只在紧邻汉字的一侧替换，避免改动英文和数字里的标点（如 3,000、8:00）。
const ASCII_PUNCT = Object.entries({ ',': '，', '?': '？', '!': '！', ';': '；', ':': '：' }).flatMap(([ascii, full]) => [
  [new RegExp(`([${CJK_CLASS}])\\s*\\${ascii}`, 'g'), `$1${full}`],
  [new RegExp(`\\${ascii}\\s*(?=[${CJK_CLASS}])`, 'g'), full],
]);
const HAS_CJK = new RegExp(`[${CJK_CLASS}]`);

// 识别模型在静音或配乐段常见的幻听句
const HALLUCINATION_PATTERN =
  /amara\.org|请不吝点赞|按赞订阅|开启小(?:铃铛|鈴鐺)|字幕由.*提供|字幕志愿者|优优独播剧场|以下是普通话的句子[，,、\s]*使用简体中文/i;

function isCJKChar(ch) {
  if (!ch) return false;
  const code = ch.codePointAt(0);
  return (
    (code >= 0x2e80 && code <= 0x9fff) ||
    (code >= 0xf900 && code <= 0xfaff) ||
    (code >= 0xfe30 && code <= 0xfe4f) ||
    (code >= 0xff00 && code <= 0xffef) ||
    (code >= 0x3000 && code <= 0x303f)
  );
}

/** 清理单条文本：合并空白、去掉汉字之间多余的空格、半角标点换成全角。 */
function cleanText(text) {
  let cleaned = String(text || '')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(SPACE_BETWEEN_CJK, '$1');
  if (HAS_CJK.test(cleaned)) {
    for (const [pattern, replacement] of ASCII_PUNCT) cleaned = cleaned.replace(pattern, replacement);
  }
  return cleaned;
}

/** 拼接两段文本：中文之间不留空格，其余情况留一个空格。 */
function joinText(a, b) {
  const left = a.trimEnd();
  const right = b.trimStart();
  if (!left) return right;
  if (!right) return left;
  const last = left[left.length - 1];
  const first = right[0];
  const noSpace = isCJKChar(last) || isCJKChar(first) || /[([{<“‘'"]/.test(first) || /[)\]}>”’"']/.test(last);
  return noSpace ? `${left}${right}` : `${left} ${right}`;
}

/** 片段清洗：去空、按时间排序、丢掉与上一条完全相同的连续重复。 */
function normalizeCues(cues) {
  const list = [];
  for (const raw of Array.isArray(cues) ? cues : []) {
    const text = cleanText(raw && raw.text);
    if (!text) continue;
    const start = Math.max(0, Number(raw.start) || 0);
    const end = Math.max(start, Number(raw.end) || start);
    const previous = list[list.length - 1];
    if (previous && previous.text === text && start < previous.end) continue;
    list.push({ start, end, text });
  }
  return list.sort((a, b) => a.start - b.start);
}

/** 这句话是不是问句。 */
function isQuestion(text) {
  const plain = text.replace(/[，,。！？!?…\s]/g, '');
  return QUESTION_END.test(plain) || (QUESTION_START.test(plain) && plain.length <= 16);
}

/** 以标点结束一句话；withPeriod 为假时补逗号。 */
function closeSentence(sentence, mark) {
  let text = sentence.text.trim();
  if (!TERMINAL_PUNCT.test(text)) {
    if (TRAILING_PUNCT.test(text)) {
      if (mark !== '，') text = `${text.slice(0, -1)}${mark}`;
    } else {
      text = `${text}${mark}`;
    }
  } else if (mark === '？' && !/[？?]$/.test(text)) {
    text = `${text.slice(0, -1)}？`;
  }
  return { start: sentence.start, end: sentence.end, text };
}

/** 来源本身带不带标点：带标点的只断句不补标点，不带标点的（B 站自动字幕）按规则补。 */
function detectMode(cues) {
  if (!cues.length) return 'preserve';
  const punctuated = cues.filter((cue) => TRAILING_PUNCT.test(cue.text)).length;
  return punctuated / cues.length < 0.15 ? 'punctuate' : 'preserve';
}

/**
 * 给一个字幕边界打“句子是否到此结束”的分，≥ 0 补句号，否则补逗号。
 * 权重按人工校对稿对自动字幕的统计结果标定（见 scripts/analyze-punctuation.js）：
 *  - 句子长度对应的断句概率：<12 字 24%，12~17 字 37%，18~23 字 53%，30~39 字 75%；
 *  - 下一条以句首连接词开头时，断句概率约 85%；
 *  - 本条以“的/了/时”这类字结尾时，约 94% 是逗号。
 */
function sentenceEndScore(cue, next, sentenceText, options) {
  const continuation = CONTINUATION_END.test(cue.text);
  const length = sentenceText.replace(/[，、]/g, '').length; // 不算自己补的逗号
  const seconds = cue.end - cue.start;
  const rate = seconds > 0 ? cue.text.length / seconds : 5; // 字/秒：偏低说明这条末尾带着停顿
  const heading = ORDINAL_HEADING.test(next.text);

  let score = 0;
  if (length < 12) score -= 1.1;
  else if (length < 18) score -= 0.5;
  else if (length < 24) score += 0.1;
  else if (length < 30) score += 0.25;
  else if (length < 40) score += 1.1;
  else score += 1.4;

  if (STRONG_STARTER.test(next.text) || heading) score += 1.5;
  else if (MEDIUM_STARTER.test(next.text)) score += 0.4;
  else if (CLAUSE_START.test(next.text)) score += 0.1;

  if (continuation) score -= 1.6;
  if (rate < 3.6) score += 0.3;
  if (cue.end < next.start - options.pauseGap) score += 1;
  if (length >= options.hardSentenceChars && !continuation) score += 2; // 再不断就太长了
  return score;
}

/**
 * 没有标点的字幕：每条字幕通常对应一个短语，在每个边界按得分补逗号或句号。
 */
function punctuate(cues, options) {
  const sentences = [];
  let current = null;
  for (let index = 0; index < cues.length; index += 1) {
    const cue = cues[index];
    const next = cues[index + 1];
    if (!current) current = { start: cue.start, end: cue.end, text: '' };
    current.text = joinText(current.text, cue.text);
    current.end = Math.max(current.end, cue.end);

    // 疑问句说完就收尾，不等下一个边界
    if (isQuestion(current.text) && !TERMINAL_PUNCT.test(current.text)) {
      sentences.push(closeSentence(current, '？'));
      current = null;
      continue;
    }
    if (!next) break;

    if (sentenceEndScore(cue, next, current.text, options) < options.periodScore) {
      current.text = `${current.text}，`;
    } else {
      sentences.push(closeSentence(current, '。'));
      current = null;
    }
  }
  if (current) sentences.push(closeSentence(current, '。'));
  return sentences;
}

/**
 * 带标点的来源：只在原有标点和长停顿处断句，不补标点。
 */
function mergePunctuated(cues, options) {
  const sentences = [];
  let current = null;
  for (let index = 0; index < cues.length; index += 1) {
    const cue = cues[index];
    const previous = cues[index - 1];
    // 这一条开口之前停了很久：说明上一句话已经说完
    if (current && previous && cue.start - previous.end >= options.longGap) {
      sentences.push(closeSentence(current, '。'));
      current = null;
    }
    if (!current) current = { start: cue.start, end: cue.end, text: '' };
    current.text = joinText(current.text, cue.text);
    current.end = Math.max(current.end, cue.end);

    if (TERMINAL_PUNCT.test(current.text)) {
      sentences.push(closeSentence(current, '。'));
      current = null;
    } else if (current.text.length >= options.hardSentenceChars * 2) {
      // 很长一段都没有句末标点：在最后一个逗号处断开
      const cut = Math.max(current.text.lastIndexOf('，'), current.text.lastIndexOf(','));
      if (cut > 0) {
        sentences.push(closeSentence({ ...current, text: current.text.slice(0, cut) }, '。'));
        current = { ...current, text: current.text.slice(cut + 1) };
      } else {
        sentences.push(closeSentence(current, '。'));
        current = null;
      }
    }
  }
  if (current) sentences.push(closeSentence(current, '。'));
  return sentences;
}

/** 丢掉幻听句，以及和上一句完全相同的连续重复（识别模型偶尔会在一段静音上原地打转）。 */
function dropRepeats(sentences) {
  const kept = [];
  let previousKey = '';
  for (const sentence of sentences) {
    const key = sentence.text.replace(/[\s，。！？、,.!?…]/g, '');
    if (HALLUCINATION_PATTERN.test(sentence.text)) continue;
    if (key.length >= 4 && key === previousKey) continue;
    previousKey = key;
    kept.push(sentence);
  }
  return kept;
}

/** 把句子分组为段落：按停顿、段落起始词、长度和时长。 */
function groupParagraphs(sentences, options) {
  const groups = [];
  let current = [];
  for (const sentence of sentences) {
    if (current.length) {
      const chars = current.reduce((sum, item) => sum + item.text.length, 0);
      const gap = sentence.start - current[current.length - 1].end;
      const tooLong =
        chars + sentence.text.length > options.maxParagraphChars || sentence.end - current[0].start > options.maxParagraphSeconds;
      const startsSection = PARAGRAPH_STARTER.test(sentence.text) || ORDINAL_SENTENCE.test(sentence.text);
      // 段落已经不短，下一句又是明显的新话题，就在这里换段
      const softBreak = chars >= options.softParagraphChars && STRONG_STARTER.test(sentence.text);
      if (gap >= options.paragraphGap || tooLong || softBreak || (startsSection && chars >= options.minParagraphChars)) {
        groups.push(current);
        current = [];
      }
    }
    current.push(sentence);
  }
  if (current.length) groups.push(current);
  return groups;
}

function findChapterIndex(chapters, timeSec) {
  if (!Array.isArray(chapters) || !chapters.length) return -1;
  let idx = -1;
  for (let i = 0; i < chapters.length; i += 1) {
    if (timeSec + 0.5 >= chapters[i].start) idx = i;
    else break;
  }
  return idx;
}

/**
 * 把带时间的文本片段整理成文稿（支持传入官方章节自动切分小节标题）。
 * @param {Array<{start:number, end:number, text:string}>} cues
 * @returns {{sentences: Array, paragraphs: string[], plainText: string, timestamped: string, srt: string, stats: object}}
 */
function buildTranscript(cues, overrides = {}) {
  const options = { ...DEFAULT_OPTIONS, ...overrides };
  const normalized = normalizeCues(cues);
  const mode = detectMode(normalized);
  const sentences = dropRepeats(mode === 'punctuate' ? punctuate(normalized, options) : mergePunctuated(normalized, options));

  const validChapters =
    overrides.useChapters !== false && Array.isArray(overrides.chapters)
      ? overrides.chapters
          .filter((c) => c && typeof c.title === 'string' && c.title.trim())
          .map((c) => ({ start: Math.max(0, Number(c.start) || 0), end: Math.max(0, Number(c.end) || 0), title: c.title.trim() }))
          .sort((a, b) => a.start - b.start)
      : [];

  let paragraphs = [];
  let timestamped = '';
  let usedChapters = [];

  if (validChapters.length >= 2 && sentences.length) {
    // 按章节归组句子，在每个章节内再走原有自然段落切分
    const buckets = new Map();
    for (const sentence of sentences) {
      const chIdx = findChapterIndex(validChapters, sentence.start);
      if (!buckets.has(chIdx)) buckets.set(chIdx, []);
      buckets.get(chIdx).push(sentence);
    }
    const plainBlocks = [];
    const tsBlocks = [];
    for (const [chIdx, chSentences] of [...buckets.entries()].sort((a, b) => a[0] - b[0])) {
      const ch = chIdx >= 0 ? validChapters[chIdx] : null;
      const groups = groupParagraphs(chSentences, options);
      const chParagraphs = groups.map((group) => group.map((sentence) => sentence.text).join(''));
      if (ch) {
        usedChapters.push(ch);
        plainBlocks.push(`## ${ch.title}`);
        tsBlocks.push(`## ${ch.title}`);
      }
      plainBlocks.push(...chParagraphs);
      paragraphs.push(...chParagraphs);
      tsBlocks.push(
        ...groups.map((group) => group.map((sentence) => `${formatClock(sentence.start)} ${sentence.text}`).join('\n')),
      );
    }
    timestamped = tsBlocks.join('\n\n');
    const plainText = plainBlocks.join('\n\n');
    const srt = sentences
      .map(
        (sentence, index) =>
          `${index + 1}\n${formatSrtTime(sentence.start)} --> ${formatSrtTime(sentence.end)}\n${sentence.text}\n`,
      )
      .join('\n');
    const duration = sentences.length ? sentences[sentences.length - 1].end : 0;
    return {
      sentences,
      paragraphs,
      plainText,
      timestamped,
      srt,
      chapters: usedChapters,
      stats: {
        mode,
        cueCount: normalized.length,
        sentenceCount: sentences.length,
        paragraphCount: paragraphs.length,
        chapterCount: usedChapters.length,
        chars: paragraphs.reduce((sum, text) => sum + text.length, 0),
        duration,
      },
    };
  }

  const groups = groupParagraphs(sentences, options);
  paragraphs = groups.map((group) => group.map((sentence) => sentence.text).join(''));
  timestamped = groups
    .map((group) => group.map((sentence) => `${formatClock(sentence.start)} ${sentence.text}`).join('\n'))
    .join('\n\n');
  const srt = sentences
    .map(
      (sentence, index) =>
        `${index + 1}\n${formatSrtTime(sentence.start)} --> ${formatSrtTime(sentence.end)}\n${sentence.text}\n`,
    )
    .join('\n');
  const duration = sentences.length ? sentences[sentences.length - 1].end : 0;
  return {
    sentences,
    paragraphs,
    plainText: paragraphs.join('\n\n'),
    timestamped,
    srt,
    chapters: [],
    stats: {
      mode,
      cueCount: normalized.length,
      sentenceCount: sentences.length,
      paragraphCount: paragraphs.length,
      chapterCount: 0,
      chars: paragraphs.reduce((sum, text) => sum + text.length, 0),
      duration,
    },
  };
}

module.exports = { buildTranscript, normalizeCues, joinText, cleanText, detectMode, STRONG_STARTER, DEFAULT_OPTIONS };
