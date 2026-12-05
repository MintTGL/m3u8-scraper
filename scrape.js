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

const pick = (h) => Object.fromEntries(KEEP.filter((k) => h[k]).map((k) => [k, h[k]]));

// Link shorteners (bit.ly etc.) may show a "Continue to destination" preview page instead of redirecting.
async function passInterstitial(page) {
  const go = page.getByText(/continue to destination/i).first();
  if (!(await go.isVisible().catch(() => false))) return;
  // A cookie banner can cover the button; decline it first.
  const reject = page.getByRole('button', { name: /reject all/i }).first();
  if (await reject.isVisible().catch(() => false)) await reject.click().catch(() => {});
  const from = page.url();
  await go.click();
  await page.waitForURL((u) => u.href !== from, { timeout: 30_000 }).catch(() => {});
  await page.waitForLoadState('networkidle', { timeout: 60_000 }).catch(() => {});
}

async function scrapeSite(browser, site, auth, waitMs) {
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
    await page.goto(site, { waitUntil: 'networkidle', timeout: 60_000 }).catch(() => {});
    await passInterstitial(page);
    // Ended up on another host (shortener/redirect) that has its own auth: reload with it.
    if (page.url() !== site) console.log(`${site} -> ${page.url()}`);
    const landed = auth[new URL(page.url()).hostname];
    if (landed && landed !== extraHeaders) {
      await ctx.setExtraHTTPHeaders(landed);
      found.clear();
      await page.reload({ waitUntil: 'networkidle', timeout: 60_000 }).catch(() => {});
    }
    await page.waitForTimeout(waitMs);
    // Links sitting in the HTML/JS that the player didn't request yet.
    const html = (await page.content()).replaceAll('\\/', '/').replaceAll('&amp;', '&');
    for (const [url] of html.matchAll(STREAM)) {
      if (!found.has(url)) found.set(url, Promise.resolve({ referer: page.url(), ...lower(landed || extraHeaders) }));
    }
    const title = (await page.title()) || new URL(site).hostname;
    const out = [];
    let i = 0;
    for (const [url, h] of found) {
      out.push({ name: found.size > 1 ? `${title} #${++i}` : title, url, headers: pick(await h) });
    }
    return out;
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

  const browser = await chromium.launch();
  const streams = [];
  for (const site of sites) {
    try {
      const found = await scrapeSite(browser, site, auth, waitMs);
      console.log(`${site}: ${found.length} streams`);
      streams.push(...found);
    } catch (e) {
      console.error(`${site}: ${e.message}`);
    }
  }
  await browser.close();

  // Don't overwrite a good playlist with an empty one.
  if (!streams.length) throw new Error('no m3u8/flv links found on any site');
  await writeFile(out, buildPlaylist(streams));
  console.log(`wrote ${streams.length} streams to ${out}`);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((e) => { console.error(e.message); process.exit(1); });
}
