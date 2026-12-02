import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import dashboard from '../api/dashboard.js';

const authorization = 'Basic ' + Buffer.from('operator:test-password').toString('base64');

function setEnv(t, settings) {
  for (const [key, value] of Object.entries(settings)) {
    const previous = process.env[key];
    process.env[key] = value;
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
  }
}

async function invoke(url, { method = 'GET', headers = {} } = {}) {
  const request = Object.assign(Readable.from([]), {
    url, method, headers: { host: 'accord-example.vercel.app', ...headers },
  });
  const received = new Map();
  const response = {
    setHeader(name, value) { received.set(name.toLowerCase(), value); },
    writeHead(status, headers) {
      this.status = status;
      for (const [name, value] of Object.entries(headers)) this.setHeader(name, value);
    },
    end(body) { this.body = body; },
  };
  await dashboard(request, response);
  return { status: response.status, headers: received, body: response.body?.toString() };
}

test('Vercel dashboard protects pages and data and reports missing deployment settings', async t => {
  setEnv(t, {
    ACCORD_DASHBOARD_USERNAME: '', ACCORD_DASHBOARD_PASSWORD: '',
    SUPABASE_URL: '', SUPABASE_SECRET_KEY: '', SUPABASE_SERVICE_ROLE_KEY: '',
  });
  assert.equal((await invoke('/api/dashboard?__route=home')).status, 503);
  process.env.ACCORD_DASHBOARD_USERNAME = 'operator';
  process.env.ACCORD_DASHBOARD_PASSWORD = 'test-password';
  const denied = await invoke('/api/dashboard?__route=home');
  assert.equal(denied.status, 401);
  assert.match(denied.headers.get('www-authenticate'), /^Basic/);
  assert.equal((await invoke('/api/dashboard?__route=data', { headers: { authorization } })).status, 503);
});

test('Vercel routes serve the dashboard, read Supabase and reject retired import endpoints', async t => {
  setEnv(t, {
    ACCORD_DASHBOARD_USERNAME: 'operator',
    ACCORD_DASHBOARD_PASSWORD: 'test-password',
    SUPABASE_URL: 'https://project.example',
    SUPABASE_SECRET_KEY: 'sb_secret_test',
  });

  const requests = t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url.host, 'project.example');
    assert.equal(options.method, undefined);
    return Response.json([]);
  });
  const headers = { authorization };
  const home = await invoke('/api/dashboard?__route=home', { headers });
  assert.equal(home.status, 200);
  assert.match(home.body, /Maintenance overview/);
  const data = await invoke('/api/dashboard?__route=data', { headers });
  assert.equal(data.status, 200);
  assert.equal(JSON.parse(data.body).polling, true);
  assert.equal(JSON.parse(data.body).backend, 'supabase');
  const noChange = await invoke('/api/dashboard?__route=data&revision=empty', { headers });
  assert.equal(noChange.status, 204);
  assert.equal((await invoke('/api/dashboard?__route=upload-catalog', { headers, method: 'POST' })).status, 404);
  assert.equal((await invoke('/api/upload/sales', { headers, method: 'POST' })).status, 404);
  assert.equal((await invoke('/api/seed', { headers, method: 'POST' })).status, 404);
  assert.equal(requests.mock.callCount(), 2);
});
