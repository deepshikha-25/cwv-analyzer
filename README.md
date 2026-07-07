# Site-Wide Core Web Vitals Analyzer

Two ways to use this: a **command-line script** (original) and now a **browser-based web app** on top of the same engine. Both do the same analysis - the web app just adds a UI so you (or teammates) don't need the terminal for day-to-day use.

## Running it as a web app (recommended for regular use)

```bash
npm install
npm start
```

Then open **http://localhost:3000** in your browser. You'll see two tabs:

- **Live Analysis** - enter a site URL, it finds the sitemap and runs PageSpeed Insights automatically (same as `--url` on the CLI).
- **Upload PSI Exports** - drag in saved pagespeed.web.dev pages (same as `--psi-html-dir` on the CLI) - use this for sites with bot protection, like OGIO.

The report renders directly in your browser when it's done - no files to dig through afterward.

## Deploying this as a hosted website (so teammates can use it without installing anything)

This is a real Node.js server (Express), so it deploys like any small Node app. A few good options, roughly easiest first:

**Render.com (recommended - free tier, simplest setup)**
1. Push this folder to a GitHub repo.
2. On render.com: New -> Web Service -> connect the repo.
3. Build command: `npm install`. Start command: `npm start`.
4. Done - Render gives you a public URL.

**Railway.app** - nearly identical flow to Render, also has a generous free tier and a one-click GitHub deploy.

**Fly.io** - a bit more setup (needs a `Dockerfile` or `fly launch` to generate one), but gives you more control over region/scaling if this ever needs to run close to your team.

**Vercel/Netlify - not recommended for this specific tool.** Both are built around short-lived serverless functions, and a single "Live Analysis" run can take 30-90+ seconds (multiple sequential PageSpeed Insights calls with rate-limit delays between them) - that will time out on their default serverless function limits. Render/Railway run a persistent server process instead, which handles this correctly.

**A note on the "Upload PSI Exports" mode once deployed:** this still works fine hosted - people upload the saved HTML file through their browser same as locally, nothing about that mode depends on where the server runs.

**If you deploy this somewhere your whole team can reach**, keep in mind anyone with the URL can trigger analysis runs (and consume your PSI API quota, if you set an API key as an environment variable rather than typing it in per-request). If this matters, put it behind your company VPN or add basic auth in front of it (Render and Railway both support this easily via a reverse-proxy or environment-based middleware).

---

## CLI usage (original)

A zero-dependency Node.js script that checks Core Web Vitals across your
**entire website**, not just one page — and rolls the findings up into
site-wide recommendations (e.g. "this shared CSS bundle is hurting 18/20
pages") instead of 20 disconnected single-page reports.

## Why this approach instead of local Lighthouse

Uses Google's **PageSpeed Insights API** under the hood — same Lighthouse
engine, but runs on Google's infrastructure. No local Chrome/Puppeteer
install, no headless browser flakiness, and it also pulls real **field
data (CrUX)** where available, not just lab data.

## Requirements

- Node.js 18 or newer (uses built-in `fetch`, no `npm install` needed)
- Optional but recommended: a free PageSpeed Insights API key
  → https://developers.google.com/speed/docs/insights/v5/get-started
  (without a key you're capped at roughly 1 request/second and may get
  throttled on larger sites)

## Quick start

```bash
# Analyze up to 20 pages found in your sitemap.xml, mobile + desktop
node site-cwv-analyzer.js --url https://yoursite.com

# Faster/cheaper: mobile only, with an API key, 15 pages
node site-cwv-analyzer.js --url https://yoursite.com --strategy mobile --api-key YOUR_KEY --max-pages 15

# No sitemap available? Supply your own list of URLs (one per line)
node site-cwv-analyzer.js --urls-file pages.txt --url https://yoursite.com
```

## Speed: parallel vs. sequential

Multi-page runs now use **parallel requests**, gated by whether you have a PSI API key:

- **With an API key**: runs 5 pages at once by default (override with `--concurrency N` on the CLI). Safe to parallelize because Google's servers run each Lighthouse audit in isolation - your requests running concurrently doesn't affect any individual page's measurement accuracy, since PSI's infrastructure (not your machine) is what actually executes Chrome.
- **Without an API key**: stays sequential (concurrency 1). The free tier's rate limit is strict enough that parallel requests just trigger constant 429s - automatic retry-with-backoff handles those, but you end up no faster than sequential anyway, just with more moving parts.

**Why this doesn't hurt data reliability:** parallelizing would be a real problem if this ran Lighthouse locally (multiple headless Chrome instances competing for your machine's CPU/network would skew the throttling simulation and inflate metrics like TBT). But since PSI executes remotely, concurrency here only affects how many requests are in flight to Google's API at once - not how any single page's audit is measured.

## Options

| Flag | Description | Default |
|---|---|---|
| `--url` | Base site URL (required unless using `--urls-file`) | - |
| `--sitemap` | Explicit sitemap URL if not at `/sitemap.xml` | auto-detected |
| `--urls-file` | Path to a text file, one URL per line, instead of a sitemap | - |
| `--max-pages` | Max pages to analyze | 20 |
| `--strategy` | `mobile`, `desktop`, or `both` | both |
| `--api-key` | PSI API key | none |
| `--delay` | Delay between API calls (ms) — raise this if you get 429s | 1500 |
| `--out` | Output directory | `./cwv-report` |

## Bypassing bot protection (local mode)

If a site's bot protection blocks the script's own sitemap/PSI requests (like OGIO's does), you don't need the API at all:

1. Go to https://pagespeed.web.dev in your regular browser and run the analysis yourself (this works because it's a real browser session, not a script).
2. Save the resulting page: `Cmd/Ctrl+S` -> "Webpage, HTML Only" (or your browser's equivalent).
3. Repeat for each page you want in your site-wide analysis, saving each into one folder.
4. Run:
   ```bash
   node site-cwv-analyzer.js --psi-html-dir ./my-saved-pages --url https://yoursite.com
   ```

Each saved page has both a mobile and a desktop Lighthouse run embedded in it — the script extracts both automatically, and produces the exact same three-file report (HTML/MD/JSON) as the API mode, just with zero API calls and zero bot-protection issues.

## Profiling (real CPU-time data, not just scores)

The Performance section of the report now includes a **Main-Thread Profiling** block, sourced from Lighthouse's own trace data:

- **Main-thread time breakdown** — a stacked bar showing where CPU time actually goes (Script Evaluation, Style & Layout, Rendering, Painting, GC, Parse HTML, etc.), median across your analyzed pages.
- **Top JS files by execution cost** — every script's actual parse/compile + execution time, summed across all analyzed pages, so a third-party script (analytics, chat widget, tag manager) that looks small on one page but loads on every page shows its true site-wide cost.

This is the same data a manual Chrome DevTools Performance trace would give you, just aggregated across pages automatically instead of read off one flamechart at a time.

## Recommendations are written like dev tickets

Each site-wide recommendation now reads like something you'd hand directly to a developer: the specific technique (not just "optimize images" but "enable format negotiation via `f_auto`/`auto=format` at the CDN layer"), the specific tool or config flag to check, and why it's a one-fix-many-pages change rather than a per-page one.

## What you get

Three files in the output directory:

- **`cwv-report.html`** — open this in your browser first. Styled to match a real Lighthouse report: a category strip with 4 mini score gauges (Performance / Accessibility / Best Practices / SEO) per strategy, a metrics grid (FCP, LCP, TBT, CLS, Speed Index, TTFB), and a Lighthouse-style diagnostics list (triangle markers, "Est savings" callouts) — except every diagnostic is rolled up **site-wide**, showing what % of pages each issue hits rather than a single page's result. Below that, the ranked site-wide recommendations (with the specific shared CSS/JS files responsible) and a per-page score breakdown table.
- **`cwv-report.md`** — the same data in Markdown, useful for pasting into a client report or ticket.
- **`cwv-report.json`** — full raw data per page, per strategy, plus the aggregated numbers — useful if you want to pipe this into a dashboard or track trend over time.

Note: since the report now pulls all 4 Lighthouse categories (not just Performance), each page audit takes slightly longer and uses the same PSI quota either way — no extra API calls needed, just richer data per call.

## How the aggregation works

For each page, PSI returns "opportunity" audits (unused CSS, unused JS,
render-blocking resources, image optimization, etc.), each with the
specific resource URL responsible and estimated savings. The script:

1. Groups these by audit type across **all** pages
2. Within each audit type, groups by the actual resource URL (e.g.
   `/assets/main.bundle.js`)
3. Flags resources that repeat across multiple pages as **shared/global**
   issues — these are your highest-leverage fixes, since one change
   (splitting a bundle, purging unused CSS, enabling compression at the
   CDN) fixes it everywhere at once
4. Ranks recommendations by percentage of pages affected

## Rate limits

PSI's free tier throttles fairly aggressively. If you see repeated
`429` errors in the output:
- Get an API key (raises the limit substantially, still free)
- Increase `--delay` (e.g. `--delay 3000`)
- Reduce `--max-pages` for a first pass, then run a fuller scan overnight

## Notes on INP

Field-data INP (Interaction to Next Paint) only appears if your site has
enough real Chrome-user traffic in the CrUX dataset for that page. Low-
traffic pages will show "field data unavailable" — Total Blocking Time
(TBT) is reported alongside it as the closest lab-based proxy.
