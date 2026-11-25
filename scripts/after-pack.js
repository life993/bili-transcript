'use strict';

// electron-builder 打包完成后调用。
// 没有开发者证书时，给应用做一次完整的临时签名（ad-hoc）：
// 否则主程序只有链接器给的签名，不覆盖资源文件，部分系统功能会拒绝配合，换一台电脑也更容易被拦。
// 临时签名不等于苹果公证，首次打开仍需要在系统里确认一次。

const { execFile } = require('node:child_process');
const path = require('node:path');
const { promisify } = require('node:util');

const run = promisify(execFile);

module.exports = async function afterPack(context) {
  if (context.electronPlatformName !== 'darwin') return;
  const appPath = path.join(context.appOutDir, `${context.packager.appInfo.productFilename}.app`);

  let signedByDeveloper = false;
  try {
    const { stderr } = await run('codesign', ['-dv', appPath]);
    signedByDeveloper = /TeamIdentifier=(?!not set)/.test(stderr);
  } catch {
    signedByDeveloper = false; // 完全没有签名
  }
  if (signedByDeveloper) return;

  await run('codesign', ['--force', '--deep', '--sign', '-', appPath]);
  console.log('  • 已对应用做临时签名（ad-hoc）');
};
