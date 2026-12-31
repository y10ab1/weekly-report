#!/usr/bin/env node
/**
 * 週報自動填寫工具
 *
 * 從 GitHub 抓取本週所有 commits 和 PRs，依使用者自訂分類後自動填入週報系統。
 *
 * 環境變數:
 *   GITHUB_TOKEN     - GitHub Personal Access Token (必要)
 *   GITHUB_USERNAME  - GitHub 帳號 (必要)
 *   GITHUB_EMAILS    - 你在各 repo commit 時使用的 email，逗號分隔 (可選，用於抓取別人 repo 的 commit)
 *   REPORT_EMAIL     - 公司 Email (必要)
 *   REPORT_DEPT      - 部門 (必要)
 *   REPORT_NAME      - 姓名 (必要)
 *   REPORT_URL       - 週報系統網址 (必要)
 *   CATEGORIES       - 分類設定 JSON (必要，格式見 README.md)
 *   GEMINI_API_KEY   - Gemini API Key (可選，用於 AI 總結)
 *   EXCLUDE_REPOS    - 不寫進週報的 repo 關鍵字，逗號分隔，比對 repo 名稱 (不分大小寫，部分符合即排除)
 *   DAYS             - 抓取天數 (預設: 7)
 *   DRY_RUN          - 設為 true 則僅預覽不填寫
 *   HEADLESS         - 設為 false 則顯示瀏覽器 (預設: true)
 *   BROWSER_PROFILE  - 瀏覽器設定檔目錄，保存 Google 登入狀態 (週報系統需登入時必要，先執行 npm run login)
 *   USE_AI           - 設為 false 則不使用 AI 總結 (預設: true，需要 GEMINI_API_KEY)
 *
 *   --- Email 通知 (可選，填完後寄一份週報內容到信箱) ---
 *   SMTP_USER        - 寄件 Gmail 帳號 (例如 xxx@gmail.com)
 *   SMTP_PASS        - Gmail 應用程式密碼 (16 碼，非登入密碼)
 *   MAIL_TO          - 收件信箱 (預設: 同 REPORT_EMAIL)
 *   MAIL_CC          - 副本收件人，逗號分隔 (可選)
 *   MAIL_FROM        - 寄件人顯示 (預設: 同 SMTP_USER)
 *   SEND_EMAIL       - 設為 false 則不寄信 (預設: true，需設定 SMTP_USER/SMTP_PASS)
 */

import { chromium } from 'playwright';
import nodemailer from 'nodemailer';
import { setTimeout as delay } from 'node:timers/promises';

// === Helpers ===

function requireEnv(name) {
  const value = process.env[name];
  if (!value) {
    console.error(`錯誤: 缺少必要的環境變數 ${name}`);
    console.error('請參考 .env.example 或 README.md 設定所有必要的環境變數。');
    process.exit(1);
  }
  return value;
}

function parseCategories(json) {
  try {
    const categories = JSON.parse(json);
    if (!Array.isArray(categories) || categories.length === 0) {
      throw new Error('CATEGORIES 必須是非空的 JSON 陣列');
    }
    for (const cat of categories) {
      if (!cat.name || !cat.field || !Array.isArray(cat.repos)) {
        throw new Error(`每個 category 必須包含 name, field, repos 欄位。問題項目: ${JSON.stringify(cat)}`);
      }
    }
    return categories;
  } catch (e) {
    console.error(`錯誤: CATEGORIES 解析失敗 — ${e.message}`);
    console.error('格式範例: [{"name":"分類一","field":"#content-1","repos":["repo-keyword"]},{"name":"其他","field":"#content-2","repos":["*"]}]');
    process.exit(1);
  }
}

// === 設定 ===

const config = {
  githubToken: requireEnv('GITHUB_TOKEN'),
  geminiApiKey: process.env.GEMINI_API_KEY,
  githubUsername: requireEnv('GITHUB_USERNAME'),
  githubEmails: process.env.GITHUB_EMAILS
    ? process.env.GITHUB_EMAILS.split(',').map(e => e.trim())
    : [],
  reportEmail: requireEnv('REPORT_EMAIL'),
  reportDept: requireEnv('REPORT_DEPT'),
  reportName: requireEnv('REPORT_NAME'),
  reportUrl: requireEnv('REPORT_URL'),
  categories: parseCategories(requireEnv('CATEGORIES')),
  excludeRepos: process.env.EXCLUDE_REPOS
    ? process.env.EXCLUDE_REPOS.split(',').map(e => e.trim().toLowerCase()).filter(Boolean)
    : [],
  days: parseInt(process.env.DAYS || '7', 10),
  dryRun: process.env.DRY_RUN === 'true',
  headless: process.env.HEADLESS !== 'false',
  browserProfile: process.env.BROWSER_PROFILE,
  useAI: process.env.USE_AI !== 'false',
  // Email 通知設定
  smtpUser: process.env.SMTP_USER,
  smtpPass: process.env.SMTP_PASS,
  mailTo: process.env.MAIL_TO || process.env.REPORT_EMAIL,
  mailCc: process.env.MAIL_CC
    ? process.env.MAIL_CC.split(',').map(e => e.trim()).filter(Boolean)
    : [],
  mailFrom: process.env.MAIL_FROM || process.env.SMTP_USER,
  sendEmail: process.env.SEND_EMAIL !== 'false',
};

// === GitHub API ===

async function githubFetch(url) {
  const headers = {
    'Accept': 'application/vnd.github.v3+json',
    'User-Agent': 'weekly-report-bot',
  };
  if (config.githubToken) {
    headers['Authorization'] = `token ${config.githubToken}`;
  }

  const res = await fetch(url, { headers });
  if (!res.ok) {
    throw new Error(`GitHub API error: ${res.status} ${res.statusText}`);
  }
  return res.json();
}

async function getCommits(sinceDate) {
  // === Step 1: 用 Search API 搜尋（能搜到公開 + 自己的 private repo）===
  const query = `author:${config.githubUsername} committer-date:>=${sinceDate}`;
  const url = `https://api.github.com/search/commits?q=${encodeURIComponent(query)}&per_page=100`;

  let allCommits = [];
  let searchRepos = new Set();
  let page = 1;

  while (true) {
    const data = await githubFetch(`${url}&page=${page}`);
    const items = data.items || [];
    if (items.length === 0) break;
    for (const c of items) {
      searchRepos.add(c.repository.full_name);
    }
    allCommits = allCommits.concat(items);
    if (items.length < 100) break;
    page++;
  }

  const searchResults = allCommits
    .filter(c => !c.commit.message.startsWith('Merge'))
    .map(c => {
      const msg = c.commit.message.split('\n')[0];
      return `[${c.repository.name}] ${msg}`;
    });

  console.log(`  Search API 找到 ${searchResults.length} 個 commits（來自 ${searchRepos.size} 個 repo）`);

  // === Step 2: 用 Events API 找出近期有 push 的所有 repo ===
  const eventRepos = await getReposFromEvents(sinceDate);
  const missingRepos = eventRepos.filter(r => !searchRepos.has(r));

  if (missingRepos.length === 0) {
    console.log(`  所有活躍 repo 皆已涵蓋，無需補充`);
    return searchResults;
  }

  console.log(`  發現 ${missingRepos.length} 個 repo 需補充抓取: ${missingRepos.join(', ')}`);

  // === Step 3: 對 Search API 搜不到的 repo，用 Repo Commits API 補抓 ===
  const extraResults = await getCommitsFromRepos(missingRepos, sinceDate);
  console.log(`  補充抓到 ${extraResults.length} 個 commits`);

  // === Step 4: 合併去重 ===
  const combined = [...searchResults, ...extraResults];
  return [...new Set(combined)];
}

async function getReposFromEvents(sinceDate) {
  const sinceTime = new Date(sinceDate).getTime();
  const repos = new Set();

  // Events API 最多回傳 10 頁 x 100 筆，涵蓋最近 90 天
  for (let page = 1; page <= 3; page++) {
    const url = `https://api.github.com/users/${config.githubUsername}/events?per_page=100&page=${page}`;
    try {
      const events = await githubFetch(url);
      if (events.length === 0) break;

      for (const event of events) {
        const eventTime = new Date(event.created_at).getTime();
        if (eventTime < sinceTime) continue;

        if (event.type === 'PushEvent') {
          repos.add(event.repo.name);
        }
      }
    } catch (e) {
      console.log(`  Events API page ${page} 失敗: ${e.message}`);
      break;
    }
  }

  return [...repos];
}

async function getCommitsFromRepos(repos, sinceDate) {
  const results = [];
  const emails = config.githubEmails;
  const username = config.githubUsername;

  for (const repoFullName of repos) {
    // 抓取該 repo 所有 branch
    let branches = [];
    try {
      branches = await githubFetch(`https://api.github.com/repos/${repoFullName}/branches?per_page=100`);
    } catch (e) {
      console.log(`  無法取得 ${repoFullName} 的 branches: ${e.message}`);
      continue;
    }

    const repoName = repoFullName.split('/').pop();
    const seen = new Set();

    for (const branch of branches) {
      // 嘗試用 username 搜
      const authors = [username, ...emails];

      for (const author of authors) {
        const url = `https://api.github.com/repos/${repoFullName}/commits?sha=${branch.name}&author=${encodeURIComponent(author)}&since=${sinceDate}T00:00:00Z&per_page=100`;
        try {
          const commits = await githubFetch(url);
          for (const c of commits) {
            if (seen.has(c.sha)) continue;
            seen.add(c.sha);

            const msg = c.commit.message.split('\n')[0];
            if (msg.startsWith('Merge')) continue;
            results.push(`[${repoName}] ${msg}`);
          }
        } catch (e) {
          // 靜默忽略單一 branch 的錯誤
        }
      }
    }
  }

  return [...new Set(results)];
}

async function getPRs(sinceDate) {
  const query = `author:${config.githubUsername} type:pr created:>=${sinceDate}`;
  const url = `https://api.github.com/search/issues?q=${encodeURIComponent(query)}&per_page=100`;

  const data = await githubFetch(url);
  const items = data.items || [];

  return items.map(pr => {
    const repoName = pr.repository_url.split('/').pop();
    return `[PR:${repoName}] ${pr.title}`;
  });
}

// === 分類 ===

/** 從 "[repo] msg" / "[PR:repo] title" 解析出 repo 名稱與內容 */
function parseActivity(line) {
  const m = line.match(/^\[(PR:)?([^\]]+)\]\s*(.*)$/);
  if (!m) return null;
  return { repo: m[2], text: m[1] ? `PR: ${m[3]}` : m[3] };
}

/** 依 repo 分組，回傳 Map<repo, string[]>，依活動數量由多到少排序 */
function groupByRepo(activities) {
  const groups = new Map();
  for (const line of activities) {
    const a = parseActivity(line);
    if (!a) continue;
    // 同一個 repo 名稱不分大小寫合併
    const key = [...groups.keys()].find(k => k.toLowerCase() === a.repo.toLowerCase()) || a.repo;
    if (!groups.has(key)) groups.set(key, []);
    const list = groups.get(key);
    if (!list.includes(a.text)) list.push(a.text);
  }
  return new Map([...groups.entries()].sort((a, b) => b[1].length - a[1].length));
}

/** 個人工作（論文、個人網站等）不寫進週報 */
function isExcludedRepo(repo) {
  const name = repo.toLowerCase();
  return config.excludeRepos.some(keyword => name.includes(keyword));
}

/** 找出 repo 所屬的分類：先比對非 wildcard 分類，沒有則歸入第一個 wildcard 分類 */
function categoryOfRepo(repo) {
  for (const cat of config.categories) {
    if (cat.repos.includes('*')) continue;
    const pattern = new RegExp(`^(?:${cat.repos.join('|')})$`, 'i');
    if (pattern.test(repo)) return cat;
  }
  return config.categories.find(cat => cat.repos.includes('*')) || null;
}

/** 沒有 AI 總結時的備用：直接用 commit 訊息當總結與細節 */
function fallbackSummary(items) {
  const joined = items.join('、');
  return joined.length > 60 ? joined.slice(0, 60) + '…' : joined;
}

function fallbackDetails(items) {
  const details = [];
  let total = 0;
  for (const item of items) {
    if (total >= 200 || details.length >= 4) break;
    details.push(item);
    total += item.length;
  }
  return details;
}

/** 將 AI 回傳的單一 repo 結果正規化為 { summary, details[] } */
function normalizeRepoSummary(value) {
  if (!value) return { summary: '', details: [] };
  if (typeof value === 'string') return { summary: value.trim(), details: [] };
  const details = Array.isArray(value.details)
    ? value.details
    : String(value.details || '').split('\n');
  return {
    summary: String(value.summary || '').trim(),
    details: details.map(d => String(d).replace(/^[-•\s]+/, '').trim()).filter(Boolean),
  };
}

/**
 * 組合每個分類欄位的內容（週報系統是純文字 textarea，無法粗體）：
 *
 * 【repo】
 * 總結：...
 * 補充：
 * - ...
 * - ...
 *
 * 每個 repo 之間空一行。
 */
function buildCategoryContents(groups, summaries = {}) {
  const result = {};
  for (const cat of config.categories) result[cat.name] = [];

  for (const [repo, items] of groups) {
    const cat = categoryOfRepo(repo);
    if (!cat) continue;
    const ai = normalizeRepoSummary(summaries[repo]);
    const summary = ai.summary || fallbackSummary(items);
    const details = ai.details.length > 0 ? ai.details : fallbackDetails(items);
    const block = [`【${repo}】`, `總結：${summary}`];
    if (details.length > 0) {
      block.push('補充：', ...details.map(d => `- ${d}`));
    }
    result[cat.name].push(block.join('\n'));
  }

  for (const cat of config.categories) {
    result[cat.name] = result[cat.name].length > 0 ? result[cat.name].join('\n\n') : '本週無紀錄';
  }
  return result;
}

// === Gemini AI 總結 ===

function buildAIPrompt(groups) {
  const repoNames = [...groups.keys()];
  const activitiesText = [...groups.entries()]
    .map(([repo, items]) => `### ${repo}\n${items.map(i => `- ${i}`).join('\n')}`)
    .join('\n\n');
  const jsonExample = '{' + repoNames
    .map(r => `"${r}": {"summary": "30-60 字的總結...", "details": ["細節一...", "細節二...", "細節三..."]}`)
    .join(', ') + '}';

  return `你是一個專業的助手。以下是我本週在 GitHub 各個 repo 的 commit 與 PR 紀錄（依 repo 分組）。
請為**每一個** repo 各寫一段總結與細節。

**格式要求：**
1. summary：約 30~60 個中文字，一句或兩句話概括本週在該 repo 完成的主要工作。
2. details：2~4 個重點的陣列，合計約 100~200 個中文字，補充 summary 沒提到的具體內容（功能、技術做法、修正的問題、成果數據等），每點一句話，不要和 summary 重複。
   若該 repo 紀錄很少，details 可以只有 1~2 點，但不可捏造紀錄中沒有的內容。
3. 保留專業名詞，不要在內容中重複 repo 名稱、不要以「本週」開頭、不要使用 Markdown 粗體或符號，不要多餘的問候語。
4. 所有數字、數量、版本號、百分比與時間一律使用阿拉伯數字（例如 1.68 秒、8 個沙盒、30-60 字、T1~T4），不要寫成中文數字（如「一點六八」、「八個」、「三十」）。
5. 不論該 repo 的 commit 多寡，都必須產出，不可省略任何 repo。
6. **必須**嚴格以下列 JSON 格式回覆，不要包含 Markdown 語法 (如 \`\`\`json) 或其他說明文字：
${jsonExample}

JSON key 必須完全等於這些 repo 名稱: ${repoNames.map(r => `"${r}"`).join(', ')}

以下是 Commit 與 PR 紀錄：
${activitiesText}`;
}

async function getAISummary(groups) {
  if (!config.geminiApiKey) {
    console.log('  未設定 GEMINI_API_KEY，跳過 AI 總結，使用規則分類。');
    return null;
  }
  if (groups.size === 0) return {};

  const prompt = buildAIPrompt(groups);
  const geminiUrl = `https://generativelanguage.googleapis.com/v1beta/models/gemini-3.8-flash:generateContent?key=${config.geminiApiKey}`;

  try {
    const res = await fetch(geminiUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        contents: [{ parts: [{ text: prompt }] }],
        generationConfig: { responseMimeType: 'application/json' },
      }),
    });

    if (!res.ok) {
      const errText = await res.text();
      console.log(`  Gemini API 錯誤 (${res.status}): ${errText}`);
      return null;
    }

    const data = await res.json();
    const resultText = data.candidates?.[0]?.content?.parts?.[0]?.text;

    if (!resultText) {
      console.log('  Gemini 回傳空內容');
      return null;
    }

    const cleanJson = resultText
      .replace(/```json/gi, '')
      .replace(/```/g, '')
      .trim();

    // 只取第一個完整的 JSON 物件，避免模型在 JSON 後多輸出文字
    const start = cleanJson.indexOf('{');
    const end = cleanJson.lastIndexOf('}');
    let parsed;
    try {
      parsed = JSON.parse(cleanJson);
    } catch {
      parsed = JSON.parse(cleanJson.slice(start, end + 1));
    }

    // 驗證每個 repo 都有總結（缺少的會改用 commit 訊息備用）
    for (const repo of groups.keys()) {
      if (!normalizeRepoSummary(parsed[repo]).summary) {
        console.log(`  警告: AI 回傳缺少 repo「${repo}」，改用 commit 訊息`);
      }
    }

    return parsed;
  } catch (e) {
    console.log(`  AI 處理失敗: ${e.message}`);
    return null;
  }
}

// === Playwright 填表 ===

class LoginRequiredError extends Error {}

async function fillForm(categoryContents) {
  const maxAttempts = 3;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    let browser;
    try {
      console.log(`填表嘗試 ${attempt}/${maxAttempts}，啟動瀏覽器...`);
      // 有 BROWSER_PROFILE 時沿用已登入 Google 的瀏覽器設定檔（npm run login 建立）
      let page;
      if (config.browserProfile) {
        // 跟登入時同樣的瀏覽器特徵：Google 看到 HeadlessChrome 或 automation 旗標可能要求重新驗證
        const opts = { headless: config.headless, args: ['--disable-blink-features=AutomationControlled'], locale: 'zh-TW', viewport: { width: 1280, height: 900 } };
        const probe = await chromium.launchPersistentContext(config.browserProfile, opts);
        const ua = (await (probe.pages()[0] || await probe.newPage()).evaluate(() => navigator.userAgent)).replace('HeadlessChrome', 'Chrome');
        await probe.close();
        browser = await chromium.launchPersistentContext(config.browserProfile, { ...opts, userAgent: ua });
        page = browser.pages()[0] || await browser.newPage();
      } else {
        browser = await chromium.launch({ headless: config.headless });
        const context = await browser.newContext();
        page = await context.newPage();
      }

      console.log('導航到週報系統...');
      await page.goto(config.reportUrl, { waitUntil: 'networkidle', timeout: 30000 });

      if (new URL(page.url()).hostname !== 'script.google.com') { // 被導到 Google 或公司 SSO 登入頁
        throw new LoginRequiredError(config.browserProfile
          ? 'Google 登入已失效，請執行 npm run login 重新登入'
          : '週報系統需要 Google 登入，請設定 BROWSER_PROFILE 並執行 npm run login');
      }

      const frame1 = page.locator('iframe[title="原創中心週報系統"]').contentFrame();
      const frame2 = frame1.locator('iframe[title="原創中心週報系統"]').contentFrame();

      await frame2.locator('#login-dept').waitFor({ state: 'visible', timeout: 30000 });

      console.log('填寫登入資訊...');
      // 舊版要自己填 email；新版改用 Google 登入帳號自動偵測，沒有這個欄位
      const emailBox = frame2.getByRole('textbox', { name: 'xxx@gamania.com' });
      if (await emailBox.isVisible().catch(() => false)) await emailBox.fill(config.reportEmail);
      await frame2.locator('#login-dept').selectOption([config.reportDept]);
      await page.waitForTimeout(1000);
      await frame2.locator('#login-name').selectOption([config.reportName]);

      await frame2.getByRole('button', { name: '進入系統' }).click();
      console.log('進入系統，等待載入...');

      const firstField = config.categories[0].field;
      await frame2.locator(firstField).waitFor({ state: 'visible', timeout: 60000 });
      console.log('表單已載入');

      // 重試時覆寫同一份內容，不重新產生摘要。
      for (const cat of config.categories) {
        const content = categoryContents[cat.name] || '本週無紀錄';
        console.log(`填寫「${cat.name}」(${cat.field})...`);
        await frame2.locator(cat.field).fill(content);
        await page.waitForTimeout(2000);
      }

      console.log('等待自動儲存...');
      await page.waitForTimeout(5000);
      await frame2.locator('text=已儲存').first().waitFor({ state: 'visible', timeout: 30000 });
      console.log('儲存成功！');
      return;
    } catch (err) {
      console.error(`填表嘗試 ${attempt}/${maxAttempts} 失敗: ${err.message}`);
      if (err instanceof LoginRequiredError) throw err; // 重試也不會好
      if (attempt === maxAttempts) {
        throw new Error(`填表連續 ${maxAttempts} 次失敗: ${err.message}`, { cause: err });
      }
    } finally {
      if (browser) {
        await browser.close().catch(err => console.error(`關閉瀏覽器失敗: ${err.message}`));
      }
    }

    console.log('10 秒後重新登入並填寫...');
    await delay(10000);
  }
}

// === Email 寄送 ===

async function sendReportEmail(categoryContents, dateRange) {
  if (!config.sendEmail) {
    console.log('  SEND_EMAIL=false，跳過寄信。');
    return;
  }

  if (!config.smtpUser || !config.smtpPass) {
    console.log('  未設定 SMTP_USER / SMTP_PASS，跳過寄信。');
    return;
  }

  const transporter = nodemailer.createTransport({
    service: 'gmail',
    auth: {
      user: config.smtpUser,
      pass: config.smtpPass,
    },
  });

  const subject = `週報 (${dateRange})`;

  // 純文字版本
  const textParts = [`週報填寫內容 (${dateRange})`, ''];
  for (const cat of config.categories) {
    textParts.push(`========== ${cat.name} ==========`);
    textParts.push(categoryContents[cat.name] || '本週無紀錄');
    textParts.push('');
  }
  const text = textParts.join('\n');

  // HTML 版本
  const escapeHtml = (s) => String(s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  // Email 是 HTML，可以把【repo】與「總結：/補充：」加粗
  const renderContent = (s) => escapeHtml(s)
    .split('\n')
    .map(line => {
      if (/^【.+】$/.test(line)) return `<b style="font-size: 15px;">${line}</b>`;
      return line.replace(/^(總結：|補充：)/, '<b>$1</b>');
    })
    .join('<br>');
  const colors = ['#4285f4', '#34a853', '#ea4335', '#fbbc05', '#9c27b0'];
  const sections = config.categories
    .map((cat, i) => {
      const color = colors[i % colors.length];
      const content = renderContent(categoryContents[cat.name] || '本週無紀錄');
      return `
      <h3 style="border-bottom: 2px solid ${color}; padding-bottom: 4px;">${cat.name}</h3>
      <div style="margin-bottom: 20px;">${content}</div>`;
    })
    .join('');

  const html = `
    <div style="font-family: -apple-system, 'Segoe UI', 'Microsoft JhengHei', sans-serif; color: #222; line-height: 1.6;">
      <h2 style="margin: 0 0 4px;">週報</h2>
      <p style="color: #888; margin: 0 0 16px;">${dateRange}</p>
      ${sections}
    </div>
  `;

  const info = await transporter.sendMail({
    from: config.mailFrom || config.smtpUser,
    to: config.mailTo,
    ...(config.mailCc.length > 0 && { cc: config.mailCc }),
    subject,
    text,
    html,
  });

  console.log(`  已寄送週報到 ${config.mailTo}${config.mailCc.length > 0 ? `，CC ${config.mailCc.join(', ')}` : ''} (messageId: ${info.messageId})`);
}

// === 主流程 ===

async function main() {
  console.log('============================================');
  console.log('  週報自動填寫工具');
  console.log('============================================');

  // 補跑用：讀現成內容 {"dateRange": "...", "contents": {分類名: 內容}}，不抓 GitHub、不重新產生總結
  // SKIP_FORM=true 只寄信；SEND_EMAIL=false 只填表
  if (process.env.CONTENT_FILE) {
    const { readFile } = await import('node:fs/promises');
    const { dateRange, contents } = JSON.parse(await readFile(process.env.CONTENT_FILE, 'utf8'));
    console.log(`使用現成內容 (${dateRange})`);
    if (process.env.SKIP_FORM !== 'true') {
      console.log('[填表] 正在用 Playwright 填寫表單...');
      await fillForm(contents);
    }
    console.log('[Email] 正在寄送週報 email...');
    await sendReportEmail(contents, dateRange);
    return;
  }

  const today = new Date();
  const lastWeek = new Date();
  lastWeek.setDate(today.getDate() - config.days);
  const sinceDate = lastWeek.toISOString().split('T')[0];
  const todayDate = today.toISOString().split('T')[0];
  const dateRange = `${sinceDate} ~ ${todayDate}`;

  console.log(`使用者: ${config.githubUsername}`);
  console.log(`關聯 emails: ${config.githubEmails.length > 0 ? config.githubEmails.join(', ') : '(未設定)'}`);
  console.log(`分類: ${config.categories.map(c => c.name).join(', ')}`);
  console.log(`抓取範圍: ${dateRange}`);
  console.log(`模式: ${config.dryRun ? '預覽 (dry-run)' : '填寫'}`);
  console.log('');

  console.log('[1/4] 正在抓取 GitHub commits（Search API + Events API 補充）...');
  const commits = await getCommits(sinceDate);
  console.log(`  總共 ${commits.length} 個 commits`);

  console.log('[2/4] 正在抓取 GitHub PRs...');
  const prs = await getPRs(sinceDate);
  console.log(`  找到 ${prs.length} 個 PRs`);

  const allActivities = [...commits, ...prs];
  const allGroups = groupByRepo(allActivities);
  const excluded = [...allGroups.keys()].filter(isExcludedRepo);
  const groups = new Map([...allGroups].filter(([repo]) => !isExcludedRepo(repo)));
  console.log(`  共 ${groups.size} 個 repo 有活動: ${[...groups.keys()].join(', ')}`);
  if (excluded.length > 0) {
    console.log(`  排除個人工作 ${excluded.length} 個 repo（EXCLUDE_REPOS）: ${excluded.join(', ')}`);
  }

  let summaries = {};
  if (config.useAI && config.geminiApiKey) {
    console.log('[3/4] 正在用 Gemini AI 為每個 repo 產生總結...');
    const aiResult = await getAISummary(groups);
    if (aiResult) {
      summaries = aiResult;
      console.log('  AI 總結完成');
    } else {
      console.log('  AI 總結失敗，改用 commit 訊息');
    }
  } else {
    console.log('[3/4] 未使用 AI，直接使用 commit 訊息...');
  }

  const categoryContents = buildCategoryContents(groups, summaries);

  console.log('');
  for (const cat of config.categories) {
    console.log(`========== ${cat.name} ==========`);
    console.log(categoryContents[cat.name]);
    console.log('');
  }

  if (config.dryRun) {
    console.log('[DRY RUN] 以上為預覽內容，不會填入表單。');
    console.log('[Email] 寄送預覽內容...');
    await sendReportEmail(categoryContents, dateRange);
    return;
  }

  console.log('[4/5] 正在用 Playwright 填寫表單...');
  await fillForm(categoryContents);

  console.log('[5/5] 正在寄送週報 email...');
  await sendReportEmail(categoryContents, dateRange);

  console.log('');
  console.log('============================================');
  console.log('  週報填寫完成！');
  console.log('============================================');
}

// 失敗時只寄給自己（不 CC），避免週報沒送出卻沒人發現
async function sendFailureEmail(err) {
  if (config.dryRun || !config.sendEmail || !config.smtpUser || !config.smtpPass || !config.mailTo) return;
  const transporter = nodemailer.createTransport({
    service: 'gmail',
    auth: { user: config.smtpUser, pass: config.smtpPass },
  });
  await transporter.sendMail({
    from: config.mailFrom,
    to: config.mailTo,
    subject: '⚠️ 週報自動填寫失敗',
    text: `週報沒有送出，請手動處理或修正後重跑。\n\n錯誤: ${err.message}\n\n週報系統: ${config.reportUrl}`,
  });
  console.error(`  已寄送失敗通知到 ${config.mailTo}`);
}

main().catch(async err => {
  console.error('錯誤:', err.message);
  await sendFailureEmail(err).catch(e => console.error(`寄送失敗通知失敗: ${e.message}`));
  process.exit(1);
});
