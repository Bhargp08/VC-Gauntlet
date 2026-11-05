import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { spawnSync } from 'node:child_process';
import { SECTORS, parseTable, download, loadRows, run } from '../scripts/load_macro_rates.ts';

const fixture = await readFile(new URL('./fixtures/table7.txt', import.meta.url), 'utf8');
const silent = () => {};

test('real CRLF snippet maps two opening cohorts and uses since-birth column', () => {
  assert.ok(fixture.includes('\r\n'));
  const parsed = parseTable(fixture, 'fixture', silent);
  assert.equal(parsed.rows.length, 5);
  assert.deepEqual(parsed.rows[2], { industry: 'Information', firm_age_years: 2,
    pct_survived: 67, sample_year: 1994, source: 'bls_bed_table7' });
  assert.equal(parsed.rows[3].firm_age_years, 0);
  assert.equal(parsed.rows[3].sample_year, 1995);
  assert.equal(parsed.rows[0].pct_survived, 100);
  assert.equal(Object.values(parsed.skipped).reduce((a, b) => a + b), 0);
});

test('suppressed, unavailable, malformed, and out-of-range rates are logged and skipped', () => {
  const logs = [];
  const bad = [
    'March 1997 1,234 5,678 _ 80.0 4.6',
    'March 1998 1,234 5,678 N 80.0 4.6',
    'March 1999 1,234 5,678 101.0 80.0 4.6',
    'March 2000 1,234 5,678 -1.0 80.0 4.6',
    'March 2001 1,234 5,678 garbage 80.0 4.6',
    'March 2002 1,234 5,678 77.0',
    'March 1993 1,234 5,678 77.0 80.0 4.6',
    'broken observation',
    'March 2003 1,234 5,678 0.0 80.0 4.6',
  ].join('\r\n');
  const parsed = parseTable(fixture + bad, 'bad.txt', msg => logs.push(msg));
  assert.deepEqual(parsed.skipped, { unavailable: 1, suppressed: 1, malformed: 4, out_of_range: 2 });
  assert.equal(parsed.rows.length, 6);
  assert.equal(parsed.rows.at(-1).pct_survived, 0); // Published zero is valid; missing isn't.
  assert.equal(logs.length, 8);
  assert.ok(logs.every(line => line.startsWith('bad.txt:')));
  assert.throws(() => parseTable('<html>Denied</html>', 'bad', silent), /header/);
  assert.throws(() => parseTable(fixture.split('Annual openings')[0], 'bad', silent), /cohorts/);
});

test('download sends User-Agent, retries only failures and stops at three attempts', async () => {
  let attempts = 0;
  const waits = [];
  const fetchImpl = async (url, options) => {
    assert.match(options.headers['User-Agent'], /BLS/);
    assert.ok(options.signal instanceof AbortSignal);
    attempts++;
    if (attempts < 3) return new Response('temporary failure', { status: 503 });
    return new Response(fixture);
  };
  assert.equal(await download('https://www.bls.gov/test', fetchImpl, ms => waits.push(ms), silent), fixture);
  assert.equal(attempts, 3);
  assert.deepEqual(waits, [1000, 2000]);
  attempts = 0;
  await assert.rejects(download('https://www.bls.gov/test', async () => {
    attempts++;
    throw new Error('network failure');
  }, silent, silent), /network failure/);
  assert.equal(attempts, 3);
});

test('all 20 downloads cache; offline reruns are byte-identical and revisions update in place', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'macro-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const dbPath = join(directory, 'outcomes.db');
  const cacheDir = join(directory, 'raw');
  const urls = [];
  const fetchImpl = async url => {
    urls.push(url);
    const sector = /naics_(\d+)_/.exec(url)[1];
    return new Response(fixture.replace('Information', `Sector ${sector}`));
  };
  const first = await run({ dbPath, cacheDir, fetchImpl, log: silent });
  assert.equal(urls.length, 20);
  assert.deepEqual(urls.map(url => /naics_(\d+)_/.exec(url)[1]), SECTORS);
  assert.deepEqual(first.files, { fetched: 20, cached: 0, failed: 0 });
  assert.equal(first.rows.inserted, 100);
  assert.equal(Object.keys(first.industries).length, 20);
  const bytes = await readFile(dbPath);
  const offlineOptions = { dbPath, cacheDir, offline: true, log: silent,
    fetchImpl: () => { throw new Error('offline must not fetch'); } };
  const second = await run(offlineOptions);
  assert.equal(second.rows.inserted, 0);
  assert.equal(second.rows.unchanged, 100);
  assert.deepEqual(await readFile(dbPath), bytes);
  const path = join(cacheDir, 'us_age_naics_51_table7.txt');
  await writeFile(path, (await readFile(path, 'utf8')).replace('78.6', '77.7'));
  const revised = await run(offlineOptions);
  assert.equal(revised.rows.updated, 1);
  assert.equal(revised.rows.unchanged, 99);
  const db = new DatabaseSync(dbPath);
  try {
    assert.equal(db.prepare('SELECT count(*) AS n FROM macro_rates').get().n, 100);
    assert.equal(db.prepare("SELECT pct_survived FROM macro_rates WHERE industry='Sector 51' AND firm_age_years=1 AND sample_year=1994").get().pct_survived, 77.7);
    for (const table of ['companies', 'external_ids', 'provenance', 'failure_tags', 'taxonomy']) {
      assert.equal(db.prepare(`SELECT count(*) AS n FROM ${table}`).get().n, 0);
      // Deny any write to other tables on the next loader run.
      for (const operation of ['INSERT', 'UPDATE', 'DELETE']) {
        db.exec(`CREATE TRIGGER guard_${table}_${operation} BEFORE ${operation} ON ${table}
          BEGIN SELECT RAISE(ABORT, 'company table touched'); END`);
      }
    }
  } finally { db.close(); }
  assert.equal((await run(offlineOptions)).rows.unchanged, 100);
  const cli = spawnSync(process.execPath, [new URL('../scripts/load_macro_rates.ts', import.meta.url).pathname,
    '--offline', '--db', dbPath, '--cache', cacheDir], { encoding: 'utf8' });
  assert.equal(cli.status, 0, cli.stderr);
  assert.match(cli.stdout, /Summary:/);
});

test('failed file continues, stale cache is not silently used, and missing offline cache never fetches', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'macro-failure-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  let failures = 0;
  const options = { dbPath: join(directory, 'db'), cacheDir: join(directory, 'raw'),
    log: silent, wait: silent, fetchImpl: async url => {
      if (url.includes('naics_00_')) { failures++; return new Response('denied', { status: 403 }); }
      return new Response(fixture.replace('Information', url));
    } };
  await mkdir(options.cacheDir);
  const stalePath = join(options.cacheDir, 'us_age_naics_00_table7.txt');
  await writeFile(stalePath, fixture);
  const result = await run(options);
  assert.equal(failures, 3);
  assert.equal(result.files.failed, 1);
  assert.equal(result.files.fetched, 19);
  assert.equal(result.rows.inserted, 95);
  assert.equal(await readFile(stalePath, 'utf8'), fixture);
  // Explicit offline mode may use this cache, but the failed online run did not.
  await rm(stalePath);
  const offline = await run({ ...options, offline: true,
    fetchImpl: () => { throw new Error('offline fetched'); } });
  assert.equal(offline.files.failed, 1);
  assert.equal(offline.files.cached, 19);
  assert.equal(offline.rows.unchanged, 95);
});

test('file transaction rolls back all its rows on a database error', () => {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec('PRAGMA foreign_keys = ON');
    db.exec('CREATE TABLE macro_rates (industry TEXT, firm_age_years INTEGER, pct_survived REAL CHECK(pct_survived BETWEEN 0 AND 100), sample_year INTEGER, source TEXT, PRIMARY KEY(industry, firm_age_years, sample_year, source))');
    const rows = parseTable(fixture, 'fixture', silent).rows;
    assert.throws(() => loadRows(db, [...rows, { ...rows[0], pct_survived: 101 }]));
    assert.equal(db.prepare('SELECT count(*) AS n FROM macro_rates').get().n, 0);
  } finally { db.close(); }
});

test('CLI through a symlinked directory runs instead of exiting silently', () => {
  const pipeline = fileURLToPath(new URL('..', import.meta.url));
  const root = mkdtempSync(join(tmpdir(), 'macro-link-'));
  const cache = join(root, 'cache');
  const dbPath = join(root, 'outcomes.db');
  mkdirSync(cache);
  for (const sector of SECTORS) writeFileSync(join(cache, `us_age_naics_${sector}_table7.txt`), fixture);
  const alias = join(root, 'linked');
  symlinkSync(pipeline, alias, 'dir');
  try {
    // Explicit directory alias reproduces macOS /tmp -> /private/tmp on Linux too.
    for (const directory of [alias, pipeline]) {
      const cli = spawnSync(process.execPath, [join(directory, 'scripts/load_macro_rates.ts'),
        '--offline', '--db', dbPath, '--cache', cache], { cwd: root, encoding: 'utf8' });
      assert.equal(cli.status, 0, cli.stderr);
      assert.ok(cli.stdout.trim(), `CLI must execute through ${directory}`);
      assert.match(cli.stdout, /Summary:/);
    }
    const db = new DatabaseSync(dbPath);
    try { assert.equal(db.prepare('SELECT count(*) AS n FROM macro_rates').get().n, 5); }
    finally { db.close(); }
  } finally { rmSync(root, { recursive: true, force: true }); }
});
