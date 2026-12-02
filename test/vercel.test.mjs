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

async function invoke(url, { method = 'GET', headers = {}, body = [] } = {}) {
  const request = Object.assign(Readable.from(body), {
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

test('Vercel routes serve the dashboard, read Supabase and persist authorized uploads', async t => {
  setEnv(t, {
    ACCORD_DASHBOARD_USERNAME: 'operator',
    ACCORD_DASHBOARD_PASSWORD: 'test-password',
    SUPABASE_URL: 'https://project.example',
    SUPABASE_SECRET_KEY: 'sb_secret_test',
  });

  const requests = t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url.host, 'project.example');
    if (options.method === 'POST') {
      const saved = JSON.parse(options.body);
      assert.equal(saved.feed, 'catalog');
      assert.equal(saved.source.rows[0].name, 'X-Ray Machine');
      return new Response(null, { status: 201 });
    }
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
  const denied = await invoke('/api/dashboard?__route=upload-catalog', { headers, method: 'POST' });
  assert.equal(denied.status, 403);
  const form = new FormData();
  form.append('files', new File(['Machine Name,Servicing Duration\nX-Ray Machine,1 year'], 'catalog.csv'));
  const multipart = new Response(form);
  const upload = await invoke('/api/dashboard?__route=upload-catalog', {
    method: 'POST',
    headers: { ...headers, 'x-accord-import': '1', 'content-type': multipart.headers.get('content-type') },
    body: [Buffer.from(await multipart.arrayBuffer())],
  });
  assert.equal(upload.status, 200);
  assert.deepEqual(JSON.parse(upload.body), { rowCount: 1, issues: [] });
  assert.equal(requests.mock.callCount(), 3);
});
