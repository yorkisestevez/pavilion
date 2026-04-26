'use strict';

/**
 * web-fetcher.js — Real web fetching, way better than Claude's WebFetch.
 *
 * What it does:
 *   - Renders JS (Playwright + headless Chromium)
 *   - Returns clean text (readability-style), structured links, og metadata, screenshot
 *   - Persistent browser context per chatId (keeps cookies / login state)
 *   - On-disk cache with 30min TTL (keyed by url + opts)
 *   - Search via DuckDuckGo HTML (no API key)
 *   - CLI entry: node web-fetcher.js fetch <url> | search "<query>"
 */

const fs   = require('fs');
const path = require('path');
const crypto = require('crypto');
const https  = require('https');

// Playwright is installed under skills/meta-orchestrator
const PW_PATH = path.join(__dirname, 'skills', 'meta-orchestrator', 'node_modules', 'playwright');
let chromium;
try { chromium = require(PW_PATH).chromium; }
catch (e) {
  try { chromium = require('playwright').chromium; }
  catch { /* surfaced lazily */ }
}

const CACHE_DIR    = path.join(__dirname, 'web-cache');
const SCREENSHOTS  = path.join(__dirname, 'web-cache', 'screenshots');
const CONTEXTS_DIR = path.join(__dirname, 'web-cache', 'contexts');
const CACHE_TTL_MS = 30 * 60 * 1000;
[CACHE_DIR, SCREENSHOTS, CONTEXTS_DIR].forEach(d => { try { fs.mkdirSync(d, { recursive: true }); } catch {} });

// ── Single shared browser, persistent contexts per chatId ────────────────
let _browser = null;
async function getBrowser() {
  if (_browser && _browser.isConnected()) return _browser;
  if (!chromium) throw new Error('Playwright not installed. Run: npm i -g playwright && npx playwright install chromium');
  _browser = await chromium.launch({ headless: true });
  return _browser;
}
const _contexts = new Map();
async function getContext(chatId = 'default') {
  if (_contexts.has(chatId)) return _contexts.get(chatId);
  const browser = await getBrowser();
  const userDataDir = path.join(CONTEXTS_DIR, chatId.replace(/[^a-zA-Z0-9_-]/g, '_'));
  // Use a regular context (we already keep cookies in-memory per process; persistent dir helps for auth)
  const ctx = await browser.newContext({
    userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
    viewport: { width: 1366, height: 900 },
    locale: 'en-US',
    timezoneId: 'America/Toronto',
    extraHTTPHeaders: { 'Accept-Language': 'en-US,en;q=0.9' },
  });
  _contexts.set(chatId, ctx);
  return ctx;
}

async function closeAll() {
  for (const c of _contexts.values()) { try { await c.close(); } catch {} }
  _contexts.clear();
  if (_browser) { try { await _browser.close(); } catch {} _browser = null; }
}

// ── Cache ────────────────────────────────────────────────────────────────
function cacheKey(url, opts) {
  return crypto.createHash('sha256').update(url + JSON.stringify(opts || {})).digest('hex').slice(0, 32);
}
function readCache(key) {
  const p = path.join(CACHE_DIR, key + '.json');
  try {
    const stat = fs.statSync(p);
    if (Date.now() - stat.mtimeMs > CACHE_TTL_MS) return null;
    return JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch { return null; }
}
function writeCache(key, val) {
  try { fs.writeFileSync(path.join(CACHE_DIR, key + '.json'), JSON.stringify(val)); } catch {}
}

// ── In-page extractor (readability-style) ────────────────────────────────
const PAGE_EXTRACT = () => {
  // Remove noise
  const KILL = ['script','style','noscript','iframe','svg','nav','header','footer','aside','form'];
  KILL.forEach(t => document.querySelectorAll(t).forEach(el => el.remove()));
  document.querySelectorAll('[role="navigation"],[role="banner"],[role="contentinfo"],.nav,.navbar,.menu,.sidebar,.cookie,.popup,.modal,.advertisement,.ad,.ads').forEach(el => el.remove());

  // Pick the densest content container
  const candidates = Array.from(document.querySelectorAll('article, main, [role="main"], #content, .content, .post, .article, .entry'));
  let main = candidates[0] || document.body;
  if (candidates.length > 1) {
    main = candidates.reduce((best, el) => (el.innerText.length > best.innerText.length ? el : best), candidates[0]);
  }

  // Clean text
  const text = (main.innerText || '').replace(/\n{3,}/g, '\n\n').trim();

  // Links (deduped)
  const seen = new Set();
  const links = [];
  Array.from(document.querySelectorAll('a[href]')).forEach(a => {
    const href = a.href;
    const txt = (a.innerText || '').trim().slice(0, 120);
    if (!href || !txt || seen.has(href) || href.startsWith('javascript:') || href.startsWith('#')) return;
    seen.add(href);
    links.push({ text: txt, url: href });
  });

  // Metadata
  const meta = (n) => { const el = document.querySelector(`meta[name="${n}"], meta[property="${n}"]`); return el ? el.getAttribute('content') : null; };
  return {
    title: document.title || '',
    text,
    textLength: text.length,
    links: links.slice(0, 100),
    meta: {
      description: meta('description') || meta('og:description'),
      ogTitle: meta('og:title'),
      ogImage: meta('og:image'),
      ogType: meta('og:type'),
      author: meta('author') || meta('article:author'),
      keywords: meta('keywords'),
    },
    finalUrl: location.href,
  };
};

// ── fetch ────────────────────────────────────────────────────────────────
async function fetchUrl(url, opts = {}) {
  const {
    chatId = 'default',
    timeoutMs = 30000,
    waitFor = 'load',           // 'load' | 'domcontentloaded' | 'networkidle'
    screenshot = true,
    fullPage = false,
    cache = true,
    selector = null,             // optional CSS selector — only return that subtree
  } = opts;

  const key = cacheKey(url, { selector, fullPage, screenshot });
  if (cache) {
    const hit = readCache(key);
    if (hit) return { ...hit, cached: true };
  }

  const ctx = await getContext(chatId);
  const page = await ctx.newPage();
  let out;
  try {
    const resp = await page.goto(url, { waitUntil: waitFor, timeout: timeoutMs });
    const status = resp ? resp.status() : 0;
    // Let dynamic content settle
    await page.waitForTimeout(800).catch(() => {});

    let extract;
    if (selector) {
      try { await page.waitForSelector(selector, { timeout: 5000 }); } catch {}
      extract = await page.evaluate((sel) => {
        const el = document.querySelector(sel);
        if (!el) return { title: document.title, text: '', textLength: 0, links: [], meta: {}, finalUrl: location.href };
        return { title: document.title, text: (el.innerText || '').trim(), textLength: (el.innerText || '').length, links: [], meta: {}, finalUrl: location.href };
      }, selector);
    } else {
      extract = await page.evaluate(PAGE_EXTRACT);
    }

    let screenshotPath = null;
    if (screenshot) {
      screenshotPath = path.join(SCREENSHOTS, key + '.png');
      try { await page.screenshot({ path: screenshotPath, fullPage }); } catch { screenshotPath = null; }
    }

    out = {
      ok: status >= 200 && status < 400,
      status,
      url,
      ...extract,
      screenshotPath,
      fetchedAt: new Date().toISOString(),
      cached: false,
    };
  } catch (e) {
    out = { ok: false, status: 0, url, error: e.message, fetchedAt: new Date().toISOString(), cached: false };
  } finally {
    try { await page.close(); } catch {}
  }
  if (cache && out.ok) writeCache(key, out);
  return out;
}

// ── search (DuckDuckGo HTML, no API key) ─────────────────────────────────
function ddgFetch(query) {
  const body = `q=${encodeURIComponent(query)}&kl=us-en`;
  return new Promise((resolve, reject) => {
    const req = https.request({
      method: 'POST',
      host: 'html.duckduckgo.com',
      path: '/html/',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'Content-Length': Buffer.byteLength(body),
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
      },
      timeout: 15000,
    }, (res) => {
      let data = '';
      res.on('data', (c) => (data += c));
      res.on('end', () => resolve(data));
    });
    req.on('error', reject);
    req.on('timeout', () => { req.destroy(); reject(new Error('search timeout')); });
    req.write(body); req.end();
  });
}

function parseDdgResults(html) {
  const stripTags = (s) => s.replace(/<[^>]+>/g, '').replace(/&amp;/g,'&').replace(/&lt;/g,'<').replace(/&gt;/g,'>').replace(/&quot;/g,'"').replace(/&#x27;|&#39;/g,"'").replace(/&nbsp;/g,' ').replace(/\s+/g,' ').trim();
  const decodeDdg = (url) => {
    try {
      if (url.startsWith('//')) url = 'https:' + url;
      const u = new URL(url, 'https://duckduckgo.com');
      const real = u.searchParams.get('uddg');
      if (real) return decodeURIComponent(real);
    } catch {}
    return url;
  };
  // Walk title anchors, then look ahead for nearest snippet
  const out = [];
  const reTitle = /<a[^>]*class="[^"]*result__a[^"]*"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/g;
  const reSnippet = /<a[^>]*class="[^"]*result__snippet[^"]*"[^>]*>([\s\S]*?)<\/a>/g;
  const titles = []; let m;
  while ((m = reTitle.exec(html))) titles.push({ pos: m.index, url: decodeDdg(m[1]), title: stripTags(m[2]) });
  const snippets = []; while ((m = reSnippet.exec(html))) snippets.push({ pos: m.index, snippet: stripTags(m[1]) });
  for (const t of titles) {
    const s = snippets.find(s => s.pos > t.pos);
    out.push({ title: t.title, url: t.url, snippet: s ? s.snippet : '' });
    if (out.length >= 10) break;
  }
  return out;
}

async function search(query, opts = {}) {
  const key = cacheKey('SEARCH:' + query, {});
  const hit = readCache(key);
  if (hit) return { ...hit, cached: true };
  let results = [];
  let error = null;
  try {
    const html = await ddgFetch(query);
    results = parseDdgResults(html);
  } catch (e) { error = e.message; }
  const out = { query, results, count: results.length, error, fetchedAt: new Date().toISOString(), cached: false };
  if (results.length) writeCache(key, out);
  return out;
}

// ── search → fetch top N (one-shot research) ─────────────────────────────
async function research(query, opts = {}) {
  const { topN = 3, chatId = 'default' } = opts;
  const s = await search(query);
  const top = s.results.slice(0, topN);
  const fetched = [];
  for (const r of top) {
    try {
      const f = await fetchUrl(r.url, { chatId, screenshot: false });
      fetched.push({ ...r, title: f.title || r.title, text: (f.text || '').slice(0, 4000), status: f.status });
    } catch (e) {
      fetched.push({ ...r, error: e.message });
    }
  }
  return { query, results: fetched, fetchedAt: new Date().toISOString() };
}

module.exports = { fetchUrl, search, research, closeAll };

// ── CLI ──────────────────────────────────────────────────────────────────
if (require.main === module) {
  (async () => {
    const [, , cmd, ...rest] = process.argv;
    try {
      if (cmd === 'fetch') {
        const url = rest[0];
        const out = await fetchUrl(url, { chatId: 'cli' });
        const compact = { ok: out.ok, status: out.status, title: out.title, textLength: out.textLength, screenshotPath: out.screenshotPath, linkCount: (out.links||[]).length, meta: out.meta, textPreview: (out.text||'').slice(0, 600) };
        console.log(JSON.stringify(compact, null, 2));
      } else if (cmd === 'search') {
        const q = rest.join(' ');
        const out = await search(q);
        console.log(JSON.stringify(out, null, 2));
      } else if (cmd === 'research') {
        const q = rest.join(' ');
        const out = await research(q, { topN: 3 });
        console.log(JSON.stringify(out, null, 2));
      } else {
        console.log('Usage:\n  node web-fetcher.js fetch <url>\n  node web-fetcher.js search "<query>"\n  node web-fetcher.js research "<query>"');
      }
    } catch (e) {
      console.error('ERROR:', e.message);
      process.exit(1);
    } finally {
      await closeAll();
    }
  })();
}
