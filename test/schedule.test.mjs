import test from 'node:test';
import assert from 'node:assert/strict';
import * as XLSX from 'xlsx';
import { addMonths, inQueue, makeSchedule, todayInNairobi } from '../dist/domain.js';
import { parseFiles } from '../dist/ingest.js';

const csv = (name, content) => ({ name, content: Buffer.from(content) });

test('calendar intervals clamp month ends and roll over at midnight in Nairobi', () => {
  assert.equal(addMonths('2026-08-31', 6), '2027-02-28');
  assert.equal(addMonths('2024-02-29', 12), '2025-02-28');
  assert.equal(addMonths('2027-08-31', 6), '2028-02-29');
  assert.equal(todayInNairobi(new Date('2026-12-01T20:59:00Z')), '2026-12-01');
  assert.equal(todayInNairobi(new Date('2026-12-01T21:00:00Z')), '2026-12-02');
});

test('strict scheduling boundaries and explicit, ambiguous, and unresolved rules', () => {
  const sales = parseFiles([csv('sales.csv', `Client Name,Item Name,Invoice Date,SKU,Quantity
Test Clinic,AUTOCLAVE 50L,2026/06/01,,2
Test Clinic,50 L Autoclave,2026/06/02,,1
Test Clinic,50 L Autoclave,2026/07/01,,1
Test Clinic,50 L Autoclave,2026/07/02,,1
Test Clinic,Ultrasound Gel,2026/01/01,,10
Test Clinic,Ultrasound Paper,2026/01/01,,10
Test Clinic,Ultrasound Machine,2026/01/01,GE-L,1
Test Clinic,50 L Autoclave,2026/02/30,,1
Test Clinic,Ultrsaound,2026/01/01,,1
Test Clinic,Autoclave 25 L,2026/01/01,,1
Test Clinic,Mystery Item,2026/01/01,GL-01,1`)], 'sales', 'upload');
  const catalog = parseFiles([csv('catalog.csv', `Machine Name,SKU,Servicing Duration
50 Litres Autoclave,,6 months
Ultrasound,,1 year
Ultrasound Gel,GL-01,N/A
Gel,GE-L,0`)], 'catalog', 'upload');
  const rows = makeSchedule({ sales, catalog }, '2026-12-02', 30);
  assert.deepEqual(rows.map(row => row.status), [
    'overdue', 'soon', 'soon', 'scheduled', 'excluded', 'mapping', 'mapping', 'date', 'mapping', 'mapping', 'excluded',
  ]);
  assert.deepEqual(rows.filter(inQueue).map(row => row.days), [-1, 0, 30, 31]);
  assert.ok(rows.filter(row => !inQueue(row)).every(row => row.days === null));
  assert.match(rows[8].note, /Possible catalog matches: Ultrasound/);
  assert.doesNotMatch(rows[9].note, /Possible catalog matches/);
  assert.equal(makeSchedule({ sales, catalog }, '2026-12-02', 31)[3].status, 'soon');
});

test('workbook formats retain invoice dates, source rows and metadata', () => {
  for (const bookType of ['xlsx', 'xls']) {
    const wb = XLSX.utils.book_new();
    const sheet = XLSX.utils.aoa_to_sheet([
      ['Sales export'], [], ['Customer Name', 'Item Name', 'Invoice Date', 'Serial No'],
      ['Clinic', 'Autoclave', 46388, '0051'],
    ]);
    XLSX.utils.book_append_sheet(wb, sheet, 'Invoices');
    const parsed = parseFiles([
      { name: 'source.' + bookType, content: XLSX.write(wb, { bookType, type: 'buffer' }) },
    ], 'sales', 'upload');
    assert.equal(parsed.issues.length, 0);
    assert.equal(parsed.rows[0].date, '2027-01-01');
    assert.equal(parsed.rows[0].serial, '0051');
    assert.equal(parsed.rows[0].metadata['Serial No'], '0051');
    assert.match(parsed.rows[0].source, /Invoices \/ row 4$/);
  }
});

test('invalid and conflicting catalog intervals stay in mapping review', () => {
  const catalog = parseFiles([csv('catalog.csv', `Machine Name,Servicing Duration,Interval (Months)
Unknown,As needed,
Conflicting,6 months,12
Excluded,None,0`)], 'catalog', 'upload');
  assert.deepEqual(catalog.rows.map(rule => rule.interval), [null, null, 0]);
  assert.equal(catalog.issues.length, 2);
});

test('Accord excludes both smaller autoclaves and schedules only X-ray machines', () => {
  const sales = parseFiles([csv('sales.csv', `Client Name,Item Name,Sale Date,SKU
Clinic,18L Autoclave,2026-01-15,
Clinic,Lab Autoclave 18L,2026-01-15,
Clinic,Autoclave 24L,2026-01-15,
Clinic,Device,2026-01-15,AC24
Clinic,Digital XRAY Machine,2026-01-15,
Clinic,X-Ray Machine,2026-01-15,
Clinic,X-Ray Viewer,2026-01-15,
Clinic,X-Ray Film,2026-01-15,
Clinic,Dental X-Ray,2026-01-15,
Clinic,50L Autoclave,2026-01-15,`)], 'sales', 'upload');
  const catalog = parseFiles([csv('catalog.csv', `Machine Name,Servicing Duration,SKU
24 Litres Autoclave,1 year,AC24
18 Litres Autoclave,1 year,
Dental X-Ray,1 year,
50 Litres Autoclave,1 year,`)], 'catalog', 'upload');
  const rows = makeSchedule({ sales, catalog }, '2026-12-02', 30);
  assert.deepEqual(rows.map(row => row.status), [
    'excluded', 'excluded', 'excluded', 'excluded', 'scheduled', 'scheduled', 'mapping', 'mapping', 'scheduled', 'scheduled',
  ]);
  assert.equal(rows[4].due, '2027-01-15');
  assert.equal(rows[5].interval, 12);
  assert.equal(rows.filter(inQueue).length, 4);
});
