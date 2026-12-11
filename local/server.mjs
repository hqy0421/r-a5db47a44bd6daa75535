
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { MediaStore } from './media-store.mjs';
import { pngDimensions } from './cdp.mjs';

const digestPattern = /^[a-f0-9]{64}$/;

const mime = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png'
};

const copyBodyLimit = 32 * 1024 * 1024;

function readRequestBody(request, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let settled = false;
    request.on('data', chunk => {
      size += chunk.length;
      if (size > limit) {
        if (!settled) {
          settled = true;
          reject(new Error('副本超过 32 MB。'));
        }
        request.destroy();
        return;
      }
      chunks.push(chunk);
    });
    request.on('end', () => {
      if (!settled) {
        settled = true;
        resolve(Buffer.concat(chunks));
      }
    });
    request.on('error', error => {
      if (!settled) {
        settled = true;
        reject(error);
      }
    });
  });
}

function send(response, code, type, body, options = {}) {
  response.writeHead(code, {
    'Content-Type': type,
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': options.cache ?? 'no-store',
    'X-Content-Type-Options': 'nosniff'
  });
  response.end(options.head ? undefined : body);
}

function json(response, code, document) {
  send(response, code, 'application/json; charset=utf-8', JSON.stringify(document));
}

function staticPath(pathname) {
  if (pathname === '/') {
    return 'index.html';
  }
  if (['/theme.css', '/desk.js', '/favicon.png'].includes(pathname)) {
    return pathname.slice(1);
  }
  if (/^\/(?:gallery|transition|capture|analysis|review|publish)\/[a-z-]+\.(?:js|css)$/.test(pathname)) {
    return pathname.slice(1);
  }
  if (/^\/art\/[a-z-]+\.png$/.test(pathname)) {
    return pathname.slice(1);
  }
  return null;
}

export async function startServer({ site, runtime, capture, port = 0 }) {
  const media = new MediaStore(join(runtime, 'media'));
  let origin;
  let activeCapture;
  const server = createServer(async (request, response) => {
    if (!origin || request.headers.host !== new URL(origin).host) {
      return json(response, 421, { error: 'Use the local workbench address.' });
    }
    const url = new URL(request.url, origin);
    try {
      if (url.pathname === '/api/capture' && request.method === 'POST') {
        if (request.headers.origin !== origin || request.headers['x-ledger-capture'] !== 'workbench') {
          return json(response, 403, { error: 'Open the recorder workbench before taking a screenshot.' });
        }
        if (!capture) {
          return json(response, 503, { error: 'The live recorder is offline.' });
        }
        if (activeCapture) {
          return json(response, 409, { error: 'The browser is still exposing the preceding image.' });
        }
        activeCapture = capture(origin).then(image => media.storeCapture(image));
        try {
          return json(response, 201, await activeCapture);
        } finally {
          activeCapture = null;
        }
      }
      if (url.pathname === '/api/copy' && request.method === 'POST') {
        if (request.headers.origin !== origin || request.headers['x-ledger-capture'] !== 'workbench') {
          return json(response, 403, { error: 'Open the workbench before handing over a rehearsal copy.' });
        }
        let body;
        try {
          body = JSON.parse((await readRequestBody(request, copyBodyLimit)).toString('utf8'));
        } catch (error) {
          return json(response, 400, { error: error.message || '副本内容无法读取。' });
        }
        const entries = body?.endpoints;
        if (!entries || typeof entries !== 'object' || Array.isArray(entries)) {
          return json(response, 400, { error: '副本缺少开场 / 收场端点图片。' });
        }
        const saved = {};
        for (const [key, entry] of Object.entries(entries)) {
          if (key !== 'before' && key !== 'after') {
            return json(response, 400, { error: '副本只接受开场（before）与收场（after）两个端点。' });
          }
          if (!entry || typeof entry.data !== 'string' || !digestPattern.test(entry.digest ?? '')) {
            return json(response, 400, { error: key + ' 副本图片索引不完整。' });
          }
          let image;
          try {
            image = Buffer.from(entry.data, 'base64');
          } catch {
            return json(response, 400, { error: key + ' 图片 base64 无效。' });
          }
          if (image.length === 0 || createHash('sha256').update(image).digest('hex') !== entry.digest) {
            return json(response, 400, { error: key + ' 图片摘要与排练索引不符，已拒绝写入本机媒体库。' });
          }
          let size;
          try {
            size = pngDimensions(image);
          } catch {
            return json(response, 400, { error: key + ' 携带的图片不是有效 PNG。' });
          }
          saved[key] = await media.storeCapture({ image, ...size });
        }
        return json(response, 201, { endpoints: saved });
      }
      if (request.method !== 'GET' && request.method !== 'HEAD') {
        return json(response, 405, { error: 'Method unavailable.' });
      }
      const options = { head: request.method === 'HEAD' };
      const mediaMatch = url.pathname.match(/^\/media\/([a-f0-9]{64})\.png$/);
      if (mediaMatch) {
        const bytes = await media.read(mediaMatch[1]);
        if (bytes) {
          return send(response, 200, mime['.png'], bytes, { ...options, cache: 'private, max-age=31536000, immutable' });
        }
      }
      const relative = staticPath(url.pathname);
      if (relative) {
        const bytes = await readFile(join(site, relative));
        return send(response, 200, mime[extname(relative)], bytes, options);
      }
      return json(response, 404, { error: 'This workbench resource is unavailable.' });
    } catch (error) {
      return json(response, error.code === 'ENOENT' ? 404 : 500, {
        error: url.pathname === '/api/capture' ? error.message : 'This workbench resource is unavailable.'
      });
    }
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });
  origin = 'http://127.0.0.1:' + server.address().port;
  return {
    origin,
    close: () => new Promise(resolve => {
      server.close(resolve);
      server.closeAllConnections();
    })
  };
}
