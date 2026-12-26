/*
 * Minimal static file server for the test fixtures.
 *
 * - Supports HTTP Range requests, which Chromium needs in order to seek media.
 * - Listens on all loopback names, so the same port can be reached as
 *   localhost, 127.0.0.1 and *.localhost. Those are different origins (and
 *   different sites), which is what the cross-origin iframe tests rely on.
 */
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');

const FIXTURES_DIR = path.join(__dirname, '..', 'fixtures');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.webm': 'video/webm',
  '.wav': 'audio/wav',
  '.m3u8': 'application/vnd.apple.mpegurl',
  '.png': 'image/png',
  '.json': 'application/json'
};

function startServer({ port = 0, root = FIXTURES_DIR } = {}) {
  const server = http.createServer((request, response) => {
    const url = new URL(request.url, 'http://localhost');
    let pathname = decodeURIComponent(url.pathname);
    if (pathname.endsWith('/')) {
      pathname += 'index.html';
    }

    const filePath = path.normalize(path.join(root, pathname));
    if (!filePath.startsWith(root)) {
      response.writeHead(403).end('Forbidden');
      return;
    }

    // ?gate=referer: only answered for requests that carry a Referer, the way
    // many streaming hosts only serve their playlists to their own player.
    if (url.searchParams.get('gate') === 'referer' && !request.headers.referer) {
      response.writeHead(404, { 'Content-Type': 'text/plain' }).end('Not found');
      return;
    }

    fs.stat(filePath, (error, stat) => {
      if (error || !stat.isFile()) {
        response.writeHead(404, { 'Content-Type': 'text/plain' }).end('Not found');
        return;
      }

      const headers = {
        'Content-Type': MIME[path.extname(filePath)] || 'application/octet-stream',
        'Accept-Ranges': 'bytes',
        'Cache-Control': 'no-store'
      };

      // Lets a fixture opt in to being served with CORS headers (?cors=1).
      if (url.searchParams.has('cors')) {
        headers['Access-Control-Allow-Origin'] = '*';
      }

      const range = /^bytes=(\d*)-(\d*)$/.exec(request.headers.range || '');
      if (range) {
        const start = range[1] ? Number(range[1]) : 0;
        const end = range[2] ? Math.min(Number(range[2]), stat.size - 1) : stat.size - 1;
        if (start > end || start >= stat.size) {
          response.writeHead(416, { 'Content-Range': `bytes */${stat.size}` }).end();
          return;
        }
        response.writeHead(206, {
          ...headers,
          'Content-Range': `bytes ${start}-${end}/${stat.size}`,
          'Content-Length': end - start + 1
        });
        fs.createReadStream(filePath, { start, end }).pipe(response);
        return;
      }

      response.writeHead(200, { ...headers, 'Content-Length': stat.size });
      if (request.method === 'HEAD') {
        response.end();
        return;
      }
      fs.createReadStream(filePath).pipe(response);
    });
  });

  return new Promise((resolve, reject) => {
    server.on('error', reject);
    // No host argument: listen on the unspecified address so both IPv4 and
    // IPv6 loopback names resolve to this server.
    server.listen(port, () => {
      resolve({
        server,
        port: server.address().port,
        close: () => new Promise((done) => server.close(done))
      });
    });
  });
}

module.exports = { startServer, FIXTURES_DIR };

if (require.main === module) {
  startServer({ port: Number(process.env.PORT) || 8787 }).then(({ port }) => {
    console.log(`Fixtures served at http://localhost:${port}/`);
  });
}
