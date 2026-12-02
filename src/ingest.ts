import * as XLSX from 'xlsx';
import { readdir, readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { normalize, todayInNairobi } from './domain.js';
import type { Dataset, Interval, Rule, Sale, Source } from './domain.js';

export type Feed = 'sales' | 'catalog';
export interface WorkbookFile { name: string; content: Uint8Array }
export const supportedFile = /\.(xlsx|xls|csv)$/i;
const itemHeaders = ['item name', 'machine name', 'machine', 'equipment', 'equipment name', 'product', 'product name', 'item'];
const clientHeaders = ['customer name', 'client name', 'client', 'customer', 'facility name', 'facility', 'hospital'];
const dateHeaders = ['invoice date', 'sale date', 'sales date', 'date'];
const ruleHeaders = ['interval months', 'service interval', 'service cadence', 'servicing duration', 'duration', 'interval', 'cadence'];
const skuHeaders = ['sku', 'item code', 'product code', 'equipment code'];
const modelHeaders = ['model', 'model code', 'model number', 'model sku'];
const clean = (value: unknown) => value instanceof Date ? value.toISOString().slice(0, 10) : String(value ?? '').trim();

function dateValue(value: unknown, date1904: boolean) {
  if (value instanceof Date) return clean(value);
  const text = clean(value);
  if (typeof value === 'number' || /^\d{5}(?:\.\d+)?$/.test(text)) {
    const parsed = XLSX.SSF.parse_date_code(Number(value), { date1904 });
    return parsed ? verifiedDate(parsed.y, parsed.m, parsed.d) : null;
  }
  const iso = text.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?:$|[T ]\d)/);
  if (iso) return verifiedDate(Number(iso[1]), Number(iso[2]), Number(iso[3]));
  const local = text.match(/^(\d{1,2})[-/](\d{1,2})[-/](\d{4})$/);
  return local ? verifiedDate(Number(local[3]), Number(local[2]), Number(local[1])) : null;
}

function verifiedDate(year: number, month: number, day: number) {
  if (year < 1900 || year > 9998) return null;
  const value = new Date(Date.UTC(year, month - 1, day));
  return value.getUTCFullYear() === year && value.getUTCMonth() === month - 1 && value.getUTCDate() === day
    ? value.toISOString().slice(0, 10) : null;
}

function intervalValue(value: string): Interval | null {
  const compact = normalize(value).replaceAll(' ', '');
  if (['0', '0months', 'none', 'na', 'noservice', 'noservicing', 'noservicerequired', 'noservicingrequired', 'nonserviceable', 'noscheduledmaintenance', 'notapplicable', 'consumable', 'accessory'].includes(compact) || value === '0.00') return 0;
  if (['6', '6m', '6mo', '6month', '6months', '6.00'].includes(compact) || Number(value) === 6) return 6;
  if (['12', '12m', '12mo', '12month', '12months', '1y', '1yr', '1year', 'yearly', 'annual'].includes(compact) || Number(value) === 12) return 12;
  return null;
}

export function parseFiles(files: WorkbookFile[], feed: 'sales', kind: Source<Sale>['kind']): Source<Sale>;
export function parseFiles(files: WorkbookFile[], feed: 'catalog', kind: Source<Rule>['kind']): Source<Rule>;
export function parseFiles(files: WorkbookFile[], feed: Feed, kind: Source<Sale>['kind']): Source<Sale | Rule> {
  const rows: (Sale | Rule)[] = [];
  const issues: string[] = [];
  for (const [fileIndex, file] of files.entries()) {
    try {
      const workbook = XLSX.read(file.content, { type: 'array', raw: /\.csv$/i.test(file.name) });
      let foundHeader = false;
      for (const sheet of workbook.SheetNames) {
        const grid = XLSX.utils.sheet_to_json<unknown[]>(workbook.Sheets[sheet], { header: 1, raw: true, defval: '', blankrows: true });
        const firstRow = XLSX.utils.decode_range(workbook.Sheets[sheet]['!ref'] ?? 'A1').s.r;
        const headerIndex = grid.slice(0, 30).findIndex(line => {
          const keys = line.map(value => normalize(clean(value)));
          const has = (names: string[]) => names.some(name => keys.includes(name));
          return feed === 'sales'
            ? has(itemHeaders) && has(clientHeaders) && has(dateHeaders)
            : (has(itemHeaders) || has(skuHeaders) || has(modelHeaders)) && has(ruleHeaders);
        });
        if (headerIndex < 0) continue;
        foundHeader = true;
        const headers = grid[headerIndex].map(clean);
        const keys = headers.map(normalize);
        for (let index = headerIndex + 1; index < grid.length; index++) {
          const line = grid[index];
          if (!line.some(value => clean(value))) continue;
          const indices = (names: string[]) => names.map(name => keys.indexOf(name)).filter(i => i >= 0);
          const cell = (names: string[]) => indices(names).map(i => line[i]).find(value => clean(value));
          const get = (names: string[]) => clean(cell(names));
          const rowNumber = firstRow + index + 1;
          const source = `${file.name} / ${sheet} / row ${rowNumber}`;
          const item = get(itemHeaders);
          const sku = get(skuHeaders);
          const model = get(modelHeaders);
          if (feed === 'catalog') {
            if (/^(?:grand total|total(?: machines)?)$/i.test(item) && !sku && !model && !get(ruleHeaders)) continue;
            const values = indices(ruleHeaders).map(i => clean(line[i])).filter(Boolean);
            const intervals = new Set(values.map(intervalValue));
            const interval = intervals.size === 1 ? [...intervals][0] : null;
            if ((!item && !sku && !model) || interval === null) issues.push(`${source} has a missing identifier or an invalid/conflicting interval.`);
            if (item || sku || model) rows.push({ name: item, sku, model, interval });
            continue;
          }
          const client = get(clientHeaders);
          const invoice = get(['invoice no', 'invoice number', 'invoice']);
          if (!invoice && !item && (!client || /^(grand )?total$/i.test(client))) {
            if (client) continue;
            issues.push(`${source} has no item, client, or invoice and was skipped.`);
            continue;
          }
          const date = dateValue(cell(dateHeaders), Boolean(workbook.Workbook?.WBProps?.date1904));
          const quantityText = get(['quantity', 'qty', 'units']).replaceAll(',', '');
          const quantity = quantityText && Number.isFinite(Number(quantityText)) && Number(quantityText) > 0
            ? Number(quantityText) : null;
          if (!client || !item || !date || (quantityText && quantity === null)) {
            issues.push(`${source} has an incomplete client, item, date, or quantity.`);
          }
          rows.push({
            id: `${fileIndex}:${sheet}:${rowNumber}`, client: client || 'Unknown client',
            clientCode: get(['customer no', 'client code', 'customer code', 'customer id', 'facility id']),
            item: item || 'Unknown equipment', sku, model, invoice,
            serial: get(['serial no', 'serial number', 'serial']),
            region: get(['region', 'county', 'territory']), date, quantity, source,
            metadata: Object.fromEntries(headers.flatMap((header, i) => header && clean(line[i]) ? [[header, clean(line[i])]] : [])),
          });
        }
      }
      if (!foundHeader) issues.push(`${file.name} has no recognizable ${feed === 'sales' ? 'sales' : 'duration catalog'} header.`);
    } catch {
      issues.push(`${file.name} could not be read as a workbook or CSV.`);
    }
  }
  return { rows, issues, files: files.map(file => file.name), kind };
}

const folders = { sales: 'sales data', catalog: 'machine duration data' } as const;

async function folderFiles(feed: Feed): Promise<WorkbookFile[]> {
  const directory = resolve(folders[feed]);
  const entries = await readdir(directory, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  return Promise.all(entries.filter(entry => entry.isFile() && supportedFile.test(entry.name))
    .sort((a, b) => a.name.localeCompare(b.name))
    .map(async entry => ({ name: entry.name, content: await readFile(resolve(directory, entry.name)) })));
}

function fixture() {
  const today = Date.parse(todayInNairobi());
  const ago = (days: number) => new Date(today - days * 86_400_000).toISOString().slice(0, 10);
  return {
    sales: `Client Name,Item Name,Sale Date,Invoice No,Quantity
Westlands Medical Centre,Hematology Analyzer,${ago(217)},DEMO-01,1
Karen Hospital,18L Autoclave,${ago(355)},DEMO-02,2
Westlands Medical Centre,Ultrasound Machine,${ago(170)},DEMO-03,1
Parklands Clinic,Probe Gel,${ago(50)},DEMO-04,4
Parklands Clinic,Patient Monitor,${ago(76)},DEMO-05,1`,
    catalog: `Machine Name,Servicing Duration
Hematology Analyzer,6 months
18 Litres Autoclave,1 year
Ultrasound,1 year
Probe Gel,none`,
  };
}

export async function loadDataset(): Promise<Dataset> {
  const [sales, catalog] = await Promise.all([folderFiles('sales'), folderFiles('catalog')]);
  if (!sales.length && !catalog.length) {
    const sample = fixture();
    return {
      sales: parseFiles([{ name: 'sample-sales.csv', content: Buffer.from(sample.sales) }], 'sales', 'sample'),
      catalog: parseFiles([{ name: 'sample-catalog.csv', content: Buffer.from(sample.catalog) }], 'catalog', 'sample'),
    };
  }
  return { sales: parseFiles(sales, 'sales', 'folder'), catalog: parseFiles(catalog, 'catalog', 'folder') };
}
