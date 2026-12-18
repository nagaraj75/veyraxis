const http = require('http');
const fs = require('fs');
const path = require('path');
const { handleApi } = require('./lib/router');

const root = __dirname;
const port = Number(process.env.PORT) || 3000;
const types = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.ico': 'image/x-icon'
};

const server = http.createServer((req, res) => {
  const urlPath = decodeURIComponent(new URL(req.url, 'http://localhost').pathname);
  if (urlPath.startsWith('/api/')) {
    return handleApi(req, res, urlPath);
  }
  const file = path.resolve(root, '.' + (urlPath === '/' ? '/index.html' : urlPath));
  if (!file.startsWith(root + path.sep) || path.basename(file).startsWith('.')) {
    res.writeHead(403, { 'Content-Type': 'text/plain' });
    return res.end('Forbidden');
  }
  fs.readFile(file, (err, buf) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      return res.end('Not found');
    }
    res.writeHead(200, {
      'Content-Type': types[path.extname(file)] || 'application/octet-stream',
      'Cache-Control': 'no-cache'
    });
    res.end(buf);
  });
});

function startListening(p) {
  server.once('error', err => {
    if (err.code === 'EADDRINUSE' && !process.env.PORT && p < port + 10) {
      console.warn(`Port ${p} is in use, trying ${p + 1}...`);
      return startListening(p + 1);
    }
    console.error(`Failed to start server on port ${p}: ${err.message}`);
    process.exit(1);
  });
  server.listen(p, () => console.log(`Control plane running at http://localhost:${p}`));
}

startListening(port);
