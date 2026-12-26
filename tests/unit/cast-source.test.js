const test = require('node:test');
const assert = require('node:assert/strict');

const core = require('../../src/shared/core.js');
require('../../src/content/cast-source.js');

const { createStreamFinder } = globalThis.VelocityPlayer.castSource;

const video = (fields = {}) => ({ tagName: 'VIDEO', currentSrc: '', src: '', srcObject: null, querySelectorAll: () => [], ...fields });

test('recognises what a URL points at', () => {
  assert.equal(core.streamKindFromUrl('https://cdn.example/v/master.m3u8?token=abc'), 'hls');
  assert.equal(core.streamKindFromUrl('https://cdn.example/v/manifest.mpd'), 'dash');
  assert.equal(core.streamKindFromUrl('https://cdn.example/v/film.MP4'), 'file');
  assert.equal(core.streamKindFromUrl('https://cdn.example/watch?v=1'), null);
  // A device cannot fetch something that only exists inside this browser.
  assert.equal(core.streamKindFromUrl('blob:https://site.example/1234'), null);
  assert.equal(core.streamKindFromUrl('data:video/mp4;base64,AAAA'), null);
  assert.equal(core.streamKindFromUrl('not a url'), null);

  assert.equal(core.castContentType('hls', 'https://a/x.m3u8'), 'application/x-mpegURL');
  assert.equal(core.castContentType('dash', 'https://a/x.mpd'), 'application/dash+xml');
  assert.equal(core.castContentType('file', 'https://a/x.webm'), 'video/webm');
  assert.equal(core.castContentType('file', 'https://a/x', 'video/mp4; codecs="avc1"'), 'video/mp4');
  assert.equal(core.castContentType('file', 'https://a/stream'), 'video/mp4');
});

test('reads HLS playlists', () => {
  const master = core.parseHlsPlaylist([
    '#EXTM3U',
    '#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=640x360',
    'low/index.m3u8',
    '#EXT-X-STREAM-INF:BANDWIDTH=2400000,RESOLUTION=1280x720',
    'https://other.example/high.m3u8?sig=1'
  ].join('\n'), 'https://cdn.example/v/master.m3u8');
  assert.deepEqual(master, {
    type: 'master',
    variants: ['https://cdn.example/v/low/index.m3u8', 'https://other.example/high.m3u8?sig=1'],
    drm: false
  });

  const vod = core.parseHlsPlaylist('#EXTM3U\r\n#EXT-X-TARGETDURATION:6\r\n#EXTINF:6.0,\r\na.ts\r\n#EXTINF:4.5,\r\nb.ts\r\n#EXT-X-ENDLIST\r\n', 'https://a/');
  assert.deepEqual(vod, { type: 'media', duration: 10.5, segments: 2, live: false, fmp4: false, drm: false });

  const live = core.parseHlsPlaylist('#EXTM3U\n#EXT-X-MAP:URI="init.mp4"\n#EXTINF:2,\n1.m4s\n', 'https://a/');
  assert.equal(live.live, true);
  assert.equal(live.fmp4, true);

  // AES-128 with a plain key is something a device can play; FairPlay is not.
  assert.equal(core.parseHlsPlaylist('#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="k"\n#EXTINF:2,\na.ts\n#EXT-X-ENDLIST', 'https://a/').drm, false);
  assert.equal(core.parseHlsPlaylist('#EXTM3U\n#EXT-X-KEY:METHOD=SAMPLE-AES,URI="skd://x",KEYFORMAT="com.apple.streamingkeydelivery"\n#EXTINF:2,\na.ts', 'https://a/').drm, true);

  assert.equal(core.parseHlsPlaylist('<html>not a playlist</html>', 'https://a/'), null);
  assert.equal(core.parseHlsPlaylist('', 'https://a/'), null);
});

test('reads DASH manifests', () => {
  assert.equal(core.parseIsoDuration('PT1H2M3.5S'), 3723.5);
  assert.equal(core.parseIsoDuration('PT45S'), 45);
  assert.equal(core.parseIsoDuration('P1DT1S'), 86401);
  assert.equal(core.parseIsoDuration('soon'), null);
  assert.equal(core.parseIsoDuration('P'), null);

  assert.deepEqual(
    core.parseDashManifest('<?xml version="1.0"?>\n<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="static" mediaPresentationDuration="PT2M30S"><Period/></MPD>'),
    { duration: 150, live: false, drm: false }
  );
  const protectedLive = core.parseDashManifest('<MPD type="dynamic"><Period><AdaptationSet><ContentProtection schemeIdUri="urn:uuid:edef8ba9"/></AdaptationSet></Period></MPD>');
  assert.deepEqual(protectedLive, { duration: null, live: true, drm: true });
  assert.equal(core.parseDashManifest('#EXTM3U'), null);
});

test('picks the stream that is the video being watched', () => {
  const advert = { url: 'ad', ok: true, kind: 'hls', master: true, duration: 15, live: false };
  const master = { url: 'master', ok: true, kind: 'hls', master: true, duration: 1800.4, live: false };
  const quality = { url: 'q720', ok: true, kind: 'hls', duration: 1800.4, live: false };

  // The advert was requested first, but it is not half an hour long.
  assert.equal(core.pickStream([advert, quality, master], 1800).stream.url, 'master');
  assert.equal(core.pickStream([advert, quality], 1800).stream.url, 'q720');
  // Nothing matches: do not guess the advert when a file of unknown length is there.
  const file = { url: 'file', ok: true, kind: 'file' };
  assert.equal(core.pickStream([advert, file], 600).stream.url, 'file');
  // No usable length to go by: first found.
  assert.equal(core.pickStream([advert, master], NaN).stream.url, 'ad');

  const liveStream = { url: 'live', ok: true, kind: 'hls', master: true, live: true, duration: 30 };
  assert.equal(core.pickStream([advert, liveStream], Infinity).stream.url, 'live');

  // Why nothing could be picked.
  assert.deepEqual(core.pickStream([], 60), { stream: null, reason: 'none' });
  assert.equal(core.pickStream([{ url: 'x', ok: true, kind: 'dash', drm: true }], 60).reason, 'drm');
  assert.equal(core.pickStream([{ url: 'x', ok: false, error: 'forbidden' }], 60).reason, 'forbidden');
  assert.equal(core.pickStream([{ url: 'x', ok: false, error: 'network' }], 60).reason, 'unreachable');
  // A protected stream is never picked, even when it is the only match.
  assert.equal(core.pickStream([{ ...master, drm: true }, advert], 1800).stream.url, 'ad');
});

test('describes a stream for the cast device', () => {
  assert.deepEqual(
    core.castMediaInfo(
      { url: 'https://cdn.example/master.m3u8', kind: 'hls', ok: true, duration: 600, fmp4: true },
      { title: 'Episode 1', poster: 'https://site.example/poster.jpg' }
    ),
    {
      contentId: 'https://cdn.example/master.m3u8',
      contentUrl: 'https://cdn.example/master.m3u8',
      contentType: 'application/x-mpegURL',
      streamType: 'BUFFERED',
      metadata: { metadataType: 0, title: 'Episode 1', images: [{ url: 'https://site.example/poster.jpg' }] },
      duration: 600,
      hlsSegmentFormat: 'fmp4',
      hlsVideoSegmentFormat: 'fmp4'
    }
  );
  const live = core.castMediaInfo({ url: 'https://cdn.example/live.mpd', kind: 'dash', ok: true, live: true, duration: 30 }, { poster: 'blob:nope' });
  assert.equal(live.streamType, 'LIVE');
  assert.equal('duration' in live, false);
  assert.equal('images' in live.metadata, false);
});

test('a video playing a plain URL is cast from that URL', () => {
  const finder = createStreamFinder();
  finder.note('https://cdn.example/other/master.m3u8');

  const source = { src: 'https://cdn.example/film', type: 'video/mp4' };
  assert.deepEqual(
    finder.candidates(video({ currentSrc: 'https://cdn.example/film', querySelectorAll: () => [source] })),
    [{ url: 'https://cdn.example/film', kind: 'file', contentType: 'video/mp4' }]
  );
  assert.deepEqual(
    finder.candidates(video({ currentSrc: 'https://cdn.example/live/index.m3u8' })),
    [{ url: 'https://cdn.example/live/index.m3u8', kind: 'hls', contentType: '' }]
  );
});

test('a video fed through a blob is cast from the manifests the page requested', () => {
  const finder = createStreamFinder();
  const player = video({ currentSrc: 'blob:https://site.example/abcd' });
  assert.deepEqual(finder.candidates(player), []);
  assert.equal(finder.hasCandidate(player), false);

  finder.note('https://cdn.example/v/master.m3u8?token=1');
  finder.note('https://cdn.example/v/segment-001.ts'); // not a manifest
  finder.note('https://cdn.example/v/720p.m3u8?token=1');
  finder.note('https://cdn.example/v/720p.m3u8?token=2'); // re-fetched: same playlist, newer address
  finder.note('https://cdn.example/v/manifest.mpd');

  assert.deepEqual(finder.candidates(player).map((candidate) => [candidate.url, candidate.kind]), [
    ['https://cdn.example/v/master.m3u8?token=1', 'hls'],
    ['https://cdn.example/v/720p.m3u8?token=2', 'hls'],
    ['https://cdn.example/v/manifest.mpd', 'dash']
  ]);
  assert.equal(finder.hasCandidate(player), true);

  // The same goes for a MediaSource attached through srcObject.
  assert.equal(finder.candidates(video({ srcObject: {} })).length, 3);
});

test('a long list of manifests is cut down keeping both ends', () => {
  const finder = createStreamFinder();
  for (let index = 0; index < 20; index += 1) {
    finder.note(`https://cdn.example/v/${index}.m3u8`);
  }
  const urls = finder.candidates(video({ currentSrc: 'blob:x' })).map((candidate) => candidate.url.match(/(\d+)\.m3u8/)[1]);
  assert.deepEqual(urls, ['0', '1', '14', '15', '16', '17', '18', '19']);
});

test('nothing to cast for a camera stream, a data URL or no source', () => {
  const finder = createStreamFinder();
  finder.note('https://cdn.example/v/master.m3u8');
  assert.deepEqual(finder.candidates(video()), []);
  assert.deepEqual(finder.candidates(video({ currentSrc: 'data:video/mp4;base64,AAAA' })), []);
  assert.deepEqual(finder.candidates(null), []);
  assert.deepEqual(finder.candidates({ tagName: 'DIV' }), []);
});

// A stand-in for fetch: answers from a table of url -> { status, type, body }.
function withFetch(table, run) {
  const original = globalThis.fetch;
  const seen = [];
  globalThis.fetch = async (url, options) => {
    seen.push({ url, options });
    const entry = table[url];
    if (!entry) {
      throw new TypeError('Failed to fetch');
    }
    return new Response(entry.body || '', {
      status: entry.status || 200,
      headers: { 'content-type': entry.type || 'text/plain' }
    });
  };
  return run(seen).finally(() => { globalThis.fetch = original; });
}

test('checking a stream says what it is, or why it could not be read', () => withFetch({
  'https://cdn.example/v/master.m3u8': { type: 'application/vnd.apple.mpegurl', body: '\n#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1\n720.m3u8\n' },
  'https://cdn.example/v/720.m3u8': { body: '#EXTM3U\n#EXT-X-MAP:URI="i.mp4"\n#EXTINF:10,\na.m4s\n#EXTINF:10,\nb.m4s\n#EXT-X-ENDLIST\n' },
  'https://cdn.example/film.mp4': { type: 'video/mp4', body: 'not read' },
  'https://cdn.example/odd.mp4': { type: 'application/octet-stream', body: 'bytes' },
  'https://cdn.example/dash/manifest.mpd': { type: 'application/dash+xml', body: '<MPD type="static" mediaPresentationDuration="PT1M"></MPD>' },
  'https://cdn.example/private.m3u8': { status: 403 },
  'https://cdn.example/gone.m3u8': { status: 404 },
  'https://cdn.example/login.m3u8': { type: 'text/html', body: '<html>Please sign in</html>' },
  'https://cdn.example/broken/master.m3u8': { body: '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1\nmissing.m3u8\n' },
  'https://cdn.example/broken/missing.m3u8': { status: 410 }
}, async (seen) => {
  const options = { credentials: 'omit', referrerPolicy: 'no-referrer' };

  assert.deepEqual(await core.inspectStream('https://cdn.example/v/master.m3u8', options), {
    url: 'https://cdn.example/v/master.m3u8', ok: true, kind: 'hls', drm: false, master: true, duration: 20, live: false, fmp4: true
  });
  // Asked the way the caller said, for the playlist and the quality inside it.
  assert.deepEqual(seen.map((request) => [request.url, request.options.credentials, request.options.referrerPolicy]), [
    ['https://cdn.example/v/master.m3u8', 'omit', 'no-referrer'],
    ['https://cdn.example/v/720.m3u8', 'omit', 'no-referrer']
  ]);

  assert.deepEqual(await core.inspectStream('https://cdn.example/film.mp4'), {
    url: 'https://cdn.example/film.mp4', ok: true, kind: 'file', contentType: 'video/mp4'
  });
  assert.equal((await core.inspectStream('https://cdn.example/odd.mp4')).ok, true);
  assert.deepEqual(await core.inspectStream('https://cdn.example/dash/manifest.mpd'), {
    url: 'https://cdn.example/dash/manifest.mpd', ok: true, kind: 'dash', duration: 60, live: false, drm: false
  });

  const error = async (url) => (await core.inspectStream(url)).error;
  assert.equal(await error('https://cdn.example/private.m3u8'), 'forbidden');
  assert.equal(await error('https://cdn.example/gone.m3u8'), 'http 404');
  assert.equal(await error('https://cdn.example/login.m3u8'), 'not a stream');
  assert.equal(await error('https://cdn.example/broken/master.m3u8'), 'http 410');
  assert.equal(await error('https://nowhere.example/x.m3u8'), 'network');
}));
