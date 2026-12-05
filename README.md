# m3u8-scraper

Opens each site in headless Chromium, waits for it to load, collects every `.m3u8` it requests or has in its HTML, and writes `playlist.m3u8`. Each entry keeps the headers it needs to play (referer, origin, user-agent, cookie, authorization) as `#EXTVLCOPT` and `#EXTHTTP` lines.

## Setup (repo → Settings → Secrets and variables → Actions)

- **Variable `SITES`**: one URL per line (commas work too).
- **Secret `AUTH_HEADERS`** (optional): headers for sites that need a login, keyed by hostname:
  `{"example.com": {"Cookie": "session=...", "Authorization": "Bearer ..."}}`
- **Variable `WAIT_MS`** (optional): how long to wait after load. Default 10000.

The workflow runs every 6 hours (and on demand from the Actions tab) and commits `playlist.m3u8`. Playlist URL:
`https://raw.githubusercontent.com/<you>/<repo>/main/playlist.m3u8`

## Local

```bash
npm install && npx playwright install chromium
SITES="https://site1,https://site2" node scrape.js
```
