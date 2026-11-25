'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..');

function listScripts(dir) {
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .flatMap((entry) => {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) return entry.name === 'node_modules' ? [] : listScripts(full);
      return entry.name.endsWith('.js') ? [full] : [];
    });
}

test('所有源码文件语法正确（含只能在 Electron 里运行的界面和主进程代码）', () => {
  const files = ['electron', 'renderer', 'scripts'].flatMap((dir) => listScripts(path.join(ROOT, dir)));
  assert.ok(files.length >= 18, `应检查到全部源码文件，实际 ${files.length} 个`);
  for (const file of files) {
    const source = fs.readFileSync(file, 'utf8').replace(/^#![^\n]*/, ''); // 去掉 shebang
    assert.doesNotThrow(() => new vm.Script(source, { filename: file }), `语法错误：${file}`);
  }
});

test('界面安全：内容安全策略禁止内联脚本，页面里没有内联事件和外部脚本', () => {
  const html = fs.readFileSync(path.join(ROOT, 'renderer', 'index.html'), 'utf8');
  const csp = html.match(/Content-Security-Policy" content="([^"]+)"/);
  assert.ok(csp, '应声明内容安全策略');
  assert.match(csp[1], /default-src 'self'/);
  assert.match(csp[1], /script-src 'self'/);
  assert.match(csp[1], /connect-src 'none'/);
  assert.doesNotMatch(html, /\son[a-z]+\s*=/i, '不允许内联事件处理函数');
  for (const [, attrs] of html.matchAll(/<script([^>]*)>/g)) assert.match(attrs, /\ssrc="/, '脚本只能来自本地文件');

  const preload = fs.readFileSync(path.join(ROOT, 'electron', 'preload.js'), 'utf8');
  const main = fs.readFileSync(path.join(ROOT, 'electron', 'main.js'), 'utf8');
  assert.match(main, /contextIsolation:\s*true/);
  assert.match(main, /nodeIntegration:\s*false/);
  assert.match(main, /sandbox:\s*true/);
  assert.match(main, /setWindowOpenHandler/);
  assert.match(main, /will-navigate/);
});

test('打包配置：不包含构建目录和源码仓库，附带双平台识别程序、解码程序与图标资源', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  const { build } = pkg;
  assert.deepEqual(build.files.filter((item) => typeof item === 'string'), ['electron/**', 'renderer/**', 'package.json']);
  const macRes = build.mac && Array.isArray(build.mac.extraResources) ? build.mac.extraResources : build.extraResources || [];
  const winRes = build.win && Array.isArray(build.win.extraResources) ? build.win.extraResources : [];
  assert.ok(macRes.some((item) => item.to === 'whisper/whisper-cli'), 'macOS 应附带 whisper-cli');
  assert.ok(macRes.some((item) => item.to === 'bin/ffmpeg'), 'macOS 应附带 ffmpeg');
  assert.ok(winRes.some((item) => item.to === 'whisper'), 'Windows 应附带 whisper 目录（含 DLL）');
  assert.ok(winRes.some((item) => item.to === 'bin/ffmpeg.exe'), 'Windows 应附带 ffmpeg.exe');
  assert.ok(fs.existsSync(path.join(ROOT, 'build', 'icon.png')), '应用图标 icon.png 应存在');
  assert.ok(fs.existsSync(path.join(ROOT, 'build', 'icon.ico')), 'Windows 图标 icon.ico 应存在');
  assert.ok(fs.existsSync(path.join(ROOT, 'build', 'icon.icns')), 'macOS 图标 icon.icns 应存在');
  assert.ok(fs.existsSync(path.join(ROOT, 'build', 'utf8.manifest')), 'Windows UTF-8 清单应存在');
});

test('打包后的目录结构：识别程序和解码程序能被正确找到', (t) => {
  const appBundle = ['release', 'dist']
    .map((dir) => path.join(ROOT, dir, 'mac-arm64', `${JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).build.productName}.app`))
    .find((candidate) => fs.existsSync(candidate));
  if (!appBundle) {
    t.skip('没有打包产物。执行 npm run pack 之后可以验证这一项');
    return;
  }
  const resources = path.join(appBundle, 'Contents', 'Resources');
  const previous = process.resourcesPath;
  process.resourcesPath = resources; // 模拟打包后的运行环境
  try {
    const store = require('../electron/lib/store');
    assert.equal(store.getWhisperPath(), path.join(resources, 'whisper', 'whisper-cli'));
    assert.equal(store.getFfmpegPath(), path.join(resources, 'bin', 'ffmpeg'));
  } finally {
    if (previous === undefined) delete process.resourcesPath;
    else process.resourcesPath = previous;
  }
});
