# m3u8-scraper

Opens each site in headless Chromium, waits for it to load, collects every `.m3u8` / `.flv` it requests or has in its HTML, and writes `playlist.m3u8`. Each entry keeps the headers it needs to play (referer, origin, user-agent, cookie, authorization) as `#EXTVLCOPT` and `#EXTHTTP` lines.

## Setup (repo → Settings → Secrets and variables → Actions)

- **Variable `SITES`**: one URL per line (commas work too).
- **Secret `AUTH_HEADERS`** (optional): headers for sites that need a login, keyed by hostname:
  `{"example.com": {"Cookie": "session=...", "Authorization": "Bearer ..."}}`
- **Variable `WAIT_MS`** (optional): how long to wait after load. Default 10000.
- **Variable `FOLLOW`** (optional): regex; links on each `SITES` page matching it are scraped too (one level). E.g. `/truc-tiep|/live/[0-9]+/` to open every match page from a schedule page.
- **Variable `MAX_FOLLOW`** (optional): max links followed per site. Default 30.

Link shorteners (bit.ly) with a "Continue to destination" page are followed automatically.

The workflow runs every 15 minutes (and on demand from the Actions tab) and uploads `playlist.m3u8` to the `playlist` release of the public repo `<owner>/m3u8-playlist`. Public link:
`https://github.com/<owner>/m3u8-playlist/releases/download/playlist/playlist.m3u8`

- **Secret `PLAYLIST_TOKEN`**: a fine-grained token with *Contents: read and write* on `m3u8-playlist` only.

## Local

```bash
npm install && npx playwright install chromium
SITES="https://site1,https://site2" node scrape.js
```

The playlist starts with a group named after the last update time (`TIME_ZONE`, default `Europe/Helsinki`).
