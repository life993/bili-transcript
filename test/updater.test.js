'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const updater = require('../electron/lib/updater');
const store = require('../electron/lib/store');
const { createTransportLayer, FetchError } = require('../electron/lib/safeFetch');
const { createFakeTransport } = require('./helpers/fakeTransport');

test('updater 工具函数：Token 脱敏与 SHA256SUMS 解析', () => {
  assert.equal(updater.maskToken(''), '');
  assert.equal(updater.maskToken('short'), '****');
  assert.equal(updater.maskToken('ghp_1234567890abcdef'), 'ghp_****cdef');
  assert.equal(updater.maskToken('github_pat_11ABCDEFGH0123456789'), 'github_pat_****6789');

  const sha1 = 'a'.repeat(64);
  const sha2 = 'B'.repeat(64);
  const parsed = updater.parseSha256Sums(`
    ${sha1}  视频文稿助手-2.4.0-arm64.dmg
    ${sha2} *dist/视频文稿助手-Setup-2.4.0.exe
    invalid line
  `);
  assert.equal(parsed.get('视频文稿助手-2.4.0-arm64.dmg'), sha1);
  assert.equal(parsed.get('视频文稿助手-Setup-2.4.0.exe'), sha2.toLowerCase());
});

test('updater 资产筛选：按 macOS / Windows NSIS / Windows Portable 精确匹配并过滤 blockmap', () => {
  const assets = [
    { id: 1, name: '视频文稿助手-2.4.0-arm64.dmg.blockmap', size: 1000, url: 'https://api.github.com/assets/1', browser_download_url: 'https://github.com/1' },
    { id: 2, name: '视频文稿助手-2.4.0-arm64.dmg', size: 80000000, url: 'https://api.github.com/assets/2', browser_download_url: 'https://github.com/2' },
    { id: 3, name: '视频文稿助手-Setup-2.4.0.exe', size: 90000000, url: 'https://api.github.com/assets/3', browser_download_url: 'https://github.com/3' },
    { id: 4, name: '视频文稿助手-2.4.0-win.zip', size: 95000000, url: 'https://api.github.com/assets/4', browser_download_url: 'https://github.com/4' },
    { id: 5, name: 'SHA256SUMS.txt', size: 256, url: 'https://api.github.com/assets/5', browser_download_url: 'https://github.com/5' },
  ];

  const macSel = updater.selectReleaseAsset(assets, { platform: 'darwin', arch: 'arm64' });
  assert.equal(macSel.asset.name, '视频文稿助手-2.4.0-arm64.dmg');
  assert.equal(macSel.checksumAsset.name, 'SHA256SUMS.txt');

  const nsisSel = updater.selectReleaseAsset(assets, { platform: 'win32', arch: 'x64', installMode: 'win-nsis' });
  assert.equal(nsisSel.asset.name, '视频文稿助手-Setup-2.4.0.exe');

  const portableSel = updater.selectReleaseAsset(assets, { platform: 'win32', arch: 'x64', installMode: 'win-portable' });
  assert.equal(portableSel.asset.name, '视频文稿助手-2.4.0-win.zip');
});

test('updater 运行形态探测：开发态、macOS 卷限制、Windows NSIS 与便携版区分', () => {
  const devMode = updater.detectInstallMode({ isPackaged: false });
  assert.equal(devMode.mode, 'dev');
  assert.equal(devMode.canAutoInstall, false);

  const dmgVol = updater.detectInstallMode({
    platform: 'darwin',
    isPackaged: true,
    execPath: '/Volumes/视频文稿助手 2.3.0/视频文稿助手.app/Contents/MacOS/视频文稿助手',
    fsImpl: { accessSync: () => {} },
  });
  assert.equal(dmgVol.mode, 'mac-dmg');
  assert.equal(dmgVol.canAutoInstall, false);

  const macWritable = updater.detectInstallMode({
    platform: 'darwin',
    isPackaged: true,
    execPath: '/Applications/视频文稿助手.app/Contents/MacOS/视频文稿助手',
    fsImpl: { accessSync: () => {} },
  });
  assert.equal(macWritable.mode, 'mac-dmg');
  assert.equal(macWritable.canAutoInstall, true);
  assert.equal(macWritable.appBundlePath, '/Applications/视频文稿助手.app');

  const winNsis = updater.detectInstallMode({
    platform: 'win32',
    isPackaged: true,
    execPath: 'C:\\Users\\demo\\AppData\\Local\\Programs\\bili-transcript\\视频文稿助手.exe',
    fsImpl: {
      readdirSync: () => ['视频文稿助手.exe', 'Uninstall 视频文稿助手.exe'],
      accessSync: () => {},
    },
  });
  assert.equal(winNsis.mode, 'win-nsis');
  assert.equal(winNsis.canAutoInstall, true);

  const winPortable = updater.detectInstallMode({
    platform: 'win32',
    isPackaged: true,
    execPath: 'D:\\Tools\\bili-transcript\\视频文稿助手.exe',
    fsImpl: {
      readdirSync: () => ['视频文稿助手.exe', 'resources'],
      accessSync: () => {},
    },
  });
  assert.equal(winPortable.mode, 'win-portable');
  assert.equal(winPortable.canAutoInstall, true);
});

test('updater checkForUpdates：私有仓 Token 请求头与 404/401/403 错误精准分类', async () => {
  let capturedHeaders = null;
  const okRes = await updater.checkForUpdates({
    currentVersion: '2.3.0',
    token: 'ghp_testtoken1234',
    platform: 'darwin',
    arch: 'arm64',
    fetchImpl: async (_url, opts) => {
      capturedHeaders = opts.headers;
      return {
        ok: true,
        status: 200,
        json: () => ({
          tag_name: 'v2.4.0',
          name: 'Release v2.4.0',
          html_url: 'https://github.com/life993/bili-transcript/releases/tag/v2.4.0',
          body: '- 新增应用内一键更新',
          published_at: '2026-11-26T10:00:00Z',
          assets: [
            { id: 10, name: '视频文稿助手-2.4.0-arm64.dmg', size: 1024, url: 'https://api.github.com/repos/life993/bili-transcript/releases/assets/10' },
          ],
        }),
      };
    },
  });
  assert.equal(capturedHeaders.Authorization, 'Bearer ghp_testtoken1234');
  assert.equal(okRes.ok, true);
  assert.equal(okRes.hasUpdate, true);
  assert.equal(okRes.latestVersion, '2.4.0');
  assert.equal(okRes.asset.id, 10);

  const private404 = await updater.checkForUpdates({
    currentVersion: '2.3.0',
    token: '',
    fetchImpl: async () => ({ ok: false, status: 404, headers: {} }),
  });
  assert.equal(private404.ok, false);
  assert.equal(private404.errorCode, 'PRIVATE_OR_NOT_FOUND');

  const badAuth401 = await updater.checkForUpdates({
    currentVersion: '2.3.0',
    token: 'bad',
    fetchImpl: async () => ({ ok: false, status: 401, headers: {} }),
  });
  assert.equal(badAuth401.errorCode, 'AUTH_FAILED');

  const rateLimited403 = await updater.checkForUpdates({
    currentVersion: '2.3.0',
    fetchImpl: async () => ({ ok: false, status: 403, headers: { 'x-ratelimit-remaining': '0' } }),
  });
  assert.equal(rateLimited403.errorCode, 'RATE_LIMITED');
});

test('updater downloadUpdate：私有仓 Asset API 302 跳转去 Auth 断点续传、SHA-256 校验与本地复用', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bili-upd-dl-'));
  try {
    const payload = Buffer.from('installer-binary-content-2.4.0');
    const sha256 = crypto.createHash('sha256').update(payload).digest('hex');
    const assetName = '视频文稿助手-2.4.0-arm64.dmg';
    const checksumText = `${sha256}  ${assetName}\n`;

    const partPath = path.join(dir, `${assetName}.part`);
    fs.writeFileSync(partPath, payload.subarray(0, 10));

    const transport = createFakeTransport((url) => {
      if (url === 'https://api.github.com/repos/life993/bili-transcript/releases/assets/901') {
        return { status: 302, headers: { location: 'https://objects.githubusercontent.com/cdn/sums.txt' } };
      }
      if (url === 'https://objects.githubusercontent.com/cdn/sums.txt') {
        return { status: 200, body: checksumText };
      }
      if (url === 'https://api.github.com/repos/life993/bili-transcript/releases/assets/902') {
        return { status: 302, headers: { location: 'https://objects.githubusercontent.com/cdn/app.dmg' } };
      }
      if (url === 'https://objects.githubusercontent.com/cdn/app.dmg') {
        return {
          status: 206,
          headers: {
            'content-length': String(payload.length - 10),
            'content-range': `bytes 10-${payload.length - 1}/${payload.length}`,
          },
          body: [payload.subarray(10)],
        };
      }
      return { status: 404, body: '' };
    });
    const layer = createTransportLayer(transport);

    const progressEvents = [];
    const res = await updater.downloadUpdate({
      asset: {
        id: 902,
        name: assetName,
        size: payload.length,
        apiUrl: 'https://api.github.com/repos/life993/bili-transcript/releases/assets/902',
      },
      checksumAsset: {
        id: 901,
        name: 'SHA256SUMS.txt',
        size: checksumText.length,
        apiUrl: 'https://api.github.com/repos/life993/bili-transcript/releases/assets/901',
      },
      destDir: dir,
      token: 'ghp_secret_123',
      fetchImpl: layer.safeFetch,
      downloadImpl: layer.safeDownload,
      onProgress: (p) => progressEvents.push(p),
    });

    assert.equal(res.verified, true);
    assert.equal(res.reused, false);
    assert.equal(res.sha256, sha256);
    assert.equal(fs.readFileSync(res.filePath).equals(payload), true);
    assert.ok(progressEvents.some((p) => p.phase === 'downloading'));
    assert.ok(progressEvents.some((p) => p.phase === 'verifying'));

    // 确认跨源重定向后不向 CDN 发送 Authorization
    const cdnCall = transport.calls.find((c) => c.url.includes('objects.githubusercontent.com/cdn/app.dmg'));
    assert.equal(cdnCall.headers.authorization, undefined);
    assert.equal(cdnCall.headers.range, 'bytes=10-');

    // 二次调用应直接校验并复用本地缓存
    const callsBefore = transport.calls.length;
    const reusedRes = await updater.downloadUpdate({
      asset: {
        id: 902,
        name: assetName,
        size: payload.length,
        apiUrl: 'https://api.github.com/repos/life993/bili-transcript/releases/assets/902',
      },
      checksumAsset: {
        id: 901,
        name: 'SHA256SUMS.txt',
        size: checksumText.length,
        apiUrl: 'https://api.github.com/repos/life993/bili-transcript/releases/assets/901',
      },
      destDir: dir,
      token: 'ghp_secret_123',
      fetchImpl: layer.safeFetch,
      downloadImpl: layer.safeDownload,
    });
    assert.equal(reusedRes.reused, true);
    assert.equal(reusedRes.verified, true);
    // 仅重新请求校验和（API + 302 CDN 共 2 次请求），未再次下载安装包
    assert.equal(transport.calls.length, callsBefore + 2);
    assert.equal(transport.calls.slice(callsBefore).some((c) => c.url.includes('app.dmg')), false);

    // 篡改安装包文件后应触发重新下载或校验报错
    fs.writeFileSync(res.filePath, Buffer.from('corrupted-data-of-same-len!!'.slice(0, payload.length)));
    const badHashRes = updater.downloadUpdate({
      asset: { name: assetName, size: 5, apiUrl: 'https://api.github.com/bad' },
      checksumAsset: { name: 'SHA256SUMS.txt', apiUrl: 'https://api.github.com/sums' },
      destDir: dir,
      fetchImpl: async () => ({ ok: true, status: 200, text: () => `${'f'.repeat(64)}  ${assetName}` }),
      downloadImpl: async (_url, target) => {
        fs.writeFileSync(target, '12345');
        return { filePath: target, received: 5, total: 5 };
      },
    });
    await assert.rejects(badHashRes, /SHA-256 校验未通过/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('updater 脚本生成与拉起：macOS 与 Windows 使用环境变量隔离中文路径且具备防呆机制', () => {
  const macScript = updater.buildMacUpdateScript();
  assert.match(macScript, /hdiutil attach/);
  assert.match(macScript, /ditto "\$SRC_APP" "\$STAGE"/);
  assert.match(macScript, /xattr -dr com\.apple\.quarantine/);
  assert.match(macScript, /mv "\$BACKUP" "\$UPD_APP"/);

  const nsisScript = updater.buildWinNsisUpdateScript();
  assert.match(nsisScript, /\/S \/D=\$\(\$env:UPD_DIR\)/);

  const portableScript = updater.buildWinPortableUpdateScript();
  assert.match(portableScript, /Expand-Archive/);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bili-upd-spawn-'));
  try {
    const pkgPath = path.join(dir, '视频文稿助手-2.4.0-arm64.dmg');
    fs.writeFileSync(pkgPath, 'dummy');
    const spawned = [];
    const out = updater.spawnUpdateInstaller({
      installerPath: pkgPath,
      installInfo: { mode: 'mac-dmg', canAutoInstall: true, appBundlePath: '/Applications/视频文稿助手.app' },
      currentPid: 99999,
      tmpDir: dir,
      spawnImpl: (cmd, args, opts) => {
        spawned.push({ cmd, args, opts });
        return { unref() {} };
      },
    });
    assert.equal(out.ok, true);
    assert.equal(spawned.length, 1);
    assert.equal(spawned[0].cmd, '/bin/sh');
    assert.equal(spawned[0].opts.detached, true);
    assert.equal(spawned[0].opts.env.UPD_PID, '99999');
    assert.equal(spawned[0].opts.env.UPD_DMG, path.resolve(pkgPath));
    assert.equal(spawned[0].opts.env.UPD_APP, '/Applications/视频文稿助手.app');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('updater cleanupOldUpdates：自动清理旧版本安装包并保留新版包', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bili-upd-clean-'));
  try {
    fs.writeFileSync(path.join(dir, '视频文稿助手-2.2.0-arm64.dmg'), 'old');
    fs.writeFileSync(path.join(dir, '视频文稿助手-2.3.0-arm64.dmg'), 'current');
    fs.writeFileSync(path.join(dir, '视频文稿助手-2.4.0-arm64.dmg'), 'newer');
    const res = updater.cleanupOldUpdates(dir, '2.3.0');
    assert.equal(res.removed, 2);
    assert.deepEqual(fs.readdirSync(dir), ['视频文稿助手-2.4.0-arm64.dmg']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('updater 默认公开分发源：旧配置无感迁移且旧 Token 自动回退匿名请求', async () => {
  assert.equal(updater.DEFAULT_REPO, 'life993/bili-transcript-releases');
  assert.equal(store.DEFAULT_UPDATE_SETTINGS.repo, 'life993/bili-transcript-releases');

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bili-upd-migrate-'));
  try {
    const settingsPath = store.getPaths(dir).settings;
    fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
    fs.writeFileSync(settingsPath, JSON.stringify({ update: { repo: 'life993/bili-transcript', githubTokenMasked: 'gith****1234' } }));
    const loaded = store.loadSettings(dir);
    assert.equal(loaded.update.repo, 'life993/bili-transcript-releases');

    let checkCalls = 0;
    const checkRes = await updater.checkForUpdates({
      currentVersion: '2.4.0',
      token: 'ghp_old_private_token',
      platform: 'darwin',
      arch: 'arm64',
      fetchImpl: async (_url, opts) => {
        checkCalls += 1;
        if (opts.headers.Authorization) return { ok: false, status: 403, headers: {} };
        return {
          ok: true,
          status: 200,
          json: () => ({
            tag_name: 'v2.4.1',
            html_url: 'https://github.com/life993/bili-transcript-releases/releases/tag/v2.4.1',
            assets: [
              {
                id: 88,
                name: '视频文稿助手-2.4.1-arm64.dmg',
                size: 4,
                url: 'https://api.github.com/repos/life993/bili-transcript-releases/releases/assets/88',
                browser_download_url: 'https://github.com/life993/bili-transcript-releases/releases/download/v2.4.1/app.dmg',
              },
            ],
          }),
        };
      },
    });
    assert.equal(checkCalls, 2);
    assert.equal(checkRes.ok, true);
    assert.equal(checkRes.hasUpdate, true);
    assert.equal(checkRes.latestVersion, '2.4.1');

    let dlCalls = 0;
    const dlRes = await updater.downloadUpdate({
      asset: checkRes.asset,
      destDir: dir,
      token: 'ghp_old_private_token',
      downloadImpl: async (_url, target, opts) => {
        dlCalls += 1;
        if (opts.headers && opts.headers.Authorization) {
          throw new FetchError('forbidden', { code: 'HTTP_ERROR', status: 403 });
        }
        fs.writeFileSync(target, 'abcd');
        return { filePath: target, received: 4, total: 4 };
      },
    });
    assert.equal(dlCalls, 2);
    assert.equal(dlRes.size, 4);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
