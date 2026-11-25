'use strict';

const { safeFetch, isAbortError } = require('./safeFetch');
const { USER_AGENT } = require('./config');

/** 比较语义化版本号：a > b 返回 1，a < b 返回 -1，相等返回 0。 */
function compareSemver(a, b) {
  const parse = (v) =>
    String(v || '')
      .trim()
      .replace(/^v/i, '')
      .split('-')[0]
      .split('.')
      .map((n) => Math.max(0, Number.parseInt(n, 10) || 0));
  const pa = parse(a);
  const pb = parse(b);
  const len = Math.max(pa.length, pb.length, 3);
  for (let i = 0; i < len; i += 1) {
    const va = pa[i] || 0;
    const vb = pb[i] || 0;
    if (va > vb) return 1;
    if (va < vb) return -1;
  }
  return 0;
}

/**
 * 静默只读检查 GitHub Releases 最新版本（走 safeFetch 白名单 api.github.com）。
 * 任何网络异常、限流或私有仓库 404 均静默返回 { hasUpdate: false }，不打扰用户。
 */
async function checkForUpdates({
  currentVersion = '0.0.0',
  repo = 'life993/bili-transcript',
  fetchImpl = safeFetch,
  signal,
} = {}) {
  const cleanRepo = String(repo || '').trim();
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(cleanRepo)) {
    return { hasUpdate: false, currentVersion, latestVersion: currentVersion };
  }
  try {
    const res = await fetchImpl(`https://api.github.com/repos/${cleanRepo}/releases/latest`, {
      headers: {
        'User-Agent': USER_AGENT,
        Accept: 'application/vnd.github+json',
      },
      signal,
      timeoutMs: 10000,
      maxBodyBytes: 512 * 1024,
    });
    if (!res.ok) {
      return { hasUpdate: false, currentVersion, latestVersion: currentVersion };
    }
    const json = res.json();
    const tag = String((json && json.tag_name) || '').trim();
    const latestVersion = tag.replace(/^v/i, '');
    if (!latestVersion) {
      return { hasUpdate: false, currentVersion, latestVersion: currentVersion };
    }
    const hasUpdate = compareSemver(latestVersion, currentVersion) > 0;
    const htmlUrl = typeof json.html_url === 'string' && json.html_url.startsWith('https://github.com/') ? json.html_url : '';
    const notes = String((json && json.body) || '')
      .replace(/\r\n/g, '\n')
      .trim()
      .slice(0, 600);
    return {
      hasUpdate,
      currentVersion,
      latestVersion,
      releaseUrl: htmlUrl,
      notes,
      publishedAt: String((json && json.published_at) || ''),
    };
  } catch (err) {
    if (isAbortError(err)) throw err;
    return { hasUpdate: false, currentVersion, latestVersion: currentVersion };
  }
}

module.exports = {
  compareSemver,
  checkForUpdates,
};
