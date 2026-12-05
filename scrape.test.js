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
