'use strict';

// 所有出站请求共用的浏览器标识。B 站接口对缺少 UA 或 UA 异常的请求更容易触发风控。
const USER_AGENT =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';

// 移动端浏览器标识：用于解析抖音 / 小红书手机分享短链与移动分享页。
const MOBILE_USER_AGENT =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1';

// 允许访问的域名后缀。safeFetch 只放行 host 与某一项完全相等、或以 ".某一项" 结尾的地址。
const ALLOWED_HOST_SUFFIXES = Object.freeze([
  // B 站主站、接口、登录
  'bilibili.com',
  // B 站短链
  'b23.tv',
  'bili2233.cn',
  // B 站静态资源与 CDN：字幕、封面、音频流
  'hdslb.com',
  'bilivideo.com',
  'bilivideo.cn',
  'bilivideo.net',
  'biliapi.net',
  'akamaized.net',
  // 抖音主站、短链与媒体 CDN
  'douyin.com',
  'iesdouyin.com',
  'douyinvod.com',
  'douyinpic.com',
  'bytecdn.cn',
  'bytedance.com',
  'snssdk.com',
  'amemv.com',
  'zjcdn.com',
  'ibytedtos.com',
  'byteimg.com',
  'pstatp.com',
  // 小红书主站、短链与媒体 CDN
  'xiaohongshu.com',
  'xhslink.com',
  'xhslink.cn',
  'xhscdn.com',
  'xhscdn.net',
  // 快手主站、短链与媒体 CDN
  'kuaishou.com',
  'chenzhongtech.com',
  'gifshow.com',
  'kuaishouzt.com',
  'kwaicdn.com',
  'kwaizt.com',
  'ecukwai.com',
  'kwai.com',
  'wskwai.com',
  'yximgs.com',
  'kwimgs.com',
  'kspkg.com',
  // 微信公众号、视频号短链/创作者助手与公开媒体 CDN
  'weixin.qq.com',
  'mp.weixin.qq.com',
  'res.wx.qq.com',
  'channels.weixin.qq.com',
  'finder.video.qq.com',
  'vweixinf.tc.qq.com',
  'wxapp.tc.qq.com',
  'mpvideo.qpic.cn',
  'mmbiz.qpic.cn',
  'wx.qlogo.cn',
  'v.qq.com',
  // Whisper 模型下载：官方源 + 国内镜像
  'huggingface.co',
  'hf.co',
  'hf-mirror.com',
  // 应用版本更新检查与 Release 安装包下载（GitHub Releases API 与官方下载 CDN）
  'api.github.com',
  'github.com',
  'objects.githubusercontent.com',
  'release-assets.githubusercontent.com',
]);

// 允许访问的端口。4483 是 B 站 mcdn 备用线路使用的端口。
const ALLOWED_PORTS = Object.freeze([80, 443, 4483]);

const API_BASE = 'https://api.bilibili.com';
const PASSPORT_BASE = 'https://passport.bilibili.com';
const WWW_REFERER = 'https://www.bilibili.com/';

// 对 B 站接口（api / passport）两次请求之间的基准最小间隔，避免请求过密触发风控；
// 遇到 -412 / -352 时 client 会自动指数退避放大间隔，上限 API_BACKOFF_MAX_MS。CDN 下载不计入。
const API_MIN_INTERVAL_MS = 450;
const API_BACKOFF_MAX_MS = 10000;

// WBI 签名密钥的缓存时间。密钥不定期轮换，过期或接口报 -403 时会刷新。
const WBI_KEY_TTL_MS = 6 * 60 * 60 * 1000;
// 登录状态（nav 接口）的缓存时间。
const NAV_TTL_MS = 10 * 60 * 1000;

module.exports = {
  USER_AGENT,
  MOBILE_USER_AGENT,
  ALLOWED_HOST_SUFFIXES,
  ALLOWED_PORTS,
  API_BASE,
  PASSPORT_BASE,
  WWW_REFERER,
  API_MIN_INTERVAL_MS,
  API_BACKOFF_MAX_MS,
  WBI_KEY_TTL_MS,
  NAV_TTL_MS,
};
