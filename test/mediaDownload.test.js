'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const ffmpegPath = require('ffmpeg-static');

const video = require('../electron/lib/video');
const douyin = require('../electron/lib/providers/douyin');
const xiaohongshu = require('../electron/lib/providers/xiaohongshu');
const mediaTools = require('../electron/lib/mediaTools');
const mediaDownload = require('../electron/lib/mediaDownload');

function generateTestMediaFiles(dir) {
  const videoPath = path.join(dir, 'src-video.mp4');
  const audioPath = path.join(dir, 'src-audio.m4a');
  const vRes = spawnSync(
    ffmpegPath,
    ['-hide_banner', '-y', '-f', 'lavfi', '-i', 'color=c=blue:s=320x240:r=25:d=3', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', videoPath],
    { windowsHide: true },
  );
  assert.equal(vRes.status, 0, '应能生成测试视频轨');
  const aRes = spawnSync(
    ffmpegPath,
    ['-hide_banner', '-y', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=3', '-c:a', 'aac', '-b:a', '128k', audioPath],
    { windowsHide: true },
  );
  assert.equal(aRes.status, 0, '应能生成测试音频轨');
  return { videoPath, audioPath };
}

test('B 站 playurl 解析：映射无水印视频清晰度、编码族优先级与估算体积', () => {
  const playurl = {
    dash: {
      duration: 120,
      video: [
        { id: 80, bandwidth: 2000000, width: 1920, height: 1080, frameRate: '30/1', codecs: 'hev1.1.6.L120.90', codecid: 12, baseUrl: 'https://upos.bilivideo.com/1080-hevc.m4s' },
        { id: 80, bandwidth: 2600000, width: 1920, height: 1080, frameRate: '30/1', codecs: 'avc1.640028', codecid: 7, baseUrl: 'https://upos.bilivideo.com/1080-avc.m4s' },
        { id: 120, bandwidth: 8000000, width: 3840, height: 2160, frameRate: '60/1', codecs: 'avc1.640033', codecid: 7, baseUrl: 'https://upos.bilivideo.com/4k-avc.m4s' },
        { id: 64, bandwidth: 1000000, width: 1280, height: 720, frameRate: '30/1', codecs: 'av01.0.05M.08', codecid: 13, baseUrl: 'https://upos.bilivideo.com/720-av1.m4s' },
      ],
      audio: [
        { id: 30216, bandwidth: 64000, baseUrl: 'https://upos.bilivideo.com/a64.m4s' },
        { id: 30280, bandwidth: 192000, baseUrl: 'https://upos.bilivideo.com/a192.m4s' },
      ],
    },
  };
  const parsed = video.parsePlayurlResult(playurl, { duration: 120 }, 120);
  assert.equal(parsed.videoStreams.length, 4);
  assert.equal(parsed.videoStreams[0].quality, '4K 超清');
  assert.equal(parsed.videoStreams[0].fps, 60);
  assert.equal(parsed.videoStreams[0].codecLabel, 'H.264');
  assert.equal(parsed.videoStreams[0].watermarkFree, true);
  assert.ok(parsed.videoStreams[0].estimatedBytes > 100000000);
  // 同 1080P 下 H.264 应排在 H.265 前（优先通用兼容）
  assert.equal(parsed.videoStreams[1].quality, '1080P 高清');
  assert.equal(parsed.videoStreams[1].codec, 'avc');
  assert.equal(parsed.videoStreams[2].codec, 'hevc');
  assert.equal(parsed.videoStreams[3].codec, 'av1');
});

test('抖音与小红书 HTML 解析：输出降序多画质列表与无水印原图集合', () => {
  const dyHtml = `<script>window._ROUTER_DATA = ${JSON.stringify({
    loaderData: {
      p: {
        videoInfoRes: {
          item_list: [
            {
              aweme_id: '7350000000000000099',
              desc: '测试多码率无水印',
              duration: 30000,
              author: { nickname: '作者甲' },
              video: {
                bit_rate: [
                  { bit_rate: 800000, play_addr: { width: 720, height: 1280, url_list: ['https://v26.douyinvod.com/720/playwm/a.mp4'] } },
                  { bit_rate: 2200000, is_h265: 0, play_addr: { width: 1080, height: 1920, url_list: ['https://v26.douyinvod.com/1080/playwm/b.mp4'] } },
                ],
              },
            },
          ],
        },
      },
    },
  })};</script>`;
  const dyMeta = douyin.parseRouterDataFromHtml(dyHtml);
  assert.equal(dyMeta.videoQualities.length, 2);
  assert.equal(dyMeta.videoQualities[0].quality, '1080P 原画');
  assert.equal(dyMeta.videoQualities[0].urls[0], 'https://v26.douyinvod.com/1080/play/b.mp4');
  assert.equal(dyMeta.videoQualities[0].watermarkFree, true);

  const xhsHtml = `<script>window.__INITIAL_STATE__=${JSON.stringify({
    note: {
      noteDetailMap: {
        n1: {
          note: {
            noteId: 'n1',
            type: 'video',
            title: '小红书多清晰度',
            user: { nickname: '小红' },
            imageList: [
              { urlDefault: 'https://sns-img-bd.xhscdn.com/pic1.jpg' },
              { urlDefault: 'https://sns-img-bd.xhscdn.com/pic2.jpg' },
            ],
            video: {
              capa: { duration: 40 },
              media: {
                stream: {
                  h264: [
                    { videoBitrate: 600000, width: 720, height: 1280, masterUrl: 'https://sns-video-bd.xhscdn.com/low.mp4' },
                    { videoBitrate: 2500000, width: 1080, height: 1920, masterUrl: 'https://sns-video-bd.xhscdn.com/high.mp4' },
                  ],
                },
              },
            },
          },
        },
      },
    },
  })}</script>`;
  const xhsMeta = xiaohongshu.parseXhsNoteFromHtml(xhsHtml, 'n1');
  assert.equal(xhsMeta.videoUrls[0], 'https://sns-video-bd.xhscdn.com/low.mp4', '转写流保持低码率优先');
  assert.equal(xhsMeta.videoQualities[0].urls[0], 'https://sns-video-bd.xhscdn.com/high.mp4', '视频下载流应最高码率优先');
  assert.deepEqual(xhsMeta.imageUrls, ['https://sns-img-bd.xhscdn.com/pic1.jpg', 'https://sns-img-bd.xhscdn.com/pic2.jpg']);
});

test('mediaTools：去角标滤镜白名单校验与真实无损混流/软字幕/裁剪重编码', async () => {
  assert.equal(mediaTools.buildWatermarkFilter(null), '');
  assert.match(mediaTools.buildWatermarkFilter({ mode: 'crop', bottom: 0.08 }), /^crop=trunc\(iw\*1\/2\)\*2:trunc\(ih\*0\.92\/2\)\*2/);
  assert.equal(
    mediaTools.buildWatermarkFilter({ mode: 'delogo', x: 0.8, y: 0.05, w: 0.15, h: 0.1 }, { width: 1000, height: 500 }),
    'delogo=x=800:y=25:w=150:h=50',
  );
  assert.throws(() => mediaTools.buildWatermarkFilter({ mode: 'crop', top: 0.35, bottom: 0.35 }), /裁剪比例过大/);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bili-mux-'));
  try {
    const { videoPath, audioPath } = generateTestMediaFiles(dir);
    const srtPath = path.join(dir, 'sub.srt');
    fs.writeFileSync(srtPath, '1\n00:00:00,000 --> 00:00:02,000\n你好测试字幕\n', 'utf8');

    // 1. 音画分离无损混流 + 软字幕封装
    const outLossless = path.join(dir, 'lossless.mp4');
    const r1 = await mediaTools.muxVideoAndAudio({
      ffmpegPath,
      videoPath,
      audioPath,
      subtitlePath: srtPath,
      outputPath: outLossless,
    });
    assert.equal(r1.lossless, true);
    assert.equal(r1.reencoded, false);
    assert.ok(fs.existsSync(outLossless) && fs.statSync(outLossless).size > 1000);
    const det1 = await mediaTools.probeMediaDetails(ffmpegPath, outLossless);
    assert.equal(det1.hasVideo, true);
    assert.equal(det1.hasAudio, true);
    assert.equal(det1.width, 320);
    assert.equal(det1.height, 240);

    // 2. 开启边缘裁剪去角标（诚实重编码，高度缩小）
    const outCrop = path.join(dir, 'cropped.mp4');
    const r2 = await mediaTools.muxVideoAndAudio({
      ffmpegPath,
      videoPath,
      audioPath,
      outputPath: outCrop,
      watermarkRemoval: { mode: 'crop', bottom: 0.2 },
    });
    assert.equal(r2.reencoded, true);
    assert.equal(r2.lossless, false);
    const det2 = await mediaTools.probeMediaDetails(ffmpegPath, outCrop);
    assert.equal(det2.width, 320);
    assert.ok(det2.height < 240 && det2.height >= 188, `裁剪后高度应约 192，实际 ${det2.height}`);
    assert.equal(fs.readdirSync(dir).some((n) => n.includes('.tmp-')), false, '不应残留临时文件');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('mediaDownload：探测流缓存复用、充电试看拦截与一键素材包完整导出', async () => {
  mediaDownload.clearProbeCache();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bili-bundle-'));
  try {
    const { videoPath, audioPath } = generateTestMediaFiles(dir);
    const paths = { tmpDir: path.join(dir, 'tmp') };
    const biliResult = {
      platform: 'bilibili',
      source: 'subtitle',
      video: {
        bvid: 'BV1TestMedia1',
        title: '测试素材包:演示/视频',
        owner: { name: '测试UP' },
        duration: 3,
        pic: 'https://i0.hdslb.com/bfs/archive/cover.jpg',
        pages: [{ page: 1, cid: 1001, part: 'P1', duration: 3 }],
        url: 'https://www.bilibili.com/video/BV1TestMedia1',
      },
      page: { page: 1, cid: 1001, part: 'P1', duration: 3 },
      pageUrl: 'https://www.bilibili.com/video/BV1TestMedia1',
      transcript: {
        plainText: '这是测试整理文稿的正文内容。',
        srt: '1\n00:00:00,000 --> 00:00:02,000\n这是测试整理文稿的正文内容。',
      },
    };

    let inspectCalls = 0;
    const mockDeps = {
      video: {
        inspectMediaStreams: async () => {
          inspectCalls += 1;
          return {
            streams: [{ id: 30280, quality: '192K', bandwidth: 192000, urls: ['https://upos.bilivideo.com/a.m4s'], estimatedBytes: 72000, isDurl: false }],
            videoStreams: [
              {
                id: '80-avc',
                qn: 80,
                quality: '1080P 高清',
                width: 320,
                height: 240,
                fps: 25,
                bandwidth: 1200000,
                codec: 'avc',
                codecLabel: 'H.264',
                codecDesc: '通用兼容',
                urls: ['https://upos.bilivideo.com/v.m4s'],
                estimatedBytes: 450000,
                isDurl: false,
                watermarkFree: true,
              },
            ],
            meta: { isPreview: false, expectedDurationSec: 3, streamDurationSec: 3 },
          };
        },
        downloadMediaStream: async (_client, _streams, target) => {
          fs.copyFileSync(videoPath, target);
        },
        downloadAudio: async (_client, _streams, target) => {
          fs.copyFileSync(audioPath, target);
        },
      },
      safeDownload: async (_url, target) => {
        fs.writeFileSync(target, Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
      },
    };

    // 1. 探测流
    const probed = await mediaDownload.probeDownloadOptions({
      result: biliResult,
      ffmpegPath,
      deps: mockDeps,
    });
    assert.equal(inspectCalls, 1);
    assert.equal(probed.supportsVideo, true);
    assert.equal(probed.videoQualities[0].id, '80-avc');

    // 2. 用 probeToken 直接一键导出素材包（应命中缓存，inspectCalls 仍为 1！）
    const bundleParent = path.join(dir, 'out');
    const bundle = await mediaDownload.downloadAssetBundle({
      result: biliResult,
      probeToken: probed.probeToken,
      parentDir: bundleParent,
      qualityId: '80-avc',
      audioFormat: 'm4a',
      include: { video: true, audio: true, cover: true, srt: true, md: true, docx: true },
      body: biliResult.transcript.plainText,
      srtText: biliResult.transcript.srt,
      paths,
      ffmpegPath,
      deps: mockDeps,
    });
    assert.equal(inspectCalls, 1, '应直接复用探测缓存，零重复请求');
    assert.equal(bundle.count, 6);
    const names = fs.readdirSync(bundle.bundleDir);
    assert.ok(names.some((n) => n.endsWith('.mp4')), '应包含无损 MP4');
    assert.ok(names.some((n) => n.endsWith('.m4a')), '应包含原声 M4A');
    assert.ok(names.some((n) => n.endsWith('.jpg')), '应包含高清封面');
    assert.ok(names.some((n) => n.endsWith('.srt')), '应包含 SRT 字幕');
    assert.ok(names.some((n) => n.endsWith('.md')), '应包含 Markdown 文稿');
    assert.ok(names.some((n) => n.endsWith('.docx')), '应包含 Word 文稿');
    assert.equal(fs.readdirSync(paths.tmpDir).length, 0, '下载完成后 tmpDir 不应残留临时文件');

    // 3. 充电试看流应被严格拦截
    const previewDeps = {
      video: {
        inspectMediaStreams: async () => ({
          streams: [{ id: 30280, quality: '192K', bandwidth: 192000, urls: ['https://upos.bilivideo.com/a.m4s'] }],
          videoStreams: [{ id: '80-avc', quality: '1080P 高清', urls: ['https://upos.bilivideo.com/v.m4s'] }],
          meta: { isPreview: true, reason: 'charge_required', isUpowerExclusive: true, expectedDurationSec: 1200, streamDurationSec: 300 },
        }),
      },
    };
    await assert.rejects(
      () =>
        mediaDownload.downloadResultVideo({
          result: biliResult,
          outputPath: path.join(dir, 'blocked.mp4'),
          paths,
          ffmpegPath,
          deps: previewDeps,
        }),
      (err) => err && err.code === 'PREVIEW_AUDIO_ONLY',
    );
  } finally {
    mediaDownload.clearProbeCache();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('mediaDownload：首页跳过文稿直接通过原始 B 站链接/短链探测不应错传字符串导致 -404', async () => {
  try {
    let seenRef = null;
    const mockClient = {
      resolveRedirect: async () => 'https://www.bilibili.com/video/BV1WU411U7Yb/?p=2',
      callApi: async (apiPath, { params }) => {
        if (apiPath === '/x/web-interface/view') {
          seenRef = params;
          assert.equal(params.bvid, 'BV1WU411U7Yb', '必须解析出真实 bvid，绝不能传 undefined');
          return {
            bvid: 'BV1WU411U7Yb',
            aid: 12345,
            title: '首页直接下载回归测试',
            owner: { name: '测试UP', mid: 1, face: '' },
            duration: 120,
            pic: 'https://i0.hdslb.com/bfs/archive/demo.jpg',
            pages: [
              { page: 1, cid: 1001, part: 'P1', duration: 60 },
              { page: 2, cid: 1002, part: 'P2', duration: 60 },
            ],
          };
        }
        return null;
      },
    };
    const mockDeps = {
      video: {
        inspectMediaStreams: async () => ({
          streams: [{ id: 30280, quality: '192K', bandwidth: 192000, urls: ['https://upos.bilivideo.com/a.m4s'] }],
          videoStreams: [
            {
              id: '80-avc',
              qn: 80,
              quality: '1080P 高清',
              width: 1920,
              height: 1080,
              fps: 30,
              bandwidth: 1500000,
              codec: 'avc',
              codecLabel: 'H.264',
              codecDesc: '通用兼容',
              estimatedBytes: 12000000,
              urls: ['https://upos.bilivideo.com/v.m4s'],
              watermarkFree: true,
            },
          ],
          meta: { isPreview: false, expectedDurationSec: 60, streamDurationSec: 60 },
        }),
      },
    };

    // 普通 B 站链接（使用真实 video.parseInput + video.resolveInput + video.fetchVideo）
    const direct = await mediaDownload.probeDownloadOptions({
      input: 'https://www.bilibili.com/video/BV1WU411U7Yb/',
      client: mockClient,
      deps: mockDeps,
    });
    assert.equal(seenRef.bvid, 'BV1WU411U7Yb');
    assert.equal(direct.title, '首页直接下载回归测试');
    assert.equal(direct.supportsVideo, true);
    assert.equal(direct.supportsAudio, true);
    assert.equal(direct.supportsImages, true);

    // b23.tv 短链（应正确展开并选中 p=2）
    const shortRes = await mediaDownload.probeDownloadOptions({
      input: 'https://b23.tv/demoShort',
      client: mockClient,
      deps: mockDeps,
    });
    assert.equal(shortRes.currentPage, 2);

    // 收藏夹链接应给出明确提示
    await assert.rejects(
      () => mediaDownload.probeDownloadOptions({ input: 'https://www.bilibili.com/list/ml123456789', client: mockClient, deps: mockDeps }),
      (err) => err && err.code === 'COLLECTION_NOT_DIRECT',
    );
  } finally {
    mediaDownload.clearProbeCache();
  }
});
