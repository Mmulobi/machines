import { cadence, inQueue, makeSchedule, normalize, statuses, todayInNairobi } from './domain.js';
import type { Dataset, RecordView, Status } from './domain.js';

const views = {
  queue: { label: 'Overview', title: 'Maintenance overview', description: 'Track equipment servicing across all client facilities.', table: 'Service queue', hint: 'Select a record to review its servicing details.' },
  clients: { label: 'Client explorer', title: 'Client explorer', description: 'Review maintenance schedules by facility.', table: 'Equipment by client', hint: 'Records are grouped by facility and ordered by service date.' },
  review: { label: 'Data review', title: 'Data review', description: 'Resolve incomplete catalog mappings and sale dates.', table: 'Records requiring review', hint: 'Open a record to see why it is waiting for review.' },
} as const;
type View = keyof typeof views;
const cardLists = {
  all: { title: 'Serviceable machines', icon: 'activity', empty: 'No serviceable equipment records are available.' },
  overdue: { title: 'Overdue for service', icon: 'warning', empty: 'No equipment is overdue for service.' },
  soon: { title: 'Due soon', icon: 'clock', empty: 'No equipment is due within this window.' },
  scheduled: { title: 'Upcoming scheduled', icon: 'calendar', empty: 'No equipment is scheduled beyond this window.' },
} as const;
type CardList = keyof typeof cardLists;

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
const serviceList = get<HTMLDialogElement>('service-list');
const serviceListRows = get<HTMLUListElement>('service-list-rows');
const pageSize = 10;
const serviceListPageSize = 6;
let selectedCard: CardList = 'all';
let serviceListPage = 0;
const facilityNames = new Map<string, string>();
const searchable = new WeakMap<RecordView, string>();
let ordered: Record<View, RecordView[]> = { queue: [], clients: [], review: [] };
let recordIndex = new Map<string, RecordView>();
let filterSignature = '';
let searchFrame = 0;

let view: View = 'queue';
let dataset: Dataset | null = null;
let schedule: RecordView[] = [];
let filtered: RecordView[] = [];
let page = 0;
let today = todayInNairobi();
let initialError = false;
let backend: 'local' | 'supabase' = 'local';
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
    if (row.status === 'excluded') continue;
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
  const tally = { all: 0, overdue: 0, soon: 0, scheduled: 0, mapping: 0, date: 0 };
  for (const row of schedule) {
    if (row.interval === 6 || row.interval === 12) {
      const units = row.quantity ?? 1;
      tally.all += units;
      if (row.status === 'overdue' || row.status === 'soon' || row.status === 'scheduled') tally[row.status] += units;
      else tally.date++;
    } else if (row.status === 'mapping') {
      tally.mapping++;
    }
  }
  for (const key of ['all', 'overdue', 'soon', 'scheduled'] as const) {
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

}

function displayRows() {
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
  const empty = !dataset ? (initialError ? 'Data is unavailable. Refresh this page to try again.' : 'Loading equipment records…')
    : search.value || statusSelect.value !== 'all' || clientSelect.value || regionSelect.value ? 'No records match the current filters.'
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
}

function render() {
  renderCounts();
  renderTable();
  if (serviceList.open) renderServiceList();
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
  get('queue-summary').hidden = view !== 'queue';
  get('page-title').closest<HTMLElement>('.page-heading')!.dataset.viewPage = view;
  get('kpis').hidden = view !== 'queue';
  get('status-wrap').hidden = view !== 'queue' && view !== 'clients';
  get('horizon-wrap').hidden = view !== 'queue' && view !== 'clients';
  document.querySelectorAll<HTMLButtonElement>('[data-view]').forEach(button => {
    if (button.dataset.view === view) button.setAttribute('aria-current', 'page');
    else button.removeAttribute('aria-current');
  });
  render();
  if (changed && !reduceMotion.matches) {
    const panel = get('records-panel');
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

async function fetchDataset(conditional = false) {
  const params = conditional ? '?' + new URLSearchParams({ revision }) : '';
  const response = await fetch('/api/data' + params);
  if (response.status === 204) return;
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || 'Could not refresh the data source.');
  backend = result.backend;
  revision = result.revision ?? '';
  dataset = result.dataset;
  initialError = false;
  refreshSchedule(true);
  setConnection(backend === 'supabase' ? 'database' : 'local');
  if (backend === 'supabase' && result.polling !== true && !events) {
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
  if (backend !== 'supabase' || activeRefresh) return activeRefresh;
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

async function loadDashboard() {
  try {
    await fetchDataset();
    if (dataset?.sales.kind === 'sample') feedback('Sample data is active.');
  } catch (error) {
    initialError = true;
    setConnection('retry');
    feedback(error instanceof Error ? error.message : 'Unable to load dashboard data.', true);
    render();
  }
}

function openDetails(row: RecordView) {
  const calculation = row.due && row.date
    ? `${dateLabel(row.date)} + ${cadence(row.interval)} = ${dateLabel(row.due)}`
    : 'A service date cannot be calculated yet.';
  const metadata = [['Workbook location', row.source], ...Object.entries(row.metadata)];
  get('detail-content').innerHTML = `
    <h2 id="detail-title">${encode(row.item)}</h2><p>${encode(row.client)}</p>${badge(row.status)}
    <h3>Service calculation</h3><p class="calculation">${calculation}</p>
    <p>${encode(row.note)} ${row.days === null ? '' : deltaLabel(row) + '.'}</p>
    <h3>Sale metadata</h3><dl>${metadata.map(([label, value]) => `<dt>${encode(label)}</dt><dd>${encode(value)}</dd>`).join('')}</dl>`;
  drawer.showModal();
}

function renderServiceList() {
  const card = cardLists[selectedCard];
  const records = selectedCard === 'all'
    ? [...ordered.queue, ...ordered.review.filter(row => row.status === 'date')]
    : ordered.queue.filter(row => row.status === selectedCard);
  const unitCount = records.reduce((sum, row) => sum + (row.quantity ?? 1), 0);
  const totalPages = Math.max(1, Math.ceil(records.length / serviceListPageSize));
  serviceListPage = Math.min(serviceListPage, totalPages - 1);
  const start = serviceListPage * serviceListPageSize;
  const visible = records.slice(start, start + serviceListPageSize);
  serviceList.dataset.tone = selectedCard;
  serviceList.dataset.hasRecords = String(records.length > 0);
  get('service-list-icon').innerHTML = icon(card.icon);
  get('service-list-title').textContent = selectedCard === 'soon' ? `Due within ${horizonSelect.value} days` : card.title;
  get('service-list-description').textContent =
    `${formatNumber(unitCount)} ${unitCount === 1 ? 'unit' : 'units'} across ${formatNumber(records.length)} ${records.length === 1 ? 'record' : 'records'}`;
  serviceListRows.innerHTML = visible.map(row => `
    <li><button class="service-list-row" data-id="${encode(row.id)}" aria-label="Details for ${encode(row.item)} at ${encode(row.client)}">
      <span class="service-list-identity"><span class="service-list-name">${encode(row.item)}</span><span class="service-list-site">${encode(row.client)}</span></span>
      <span class="service-list-date"><strong>${dateLabel(row.due)}</strong><small>${deltaLabel(row)}</small></span>
      <span class="service-list-state">${badge(row.status)}${icon('chevron', 'row-chevron')}</span>
    </button></li>`).join('');
  const empty = get('service-list-empty');
  empty.hidden = records.length > 0;
  empty.textContent = dataset ? card.empty : initialError ? 'Equipment records are unavailable.' : 'Loading equipment records…';
  get('service-list-count').textContent = records.length
    ? `Showing ${formatNumber(start + 1)}–${formatNumber(start + visible.length)} of ${formatNumber(records.length)} records`
    : '0 records';
  get('service-list-page').textContent = `${serviceListPage + 1} / ${totalPages}`;
  get<HTMLButtonElement>('service-list-prev').disabled = serviceListPage === 0;
  get<HTMLButtonElement>('service-list-next').disabled = serviceListPage + 1 >= totalPages;
}

function changeServiceListPage(event: Event, step: number) {
  const control = event.currentTarget as HTMLButtonElement;
  serviceListPage += step;
  renderServiceList();
  serviceListRows.parentElement!.scrollTop = 0;
  if (control.disabled) {
    const other = get<HTMLButtonElement>(step === 1 ? 'service-list-prev' : 'service-list-next');
    other.focus({ preventScroll: true });
  }
  if (!reduceMotion.matches) {
    serviceListRows.getAnimations().forEach(animation => animation.cancel());
    serviceListRows.animate(
      [{ opacity: .68, transform: `translateY(${step * 5}px)` }, { opacity: 1, transform: 'translateY(0)' }],
      { duration: 215, easing: 'cubic-bezier(.22, .8, .24, 1)' },
    );
  }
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
    selectedCard = button.dataset.kpi as CardList;
    serviceListPage = 0;
    renderServiceList();
    serviceList.showModal();
    serviceListRows.parentElement!.scrollTop = 0;
  });
});
get('service-list-prev').addEventListener('click', event => changeServiceListPage(event, -1));
get('service-list-next').addEventListener('click', event => changeServiceListPage(event, 1));
serviceList.addEventListener('click', event => {
  if (event.target !== serviceList) return;
  const { left, right, top, bottom } = serviceList.getBoundingClientRect();
  if (event.clientX < left || event.clientX > right || event.clientY < top || event.clientY > bottom) serviceList.close();
});
serviceListRows.addEventListener('click', openRecordFromClick);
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
function openRecordFromClick(event: Event) {
  if (!(event.target instanceof Element)) return;
  const id = event.target.closest<HTMLElement>('[data-id]')?.dataset.id;
  const row = id ? recordIndex.get(id) : undefined;
  if (row) openDetails(row);
}
rows.addEventListener('click', openRecordFromClick);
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
void loadDashboard();
