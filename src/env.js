'use strict';
/**
 * 必须在 require('playwright') 之前执行：
 * 把 Playwright 的浏览器目录指向项目内，避免污染全局缓存。
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const localBrowsers = path.join(ROOT, '.pw-browsers');

if (!process.env.PLAYWRIGHT_BROWSERS_PATH && fs.existsSync(localBrowsers)) {
  process.env.PLAYWRIGHT_BROWSERS_PATH = localBrowsers;
}

module.exports = { ROOT };
