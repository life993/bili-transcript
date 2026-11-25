'use strict';

const douyin = require('./douyin');
const xiaohongshu = require('./xiaohongshu');
const kuaishou = require('./kuaishou');
const weixin = require('./weixin');

/**
 * 自动识别用户输入所属平台：'douyin' | 'xiaohongshu' | 'kuaishou' | 'weixin' | 'bilibili'
 */
function detectPlatform(input) {
  const raw = String(input || '').trim();
  if (douyin.isDouyinInput(raw)) return 'douyin';
  if (xiaohongshu.isXiaohongshuInput(raw)) return 'xiaohongshu';
  if (kuaishou.isKuaishouInput(raw)) return 'kuaishou';
  if (weixin.isWeixinInput(raw)) return 'weixin';
  return 'bilibili';
}

module.exports = {
  detectPlatform,
  douyin,
  xiaohongshu,
  kuaishou,
  weixin,
};
