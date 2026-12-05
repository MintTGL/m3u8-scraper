import { chromium } from 'playwright';
import { writeFile } from 'node:fs/promises';

// Headers a player needs to replay the request the browser made.
const KEEP = ['referer', 'origin', 'user-agent', 'cookie', 'authorization'];
const STREAM = /https?:\/\/[^"'\s<>]+?\.(?:m3u8|flv)[^"'\s<>]*/gi;

export function buildPlaylist(streams) {
  const lines = ['#EXTM3U'];
  for (const { name, url, headers } of streams) {
    lines.push(`#EXTINF:-1,${name.replace(/[\r\n,]/g, ' ')}`);
    // VLC reads EXTVLCOPT; TiviMate / OTT Navigator / Kodi read EXTHTTP (incl. cookie + authorization).
    if (headers.referer) lines.push(`#EXTVLCOPT:http-referrer=${headers.referer}`);
    if (headers['user-agent']) lines.push(`#EXTVLCOPT:http-user-agent=${headers['user-agent']}`);
    if (Object.keys(headers).length) lines.push(`#EXTHTTP:${JSON.stringify(headers)}`);
    lines.push(url);
  }
  return lines.join('\n') + '\n';
}

// Stream links written in HTML/JS, incl. JSON escaped as \/ or HTML-escaped as &quot; / &amp;.
export function findStreams(html) {
  const text = html.replaceAll('\\/', '/').replace(/&(quot|#0*34|#0*39|apos);/g, '"').replaceAll('&amp;', '&');
  return [...new Set([...text.matchAll(STREAM)].map((m) => m[0]))];
}

const pick = (h) => Object.fromEntries(KEEP.filter((k) => h[k]).map((k) => [k, h[k]]));

// Link shorteners (bit.ly etc.) may show a "Continue to destination" preview page instead of redirecting.
async function passInterstitial(page) {
  const go = page.getByText(/continue to destination/i).first();
  if (!(await go.isVisible().catch(() => false))) return;
  // A cookie banner can cover the button; decline it first.
  const reject = page.locator('button:visible', { hasText: /reject all/i }).first();
  await reject.click({ timeout: 5_000 }).catch(() => {});
  const from = page.url();
  // dispatchEvent still works if a leftover overlay covers the button.
  await go.dispatchEvent('click');
  await page.waitForURL((u) => u.href !== from, { timeout: 30_000 }).catch(() => {});
  await page.waitForLoadState('domcontentloaded', { timeout: 60_000 }).catch(() => {});
}

async function scrapeSite(browser, site, auth, waitMs, follow) {
  const extraHeaders = auth[new URL(site).hostname] || {};
  const ctx = await browser.newContext({ extraHTTPHeaders: extraHeaders });
  const page = await ctx.newPage();
  const found = new Map(); // url -> Promise<headers>
  // Catches m3u8/flv fetched by players, including inside iframes.
  page.on('request', (req) => {
    const url = req.url();
    if (/\.(m3u8|flv)(\?|$)/i.test(url) && !found.has(url)) found.set(url, req.allHeaders());
  });
  try {
    // Don't wait for 'networkidle': ad-heavy pages never go quiet. The fixed wait gives the player time instead.
    await page.goto(site, { waitUntil: 'domcontentloaded', timeout: 60_000 }).catch(() => {});
    await page.waitForTimeout(waitMs);
    const before = page.url();
    await passInterstitial(page);
    // Ended up on another host (shortener/redirect) that has its own auth: reload with it.
    if (page.url() !== site) console.log(`${site} -> ${page.url()}`);
    const landed = auth[new URL(page.url()).hostname];
    if (landed && landed !== extraHeaders) {
      await ctx.setExtraHTTPHeaders(landed);
      found.clear();
      await page.reload({ waitUntil: 'domcontentloaded', timeout: 60_000 }).catch(() => {});
    }
    // Moved on (interstitial clicked or reloaded with auth): give the new page its own wait.
    if (page.url() !== before || landed) await page.waitForTimeout(waitMs);
    // Links sitting in the HTML/JS that the player didn't request yet.
    for (const url of findStreams(await page.content())) {
      if (!found.has(url)) found.set(url, Promise.resolve({ referer: page.url(), ...lower(landed || extraHeaders) }));
    }
    // Pages linked from here to scrape too (e.g. match pages from a schedule page).
    const links = follow
      ? (await page.locator('a[href]').evaluateAll((as) => as.map((a) => a.href.split('#')[0]))).filter((h) => follow.test(h))
      : [];
    const title = (await page.title()) || new URL(site).hostname;
    const out = [];
    let i = 0;
    for (const [url, h] of found) {
      out.push({ name: found.size > 1 ? `${title} #${++i}` : title, url, headers: pick(await h) });
    }
    return { streams: out, links: [...new Set(links)] };
  } finally {
    await ctx.close();
  }
}

const lower = (h) => Object.fromEntries(Object.entries(h).map(([k, v]) => [k.toLowerCase(), v]));

async function main() {
  const sites = (process.env.SITES || '').split(/[\n,]/).map((s) => s.trim()).filter(Boolean);
  if (!sites.length) throw new Error('SITES is empty (newline- or comma-separated URLs)');
  // {"example.com": {"Cookie": "...", "Authorization": "Bearer ..."}} keyed by hostname
  const auth = JSON.parse(process.env.AUTH_HEADERS || '{}');
  const waitMs = Number(process.env.WAIT_MS || 10_000);
  const out = process.env.OUT || 'playlist.m3u8';
  // e.g. FOLLOW=/truc-tiep/ : also scrape links on each SITES page whose URL matches this regex (one level deep).
  const follow = process.env.FOLLOW ? new RegExp(process.env.FOLLOW) : null;
  const maxFollow = Number(process.env.MAX_FOLLOW || 30);
  const concurrency = Number(process.env.CONCURRENCY || 5);

  const browser = await chromium.launch();
  // Scrape `urls` with `concurrency` pages open at once; results keep the input order.
  const scrapeAll = async (urls, f) => {
    const results = [];
    let next = 0;
    const worker = async () => {
      while (next < urls.length) {
        const i = next++;
        const site = urls[i];
        try {
          results[i] = await scrapeSite(browser, site, auth, waitMs, f);
          const { streams: s, links } = results[i];
          console.log(`${site}: ${s.length} streams${links.length ? `, following ${Math.min(links.length, maxFollow)} links` : ''}`);
        } catch (e) {
          console.error(`${site}: ${e.message}`);
        }
      }
    };
    await Promise.all(Array.from({ length: concurrency }, worker));
    return results.filter(Boolean);
  };

  const roots = await scrapeAll([...new Set(sites)], follow);
  const linked = [...new Set(roots.flatMap((r) => r.links.slice(0, maxFollow)))].filter((u) => !sites.includes(u));
  const pages = [...roots, ...(await scrapeAll(linked, null))];
  const seen = new Set();
  const streams = pages.flatMap((r) => r.streams).filter((s) => !seen.has(s.url) && seen.add(s.url));
  await browser.close();

  // Don't overwrite a good playlist with an empty one.
  if (!streams.length) throw new Error('no m3u8/flv links found on any site');
  await writeFile(out, buildPlaylist(streams));
  console.log(`wrote ${streams.length} streams to ${out}`);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((e) => { console.error(e.message); process.exit(1); });
}
