import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, copyFileSync, rmSync, existsSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { ingestKaggle, parseCsv } from './ingest_kaggle.ts';
import { normalizeName } from './lib/normalize.ts';

const pipeline = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const source = 'kaggle_crunchbase';
const header = 'permalink,name,market,category_list,funding_total_usd,status,country_code,founded_year,founded_at,last_funding_at';

function sandbox() {
  const path = mkdtempSync(resolve(tmpdir(), 'kaggle-test-'));
  mkdirSync(resolve(path, 'raw'));
  copyFileSync(resolve(pipeline, 'schema.sql'), resolve(path, 'schema.sql'));
  return path;
}

function run(path: string, filename?: string) {
  const logs: string[] = [];
  const original = console.log;
  console.log = (message: string) => logs.push(message);
  try { return { summary: ingestKaggle(path, filename), logs }; }
  finally { console.log = original; }
}

test('CSV quoting, multiline records, physical line numbers and normalization', () => {
  assert.equal(normalizeName('  ACME   Widgets Co., Ltd. '), 'acme widgets');
  assert.equal(normalizeName('Acme LLC'), 'acme');
  assert.equal(normalizeName('Coincidence'), 'coincidence');
  const rows = [...parseCsv('\uFEFFname,notes\r\n"A, Inc.","said ""yes""\r\nnext"\r\nBad"quote,no\r\nFine,ok\r\n"Unclosed,no')];
  assert.deepEqual(rows[1], { line: 2, fields: ['A, Inc.', 'said "yes"\nnext'], error: undefined });
  assert.equal(rows[2].line, 4);
  assert.match(rows[2].error!, /unexpected quote/);
  assert.equal(rows[3].line, 5);
  assert.deepEqual(rows[3].fields, ['Fine', 'ok']);
  assert.match(rows[4].error!, /unterminated/);
});

test('discovery and invalid headers write nothing; plain Node CLI resolves ambiguity', () => {
  const path = sandbox();
  try {
    assert.throws(() => run(path), /found 0/);
    assert.equal(existsSync(resolve(path, 'outcomes.db')), false);
    writeFileSync(resolve(path, 'raw/a.csv'), 'permalink\n/a\n');
    assert.throws(() => run(path), /required CSV column: name/);
    writeFileSync(resolve(path, 'raw/b.csv'), `${header}\n/a,Acme,SaaS,,0,operating,USA,2010,,2015\n`);
    assert.throws(() => run(path), /found 2: a.csv, b.csv/);
    assert.throws(() => run(path, '../b.csv'), /Choose a filename/);
    assert.equal(existsSync(resolve(path, 'outcomes.db')), false);
    mkdirSync(resolve(path, 'scripts/lib'), { recursive: true });
    copyFileSync(resolve(pipeline, 'scripts/ingest_kaggle.ts'), resolve(path, 'scripts/ingest_kaggle.ts'));
    copyFileSync(resolve(pipeline, 'scripts/lib/normalize.ts'), resolve(path, 'scripts/lib/normalize.ts'));
    // Explicit directory alias reproduces macOS /tmp -> /private/tmp on Linux too.
    const alias = resolve(path, 'linked');
    symlinkSync(path, alias, 'dir');
    for (const [index, directory] of [alias, path].entries()) {
      const cli = spawnSync(process.execPath, [resolve(directory, 'scripts/ingest_kaggle.ts'), 'b.csv'], { cwd: tmpdir(), encoding: 'utf8' });
      assert.equal(cli.status, 0, cli.stderr);
      assert.ok(cli.stdout.trim(), `CLI must execute through ${directory}`);
      const summary = JSON.parse(cli.stdout.trim().split('\n').at(-1)!);
      assert.equal(summary.rows_read, 1);
      assert.equal(summary.inserted, index === 0 ? 1 : 0);
      assert.equal(summary.skipped, index === 0 ? 0 : 1);
    }
  } finally { rmSync(path, { recursive: true, force: true }); }
});

test('synthetic fixture maps fields, skips bad rows, records attribution and reruns byte-identically', () => {
  const path = sandbox();
  try {
    const fixture = [
      '\uFEFF' + header,
      '/a,"Acme, Inc.",SaaS,Software," 17,50,000 ",operating,USA,2010,,2015-06-03',
      '/b,Public Co.,,|Hardware|Analytics|,-,ipo,GBR,,2011-02-01,',
      '/c,Mystery,,,,not-a-status,,,,',
      '/d,Closed,,,1 234.50,closed,,2013,,2016',
      '/e,Acquired,E-Commerce,,0,acquired,,2014,,',
      ',No Native,Marketplace,,10,operating,,2015,,',
      '/a,Duplicate,,,,closed,,2010,,',
      '/another,ACME,,,20,closed,,2010,,',
      '/bad,Missing,"unterminated"oops,,10,closed,,2011,,',
      '/wrong,Wrong',
      '/noname,,,,0,closed,,2012,,',
      '/year,Invalid,,,0,closed,,20XX,,',
      '/fund,Negative,,,-3,closed,,2010,,',
      '/garbage,Garbage,,,hello,closed,,2010,,',
      '/date,Bad Date,,,1,closed,,2010,,2015-02-30',
      ',No Identity,,,,unknown,,,,',
      '/group,Bad Group,,,"12,34",closed,,2010,,',
    ].join('\r\n');
    writeFileSync(resolve(path, 'raw/fixture.csv'), fixture);
    const first = run(path);
    assert.equal(first.summary.rows_read, 17);
    assert.equal(first.summary.inserted, 6);
    assert.equal(first.summary.skipped, 11);
    assert.equal(first.summary.skipped_by_reason['duplicate within file'], 2);
    assert.ok(first.logs.some((log) => log.includes('"line":10') && log.includes('malformed CSV')));
    const db = new DatabaseSync(resolve(path, 'outcomes.db'));
    const a = db.prepare('SELECT * FROM companies WHERE name_normalized = ?').get('acme')!;
    assert.match(a.id as string, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    assert.equal(a.total_funding_usd, 1750000);
    assert.equal(a.business_model, 'saas');
    assert.equal(a.country, 'USA');
    assert.equal(a.status, 'operating');
    assert.equal(a.status_source, source);
    assert.equal(a.source_dataset, source);
    assert.equal(a.company_scale, 'startup');
    assert.equal(a.last_funding_year, 2015);
    const b = db.prepare('SELECT * FROM companies WHERE name_normalized = ?').get('public')!;
    assert.equal(b.status, 'unknown');
    assert.equal(b.total_funding_usd, null);
    assert.equal(b.industry, 'Hardware');
    assert.equal(b.business_model, 'hardware');
    assert.equal(b.founded_year, 2011);
    const c = db.prepare('SELECT * FROM companies WHERE name = ?').get('Mystery')!;
    assert.equal(c.founded_year, null);
    assert.equal(c.status, 'unknown');
    assert.equal(c.business_model, 'unknown');
    assert.equal(db.prepare('SELECT total_funding_usd FROM companies WHERE name = ?').get('Closed')!.total_funding_usd, 1234.5);
    assert.equal(db.prepare('SELECT status FROM companies WHERE name = ?').get('Closed')!.status, 'closed');
    assert.equal(db.prepare('SELECT status FROM companies WHERE name = ?').get('Acquired')!.status, 'acquired');
    assert.equal(db.prepare('SELECT count(*) AS n FROM external_ids').get()!.n, 5);
    const attributed = db.prepare('SELECT field, fetched_at FROM provenance WHERE company_id = ?').all(a.id);
    assert.deepEqual(attributed.map((row) => row.field).sort(), [
      'id', 'name', 'name_normalized', 'industry', 'business_model', 'country',
      'founded_year', 'last_funding_year', 'total_funding_usd', 'status',
      'status_source', 'status_checked_at', 'company_scale', 'source_dataset',
    ].sort());
    assert.ok(attributed.every((row) => Number.isFinite(Date.parse(row.fetched_at as string))));
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
    assert.equal(db.prepare('PRAGMA integrity_check').get()!.integrity_check, 'ok');
    db.close();
    const before = readFileSync(resolve(path, 'outcomes.db'));
    const second = run(path);
    assert.equal(second.summary.inserted, 0);
    assert.equal(second.summary.linked, 0);
    assert.equal(second.summary.skipped, 17);
    assert.equal(second.summary.skipped_by_reason['already ingested'], 6);
    assert.deepEqual(readFileSync(resolve(path, 'outcomes.db')), before);
  } finally { rmSync(path, { recursive: true, force: true }); }
});

test('cross-source matching fills NULLs, preserves statuses and provenance, and links atomically', () => {
  const path = sandbox();
  try {
    const db = new DatabaseSync(resolve(path, 'outcomes.db'));
    db.exec(readFileSync(resolve(path, 'schema.sql'), 'utf8'));
    const seed = db.prepare(`INSERT INTO companies
      (id, name, name_normalized, founded_year, country, status, status_source, status_checked_at, company_scale, source_dataset)
      VALUES (?, ?, ?, 2010, 'CAN', ?, ?, 'old-time', 'public', 'yc_directory')`);
    seed.run('known', 'Existing Inc.', 'existing', 'operating', 'yc_directory');
    seed.run('yc-unknown', 'Unknown YC', 'unknown yc', 'unknown', 'yc_directory');
    seed.run('lower', 'Lower', 'lower', 'unknown', 'sec_edgar_formd');
    db.prepare('INSERT INTO provenance VALUES (?, ?, ?, ?)').run('known', 'country', 'yc_directory', 'old-time');
    db.close();
    writeFileSync(resolve(path, 'raw/fixture.csv'), [header,
      '/existing,Existing LLC,SaaS,,25,closed,USA,2010,,2018',
      '/unknown,Unknown YC,,,0,closed,USA,2010,,',
      '/lower,Lower,Marketplace,,50,acquired,USA,2010,,',
    ].join('\n'));
    assert.equal(run(path).summary.linked, 3);
    const after = new DatabaseSync(resolve(path, 'outcomes.db'));
    const existing = after.prepare('SELECT * FROM companies WHERE id = ?').get('known')!;
    assert.equal(existing.name, 'Existing Inc.');
    assert.equal(existing.country, 'CAN');
    assert.equal(existing.source_dataset, 'yc_directory');
    assert.equal(existing.company_scale, 'public');
    assert.equal(existing.status, 'operating');
    assert.equal(existing.status_source, 'yc_directory');
    assert.equal(existing.status_checked_at, 'old-time');
    assert.equal(existing.industry, 'SaaS');
    assert.equal(existing.total_funding_usd, 25);
    assert.equal(after.prepare('SELECT status FROM companies WHERE id = ?').get('yc-unknown')!.status, 'unknown');
    assert.equal(after.prepare('SELECT status FROM companies WHERE id = ?').get('lower')!.status, 'acquired');
    assert.equal(after.prepare('SELECT source_dataset FROM provenance WHERE company_id = ? AND field = ?').get('known', 'country')!.source_dataset, 'yc_directory');
    assert.equal(after.prepare('SELECT source_dataset FROM provenance WHERE company_id = ? AND field = ?').get('lower', 'status')!.source_dataset, source);
    assert.equal(after.prepare('SELECT company_id FROM external_ids WHERE native_id = ?').get('/existing')!.company_id, 'known');
    after.close();
    const before = readFileSync(resolve(path, 'outcomes.db'));
    assert.equal(run(path).summary.linked, 0);
    assert.deepEqual(readFileSync(resolve(path, 'outcomes.db')), before);
  } finally { rmSync(path, { recursive: true, force: true }); }
});
