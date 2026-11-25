'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const audioDownload = require('../electron/lib/audioDownload');

test('getAudioDownloadCapability：准确识别 B 站、抖音、小红书视频、本地与纯图文', () => {
  const bili = audioDownload.getAudioDownloadCapability({
    platform: 'bilibili',
    source: 'subtitle',
    video: { bvid: 'BV1WU411U7Yb', aid: 123, pages: [{ page: 1, cid: 456 }] },
    page: { page: 1, cid: 456 },
  });
  assert.equal(bili.supported, true);
  assert.equal(bili.sourceType, 'bilibili');
  assert.equal(bili.canCopyM4a, true);

  const douyin = audioDownload.getAudioDownloadCapability({
    platform: 'douyin',
    source: 'douyin',
    pageUrl: 'https://www.douyin.com/video/7400000000000000001',
  });
  assert.equal(douyin.supported, true);
  assert.equal(douyin.sourceType, 'douyin');

  const xhsVideo = audioDownload.getAudioDownloadCapability({
    platform: 'xiaohongshu',
    source: 'xiaohongshu',
    pageUrl: 'https://www.xiaohongshu.com/explore/abc123',
  });
  assert.equal(xhsVideo.supported, true);
  assert.equal(xhsVideo.sourceType, 'xiaohongshu');

  const xhsNote = audioDownload.getAudioDownloadCapability({
    platform: 'xiaohongshu',
    source: 'xhs-note',
    pageUrl: 'https://www.xiaohongshu.com/explore/abc123',
  });
  assert.equal(xhsNote.supported, false);

  const local = audioDownload.getAudioDownloadCapability({
    source: 'local',
    localPath: '/tmp/sample.mp4',
  });
  assert.equal(local.supported, true);
  assert.equal(local.sourceType, 'local');
});

test('pickDownloadStreams：B 站下载音轨优先高码率常规 DASH，单流兜底在最后', () => {
  const ordered = audioDownload.pickDownloadStreams([
    { bandwidth: 64000, quality: '64K', urls: ['https://a/64'] },
    { bandwidth: 999000, quality: '单流媒体', urls: ['https://a/durl'] },
    { bandwidth: 192000, quality: '192K', urls: ['https://a/192'] },
    { bandwidth: 500000, quality: 'Hi-Res 无损', urls: ['https://a/hires'] },
    { bandwidth: 132000, quality: '132K', urls: ['https://a/132'] },
  ]);
  assert.deepEqual(
    ordered.map((s) => s.quality),
    ['192K', '132K', '64K', 'Hi-Res 无损', '单流媒体'],
  );
});

test('buildAudioFilename：正确拼接多 P 标题与时间切片区间并过滤非法字符', () => {
  const name1 = audioDownload.buildAudioFilename(
    {
      video: { title: '课程: 第一讲/总览', pages: [{ page: 1, part: '导言' }, { page: 2, part: '实战' }] },
      page: { page: 2, part: '实战' },
    },
    { startSec: 80, endSec: 225 },
  );
  assert.equal(name1, '课程 第一讲 总览（实战） (01m20s-03m45s)');

  const name2 = audioDownload.buildAudioFilename({
    source: 'local',
    localPath: '/tmp/CON.mp4',
  });
  assert.equal(name2, 'CON_');

  const previewName = audioDownload.buildAudioFilename(
    { video: { title: '充电专属节目', pages: [{ page: 1, part: 'P1' }] }, page: { page: 1, part: 'P1' } },
    { previewDurationSec: 300 },
  );
  assert.equal(previewName, '充电专属节目（试看前5分钟）');
});

test('downloadResultAudio：B 站 M4A 走高音质优先 + preferCopy，且结束自动清理临时文件', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bili-audiodl-'));
  const tmpDir = path.join(dir, 'tmp');
  const outPath = path.join(dir, 'out.m4a');
  const progressLog = [];
  let pickedUrls = null;
  let passedPreferCopy = null;

  try {
    const res = await audioDownload.downloadResultAudio({
      result: {
        platform: 'bilibili',
        source: 'subtitle',
        video: { bvid: 'BV1WU411U7Yb', aid: 1, title: '测试视频', pages: [{ page: 1, cid: 100 }] },
        page: { page: 1, cid: 100 },
      },
      format: 'm4a',
      outputPath: outPath,
      client: {},
      paths: { tmpDir },
      ffmpegPath: '/fake/ffmpeg',
      onProgress: (p) => progressLog.push(p),
      deps: {
        video: {
          listAudioStreams: async () => [
            { bandwidth: 64000, quality: '64K', urls: ['https://cdn/64'] },
            { bandwidth: 192000, quality: '192K', urls: ['https://cdn/192'] },
          ],
          downloadAudio: async (_client, streams, target, { onProgress }) => {
            pickedUrls = streams.map((s) => s.quality);
            fs.writeFileSync(target, 'fake-m4s');
            onProgress?.({ received: 50, total: 100, bytesPerSec: 1000 });
            onProgress?.({ received: 100, total: 100, bytesPerSec: 1000 });
          },
        },
        mediaTools: {
          extractAudioFile: async ({ inputPath, outputPath, preferCopy, onProgress }) => {
            assert.equal(fs.existsSync(inputPath), true, '转码时临时音轨应存在');
            passedPreferCopy = preferCopy;
            onProgress?.({ percent: 50 });
            fs.writeFileSync(outputPath, 'fake-m4a');
            onProgress?.({ percent: 100 });
            return { outputPath, durationSec: 120 };
          },
        },
      },
    });

    assert.equal(res.outputPath, outPath);
    assert.equal(res.format, 'm4a');
    assert.deepEqual(pickedUrls, ['192K', '64K']);
    assert.equal(passedPreferCopy, true, 'B 站 M4A 完整导出应启用 preferCopy 无损封装');
    assert.equal(fs.existsSync(outPath), true);
    assert.deepEqual(fs.readdirSync(tmpDir), [], '结束后必须清理 tmpDir 临时媒体文件');
    assert.ok(progressLog.some((p) => p.phase === 'resolve'));
    assert.ok(progressLog.some((p) => p.phase === 'download'));
    assert.ok(progressLog.some((p) => p.phase === 'convert'));
    assert.equal(progressLog[progressLog.length - 1].percent, 100);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('downloadResultAudio：抖音、小红书视频与本地文件均正常提取，纯图文拒绝', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bili-audiodl-all-'));
  const tmpDir = path.join(dir, 'tmp');
  const localSrc = path.join(dir, 'local.mp4');
  fs.writeFileSync(localSrc, 'fake-local');

  const fakeExtract = async ({ outputPath, onProgress }) => {
    fs.writeFileSync(outputPath, 'fake-mp3');
    onProgress?.({ percent: 100 });
    return { outputPath, durationSec: 60 };
  };

  try {
    // 1. 抖音
    const dyOut = path.join(dir, 'dy.mp3');
    await audioDownload.downloadResultAudio({
      result: { platform: 'douyin', source: 'douyin', pageUrl: 'https://www.douyin.com/video/1' },
      format: 'mp3',
      outputPath: dyOut,
      paths: { tmpDir },
      ffmpegPath: '/fake/ffmpeg',
      deps: {
        douyin: {
          fetchDouyinVideo: async () => ({ videoUrls: ['https://cdn/dy.mp4'] }),
          downloadDouyinMedia: async (_urls, target) => fs.writeFileSync(target, 'dy-video'),
        },
        mediaTools: { extractAudioFile: fakeExtract },
      },
    });
    assert.equal(fs.existsSync(dyOut), true);

    // 2. 小红书视频
    const xhsOut = path.join(dir, 'xhs.mp3');
    await audioDownload.downloadResultAudio({
      result: { platform: 'xiaohongshu', source: 'xiaohongshu', pageUrl: 'https://www.xiaohongshu.com/explore/2' },
      format: 'mp3',
      outputPath: xhsOut,
      paths: { tmpDir },
      ffmpegPath: '/fake/ffmpeg',
      deps: {
        xiaohongshu: {
          fetchXhsNote: async () => ({ isVideo: true, videoUrls: ['https://cdn/xhs.mp4'] }),
          downloadXhsMedia: async (_urls, target) => fs.writeFileSync(target, 'xhs-video'),
        },
        mediaTools: { extractAudioFile: fakeExtract },
      },
    });
    assert.equal(fs.existsSync(xhsOut), true);

    // 3. 本地文件
    const locOut = path.join(dir, 'loc.mp3');
    await audioDownload.downloadResultAudio({
      result: { source: 'local', localPath: localSrc },
      format: 'mp3',
      outputPath: locOut,
      paths: { tmpDir },
      ffmpegPath: '/fake/ffmpeg',
      deps: { mediaTools: { extractAudioFile: fakeExtract } },
    });
    assert.equal(fs.existsSync(locOut), true);

    // 4. 小红书纯图文应抛出 NO_AUDIO
    await assert.rejects(
      () =>
        audioDownload.downloadResultAudio({
          result: { platform: 'xiaohongshu', source: 'xhs-note', pageUrl: 'https://www.xiaohongshu.com/explore/3' },
          format: 'mp3',
          outputPath: path.join(dir, 'note.mp3'),
          paths: { tmpDir },
          ffmpegPath: '/fake/ffmpeg',
        }),
      /不包含音频轨/,
    );
    assert.deepEqual(fs.readdirSync(tmpDir), []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('downloadResultAudio：充电试看流默认拦截，支持切片越界校验、二次确认下载与预检流复用', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bili-audiodl-preview-'));
  const tmpDir = path.join(dir, 'tmp');
  const chargeResult = {
    platform: 'bilibili',
    source: 'subtitle',
    video: {
      bvid: 'BV1PCyZzNEbf',
      aid: 1,
      title: '充电视频',
      duration: 1575,
      pages: [{ page: 1, cid: 100, duration: 1575 }],
      access: { isUpowerExclusive: true, isUpowerPlay: false, requiresCharge: true, isRestricted: true },
    },
    page: { page: 1, cid: 100, duration: 1575 },
  };
  const cap = audioDownload.getAudioDownloadCapability(chargeResult);
  assert.equal(cap.isUpowerExclusive, true);
  assert.equal(cap.requiresCharge, true);

  const previewStreams = [{ bandwidth: 11416470, quality: '单流媒体', urls: ['https://cdn/preview.mp4'], isDurl: true }];
  const previewMeta = {
    isPreview: true,
    reason: 'charge_required',
    streamDurationSec: 300,
    expectedDurationSec: 1575,
    isUpowerExclusive: true,
  };

  let inspectCount = 0;
  let downloadCount = 0;
  const videoDeps = {
    inspectAudioStreams: async () => {
      inspectCount += 1;
      return { streams: previewStreams, meta: previewMeta };
    },
    downloadAudio: async (_client, _streams, target) => {
      downloadCount += 1;
      fs.writeFileSync(target, 'preview-mp4');
    },
  };
  const mediaToolsDeps = {
    extractAudioFile: async ({ outputPath }) => {
      fs.writeFileSync(outputPath, 'preview-mp3');
      return { outputPath, durationSec: 300 };
    },
  };

  try {
    // 1. 默认 allowPreview=false：抛出 PREVIEW_AUDIO_ONLY 且不触发下载
    const err1 = await audioDownload
      .downloadResultAudio({
        result: chargeResult,
        format: 'mp3',
        outputPath: path.join(dir, 'blocked.mp3'),
        client: {},
        paths: { tmpDir },
        ffmpegPath: '/fake/ffmpeg',
        deps: { video: videoDeps, mediaTools: mediaToolsDeps },
      })
      .catch((e) => e);
    assert.equal(err1.code, 'PREVIEW_AUDIO_ONLY');
    assert.equal(err1.extra.previewInfo.streamDurationSec, 300);
    assert.equal(err1.extra.previewInfo.sliceOutOfRange, false);
    assert.equal(downloadCount, 0);

    // 2. 切片起始时间超出试看时长：即使 allowPreview=true 也拦截
    const err2 = await audioDownload
      .downloadResultAudio({
        result: chargeResult,
        format: 'mp3',
        startSec: 400,
        endSec: 500,
        allowPreview: true,
        outputPath: path.join(dir, 'slice.mp3'),
        client: {},
        paths: { tmpDir },
        ffmpegPath: '/fake/ffmpeg',
        deps: { video: videoDeps, mediaTools: mediaToolsDeps },
      })
      .catch((e) => e);
    assert.equal(err2.code, 'PREVIEW_AUDIO_ONLY');
    assert.equal(err2.extra.previewInfo.sliceOutOfRange, true);
    assert.equal(downloadCount, 0);

    // 3. 二次确认 allowPreview=true 并复用 prefetchedStreams：不重复 inspectAudioStreams
    const inspectBefore = inspectCount;
    const outPath = path.join(dir, 'ok-preview.mp3');
    const res = await audioDownload.downloadResultAudio({
      result: chargeResult,
      format: 'mp3',
      allowPreview: true,
      prefetchedStreams: previewStreams,
      prefetchedStreamMeta: previewMeta,
      outputPath: outPath,
      client: {},
      paths: { tmpDir },
      ffmpegPath: '/fake/ffmpeg',
      deps: { video: videoDeps, mediaTools: mediaToolsDeps },
    });
    assert.equal(inspectCount, inspectBefore, '传入 prefetchedStreams 时不应重复请求 playurl');
    assert.equal(downloadCount, 1);
    assert.equal(res.isPreview, true);
    assert.equal(res.streamDurationSec, 300);
    assert.equal(fs.existsSync(outPath), true);
    assert.deepEqual(fs.readdirSync(tmpDir), []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
