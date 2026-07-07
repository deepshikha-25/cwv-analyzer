#!/usr/bin/env node
/**
 * Site-Wide Core Web Vitals Analyzer
 * ------------------------------------------------------------------
 * Crawls a website's sitemap (or a manual URL list), runs each page
 * through Google's PageSpeed Insights API (real Lighthouse under the
 * hood, no local Chrome/Lighthouse install needed), then AGGREGATES
 * the results across every page to surface site-wide issues -
 * e.g. "unused CSS from /assets/main.css is hurting 18/20 pages"
 * instead of 20 separate, disconnected page reports.
 *
 * Requirements: Node.js 18+ (uses built-in fetch). Zero npm installs.
 *
 * USAGE:
 *   node site-cwv-analyzer.js --url https://example.com [options]
 *
 * OPTIONS:
 *   --url <url>          Base site URL (required). Script will look for
 *                         <url>/sitemap.xml automatically.
 *   --sitemap <url>      Explicit sitemap URL (overrides auto-detect)
 *   --urls-file <path>   Path to a text file with one URL per line
 *                         (use instead of sitemap if you don't have one)
 *   --max-pages <n>      Max number of pages to analyze (default: 20)
 *   --strategy <s>       "mobile", "desktop", or "both" (default: both)
 *   --api-key <key>      PageSpeed Insights API key (optional, but
 *                         strongly recommended - free tier is 1 req/sec
 *                         and 25,000/day without a key you'll get
 *                         throttled fast on a multi-page, multi-strategy run)
 *   --delay <ms>         Delay between API calls in ms (default: 1500)
 *   --out <dir>          Output directory (default: ./cwv-report)
 *
 * EXAMPLES:
 *   node site-cwv-analyzer.js --url https://callawaygolf.com --max-pages 15
 *   node site-cwv-analyzer.js --url https://mysite.com --strategy mobile --api-key AIza...
 *   node site-cwv-analyzer.js --url https://mysite.com --urls-file pages.txt
 *
 * Get a free API key (raises rate limits a lot):
 *   https://developers.google.com/speed/docs/insights/v5/get-started
 * ------------------------------------------------------------------
 */

const fs = require('fs');
const path = require('path');

// ---------------------------------------------------------------
// CLI ARG PARSING
// ---------------------------------------------------------------
function parseArgs(argv) {
  const args = { maxPages: 20, strategy: 'both', delay: 1500, out: './cwv-report' };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const val = argv[i + 1];
    switch (a) {
      case '--url': args.url = val; i++; break;
      case '--sitemap': args.sitemap = val; i++; break;
      case '--urls-file': args.urlsFile = val; i++; break;
      case '--max-pages': args.maxPages = parseInt(val, 10); i++; break;
      case '--strategy': args.strategy = val; i++; break;
      case '--api-key': args.apiKey = val; i++; break;
      case '--delay': args.delay = parseInt(val, 10); i++; break;
      case '--concurrency': args.concurrency = parseInt(val, 10); i++; break;
      case '--out': args.out = val; i++; break;
      case '--psi-html-dir': args.psiHtmlDir = val; i++; break;
      case '--header': {
        if (!args.customHeaders) args.customHeaders = {};
        const idx = val.indexOf(':');
        if (idx > -1) {
          const name = val.slice(0, idx).trim();
          const value = val.slice(idx + 1).trim();
          args.customHeaders[name] = value;
        } else {
          console.warn(`  Ignoring malformed --header value "${val}" (expected "Name: Value")`);
        }
        i++;
        break;
      }
      default: break;
    }
  }
  return args;
}

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

// Runs `worker` over `items` with at most `concurrency` in flight at once,
// instead of one-at-a-time. This is what actually makes multi-page runs
// fast - PSI's rate limit is per-second, not "one request total", so
// running several pages in parallel (with retry-on-429 backing it up)
// gets through a page list several times faster than a strict sequential
// loop with a fixed delay between every single call.
async function runWithConcurrency(items, worker, concurrency, onProgress) {
  const results = new Array(items.length);
  let nextIndex = 0;
  let completed = 0;

  async function runNext() {
    while (nextIndex < items.length) {
      const i = nextIndex++;
      try {
        results[i] = { ok: true, value: await worker(items[i], i) };
      } catch (err) {
        results[i] = { ok: false, error: err };
      }
      completed++;
      if (onProgress) onProgress(completed, items.length, items[i]);
    }
  }

  const workers = Array.from({ length: Math.min(concurrency, items.length) }, () => runNext());
  await Promise.all(workers);
  return results;
}

// ---------------------------------------------------------------
// STEP 1: PAGE DISCOVERY
// ---------------------------------------------------------------
// Many sites (especially retail, behind Akamai/Cloudflare bot protection)
// reject requests that don't look like a real browser. Node's default
// fetch sends no User-Agent, which often gets flagged/blocked (429/403)
// even on the very first request. Sending browser-like headers fixes this
// in most cases without needing any special access.
const BROWSER_HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36',
  'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
  'Accept-Language': 'en-US,en;q=0.9',
};

async function fetchWithRetry(url, options = {}, retries = 2, backoffMs = 2000, extraHeaders = {}) {
  let res;
  for (let attempt = 0; attempt <= retries; attempt++) {
    res = await fetch(url, { headers: { ...BROWSER_HEADERS, ...extraHeaders }, ...options });
    if (res.status !== 429) return res;
    if (attempt < retries) {
      console.warn(`    429 rate-limited, retrying in ${backoffMs / 1000}s... (attempt ${attempt + 1}/${retries})`);
      await sleep(backoffMs);
      backoffMs *= 2;
    }
  }
  return res; // give up, return the last (429) response so caller can handle it
}

async function discoverPagesFromSitemap(sitemapUrl, maxPages, visited = new Set(), extraHeaders = {}) {
  if (visited.has(sitemapUrl)) return [];
  visited.add(sitemapUrl);

  let xml;
  try {
    const res = await fetchWithRetry(sitemapUrl, {}, 2, 2000, extraHeaders);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    xml = await res.text();
  } catch (err) {
    console.warn(`  Could not fetch sitemap at ${sitemapUrl}: ${err.message}`);
    return [];
  }

  // Sitemap index (points to other sitemaps)
  const sitemapRefs = [...xml.matchAll(/<sitemap>[\s\S]*?<loc>(.*?)<\/loc>[\s\S]*?<\/sitemap>/g)].map(m => m[1].trim());
  if (sitemapRefs.length > 0) {
    console.log(`  Found sitemap index with ${sitemapRefs.length} child sitemaps`);
    let urls = [];
    for (const ref of sitemapRefs) {
      if (urls.length >= maxPages) break;
      const childUrls = await discoverPagesFromSitemap(ref, maxPages - urls.length, visited, extraHeaders);
      urls = urls.concat(childUrls);
    }
    return urls.slice(0, maxPages);
  }

  // Regular sitemap with <url><loc>
  const urlMatches = [...xml.matchAll(/<url>[\s\S]*?<loc>(.*?)<\/loc>[\s\S]*?<\/url>/g)].map(m => m[1].trim());
  return urlMatches.slice(0, maxPages);
}

async function discoverPages(args) {
  if (args.urlsFile) {
    const content = fs.readFileSync(args.urlsFile, 'utf-8');
    const urls = content.split('\n').map(l => l.trim()).filter(l => l && !l.startsWith('#'));
    console.log(`Loaded ${urls.length} URLs from ${args.urlsFile}`);
    return urls.slice(0, args.maxPages);
  }

  const sitemapUrl = args.sitemap || `${args.url.replace(/\/$/, '')}/sitemap.xml`;
  console.log(`Looking for sitemap at: ${sitemapUrl}`);
  let urls = await discoverPagesFromSitemap(sitemapUrl, args.maxPages, new Set(), args.customHeaders || {});

  if (urls.length === 0) {
    console.warn('  No sitemap found or sitemap empty. Falling back to homepage only.');
    console.warn('  Tip: use --urls-file pages.txt to supply your own page list.');
    urls = [args.url];
  } else {
    console.log(`  Discovered ${urls.length} page(s) from sitemap`);
  }
  return urls;
}

// ---------------------------------------------------------------
// STEP 2: PAGESPEED INSIGHTS FETCH
// ---------------------------------------------------------------
const PSI_ENDPOINT = 'https://www.googleapis.com/pagespeedonline/v5/runPagespeed';

// Audits that represent "opportunities" (things costing time/bytes) we
// want to track and aggregate site-wide.
const OPPORTUNITY_AUDITS = [
  'render-blocking-resources',
  'unused-css-rules',
  'unused-javascript',
  'unminified-css',
  'unminified-javascript',
  'unminified-warning',
  'modern-image-formats',
  'uses-optimized-images',
  'offscreen-images',
  'uses-text-compression',
  'uses-responsive-images',
  'efficient-animated-content',
  'legacy-javascript',
  'duplicated-javascript',
  'font-display',
  'third-party-summary',
  'total-byte-weight',
  'dom-size',
  'server-response-time',
  'uses-long-cache-ttl',
  'preload-lcp-image',
  'lcp-lazy-loaded',
  'non-composited-animations',
  'unsized-images',
  'viewport',
  'largest-contentful-paint-element',
  'layout-shift-elements',
  'render-blocking-insight',
  'document-latency-insight',
  'network-dependency-tree-insight',
  'forced-reflow-insight',
  'image-delivery-insight',
];

async function analyzePage(url, strategy, apiKey, retries = 3, backoffMs = 2000) {
  const params = new URLSearchParams({ url, strategy });
  params.append('category', 'performance');
  params.append('category', 'accessibility');
  params.append('category', 'best-practices');
  params.append('category', 'seo');
  if (apiKey) params.set('key', apiKey);

  const endpoint = `${PSI_ENDPOINT}?${params.toString()}`;

  for (let attempt = 0; attempt <= retries; attempt++) {
    const res = await fetch(endpoint);
    if (res.ok) {
      const data = await res.json();
      return parsePsiResponse(data, url, strategy);
    }
    if (res.status === 429 && attempt < retries) {
      // Rate limited - back off and retry rather than failing the whole
      // page. This matters much more once requests run concurrently.
      await sleep(backoffMs);
      backoffMs *= 2;
      continue;
    }
    const body = await res.text().catch(() => '');
    throw new Error(`PSI API ${res.status} for ${url} (${strategy}): ${body.slice(0, 200)}`);
  }
}

function parsePsiResponse(data, url, strategy) {
  const lh = data.lighthouseResult;
  if (!lh) throw new Error(`No lighthouseResult for ${url}`);

  const audits = lh.audits;
  const categoryScores = {
    performance: lh.categories.performance ? lh.categories.performance.score * 100 : null,
    accessibility: lh.categories.accessibility ? lh.categories.accessibility.score * 100 : null,
    bestPractices: lh.categories['best-practices'] ? lh.categories['best-practices'].score * 100 : null,
    seo: lh.categories.seo ? lh.categories.seo.score * 100 : null,
  };
  const perfScore = categoryScores.performance;

  // Field data (real user CrUX data) if available - this is the "real" CWV
  const fieldMetrics = data.loadingExperience && data.loadingExperience.metrics
    ? data.loadingExperience.metrics
    : null;

  const metrics = {
    lcp: audits['largest-contentful-paint'] ? audits['largest-contentful-paint'].numericValue : null,
    cls: audits['cumulative-layout-shift'] ? audits['cumulative-layout-shift'].numericValue : null,
    fcp: audits['first-contentful-paint'] ? audits['first-contentful-paint'].numericValue : null,
    tbt: audits['total-blocking-time'] ? audits['total-blocking-time'].numericValue : null,
    si: audits['speed-index'] ? audits['speed-index'].numericValue : null,
    ttfb: audits['server-response-time'] ? audits['server-response-time'].numericValue : null,
    inp: fieldMetrics && fieldMetrics.INTERACTION_TO_NEXT_PAINT
      ? fieldMetrics.INTERACTION_TO_NEXT_PAINT.percentile
      : null,
    fieldLcp: fieldMetrics && fieldMetrics.LARGEST_CONTENTFUL_PAINT_MS
      ? fieldMetrics.LARGEST_CONTENTFUL_PAINT_MS.percentile
      : null,
    fieldCls: fieldMetrics && fieldMetrics.CUMULATIVE_LAYOUT_SHIFT_SCORE
      ? fieldMetrics.CUMULATIVE_LAYOUT_SHIFT_SCORE.percentile / 100
      : null,
  };

  // Collect opportunities with concrete resource URLs + byte/time savings
  // (performance-category audits that name specific files - our unique
  // "shared resource across pages" angle depends on these).
  const opportunities = [];
  for (const auditId of OPPORTUNITY_AUDITS) {
    const audit = audits[auditId];
    if (!audit) continue;
    if (audit.score !== null && audit.score >= 0.9) continue; // passing, skip
    if (!audit.details || !Array.isArray(audit.details.items) || audit.details.items.length === 0) continue;

    const items = audit.details.items.map((item) => ({
      resource: item.url || item.node?.snippet || item.source || null,
      wastedBytes: item.wastedBytes || item.totalBytes || null,
      wastedMs: item.wastedMs || null,
    })).filter(i => i.resource);

    if (items.length > 0) {
      opportunities.push({
        auditId,
        title: audit.title,
        score: audit.score,
        displayValue: audit.displayValue || null,
        items,
      });
    }
  }

  // Collect ALL failing/warning audits across all 4 categories - this is
  // what powers the Lighthouse-style "Diagnostics" list (includes
  // Accessibility/Best Practices/SEO audits that don't have byte-savings,
  // e.g. "Image elements do not have [alt] attributes").
  const categoryByAuditId = {};
  for (const catKey of ['performance', 'accessibility', 'best-practices', 'seo']) {
    const cat = lh.categories[catKey];
    if (!cat || !cat.auditRefs) continue;
    for (const ref of cat.auditRefs) {
      if (!(ref.id in categoryByAuditId)) categoryByAuditId[ref.id] = catKey;
    }
  }

  const diagnostics = [];
  for (const [auditId, audit] of Object.entries(audits)) {
    if (!audit || audit.scoreDisplayMode === 'manual' || audit.scoreDisplayMode === 'notApplicable' || audit.scoreDisplayMode === 'informative') continue;
    if (audit.score === null || audit.score >= 0.9) continue; // passing or non-scored, skip
    const category = categoryByAuditId[auditId] || 'performance';
    diagnostics.push({
      auditId,
      title: audit.title,
      category,
      score: audit.score,
      displayValue: audit.displayValue || null,
    });
  }

  // --- Profiling data (real CPU-time breakdown, not just scores) ---
  // bootup-time: per-script JS parse/compile/execution cost - this is
  // the closest thing to a flamechart's "top consumers" list that PSI
  // exposes without a live DevTools session.
  const scriptProfiles = [];
  const bootupAudit = audits['bootup-time'];
  if (bootupAudit && bootupAudit.details && Array.isArray(bootupAudit.details.items)) {
    for (const item of bootupAudit.details.items) {
      scriptProfiles.push({
        url: item.url,
        total: item.total || 0,
        scripting: item.scripting || 0,
        scriptParseCompile: item.scriptParseCompile || 0,
      });
    }
  }

  // mainthread-work-breakdown: main-thread time by category (Script
  // Evaluation, Style & Layout, Rendering, Painting, GC, Parse HTML...)
  const mainThreadBreakdown = {};
  const breakdownAudit = audits['mainthread-work-breakdown'];
  if (breakdownAudit && breakdownAudit.details && Array.isArray(breakdownAudit.details.items)) {
    for (const item of breakdownAudit.details.items) {
      mainThreadBreakdown[item.groupLabel || item.group] = item.duration || 0;
    }
  }

  return { url, strategy, perfScore, categoryScores, metrics, opportunities, diagnostics, scriptProfiles, mainThreadBreakdown };
}

// ---------------------------------------------------------------
// LOCAL MODE: extract embedded Lighthouse JSON from a saved
// PageSpeed Insights web app page (pagespeed.web.dev "Save As" HTML).
// This is the workaround for sites with bot protection that blocks
// our script's own network calls but not a real logged-in browser:
// run the analysis at pagespeed.web.dev yourself, save the resulting
// page (Cmd/Ctrl+S -> "Webpage, HTML Only"), and point --psi-html-dir
// at the folder containing those saved files. Each file typically
// contains BOTH a mobile and a desktop run embedded in it.
// ---------------------------------------------------------------
function extractLhrBlobsFromPsiHtml(htmlContent) {
  const marker = '{\\n  \\"fetchTime\\"';
  const starts = [];
  let idx = 0;
  while (true) {
    const i = htmlContent.indexOf(marker, idx);
    if (i === -1) break;
    starts.push(i);
    idx = i + 1;
  }

  const lhrList = [];
  for (const braceStart of starts) {
    const quotePos = braceStart - 1;
    if (htmlContent[quotePos] !== '"') continue;
    let i = quotePos + 1;
    const n = htmlContent.length;
    let raw = null;
    while (i < n) {
      const c = htmlContent[i];
      if (c === '\\') { i += 2; continue; }
      if (c === '"') { raw = htmlContent.slice(quotePos + 1, i); break; }
      i++;
    }
    if (raw === null) continue;
    try {
      // raw is the escaped contents of a JSON string; wrap in quotes and
      // parse to unescape (handles \n, \", \u0026, etc.), then parse again
      // since the unescaped result is itself a JSON document (the LHR).
      const unescaped = JSON.parse('"' + raw + '"');
      const lhr = JSON.parse(unescaped);
      lhrList.push(lhr);
    } catch (err) {
      console.warn(`  Could not parse an embedded Lighthouse blob: ${err.message}`);
    }
  }
  return lhrList;
}

function parseLhrDirect(lhr) {
  // Adapts a raw Lighthouse Result (LHR) object - same shape as
  // data.lighthouseResult from the PSI API - into our internal page
  // result shape. No loadingExperience/field data available this way,
  // so INP field metrics will show as unavailable.
  const url = lhr.requestedUrl || lhr.finalUrl;
  const strategy = (lhr.configSettings && lhr.configSettings.formFactor) === 'desktop' ? 'desktop' : 'mobile';
  return parsePsiResponse({ lighthouseResult: lhr, loadingExperience: null }, url, strategy);
}

async function loadResultsFromPsiHtmlDir(dirPath) {
  const files = fs.readdirSync(dirPath).filter(f => f.toLowerCase().endsWith('.html') || f.toLowerCase().endsWith('.htm'));
  if (files.length === 0) {
    console.warn(`  No .html files found in ${dirPath}`);
  }
  const results = [];
  for (const file of files) {
    const fullPath = path.join(dirPath, file);
    console.log(`  Reading ${file}...`);
    const content = fs.readFileSync(fullPath, 'utf-8');
    const lhrBlobs = extractLhrBlobsFromPsiHtml(content);
    if (lhrBlobs.length === 0) {
      console.warn(`    No embedded Lighthouse data found in ${file} - is this a saved pagespeed.web.dev analysis page?`);
      continue;
    }
    for (const lhr of lhrBlobs) {
      try {
        const result = parseLhrDirect(lhr);
        results.push(result);
        console.log(`    Found ${result.strategy} run for ${result.url} (score: ${result.perfScore !== null ? Math.round(result.perfScore) : 'n/a'}/100)`);
      } catch (err) {
        console.warn(`    Failed to parse an embedded result: ${err.message}`);
      }
    }
  }
  return results;
}

// ---------------------------------------------------------------
// STEP 3: SITE-WIDE AGGREGATION
// ---------------------------------------------------------------
function median(nums) {
  const arr = nums.filter(n => n !== null && !isNaN(n)).sort((a, b) => a - b);
  if (arr.length === 0) return null;
  const mid = Math.floor(arr.length / 2);
  return arr.length % 2 !== 0 ? arr[mid] : (arr[mid - 1] + arr[mid]) / 2;
}

// Google's official CWV thresholds (good / needs-improvement / poor)
const THRESHOLDS = {
  lcp: [2500, 4000],       // ms
  cls: [0.1, 0.25],        // unitless
  inp: [200, 500],         // ms
  fcp: [1800, 3000],       // ms
  tbt: [200, 600],         // ms
  ttfb: [800, 1800],       // ms
};

function rateMetric(name, value) {
  if (value === null || value === undefined) return 'no data';
  const [good, poor] = THRESHOLDS[name];
  if (value <= good) return 'good';
  if (value <= poor) return 'needs improvement';
  return 'poor';
}

function aggregate(results) {
  const byStrategy = { mobile: [], desktop: [] };
  for (const r of results) byStrategy[r.strategy].push(r);

  const strategySummaries = {};
  for (const strategy of Object.keys(byStrategy)) {
    const pages = byStrategy[strategy];
    if (pages.length === 0) continue;

    const medians = {
      lcp: median(pages.map(p => p.metrics.lcp)),
      cls: median(pages.map(p => p.metrics.cls)),
      fcp: median(pages.map(p => p.metrics.fcp)),
      tbt: median(pages.map(p => p.metrics.tbt)),
      si: median(pages.map(p => p.metrics.si)),
      ttfb: median(pages.map(p => p.metrics.ttfb)),
      inp: median(pages.map(p => p.metrics.inp)),
      perfScore: median(pages.map(p => p.perfScore)),
      accessibilityScore: median(pages.map(p => p.categoryScores && p.categoryScores.accessibility)),
      bestPracticesScore: median(pages.map(p => p.categoryScores && p.categoryScores.bestPractices)),
      seoScore: median(pages.map(p => p.categoryScores && p.categoryScores.seo)),
    };

    const ratings = {
      lcp: rateMetric('lcp', medians.lcp),
      cls: rateMetric('cls', medians.cls),
      fcp: rateMetric('fcp', medians.fcp),
      tbt: rateMetric('tbt', medians.tbt),
      ttfb: rateMetric('ttfb', medians.ttfb),
      inp: rateMetric('inp', medians.inp),
    };

    strategySummaries[strategy] = { pageCount: pages.length, medians, ratings };
  }

  // --- Cross-page issue aggregation ---
  // Group by auditId, then by resource, counting how many distinct pages
  // each shared resource (e.g. a common CSS/JS bundle) shows up in.
  const issueMap = {}; // auditId -> { title, pagesAffected: Set, resources: { url -> { pages: Set, totalWastedBytes, totalWastedMs } } }

  for (const r of results) {
    for (const opp of r.opportunities) {
      if (!issueMap[opp.auditId]) {
        issueMap[opp.auditId] = { title: opp.title, pagesAffected: new Set(), resources: {} };
      }
      issueMap[opp.auditId].pagesAffected.add(r.url);

      for (const item of opp.items) {
        const key = item.resource;
        if (!issueMap[opp.auditId].resources[key]) {
          issueMap[opp.auditId].resources[key] = { pages: new Set(), totalWastedBytes: 0, totalWastedMs: 0 };
        }
        const bucket = issueMap[opp.auditId].resources[key];
        bucket.pages.add(r.url);
        bucket.totalWastedBytes += item.wastedBytes || 0;
        bucket.totalWastedMs += item.wastedMs || 0;
      }
    }
  }

  const totalPages = new Set(results.map(r => r.url)).size;

  // Build a ranked list of site-wide issues
  const siteWideIssues = Object.entries(issueMap).map(([auditId, data]) => {
    const allResources = Object.entries(data.resources)
      .map(([resource, bucket]) => ({
        resource,
        pagesAffectedCount: bucket.pages.size,
        totalWastedBytes: bucket.totalWastedBytes,
        totalWastedMs: bucket.totalWastedMs,
      }))
      // With only 1 page analyzed, nothing can be "shared across pages" -
      // still show the resource so the recommendation has concrete detail.
      .filter(r => r.pagesAffectedCount > 1 || totalPages === 1)
      .sort((a, b) => b.pagesAffectedCount - a.pagesAffectedCount || b.totalWastedBytes - a.totalWastedBytes);

    const totalWastedBytesAll = allResources.reduce((sum, r) => sum + r.totalWastedBytes, 0);
    const totalWastedMsAll = allResources.reduce((sum, r) => sum + r.totalWastedMs, 0);

    return {
      auditId,
      title: data.title,
      pagesAffected: data.pagesAffected.size,
      affectedPageUrls: Array.from(data.pagesAffected),
      totalPages,
      pctPagesAffected: Math.round((data.pagesAffected.size / totalPages) * 100),
      sharedResources: allResources.slice(0, 8),
      resourceCount: allResources.length,
      totalWastedBytesAll,
      totalWastedMsAll,
    };
  }).sort((a, b) => b.pagesAffected - a.pagesAffected);

  // --- Diagnostics aggregation (all 4 categories, Lighthouse-style) ---
  // Unlike siteWideIssues above (which only covers audits with named
  // resources), this covers every failing audit including pure
  // pass/fail ones from Accessibility/Best Practices/SEO.
  const diagMap = {}; // auditId -> { title, category, pagesAffected: Set, sampleDisplayValue, scores: [] }
  for (const r of results) {
    for (const diag of r.diagnostics) {
      if (!diagMap[diag.auditId]) {
        diagMap[diag.auditId] = { title: diag.title, category: diag.category, pagesAffected: new Set(), sampleDisplayValue: diag.displayValue, scores: [] };
      }
      diagMap[diag.auditId].pagesAffected.add(r.url);
      diagMap[diag.auditId].scores.push(diag.score === null ? 0 : diag.score);
      if (!diagMap[diag.auditId].sampleDisplayValue && diag.displayValue) {
        diagMap[diag.auditId].sampleDisplayValue = diag.displayValue;
      }
    }
  }

  const diagnosticsByCategory = { performance: [], accessibility: [], 'best-practices': [], seo: [] };
  for (const [auditId, data] of Object.entries(diagMap)) {
    const bucket = diagnosticsByCategory[data.category] || diagnosticsByCategory.performance;
    const avgScore = data.scores.reduce((a, b) => a + b, 0) / data.scores.length;
    bucket.push({
      auditId,
      title: data.title,
      pagesAffected: data.pagesAffected.size,
      totalPages,
      pctPagesAffected: Math.round((data.pagesAffected.size / totalPages) * 100),
      displayValue: data.sampleDisplayValue,
      avgScore, // 0 (worst) to <0.9 (still shown); drives severity color
    });
  }
  for (const cat of Object.keys(diagnosticsByCategory)) {
    // Worst score first, tie-broken by how many pages it hits
    diagnosticsByCategory[cat].sort((a, b) => a.avgScore - b.avgScore || b.pagesAffected - a.pagesAffected);
  }

  // --- Profiling aggregation ---
  // Main-thread breakdown: median time per category, per strategy.
  const profilingByStrategy = {};
  for (const strategy of Object.keys(byStrategy)) {
    const pages = byStrategy[strategy];
    if (pages.length === 0) continue;

    const categories = new Set();
    pages.forEach(p => Object.keys(p.mainThreadBreakdown || {}).forEach(c => categories.add(c)));
    const breakdown = {};
    for (const cat of categories) {
      breakdown[cat] = median(pages.map(p => p.mainThreadBreakdown ? p.mainThreadBreakdown[cat] : undefined).filter(v => v !== undefined));
    }

    // Top scripts by total execution time - summed across pages, with a
    // count of how many pages load that same script (the shared-resource
    // angle again: one heavy third-party script loaded site-wide costs
    // far more in aggregate than the per-page number suggests).
    const scriptMap = {}; // url -> { totalTime: sum across pages, pages: Set, scriptParseCompile: sum }
    for (const p of pages) {
      for (const s of (p.scriptProfiles || [])) {
        if (!s.url) continue;
        if (!scriptMap[s.url]) scriptMap[s.url] = { totalTime: 0, scriptParseCompile: 0, pages: new Set() };
        scriptMap[s.url].totalTime += s.total;
        scriptMap[s.url].scriptParseCompile += s.scriptParseCompile;
        scriptMap[s.url].pages.add(p.url);
      }
    }
    const topScripts = Object.entries(scriptMap)
      .map(([url, d]) => ({ url, totalTime: d.totalTime, scriptParseCompile: d.scriptParseCompile, pagesAffected: d.pages.size }))
      .sort((a, b) => b.totalTime - a.totalTime)
      .slice(0, 10);

    profilingByStrategy[strategy] = { breakdown, topScripts };
  }

  return { strategySummaries, siteWideIssues, diagnosticsByCategory, profilingByStrategy, totalPages };
}

// ---------------------------------------------------------------
// STEP 4: RECOMMENDATIONS ENGINE
// ---------------------------------------------------------------
const RECOMMENDATION_LIBRARY = {
  'render-blocking-resources': {
    summary: 'CSS/JS in the document head is blocking first paint until it fully downloads and parses.',
    steps: [
      'Extract critical above-the-fold CSS and inline it directly in <head> (tools: Critical, criticalcss, or your framework\'s built-in extractor - Next.js/Nuxt both ship plugins for this).',
      'Convert the remaining stylesheet(s) to a preload+swap pattern: <link rel="preload" as="style" onload="this.rel=\'stylesheet\'">.',
      'Add defer to any non-critical <script> tags still sitting in <head>.',
      'Re-run Lighthouse and confirm the render-blocking chain in the network waterfall is gone.',
    ],
    effort: 'Medium',
  },
  'unused-css-rules': {
    summary: 'This stylesheet is loaded on every page in the sample but only a fraction of its rules are actually used per page - classic sign of a global, un-purged CSS bundle.',
    steps: [
      'Run PurgeCSS (or Tailwind\'s built-in purge/content config) against your actual template and component file paths.',
      'Split the result into a small critical bundle (inlined) and a deferred bundle for everything else.',
      'Check for legacy CSS left over from a previous redesign or theme - that\'s the usual cause at this file size.',
      'Re-measure "Reduce unused CSS" savings after the purge to confirm the byte reduction.',
    ],
    effort: 'Medium',
  },
  'unused-javascript': {
    summary: 'A shared JS bundle is carrying significantly more code than any single page actually executes.',
    steps: [
      'Run webpack-bundle-analyzer or source-map-explorer against the production build to see what\'s actually inside this bundle.',
      'Introduce route-based code-splitting via dynamic import() so page-specific code isn\'t in the shared chunk.',
      'Move non-critical third-party scripts (chat widgets, personalization, A/B testing SDKs) to load after window.onload via a tag manager instead of bundling them in the critical path.',
      'Remove any dead vendor code the analyzer surfaces that isn\'t referenced anywhere in the current codebase.',
    ],
    effort: 'High',
  },
  'unminified-css': {
    summary: 'CSS is being shipped unminified in production.',
    steps: [
      'Confirm the build is actually running with mode: "production" for this deploy target (staging/preview environments commonly skip this).',
      'Verify css-minimizer-webpack-plugin (or your bundler\'s equivalent) is present in the production build pipeline.',
      'If served via CDN/edge proxy, check whether it has an auto-minify setting that needs enabling.',
    ],
    effort: 'Low',
  },
  'unminified-javascript': {
    summary: 'JavaScript is being shipped unminified in production.',
    steps: [
      'Confirm Terser (or esbuild/SWC\'s minifier) is actually running for this specific build target, not just local production builds.',
      'Check staging/preview deploy configs specifically - they\'re the most common place this gets silently skipped.',
    ],
    effort: 'Low',
  },
  'modern-image-formats': {
    summary: 'Images are being served as JPEG/PNG instead of WebP/AVIF, which cost 25-50% more bytes for the same visual quality.',
    steps: [
      'If images go through a shared CDN/pipeline (Cloudinary, imgix, Next/Image, Sanity), check for an auto-format param (f_auto, auto=format) and enable it - this is a single config change that fixes every page at once.',
      'If images are uploaded manually, add a build-step or CMS-level conversion pass so this doesn\'t recur with every new upload.',
      'Prioritize hero/LCP images first - they have the biggest score impact per file.',
    ],
    effort: 'Low',
  },
  'uses-optimized-images': {
    summary: 'Images are larger than necessary for their display size/quality target.',
    steps: [
      'Enable automatic compression at the CDN/image-pipeline level (sharp, imagemin) rather than fixing assets one at a time.',
      'If images are uploaded manually to a CMS, add compression to the upload pipeline itself.',
    ],
    effort: 'Low',
  },
  'offscreen-images': {
    summary: 'Below-the-fold images are loading immediately instead of being deferred until they\'re near the viewport.',
    steps: [
      'Add loading="lazy" to all below-the-fold <img> tags.',
      'If images render through a shared component/CMS template, make this change once in the component rather than per-page markup.',
    ],
    effort: 'Low',
  },
  'uses-text-compression': {
    summary: 'Text-based assets (HTML/CSS/JS) are being served without compression.',
    steps: [
      'Enable Brotli (preferred) or gzip at the server/CDN layer: nginx "brotli on;", CloudFront compression setting, or Cloudflare\'s auto-minify+Brotli toggle.',
      'This is an infra/config change - no application code should need to change.',
    ],
    effort: 'Low',
  },
  'uses-responsive-images': {
    summary: 'Mobile devices are downloading desktop-resolution images.',
    steps: [
      'Add srcset/sizes attributes so the browser picks an appropriately-sized image per viewport.',
      'If using Next/Image, Gatsby Image, or similar, confirm responsive variants are actually configured - this audit usually means the raw source is being served unscaled.',
    ],
    effort: 'Medium',
  },
  'legacy-javascript': {
    summary: 'Bundles include transpiled/polyfilled code for browsers that make up a negligible share of real traffic.',
    steps: [
      'Check your browserslist/babel target config against actual analytics browser-share data.',
      'Narrow the target list - this removes dead-weight polyfills from every bundle site-wide in one config change.',
    ],
    effort: 'Low',
  },
  'duplicated-javascript': {
    summary: 'The same module is being bundled into multiple chunks, inflating total JS weight.',
    steps: [
      'Run webpack-bundle-analyzer to confirm exactly which module is duplicated.',
      'Webpack: configure optimization.splitChunks to dedupe shared vendor code into a common chunk. Vite/Rollup: check manualChunks.',
    ],
    effort: 'Medium',
  },
  'font-display': {
    summary: 'Custom fonts are causing invisible text while loading (FOIT) instead of showing a fallback immediately.',
    steps: [
      'Add font-display: swap (or optional for non-critical fonts) to every @font-face rule, typically in a shared fonts.css.',
    ],
    effort: 'Low',
  },
  'third-party-summary': {
    summary: 'Third-party scripts (analytics, chat widgets, tag managers, ad tech) are consuming significant main-thread time.',
    steps: [
      'Pull the Lighthouse treemap or third-party breakdown to see which specific scripts cost the most.',
      'Move non-critical ones behind a consent-gated or post-load tag-manager trigger instead of loading them synchronously.',
      'For scripts you don\'t control the loading order of, consider facade/lazy-loading patterns (e.g. load the real chat widget only on user interaction).',
    ],
    effort: 'Medium',
  },
  'total-byte-weight': {
    summary: 'Overall page weight is high across the sample.',
    steps: [
      'Prioritize image optimization and JS bundle size first - they typically account for 70%+ of byte weight on media-heavy ecommerce sites.',
      'Pull the network waterfall for the worst-offending page in the per-page breakdown and work down the list by byte size.',
    ],
    effort: 'Medium',
  },
  'dom-size': {
    summary: 'DOM node count is high across multiple templates, which slows down style recalculation and layout.',
    steps: [
      'Check shared components (product grids, mega-menus, footers) for excessive nesting - especially deeply-nested product-card markup repeated dozens of times per page.',
      'Consider virtualizing long lists (react-window or equivalent) on catalog/grid pages.',
    ],
    effort: 'High',
  },
  'server-response-time': {
    summary: 'TTFB is elevated across the sample - this points at backend/infra, not front-end code.',
    steps: [
      'Check database query time and any N+1 query patterns on the affected route(s).',
      'Confirm HTML responses are edge-cached where possible (not just static assets).',
      'If on serverless, check for cold-start latency.',
    ],
    effort: 'High',
  },
  'uses-long-cache-ttl': {
    summary: 'Static assets have short or missing cache lifetimes, forcing repeat downloads on return visits.',
    steps: [
      'Set longer Cache-Control: max-age on JS/CSS/image/font assets at the CDN or server config.',
      'This is a single header/config change with site-wide effect - no code changes needed.',
    ],
    effort: 'Low',
  },
  'preload-lcp-image': {
    summary: 'The LCP image isn\'t discovered by the browser until late in the loading sequence.',
    steps: [
      'Add <link rel="preload" as="image"> for the LCP image on each affected template type (hero banner, product image, etc.).',
      'Verify it\'s the actual LCP element first using the largest-contentful-paint-element audit before preloading.',
    ],
    effort: 'Low',
  },
  'lcp-lazy-loaded': {
    summary: 'The LCP element itself has loading="lazy" applied, which delays it unnecessarily.',
    steps: [
      'Remove lazy-loading specifically from the above-the-fold hero/LCP image.',
      'Keep loading="lazy" for genuinely below-the-fold images only.',
    ],
    effort: 'Low',
  },
  'non-composited-animations': {
    summary: 'Animations are running on the main thread instead of being handed off to the GPU compositor.',
    steps: [
      'Identify animations using top/left/width/height and convert them to transform/opacity equivalents.',
      'Re-check DevTools\' "Layers" panel to confirm the element now gets its own composited layer.',
    ],
    effort: 'Medium',
  },
  'unsized-images': {
    summary: 'Images without explicit dimensions are causing layout shift as they load.',
    steps: [
      'Add explicit width/height attributes (or CSS aspect-ratio) to all <img> tags so the browser reserves space before the image loads.',
      'This is the most common direct cause of CLS on ecommerce templates with product images.',
    ],
    effort: 'Low',
  },
  'viewport': {
    summary: 'The viewport meta tag is missing or misconfigured.',
    steps: [
      'Add <meta name="viewport" content="width=device-width, initial-scale=1"> to the shared <head> template.',
      'This affects mobile rendering site-wide from a single template change.',
    ],
    effort: 'Low',
  },
  'largest-contentful-paint-element': {
    summary: 'Identifies which specific element is the LCP candidate per template.',
    steps: [
      'Cross-reference with the preload-lcp-image recommendation - usually the fix is preloading or resizing this exact element.',
    ],
    effort: 'Low',
  },
  'layout-shift-elements': {
    summary: 'Specific DOM elements are causing measurable layout shift (often ads, late-loading embeds, or font swaps).',
    steps: [
      'Reserve space for each flagged element with fixed dimensions or CSS aspect-ratio before content loads.',
      'For ad slots specifically, use a fixed-size container regardless of whether an ad has loaded yet.',
    ],
    effort: 'Medium',
  },
  'render-blocking-insight': {
    summary: 'Same underlying issue as render-blocking-resources - Lighthouse\'s newer "Insights" audit surfacing the same chain with more network-waterfall detail.',
    steps: [
      'See the render-blocking-resources recommendation above - same fix applies.',
    ],
    effort: 'Medium',
  },
  'document-latency-insight': {
    summary: 'The initial HTML document itself is arriving slowly (not sub-resources).',
    steps: [
      'Check TTFB and redirect chains for the document request specifically.',
      'Look for an unnecessary redirect hop (e.g. non-www to www, or http to https happening server-side instead of at the CDN edge).',
      'Confirm the HTML response itself is edge-cached where your caching strategy allows it.',
    ],
    effort: 'High',
  },
  'network-dependency-tree-insight': {
    summary: 'Deep request chains (A loads B loads C before rendering can proceed) are adding latency.',
    steps: [
      'Map the dependency chain from the Lighthouse network waterfall.',
      'Preload deep resources that are discovered late, or inline small critical ones instead of letting the browser discover them sequentially.',
    ],
    effort: 'Medium',
  },
  'forced-reflow-insight': {
    summary: 'JavaScript is reading a layout property immediately after writing a DOM change, forcing a synchronous layout recalculation ("layout thrashing").',
    steps: [
      'Identify the offending code via the Lighthouse trace (usually calls to offsetHeight, getBoundingClientRect, etc. right after a DOM write).',
      'Batch all DOM reads together, then all DOM writes together, instead of interleaving them.',
    ],
    effort: 'High',
  },
  'image-delivery-insight': {
    summary: 'Consolidated image-delivery audit combining format, compression, and sizing issues.',
    steps: [
      'See modern-image-formats and uses-responsive-images recommendations above - same underlying fixes apply.',
    ],
    effort: 'Medium',
  },
};

const DEFAULT_RECOMMENDATION = {
  summary: 'Review this audit\'s individual page results for specific guidance.',
  steps: ['Check the per-page Lighthouse output for this audit\'s detail panel.'],
  effort: 'Medium',
};


function fmtBytesShort(v) { return v ? `${(v / 1024).toFixed(0)} KB` : null; }

function priorityLabel(pct) {
  if (pct >= 70) return 'High';
  if (pct >= 40) return 'Medium';
  return 'Low';
}

function buildRecommendations(aggregated) {
  const recs = [];
  for (const issue of aggregated.siteWideIssues) {
    const lib = RECOMMENDATION_LIBRARY[issue.auditId] || DEFAULT_RECOMMENDATION;
    const totalSavings = issue.totalWastedBytesAll
      ? fmtBytesShort(issue.totalWastedBytesAll)
      : (issue.totalWastedMsAll ? fmtMs(issue.totalWastedMsAll) : null);
    recs.push({
      priority: issue.pctPagesAffected,
      priorityLabel: priorityLabel(issue.pctPagesAffected),
      effort: lib.effort,
      auditId: issue.auditId,
      title: issue.title,
      pagesAffected: issue.pagesAffected,
      affectedPageUrls: issue.affectedPageUrls,
      totalPages: issue.totalPages,
      pctPagesAffected: issue.pctPagesAffected,
      summary: lib.summary,
      steps: lib.steps,
      totalSavings,
      resourceCount: issue.resourceCount,
      topSharedResources: issue.sharedResources,
    });
  }
  return recs.sort((a, b) => b.priority - a.priority);
}

// ---------------------------------------------------------------
// STEP 5: REPORT GENERATION
// ---------------------------------------------------------------
function fmtMs(v) { return v === null ? 'n/a' : `${Math.round(v)} ms`; }
function fmtScore(v) { return v === null ? 'n/a' : v.toFixed(3); }
function fmtBytes(v) { return v ? `${(v / 1024).toFixed(0)} KB` : ''; }

function generateMarkdownReport(aggregated, recommendations, meta) {
  let md = `# Site-Wide Core Web Vitals Report\n\n`;
  md += `**Site:** ${meta.url}\n`;
  md += `**Pages analyzed:** ${aggregated.totalPages}\n`;
  md += `**Generated:** ${new Date().toISOString()}\n\n`;
  md += `---\n\n`;

  md += `## Core Web Vitals Summary (median across all pages)\n\n`;
  for (const strategy of Object.keys(aggregated.strategySummaries)) {
    const s = aggregated.strategySummaries[strategy];
    md += `### ${strategy[0].toUpperCase()}${strategy.slice(1)} (${s.pageCount} pages)\n\n`;
    md += `| Metric | Value | Rating |\n|---|---|---|\n`;
    md += `| Performance Score | ${s.medians.perfScore !== null ? Math.round(s.medians.perfScore) : 'n/a'}/100 | - |\n`;
    md += `| LCP (Largest Contentful Paint) | ${fmtMs(s.medians.lcp)} | ${s.ratings.lcp} |\n`;
    md += `| CLS (Cumulative Layout Shift) | ${fmtScore(s.medians.cls)} | ${s.ratings.cls} |\n`;
    md += `| INP (Interaction to Next Paint)${s.medians.inp === null ? ' *(field data unavailable — needs sufficient real-user traffic)*' : ''} | ${fmtMs(s.medians.inp)} | ${s.ratings.inp} |\n`;
    md += `| FCP (First Contentful Paint) | ${fmtMs(s.medians.fcp)} | ${s.ratings.fcp} |\n`;
    md += `| TBT (Total Blocking Time, lab proxy for INP) | ${fmtMs(s.medians.tbt)} | ${s.ratings.tbt} |\n`;
    md += `| TTFB (Time to First Byte) | ${fmtMs(s.medians.ttfb)} | ${s.ratings.ttfb} |\n`;
    md += `\n`;
  }

  md += `---\n\n## Site-Wide Recommendations (ranked by % of pages affected)\n\n`;
  md += `These issues showed up across multiple pages, meaning the fix is likely a single shared file, template, or config — not something to fix page-by-page.\n\n`;

  recommendations.forEach((rec, idx) => {
    md += `### ${idx + 1}. ${rec.title} — affects ${rec.pagesAffected}/${rec.totalPages} pages (${rec.pctPagesAffected}%)\n\n`;
    md += `**Recommendation:** ${rec.guidance}\n\n`;
    if (rec.topSharedResources.length > 0) {
      md += `**Shared resources causing this (fix once, benefit everywhere):**\n\n`;
      md += `| Resource | Pages Affected | Potential Savings |\n|---|---|---|\n`;
      for (const res of rec.topSharedResources) {
        const savings = res.totalWastedBytes ? fmtBytes(res.totalWastedBytes) : (res.totalWastedMs ? fmtMs(res.totalWastedMs) : '-');
        md += `| \`${res.resource}\` | ${res.pagesAffectedCount} | ${savings} |\n`;
      }
      md += `\n`;
    }
  });

  return md;
}

// ---------------------------------------------------------------
// HTML REPORT (Lighthouse-style: circular gauges, color-coded
// metrics, expandable recommendation cards, per-page breakdown)
// ---------------------------------------------------------------
// Some Lighthouse audit titles/displayValues contain literal HTML tag
// names (e.g. "`<html>` element does not have a [lang] attribute" -
// common in Accessibility/SEO audits). Inserted unescaped, the browser
// reads that as an actual <html> tag and treats it as the start of a
// new document, silently truncating everything rendered after it.
// Escaping every piece of dynamic text before interpolation fixes this.
function escapeHtml(str) {
  if (str === null || str === undefined) return '';
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function scoreColorVar(score) {
  if (score === null || score === undefined) return 'var(--text-muted)';
  if (score >= 90) return 'var(--good)';
  if (score >= 50) return 'var(--average)';
  return 'var(--poor)';
}

function ratingColorVar(rating) {
  if (rating === 'good') return 'var(--good)';
  if (rating === 'needs improvement') return 'var(--average)';
  if (rating === 'poor') return 'var(--poor)';
  return 'var(--text-muted)';
}

function gaugeSvg(score, size = 132) {
  const stroke = 10;
  const radius = size / 2 - stroke;
  const circumference = 2 * Math.PI * radius;
  const pct = score === null ? 0 : Math.max(0, Math.min(100, score)) / 100;
  const offset = circumference * (1 - pct);
  const color = scoreColorVar(score);
  const label = score === null ? 'n/a' : Math.round(score);
  return `
  <svg width="${size}" height="${size}" viewBox="0 0 ${size} ${size}" class="gauge">
    <circle cx="${size / 2}" cy="${size / 2}" r="${radius}" fill="none" stroke="var(--border)" stroke-width="${stroke}"/>
    <circle cx="${size / 2}" cy="${size / 2}" r="${radius}" fill="none" stroke="${color}" stroke-width="${stroke}"
      stroke-linecap="round" stroke-dasharray="${circumference}" stroke-dashoffset="${offset}"
      transform="rotate(-90 ${size / 2} ${size / 2})" class="gauge-arc"/>
    <text x="50%" y="50%" dominant-baseline="central" text-anchor="middle" class="gauge-label" fill="${color}">${label}</text>
  </svg>`;
}

function categoryLabel(cat) {
  return { performance: 'Performance', accessibility: 'Accessibility', 'best-practices': 'Best Practices', seo: 'SEO' }[cat] || cat;
}

function miniCircleSvg(score, size = 60) {
  const stroke = 4;
  const radius = size / 2 - stroke;
  const circumference = 2 * Math.PI * radius;
  const pct = score === null ? 0 : Math.max(0, Math.min(100, score)) / 100;
  const offset = circumference * (1 - pct);
  const color = scoreColorVar(score);
  const label = score === null ? '–' : Math.round(score);
  return `
  <svg width="${size}" height="${size}" viewBox="0 0 ${size} ${size}">
    <circle cx="${size / 2}" cy="${size / 2}" r="${radius}" fill="none" stroke="var(--border)" stroke-width="${stroke}"/>
    <circle cx="${size / 2}" cy="${size / 2}" r="${radius}" fill="none" stroke="${color}" stroke-width="${stroke}"
      stroke-linecap="round" stroke-dasharray="${circumference}" stroke-dashoffset="${offset}"
      transform="rotate(-90 ${size / 2} ${size / 2})"/>
    <text x="50%" y="50%" dominant-baseline="central" text-anchor="middle" font-family="var(--font-display)" font-weight="700" font-size="${size * 0.32}" fill="${color}">${label}</text>
  </svg>`;
}

function metricRowHtml(name, label, value, rating, note = '') {
  return `
    <div class="metric-row">
      <div class="metric-name">${label}${note ? `<span class="metric-note">${note}</span>` : ''}</div>
      <div class="metric-value">${value}</div>
      <div class="metric-pill" style="--pill-color: ${ratingColorVar(rating)}">${rating}</div>
    </div>`;
}

// Segmented gauge bar matching PSI's field-data slider view: a green
// (good) / orange (needs improvement) / red (poor) track with a pin
// marker positioned at the actual value. The visual scale runs from 0
// to 1.5x the "poor" threshold, same proportions PSI itself uses.
function gaugeBarHtml(metricKey, value, formattedValue) {
  const [good, poor] = THRESHOLDS[metricKey];
  const scaleMax = poor * 1.5;
  const goodPct = (good / scaleMax) * 100;
  const poorPct = (poor / scaleMax) * 100;
  const okPct = 100 - goodPct - (100 - poorPct);
  const rating = rateMetric(metricKey, value);
  const dotColor = ratingColorVar(rating);
  const pinPct = value === null ? null : Math.max(1, Math.min(99, (value / scaleMax) * 100));

  return `
    <div class="gauge-metric">
      <div class="gauge-metric-label"><span class="gauge-dot" style="background:${dotColor}"></span>${METRIC_LABELS[metricKey]}</div>
      <div class="gauge-metric-value" style="color:${dotColor}">${formattedValue}</div>
      <div class="gauge-track">
        <div class="gauge-seg" style="width:${goodPct}%; background:var(--good);"></div>
        <div class="gauge-seg" style="width:${okPct}%; background:var(--average);"></div>
        <div class="gauge-seg" style="width:${100 - goodPct - okPct}%; background:var(--poor);"></div>
        ${pinPct !== null ? `<div class="gauge-pin" style="left:${pinPct}%"></div>` : ''}
      </div>
    </div>`;
}

const METRIC_LABELS = {
  lcp: 'Largest Contentful Paint (LCP)',
  inp: 'Interaction to Next Paint (INP)',
  cls: 'Cumulative Layout Shift (CLS)',
  fcp: 'First Contentful Paint (FCP)',
  ttfb: 'Time to First Byte (TTFB)',
};

// A single diagnostic row styled like Lighthouse's audit list: a
// triangle marker, the audit title, and a right-aligned "cost" - either
// the sample displayValue (e.g. "Est savings of 327 KiB") from an
// individual page, or (for our site-wide rollup) how many pages it hits.
// Severity color follows real Lighthouse convention (score-based:
// <0.5 = poor/red, 0.5-0.89 = needs improvement/orange), not page count -
// otherwise everything looks equally "bad" when only 1-2 pages are analyzed.
function diagnosticRowHtml(diag) {
  const severity = diag.avgScore < 0.5 ? 'var(--poor)' : 'var(--average)';
  const costText = diag.displayValue ? escapeHtml(diag.displayValue) : `${diag.pagesAffected}/${diag.totalPages} pages`;
  return `
    <div class="diag-row">
      <svg class="diag-triangle" width="12" height="11" viewBox="0 0 12 11"><path d="M6 0L12 11H0Z" fill="${severity}"/></svg>
      <span class="diag-title">${escapeHtml(diag.title)}</span>
      <span class="diag-cost" style="color:${severity}">${costText}</span>
      <span class="diag-badge">${diag.pctPagesAffected}% of pages</span>
    </div>`;
}

const PROFILING_CATEGORY_COLORS = {
  'Script Evaluation': '#4F46E5',
  'Style & Layout': '#0F6E6A',
  'Rendering': '#FFA400',
  'Painting': '#FF4E42',
  'Parse HTML & CSS': '#8B5CF6',
  'Script Parsing & Compilation': '#0EA5E9',
  'Garbage Collection': '#94A3B8',
  'Other': '#B4B3AE',
};
function profilingCategoryColor(name) {
  return PROFILING_CATEGORY_COLORS[name] || '#B4B3AE';
}

function buildProfilingHtml(profiling) {
  const entries = Object.entries(profiling.breakdown || {}).filter(([, v]) => v && v > 0).sort((a, b) => b[1] - a[1]);
  const total = entries.reduce((sum, [, v]) => sum + v, 0);
  if (entries.length === 0 && profiling.topScripts.length === 0) return '';

  const barSegments = entries.map(([name, val]) => {
    const pct = total > 0 ? (val / total) * 100 : 0;
    return `<div style="width:${pct}%; background:${profilingCategoryColor(name)};" title="${name}: ${fmtMs(val)}"></div>`;
  }).join('');

  const legendItems = entries.map(([name, val]) => `
    <div class="profile-legend-item">
      <span class="profile-swatch" style="background:${profilingCategoryColor(name)}"></span>
      <span class="profile-legend-label">${name}</span>
      <span class="profile-legend-value">${fmtMs(val)}</span>
    </div>`).join('');

  const scriptRows = profiling.topScripts.map(s => `
    <tr>
      <td class="mono">${escapeHtml(s.url)}</td>
      <td>${fmtMs(s.totalTime)}</td>
      <td>${fmtMs(s.scriptParseCompile)}</td>
      <td>${s.pagesAffected}</td>
    </tr>`).join('');

  return `
    <div class="profiling-block">
      <div class="diagnostics-label">Main-Thread Profiling <span>(median CPU time by category, real trace data)</span></div>
      ${entries.length > 0 ? `
      <div class="profile-bar">${barSegments}</div>
      <div class="profile-legend">${legendItems}</div>` : ''}
      ${scriptRows ? `
      <div class="diagnostics-label" style="margin-top:24px;">Top JS Files by Execution Cost <span>(summed across analyzed pages)</span></div>
      <table class="rec-table">
        <thead><tr><th>Script</th><th>Total time</th><th>Parse/Compile</th><th>Pages loading it</th></tr></thead>
        <tbody>${scriptRows}</tbody>
      </table>` : ''}
    </div>`;
}

function assessmentCell(value, rating) {
  if (value === undefined) return `<td class="cwv-na">&ndash;</td>`;
  const color = ratingColorVar(rating);
  return `<td><span class="cwv-value" style="color:${color}">${value}</span><span class="cwv-rating-pill" style="--pill-color:${color}">${rating}</span></td>`;
}

function buildCwvAssessmentTableHtml(aggregated) {
  const mobile = aggregated.strategySummaries.mobile;
  const desktop = aggregated.strategySummaries.desktop;
  if (!mobile && !desktop) return '';

  const rows = [
    { label: 'Largest Contentful Paint', sub: 'LCP', threshold: '\u2264 2.5s good \u00b7 \u2264 4s needs improvement',
      m: mobile ? [fmtMs(mobile.medians.lcp), mobile.ratings.lcp] : undefined,
      d: desktop ? [fmtMs(desktop.medians.lcp), desktop.ratings.lcp] : undefined },
    { label: 'Cumulative Layout Shift', sub: 'CLS', threshold: '\u2264 0.1 good \u00b7 \u2264 0.25 needs improvement',
      m: mobile ? [fmtScore(mobile.medians.cls), mobile.ratings.cls] : undefined,
      d: desktop ? [fmtScore(desktop.medians.cls), desktop.ratings.cls] : undefined },
    { label: 'Interaction to Next Paint', sub: 'INP', threshold: '\u2264 200ms good \u00b7 \u2264 500ms needs improvement',
      m: mobile ? [fmtMs(mobile.medians.inp), mobile.ratings.inp] : undefined,
      d: desktop ? [fmtMs(desktop.medians.inp), desktop.ratings.inp] : undefined },
    { label: 'First Contentful Paint', sub: 'FCP', threshold: '\u2264 1.8s good \u00b7 \u2264 3s needs improvement',
      m: mobile ? [fmtMs(mobile.medians.fcp), mobile.ratings.fcp] : undefined,
      d: desktop ? [fmtMs(desktop.medians.fcp), desktop.ratings.fcp] : undefined },
    { label: 'Total Blocking Time', sub: 'TBT (lab proxy for INP)', threshold: '\u2264 200ms good \u00b7 \u2264 600ms needs improvement',
      m: mobile ? [fmtMs(mobile.medians.tbt), mobile.ratings.tbt] : undefined,
      d: desktop ? [fmtMs(desktop.medians.tbt), desktop.ratings.tbt] : undefined },
    { label: 'Time to First Byte', sub: 'TTFB', threshold: '\u2264 800ms good \u00b7 \u2264 1.8s needs improvement',
      m: mobile ? [fmtMs(mobile.medians.ttfb), mobile.ratings.ttfb] : undefined,
      d: desktop ? [fmtMs(desktop.medians.ttfb), desktop.ratings.ttfb] : undefined },
  ];

  const bodyRows = rows.map(r => `
    <tr>
      <td class="cwv-metric-cell"><span class="cwv-metric-name">${r.label}</span><span class="cwv-metric-sub">${r.sub}</span></td>
      ${r.m ? assessmentCell(r.m[0], r.m[1]) : `<td class="cwv-na">&ndash;</td>`}
      ${r.d ? assessmentCell(r.d[0], r.d[1]) : `<td class="cwv-na">&ndash;</td>`}
      <td class="cwv-threshold">${r.threshold}</td>
    </tr>`).join('');

  return `
  <section>
    <h2 style="margin-bottom:16px;">Core Web Vitals Assessment</h2>
    <table class="cwv-assessment-table">
      <thead>
        <tr>
          <th>Metric</th>
          <th>Mobile ${mobile ? `<span class="cwv-score-badge" style="--pill-color:${scoreColorVar(mobile.medians.perfScore)}">${Math.round(mobile.medians.perfScore)}</span>` : ''}</th>
          <th>Desktop ${desktop ? `<span class="cwv-score-badge" style="--pill-color:${scoreColorVar(desktop.medians.perfScore)}">${Math.round(desktop.medians.perfScore)}</span>` : ''}</th>
          <th>Threshold</th>
        </tr>
      </thead>
      <tbody>${bodyRows}</tbody>
    </table>
  </section>`;
}

function generateHtmlReport(aggregated, recommendations, meta, results) {
  const strategies = Object.keys(aggregated.strategySummaries);
  const CATS = ['performance', 'accessibility', 'best-practices', 'seo'];

  const sectionsHtml = strategies.map((strategy) => {
    const s = aggregated.strategySummaries[strategy];
    const catScoreOf = { performance: s.medians.perfScore, accessibility: s.medians.accessibilityScore, 'best-practices': s.medians.bestPracticesScore, seo: s.medians.seoScore };

    const categoryStripHtml = CATS.map(cat => `
      <a class="cat-mini" href="#${strategy}-${cat}">
        ${miniCircleSvg(catScoreOf[cat])}
        <span>${categoryLabel(cat)}</span>
      </a>`).join('');

    // Core Web Vitals Assessment: Passed only if LCP, INP (when available),
    // and CLS are all "good" - same bar PSI itself uses for the verdict.
    const cwvRatings = [s.ratings.lcp, s.ratings.cls];
    if (s.medians.inp !== null) cwvRatings.push(s.ratings.inp);
    const cwvPassed = cwvRatings.every(r => r === 'good');
    const assessmentColor = cwvPassed ? 'var(--good)' : 'var(--poor)';

    const cwvAssessmentHtml = `
      <div class="cwv-assessment">
        <div class="cwv-assessment-badge" style="background:color-mix(in srgb, ${assessmentColor} 12%, white); color:${assessmentColor}">
          Core Web Vitals Assessment: ${cwvPassed ? 'Passed' : 'Failed'}
        </div>
      </div>
      <div class="gauge-grid">
        ${gaugeBarHtml('lcp', s.medians.lcp, fmtMs(s.medians.lcp))}
        ${s.medians.inp !== null ? gaugeBarHtml('inp', s.medians.inp, fmtMs(s.medians.inp)) : `
        <div class="gauge-metric">
          <div class="gauge-metric-label"><span class="gauge-dot" style="background:var(--text-muted)"></span>${METRIC_LABELS.inp}</div>
          <div class="gauge-metric-value" style="color:var(--text-muted)">no field data</div>
        </div>`}
        ${gaugeBarHtml('cls', s.medians.cls, fmtScore(s.medians.cls))}
      </div>
      <div class="diagnostics-label" style="margin-top:20px;">Other Notable Metrics</div>
      <div class="gauge-grid">
        ${gaugeBarHtml('fcp', s.medians.fcp, fmtMs(s.medians.fcp))}
        ${gaugeBarHtml('ttfb', s.medians.ttfb, fmtMs(s.medians.ttfb))}
      </div>`;

    const metricsGridHtml = `
      ${cwvAssessmentHtml}
      <div class="metrics-grid" style="margin-top:24px;">
        <div class="metric-cell"><div class="metric-cell-label">Total Blocking Time</div><div class="metric-cell-value" style="color:${ratingColorVar(s.ratings.tbt)}">${fmtMs(s.medians.tbt)}</div></div>
        <div class="metric-cell"><div class="metric-cell-label">Speed Index</div><div class="metric-cell-value">${fmtMs(s.medians.si)}</div></div>
      </div>`;

    const profiling = aggregated.profilingByStrategy[strategy];
    const profilingHtml = profiling ? buildProfilingHtml(profiling) : '';

    const categoryBlocksHtml = CATS.map(cat => {
      const score = catScoreOf[cat];
      const diags = (aggregated.diagnosticsByCategory[cat] || []).slice(0, 12);
      return `
      <div class="category-block" id="${strategy}-${cat}">
        <div class="category-head">
          ${miniCircleSvg(score, 84)}
          <div>
            <h3>${categoryLabel(cat)}</h3>
            <span class="page-count">${s.pageCount} page${s.pageCount !== 1 ? 's' : ''} analyzed &middot; median score</span>
          </div>
        </div>
        ${cat === 'performance' ? metricsGridHtml : ''}
        ${cat === 'performance' ? profilingHtml : ''}
        ${diags.length > 0 ? `
        <div class="diagnostics-label">Diagnostics <span>(site-wide, ranked by % of pages affected)</span></div>
        <div class="diag-list">
          ${diags.map(diagnosticRowHtml).join('')}
        </div>` : `<div class="diag-list diag-empty">No significant issues found across analyzed pages for this category.</div>`}
      </div>`;
    }).join('');

    return `
    <section class="strategy-section">
      <div class="strategy-title-row">
        <h2>${strategy[0].toUpperCase()}${strategy.slice(1)}</h2>
        <span class="page-count">${s.pageCount} page${s.pageCount !== 1 ? 's' : ''} analyzed</span>
      </div>
      <nav class="category-strip">${categoryStripHtml}</nav>
      ${categoryBlocksHtml}
    </section>`;
  }).join('\n');

  const priorityBadgeColor = { High: 'var(--poor)', Medium: 'var(--average)', Low: 'var(--good)' };
  const effortBadgeColor = { High: 'var(--poor)', Medium: 'var(--average)', Low: 'var(--good)' };

  const recommendationsHtml = recommendations.map((rec, idx) => {
    const barColor = rec.pctPagesAffected >= 70 ? 'var(--poor)' : rec.pctPagesAffected >= 40 ? 'var(--average)' : 'var(--good)';
    const resourceRows = rec.topSharedResources.map(r => {
      const savings = r.totalWastedBytes ? fmtBytes(r.totalWastedBytes) : (r.totalWastedMs ? fmtMs(r.totalWastedMs) : '\u2013');
      return `
        <tr>
          <td class="mono">${escapeHtml(r.resource)}</td>
          <td>${r.pagesAffectedCount}</td>
          <td>${savings}</td>
        </tr>`;
    }).join('\n');

    const stepsHtml = (rec.steps || []).map((step, i) => `
      <li><span class="step-num">${i + 1}</span><span class="step-text">${escapeHtml(step)}</span></li>`).join('');

    const affectedPagesHtml = (rec.affectedPageUrls || []).map(u => `<li class="mono">${escapeHtml(u)}</li>`).join('');

    return `
    <details class="rec-card" ${idx < 3 ? 'open' : ''}>
      <summary>
        <span class="rec-rank">${String(idx + 1).padStart(2, '0')}</span>
        <span class="rec-title">${escapeHtml(rec.title)}</span>
        <span class="rec-impact">${rec.pagesAffected}/${rec.totalPages} pages</span>
        <div class="rec-bar-track"><div class="rec-bar-fill" style="width:${rec.pctPagesAffected}%; background:${barColor}"></div></div>
        <span class="rec-pct">${rec.pctPagesAffected}%</span>
      </summary>
      <div class="rec-body">
        <div class="rec-badges">
          <span class="rec-badge" style="--pill-color:${priorityBadgeColor[rec.priorityLabel]}">Priority: ${rec.priorityLabel}</span>
          <span class="rec-badge" style="--pill-color:${effortBadgeColor[rec.effort]}">Effort: ${rec.effort}</span>
          ${rec.totalSavings ? `<span class="rec-badge" style="--pill-color:var(--accent)">Est. total savings: ${rec.totalSavings}</span>` : ''}
          ${rec.resourceCount ? `<span class="rec-badge" style="--pill-color:var(--text-muted)">${rec.resourceCount} resource${rec.resourceCount !== 1 ? 's' : ''} flagged</span>` : ''}
        </div>
        <p class="rec-summary">${escapeHtml(rec.summary)}</p>
        ${stepsHtml ? `
        <div class="rec-steps-label">Action steps</div>
        <ol class="rec-steps">${stepsHtml}</ol>` : ''}
        ${resourceRows ? `
        <div class="rec-steps-label">Specific resources responsible</div>
        <table class="rec-table">
          <thead><tr><th>Shared resource</th><th>Pages affected</th><th>Potential savings</th></tr></thead>
          <tbody>${resourceRows}</tbody>
        </table>` : ''}
        ${affectedPagesHtml ? `
        <details class="rec-pages-toggle">
          <summary>Affected pages (${rec.affectedPageUrls.length})</summary>
          <ul class="rec-pages-list">${affectedPagesHtml}</ul>
        </details>` : ''}
      </div>
    </details>`;
  }).join('\n');

  const pageRows = results.map(r => {
    const color = scoreColorVar(r.perfScore);
    const lcpRating = rateMetric('lcp', r.metrics.lcp);
    const clsRating = rateMetric('cls', r.metrics.cls);
    const inpRating = rateMetric('inp', r.metrics.inp);
    const ttfbRating = rateMetric('ttfb', r.metrics.ttfb);
    const tbtRating = rateMetric('tbt', r.metrics.tbt);
    return `
      <tr>
        <td class="mono url-cell">${escapeHtml(r.url)}</td>
        <td class="strategy-cell">${r.strategy}</td>
        <td><span class="score-chip" style="--chip-color:${color}">${r.perfScore !== null ? Math.round(r.perfScore) : 'n/a'}</span></td>
        <td style="color:${ratingColorVar(lcpRating)}">${fmtMs(r.metrics.lcp)}</td>
        <td style="color:${ratingColorVar(inpRating)}">${fmtMs(r.metrics.inp)}</td>
        <td style="color:${ratingColorVar(clsRating)}">${fmtScore(r.metrics.cls)}</td>
        <td style="color:${ratingColorVar(ttfbRating)}">${fmtMs(r.metrics.ttfb)}</td>
        <td style="color:${ratingColorVar(tbtRating)}">${fmtMs(r.metrics.tbt)}</td>
      </tr>`;
  }).join('\n');

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>Core Web Vitals Report \u2014 ${escapeHtml(meta.url)}</title>
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Space+Grotesk:wght@500;600;700&family=Inter:wght@400;500;600&family=IBM+Plex+Mono:wght@400;500&display=swap" rel="stylesheet">
<style>
  :root {
    --bg: #F6F6F3;
    --surface: #FFFFFF;
    --border: #E3E2DD;
    --text: #16151A;
    --text-muted: #6B6A70;
    --accent: #0F6E6A;
    --accent-soft: #E4F2F1;
    --good: #0CCE6A;
    --average: #FFA400;
    --poor: #FF4E42;
    --font-display: 'Space Grotesk', sans-serif;
    --font-body: 'Inter', system-ui, sans-serif;
    --font-mono: 'IBM Plex Mono', ui-monospace, monospace;
  }
  * { box-sizing: border-box; }
  body { margin: 0; background: var(--bg); color: var(--text); font-family: var(--font-body); line-height: 1.5; }
  .wrap { max-width: 980px; margin: 0 auto; padding: 48px 24px 96px; }
  .url-bar {
    display: flex; align-items: center; gap: 10px; background: var(--surface); border: 1px solid var(--border);
    border-radius: 999px; padding: 10px 18px; margin-bottom: 24px; font-family: var(--font-mono); font-size: 13px;
    color: var(--text-muted); box-shadow: 0 1px 2px rgba(22,21,26,0.04);
  }
  .url-bar .lock { color: var(--accent); font-size: 14px; }
  header.report-header {
    display: flex; justify-content: space-between; align-items: flex-end; flex-wrap: wrap; gap: 16px;
    border-bottom: 2px solid var(--text); padding-bottom: 20px; margin-bottom: 40px;
  }
  header.report-header h1 { font-family: var(--font-display); font-size: 28px; margin: 0 0 6px; letter-spacing: -0.01em; }
  header.report-header .site-url { font-family: var(--font-mono); color: var(--accent); font-size: 15px; }
  header.report-header .meta { text-align: right; color: var(--text-muted); font-size: 13px; }
  .eyebrow { font-family: var(--font-mono); font-size: 11px; text-transform: uppercase; letter-spacing: 0.12em; color: var(--accent); margin-bottom: 6px; display: block; }
  section { margin-bottom: 48px; }
  h2 { font-family: var(--font-display); font-size: 20px; margin: 0; }
  .strategy-title-row { display: flex; justify-content: space-between; align-items: baseline; margin-bottom: 20px; }
  .page-count { font-size: 12px; color: var(--text-muted); font-family: var(--font-mono); }
  .category-strip {
    display: flex; justify-content: space-around; gap: 12px; background: var(--surface); border: 1px solid var(--border);
    border-radius: 12px; padding: 16px 8px; margin-bottom: 24px; box-shadow: 0 1px 3px rgba(22,21,26,0.05);
  }
  .cat-mini { display: flex; flex-direction: column; align-items: center; gap: 6px; text-decoration: none; color: var(--text); font-size: 12px; font-weight: 500; padding: 6px 10px; border-radius: 10px; transition: background 0.15s ease; }
  .cat-mini:hover { background: var(--accent-soft); }
  .category-block { background: var(--surface); border: 1px solid var(--border); border-radius: 12px; padding: 28px; margin-bottom: 16px; scroll-margin-top: 20px; box-shadow: 0 1px 3px rgba(22,21,26,0.05); }
  .category-head { display: flex; align-items: center; gap: 18px; margin-bottom: 20px; }
  .category-head h3 { font-family: var(--font-display); font-size: 18px; margin: 0 0 4px; }
  .metrics-grid { display: grid; grid-template-columns: repeat(3, 1fr); gap: 16px; margin: 20px 0 28px; padding: 20px 0; border-top: 1px solid var(--border); border-bottom: 1px solid var(--border); }
  .cwv-assessment { display: flex; justify-content: center; margin-bottom: 24px; }
  .cwv-assessment-badge { font-family: var(--font-display); font-weight: 600; font-size: 15px; padding: 10px 22px; border-radius: 999px; }
  .gauge-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 24px 28px; }
  .gauge-metric-label { display: flex; align-items: center; gap: 7px; font-size: 13px; font-weight: 500; text-decoration: underline; text-decoration-color: var(--border); text-underline-offset: 3px; margin-bottom: 8px; }
  .gauge-dot { width: 9px; height: 9px; border-radius: 2px; flex-shrink: 0; }
  .gauge-metric-value { font-family: var(--font-display); font-size: 22px; font-weight: 700; margin-bottom: 8px; }
  .gauge-track { position: relative; display: flex; width: 100%; height: 6px; border-radius: 4px; overflow: visible; }
  .gauge-seg:first-child { border-radius: 4px 0 0 4px; }
  .gauge-seg:last-child { border-radius: 0 4px 4px 0; }
  .gauge-pin { position: absolute; top: -4px; width: 3px; height: 14px; background: var(--text); border-radius: 2px; transform: translateX(-50%); box-shadow: 0 0 0 2px var(--surface); }
  .profiling-block { margin: 4px 0 28px; padding-bottom: 24px; border-bottom: 1px solid var(--border); }
  .profile-bar { display: flex; width: 100%; height: 22px; border-radius: 6px; overflow: hidden; margin: 10px 0 14px; background: var(--border); }
  .profile-bar > div { height: 100%; transition: opacity 0.15s ease; }
  .profile-bar > div:hover { opacity: 0.8; }
  .profile-legend { display: flex; flex-wrap: wrap; gap: 14px 20px; }
  .profile-legend-item { display: flex; align-items: center; gap: 6px; font-size: 12px; }
  .profile-swatch { width: 10px; height: 10px; border-radius: 2px; flex-shrink: 0; }
  .profile-legend-label { color: var(--text-muted); }
  .profile-legend-value { font-family: var(--font-mono); font-weight: 500; }
  table.cwv-assessment-table { width: 100%; border-collapse: collapse; background: var(--surface); border: 1px solid var(--border); border-radius: 12px; overflow: hidden; box-shadow: 0 1px 3px rgba(22,21,26,0.05); }
  table.cwv-assessment-table th { text-align: left; font-family: var(--font-display); font-weight: 600; font-size: 13px; color: var(--text); background: var(--accent-soft); padding: 14px 18px; border-bottom: 2px solid var(--border); }
  table.cwv-assessment-table td { padding: 14px 18px; border-bottom: 1px solid var(--border); font-size: 13.5px; vertical-align: middle; }
  table.cwv-assessment-table tr:last-child td { border-bottom: none; }
  table.cwv-assessment-table tr:hover td { background: var(--bg); }
  .cwv-metric-cell { display: flex; flex-direction: column; }
  .cwv-metric-name { font-weight: 600; }
  .cwv-metric-sub { font-size: 11px; color: var(--text-muted); font-family: var(--font-mono); margin-top: 2px; }
  .cwv-value { font-family: var(--font-mono); font-weight: 600; font-size: 14px; margin-right: 8px; }
  .cwv-rating-pill { font-size: 10.5px; font-weight: 600; padding: 2px 8px; border-radius: 20px; white-space: nowrap; color: var(--pill-color); background: color-mix(in srgb, var(--pill-color) 14%, white); }
  .cwv-threshold { font-size: 11.5px; color: var(--text-muted); font-family: var(--font-mono); white-space: nowrap; }
  .cwv-na { color: var(--text-muted); text-align: center; }
  .cwv-score-badge { display: inline-flex; align-items: center; justify-content: center; min-width: 22px; height: 22px; padding: 0 6px; border-radius: 20px; font-family: var(--font-mono); font-weight: 700; font-size: 12px; color: var(--pill-color); background: color-mix(in srgb, var(--pill-color) 16%, white); margin-left: 6px; }
  .metric-cell-label { font-size: 11.5px; color: var(--text-muted); margin-bottom: 4px; }
  .metric-cell-value { font-family: var(--font-mono); font-size: 20px; font-weight: 500; }
  .diagnostics-label { font-family: var(--font-mono); font-size: 11px; text-transform: uppercase; letter-spacing: 0.08em; color: var(--text-muted); margin-bottom: 10px; }
  .diagnostics-label span { text-transform: none; letter-spacing: 0; font-family: var(--font-body); }
  .diag-list { border-top: 1px solid var(--border); }
  .diag-empty { padding: 16px 0; color: var(--text-muted); font-size: 13px; border-top: 1px solid var(--border); }
  .diag-row { display: grid; grid-template-columns: 16px 1fr auto 110px; align-items: center; gap: 10px; padding: 10px 4px; border-bottom: 1px solid var(--border); font-size: 13px; border-radius: 6px; transition: background 0.15s ease; }
  .diag-row:hover { background: var(--bg); }
  .diag-triangle { flex-shrink: 0; }
  .diag-title { font-weight: 500; }
  .diag-cost { font-family: var(--font-mono); font-size: 12.5px; white-space: nowrap; text-align: right; }
  .diag-badge { font-family: var(--font-mono); font-size: 11px; color: var(--text-muted); text-align: right; white-space: nowrap; }
  .metric-list { border-top: 1px solid var(--border); padding-top: 8px; }
  .metric-row { display: grid; grid-template-columns: 1fr auto auto; align-items: center; gap: 12px; padding: 8px 0; border-bottom: 1px solid var(--border); font-size: 13px; }
  .metric-row:last-child { border-bottom: none; }
  .metric-name { font-weight: 600; }
  .metric-note { display: block; font-weight: 400; color: var(--text-muted); font-size: 11px; margin-top: 1px; }
  .metric-value { font-family: var(--font-mono); color: var(--text); white-space: nowrap; }
  .metric-pill { font-size: 11px; font-weight: 600; padding: 3px 9px; border-radius: 20px; white-space: nowrap; color: var(--pill-color); background: color-mix(in srgb, var(--pill-color) 14%, white); }
  .rec-card { background: var(--surface); border: 1px solid var(--border); border-radius: 10px; margin-bottom: 12px; overflow: hidden; box-shadow: 0 1px 3px rgba(22,21,26,0.05); transition: box-shadow 0.15s ease; }
  .rec-card:hover { box-shadow: 0 2px 8px rgba(22,21,26,0.08); }
  .rec-card summary { list-style: none; cursor: pointer; display: grid; grid-template-columns: auto 1fr auto 140px 44px; align-items: center; gap: 16px; padding: 16px 20px; }
  .rec-card summary::-webkit-details-marker { display: none; }
  .rec-rank { font-family: var(--font-mono); color: var(--text-muted); font-size: 13px; }
  .rec-title { font-weight: 600; font-size: 14px; }
  .rec-impact { font-size: 12px; color: var(--text-muted); font-family: var(--font-mono); white-space: nowrap; }
  .rec-bar-track { height: 6px; background: var(--border); border-radius: 4px; overflow: hidden; }
  .rec-bar-fill { height: 100%; }
  .rec-pct { font-family: var(--font-mono); font-size: 13px; font-weight: 600; text-align: right; }
  .rec-body { padding: 0 20px 20px; border-top: 1px solid var(--border); }
  .rec-badges { display: flex; flex-wrap: wrap; gap: 8px; margin: 16px 0 12px; }
  .rec-badge { font-size: 11px; font-weight: 600; padding: 4px 10px; border-radius: 20px; color: var(--pill-color); background: color-mix(in srgb, var(--pill-color) 14%, white); white-space: nowrap; }
  .rec-summary { font-size: 13.5px; color: var(--text); margin: 0 0 16px; }
  .rec-steps-label { font-family: var(--font-mono); font-size: 11px; text-transform: uppercase; letter-spacing: 0.08em; color: var(--text-muted); margin: 16px 0 8px; }
  .rec-steps { margin: 0 0 16px; padding: 0; list-style: none; }
  .rec-steps li { display: flex; gap: 10px; padding: 6px 0; font-size: 13px; align-items: flex-start; }
  .step-num { flex-shrink: 0; width: 20px; height: 20px; border-radius: 50%; background: var(--accent-soft); color: var(--accent); font-family: var(--font-mono); font-size: 11px; font-weight: 700; display: flex; align-items: center; justify-content: center; margin-top: 1px; }
  .step-text { flex: 1; }
  .rec-pages-toggle { margin-top: 16px; font-size: 12.5px; }
  .rec-pages-toggle summary { cursor: pointer; color: var(--accent); font-weight: 500; }
  .rec-pages-list { margin: 10px 0 0; padding-left: 18px; color: var(--text-muted); font-size: 12px; }
  .rec-pages-list li { padding: 3px 0; word-break: break-all; }
  .rec-guidance { font-size: 13.5px; color: var(--text); margin: 16px 0; }
  .rec-table { width: 100%; border-collapse: collapse; font-size: 12.5px; }
  .rec-table th { text-align: left; font-family: var(--font-mono); text-transform: uppercase; font-size: 10.5px; letter-spacing: 0.06em; color: var(--text-muted); border-bottom: 1px solid var(--border); padding: 6px 8px; }
  .rec-table td { padding: 8px; border-bottom: 1px solid var(--border); }
  .mono { font-family: var(--font-mono); font-size: 12px; word-break: break-all; }
  table.page-table { width: 100%; border-collapse: collapse; background: var(--surface); border: 1px solid var(--border); border-radius: 10px; overflow: hidden; font-size: 13px; }
  table.page-table th { text-align: left; font-family: var(--font-mono); text-transform: uppercase; font-size: 10.5px; letter-spacing: 0.06em; color: var(--text-muted); background: var(--accent-soft); padding: 10px 12px; }
  table.page-table td { padding: 10px 12px; border-top: 1px solid var(--border); }
  .url-cell { max-width: 320px; }
  .strategy-cell { text-transform: capitalize; color: var(--text-muted); }
  .score-chip { display: inline-flex; align-items: center; justify-content: center; width: 32px; height: 32px; border-radius: 50%; font-family: var(--font-display); font-weight: 700; font-size: 13px; color: var(--chip-color); background: color-mix(in srgb, var(--chip-color) 14%, white); }
  footer { color: var(--text-muted); font-size: 12px; text-align: center; margin-top: 60px; font-family: var(--font-mono); }
</style>
</head>
<body>
<div class="wrap">

  <div class="url-bar"><span class="lock">&#128274;</span> ${escapeHtml(meta.url)}</div>

  <header class="report-header">
    <div>
      <span class="eyebrow">Site-Wide Lighthouse Report</span>
      <h1>${escapeHtml(meta.url)}</h1>
      <div class="site-url">${aggregated.totalPages} page${aggregated.totalPages !== 1 ? 's' : ''} analyzed</div>
    </div>
    <div class="meta">Generated ${new Date().toLocaleString()}</div>
  </header>

  ${buildCwvAssessmentTableHtml(aggregated)}

  ${sectionsHtml}

  <section>
    <h2 style="margin-bottom:8px;">Site-Wide Recommendations</h2>
    <p style="color:var(--text-muted); font-size:13.5px; margin-top:0; margin-bottom:20px;">Ranked by percentage of pages affected \u2014 these are shared files, templates, or config, so one fix resolves it everywhere at once.</p>
    ${recommendationsHtml}
  </section>

  <section>
    <h2 style="margin-bottom:4px;">Per-Page Breakdown</h2>
    <p style="color:var(--text-muted); font-size:12.5px; margin-top:0; margin-bottom:16px;">Every analyzed page and strategy individually, with each Core Web Vital color-coded against the good/needs-improvement/poor thresholds shown in the assessment table above.</p>
    <table class="page-table">
      <thead><tr><th>Page</th><th>Strategy</th><th>Score</th><th>LCP</th><th>INP</th><th>CLS</th><th>TTFB</th><th>TBT</th></tr></thead>
      <tbody>${pageRows}</tbody>
    </table>
  </section>

  <footer>Generated by the Site-Wide Core Web Vitals Analyzer &middot; powered by Google PageSpeed Insights (Lighthouse)</footer>
</div>
</body>
</html>`;
}

// ---------------------------------------------------------------
// MAIN
// ---------------------------------------------------------------
async function main() {
  const args = parseArgs(process.argv.slice(2));

  if (!args.url && !args.urlsFile && !args.psiHtmlDir) {
    console.error('Error: --url, --urls-file, or --psi-html-dir is required.\n');
    console.error('Example: node site-cwv-analyzer.js --url https://example.com --max-pages 15');
    process.exit(1);
  }
  if (!args.url) {
    // derive a display name
    args.url = args.psiHtmlDir ? `(local PSI exports from ${args.psiHtmlDir})` : '(from urls-file)';
  }

  console.log('='.repeat(60));
  console.log('Site-Wide Core Web Vitals Analyzer');
  console.log('='.repeat(60));

  let results = [];
  let errors = [];

  if (args.psiHtmlDir) {
    // --- LOCAL MODE: parse saved PageSpeed Insights web app pages ---
    // Bypasses bot protection entirely since the person ran the analysis
    // in their own browser at pagespeed.web.dev and saved the result.
    console.log(`\n[1/2] Reading saved PageSpeed Insights pages from ${args.psiHtmlDir}...`);
    results = await loadResultsFromPsiHtmlDir(args.psiHtmlDir);
    if (results.length === 0) {
      console.error('\nNo usable Lighthouse data found in that folder.');
      console.error('Make sure each file is a full "Save As -> Webpage, HTML Only" export');
      console.error('of a pagespeed.web.dev analysis page (not just the URL bar view).');
      process.exit(1);
    }
    console.log(`\n[2/2] Aggregating results across ${results.length} page/strategy runs...`);
  } else {
    // --- REMOTE MODE: sitemap discovery + PSI API calls ---
    const strategies = args.strategy === 'both' ? ['mobile', 'desktop'] : [args.strategy];

    console.log(`\n[1/4] Discovering pages...`);
    const pages = await discoverPages(args);
    console.log(`  -> Will analyze ${pages.length} page(s):`);
    pages.forEach(p => console.log(`     - ${p}`));

    // Concurrency is gated by API key presence for reliability, not just
    // speed: without a key, PSI's rate limit is strict enough that
    // parallel requests just mean constant 429s and retries - no faster
    // than sequential, just more moving parts. With a key, the higher
    // quota makes real parallelism safe. Explicit --concurrency overrides.
    const concurrency = args.concurrency || (args.apiKey ? 5 : 1);

    if (!args.apiKey) {
      console.log(`\n  NOTE: No --api-key provided. Running sequentially (concurrency: 1)`);
      console.log(`  since the free-tier rate limit is too strict for parallel requests.`);
      console.log(`  Get a free key to unlock concurrency: https://developers.google.com/speed/docs/insights/v5/get-started`);
    } else {
      console.log(`\n  Running with concurrency: ${concurrency} (API key detected)`);
    }

    console.log(`\n[2/4] Running PageSpeed Insights (${strategies.join(', ')})...`);
    const tasks = [];
    for (const url of pages) {
      for (const strategy of strategies) {
        tasks.push({ url, strategy });
      }
    }
    const totalCalls = tasks.length;

    await runWithConcurrency(tasks, async ({ url, strategy }) => {
      const result = await analyzePage(url, strategy, args.apiKey);
      results.push(result);
      return result;
    }, concurrency, (completed, total, task) => {
      process.stdout.write(`  (${completed}/${total}) ${task.strategy.padEnd(8)} ${task.url}\n`);
    }).then((outcomes) => {
      outcomes.forEach((outcome, i) => {
        if (!outcome.ok) {
          errors.push({ url: tasks[i].url, strategy: tasks[i].strategy, error: outcome.error.message });
        }
      });
    });

    if (errors.length > 0) {
      console.log(`\n  ${errors.length}/${totalCalls} page/strategy runs failed:`);
      errors.slice(0, 10).forEach(e => console.log(`     - ${e.url} (${e.strategy}): ${e.error}`));
      if (errors.length > 10) console.log(`     ...and ${errors.length - 10} more`);
    }

    if (results.length === 0) {
      console.error('\nNo pages were successfully analyzed. Check errors above and your network/API key.');
      process.exit(1);
    }

    console.log(`\n[3/4] Aggregating results across ${results.length} page/strategy runs...`);
  }

  const aggregated = aggregate(results);
  const recommendations = buildRecommendations(aggregated);

  console.log(`\nWriting report...`);
  fs.mkdirSync(args.out, { recursive: true });

  const jsonPath = path.join(args.out, 'cwv-report.json');
  fs.writeFileSync(jsonPath, JSON.stringify({ meta: { url: args.url, generatedAt: new Date().toISOString() }, results, aggregated, recommendations, errors }, null, 2));

  const mdPath = path.join(args.out, 'cwv-report.md');
  fs.writeFileSync(mdPath, generateMarkdownReport(aggregated, recommendations, { url: args.url }));

  const htmlPath = path.join(args.out, 'cwv-report.html');
  fs.writeFileSync(htmlPath, generateHtmlReport(aggregated, recommendations, { url: args.url }, results));

  console.log(`\nDone!`);
  console.log(`  - Visual report (open in browser): ${htmlPath}`);
  console.log(`  - Readable report: ${mdPath}`);
  console.log(`  - Full data: ${jsonPath}`);
  if (errors.length > 0) {
    console.log(`  - ${errors.length} page/strategy run(s) failed — see errors[] in the JSON output.`);
  }

  console.log(`\nTop 3 site-wide issues:`);
  recommendations.slice(0, 3).forEach((r, i) => {
    console.log(`  ${i + 1}. ${r.title} — ${r.pctPagesAffected}% of pages affected`);
  });
}

if (require.main === module) {
  main().catch((err) => {
    console.error('\nFatal error:', err.message);
    process.exit(1);
  });
}

module.exports = {
  aggregate, buildRecommendations, generateHtmlReport, generateMarkdownReport, parsePsiResponse,
  analyzePage, discoverPages, extractLhrBlobsFromPsiHtml, parseLhrDirect, sleep, runWithConcurrency,
};
