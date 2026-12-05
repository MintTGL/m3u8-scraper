import { chromium } from 'playwright';
import { writeFile, mkdir } from 'node:fs/promises';
import { createHash } from 'node:crypto';

// Headers a player needs to replay the request the browser made.
const KEEP = ['referer', 'origin', 'user-agent', 'cookie', 'authorization'];
const QUALITY = /^\s*(HD\s*\d*|FHD|Full\s*HD|SD|4K|\d{3,4}p)\s*$/i;
const QUALITY_WAIT_MS = 6_000; // time for the player to request the stream after a quality click
const STREAM = /https?:\/\/[^"'\s<>]+?\.(?:m3u8|flv)[^"'\s<>]*/gi;

export function buildPlaylist(streams) {
  const lines = ['#EXTM3U'];
  for (const { name, url, headers, logo, group } of streams) {
    const attr = (k, v) => (v ? ` ${k}="${v.replace(/"/g, '')}"` : '');
    lines.push(`#EXTINF:-1${attr('tvg-logo', logo)}${attr('group-title', group)},${name.replace(/[\r\n,]/g, ' ')}`);
    // VLC reads EXTVLCOPT; TiviMate / OTT Navigator / Kodi read EXTHTTP (incl. cookie + authorization).
    if (headers.referer) lines.push(`#EXTVLCOPT:http-referrer=${headers.referer}`);
    if (headers['user-agent']) lines.push(`#EXTVLCOPT:http-user-agent=${headers['user-agent']}`);
    if (Object.keys(headers).length) lines.push(`#EXTHTTP:${JSON.stringify(headers)}`);
    lines.push(url);
  }
  return lines.join('\n') + '\n';
}

// The URL's path itself ends in .m3u8/.flv (not e.g. a player page with ?streamUrl=...m3u8).
const isStream = (u) => {
  try { return /\.(m3u8|flv)$/i.test(new URL(u).pathname); } catch { return false; }
};

const hostPath = (u) => {
  const x = new URL(u);
  return x.host + x.pathname;
};

// Stream links written in HTML/JS, incl. JSON escaped as \/ or HTML-escaped as &quot; / &amp;.
export function findStreams(html) {
  const text = html.replaceAll('\\/', '/').replace(/&(quot|#0*34|#0*39|apos);/g, '"').replaceAll('&amp;', '&');
  return [...new Set([...text.matchAll(STREAM)].map((m) => m[0]))].filter(isStream);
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
  const found = new Map(); // url -> { headers: Promise<headers>, label }
  const frames = new Set();
  let label; // quality button being tried (HD1, FHD, ...)
  // Catches m3u8/flv fetched by players, including inside iframes.
  page.on('request', (req) => {
    const url = req.url();
    if (!isStream(url) || req.redirectedFrom()) return;
    // Already have it, or it's a CDN edge copy of one we have (https://edge/<orig host>/<orig path>?session=… locked to this IP).
    const known = [...found.keys()].find((f) => hostPath(url).endsWith(hostPath(f)));
    if (known) {
      found.get(known).label ||= label; // e.g. the default stream, re-requested by its own button
      return;
    }
    // Only a player's first stream: later ones are its variant/session playlists (often locked to this browser's IP).
    // shortcut: a player that loads an ad playlist first would hide the real one; track per-frame order if that happens.
    const frame = req.frame();
    if (frames.has(frame)) return;
    frames.add(frame);
    found.set(url, { headers: req.allHeaders(), label });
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
      frames.clear();
      await page.reload({ waitUntil: 'domcontentloaded', timeout: 60_000 }).catch(() => {});
    }
    // Moved on (interstitial clicked or reloaded with auth): give the new page its own wait.
    if (page.url() !== before || landed) await page.waitForTimeout(waitMs);
    // Quality buttons (HD1 / HD2 / FHD ...): click each so the player loads that stream too.
    const qualities = page.locator('button').filter({ hasText: QUALITY });
    for (let n = await qualities.count(), q = 0; q < n; q++) {
      label = (await qualities.nth(q).innerText()).trim();
      frames.clear(); // the player may switch streams in the same frame
      // dispatchEvent: ad popups often cover the buttons.
      await qualities.nth(q).dispatchEvent('click').catch(() => {});
      await page.waitForTimeout(QUALITY_WAIT_MS);
    }
    label = undefined;
    // Links sitting in the HTML/JS that the player didn't request yet.
    for (const url of findStreams(await page.content())) {
      if (!found.has(url)) found.set(url, { headers: Promise.resolve({ referer: page.url(), ...lower(landed || extraHeaders) }) });
    }
    // Pages linked from here to scrape too (e.g. match pages from a schedule page).
    const links = follow
      ? (await page.locator('a[href]').evaluateAll((as) => as.map((a) => a.href.split('#')[0]))).filter((h) => follow.test(h))
      : [];
    const title = (await page.title()) || new URL(site).hostname;
    const logos = await findLogos(page, title);
    const group = new URL(page.url()).hostname;
    const out = [];
    const used = new Map(); // name -> count, so two 720p links of one match become "720p" and "720p (2)"
    for (const [url, { headers, label: q }] of found) {
      const base = channelName(title, q, url);
      const n = (used.get(base) || 0) + 1;
      used.set(base, n);
      const name = n > 1 ? `${base} (${n})` : base;
      out.push({ name, url, headers: pick(await headers), logos, group });
    }
    return { streams: out, links: [...new Set(links)] };
  } finally {
    await ctx.close();
  }
}

// "Trực tiếp Napoli vs Lecce vào 02:45" -> ['Napoli', 'Lecce']
export const teamsFromTitle = (title) =>
  title.match(/(?:trực tiếp\s+)?(.+?)\s+vs\.?\s+(.+?)(?:\s+(?:vào|lúc)\s|\s+[-|]\s|$)/i)?.slice(1, 3) ?? [];

// "FHD - Napoli - Lecce". Quality: the button clicked, else from the URL (…@720p.m3u8), else HD.
export function channelName(title, label, url) {
  const q = label || url.match(/\d{3,4}p/i)?.[0] || 'HD';
  const teams = teamsFromTitle(title);
  return [q, ...(teams.length ? teams : [title])].join(' - ');
}

// [home, away] logo URLs: images whose alt is the team name (giovang), else xoilac's team-logo class.
// shortcut: covers the two sites tested; a new site whose logos have neither needs its selector added here.
async function findLogos(page, title) {
  const logos = await page.evaluate((teams) => {
    const src = (i) => i && (i.currentSrc || i.src || i.dataset.src);
    const byAlt = teams.map((t) => src([...document.images].find((i) => i.alt.trim().toLowerCase() === t.toLowerCase())));
    if (teams.length && byAlt.every(Boolean)) return byAlt;
    const byClass = [...document.querySelectorAll('img[class*="team-logo"]')].slice(0, 2).map(src);
    return byClass.length ? byClass : byAlt;
  }, teamsFromTitle(title));
  // xoilac serves 50px thumbnails at .../image/small; .../image is the full-size logo.
  return logos.filter((u) => u?.startsWith('http')).map((u) => u.replace(/\/image\/small$/, '/image'));
}

// Home logo on the left half, away on the right, as one square PNG. False if either image won't load.
async function halfLogo(browser, home, away, file) {
  const page = await browser.newPage({ viewport: { width: 512, height: 512 } });
  try {
    const cell = (src) => `<div style="flex:1;display:flex;align-items:center;justify-content:center;padding:20px">
      <img src="${src.replace(/["<>]/g, encodeURIComponent)}" style="width:100%;height:100%;object-fit:contain"></div>`;
    await page.setContent(`<body style="margin:0;display:flex;width:512px;height:512px">${cell(home)}${cell(away)}</body>`);
    const ok = await page.evaluate(() => Promise.all([...document.images].map((i) => i.decode().then(() => true, () => false))));
    if (!ok.every(Boolean)) return false;
    await page.screenshot({ path: file, omitBackground: true });
    return true;
  } finally {
    await page.close();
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
  // Match pages first, so a stream also shown on a homepage keeps the match's name.
  const pages = [...(await scrapeAll(linked, null)), ...roots];
  const seen = new Set();
  const streams = pages.flatMap((r) => r.streams).filter((s) => !seen.has(s.url) && seen.add(s.url));

  // Half-half logos go to logos/ and are served from LOGO_BASE_URL (the workflow uploads them next to the playlist).
  const logoBase = process.env.LOGO_BASE_URL;
  const made = new Map();
  if (logoBase) await mkdir('logos', { recursive: true });
  for (const s of streams) {
    if (logoBase && s.logos.length === 2) {
      const file = createHash('sha1').update(s.logos.join('|')).digest('hex').slice(0, 16) + '.png';
      if (!made.has(file)) made.set(file, await halfLogo(browser, ...s.logos, `logos/${file}`));
      if (made.get(file)) s.logo = logoBase + file;
    }
    s.logo ||= s.logos[0]; // fall back to the home team's logo
  }
  await browser.close();

  // Don't overwrite a good playlist with an empty one.
  if (!streams.length) throw new Error('no m3u8/flv links found on any site');
  // A group named after the update time (in TIME_ZONE); players need one entry in it, which points back at the playlist.
  const updated = new Date()
    .toLocaleString('en-GB', { timeZone: process.env.TIME_ZONE || 'Europe/Helsinki', dateStyle: 'short', timeStyle: 'short' })
    .replace(',', '');
  const stamp = `Updated ${updated}`;
  const self = logoBase ? `${logoBase}playlist.m3u8` : 'http://localhost/playlist.m3u8';
  await writeFile(out, buildPlaylist([{ name: stamp, url: self, headers: {}, group: stamp }, ...streams]));
  console.log(`wrote ${streams.length} streams to ${out}`);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((e) => { console.error(e.message); process.exit(1); });
}
