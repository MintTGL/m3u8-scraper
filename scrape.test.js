import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildPlaylist } from './scrape.js';

test('playlist carries auth headers per stream', () => {
  const out = buildPlaylist([
    { name: 'A, live', url: 'https://cdn/a.m3u8?token=1', headers: { referer: 'https://site/', cookie: 's=1', authorization: 'Bearer x' } },
    { name: 'B', url: 'https://cdn/b.m3u8', headers: {} },
  ]);
  assert.equal(out, [
    '#EXTM3U',
    '#EXTINF:-1,A  live',
    '#EXTVLCOPT:http-referrer=https://site/',
    '#EXTHTTP:{"referer":"https://site/","cookie":"s=1","authorization":"Bearer x"}',
    'https://cdn/a.m3u8?token=1',
    '#EXTINF:-1,B',
    'https://cdn/b.m3u8',
    '',
  ].join('\n'));
});

test('finds stream links in escaped HTML/JSON', async () => {
  const { findStreams } = await import('./scrape.js');
  const html = `{&quot;url&quot;:&quot;https://cdn.x/a/a@720p.m3u8&quot;,&quot;m&quot;:&quot;https://cdn.x/a/a@720p.m3u8&quot;}
    <a href="https://cdn.x/b.flv?k=1&amp;t=2">x</a> {"u":"https:\\/\\/cdn.x\\/c.m3u8"}`;
  assert.deepEqual(findStreams(html), ['https://cdn.x/a/a@720p.m3u8', 'https://cdn.x/b.flv?k=1&t=2', 'https://cdn.x/c.m3u8']);
});

test('playlist carries logo and group per stream', () => {
  const out = buildPlaylist([{ name: 'A vs B', url: 'https://cdn/a.flv', headers: {}, logo: 'https://x/l.png', group: 'site.cc' }]);
  assert.equal(out, '#EXTM3U\n#EXTINF:-1 tvg-logo="https://x/l.png" group-title="site.cc",A vs B\nhttps://cdn/a.flv\n');
});

test('team names from page titles', async () => {
  const { teamsFromTitle } = await import('./scrape.js');
  assert.deepEqual(teamsFromTitle('Trực tiếp Napoli vs Lecce vào 02:45 06/12'), ['Napoli', 'Lecce']);
  assert.deepEqual(teamsFromTitle('Trực tiếp Villarreal vs Real Sociedad lúc 00:30 ngày 06/12/2026 - Xoilac TV'), ['Villarreal', 'Real Sociedad']);
  assert.deepEqual(teamsFromTitle('Giovang TV - Xem Trực Tiếp'), []);
});

test('stream links must have a stream path; " | " ends a team name', async () => {
  const { findStreams, teamsFromTitle } = await import('./scrape.js');
  assert.deepEqual(findStreams('"https://p.x/embed/?id=1&streamUrl=https%3A%2F%2Fc.x%2Fplaylist.m3u8&a=1" "https://c.x/live/p.m3u8?s=1"'), ['https://c.x/live/p.m3u8?s=1']);
  assert.deepEqual(teamsFromTitle('Trực tiếp Napoli vs Lecce | Serie A | Chuối Chiên TV'), ['Napoli', 'Lecce']);
});

test('channel names: Quality - Home - Away', async () => {
  const { channelName } = await import('./scrape.js');
  assert.equal(channelName('Trực tiếp Napoli vs Lecce | Serie A | Chuối Chiên TV', 'FHD', 'https://c/x.m3u8'), 'FHD - Napoli - Lecce');
  assert.equal(channelName('Trực tiếp Napoli vs Lecce vào 02:45 06/12', undefined, 'https://c/1_hd@720p.m3u8'), '720p - Napoli - Lecce');
  assert.equal(channelName('Some Show', undefined, 'https://c/live.flv'), 'HD - Some Show');
});
