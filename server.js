const http = require('http');
const fs = require('fs');
const path = require('path');

const ROOT = __dirname;
const PORT = Number(process.env.PORT || 8000);

const API_ROUTES = {
  '/api/telemetry': require('./api/telemetry'),
  '/api/payouts': require('./api/payouts'),
  '/api/cron/monthly-payout': require('./api/cron/monthly-payout'),
  '/api/nodes/register': require('./api/nodes/register'),
  '/api/nodes/heartbeat': require('./api/nodes/heartbeat'),
  '/api/nodes/leaderboard': require('./api/nodes/leaderboard'),
  '/api/jobs/submit': require('./api/jobs/submit'),
  '/api/jobs/status': require('./api/jobs/status'),
  '/api/jobs/complete': require('./api/jobs/complete')
};

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.md': 'text/markdown; charset=utf-8',
  '.py': 'text/x-python; charset=utf-8',
  '.bat': 'application/x-msdos-program'
};

function createResponseAdapter(nodeRes) {
  let code = 200;
  return {
    setHeader(k, v) {
      nodeRes.setHeader(k, v);
    },
    status(c) {
      code = c;
      return this;
    },
    json(payload) {
      if (!nodeRes.headersSent) {
        nodeRes.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
      }
      nodeRes.end(JSON.stringify(payload));
      return this;
    },
    end(chunk = '') {
      if (!nodeRes.headersSent) nodeRes.writeHead(code);
      nodeRes.end(chunk);
      return this;
    }
  };
}

function readJsonBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size <= 65536) chunks.push(c);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        resolve({});
      }
    });
    req.on('error', () => resolve({}));
  });
}

function isAllowedStaticPath(relPath) {
  const clean = relPath.replace(/^\/+/, '');
  if (!clean || clean.includes('..')) return false;
  const low = clean.toLowerCase();
  if (low.startsWith('.') || low.startsWith('api/') || low.startsWith('node_modules/') || low.startsWith('cloudflare/')) return false;
  if (low === 'server.js' || low === 'package.json' || low === 'package-lock.json') return false;
  if (low.includes('keypair') || low.includes('.env')) return false;
  return true;
}

const server = http.createServer(async (req, res) => {
  const u = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
  const handler = API_ROUTES[u.pathname];

  if (handler) {
    const reqCompat = {
      method: req.method,
      headers: req.headers,
      socket: req.socket,
      query: Object.fromEntries(u.searchParams.entries()),
      body: req.method === 'POST' ? await readJsonBody(req) : undefined
    };
    const resCompat = createResponseAdapter(res);
    try {
      await handler(reqCompat, resCompat);
    } catch (err) {
      if (!res.headersSent) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: err && err.message ? err.message : 'Internal error' }));
      }
    }
    return;
  }

  const targetRel = u.pathname === '/' ? 'index.html' : decodeURIComponent(u.pathname);
  if (!isAllowedStaticPath(targetRel)) {
    res.writeHead(404);
    res.end('Not found');
    return;
  }

  const fullPath = path.resolve(ROOT, targetRel.replace(/^\/+/, ''));
  if (!fullPath.startsWith(ROOT) || !fs.existsSync(fullPath) || !fs.statSync(fullPath).isFile()) {
    res.writeHead(404);
    res.end('Not found');
    return;
  }

  const ext = path.extname(fullPath).toLowerCase();
  res.writeHead(200, { 'Content-Type': MIME_TYPES[ext] || 'application/octet-stream' });
  fs.createReadStream(fullPath).pipe(res);
});

if (require.main === module) {
  server.listen(PORT, '0.0.0.0', () => {
    console.log(`Decentralized AI Mesh ($DEAIM) standalone server listening on http://0.0.0.0:${PORT}`);
  });
}

module.exports = { server };
