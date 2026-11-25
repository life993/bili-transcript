'use strict';

// 跨平台运行 test/*.test.js（避免 Windows cmd/PowerShell 无法展开单引号通配符）。

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const testDir = path.join(__dirname, '..', 'test');
const files = fs
  .readdirSync(testDir)
  .filter((name) => name.endsWith('.test.js'))
  .sort()
  .map((name) => path.join('test', name));

if (!files.length) {
  console.error('未找到任何测试文件（test/*.test.js）');
  process.exit(1);
}

const result = spawnSync(process.execPath, ['--test', ...files], {
  cwd: path.join(__dirname, '..'),
  stdio: 'inherit',
});

process.exit(result.status ?? 1);
