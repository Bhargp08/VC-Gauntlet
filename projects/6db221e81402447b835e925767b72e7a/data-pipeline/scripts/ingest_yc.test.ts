import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { batchYear, fetchDirectory, ingestDirectory, main, mapStatus } from './ingest_yc.ts';
import { normalizeName } from './lib/normalize.ts';
import { canWriteStatus } from './lib/status_precedence.ts';
import { ingestKaggle } from './ingest_kaggle.ts';

function database() {
  const db = new DatabaseSync(':memory:');
  db.exec(readFileSync(new URL('../schema.sql', import.meta.url), 'utf8'));
  return db;
}
const row = (id: number, name: string, batch = 'Winter 2012', status = 'Active', industry = 'B2B') => ({ id, name, batch, status, industry });
const snapshot = (db: DatabaseSync) => ['companies', 'external_ids', 'provenance'].map(table => db.prepare(`SELECT * FROM ${table} ORDER BY 1,2`).all());
const silent = () => {};

test('shared normalization, batch parsing and all status mappings', () => {
  assert.equal(normalizeName('  ACME, L.L.C. Inc. '), 'acme');
  assert.equal(normalizeName('A & B Corporation'), 'a b');
  for (const season of ['Winter', 'Spring', 'Summer', 'Fall']) assert.equal(batchYear(`${season} 2027`), 2027);
  for (const value of ['Unspecified', '', '2020', null]) assert.equal(batchYear(value), null);
  assert.deepEqual(['Active', 'Inactive', 'Acquired', 'Public', 'Other'].map(mapStatus), ['operating', 'closed', 'acquired', 'operating', 'unknown']);
});

test('lower precedence cannot overwrite YC, including unknown YC status', () => {
  const db = database();
  try {
    ingestDirectory(db, [row(1, 'Example', 'Winter 2020', 'Other')], undefined, silent);
    for (const source of ['kaggle_crunchbase', 'wikidata', 'sec_edgar_formd']) {
      const company = db.prepare('SELECT status_source FROM companies').get()!;
      if (canWriteStatus(company.status_source as string, source)) db.prepare("UPDATE companies SET status='closed', status_source=?").run(source);
      assert.equal(db.prepare('SELECT status_source FROM companies').get()!.status_source, 'yc_directory');
    }
    assert.equal(canWriteStatus('sec_edgar_formd', 'wikidata'), true);
    assert.equal(canWriteStatus('kaggle_crunchbase', 'yc_directory'), true);
    assert.equal(canWriteStatus('yc_directory', 'yc_directory'), true);
  } finally { db.close(); }
});

test('exact match, native ID rename, collisions, NULLs and value-identical re-run', () => {
  const db = database();
  try {
    db.prepare("INSERT INTO companies(id,name,name_normalized,founded_year,industry,status,status_source,company_scale,source_dataset) VALUES (?,?,?,?,?,'closed','kaggle_crunchbase','enterprise','kaggle_crunchbase')").run('existing-uuid', 'Acme LLC', 'acme', 2012, 'Original');
    const records = [row(1, 'Acme Inc.'), row(2, 'Acme LLC'), row(3, 'No Year', 'Unspecified', 'Inactive', 'Unspecified'), row(4, 'Public Co', 'Summer 2027', 'Public'), row(5, 'Bought', 'Fall 2015', 'Acquired')];
    const first = ingestDirectory(db, records, '2026-01-01T00:00:00Z', silent);
    assert.equal(first.matchedByNameYear, 1);
    assert.equal(first.created, 4);
    assert.equal(first.collisions, 1);
    const acme = db.prepare("SELECT * FROM companies WHERE id='existing-uuid'").get()!;
    assert.equal(acme.status, 'operating');
    assert.equal(acme.industry, 'Original');
    assert.equal(acme.company_scale, 'enterprise');
    assert.equal(acme.source_dataset, 'kaggle_crunchbase');
    assert.equal(db.prepare("SELECT founded_year FROM companies WHERE name='Acme LLC' AND source_dataset='yc_directory'").get()!.founded_year, null);
    const noYear = db.prepare("SELECT * FROM companies WHERE name='No Year'").get()!;
    assert.equal(noYear.founded_year, null);
    assert.equal(noYear.industry, null);
    const publicCo = db.prepare("SELECT * FROM companies WHERE name='Public Co'").get()!;
    assert.equal(publicCo.company_scale, 'public');
    assert.equal(publicCo.founded_year, null);
    assert.equal(publicCo.yc_batch_year, 2027);
    for (const company of db.prepare("SELECT id FROM companies WHERE source_dataset='yc_directory'").all()) assert.match(String(company.id), /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    const before = snapshot(db);
    const second = ingestDirectory(db, records, '2026-02-01T00:00:00Z', silent);
    assert.deepEqual(snapshot(db), before);
    assert.equal(second.created, 0);
    assert.equal(second.statusChanged, 0);
    assert.equal(second.unchanged, 5);
    const renamed = ingestDirectory(db, [row(1, 'Renamed', 'Fall 2020', 'Acquired')], undefined, silent);
    assert.equal(renamed.matchedByExternalId, 1);
    assert.equal(db.prepare("SELECT status FROM companies WHERE id='existing-uuid'").get()!.status, 'acquired');
    assert.equal(db.prepare('SELECT count(*) AS n FROM external_ids').get()!.n, 5);
    assert.equal(db.prepare('PRAGMA foreign_keys').get()!.foreign_keys, 1);
  } finally { db.close(); }
});

test('fills NULL fields, preserves other fields, and logs invalid/duplicate records', () => {
  const db = database();
  try {
    db.exec("INSERT INTO companies(id,name,name_normalized,source_dataset) VALUES ('known','Known','known','wikidata'); INSERT INTO external_ids VALUES ('known','yc_directory','1');");
    const logs: string[] = [];
    const counts = ingestDirectory(db, [row(1, 'Known'), row(1, 'Known'), { id: '2', name: 'Invalid' }, row(3, '')], undefined, message => logs.push(message));
    assert.equal(counts.fieldsFilled, 3);
    assert.equal(counts.skipped, 3);
    const company = db.prepare('SELECT * FROM companies').get()!;
    assert.equal(company.industry, 'B2B');
    assert.equal(company.founded_year, null);
    assert.equal(company.yc_batch_year, 2012);
    assert.equal(company.source_dataset, 'wikidata');
    assert.equal(db.prepare('SELECT count(*) AS n FROM provenance').get()!.n, 6);
    assert.equal(logs.length, 4);
  } finally { db.close(); }
});

test('unexpected DB failure rolls back every company and mapping', () => {
  const db = database();
  try {
    db.exec("CREATE TRIGGER reject_second BEFORE INSERT ON companies WHEN NEW.name='Fail' BEGIN SELECT RAISE(ABORT,'test failure'); END;");
    assert.throws(() => ingestDirectory(db, [row(1, 'Good'), row(2, 'Fail')], undefined, silent), /test failure/);
    assert.equal(db.prepare('SELECT count(*) AS n FROM companies').get()!.n, 0);
    assert.equal(db.prepare('SELECT count(*) AS n FROM external_ids').get()!.n, 0);
    assert.equal(db.prepare('SELECT count(*) AS n FROM provenance').get()!.n, 0);
  } finally { db.close(); }
});

test('fetch retries only failures, stops after three attempts and rejects invalid payload', async () => {
  let attempts = 0;
  const waits: number[] = [];
  const failing = (async () => { attempts++; throw new Error('offline'); }) as typeof fetch;
  await assert.rejects(fetchDirectory(failing, async ms => { waits.push(ms); }), /offline/);
  assert.equal(attempts, 3);
  assert.deepEqual(waits, [500, 1000]);
  attempts = 0;
  const recovering = (async () => { attempts++; return attempts === 1 ? new Response('', { status: 503 }) : Response.json([row(1, 'Recovered')]); }) as typeof fetch;
  assert.equal((await fetchDirectory(recovering, async () => {})).length, 1);
  assert.equal(attempts, 2);
  await assert.rejects(fetchDirectory((async () => Response.json({})) as typeof fetch, async () => {}), /JSON array/);
});

test('failed fetch creates no database and leaves an existing database untouched', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'yc-failure-'));
  const path = join(directory, 'outcomes.db');
  const request = globalThis.fetch;
  globalThis.fetch = async () => { throw new Error('offline'); };
  try {
    await assert.rejects(main(path), /offline/);
    assert.equal(existsSync(path), false);
    const db = new DatabaseSync(path);
    db.exec(readFileSync(new URL('../schema.sql', import.meta.url), 'utf8'));
    db.close();
    const before = readFileSync(path);
    await assert.rejects(main(path), /offline/);
    assert.deepEqual(readFileSync(path), before);
  } finally { globalThis.fetch = request; rmSync(directory, { recursive: true, force: true }); }
});

test('later Kaggle ingestion shares name matching and preserves unknown YC status', () => {
  const directory = mkdtempSync(join(tmpdir(), 'yc-kaggle-'));
  try {
    mkdirSync(join(directory, 'raw'));
    writeFileSync(join(directory, 'raw/companies.csv'), 'permalink,name,founded_year,status\n/abc,A & B Corp.,2012,closed\n');
    const db = new DatabaseSync(join(directory, 'outcomes.db'));
    db.exec(readFileSync(new URL('../schema.sql', import.meta.url), 'utf8'));
    ingestDirectory(db, [row(1, 'A & B Corporation', 'Winter 2012', 'Other')], undefined, silent);
    const original = db.prepare('SELECT * FROM companies').get()!;
    db.close();
    const summary = ingestKaggle(directory);
    // The YC batch year is not a founded year, so Kaggle does not link on it.
    assert.equal(summary.linked, 0);
    assert.equal(summary.inserted, 1);
    const check = new DatabaseSync(join(directory, 'outcomes.db'));
    try {
      const company = check.prepare('SELECT * FROM companies WHERE id=?').get(original.id)!;
      assert.equal(company.status, 'unknown');
      assert.equal(company.status_source, 'yc_directory');
      assert.equal(company.status_checked_at, original.status_checked_at);
      assert.equal(company.founded_year, null);
      assert.equal(company.yc_batch_year, 2012);
      assert.equal(check.prepare('SELECT count(*) AS n FROM companies').get()!.n, 2);
      assert.equal(check.prepare("SELECT count(*) AS n FROM external_ids WHERE source_dataset='yc_directory'").get()!.n, 1);
    } finally { check.close(); }
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('CLI through a symlinked directory runs instead of exiting silently', () => {
  const pipeline = fileURLToPath(new URL('../', import.meta.url));
  const root = mkdtempSync(join(tmpdir(), 'yc-link-'));
  const preload = join(root, 'block-fetch.mjs');
  writeFileSync(preload, 'globalThis.fetch = async () => { throw new Error("network blocked by cli regression test"); };\n');
  const alias = join(root, 'linked');
  symlinkSync(pipeline, alias, 'dir');
  const env = { ...process.env, NODE_USE_ENV_PROXY: '1', HTTP_PROXY: 'http://127.0.0.1:9', HTTPS_PROXY: 'http://127.0.0.1:9' };
  delete env.SEC_USER_AGENT;
  delete env.WIKIDATA_USER_AGENT;
  try {
    // Explicit directory alias reproduces macOS /tmp -> /private/tmp on Linux too.
    for (const directory of [alias, pipeline]) {
      const cli = spawnSync(process.execPath, ['--import', preload, join(directory, 'scripts/ingest_yc.ts')], { cwd: root, env, encoding: 'utf8' });
      assert.equal(cli.status, 1, cli.stderr);
      assert.match(cli.stderr, /YC ingestion failed: network blocked by cli regression test/);
      assert.equal(cli.stdout.trim(), '', cli.stdout);
    }
    assert.equal(existsSync(join(pipeline, 'outcomes.db')), false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
