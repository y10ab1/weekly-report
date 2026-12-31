#!/usr/bin/env node
/**
 * 一次性登入：開啟有畫面的瀏覽器，讓你手動登入 Google，
 * 登入狀態存在 BROWSER_PROFILE，之後 index.js 以 headless 沿用。
 *
 * 用法: BROWSER_PROFILE=~/.local/share/weekly-report/browser REPORT_URL=... npm run login
 */

import { chromium } from 'playwright';

const profile = process.env.BROWSER_PROFILE;
const url = process.env.REPORT_URL;
if (!profile || !url) {
  console.error('錯誤: 需要 BROWSER_PROFILE 與 REPORT_URL');
  process.exit(1);
}

const context = await chromium.launchPersistentContext(profile, { headless: false });
const page = context.pages()[0] || await context.newPage();
await page.goto(url);

console.log('請在開啟的瀏覽器視窗登入公司 Google 帳號（最多等 5 分鐘）...');

const frame2 = page
  .locator('iframe[title="原創中心週報系統"]').contentFrame()
  .locator('iframe[title="原創中心週報系統"]').contentFrame();

try {
  await frame2.locator('#login-dept').waitFor({ state: 'visible', timeout: 5 * 60 * 1000 });
  console.log('登入成功，已看到週報系統畫面。登入狀態已存到', profile);
  await context.close();
} catch (e) {
  console.error('沒等到週報系統畫面:', e.message);
  console.error('目前網址:', page.url());
  await context.close();
  process.exit(1);
}
