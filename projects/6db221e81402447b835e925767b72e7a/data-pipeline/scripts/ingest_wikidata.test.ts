import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { discoveryQuery, detailQuery, dispositionFromEntity, main, mapEntity, newCounts, queryClient, retryAfter, writeEntity } from './ingest_wikidata.ts';
import { normalizeName } from './lib/normalize.ts';
import { canWriteStatus, rank } from './lib/status_precedence.ts';

const schema = readFileSync(new URL('../schema.sql', import.meta.url), 'utf8');
const uri = (id: string) => `http://www.wikidata.org/entity/${id}`;
const binding = (data: Record<string, string>) => Object.fromEntries(Object.entries(data).map(([key, value]) => [key, { value }]));
const entity = (id: string, name = id, fields: Record<string, string> = {}) => binding({ c: uri(id), name,
  inception: '2000-01-01T00:00:00Z', precision: '9', excluded: 'false', ...fields });
const response = (rows: unknown[]) => Response.json({ results: { bindings: rows } });
const silent = () => {};
function database() { const db = new DatabaseSync(':memory:'); db.exec(schema); return db; }
function seed(db: DatabaseSync, name: string, source: string, status = 'operating', year: number | null = 2000) {
  db.prepare(`INSERT INTO companies(id,name,name_normalized,founded_year,status,status_source,source_dataset)
    VALUES (?,?,?,?,?,?,?)`).run(name, name, normalizeName(name), year, status, source, source);
}
function snapshot(db: DatabaseSync) {
  return JSON.stringify(['companies', 'external_ids', 'provenance'].map(table => db.prepare(`SELECT * FROM ${table} ORDER BY 1,2`).all()));
}

test('field reduction: best precision, earliest year, deterministic labels, latest employees and invalid dissolution', () => {
  const counts = newCounts();
  const rows = [entity('Q1', 'Acme, Inc.', { inception: '2010-01-01T00:00:00Z', industry: uri('Q50'), industryName: 'Later', country: 'USA',
    employees: '4000', employeeDate: '2019-01-01T00:00:00Z' }),
    entity('Q1', 'Acme, Inc.', { inception: '1990-01-01T00:00:00Z', precision: '8' }),
    entity('Q1', 'Acme, Inc.', { inception: '2005-01-01T00:00:00Z', industry: uri('Q2'), industryName: 'First',
      employees: '12', employeeDate: '2022-01-01T00:00:00Z', dissolved: '2001-01-01T00:00:00Z', dissolvedPrecision: '9' })];
  assert.deepEqual(mapEntity(rows, counts), { name: 'Acme, Inc.', name_normalized: 'acme', founded_year: 2005,
    dissolved_year: null, industry: 'First', country: 'USA', company_scale: 'smb' });
  assert.equal(counts.skips.dissolved_before_founded, 1);
  assert.equal(mapEntity([entity('Q2', 'Sparse')], counts)?.company_scale, 'unknown');
  assert.equal(mapEntity([entity('Q2', 'Big', { employees: '1000' }), entity('Q2', 'Big', { employees: '1' })], counts)?.company_scale, 'enterprise');
  assert.equal(mapEntity([entity('Q2', 'Listed', { exchange: uri('Q3') })], counts)?.company_scale, 'public');
  assert.equal(mapEntity([entity('Q2', 'Cap', { marketCap: '5' })], counts)?.company_scale, 'public');
  assert.equal(mapEntity([entity('Q2', 'Old', { precision: '8' })], counts), null);
  const missingName = entity('Q2'); delete missingName.name;
  assert.equal(mapEntity([missingName], counts), null);
  assert.equal(mapEntity([entity('Q2', 'Hotel', { excluded: 'true' })], counts), null);
});

test('matching, precedence, provenance, collision and unchanged rerun preserve all database rows', () => {
  const db = database();
  try {
    const counts = newCounts();
    for (const source of ['yc_directory', 'sec_edgar_public', 'kaggle_crunchbase', 'sec_edgar_formd']) seed(db, source, source);
    seed(db, 'yc unknown', 'yc_directory', 'unknown');
    const closed = (name: string) => mapEntity([entity('Q1', name, { dissolved: '2020-01-01T00:00:00Z', dissolvedPrecision: '9', industry: uri('Q2'), industryName: 'Software' })], counts)!;
    const ids = ['Q1', 'Q2', 'Q3', 'Q4', 'Q5'];
    const names = ['yc_directory', 'sec_edgar_public', 'kaggle_crunchbase', 'sec_edgar_formd', 'yc unknown'];
    names.forEach((name, i) => writeEntity(db, ids[i], closed(name), counts, '2026-01-01T00:00:00Z', silent));
    assert.equal(counts.matchedByNameYear, 5);
    assert.equal(counts.statusConflicts, 4);
    assert.equal(counts.statusSetClosed, 1);
    assert.equal(db.prepare('SELECT status FROM companies WHERE id=?').get('sec_edgar_formd')?.status, 'closed');
    for (const name of names) assert.equal(db.prepare('SELECT source_dataset FROM companies WHERE id=?').get(name)?.source_dataset, name === 'yc unknown' ? 'yc_directory' : name);
    writeEntity(db, 'Q6', closed('kaggle_crunchbase'), counts, '2026-01-01T00:00:00Z', silent);
    const collision = db.prepare("SELECT c.* FROM companies c JOIN external_ids e ON c.id=e.company_id WHERE e.native_id='Q6'").get()!;
    assert.equal(collision.founded_year, null);
    assert.match(String(collision.id), /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    const before = snapshot(db);
    const rerun = newCounts();
    names.forEach((name, i) => writeEntity(db, ids[i], closed(name), rerun, '2026-02-01T00:00:00Z', silent));
    writeEntity(db, 'Q6', closed('kaggle_crunchbase'), rerun, '2026-02-01T00:00:00Z', silent);
    assert.equal(snapshot(db), before);
    assert.equal(rerun.created, 0); assert.equal(rerun.updated, 0); assert.equal(rerun.matchedByQid, 6);
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
    assert.equal(rank('sec_edgar_public') > rank('wikidata'), true);
    assert.equal(canWriteStatus('yc_directory', 'sec_edgar_public'), false);
  } finally { db.close(); }
});

test('refresh only owned fields; reject uniqueness and year conflicts; retain another source name and scale', () => {
  const db = database();
  try {
    const counts = newCounts();
    const facts = mapEntity([entity('Q1', 'Alpha', { country: 'USA', industry: uri('Q2'), industryName: 'Software' })], counts)!;
    writeEntity(db, 'Q1', facts, counts, '2026-01-01T00:00:00Z', silent);
    writeEntity(db, 'Q1', { ...facts, industry: 'Hardware', country: null }, counts, '2026-02-01T00:00:00Z', silent);
    let row = db.prepare("SELECT * FROM companies WHERE name='Alpha'").get()!;
    assert.equal(row.industry, 'Hardware'); assert.equal(row.country, null);
    const id = row.id;
    seed(db, 'Beta', 'kaggle_crunchbase');
    writeEntity(db, 'Q1', { ...facts, name: 'Beta', name_normalized: 'beta' }, counts, '2026-03-01T00:00:00Z', silent);
    assert.equal(db.prepare('SELECT name FROM companies WHERE id=?').get(id)?.name, 'Alpha');
    assert.equal(counts.skips.name_year_update_collision, 1);
    seed(db, 'Protected', 'kaggle_crunchbase', 'unknown', 2000);
    db.prepare("UPDATE companies SET industry='Owned', company_scale='startup', dissolved_year=2010 WHERE id='Protected'").run();
    writeEntity(db, 'Q2', { ...facts, name: 'Protected', name_normalized: 'protected' }, counts, '2026-01-01T00:00:00Z', silent);
    writeEntity(db, 'Q2', { ...facts, name: 'Renamed', name_normalized: 'renamed', founded_year: 2020, dissolved_year: 2015, company_scale: 'public' }, counts, '2026-02-01T00:00:00Z', silent);
    row = db.prepare("SELECT * FROM companies WHERE id='Protected'").get()!;
    assert.equal(row.name, 'Protected'); assert.equal(row.industry, 'Owned'); assert.equal(row.company_scale, 'startup'); assert.equal(row.status, 'closed');
    db.prepare("UPDATE companies SET founded_year=NULL WHERE id='Protected'").run();
    writeEntity(db, 'Q2', { ...facts, founded_year: 2020, dissolved_year: null }, counts, '2026-03-01T00:00:00Z', silent);
    assert.equal(db.prepare("SELECT founded_year FROM companies WHERE id='Protected'").get()?.founded_year, null);
    assert.equal(counts.skips.existing_year_conflict, 1);
  } finally { db.close(); }
});

test('429 Retry-After seconds and date, bounded 5xx/timeouts, permanent errors and UA validation', async () => {
  const counts = newCounts(); const waits: number[] = []; let attempts = 0;
  const query = queryClient('Importer/1 (https://example.org/contact)', counts, async (_url, init) => {
    assert.equal((init?.headers as Record<string, string>)['User-Agent'], 'Importer/1 (https://example.org/contact)');
    attempts++;
    if (attempts === 1) return new Response('', { status: 429, headers: { 'Retry-After': '3' } });
    if (attempts === 2) return new Response('', { status: 503 });
    if (attempts === 3) throw new DOMException('timed out', 'TimeoutError');
    return response([]);
  }, async ms => { waits.push(ms); });
  await query('SELECT * WHERE {}');
  assert.deepEqual(waits, [3000, 2000, 4000]); assert.equal(counts.queriesRetried, 3);
  assert.equal(retryAfter('Thu, 01 Jan 2026 00:00:10 GMT', Date.parse('2026-01-01T00:00:00Z')), 10000);
  assert.throws(() => queryClient('', counts), /required/);
  let permanentAttempts = 0;
  await assert.rejects(queryClient('Test', counts, async () => { permanentAttempts++; return new Response('', { status: 400 }); }, async () => {})('bad'), /HTTP 400/);
  assert.equal(permanentAttempts, 1);
  let failures = 0;
  await assert.rejects(queryClient('Test', counts, async () => { failures++; return new Response('', { status: 504 }); }, async () => {})('timeout'), /HTTP 504/);
  assert.equal(failures, 4);
});

test('one-shot orchestration creates missing DB, partitions pages, excludes classes and deduplicates QIDs', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wikidata-'));
  const dbPath = join(dir, 'outcomes.db');
  const calls: string[] = []; let active = 0;
  const request: typeof fetch = async (_url, init) => {
    assert.equal(++active, 1);
    const query = new URLSearchParams(String(init?.body)).get('query')!; calls.push(query);
    let rows: unknown[];
    if (query.includes('?k wdt:P279* wd:Q4830453')) rows = ['Q4830453', 'Q6881511', 'Q27686', 'Q999'].map(k => binding({ k: uri(k) }));
    else if (query.includes('?k wdt:P279* ?root')) rows = ['Q27686', 'Q999'].map(k => binding({ k: uri(k) }));
    else if (query.includes('SELECT DISTINCT ?c')) {
      assert.doesNotMatch(query, /wd:Q27686|wd:Q999/);
      rows = query.includes('FILTER(STR(?c)') ? [] : ['Q1', 'Q2', 'Q3', 'Q4'].map(c => binding({ c: uri(c) }));
    } else {
      assert.match(query, /wikibase:BestRank/); assert.match(query, /pq:P585/);
      rows = [entity('Q1', 'Good', { country: 'USA' }), entity('Q1', 'Good', { inception: '1999-01-01T00:00:00Z' }),
        entity('Q2', 'Decade', { precision: '8' }), entity('Q3', '', {}), entity('Q4', 'Multi type hotel', { excluded: 'true' })];
    }
    active--; return response(rows);
  };
  try {
    const opts = { userAgent: 'Test/contact', dbPath, request, log: silent, pageSize: 4, classBatchSize: 1, now: '2026-01-01T00:00:00Z' };
    const first = await main(opts);
    assert.equal(first.classesScanned, 2); assert.equal(first.classesExcluded, 2);
    assert.equal(first.entitiesFetched, 8); assert.equal(first.uniqueQids, 4); assert.equal(first.created, 1);
    assert.equal(first.skips.missing_english_label, 1); assert.equal(first.skips.imprecise_or_missing_inception, 1); assert.equal(first.skips.excluded_entity, 1);
    assert.equal(calls.filter(q => q.includes('SELECT ?c ?name')).length, 1);
    const bytesBefore = readFileSync(dbPath);
    const second = await main({ ...opts, now: '2026-02-01T00:00:00Z' });
    assert.equal(second.created, 0); assert.equal(second.updated, 0);
    assert.deepEqual(readFileSync(dbPath), bytesBefore);
    const db = new DatabaseSync(dbPath); assert.equal(db.prepare('SELECT founded_year FROM companies').get()?.founded_year, 1999); db.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('exhausted detail batches split; terminal failures are logged and reject the run', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wikidata-failure-')); const logs: string[] = []; let failedAttempts = 0;
  try {
    await assert.rejects(main({ userAgent: 'Test', dbPath: join(dir, 'outcomes.db'), sleep: async () => {}, log: s => logs.push(s), request: async (_url, init) => {
      const query = new URLSearchParams(String(init?.body)).get('query')!;
      if (query.includes('?k wdt:P279* wd:Q4830453')) return response([binding({ k: uri('Q4830453') })]);
      if (query.includes('?k wdt:P279* ?root')) return response([]);
      if (query.includes('SELECT DISTINCT ?c')) return response(['Q1', 'Q2'].map(c => binding({ c: uri(c) })));
      if (query.includes('VALUES ?c { wd:Q1 }')) return response([entity('Q1', 'Survives')]);
      failedAttempts++; return new Response('', { status: 503 });
    } }), /unresolved Wikidata fetches/);
    assert.equal(failedAttempts, 8);
    assert.ok(logs.some(s => s.includes('Failed batch classes=Q4830453 entities=Q2')));
    const db = new DatabaseSync(join(dir, 'outcomes.db')); assert.equal(db.prepare('SELECT COUNT(*) AS n FROM companies').get()?.n, 1); db.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('CLI fails fast without UA; query shape uses direct instance pages and independent detail branches', () => {
  const env = { ...process.env }; delete env.WIKIDATA_USER_AGENT;
  const result = spawnSync(process.execPath, [new URL('./ingest_wikidata.ts', import.meta.url).pathname], { env, encoding: 'utf8' });
  assert.equal(result.status, 1); assert.match(result.stderr, /WIKIDATA_USER_AGENT is required/);
  assert.match(discoveryQuery(['Q1'], 'Q2', 25), /wdt:P31 \?k/);
  assert.doesNotMatch(discoveryQuery(['Q1']), /P279/);
  assert.match(detailQuery(['Q1']), /UNION/);
  assert.throws(() => discoveryQuery(['Q1 malicious']), /Invalid entity/);
});

test('discovery failures split class batches and shrink single-class pages without polling', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wikidata-split-')); const attempts: string[] = [];
  try {
    const counts = await main({ userAgent: 'Test', dbPath: join(dir, 'outcomes.db'), classBatchSize: 2, pageSize: 2,
      sleep: async () => {}, log: silent, request: async (_url, init) => {
        const query = new URLSearchParams(String(init?.body)).get('query')!;
        if (query.includes('?k wdt:P279* wd:Q4830453')) return response(['Q4830453', 'Q6881511'].map(k => binding({ k: uri(k) })));
        if (query.includes('?k wdt:P279* ?root')) return response([]);
        attempts.push(query);
        if (query.includes('wd:Q4830453 wd:Q6881511') || (query.includes('wd:Q4830453') && query.includes('LIMIT 2'))) return new Response('', { status: 504 });
        return response([]);
      } });
    assert.equal(counts.failedBatches, 0); assert.equal(counts.queriesRetried, 6);
    assert.ok(attempts.some(q => q.includes('LIMIT 1')));
    assert.equal(counts.created, 0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('entity transaction rolls back company, mapping and provenance if an external-ID write fails', () => {
  const db = database();
  try {
    db.exec("CREATE TRIGGER fail_mapping BEFORE INSERT ON external_ids BEGIN SELECT RAISE(ABORT, 'forced failure'); END;");
    const counts = newCounts(); const facts = mapEntity([entity('Q1', 'Atomic')], counts)!;
    assert.throws(() => writeEntity(db, 'Q1', facts, counts, '2026-01-01T00:00:00Z', silent), /forced failure/);
    assert.equal(counts.created, 0);
    for (const table of ['companies', 'external_ids', 'provenance']) assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get()?.n, 0);
  } finally { db.close(); }
});

test('targeted QIDs classify missing, somevalue, and precise inception without a class scan', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wikidata-qids-'));
  const queries: string[] = [];
  try {
    const counts = await main({ userAgent: 'Test', dbPath: join(dir, 'outcomes.db'), qids: ['Q1', 'Q2', 'Q3'], sleep: async () => {}, log: silent,
      request: async (url, init) => {
        const text = String(url);
        if (text.includes('wbgetentities')) {
          const id = new URL(text).searchParams.get('ids')!;
          const entities: Record<string, unknown> = {
            Q1: { id: 'Q1', missing: '' },
            Q2: { id: 'Q2', labels: { en: { value: 'Somevalue Co' } }, claims: { P571: [{ rank: 'normal', mainsnak: { snaktype: 'somevalue' } }] } },
            Q3: { id: 'Q3', labels: { en: { value: 'Recovered, Inc.' } }, claims: { P571: [{ rank: 'normal', mainsnak: { snaktype: 'value', datavalue: { value: { time: '+2019-00-00T00:00:00Z', precision: 9 } } } }] } },
          };
          return Response.json({ entities: { [id]: entities[id] } });
        }
        queries.push(new URLSearchParams(String(init?.body)).get('query') ?? '');
        return response([binding({ excluded: 'false' })]);
      } });
    assert.equal(queries.some(query => query.includes('P279* wd:Q4830453')), false);
    assert.equal(counts.dispositions.unavailable, 1);
    assert.equal(counts.dispositions.nonApplicable, 1);
    assert.equal(counts.dispositions.recovered, 1);
    assert.equal(counts.failedBatches, 0); assert.equal(counts.created, 1);
    const db = new DatabaseSync(join(dir, 'outcomes.db'));
    const row = db.prepare('SELECT name, founded_year FROM companies').get() as { name: string; founded_year: number };
    assert.equal(row.name, 'Recovered, Inc.'); assert.equal(row.founded_year, 2019);
    db.close();
    assert.equal(dispositionFromEntity('Q9', { id: 'Q9', redirects: { to: 'Q8' } }).disposition, 'redirect');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('an unresolved entity lookup is not reported as a successful gap', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wikidata-unresolved-'));
  try {
    await assert.rejects(main({ userAgent: 'Test', dbPath: join(dir, 'outcomes.db'), qids: ['Q1'], sleep: async () => {}, log: silent,
      request: async () => new Response('', { status: 503 }) }), /unresolved Wikidata fetches/);
    const db = new DatabaseSync(join(dir, 'outcomes.db'));
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM companies').get()?.n, 0); db.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('CLI through a symlinked directory runs instead of exiting silently', () => {
  const pipeline = fileURLToPath(new URL('../', import.meta.url));
  const root = mkdtempSync(join(tmpdir(), 'wikidata-link-'));
  const alias = join(root, 'linked');
  symlinkSync(pipeline, alias, 'dir');
  const env = { ...process.env };
  delete env.WIKIDATA_USER_AGENT;
  delete env.SEC_USER_AGENT;
  try {
    // Explicit directory alias reproduces macOS /tmp -> /private/tmp on Linux too.
    for (const directory of [alias, pipeline]) {
      const cli = spawnSync(process.execPath, [join(directory, 'scripts/ingest_wikidata.ts')], { cwd: root, env, encoding: 'utf8' });
      assert.equal(cli.status, 1, cli.stderr);
      assert.match(cli.stderr, /Wikidata ingestion failed: WIKIDATA_USER_AGENT is required/);
      assert.equal(cli.stdout.trim(), '', cli.stdout);
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});
