'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { Readable } = require('node:stream');

const MEDIA_SCHEME = 'bili-media';

const MIME_MAP = Object.freeze({
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.aac': 'audio/aac',
  '.wav': 'audio/wav',
  '.flac': 'audio/flac',
  '.ogg': 'audio/ogg',
  '.mp4': 'video/mp4',
  '.mov': 'video/quicktime',
  '.mkv': 'video/x-matroska',
  '.webm': 'video/webm',
  '.flv': 'video/x-flv',
});

/** 必须在 app.whenReady() 之前注册，允许 HTMLAudioElement 使用 Range 流式播放。 */
function registerMediaScheme(protocol, appRef) {
  if (!protocol || typeof protocol.registerSchemesAsPrivileged !== 'function') return;
  if (appRef && typeof appRef.isReady === 'function' && appRef.isReady()) return;
  protocol.registerSchemesAsPrivileged([
    {
      scheme: MEDIA_SCHEME,
      privileges: {
        standard: true,
        secure: true,
        supportFetchAPI: true,
        stream: true,
      },
    },
  ]);
}

/**
 * 受控的本地音视频流协议服务：
 * 仅允许播放明确注册过的本地文件 token，完整支持 HTTP Range 秒级拖拽定位，
 * 渲染进程永远无法构造路径读取磁盘其他文件。
 */
function createMediaServer() {
  const tokenToPath = new Map();
  const pathToToken = new Map();

  function registerFile(filePath) {
    if (typeof filePath !== 'string' || !path.isAbsolute(filePath) || !fs.existsSync(filePath)) return '';
    if (pathToToken.has(filePath)) return `${MEDIA_SCHEME}://play/${pathToToken.get(filePath)}`;
    const token = crypto.randomBytes(16).toString('hex');
    tokenToPath.set(token, filePath);
    pathToToken.set(filePath, token);
    return `${MEDIA_SCHEME}://play/${token}`;
  }

  function installProtocol(protocol) {
    if (!protocol || typeof protocol.handle !== 'function') return;
    protocol.handle(MEDIA_SCHEME, async (request) => {
      try {
        const url = new URL(request.url);
        if (url.hostname !== 'play') return new Response('Forbidden', { status: 403 });
        const token = url.pathname.replace(/^\/+/, '');
        const filePath = tokenToPath.get(token);
        if (!filePath || !fs.existsSync(filePath)) return new Response('Not Found', { status: 404 });

        const stat = fs.statSync(filePath);
        const total = stat.size;
        const mime = MIME_MAP[path.extname(filePath).toLowerCase()] || 'application/octet-stream';
        const rangeHeader = request.headers.get('range');

        if (rangeHeader) {
          const match = rangeHeader.match(/bytes=(\d*)-(\d*)/);
          if (!match) return new Response('Invalid Range', { status: 416 });
          const start = match[1] ? Number(match[1]) : 0;
          const end = match[2] ? Math.min(total - 1, Number(match[2])) : total - 1;
          if (start >= total || start > end) {
            return new Response('Range Not Satisfiable', {
              status: 416,
              headers: { 'Content-Range': `bytes */${total}` },
            });
          }
          const chunkSize = end - start + 1;
          const stream = fs.createReadStream(filePath, { start, end });
          return new Response(Readable.toWeb(stream), {
            status: 206,
            headers: {
              'Content-Type': mime,
              'Accept-Ranges': 'bytes',
              'Content-Length': String(chunkSize),
              'Content-Range': `bytes ${start}-${end}/${total}`,
            },
          });
        }

        const stream = fs.createReadStream(filePath);
        return new Response(Readable.toWeb(stream), {
          status: 200,
          headers: {
            'Content-Type': mime,
            'Accept-Ranges': 'bytes',
            'Content-Length': String(total),
          },
        });
      } catch {
        return new Response('Internal Error', { status: 500 });
      }
    });
  }

  function clear() {
    tokenToPath.clear();
    pathToToken.clear();
  }

  return { registerFile, installProtocol, clear };
}

module.exports = {
  MEDIA_SCHEME,
  registerMediaScheme,
  createMediaServer,
};
