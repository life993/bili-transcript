'use strict';

const fs = require('node:fs');
const { Document, Packer, Paragraph, TextRun, ImageRun, AlignmentType, Footer, PageNumber, BorderStyle } = require('docx');
const { formatDate, sanitizeFilename } = require('./util');
const { formatDuration } = require('./video');

const FORMATS = Object.freeze({
  docx: { label: 'Word 文档', extension: 'docx' },
  md: { label: 'Markdown', extension: 'md' },
  txt: { label: '纯文本', extension: 'txt' },
  srt: { label: '字幕文件', extension: 'srt' },
});

/** 文稿来源的可读说明。 */
function describeSource(result) {
  if (result.source === 'local') {
    const modelName = result.modelLabel ? `（${result.modelLabel}）` : '';
    return `本地文件语音识别 Whisper${modelName}，个别字词可能有误`;
  }
  if (result.source === 'douyin') {
    const modelName = result.modelLabel ? `（${result.modelLabel}）` : '';
    return `抖音视频本地识别 Whisper${modelName}，个别字词可能有误`;
  }
  if (result.source === 'xiaohongshu') {
    const modelName = result.modelLabel ? `（${result.modelLabel}）` : '';
    return `小红书视频本地识别 Whisper${modelName}，个别字词可能有误`;
  }
  if (result.source === 'xhs-note') {
    return '小红书图文笔记';
  }
  if (result.source === 'kuaishou') {
    const modelName = result.modelLabel ? `（${result.modelLabel}）` : '';
    return `快手视频本地识别 Whisper${modelName}，个别字词可能有误`;
  }
  if (result.source === 'weixin-article') {
    return '微信公众号文章';
  }
  if (result.source === 'weixin') {
    const modelName = result.modelLabel ? `（${result.modelLabel}）` : '';
    return `微信音视频本地识别 Whisper${modelName}，个别字词可能有误`;
  }
  if (result.source === 'whisper') {
    const modelName = result.modelLabel ? `（${result.modelLabel}）` : '';
    const preview = result.audioPreview && result.audioPreview.isPreview ? result.audioPreview : null;
    const previewSuffix = preview
      ? `（仅试看片段${
          preview.streamDurationSec > 0
            ? `，约 ${formatDuration(preview.streamDurationSec)}${preview.expectedDurationSec > 0 ? ` / 原片 ${formatDuration(preview.expectedDurationSec)}` : ''}`
            : ''
        }）`
      : '';
    return `本地语音识别 Whisper${modelName}${previewSuffix}，个别字词可能有误`;
  }
  const lan = result.subtitle && result.subtitle.lanDoc ? result.subtitle.lanDoc : '字幕';
  return result.subtitle && result.subtitle.isAi
    ? `B 站自动生成字幕（${lan}），由语音识别而来，个别字词可能有误`
    : `B 站字幕（${lan}）`;
}

/** 生成文稿头部的元信息。 */
function buildMeta(result, date = new Date()) {
  const pageSuffix =
    result.video && result.video.pages && result.video.pages.length > 1 && result.page
      ? `（${result.page.part || `P${result.page.page}`}）`
      : '';
  return {
    title: `${(result.video && result.video.title) || 'B 站视频文稿'}${pageSuffix}`,
    owner: (result.video && result.video.owner && result.video.owner.name) || '',
    duration: (result.page && result.page.duration) || (result.video && result.video.duration) || 0,
    url: result.pageUrl || (result.video && result.video.url) || '',
    date: formatDate(date),
    source: describeSource(result),
    video: result.video,
  };
}

const META_LABELS = [
  ['owner', 'UP 主'],
  ['durationText', '时长'],
  ['source', '文稿来源'],
  ['url', '视频链接'],
  ['date', '整理日期'],
];

function metaPairs(meta) {
  return META_LABELS.map(([key, label]) => [label, key === 'durationText' ? formatDuration(meta.duration) : meta[key]]).filter(
    ([, value]) => value,
  );
}

function renderMarkdown(meta, body, { includeMeta = true, keyframes = [] } = {}) {
  const validFrames = Array.isArray(keyframes) ? keyframes.filter((k) => k && (k.relPath || k.filename)) : [];
  let textBody = String(body || '').trim();
  if (validFrames.length) {
    const blocks = splitParagraphs(textBody);
    const outBlocks = [];
    const stride = Math.max(1, Math.floor(blocks.length / validFrames.length));
    let frameIdx = 0;
    for (let i = 0; i < blocks.length; i += 1) {
      outBlocks.push(blocks[i]);
      if (frameIdx < validFrames.length && (i + 1) % stride === 0) {
        const f = validFrames[frameIdx];
        const caption = f.caption || `关键帧 ${f.timeLabel || ''}`.trim();
        outBlocks.push(`![${caption}](${f.relPath || `./${f.filename}`})`);
        frameIdx += 1;
      }
    }
    while (frameIdx < validFrames.length) {
      const f = validFrames[frameIdx];
      const caption = f.caption || `关键帧 ${f.timeLabel || ''}`.trim();
      outBlocks.push(`![${caption}](${f.relPath || `./${f.filename}`})`);
      frameIdx += 1;
    }
    textBody = outBlocks.join('\n\n');
  }
  if (!includeMeta) return `${textBody}\n`;
  const header = [
    `# ${meta.title}`,
    '',
    ...metaPairs(meta).map(([label, value]) => `- ${label}：${value}`),
    '',
    '---',
    '',
    '',
  ];
  return `${header.join('\n')}${textBody}\n`;
}

function renderText(meta, body, { includeMeta = true } = {}) {
  if (!includeMeta) return `${body.trim()}\n`;
  const header = [meta.title, '', ...metaPairs(meta).map(([label, value]) => `${label}：${value}`), '', '────────────────', '', ''];
  return `${header.join('\n')}${body.trim()}\n`;
}

/** 把正文按空行拆成段落；段内的单个换行作为段内换行。 */
function splitParagraphs(body) {
  return String(body || '')
    .split(/\n\s*\n/)
    .map((paragraph) => paragraph.replace(/^\n+|\n+$/g, ''))
    .filter((paragraph) => paragraph.trim().length > 0);
}

const BODY_FONT = { ascii: 'Times New Roman', hAnsi: 'Times New Roman', eastAsia: '宋体', cs: 'Times New Roman' };
const TITLE_FONT = { ascii: 'Times New Roman', hAnsi: 'Times New Roman', eastAsia: '黑体', cs: 'Times New Roman' };

/** 解析单行中的 **粗体** 与 `行内代码` 为 docx TextRun 数组。 */
function parseInlineMarkdownRuns(line, { size, font = BODY_FONT, color } = {}) {
  const runs = [];
  const tokenRe = /(\*\*([^*]+)\*\*|`([^`]+)`)/g;
  let last = 0;
  let match;
  while ((match = tokenRe.exec(line)) !== null) {
    if (match.index > last) {
      runs.push(new TextRun({ text: line.slice(last, match.index), size, font, color }));
    }
    if (match[2] != null) {
      runs.push(new TextRun({ text: match[2], bold: true, size, font, color }));
    } else if (match[3] != null) {
      runs.push(new TextRun({ text: match[3], size, font: TITLE_FONT, color: color || '333333' }));
    }
    last = match.index + match[0].length;
  }
  if (last < line.length) {
    runs.push(new TextRun({ text: line.slice(last), size, font, color }));
  }
  return runs.length ? runs : [new TextRun({ text: line, size, font, color })];
}

/** 将 Markdown 文本渲染为结构清晰的 Word 段落（各级标题、粗体、列表、引用与分隔线）。 */
function buildMarkdownDocxParagraphs(body, halfPoints) {
  const paragraphs = [];
  const lines = String(body || '').replace(/\r\n/g, '\n').split('\n');
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    if (/^[-*_]{3,}$/.test(line)) {
      paragraphs.push(
        new Paragraph({
          spacing: { before: 120, after: 160 },
          border: { bottom: { style: BorderStyle.SINGLE, size: 4, color: 'D0C9BC', space: 1 } },
          children: [],
        }),
      );
      continue;
    }
    const heading = line.match(/^(#{1,3})\s+(.+)$/);
    if (heading) {
      const level = heading[1].length;
      const headingSize = level === 1 ? halfPoints + 6 : level === 2 ? halfPoints + 4 : halfPoints + 2;
      paragraphs.push(
        new Paragraph({
          spacing: { before: level === 1 ? 260 : 200, after: 110, line: 320 },
          children: parseInlineMarkdownRuns(heading[2].trim(), { size: headingSize, font: TITLE_FONT, color: '1D1A16' }),
        }),
      );
      continue;
    }
    const quote = line.match(/^>\s*(.+)$/);
    if (quote) {
      paragraphs.push(
        new Paragraph({
          spacing: { before: 80, after: 120, line: 340 },
          indent: { left: 360 },
          border: { left: { style: BorderStyle.SINGLE, size: 12, color: 'C9335F', space: 8 } },
          children: parseInlineMarkdownRuns(quote[1].trim(), { size: halfPoints - 1, font: BODY_FONT, color: '524D45' }),
        }),
      );
      continue;
    }
    const bullet = line.match(/^[-*•]\s+(.+)$/);
    if (bullet) {
      paragraphs.push(
        new Paragraph({
          spacing: { line: 340, after: 80 },
          indent: { left: 360, hanging: 180 },
          children: [new TextRun({ text: '•  ', bold: true, color: 'C9335F', font: BODY_FONT }), ...parseInlineMarkdownRuns(bullet[1].trim(), { font: BODY_FONT })],
        }),
      );
      continue;
    }
    const ordered = line.match(/^(\d+[.、])\s*(.+)$/);
    if (ordered) {
      paragraphs.push(
        new Paragraph({
          spacing: { line: 340, after: 80 },
          indent: { left: 400, hanging: 220 },
          children: [new TextRun({ text: `${ordered[1]} `, bold: true, font: BODY_FONT }), ...parseInlineMarkdownRuns(ordered[2].trim(), { font: BODY_FONT })],
        }),
      );
      continue;
    }
    paragraphs.push(
      new Paragraph({
        spacing: { line: 360, after: 160 },
        children: parseInlineMarkdownRuns(line, { font: BODY_FONT }),
      }),
    );
  }
  return paragraphs;
}

function buildKeyframeDocxNodes(frame) {
  let imgBuf = frame && Buffer.isBuffer(frame.buffer) ? frame.buffer : null;
  if (!imgBuf && frame && frame.filePath && fs.existsSync(frame.filePath)) {
    try {
      imgBuf = fs.readFileSync(frame.filePath);
    } catch {
      imgBuf = null;
    }
  }
  if (!imgBuf || imgBuf.length < 64) return [];
  const width = 520;
  const height = Math.round(width * 0.5625);
  const caption = frame.caption || (frame.timeLabel ? `画面关键帧（${frame.timeLabel}）` : '画面关键帧');
  return [
    new Paragraph({
      alignment: AlignmentType.CENTER,
      spacing: { before: 140, after: 60 },
      children: [
        new ImageRun({
          data: imgBuf,
          type: 'jpg',
          transformation: { width, height },
        }),
      ],
    }),
    new Paragraph({
      alignment: AlignmentType.CENTER,
      spacing: { after: 180 },
      children: [new TextRun({ text: caption, size: 18, color: '666666', font: BODY_FONT })],
    }),
  ];
}

/** 生成 Word 文档。正文默认 14 磅（四号）大字、1.5 倍行距、首行缩进两字，支持原生嵌入关键帧配图。 */
async function renderDocx(meta, body, { fontPoints = 14, paragraphIndent = true, includeMeta = true, isMarkdown = false, keyframes = [] } = {}) {
  const halfPoints = Math.round(fontPoints * 2);
  const children = [
    new Paragraph({
      alignment: AlignmentType.CENTER,
      spacing: { after: includeMeta ? 240 : 320, line: 320 },
      children: [new TextRun({ text: meta.title, bold: true, size: 32, font: TITLE_FONT })],
    }),
  ];
  if (includeMeta) {
    children.push(
      ...metaPairs(meta).map(
        ([label, value]) =>
          new Paragraph({
            alignment: AlignmentType.CENTER,
            spacing: { after: 40 },
            children: [new TextRun({ text: `${label}：${value}`, size: 20, color: '595959', font: BODY_FONT })],
          }),
      ),
      new Paragraph({
        spacing: { before: 120, after: 360 },
        border: { bottom: { style: BorderStyle.SINGLE, size: 6, color: 'BFBFBF', space: 1 } },
        children: [],
      }),
    );
  }

  const validFrames = Array.isArray(keyframes) ? keyframes.filter((k) => k && (Buffer.isBuffer(k.buffer) || k.filePath)) : [];

  if (isMarkdown) {
    children.push(...buildMarkdownDocxParagraphs(body, halfPoints));
    for (const f of validFrames) children.push(...buildKeyframeDocxNodes(f));
  } else {
    const blocks = splitParagraphs(body);
    const stride = validFrames.length ? Math.max(1, Math.floor(blocks.length / validFrames.length)) : 0;
    let frameIdx = 0;
    for (let bIdx = 0; bIdx < blocks.length; bIdx += 1) {
      const paragraph = blocks[bIdx];
      const heading = paragraph.match(/^(#{1,3})\s+(.+)$/);
      if (heading) {
        const level = heading[1].length;
        children.push(
          new Paragraph({
            spacing: { before: 220, after: 110, line: 320 },
            children: [new TextRun({ text: heading[2].trim(), bold: true, size: level === 1 ? halfPoints + 6 : halfPoints + 4, font: TITLE_FONT, color: '1D1A16' })],
          }),
        );
      } else {
        const lines = paragraph.split('\n');
        const isTimestamped = lines.every((line) => /^\[\d{1,2}:\d{2}(?::\d{2})?\]/.test(line));
        const runs = lines.map((line, index) => new TextRun({ text: line, break: index === 0 ? undefined : 1 }));
        children.push(
          new Paragraph({
            spacing: { line: 360, after: isTimestamped ? 60 : 200 },
            indent: paragraphIndent && !isTimestamped ? { firstLine: halfPoints * 20 } : undefined,
            children: runs,
          }),
        );
      }
      if (stride > 0 && frameIdx < validFrames.length && (bIdx + 1) % stride === 0) {
        children.push(...buildKeyframeDocxNodes(validFrames[frameIdx]));
        frameIdx += 1;
      }
    }
    while (frameIdx < validFrames.length) {
      children.push(...buildKeyframeDocxNodes(validFrames[frameIdx]));
      frameIdx += 1;
    }
  }

  const doc = new Document({
    creator: '视频文稿助手',
    title: meta.title,
    description: meta.source,
    styles: { default: { document: { run: { font: BODY_FONT, size: halfPoints } } } },
    sections: [
      {
        properties: { page: { margin: { top: 1440, right: 1418, bottom: 1440, left: 1418 } } },
        footers: {
          default: new Footer({
            children: [
              new Paragraph({
                alignment: AlignmentType.CENTER,
                children: [new TextRun({ children: ['第 ', PageNumber.CURRENT, ' 页'], size: 18, color: '808080', font: BODY_FONT })],
              }),
            ],
          }),
        },
        children,
      },
    ],
  });
  return Packer.toBuffer(doc);
}

/**
 * 生成导出内容。
 * @param {'docx'|'md'|'txt'|'srt'} format
 * @param {object} result 提取结果（包含 video、page、source、subtitle、transcript）
 * @param {object} content { body, srt, timestamped } —— body 是用户可能编辑过的正文
 * @returns {Promise<{data: Buffer|string, extension: string, suggestedName: string}>}
 */
async function renderExport(format, result, content, { date = new Date() } = {}) {
  const spec = FORMATS[format];
  if (!spec) throw new Error(`不支持的导出格式：${format}`);
  const meta = buildMeta(result, date);
  const suggestedName = sanitizeFilename(meta.title);
  if (format === 'srt') {
    return { data: (content.srt || '').replace(/\n{3,}/g, '\n\n'), extension: spec.extension, suggestedName };
  }
  const body = String(content.body || '');
  const includeMeta = content.includeMeta !== false;
  const keyframes = Array.isArray(content.keyframes) ? content.keyframes : [];
  let data;
  if (format === 'md') data = renderMarkdown(meta, body, { includeMeta, keyframes });
  else if (format === 'txt') data = renderText(meta, body, { includeMeta });
  else {
    data = await renderDocx(meta, body, {
      fontPoints: content.fontPoints,
      paragraphIndent: content.paragraphIndent,
      includeMeta,
      isMarkdown: Boolean(content.isMarkdown),
      keyframes,
    });
  }
  return { data, extension: spec.extension, suggestedName };
}

/**
 * 将多篇文稿合并导出为一份带目录和章节标题的完整文档（支持 docx / md / txt）。
 * @param {'docx'|'md'|'txt'} format
 * @param {Array<{result: object, body: string}>} entries
 */
async function renderMergedExport(format, entries, { title = '合集文稿', fontPoints = 14, includeMeta = true, date = new Date() } = {}) {
  if (!['docx', 'md', 'txt'].includes(format)) throw new Error(`合并导出不支持格式：${format}`);
  const valid = (Array.isArray(entries) ? entries : []).filter((e) => e && String(e.body || '').trim());
  if (!valid.length) throw new Error('没有可以合并导出的文稿内容。');

  const items = valid.map((entry, idx) => {
    const meta = buildMeta(entry.result || {}, date);
    return { index: idx + 1, meta, body: String(entry.body || '').trim() };
  });
  const docTitle = String(title || items[0].meta.title || '合集文稿').trim();
  const suggestedName = sanitizeFilename(`${docTitle}（合集共${items.length}篇）`);

  if (format === 'md') {
    const lines = [
      `# ${docTitle}`,
      '',
      `- 共 ${items.length} 篇`,
      `- 整理日期：${formatDate(date)}`,
      '',
      '## 目录',
      '',
      ...items.map((item) => `${item.index}. ${item.meta.title}`),
      '',
      '---',
      '',
    ];
    for (const item of items) {
      lines.push(`## ${item.index}. ${item.meta.title}`, '');
      if (includeMeta) {
        lines.push(...metaPairs(item.meta).map(([label, value]) => `- ${label}：${value}`), '');
      }
      lines.push(item.body, '', '---', '');
    }
    return { data: `${lines.join('\n').trim()}\n`, extension: 'md', suggestedName };
  }

  if (format === 'txt') {
    const lines = [docTitle, `共 ${items.length} 篇 · 整理日期：${formatDate(date)}`, '', '目录：'];
    for (const item of items) lines.push(`  ${item.index}. ${item.meta.title}`);
    lines.push('', '════════════════', '');
    for (const item of items) {
      lines.push(`${item.index}. ${item.meta.title}`, '');
      if (includeMeta) lines.push(...metaPairs(item.meta).map(([label, value]) => `${label}：${value}`), '');
      lines.push(item.body, '', '────────────────', '');
    }
    return { data: `${lines.join('\n').trim()}\n`, extension: 'txt', suggestedName };
  }

  // Word 合集文档：主标题 + 目录 + 各章节独立正文 + 页码
  const halfPoints = Math.round(fontPoints * 2);
  const children = [
    new Paragraph({
      alignment: AlignmentType.CENTER,
      spacing: { after: 160, line: 320 },
      children: [new TextRun({ text: docTitle, bold: true, size: 36, font: TITLE_FONT })],
    }),
    new Paragraph({
      alignment: AlignmentType.CENTER,
      spacing: { after: 280 },
      children: [new TextRun({ text: `共 ${items.length} 篇 · 整理日期：${formatDate(date)}`, size: 20, color: '595959', font: BODY_FONT })],
    }),
    new Paragraph({
      spacing: { after: 120 },
      children: [new TextRun({ text: '目录', bold: true, size: 28, font: TITLE_FONT })],
    }),
    ...items.map(
      (item) =>
        new Paragraph({
          spacing: { after: 60 },
          indent: { left: 280 },
          children: [new TextRun({ text: `${item.index}. ${item.meta.title}`, size: 22, color: '333333', font: BODY_FONT })],
        }),
    ),
  ];

  for (const item of items) {
    children.push(
      new Paragraph({
        pageBreakBefore: true,
        spacing: { after: 160, line: 320 },
        children: [new TextRun({ text: `${item.index}. ${item.meta.title}`, bold: true, size: 30, font: TITLE_FONT })],
      }),
    );
    if (includeMeta) {
      children.push(
        ...metaPairs(item.meta).map(
          ([label, value]) =>
            new Paragraph({
              spacing: { after: 40 },
              children: [new TextRun({ text: `${label}：${value}`, size: 19, color: '595959', font: BODY_FONT })],
            }),
        ),
        new Paragraph({
          spacing: { before: 80, after: 240 },
          border: { bottom: { style: BorderStyle.SINGLE, size: 6, color: 'BFBFBF', space: 1 } },
          children: [],
        }),
      );
    }
    for (const paragraph of splitParagraphs(item.body)) {
      const lines = paragraph.split('\n');
      const isTimestamped = lines.every((line) => /^\[\d{1,2}:\d{2}(?::\d{2})?\]/.test(line));
      const runs = lines.map((line, index) => new TextRun({ text: line, break: index === 0 ? undefined : 1 }));
      children.push(
        new Paragraph({
          spacing: { line: 360, after: isTimestamped ? 60 : 200 },
          indent: !isTimestamped ? { firstLine: halfPoints * 20 } : undefined,
          children: runs,
        }),
      );
    }
  }

  const doc = new Document({
    creator: '视频文稿助手',
    title: docTitle,
    styles: { default: { document: { run: { font: BODY_FONT, size: halfPoints } } } },
    sections: [
      {
        properties: { page: { margin: { top: 1440, right: 1418, bottom: 1440, left: 1418 } } },
        footers: {
          default: new Footer({
            children: [
              new Paragraph({
                alignment: AlignmentType.CENTER,
                children: [new TextRun({ children: ['第 ', PageNumber.CURRENT, ' 页'], size: 18, color: '808080', font: BODY_FONT })],
              }),
            ],
          }),
        },
        children,
      },
    ],
  });
  return { data: await Packer.toBuffer(doc), extension: 'docx', suggestedName };
}

module.exports = { FORMATS, renderExport, renderMergedExport, buildMeta, describeSource, renderMarkdown, renderText, renderDocx };
