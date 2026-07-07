#!/usr/bin/env node
/**
 * Web wrapper for the Site-Wide Core Web Vitals Analyzer.
 *
 * Same analysis engine as site-cwv-analyzer.js (imported directly, not
 * duplicated) - this just adds a browser UI on top so you don't need
 * the command line for day-to-day use.
 *
 * Run locally:   node server.js        then open http://localhost:3000
 * Deploy it:      see README.md -> "Deploying this as a hosted website"
 */
const express = require('express');
const multer = require('multer');
const path = require('path');
const {
  aggregate, buildRecommendations, generateHtmlReport, parsePsiResponse,
  analyzePage, discoverPages, extractLhrBlobsFromPsiHtml, parseLhrDirect, sleep, runWithConcurrency,
} = require('./site-cwv-analyzer.js');

const app = express();
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 50 * 1024 * 1024 } });
const PORT = process.env.PORT || 3000;

app.use(express.urlencoded({ extended: true }));
app.use(express.json());

// ---------------------------------------------------------------
// UI (single page, two modes: live API vs. uploaded PSI exports)
// ---------------------------------------------------------------
app.get('/', (req, res) => {
  res.send(renderFormPage());
});

// ---------------------------------------------------------------
// Mode 1: Live PSI API (same as --url on the CLI)
// ---------------------------------------------------------------
app.post('/analyze/live', async (req, res) => {
  const { url, maxPages, strategy, apiKey, manualUrls, customHeaders } = req.body;
  if (!url) return res.status(400).send(renderErrorPage('A site URL is required.'));

  try {
    const maxPagesNum = parseInt(maxPages, 10) || 15;
    let pages;
    const pastedList = (manualUrls || '').split('\n').map(u => u.trim()).filter(Boolean);

    // Parse "Name: Value" lines into a headers object (e.g. a Vercel
    // protection-bypass token) for sites whose sitemap fetch gets blocked.
    const parsedHeaders = {};
    (customHeaders || '').split('\n').forEach(line => {
      const idx = line.indexOf(':');
      if (idx > -1) {
        const name = line.slice(0, idx).trim();
        const value = line.slice(idx + 1).trim();
        if (name && value) parsedHeaders[name] = value;
      }
    });

    if (pastedList.length > 0) {
      // Person supplied specific pages - use those directly, skip sitemap
      // discovery entirely (same as --urls-file on the CLI).
      pages = pastedList.slice(0, maxPagesNum);
    } else {
      pages = await discoverPages({ url, maxPages: maxPagesNum, customHeaders: parsedHeaders });
    }

    const strategies = strategy === 'both' || !strategy ? ['mobile', 'desktop'] : [strategy];
    const results = [];
    const errors = [];

    // Same reliability logic as the CLI: parallel requests to PSI's API
    // don't affect measurement accuracy (Google's servers run each audit
    // in isolation, not on this machine), but without an API key the
    // rate limit is strict enough that parallel just means constant
    // 429s. So concurrency is gated by whether a key was provided.
    const concurrency = apiKey ? 5 : 1;

    const tasks = [];
    for (const pageUrl of pages) {
      for (const strat of strategies) {
        tasks.push({ pageUrl, strat });
      }
    }

    const outcomes = await runWithConcurrency(tasks, async ({ pageUrl, strat }) => {
      return analyzePage(pageUrl, strat, apiKey || undefined);
    }, concurrency);

    outcomes.forEach((outcome, i) => {
      if (outcome.ok) {
        results.push(outcome.value);
      } else {
        errors.push(`${tasks[i].pageUrl} (${tasks[i].strat}): ${outcome.error.message}`);
      }
    });

    if (results.length === 0) {
      return res.status(502).send(renderErrorPage(
        `No pages could be analyzed. This usually means the site is blocking automated requests. ` +
        `Try "Upload PSI Exports" mode instead (save the page from pagespeed.web.dev in your own browser).<br><br>` +
        `Errors:<br>${errors.join('<br>')}`
      ));
    }

    const aggregated = aggregate(results);
    const recommendations = buildRecommendations(aggregated);
    const html = generateHtmlReport(aggregated, recommendations, { url }, results);
    res.send(html);
  } catch (err) {
    res.status(500).send(renderErrorPage(err.message));
  }
});

// ---------------------------------------------------------------
// Mode 2: Upload saved PageSpeed Insights web app pages
// (the bot-protection workaround - same as --psi-html-dir on the CLI)
// ---------------------------------------------------------------
app.post('/analyze/upload', upload.array('psiFiles'), async (req, res) => {
  const { url } = req.body;
  const files = req.files || [];
  if (files.length === 0) return res.status(400).send(renderErrorPage('Please upload at least one saved PageSpeed Insights HTML file.'));

  try {
    const results = [];
    const skipped = [];
    for (const file of files) {
      const content = file.buffer.toString('utf-8');
      const lhrBlobs = extractLhrBlobsFromPsiHtml(content);
      if (lhrBlobs.length === 0) {
        skipped.push(file.originalname);
        continue;
      }
      for (const lhr of lhrBlobs) {
        try {
          results.push(parseLhrDirect(lhr));
        } catch (err) {
          skipped.push(`${file.originalname} (${err.message})`);
        }
      }
    }

    if (results.length === 0) {
      return res.status(400).send(renderErrorPage(
        `No usable Lighthouse data found in the uploaded file(s). Make sure each one is a full ` +
        `"Save As -> Webpage, HTML Only" export of a pagespeed.web.dev analysis page.`
      ));
    }

    const aggregated = aggregate(results);
    const recommendations = buildRecommendations(aggregated);
    const html = generateHtmlReport(aggregated, recommendations, { url: url || '(uploaded pages)' }, results);
    res.send(html);
  } catch (err) {
    res.status(500).send(renderErrorPage(err.message));
  }
});

function renderErrorPage(message) {
  return `<!DOCTYPE html><html><head><meta charset="UTF-8"><title>Error</title>
  <style>body{font-family:system-ui,sans-serif;background:#F6F6F3;color:#16151A;max-width:640px;margin:80px auto;padding:0 20px;line-height:1.6;}
  .box{background:#fff;border:1px solid #E3E2DD;border-radius:12px;padding:28px;} a{color:#0F6E6A;}</style></head>
  <body><div class="box"><h2>Something went wrong</h2><p>${message}</p><p><a href="/">&larr; Back</a></p></div></body></html>`;
}

function renderFormPage() {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>Site-Wide Core Web Vitals Analyzer</title>
<link rel="preconnect" href="https://fonts.googleapis.com">
<link href="https://fonts.googleapis.com/css2?family=Space+Grotesk:wght@600;700&family=Inter:wght@400;500;600&family=IBM+Plex+Mono:wght@400;500&display=swap" rel="stylesheet">
<style>
  :root {
    --bg: #F6F6F3; --surface: #FFFFFF; --border: #E3E2DD; --text: #16151A; --text-muted: #6B6A70;
    --accent: #0F6E6A; --accent-soft: #E4F2F1;
    --font-display: 'Space Grotesk', sans-serif; --font-body: 'Inter', system-ui, sans-serif; --font-mono: 'IBM Plex Mono', ui-monospace, monospace;
  }
  * { box-sizing: border-box; }
  body { margin: 0; background: var(--bg); color: var(--text); font-family: var(--font-body); line-height: 1.5; }
  .wrap { max-width: 720px; margin: 0 auto; padding: 56px 24px 96px; }
  h1 { font-family: var(--font-display); font-size: 26px; margin: 0 0 6px; }
  .eyebrow { font-family: var(--font-mono); font-size: 11px; text-transform: uppercase; letter-spacing: 0.1em; color: var(--accent); display: block; margin-bottom: 10px; }
  .subtitle { color: var(--text-muted); font-size: 14px; margin: 0 0 36px; }
  .tabs { display: flex; gap: 8px; margin-bottom: 20px; }
  .tab-btn { font-family: var(--font-mono); font-size: 12.5px; padding: 9px 16px; border-radius: 8px; border: 1px solid var(--border); background: var(--surface); cursor: pointer; color: var(--text-muted); }
  .tab-btn.active { background: var(--accent); color: white; border-color: var(--accent); }
  .panel { background: var(--surface); border: 1px solid var(--border); border-radius: 12px; padding: 28px; box-shadow: 0 1px 3px rgba(22,21,26,0.05); }
  .panel.hidden { display: none; }
  label { display: block; font-size: 12.5px; font-weight: 600; margin: 16px 0 6px; }
  label:first-child { margin-top: 0; }
  .hint { font-size: 11.5px; color: var(--text-muted); font-weight: 400; margin-top: 3px; }
  input[type=text], input[type=number], input[type=password], select, textarea {
    width: 100%; padding: 10px 12px; border: 1px solid var(--border); border-radius: 8px; font-family: var(--font-mono); font-size: 13px; background: var(--bg); resize: vertical;
  }
  input[type=file] { width: 100%; padding: 10px 0; font-size: 13px; }
  .row { display: flex; gap: 16px; }
  .row > div { flex: 1; }
  button.submit { width: 100%; margin-top: 24px; background: var(--text); color: white; border: none; padding: 13px; border-radius: 8px; font-family: var(--font-display); font-weight: 600; font-size: 14px; cursor: pointer; }
  button.submit:hover { background: var(--accent); }
  .loading { display: none; text-align: center; padding: 40px 0; color: var(--text-muted); font-family: var(--font-mono); font-size: 13px; }
  .loading.active { display: block; }
  form.active-loading .form-fields { display: none; }
</style>
</head>
<body>
<div class="wrap">
  <span class="eyebrow">Site-Wide Lighthouse Analysis</span>
  <h1>Core Web Vitals Analyzer</h1>
  <p class="subtitle">Analyze your whole site at once - shared CSS/JS issues ranked by how many pages they hit, not repeated page-by-page.</p>

  <div class="tabs">
    <button class="tab-btn active" onclick="showTab('live')" id="tab-live-btn" type="button">Live Analysis</button>
    <button class="tab-btn" onclick="showTab('upload')" id="tab-upload-btn" type="button">Upload PSI Exports</button>
  </div>

  <div class="panel" id="tab-live">
    <form action="/analyze/live" method="POST" onsubmit="document.getElementById('loading-live').classList.add('active'); this.classList.add('active-loading');">
      <div class="form-fields">
        <label>Site URL<span class="hint">Homepage or any URL on the site - we'll look for /sitemap.xml automatically</span></label>
        <input type="text" name="url" placeholder="https://example.com" required>

        <div class="row">
          <div>
            <label>Max pages<span class="hint">from the sitemap</span></label>
            <input type="number" name="maxPages" value="15" min="1" max="50">
          </div>
          <div>
            <label>Strategy</label>
            <select name="strategy">
              <option value="both">Mobile + Desktop</option>
              <option value="mobile">Mobile only</option>
              <option value="desktop">Desktop only</option>
            </select>
          </div>
        </div>

        <label>Specific pages to test <span class="hint">(optional - one URL per line. If filled in, this replaces sitemap discovery entirely and only these pages are analyzed)</span></label>
        <textarea name="manualUrls" rows="5" placeholder="https://example.com/&#10;https://example.com/category-page&#10;https://example.com/product-page"></textarea>

        <label>PageSpeed Insights API key <span class="hint">(optional, but avoids rate limiting - get one free at developers.google.com/speed/docs/insights/v5/get-started)</span></label>
        <input type="password" name="apiKey" placeholder="AIza...">

        <label>Custom request headers <span class="hint">(optional - for sites with bot protection blocking the sitemap fetch, e.g. a Vercel bypass token. One "Name: Value" per line)</span></label>
        <textarea name="customHeaders" rows="2" placeholder="x-vercel-protection-bypass: your-token-here"></textarea>
      </div>
      <button class="submit" type="submit">Analyze Site</button>
      <div class="loading" id="loading-live">Running PageSpeed Insights across your pages - this can take a minute or two&hellip;</div>
    </form>
  </div>

  <div class="panel hidden" id="tab-upload">
    <p style="font-size:13px; color:var(--text-muted); margin-top:0;">
      If a site blocks automated tools (bot protection), run the analysis yourself at
      <a href="https://pagespeed.web.dev" target="_blank" style="color:var(--accent);">pagespeed.web.dev</a>,
      save each result page (Cmd/Ctrl+S &rarr; "Webpage, HTML Only"), then upload them here.
    </p>
    <form action="/analyze/upload" method="POST" enctype="multipart/form-data" onsubmit="document.getElementById('loading-upload').classList.add('active'); this.classList.add('active-loading');">
      <div class="form-fields">
        <label>Site name/URL <span class="hint">(just a label for the report)</span></label>
        <input type="text" name="url" placeholder="https://example.com">
        <label>Saved PageSpeed Insights HTML files<span class="hint">Select one or more - each can contain both a mobile and desktop run</span></label>
        <input type="file" name="psiFiles" accept=".html,.htm" multiple required>
      </div>
      <button class="submit" type="submit">Analyze Uploaded Pages</button>
      <div class="loading" id="loading-upload">Extracting Lighthouse data and building your report&hellip;</div>
    </form>
  </div>
</div>
<script>
  function showTab(name) {
    document.getElementById('tab-live').classList.toggle('hidden', name !== 'live');
    document.getElementById('tab-upload').classList.toggle('hidden', name !== 'upload');
    document.getElementById('tab-live-btn').classList.toggle('active', name === 'live');
    document.getElementById('tab-upload-btn').classList.toggle('active', name === 'upload');
  }
</script>
</body>
</html>`;
}

app.listen(PORT, () => {
  console.log(`Core Web Vitals Analyzer running at http://localhost:${PORT}`);
});
