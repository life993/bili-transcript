'use strict';

// 基于应用品牌 Logo（纸与墨暖纸底 + 绯红小电视与文稿线条）生成全平台图标：
// - build/icon.png  (1024x1024)
// - build/icon.ico  (16/24/32/48/64/128/256 多尺寸 PNG-in-ICO)
// - build/icon.icns (macOS 16~1024 标准 ICNS 容器)
//
// 用法：npx electron scripts/generate-icons.js

const fs = require('node:fs');
const path = require('node:path');
const { app, BrowserWindow, nativeImage } = require('electron');

const OUT_DIR = path.join(__dirname, '..', 'build');
const SOURCE_SVG_PATH = path.join(OUT_DIR, 'icon.svg');

const FALLBACK_ICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024" viewBox="0 0 1024 1024">
  <defs>
    <path id="tile" d="M512 100c300 0 412 112 412 412S812 924 512 924 100 812 100 512 212 100 512 100Z"/>
  </defs>
  <use href="#tile" fill="#cf3a66"/>
  <g transform="translate(208 208) scale(25.3333)" fill="none" stroke="#fffdf8" stroke-width="1.45" stroke-linecap="round" stroke-linejoin="round">
    <path d="M5 8.5 3.4 5.6M13 8.5l1.6-2.9"/>
    <rect x="3" y="8.5" width="12" height="9" rx="3"/>
    <path d="M6.6 12.2v1.6M11.4 12.2v1.6"/>
    <path d="M18 9.5h3M17 12.5h3.6M18 15.5h3"/>
  </g>
</svg>`;

/** 将多张 PNG Buffer 封装为标准 Windows ICO（Vista+ 全透明 PNG-in-ICO 格式）。 */
function buildIcoBuffer(entries) {
  const count = entries.length;
  const headerSize = 6 + count * 16;
  const header = Buffer.alloc(headerSize);
  header.writeUInt16LE(0, 0); // reserved
  header.writeUInt16LE(1, 2); // type: 1 = icon
  header.writeUInt16LE(count, 4);

  let offset = headerSize;
  const chunks = [header];
  entries.forEach(({ size, buffer }, index) => {
    const pos = 6 + index * 16;
    header.writeUInt8(size >= 256 ? 0 : size, pos);
    header.writeUInt8(size >= 256 ? 0 : size, pos + 1);
    header.writeUInt8(0, pos + 2); // palette
    header.writeUInt8(0, pos + 3); // reserved
    header.writeUInt16LE(1, pos + 4); // planes
    header.writeUInt16LE(32, pos + 6); // bit count
    header.writeUInt32LE(buffer.length, pos + 8);
    header.writeUInt32LE(offset, pos + 12);
    offset += buffer.length;
    chunks.push(buffer);
  });
  return Buffer.concat(chunks);
}

/** 将多张 PNG Buffer 封装为标准 macOS ICNS 容器。 */
function buildIcnsBuffer(entries) {
  const chunks = [];
  let totalSize = 8;
  for (const { type, buffer } of entries) {
    const blockSize = 8 + buffer.length;
    const head = Buffer.alloc(8);
    head.write(type, 0, 4, 'ascii');
    head.writeUInt32BE(blockSize, 4);
    chunks.push(head, buffer);
    totalSize += blockSize;
  }
  const fileHead = Buffer.alloc(8);
  fileHead.write('icns', 0, 4, 'ascii');
  fileHead.writeUInt32BE(totalSize, 4);
  return Buffer.concat([fileHead, ...chunks]);
}

async function renderSvgToPng1024(svg) {
  const win = new BrowserWindow({
    width: 1024,
    height: 1024,
    show: false,
    webPreferences: {
      offscreen: true,
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  try {
    await win.loadURL('data:text/html;charset=utf-8,<!doctype html><meta charset="utf-8"><body style="margin:0"></body>');
    const dataUrl = await win.webContents.executeJavaScript(
      `new Promise((resolve, reject) => {
        const img = new Image();
        img.onload = () => {
          const canvas = document.createElement('canvas');
          canvas.width = 1024;
          canvas.height = 1024;
          const ctx = canvas.getContext('2d');
          ctx.drawImage(img, 0, 0, 1024, 1024);
          resolve(canvas.toDataURL('image/png'));
        };
        img.onerror = (e) => reject(new Error('SVG 渲染失败'));
        img.src = ${JSON.stringify(`data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`)};
      })`,
    );
    const base64 = String(dataUrl).replace(/^data:image\/png;base64,/, '');
    return Buffer.from(base64, 'base64');
  } finally {
    win.destroy();
  }
}

app.disableHardwareAcceleration();
if (app.dock) app.dock.hide();

app.whenReady().then(async () => {
  try {
    fs.mkdirSync(OUT_DIR, { recursive: true });
    const svgSource = fs.existsSync(SOURCE_SVG_PATH) ? fs.readFileSync(SOURCE_SVG_PATH, 'utf8') : FALLBACK_ICON_SVG;
    const png1024 = await renderSvgToPng1024(svgSource);
    const baseImage = nativeImage.createFromBuffer(png1024);
    const resizePng = (size) => (size === 1024 ? png1024 : baseImage.resize({ width: size, height: size, quality: 'best' }).toPNG());

    fs.writeFileSync(path.join(OUT_DIR, 'icon.png'), png1024);

    const icoSizes = [16, 24, 32, 48, 64, 128, 256];
    const icoBuf = buildIcoBuffer(icoSizes.map((size) => ({ size, buffer: resizePng(size) })));
    fs.writeFileSync(path.join(OUT_DIR, 'icon.ico'), icoBuf);

    const icnsSpecs = [
      { type: 'icp4', size: 16 },
      { type: 'icp5', size: 32 },
      { type: 'icp6', size: 64 },
      { type: 'ic07', size: 128 },
      { type: 'ic08', size: 256 },
      { type: 'ic09', size: 512 },
      { type: 'ic10', size: 1024 },
    ];
    const icnsBuf = buildIcnsBuffer(icnsSpecs.map(({ type, size }) => ({ type, buffer: resizePng(size) })));
    fs.writeFileSync(path.join(OUT_DIR, 'icon.icns'), icnsBuf);

    console.log('✔ 已生成应用图标：build/icon.png、build/icon.ico、build/icon.icns');
    app.exit(0);
  } catch (err) {
    console.error('✖ 图标生成失败：', err);
    app.exit(1);
  }
});
