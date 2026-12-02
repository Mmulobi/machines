import test from 'node:test';
import assert from 'node:assert/strict';
import { SupabaseStore } from '../dist/supabase.js';

const url = new URL('https://project.example');
const source = (rows) => ({ rows, files: [], issues: [], kind: 'upload' });

test('Supabase refresh checks revisions and only downloads changed feeds', async t => {
  const sales = source([{ id: 'sale-1' }]);
  const requests = t.mock.method(globalThis, 'fetch', async (request, options) => {
    assert.equal(request.origin, url.origin);
    assert.equal(options.headers.get('apikey'), 'sb_secret_test');
    assert.equal(options.headers.get('Authorization'), null);
    const columns = request.searchParams.get('select');
    return Response.json([{ feed: 'sales', revision: '1', ...(columns.includes('source') && { source: sales }) }]);
  });
  const store = new SupabaseStore(url, 'sb_secret_test');
  const result = await store.read(null);
  assert.deepEqual(result.dataset.sales, sales);
  assert.deepEqual(result.dataset.catalog.rows, []);
  assert.equal(await store.read(result.revision), null);
  assert.equal(requests.mock.callCount(), 2);
  assert.deepEqual(await store.read('older'), result);
  assert.equal(requests.mock.callCount(), 4);
});

test('Supabase saves one feed at a time and seeds without overwriting existing feeds', async t => {
  const requests = t.mock.method(globalThis, 'fetch', async (request, options) => {
    assert.equal(request.searchParams.get('on_conflict'), 'feed');
    assert.equal(options.headers.get('Authorization'), 'Bearer legacy-test');
    return new Response(null, { status: 201 });
  });
  const store = new SupabaseStore(url, 'legacy-test');
  const sales = source([{ id: 'sale-1' }]);
  await store.save('sales', sales);
  await store.seed({ sales, catalog: source([]) });
  const [save, seed] = requests.mock.calls.map(call => call.arguments[1]);
  assert.match(save.headers.get('Prefer'), /merge-duplicates/);
  assert.deepEqual(JSON.parse(save.body), { feed: 'sales', source: sales });
  assert.match(seed.headers.get('Prefer'), /ignore-duplicates/);
  assert.deepEqual(JSON.parse(seed.body), [{ feed: 'sales', source: sales }]);
});

test('Supabase Realtime forwards subscription and change events', t => {
  class FakeSocket extends EventTarget {
    static OPEN = 1;
    static instance;
    sent = [];
    readyState = FakeSocket.OPEN;
    constructor() { super(); FakeSocket.instance = this; }
    send(message) { this.sent.push(JSON.parse(message)); }
    close() { this.dispatchEvent(new Event('close')); }
  }
  t.mock.method(globalThis, 'setTimeout', () => ({ unref() {} }));
  const original = globalThis.WebSocket;
  globalThis.WebSocket = FakeSocket;
  t.after(() => { globalThis.WebSocket = original; });
  const refreshed = t.mock.fn();
  new SupabaseStore(url, 'sb_secret_test').watch(refreshed);
  const socket = FakeSocket.instance;
  socket.dispatchEvent(new Event('open'));
  const [join] = socket.sent;
  assert.equal(join.event, 'phx_join');
  assert.equal(join.payload.config.postgres_changes[0].table, 'accord_workbook_feeds');
  socket.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({
    topic: join.topic, event: 'phx_reply', payload: { status: 'ok' },
  }) }));
  socket.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({
    topic: join.topic, event: 'postgres_changes',
  }) }));
  assert.equal(refreshed.mock.callCount(), 2);
  socket.close();
});
