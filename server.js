// Gift log server. No dependencies: Node's own HTTP server and SQLite.
import http from 'node:http';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, mkdirSync } from 'node:fs';
import { readFile, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC = path.join(ROOT, 'public');
const COLLECTIONS = new Set(['gifts', 'people', 'settings']);
const ID = /^[A-Za-z0-9_-]{1,64}$/;
const PHOTO = /^[a-f0-9]{32}\.jpg$/;
const MB = 1024 * 1024;
const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
};
const CSP = [
  "default-src 'self'",
  "img-src 'self' blob:",
  "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
  'font-src https://fonts.gstatic.com',
  "frame-ancestors 'none'",
  "base-uri 'none'",
  "form-action 'self'",
].join('; ');

class HttpError extends Error {
  constructor(status, code) {
    super(code);
    this.status = status;
    this.code = code;
  }
}

const digest = (s) => createHash('sha256').update(s).digest();

async function readBody(req, limit) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw new HttpError(413, 'too_large');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function readJson(req, limit) {
  if (!req.headers['content-type']?.startsWith('application/json')) {
    throw new HttpError(415, 'json_only');
  }
  let value;
  try {
    value = JSON.parse((await readBody(req, limit)).toString('utf8'));
  } catch (e) {
    throw e instanceof HttpError ? e : new HttpError(400, 'bad_json');
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new HttpError(400, 'bad_json');
  }
  return value;
}

async function askClaude({ prompt, images = [] }, { apiKey, model, fetchImpl }) {
  if (typeof prompt !== 'string' || !prompt.trim() || prompt.length > 60_000) {
    throw new HttpError(400, 'bad_prompt');
  }
  if (!Array.isArray(images) || images.length > 3 || images.some((i) => typeof i !== 'string')) {
    throw new HttpError(400, 'image_rejected');
  }
  let res;
  try {
    res = await fetchImpl('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-api-key': apiKey,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify({
        model,
        max_tokens: 4000,
        messages: [
          {
            role: 'user',
            content: [
              ...images.map((data) => ({
                type: 'image',
                source: { type: 'base64', media_type: 'image/jpeg', data },
              })),
              { type: 'text', text: prompt },
            ],
          },
        ],
      }),
      signal: AbortSignal.timeout(120_000),
    });
  } catch {
    throw new HttpError(502, 'upstream_error');
  }
  if (!res.ok) {
    console.error('Claude API error', res.status, (await res.text().catch(() => '')).slice(0, 500));
    if (res.status === 401 || res.status === 403) throw new HttpError(502, 'bad_key');
    if (res.status === 429 || res.status === 529) throw new HttpError(429, 'rate_limited');
    throw new HttpError(502, 'upstream_error');
  }
  const reply = await res.json();
  if (reply.stop_reason === 'refusal') throw new HttpError(422, 'refused');
  const text = (reply.content || [])
    .filter((block) => block.type === 'text')
    .map((block) => block.text)
    .join('')
    .trim();
  if (!text || reply.stop_reason === 'max_tokens') throw new HttpError(502, 'upstream_error');
  return { text };
}

export function createApp({
  dataDir,
  password = '',
  apiKey = '',
  model = 'claude-sonnet-5-6',
  fetchImpl = fetch,
}) {
  const photoDir = path.join(dataDir, 'photos');
  mkdirSync(photoDir, { recursive: true });
  const db = new DatabaseSync(path.join(dataDir, 'gift-log.db'));
  db.exec(`CREATE TABLE IF NOT EXISTS docs (
    collection TEXT NOT NULL, id TEXT NOT NULL, body TEXT NOT NULL,
    PRIMARY KEY (collection, id))`);
  const sql = {
    list: db.prepare('SELECT id, body FROM docs WHERE collection = ?'),
    get: db.prepare('SELECT body FROM docs WHERE collection = ? AND id = ?'),
    put: db.prepare('INSERT OR REPLACE INTO docs (collection, id, body) VALUES (?, ?, ?)'),
    del: db.prepare('DELETE FROM docs WHERE collection = ? AND id = ?'),
  };

  // Every open page listens here, so both people see each other's changes.
  const listeners = new Set();
  const announce = (collection) => {
    for (const res of listeners) res.write(`data: ${collection}\n\n`);
  };
  const heartbeat = setInterval(() => {
    for (const res of listeners) res.write(': ping\n\n');
  }, 25_000);
  heartbeat.unref();

  const wanted = digest(password);
  const signedIn = (req) => {
    if (!password) return true;
    const [scheme, value] = (req.headers.authorization || '').split(' ');
    if (scheme?.toLowerCase() !== 'basic' || !value) return false;
    const pair = Buffer.from(value, 'base64').toString('utf8');
    return timingSafeEqual(digest(pair.slice(pair.indexOf(':') + 1)), wanted);
  };

  const json = (res, status, value) => {
    res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    res.end(JSON.stringify(value));
  };

  async function route(req, res) {
    if (!signedIn(req)) {
      res.writeHead(401, { 'www-authenticate': 'Basic realm="Gift log", charset="UTF-8"' });
      return res.end('Password needed');
    }
    // Browsers resend the password by themselves, so refuse changes started by other sites.
    if (!['GET', 'HEAD'].includes(req.method)) {
      const site = req.headers['sec-fetch-site'];
      const origin = req.headers.origin;
      if (
        (site && site !== 'same-origin') ||
        (origin && new URL(origin).host !== req.headers.host)
      ) {
        throw new HttpError(403, 'cross_site');
      }
    }

    const { pathname } = new URL(req.url, 'http://localhost');
    const [, area, a, b, extra] = pathname.split('/');

    if (area === 'api') {
      if (a === 'config' && req.method === 'GET') return json(res, 200, { ai: Boolean(apiKey) });

      if (a === 'events' && req.method === 'GET') {
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' });
        res.write('retry: 3000\n\n');
        listeners.add(res);
        return res.on('close', () => listeners.delete(res));
      }

      if (a === 'ask' && req.method === 'POST') {
        if (!apiKey) throw new HttpError(503, 'no_key');
        const body = await readJson(req, 12 * MB);
        return json(res, 200, await askClaude(body, { apiKey, model, fetchImpl }));
      }

      if (a === 'photos') {
        if (req.method === 'POST' && !b) {
          if (req.headers['content-type'] !== 'image/jpeg') throw new HttpError(415, 'jpeg_only');
          const image = await readBody(req, 5 * MB);
          if (image[0] !== 0xff || image[1] !== 0xd8) throw new HttpError(415, 'jpeg_only');
          const id = `${randomBytes(16).toString('hex')}.jpg`;
          await writeFile(path.join(photoDir, id), image);
          return json(res, 201, { id });
        }
        if (req.method === 'DELETE' && PHOTO.test(b || '')) {
          await unlink(path.join(photoDir, b)).catch(() => {});
          return json(res, 200, {});
        }
      }

      if (COLLECTIONS.has(a) && extra === undefined) {
        if (!b && req.method === 'GET') {
          return json(
            res,
            200,
            sql.list.all(a).map((r) => ({ id: r.id, data: JSON.parse(r.body) })),
          );
        }
        if (ID.test(b || '')) {
          if (req.method === 'PUT' || req.method === 'PATCH') {
            let doc = await readJson(req, MB / 4);
            if (req.method === 'PATCH') {
              const row = sql.get.get(a, b);
              if (!row) throw new HttpError(404, 'not_found');
              doc = { ...JSON.parse(row.body), ...doc };
            }
            sql.put.run(a, b, JSON.stringify(doc));
            announce(a);
            return json(res, 200, {});
          }
          if (req.method === 'DELETE') {
            sql.del.run(a, b);
            announce(a);
            return json(res, 200, {});
          }
        }
      }
      throw new HttpError(404, 'not_found');
    }

    if (req.method !== 'GET' && req.method !== 'HEAD') throw new HttpError(405, 'not_allowed');

    if (area === 'photos' && PHOTO.test(a || '')) {
      const image = await readFile(path.join(photoDir, a)).catch(() => null);
      if (!image) throw new HttpError(404, 'not_found');
      res.writeHead(200, {
        'content-type': 'image/jpeg',
        'cache-control': 'private, max-age=86400',
      });
      return res.end(image);
    }

    const name = pathname === '/' ? 'index.html' : pathname.slice(1);
    const type = TYPES[path.extname(name)];
    const file = path.join(PUBLIC, name);
    if (!type || path.dirname(file) !== PUBLIC || !existsSync(file)) {
      throw new HttpError(404, 'not_found');
    }
    res.writeHead(200, { 'content-type': type, 'cache-control': 'no-cache' });
    res.end(await readFile(file));
  }

  const server = http.createServer((req, res) => {
    res.setHeader('content-security-policy', CSP);
    res.setHeader('x-content-type-options', 'nosniff');
    res.setHeader('referrer-policy', 'no-referrer');
    route(req, res).catch((e) => {
      if (!(e instanceof HttpError)) console.error(e);
      if (res.headersSent) return res.end();
      json(res, e.status || 500, { code: e.status ? e.code : 'server_error' });
    });
  });
  server.on('close', () => {
    clearInterval(heartbeat);
    db.close();
  });
  return server;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const {
    PORT = '3000',
    HOST = '127.0.0.1',
    APP_PASSWORD,
    ANTHROPIC_API_KEY,
    CLAUDE_MODEL,
  } = process.env;
  const local = ['127.0.0.1', 'localhost', '::1'].includes(HOST);
  if (!local && !APP_PASSWORD) {
    console.error(
      'Set APP_PASSWORD before opening the gift log to other devices. It holds home addresses.',
    );
    process.exit(1);
  }
  createApp({
    dataDir: process.env.DATA_DIR || path.join(ROOT, 'data'),
    password: APP_PASSWORD,
    apiKey: ANTHROPIC_API_KEY,
    model: CLAUDE_MODEL || undefined,
  }).listen(Number(PORT), HOST, () => {
    console.log(`Gift log is running at http://${local ? 'localhost' : HOST}:${PORT}`);
    if (!ANTHROPIC_API_KEY)
      console.log('No ANTHROPIC_API_KEY set, so gifts and notes are typed by hand.');
  });
}
