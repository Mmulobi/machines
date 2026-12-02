import type { IncomingMessage, ServerResponse } from 'node:http';
import { createHash, timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { promisify } from 'node:util';
import { gzip } from 'node:zlib';
import { loadDataset } from './ingest.js';
import { configuredStore } from './supabase.js';

const compress = promisify(gzip);
const hash = (value: string) => createHash('sha256').update(value).digest();

class RequestError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

function sendJson(response: ServerResponse, status: number, data: unknown) {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  response.end(JSON.stringify(data));
}

async function sendContent(
  request: IncomingMessage, response: ServerResponse, content: Buffer, contentType: string, cacheControl: string,
) {
  const gzipOption = request.headers['accept-encoding']?.toLowerCase().split(',')
    .map(option => option.trim().split(';').map(part => part.trim()))
    .find(([encoding]) => encoding === 'gzip');
  const weight = gzipOption?.[1]?.split('=')[1];
  const zipped = content.length >= 1024 && gzipOption !== undefined && Number(weight ?? 1) > 0;
  const body = zipped ? await compress(content, { level: 4 }) : content;
  response.writeHead(200, {
    'Content-Type': `${contentType}; charset=utf-8`,
    'Cache-Control': cacheControl,
    'Vary': 'Accept-Encoding',
    'Content-Length': body.length,
    ...(zipped ? { 'Content-Encoding': 'gzip' } : {}),
  });
  response.end(body);
}

function sendDataset(request: IncomingMessage, response: ServerResponse, data: unknown) {
  return sendContent(request, response, Buffer.from(JSON.stringify(data)), 'application/json', 'no-store');
}

const assets: Record<string, [string, string]> = {
  '/': ['public/index.html', 'text/html'],
  '/styles.css': ['public/styles.css', 'text/css'],
  '/app.js': ['dist/app.js', 'text/javascript'],
  '/domain.js': ['dist/domain.js', 'text/javascript'],
};

const hostedRoutes = {
  home: '/',
  data: '/api/data',
};

export function createDashboardHandler({ hosted = false } = {}) {
  // Local mode keeps a persistent Supabase event connection. Hosted invocations are stateless.
  const localStore = hosted ? null : configuredStore();
  const listeners = new Set<ServerResponse>();
  const notify = () => {
    for (const listener of listeners) listener.write('event: change\ndata: updated\n\n');
  };
  localStore?.watch(notify);

  return async (request: IncomingMessage, response: ServerResponse) => {
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('Content-Security-Policy', "default-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'");
    try {
      const url = new URL(request.url ?? '/', 'http://localhost');
      const route = url.searchParams.get('__route');
      const path = hosted && route && Object.hasOwn(hostedRoutes, route)
        ? hostedRoutes[route as keyof typeof hostedRoutes] : url.pathname;
      let store = localStore;
      if (hosted) {
        const user = process.env.ACCORD_DASHBOARD_USERNAME?.trim();
        const password = process.env.ACCORD_DASHBOARD_PASSWORD;
        if (!user || !password || user.includes(':')) {
          throw new RequestError(503, 'Set ACCORD_DASHBOARD_USERNAME and ACCORD_DASHBOARD_PASSWORD in the Vercel environment.');
        }
        const authorization = request.headers.authorization ?? '';
        const expected = 'Basic ' + Buffer.from(`${user}:${password}`).toString('base64');
        const token = authorization.replace(/^basic /i, 'Basic ');
        if (!timingSafeEqual(hash(token), hash(expected))) {
          response.setHeader('WWW-Authenticate', 'Basic realm="Accord dashboard", charset="UTF-8"');
          throw new RequestError(401, 'Sign in to open the Accord dashboard.');
        }
        try {
          store = configuredStore();
        } catch {
          throw new RequestError(503, 'Check the Supabase project URL and server key in the Vercel environment.');
        }
        if (!store) {
          throw new RequestError(503, 'Set SUPABASE_URL and a Supabase server key in the Vercel environment.');
        }
      }
      if (store && !hosted) {
        const authority = request.headers.host ?? '';
        if (!/^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/i.test(authority)) {
          throw new RequestError(403, 'Use a loopback address to open the dashboard.');
        }
      }
      if (request.method === 'GET' && path === '/api/data') {
        if (!store) return await sendDataset(request, response, { backend: 'local', dataset: await loadDataset() });
        const result = await store.read(url.searchParams.get('revision'));
        if (!result) {
          response.writeHead(204, { 'Cache-Control': 'no-store' });
          return response.end();
        }
        return await sendDataset(request, response, { backend: 'supabase', ...(hosted ? { polling: true } : {}), ...result });
      }
      if (store && !hosted && request.method === 'GET' && path === '/api/events') {
        response.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform' });
        response.write('event: change\ndata: connected\n\n');
        listeners.add(response);
        const heartbeat = setInterval(() => response.write(': heartbeat\n\n'), 20_000);
        response.on('close', () => {
          clearInterval(heartbeat);
          listeners.delete(response);
        });
        return;
      }
      if (request.method === 'GET' && (!hosted || path === '/') && Object.hasOwn(assets, path)) {
        const [filename, mediaType] = assets[path];
        const content = await readFile(resolve(filename));
        return await sendContent(request, response, content, mediaType, hosted ? 'private, no-store' : 'no-cache');
      }
      sendJson(response, 404, { error: 'Page not found.' });
    } catch (error) {
      if (error instanceof RequestError) return sendJson(response, error.status, { error: error.message });
      console.error(error instanceof Error ? error.message : 'Unknown request failure');
      const message = error instanceof Error && error.message.startsWith('Supabase returned HTTP')
        ? error.message : 'The data operation failed. Check the server log and try again.';
      sendJson(response, 500, { error: message });
    }
  };
}
