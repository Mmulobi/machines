import type { Dataset, Rule, Sale, Source } from './domain.js';
import type { Feed } from './ingest.js';

interface FeedRow {
  feed: Feed;
  revision: string;
  source: Source<Sale> | Source<Rule>;
}

const table = 'accord_workbook_feeds';
const emptySource = { rows: [], issues: [], files: [], kind: 'folder' } as const;
const empty = () => ({ ...emptySource, rows: [], issues: [], files: [] });
const revisionOf = (rows: Pick<FeedRow, 'feed' | 'revision'>[]) =>
  rows.map(row => `${row.feed}:${row.revision}`).sort().join(',') || 'empty';

export class SupabaseStore {
  private readonly rest: URL;

  constructor(private readonly url: URL, private readonly key: string) {
    this.rest = new URL(`/rest/v1/${table}`, url);
  }

  private async request(query: Record<string, string>, options: RequestInit = {}) {
    const url = new URL(this.rest);
    url.search = new URLSearchParams(query).toString();
    const headers = new Headers(options.headers);
    headers.set('apikey', this.key);
    if (!this.key.startsWith('sb_')) headers.set('Authorization', `Bearer ${this.key}`);
    if (options.body) headers.set('Content-Type', 'application/json');
    const response = await fetch(url, { ...options, headers, signal: AbortSignal.timeout(15_000), redirect: 'error' });
    if (!response.ok) {
      const message = response.status === 401 || response.status === 403
        ? 'Check the Supabase server key and database grants.'
        : response.status === 404 ? 'Apply supabase/schema.sql and enable the Supabase Data API.'
          : 'Check the Supabase connection and database schema.';
      throw new Error(`Supabase returned HTTP ${response.status}. ${message}`);
    }
    return response;
  }

  async read(knownRevision: string | null) {
    if (knownRevision !== null) {
      const response = await this.request({ select: 'feed,revision' });
      if (revisionOf(await response.json() as FeedRow[]) === knownRevision) return null;
    }
    const response = await this.request({ select: 'feed,source,revision' });
    const rows = await response.json() as FeedRow[];
    const sales = rows.find(row => row.feed === 'sales')?.source as Source<Sale> | undefined;
    const catalog = rows.find(row => row.feed === 'catalog')?.source as Source<Rule> | undefined;
    return {
      dataset: { sales: sales ?? empty(), catalog: catalog ?? empty() },
      revision: revisionOf(rows),
    };
  }

  async save(feed: Feed, source: Source<Sale> | Source<Rule>) {
    await this.request({ on_conflict: 'feed' }, {
      method: 'POST', headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
      body: JSON.stringify({ feed, source }),
    });
  }

  async seed(dataset: Dataset) {
    const feeds = [
      { feed: 'sales', source: dataset.sales }, { feed: 'catalog', source: dataset.catalog },
    ].filter(row => row.source.rows.length > 0);
    await this.request({ on_conflict: 'feed' }, {
      method: 'POST', headers: { Prefer: 'resolution=ignore-duplicates,return=minimal' },
      body: JSON.stringify(feeds),
    });
  }

  watch(onChange: () => void) {
    const url = new URL('/realtime/v1/websocket', this.url);
    url.protocol = 'wss:';
    url.search = new URLSearchParams({ apikey: this.key, vsn: '1.0.0' }).toString();
    const topic = 'realtime:accord_workbook_feeds';
    const connect = () => {
      const socket = new WebSocket(url);
      let ref = 0;
      const send = (channel: string, event: string, payload: object) => {
        if (socket.readyState === WebSocket.OPEN) {
          socket.send(JSON.stringify({ topic: channel, event, payload, ref: String(++ref) }));
        }
      };
      const joinTimeout = setTimeout(() => socket.close(), 12_000);
      const heartbeat = setInterval(() => send('phoenix', 'heartbeat', {}), 20_000);
      socket.addEventListener('open', () => send(topic, 'phx_join', {
        config: {
          private: true,
          postgres_changes: [{ event: '*', schema: 'public', table, select: ['feed', 'revision'] }],
        },
      }));
      socket.addEventListener('message', ({ data }) => {
        let message;
        try { message = JSON.parse(String(data)); } catch { return; }
        if (message.topic !== topic) return;
        if (message.event === 'phx_reply') {
          clearTimeout(joinTimeout);
          if (message.payload?.status === 'ok') onChange();
          else socket.close();
        }
        if (message.event === 'postgres_changes') onChange();
        if (message.event === 'phx_error' || message.event === 'phx_close') socket.close();
      });
      socket.addEventListener('error', () => socket.close());
      socket.addEventListener('close', () => {
        clearTimeout(joinTimeout);
        clearInterval(heartbeat);
        setTimeout(connect, 10_000).unref();
      });
    };
    connect();
  }
}

export function configuredStore() {
  const endpoint = process.env.SUPABASE_URL?.trim();
  const key = process.env.SUPABASE_SECRET_KEY?.trim() || process.env.SUPABASE_SERVICE_ROLE_KEY?.trim();
  if (!endpoint && !key) return null;
  if (!endpoint || !key || key.startsWith('sb_publishable_')) {
    throw new Error('Set SUPABASE_URL and a Supabase secret or legacy service_role key in .env.');
  }
  const url = new URL(endpoint);
  if (url.protocol !== 'https:' || url.username || url.password) {
    throw new Error('SUPABASE_URL must be an HTTPS project URL.');
  }
  return new SupabaseStore(url, key);
}
