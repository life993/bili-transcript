'use strict';

const douyin = require('./douyin');
const xiaohongshu = require('./xiaohongshu');

/**
 * 自动识别用户输入所属平台：'douyin' | 'xiaohongshu' | 'bilibili'
 */
function detectPlatform(input) {
  const raw = String(input || '').trim();
  if (douyin.isDouyinInput(raw)) return 'douyin';
  if (xiaohongshu.isXiaohongshuInput(raw)) return 'xiaohongshu';
  return 'bilibili';
}

module.exports = {
  detectPlatform,
  douyin,
  xiaohongshu,
};
