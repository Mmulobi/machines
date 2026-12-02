export type Interval = 0 | 6 | 12;
export type Cadence = Exclude<Interval, 0>;
export type Status = 'overdue' | 'soon' | 'scheduled' | 'excluded' | 'mapping' | 'date';

export interface Sale {
  id: string;
  client: string;
  clientCode: string;
  item: string;
  sku: string;
  model: string;
  invoice: string;
  serial: string;
  region: string;
  date: string | null;
  quantity: number | null;
  source: string;
  metadata: Record<string, string>;
}
export interface Rule {
  name: string;
  sku: string;
  model: string;
  interval: Interval | null;
}
export interface Source<T> {
  rows: T[];
  issues: string[];
  files: string[];
  kind: 'folder' | 'upload' | 'sample';
}
export interface Dataset {
  sales: Source<Sale>;
  catalog: Source<Rule>;
}
export interface RecordView extends Sale {
  interval: Interval | null;
  status: Status;
  due: string | null;
  days: number | null;
  note: string;
}

export const statuses: Record<Status, string> = {
  overdue: 'Overdue', soon: 'Due soon', scheduled: 'Scheduled',
  excluded: 'No servicing required', mapping: 'Needs duration mapping', date: 'Check sale date',
};
export const cadence = (interval: Interval | null) =>
  interval === 0 ? 'None' : interval === 6 ? '6 months' : interval === 12 ? '1 year' : '—';

export const normalize = (value: string) => value.normalize('NFKD').toLowerCase()
  .replace(/\p{M}/gu, '').replace(/[^a-z0-9]+/g, ' ').trim();

const identifier = (value: string) => normalize(value).replaceAll(' ', '');
export const serviceOverrides = [
  { name: '18L Autoclave', interval: 0 },
  { name: '24L Autoclave', interval: 0 },
  { name: 'X-Ray Machine', interval: 12 },
] as const;

function equipment(value: string) {
  return normalize(value)
    .replace(/\b(\d+)\s*(?:litres?|liters?|ltrs?|l)\b/g, '$1l')
    .replace(/\bhaematology\b/g, 'hematology')
    .replace(/\banesthesia\b/g, 'anaesthesia')
    .replace(/\bfull(?:y)? automatic\b/g, 'fully automated')
    .replace(/\bsemi automatic\b/g, 'semi automated')
    .replace(/\bx ray\b/g, 'xray')
    .replace(/\b(?:machine|unit)$/, '').trim()
    .replace(/^(?:(?:lab|laboratory) )?autoclave (\d+l)$/, '$1 autoclave')
    .replace(/^(?:lab|laboratory) (\d+l autoclave)$/, '$1')
    .replace(/^digital xray$/, 'xray')
    .replace(/^((?:fully|semi) automated biochemistry) analy[sz]er$/, '$1')
    .replace(/^infant radiant warmer$/, 'infant radiant');
}

function addToIndex(index: Map<string, Rule[]>, key: string, rule: Rule) {
  if (key) index.set(key, [...(index.get(key) ?? []), rule]);
}

// Suggest one-character spelling differences for human review.
// Model codes, capacities and different word counts require an explicit mapping.
function nearSpelling(left: string, right: string) {
  const words = left.split(' ');
  const other = right.split(' ');
  if (words.length !== other.length) return false;
  const differences = words.flatMap((word, i) => word === other[i] ? [] : [[word, other[i]]]);
  if (differences.length !== 1) return false;
  const [a, b] = differences[0].sort((x, y) => y.length - x.length);
  if (b.length < 6 || a.length - b.length > 1 || /\d/.test(a + b)) return false;
  let offset = 0;
  while (a[offset] === b[offset] && offset < b.length) offset++;
  if (a.length !== b.length) return a.slice(offset + 1) === b.slice(offset);
  return a.slice(offset + 1) === b.slice(offset + 1)
    || (a[offset] === b[offset + 1] && a[offset + 1] === b[offset] && a.slice(offset + 2) === b.slice(offset + 2));
}

function makeMatcher(catalog: Rule[]) {
  const codes = new Map<string, Rule[]>();
  const names = new Map<string, Rule[]>();
  const overrides = new Map(serviceOverrides.map(rule => [equipment(rule.name), rule]));
  for (const rule of catalog) {
    const name = equipment(rule.name);
    const override = overrides.get(name);
    const effective = override ? { ...rule, interval: override.interval, name: override.name } : rule;
    addToIndex(codes, identifier(rule.sku), effective);
    addToIndex(codes, identifier(rule.model), effective);
    addToIndex(names, name, effective);
  }
  const cache = new Map<string, { interval: Interval | null; note: string }>();
  const find = (sale: Sale) => {
    const label = equipment(sale.item);
    const embeddedSku = sale.item.match(/^\(([A-Z0-9-]+)\)\s*/i);
    const nameWithoutSku = embeddedSku ? equipment(sale.item.slice(embeddedSku[0].length)) : label;
    const override = overrides.get(nameWithoutSku);
    if (override) return { interval: override.interval, note: `Accord service rule: ${override.name}.` };
    const byCode = [sale.sku, sale.model, embeddedSku?.[1] ?? '']
      .flatMap(code => codes.get(identifier(code)) ?? []);
    const byName = [...(names.get(label) ?? []),
      ...(embeddedSku ? names.get(nameWithoutSku) ?? [] : [])];
    const matches = [...new Set([...byCode, ...byName])];
    const intervals = new Set(matches.map(rule => rule.interval));
    if (intervals.size !== 1 || intervals.has(null)) {
      const suggestions = matches.length ? [] : Array.from(names, ([name, rules]) =>
        nearSpelling(label, name) ? rules[0].name : '').filter(Boolean).slice(0, 3);
      return {
        interval: null,
        note: matches.length
          ? 'Matching catalog rows have conflicting or incomplete intervals.'
          : suggestions.length
            ? `Possible catalog matches: ${suggestions.join(', ')}. Verify the item and add its exact name, model, or SKU.`
            : 'No catalog rule matches this item. Add a verified name, model, or SKU to the duration catalog.',
      };
    }
    const [rule] = matches;
    return { interval: rule.interval, note: `Catalog match: ${rule.name || rule.sku || rule.model}.` };
  };
  return (sale: Sale) => {
    const key = JSON.stringify([sale.item, sale.sku, sale.model]);
    const existing = cache.get(key);
    if (existing) return existing;
    const result = find(sale);
    cache.set(key, result);
    return result;
  };
}

export function todayInNairobi(now = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Africa/Nairobi', year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(now);
  const part = (type: Intl.DateTimeFormatPartTypes) => parts.find(entry => entry.type === type)?.value;
  return `${part('year')}-${part('month')}-${part('day')}`;
}

export function addMonths(date: string, months: Cadence) {
  const [year, month, day] = date.split('-').map(Number);
  const lastDay = new Date(Date.UTC(year, month - 1 + months + 1, 0)).getUTCDate();
  return new Date(Date.UTC(year, month - 1 + months, Math.min(day, lastDay))).toISOString().slice(0, 10);
}

export function makeSchedule(dataset: Dataset, today: string, horizon: number): RecordView[] {
  const match = makeMatcher(dataset.catalog.rows);
  const baseline = Date.parse(today);
  return dataset.sales.rows.map(sale => {
    const { interval, note } = match(sale);
    if (interval === null) return { ...sale, interval, note, status: 'mapping', due: null, days: null };
    if (interval === 0) return { ...sale, interval, note, status: 'excluded', due: null, days: null };
    if (!sale.date) {
      return { ...sale, interval, status: 'date', due: null, days: null, note: `${note} Verify the invoice date before scheduling.` };
    }
    const due = addMonths(sale.date, interval);
    const days = (Date.parse(due) - baseline) / 86_400_000;
    const status = days < 0 ? 'overdue' : days <= horizon ? 'soon' : 'scheduled';
    return { ...sale, interval, note, due, days, status };
  });
}

export const inQueue = (row: RecordView) => row.due !== null;
