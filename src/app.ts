import { cadence, inQueue, makeSchedule, normalize, serviceOverrides, statuses, todayInNairobi } from './domain.js';
import type { Dataset, RecordView, Status } from './domain.js';

const views = {
  queue: { label: 'Overview', title: 'Maintenance overview', description: 'Track equipment servicing across all client facilities.', table: 'Service queue', hint: 'Select a record to review its servicing details.' },
  clients: { label: 'Client explorer', title: 'Client explorer', description: 'Review maintenance schedules by facility.', table: 'Equipment by client', hint: 'Records are grouped by facility and ordered by service date.' },
  excluded: { label: 'Non-serviceable', title: 'Non-serviceable items', description: 'Audit items with a rule of no scheduled maintenance.', table: 'Excluded sales records', hint: 'Each item here has an explicit no-servicing rule.' },
  review: { label: 'Data review', title: 'Data review', description: 'Resolve incomplete catalog mappings and sale dates.', table: 'Records requiring review', hint: 'Open a record to see why it is waiting for review.' },
  sources: { label: 'Data sources', title: 'Data sources', description: 'Manage the sales workbooks and maintenance duration catalog.', table: '', hint: '' },
} as const;
type View = keyof typeof views;

function get<T extends HTMLElement = HTMLElement>(id: string): T {
  const element = document.getElementById(id);
  if (!element) throw new Error(`Missing dashboard element ${id}`);
  return element as T;
}

const search = get<HTMLInputElement>('search');
const statusSelect = get<HTMLSelectElement>('status');
const clientSelect = get<HTMLSelectElement>('client');
const regionSelect = get<HTMLSelectElement>('region');
const horizonSelect = get<HTMLSelectElement>('horizon');
const rows = get<HTMLTableSectionElement>('rows');
const drawer = get<HTMLDialogElement>('detail');
const pageSize = 10;
const facilityNames = new Map<string, string>();
const searchable = new WeakMap<RecordView, string>();
type TableView = Exclude<View, 'sources'>;
let ordered: Record<TableView, RecordView[]> = { queue: [], clients: [], excluded: [], review: [] };
let recordIndex = new Map<string, RecordView>();
let filterSignature = '';
let searchFrame = 0;

let view: View = 'queue';
let dataset: Dataset | null = null;
let schedule: RecordView[] = [];
let filtered: RecordView[] = [];
let page = 0;
let today = todayInNairobi();
let busy = false;
let initialError = false;
let backend: 'local' | 'supabase' = 'local';
let hosted = false;
let revision = '';
let events: EventSource | null = null;
let activeRefresh: Promise<void> | null = null;
let syncFailed = false;
const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)');

const formatNumber = new Intl.NumberFormat('en-KE').format;
const formatDate = new Intl.DateTimeFormat('en-GB', { day: '2-digit', month: 'short', year: 'numeric', timeZone: 'UTC' });
const dateLabel = (date: string | null) => date ? formatDate.format(new Date(date)) : '—';
const encode = (value: string | number) => String(value).replace(/[&<>"']/g, ch =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch] ?? ch);
const icon = (id: string, className = '') =>
  `<svg class="${className}" aria-hidden="true"><use href="#icon-${id}"/></svg>`;
const badge = (status: Status) => `<span class="badge ${status}">${statuses[status]}</span>`;
const facilityKey = (row: RecordView) => row.clientCode
  ? `code:${normalize(row.clientCode)}` : `name:${normalize(row.client)}`;
const needsReview = (row: RecordView) => row.status === 'mapping' || row.status === 'date';
const byPriority = (a: RecordView, b: RecordView) => (a.days ?? Infinity) - (b.days ?? Infinity)
  || a.client.localeCompare(b.client) || a.item.localeCompare(b.item);

function deltaLabel(row: RecordView) {
  if (row.days === null) return '—';
  if (row.days === 0) return 'Due today';
  const count = Math.abs(row.days);
  return row.days < 0 ? `${count}d overdue` : `${count}d left`;
}

function updateOptions(select: HTMLSelectElement, entries: Map<string, string>, label: string) {
  const previous = select.value;
  const options = [...entries].sort((a, b) => a[1].localeCompare(b[1])).map(([key, value]) => new Option(value, key));
  select.replaceChildren(new Option(label, ''), ...options);
  select.value = entries.has(previous) ? previous : '';
}

function refreshSchedule(updateFilters = false) {
  today = todayInNairobi();
  schedule = dataset ? makeSchedule(dataset, today, Number(horizonSelect.value)) : [];
  recordIndex = new Map(schedule.map(row => [row.id, row]));
  const queue = schedule.filter(inQueue).sort(byPriority);
  if (updateFilters) refreshFilterOptions();
  ordered = {
    queue,
    clients: [...queue].sort((a, b) =>
      (facilityNames.get(facilityKey(a)) ?? a.client).localeCompare(facilityNames.get(facilityKey(b)) ?? b.client)
      || facilityKey(a).localeCompare(facilityKey(b))),
    excluded: schedule.filter(row => row.status === 'excluded').sort(byPriority),
    review: schedule.filter(needsReview).sort(byPriority),
  };
  filterSignature = '';
  get('today').textContent = dateLabel(today);
  render();
}

function refreshFilterOptions() {
  facilityNames.clear();
  const regions = new Map<string, string>();
  for (const row of schedule) {
    const key = facilityKey(row);
    if (!facilityNames.has(key)) facilityNames.set(key, row.client);
    if (row.region) regions.set(normalize(row.region), row.region);
  }
  const frequencies = new Map<string, number>();
  for (const name of facilityNames.values()) {
    const key = normalize(name);
    frequencies.set(key, (frequencies.get(key) ?? 0) + 1);
  }
  const clients = new Map(facilityNames);
  for (const [key, name] of clients) {
    if (key.startsWith('code:') && (frequencies.get(normalize(name)) ?? 0) > 1) {
      clients.set(key, `${name} (${key.slice(5).toUpperCase()})`);
    }
  }
  updateOptions(clientSelect, clients, 'All clients');
  updateOptions(regionSelect, regions, 'All regions');
  get('region-wrap').hidden = regions.size === 0;
}

function renderCounts() {
  const tally = { all: 0, overdue: 0, soon: 0, scheduled: 0, excluded: 0, mapping: 0, date: 0 };
  let matchedRows = 0;
  let unknownQuantities = 0;
  for (const row of schedule) {
    if (row.interval === 6 || row.interval === 12) {
      matchedRows++;
      const units = row.quantity ?? 1;
      if (row.quantity === null) unknownQuantities++;
      tally.all += units;
      if (inQueue(row)) tally[row.status] += units;
      else tally.date++;
    } else {
      tally[row.status]++;
    }
  }
  for (const key of ['all', 'overdue', 'soon', 'scheduled', 'excluded'] as const) {
    get(`kpi-${key}`).textContent = dataset ? formatNumber(tally[key]) : '—';
  }
  const queueTotal = tally.overdue + tally.soon + tally.scheduled;
  const summary = get('summary-total');
  summary.textContent = dataset ? `${formatNumber(queueTotal)} units` : '—';
  const chart = get('summary-chart');
  for (const key of ['overdue', 'soon', 'scheduled'] as const) {
    chart.style.setProperty(`--${key}`, String(tally[key]));
  }
  const legend = get('summary-legend');
  legend.setAttribute('aria-label', `${formatNumber(tally.overdue)} overdue, ${formatNumber(tally.soon)} due soon, ${formatNumber(tally.scheduled)} scheduled`);
  legend.setAttribute('role', 'group');
  get('soon-label').textContent = `Due within ${horizonSelect.value} days`;
  get('review-count').hidden = tally.mapping + tally.date === 0;
  get('review-count').textContent = formatNumber(tally.mapping + tally.date);
  get('health').textContent = dataset
    ? `${formatNumber(schedule.length)} sales rows parsed · ${formatNumber(matchedRows)} matched serviceable rows · ${formatNumber(tally.excluded)} non-serviceable rows · ${formatNumber(tally.mapping)} need mapping · ${formatNumber(tally.date)} need a date${unknownQuantities ? ` · ${formatNumber(unknownQuantities)} matched rows use one unit because quantity is unavailable` : ''}`
    : 'Import diagnostics will appear when the workbooks load.';
}

function displayRows() {
  if (view === 'sources') return [];
  const query = normalize(search.value).split(' ').filter(Boolean);
  const selected = statusSelect.value;
  const client = clientSelect.value;
  const region = regionSelect.value;
  if (!query.length && selected === 'all' && !client && !region) return ordered[view];
  return ordered[view].filter(row => {
    if (inQueue(row) && selected !== 'all'
      && !(selected === 'attention' ? row.status === 'overdue' || row.status === 'soon' : row.status === selected)) return false;
    if (client && facilityKey(row) !== client) return false;
    if (region && normalize(row.region) !== region) return false;
    if (!query.length) return true;
    let haystack = searchable.get(row);
    if (haystack === undefined) {
      haystack = normalize([row.client, row.clientCode, row.region, row.item, row.invoice, row.serial, row.sku, row.model].join(' '));
      searchable.set(row, haystack);
    }
    return query.every(token => haystack.includes(token));
  });
}

function rowHtml(row: RecordView, interactive: boolean) {
  const item = encode(row.item);
  const reference = [row.invoice, row.serial || row.sku || row.model].filter(Boolean).join(' · ');
  return `<tr ${interactive ? `class="record-row" data-id="${encode(row.id)}"` : ''}>
    <td>${encode(row.client)}${row.clientCode ? `<span class="secondary">${encode(row.clientCode)}</span>` : ''}</td>
    <td>${interactive ? `<button class="record-name" type="button" aria-label="Details for ${item}">${item}</button>` : item}${reference ? `<span class="secondary">${encode(reference)}</span>` : ''}</td>
    <td>${dateLabel(row.date)}</td><td>${cadence(row.interval)}</td><td>${dateLabel(row.due)}</td>
    <td>${badge(row.status)}</td><td class="days ${row.status}">${deltaLabel(row)}</td>
    ${interactive ? `<td aria-hidden="true">${icon('chevron', 'row-chevron')}</td>` : ''}
  </tr>`;
}

function renderTable() {
  const signature = JSON.stringify([view, search.value, statusSelect.value, clientSelect.value, regionSelect.value]);
  if (signature !== filterSignature) {
    filterSignature = signature;
    filtered = displayRows();
  }
  const pages = Math.max(1, Math.ceil(filtered.length / pageSize));
  page = Math.min(page, pages - 1);
  const offset = page * pageSize;
  const visible = filtered.slice(offset, offset + pageSize);
  const loading = !dataset && !initialError;
  get('records-panel').setAttribute('aria-busy', String(loading));
  const groupSizes = new Map<string, number>();
  if (view === 'clients') {
    for (const row of filtered) {
      const key = facilityKey(row);
      groupSizes.set(key, (groupSizes.get(key) ?? 0) + 1);
    }
  }
  const empty = !dataset ? (initialError ? 'Data is unavailable. Try refreshing in Data sources.' : 'Loading equipment records…')
    : search.value || statusSelect.value !== 'all' || clientSelect.value || regionSelect.value ? 'No records match the current filters.'
    : view === 'excluded' ? 'No sales records match a no-servicing rule.'
    : view === 'review' ? 'No sales records require review.' : 'There are no scheduled service records.';
  rows.innerHTML = visible.map((row, i) => {
    const key = facilityKey(row);
    const start = view === 'clients' && (!i || facilityKey(visible[i - 1]) !== key);
    const count = groupSizes.get(key) ?? 0;
    const name = facilityNames.get(key) ?? row.client;
    const label = row.clientCode ? `${name} · ${row.clientCode}` : name;
    const heading = start ? `<tr class="group"><td colspan="8">${encode(label)} · ${formatNumber(count)} ${count === 1 ? 'record' : 'records'}</td></tr>` : '';
    return heading + rowHtml(row, true);
  }).join('') || `<tr><td class="empty" colspan="8">${loading ? '<span class="loading-dot" aria-hidden="true"></span>' : ''}${empty}</td></tr>`;
  get('record-count').textContent = filtered.length
    ? `Showing ${formatNumber(offset + 1)}–${formatNumber(offset + visible.length)} of ${formatNumber(filtered.length)} records`
    : '0 records';
  get('page-number').textContent = `Page ${page + 1} of ${pages}`;
  get<HTMLButtonElement>('prev').disabled = page === 0;
  get<HTMLButtonElement>('next').disabled = page + 1 >= pages;
  get<HTMLButtonElement>('export').disabled = !filtered.length;
  get<HTMLButtonElement>('print-button').disabled = !filtered.length;
  document.querySelectorAll<HTMLButtonElement>('[data-kpi]').forEach(button => {
    const key = button.dataset.kpi;
    button.setAttribute('aria-pressed', String(view === 'queue' && key !== 'all' && statusSelect.value === key));
  });
}

function renderSources() {
  const shared = backend === 'supabase';
  get('seed').hidden = !shared || hosted;
  get('reload-label').textContent = shared ? 'Refresh database' : 'Reload folders';
  get('source-description').textContent = shared
    ? 'Supabase is the active data source. Uploads replace the selected feed for all dashboards.'
    : 'Reload local folders or upload a replacement batch for this session.';
  get('service-overrides').innerHTML = serviceOverrides.map(rule =>
    `<li>${encode(rule.name)} · ${rule.interval === 0 ? statuses.excluded : cadence(rule.interval)}</li>`).join('');
  const issues: string[] = [];
  for (const feed of ['sales', 'catalog'] as const) {
    const source = dataset?.[feed];
    const label = source?.kind === 'sample' ? 'Sample data' : source?.kind === 'upload' ? 'Session uploads' : 'Local folder';
    get(`${feed}-summary`).textContent = source
      ? `${label} · ${formatNumber(source.files.length)} files · ${formatNumber(source.rows.length)} rows` : 'Waiting for data';
    get(`${feed}-files`).innerHTML = source?.files.map(file => `<li>${encode(file)}</li>`).join('') || '<li>No files loaded</li>';
    issues.push(...source?.issues ?? []);
  }
  get('issue-panel').hidden = !issues.length;
  get('issue-summary').textContent = `${formatNumber(issues.length)} import ${issues.length === 1 ? 'issue' : 'issues'}`;
  get('issues').innerHTML = issues.map(issue => `<li>${encode(issue)}</li>`).join('');
}

function render() {
  renderCounts();
  if (view === 'sources') renderSources();
  else renderTable();
}

function navigate(next: View) {
  const changed = next !== view;
  if (next !== view) {
    search.value = '';
    statusSelect.value = 'all';
    clientSelect.value = '';
    regionSelect.value = '';
    page = 0;
  }
  view = next;
  const current = views[view];
  document.title = `${current.title} · Accord Medical`;
  get('crumb').textContent = current.label;
  get('page-title').textContent = current.title;
  get('page-description').textContent = current.description;
  get('table-heading').textContent = current.table;
  get('table-description').textContent = current.hint;
  get('manage').hidden = view === 'sources';
  get('queue-summary').hidden = view !== 'queue';
  get('page-title').closest<HTMLElement>('.page-heading')!.dataset.viewPage = view;
  get('kpis').hidden = view !== 'queue';
  get('records-panel').hidden = view === 'sources';
  get('sources-panel').hidden = view !== 'sources';
  get('status-wrap').hidden = view !== 'queue' && view !== 'clients';
  get('horizon-wrap').hidden = view !== 'queue' && view !== 'clients';
  document.querySelectorAll<HTMLButtonElement>('[data-view]').forEach(button => {
    if (button.dataset.view === view) button.setAttribute('aria-current', 'page');
    else button.removeAttribute('aria-current');
  });
  render();
  if (changed && !reduceMotion.matches) {
    const panel = get(next === 'sources' ? 'sources-panel' : 'records-panel');
    panel.getAnimations().forEach(animation => animation.cancel());
    panel.animate(
      [{ opacity: 0.72, transform: 'translateY(6px)' }, { opacity: 1, transform: 'translateY(0)' }],
      { duration: 250, easing: 'cubic-bezier(.22, .8, .24, 1)' },
    );
  }
}

function feedback(message: string, error = false) {
  const box = get('feedback');
  box.hidden = !message;
  box.classList.toggle('error', error);
  box.textContent = message;
}

function setBusy(value: boolean) {
  busy = value;
  get<HTMLButtonElement>('reload').disabled = value;
  get<HTMLButtonElement>('seed').disabled = value;
  document.querySelectorAll<HTMLInputElement>('[data-feed]').forEach(input => { input.disabled = value; });
}

async function fetchDataset(conditional = false) {
  const params = conditional ? '?' + new URLSearchParams({ revision }) : '';
  const response = await fetch('/api/data' + params);
  if (response.status === 204) return;
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || 'Could not refresh the data source.');
  backend = result.backend;
  hosted = result.polling === true;
  revision = result.revision ?? '';
  dataset = result.dataset;
  initialError = false;
  refreshSchedule(true);
  setConnection(backend === 'supabase' ? 'database' : 'local');
  if (backend === 'supabase' && !hosted && !events) {
    events = new EventSource('/api/events');
    events.addEventListener('change', () => void sync());
  }
}

function setConnection(state: 'database' | 'local' | 'retry') {
  const element = get('connection');
  element.dataset.state = state;
  element.textContent = { database: 'Supabase', local: 'Local files', retry: 'Connection interrupted' }[state];
}

function sync() {
  if (busy || backend !== 'supabase' || activeRefresh) return activeRefresh;
  activeRefresh = fetchDataset(true).then(() => {
    if (syncFailed) feedback('');
    syncFailed = false;
    setConnection('database');
  }).catch(() => {
    if (!syncFailed) feedback('Could not refresh Supabase. Showing the last loaded data and retrying automatically.', true);
    syncFailed = true;
    setConnection('retry');
  }).finally(() => { activeRefresh = null; });
  return activeRefresh;
}

async function reload(announce = false) {
  if (busy) return;
  setBusy(true);
  if (announce) feedback('Refreshing records…');
  try {
    await activeRefresh;
    page = 0;
    await fetchDataset();
    syncFailed = false;
    feedback(announce ? 'Data refreshed and schedules recalculated.'
      : dataset?.sales.kind === 'sample' ? 'Sample data is active. Add local workbooks or upload files in Data sources.' : '');
  } catch (error) {
    initialError = true;
    setConnection('retry');
    feedback(error instanceof Error ? error.message : 'Unable to load source data.', true);
    render();
  } finally {
    setBusy(false);
  }
}

async function seedDatabase() {
  if (busy) return;
  setBusy(true);
  feedback('Importing local workbooks into Supabase…');
  try {
    await activeRefresh;
    const response = await fetch('/api/seed', { method: 'POST', headers: { 'X-Accord-Import': '1' } });
    if (!response.ok) throw new Error((await response.json()).error || 'Folder import failed.');
    await fetchDataset();
    feedback('Folder import finished. Existing Supabase feeds were preserved.');
  } catch (error) {
    feedback(error instanceof Error ? error.message : 'Folder import failed.', true);
  } finally {
    setBusy(false);
  }
}

async function upload(input: HTMLInputElement) {
  const feed = input.dataset.feed as keyof Dataset;
  if (!input.files?.length || busy) return;
  if (!dataset) {
    feedback('Refresh the data source before importing replacements.', true);
    return;
  }
  const body = new FormData();
  for (const file of input.files) body.append('files', file);
  input.value = '';
  setBusy(true);
  feedback('Reading uploaded files…');
  try {
    await activeRefresh;
    const response = await fetch(`/api/upload/${feed}`, { method: 'POST', headers: { 'X-Accord-Import': '1' }, body });
    const source = await response.json();
    if (!response.ok) throw new Error(source.error || source.issues?.join(' ') || 'No usable rows were found in the uploaded batch.');
    page = 0;
    if (backend === 'supabase') {
      try { await fetchDataset(); } catch {
        syncFailed = true;
        setConnection('retry');
        feedback('The upload was saved in Supabase. The dashboard will retry refreshing.', true);
        return;
      }
    } else {
      if (feed === 'sales') dataset.sales = source;
      else dataset.catalog = source;
      refreshSchedule(true);
    }
    const count = source.rowCount ?? source.rows.length;
    feedback(`${formatNumber(count)} rows loaded and schedules recalculated.${source.issues.length ? ' Check the import issues below.' : ''}`);
  } catch (error) {
    feedback(error instanceof Error ? error.message : 'Upload failed.', true);
  } finally {
    setBusy(false);
  }
}

function openDetails(row: RecordView) {
  const calculation = row.due && row.date
    ? `${dateLabel(row.date)} + ${cadence(row.interval)} = ${dateLabel(row.due)}`
    : row.status === 'excluded' ? 'This catalog entry has no maintenance interval.' : 'A service date cannot be calculated yet.';
  const metadata = [['Workbook location', row.source], ...Object.entries(row.metadata)];
  get('detail-content').innerHTML = `
    <h2 id="detail-title">${encode(row.item)}</h2><p>${encode(row.client)}</p>${badge(row.status)}
    <h3>Service calculation</h3><p class="calculation">${calculation}</p>
    <p>${encode(row.note)} ${row.days === null ? '' : deltaLabel(row) + '.'}</p>
    <h3>Sale metadata</h3><dl>${metadata.map(([label, value]) => `<dt>${encode(label)}</dt><dd>${encode(value)}</dd>`).join('')}</dl>`;
  drawer.showModal();
}

function csvField(value: string | number | null) {
  if (value === null) return '""';
  let text = String(value);
  if (typeof value === 'string' && /^[\s\uFEFF]*[=+@-]/.test(text)) text = "'" + text;
  return '"' + text.replaceAll('"', '""') + '"';
}

function exportCsv() {
  flushSearch();
  const headers = ['Client', 'Client Code', 'Region', 'Equipment', 'SKU', 'Model', 'Invoice', 'Serial', 'Quantity', 'Sale Date',
    'Cadence', 'Next Service Date', 'Status', 'Days Until Due', 'Source'];
  const records = filtered.map(row => [
    row.client, row.clientCode, row.region, row.item, row.sku, row.model, row.invoice, row.serial, row.quantity,
    row.date, cadence(row.interval), row.due, statuses[row.status], row.days, row.source,
  ]);
  const csv = [headers, ...records].map(line => line.map(csvField).join(',')).join('\r\n');
  const url = URL.createObjectURL(new Blob(['\uFEFF', csv], { type: 'text/csv;charset=utf-8' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = `accord-${view}-${today}.csv`;
  link.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function printReport() {
  flushSearch();
  get('print-report').innerHTML = `<h1>${views[view].table}</h1>
    <p>Accord Medical Supplies Limited · ${dateLabel(today)} · ${formatNumber(filtered.length)} records</p>
    <table><thead><tr>${['Client / Facility', 'Equipment', 'Sale date', 'Cadence', 'Service due', 'Status', 'Days'].map(label => `<th scope="col">${label}</th>`).join('')}</tr></thead>
    <tbody>${filtered.map(row => rowHtml(row, false)).join('')}</tbody></table>`;
  window.print();
}

document.querySelectorAll<HTMLButtonElement>('[data-view]').forEach(button => {
  button.addEventListener('click', () => navigate(button.dataset.view as View));
});
document.querySelectorAll<HTMLButtonElement>('[data-kpi]').forEach(button => {
  button.addEventListener('click', () => {
    const key = button.dataset.kpi ?? 'all';
    if (key === 'excluded') return navigate('excluded');
    if (key === 'all') {
      search.value = '';
      clientSelect.value = '';
      regionSelect.value = '';
    }
    statusSelect.value = statusSelect.value === key ? 'all' : key;
    page = 0;
    renderTable();
  });
});
get('manage').addEventListener('click', () => navigate('sources'));
get('reload').addEventListener('click', () => void reload(true));
get('seed').addEventListener('click', () => void seedDatabase());
document.querySelectorAll<HTMLInputElement>('input[data-feed]').forEach(input =>
  input.addEventListener('change', () => void upload(input)));
function flushSearch() {
  if (!searchFrame) return;
  cancelAnimationFrame(searchFrame);
  searchFrame = 0;
  renderTable();
}

search.addEventListener('input', () => {
  page = 0;
  if (searchFrame) return;
  searchFrame = requestAnimationFrame(() => {
    searchFrame = 0;
    renderTable();
  });
});
for (const control of [statusSelect, clientSelect, regionSelect]) {
  control.addEventListener('change', () => { page = 0; renderTable(); });
}
horizonSelect.addEventListener('change', () => { page = 0; refreshSchedule(); });
get('prev').addEventListener('click', () => { if (page > 0) page--; renderTable(); });
get('next').addEventListener('click', () => { page++; renderTable(); });
get('export').addEventListener('click', exportCsv);
get('print-button').addEventListener('click', printReport);
rows.addEventListener('click', event => {
  if (!(event.target instanceof Element)) return;
  const id = event.target.closest<HTMLTableRowElement>('[data-id]')?.dataset.id;
  const row = id ? recordIndex.get(id) : undefined;
  if (row) openDetails(row);
});
function rollDate() {
  if (todayInNairobi() !== today) refreshSchedule();
}
window.setInterval(rollDate, 60_000);
window.setInterval(() => void sync(), 15_000);
document.addEventListener('visibilitychange', () => {
  rollDate();
  if (!document.hidden) void sync();
});
refreshSchedule();
void reload();
