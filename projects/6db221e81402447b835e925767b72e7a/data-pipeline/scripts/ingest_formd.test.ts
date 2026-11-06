import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { normalizeName } from './lib/normalize.ts';
import { ingestDirectory } from './ingest_yc.ts';
import { migrate } from './lib/migrate.ts';
import { collectLatest, discoverQuarters, filingDate, ingest, newStats, normalizeAddressState, normalizeJurisdiction, readFilings, readZip, requireUserAgent, secClient, SOURCE, type Filing } from './ingest_formd.ts';

function database() {
  const db = new DatabaseSync(':memory:');
  db.exec(readFileSync(new URL('../schema.sql', import.meta.url), 'utf8'));
  return db;
}
function filing(overrides: Partial<Filing> = {}): Filing {
  return { accession: '0000000001-15-000001', fileNumber: '021-1', date: '2015-01-01', cik: '1', name: 'Acme Inc.', foundedYear: 2014, amount: 10, jurisdiction: 'DELAWARE', addressState: 'CA', ...overrides };
}
function snapshot(db: DatabaseSync) {
  return ['companies', 'external_ids', 'provenance'].map(table => db.prepare(`SELECT * FROM ${table} ORDER BY 1, 2`).all());
}
test('shared normalization strips repeated legal suffixes and preserves Unicode', () => {
  for (const name of [' ACME, Inc. ', 'Acme LLC', 'Acme L.L.C.', 'Acme L.P.', 'Acme Corp., Ltd.', 'Acme Incorporated']) assert.equal(normalizeName(name), 'acme');
  assert.equal(normalizeName('München & Sons, PLC'), 'münchen sons');
  assert.equal(normalizeName('Co Labs'), 'co labs');
});
test('strict SEC dates and descriptive required User-Agent', () => {
  assert.equal(filingDate('01-JAN-15'), '2015-01-01');
  assert.equal(filingDate('31-FEB-15'), null);
  assert.equal(filingDate('2015-01-01'), '2015-01-01');
  assert.equal(filingDate('2015-03-31 17:28:10'), '2015-03-31T17:28:10');
  assert.equal(filingDate('2015-03-31 25:28:10'), null);
  for (const value of ['', 'bot', 'test@example.com', 'Organization contact@example.com\n']) assert.throws(() => requireUserAgent(value));
  assert.equal(requireUserAgent('Organization contact@example.com'), 'Organization contact@example.com');
});
test('discovery uses labels and actual SEC links, ignores older and foreign links, rejects gaps', () => {
  const links = discoverQuarters(`<a href="/files/new-path/a.zip">2015 Q1</a><a href='/files/b.zip'><span>2015 Q2</span></a><a href='/2014.zip'>2014 Q4</a><a href='https://evil.example/a.zip'>2015 Q3</a>`);
  assert.deepEqual(links.map(link => link.quarter), ['2015q1', '2015q2']);
  assert.equal(links[0].url, 'https://www.sec.gov/files/new-path/a.zip');
  assert.throws(() => discoverQuarters('<a href="/b.zip">2015 Q2</a>'), /Missing SEC quarter/);
  assert.throws(() => readZip(Buffer.from('not a zip')), /Invalid/);
});
test('request header, one-shot throttle and bounded failure retries', async () => {
  let time = 0;
  const calls: number[] = [];
  const sleeps: number[] = [];
  let failures = 2;
  const fakeFetch = (async (_url, options) => {
    calls.push(time);
    assert.equal((options!.headers as Record<string, string>)['User-Agent'], 'Organization contact@example.com');
    return new Response('payload', { status: failures-- > 0 ? 429 : 200 });
  }) as typeof fetch;
  const client = secClient('Organization contact@example.com', fakeFetch, async ms => { sleeps.push(ms); time += ms; }, () => time);
  assert.equal((await client('https://www.sec.gov/one')).toString(), 'payload');
  await client('https://www.sec.gov/two');
  assert.deepEqual(sleeps, [1000, 2000, 250]);
  assert.ok(calls.every((value, index) => index === 0 || value - calls[index - 1] >= 250));
  let attempts = 0;
  const failing = secClient('Organization contact@example.com', (async () => { attempts++; return new Response('', { status: 503 }); }) as typeof fetch, async () => {}, () => 10000);
  await assert.rejects(failing('https://www.sec.gov/one'), /503/);
  assert.equal(attempts, 4);
  await assert.rejects(client('https://other.example/test'), /Unexpected SEC URL/);
});
function tables(rows: { date?: string; live?: string; primary?: string; industry?: string; name?: string; amount?: string; fileNumber?: string; address?: string; jurisdiction?: string }[]) {
  return {
    FORMDSUBMISSION: 'ACCESSIONNUMBER\tFILE_NUM\tFILING_DATE\tSUBMISSIONTYPE\tTESTORLIVE\n' + rows.map((r, i) => `${i}\t${r.fileNumber ?? `021-${i}`}\t${r.date ?? '01-JAN-15'}\tD\t${r.live ?? 'LIVE'}`).join('\n'),
    ISSUERS: 'ACCESSIONNUMBER\tIS_PRIMARYISSUER_FLAG\tCIK\tENTITYNAME\tSTATEORCOUNTRY\tJURISDICTIONOFINC\tYEAROFINC_VALUE_ENTERED\n' + rows.map((r, i) => `${i}\t${r.primary ?? 'YES'}\t0000000001\t${r.name ?? 'Acme Inc.'}\t${r.address ?? 'CA'}\t${r.jurisdiction ?? 'DELAWARE'}\t2014`).join('\n'),
    OFFERING: 'ACCESSIONNUMBER\tINDUSTRYGROUPTYPE\tTOTALAMOUNTSOLD\n' + rows.map((r, i) => `${i}\t${r.industry ?? 'Technology'}\t${r.amount ?? '10'}`).join('\n'),
  };
}
test('TSV joins and all scope exclusions, missing amounts, malformed headers', () => {
  const stats = newStats();
  const result = readFilings(tables([{}, { date: '31-DEC-14' }, { live: 'TEST' }, { primary: 'NO' },
    ...['Pooled Investment Fund', 'REITS and Finance', 'Commercial', 'Residential', 'Other Real Estate'].map(industry => ({ industry })),
    { amount: 'Indefinite' }, { name: '' }, { fileNumber: '' }, { date: '31-FEB-15' }]), stats);
  assert.equal(stats.filingsRead, 13); assert.equal(stats.filingsInScope, 2);
  assert.equal(Object.values(stats.skipped).reduce((sum, count) => sum + count, 0), 11);
  assert.equal(result[0].cik, '1'); assert.equal(result[0].jurisdiction, 'DELAWARE'); assert.equal(result[0].addressState, 'CA'); assert.equal(result[1].amount, null);
  assert.equal(normalizeJurisdiction('  Delaware '), 'DELAWARE'); assert.equal(normalizeJurisdiction(''), null);
  assert.equal(normalizeAddressState('xx'), null); assert.equal(normalizeAddressState(' ny '), 'NY');
  assert.throws(() => readFilings({ ...tables([{}]), OFFERING: 'WRONG\nvalue' }, newStats()), /Missing SEC column/);
});
test('amendments across quarters replace running totals, stable rows and provenance on rerun', () => {
  const db = database();
  try {
    const latest = new Map<string, Filing>();
    collectLatest(latest, [filing(), filing({ fileNumber: '021-2', amount: 20 })]);
    collectLatest(latest, [filing({ accession: '0000000001-16-000001', date: '2016-01-01', amount: 30 })]);
    const stats = newStats(); ingest(db, latest, stats, '2026-01-01T00:00:00.000Z');
    assert.equal(stats.companiesCreated, 1);
    const row = db.prepare('SELECT * FROM companies').get()!;
    assert.equal(row.total_funding_usd, 50); assert.equal(row.last_funding_year, 2016);
    assert.equal(row.status, 'unknown'); assert.equal(row.company_scale, 'startup'); assert.equal(row.status_source, null);
    assert.match(row.id as string, /^[0-9a-f-]{14}4[0-9a-f-]{3}-[89ab]/u);
    const before = snapshot(db); const rerun = newStats();
    ingest(db, latest, rerun, '2026-02-01T00:00:00.000Z');
    assert.deepEqual(snapshot(db), before); assert.equal(rerun.matchedById, 1); assert.equal(rerun.companiesUpdated, 0);
    collectLatest(latest, [filing({ accession: '0000000001-17-000001', date: '2017-01-01', amount: 5 })]);
    ingest(db, latest, newStats());
    assert.equal(db.prepare('SELECT total_funding_usd FROM companies').get()!.total_funding_usd, 25);
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
  } finally { db.close(); }
});
test('external-id priority, exact year match, missing years, and protected per-field source values', () => {
  const db = database();
  try {
    db.prepare(`INSERT INTO companies(id,name,name_normalized,founded_year,total_funding_usd,last_funding_year,status,status_source,status_checked_at,company_scale,source_dataset,industry,country,incorporation_jurisdiction,business_address_state)
      VALUES ('existing','Acme','acme',2014,99,2020,'operating','yc_directory','2026-01-01','public','kaggle','Software','US','DELAWARE','CA')`).run();
    for (const field of ['total_funding_usd', 'last_funding_year']) db.prepare('INSERT INTO provenance VALUES (?, ?, ?, ?)').run('existing', field, 'kaggle', '2026-01-01');
    const before = db.prepare('SELECT * FROM companies').get();
    const latest = new Map<string, Filing>(); collectLatest(latest, [filing()]);
    const stats = newStats(); ingest(db, latest, stats);
    assert.equal(stats.matchedByName, 1); assert.deepEqual(db.prepare('SELECT * FROM companies').get(), before);
    collectLatest(latest, [filing({ date: '2017-01-01', name: 'Renamed LLC', foundedYear: 2016 })]);
    const rerun = newStats(); ingest(db, latest, rerun);
    assert.equal(rerun.matchedById, 1); assert.deepEqual(db.prepare('SELECT * FROM companies').get(), before);
    const missing = new Map<string, Filing>();
    collectLatest(missing, [filing({ cik: '2', fileNumber: '021-2', foundedYear: null, jurisdiction: null }), filing({ cik: '3', fileNumber: '021-3', foundedYear: null, jurisdiction: 'NEW YORK' })]);
    ingest(db, missing, newStats()); assert.equal(db.prepare('SELECT count(*) AS n FROM companies').get()!.n, 3);
    const stable = snapshot(db); ingest(db, missing, newStats()); assert.deepEqual(snapshot(db), stable);
  } finally { db.close(); }
});
test('multiple CIKs matching the same canonical company are aggregated together', () => {
  const db = database();
  try {
    const latest = new Map<string, Filing>();
    collectLatest(latest, [filing(), filing({ cik: '2', fileNumber: '021-2', name: 'Acme LLC', amount: 30 })]);
    const stats = newStats(); ingest(db, latest, stats);
    assert.equal(stats.companiesCreated, 1); assert.equal(stats.matchedByName, 1);
    assert.equal(db.prepare('SELECT total_funding_usd FROM companies').get()!.total_funding_usd, 40);
    assert.equal(db.prepare('SELECT count(*) AS n FROM external_ids').get()!.n, 2);
    assert.equal(db.prepare('SELECT source_dataset FROM provenance WHERE field=?').get('total_funding_usd')!.source_dataset, SOURCE);
  } finally { db.close(); }
});
test('null fields are filled independently, unknown scale promoted, nonnumeric latest does not fall back', () => {
  const db = database();
  try {
    db.exec("INSERT INTO companies(id,name,name_normalized,founded_year,last_funding_year,source_dataset,incorporation_jurisdiction,business_address_state) VALUES ('existing','Acme','acme',2014,2020,'kaggle','DELAWARE','CA')");
    const latest = new Map<string, Filing>(); collectLatest(latest, [filing()]);
    ingest(db, latest, newStats());
    const row = db.prepare('SELECT * FROM companies').get()!;
    assert.equal(row.total_funding_usd, 10); assert.equal(row.last_funding_year, 2020); assert.equal(row.company_scale, 'startup');
    collectLatest(latest, [filing({ date: '2016-01-01', amount: null })]);
    ingest(db, latest, newStats()); assert.equal(db.prepare('SELECT total_funding_usd FROM companies').get()!.total_funding_usd, null);
  } finally { db.close(); }
});
test('transaction rolls back companies and mappings if any write fails', () => {
  const db = database();
  try {
    db.exec("CREATE TRIGGER fail_mapping BEFORE INSERT ON external_ids BEGIN SELECT RAISE(ABORT, 'test failure'); END;");
    const latest = new Map<string, Filing>(); collectLatest(latest, [filing()]);
    assert.throws(() => ingest(db, latest, newStats()), /test failure/);
    assert.equal(db.prepare('SELECT count(*) AS n FROM companies').get()!.n, 0);
    assert.equal(db.prepare('SELECT count(*) AS n FROM provenance').get()!.n, 0);
    assert.equal(db.prepare('PRAGMA foreign_keys').get()!.foreign_keys, 1);
  } finally { db.close(); }
});

test('ZIP reader accepts real deflated UTF-8 members and rejects corruption', () => {
  // Fixture produced independently with Python zipfile, not the reader implementation.
  const bytes = Buffer.from('UEsDBBQAAAAIAC+oTF2l6KSdHwAAAB0AAAATAAAARk9STURTVUJNSVNTSU9OLnRzdvNwdXRxDeIMDXGz4OUqS8wpTeX0PbwnLzkjNY+XCwBQSwMEFAAAAAgAL6hMXaXopJ0fAAAAHQAAAAsAAABJU1NVRVJTLnRzdvNwdXRxDeIMDXGz4OUqS8wpTeX0PbwnLzkjNY+XCwBQSwMEFAAAAAgAL6hMXaXopJ0fAAAAHQAAAAwAAABPRkZFUklORy50c3bzcHV0cQ3iDA1xs+DlKkvMKU3l9D28Jy85IzWPlwsAUEsBAhQDFAAAAAgAL6hMXaXopJ0fAAAAHQAAABMAAAAAAAAAAAAAAIABAAAAAEZPUk1EU1VCTUlTU0lPTi50c3ZQSwECFAMUAAAACAAvqExdpeiknR8AAAAdAAAACwAAAAAAAAAAAAAAgAFQAAAASVNTVUVSUy50c3ZQSwECFAMUAAAACAAvqExdpeiknR8AAAAdAAAADAAAAAAAAAAAAAAAgAGYAAAAT0ZGRVJJTkcudHN2UEsFBgAAAAADAAMAtAAAAOEAAAAAAA==', 'base64');
  const tables = readZip(bytes);
  assert.equal(tables.ISSUERS, 'HEADER\tUTF8\r\nvalue\tMünchen\r\n');
  assert.equal(Object.keys(tables).length, 3);
  const corrupt = Buffer.from(bytes); corrupt[50] ^= 1;
  assert.throws(() => readZip(corrupt));
});

test('same-day amendment selection uses filing time before accession tie-break', () => {
  const latest = new Map<string, Filing>();
  collectLatest(latest, [filing({ date: '2015-03-31T17:00:00', accession: '9999999999-15-000002', amount: 10 }),
    filing({ date: '2015-03-31T18:00:00', accession: '0000000001-15-000001', amount: 20 })]);
  assert.equal(latest.get('021-1')!.amount, 20);
});
test('redirects retain SEC header and throttle each hop; foreign redirects fail immediately', async () => {
  let time = 0; let calls = 0;
  const client = secClient('Organization contact@example.com', (async (_url, options) => {
    assert.equal((options!.headers as Record<string, string>)['User-Agent'], 'Organization contact@example.com');
    calls++;
    return calls === 1 ? new Response(null, { status: 301, headers: { location: '/new' } }) : new Response('ok');
  }) as typeof fetch, async ms => { time += ms; }, () => time);
  assert.equal((await client('https://www.sec.gov/old')).toString(), 'ok');
  assert.equal(calls, 2); assert.equal(time, 250);
  const foreign = secClient('Organization contact@example.com', (async () => new Response(null, { status: 302, headers: { location: 'https://other.example/' } })) as typeof fetch);
  await assert.rejects(foreign('https://www.sec.gov/old'), /leaves www.sec.gov/);
});

test('name plus year is not a merge; name plus the same known state is, and YC status stays', () => {
  const blockedDb = database();
  try {
    ingestDirectory(blockedDb, [{ id: 1, name: 'A & B Company', batch: 'Winter 2014', status: 'Active', industry: 'B2B' }], '2026-01-01T00:00:00.000Z', () => {});
    const yc = blockedDb.prepare('SELECT * FROM companies').get()!;
    const blocked = new Map<string, Filing>();
    collectLatest(blocked, [filing({ name: 'A & B L.P.', foundedYear: 2014, cik: '9', fileNumber: '021-9' })]);
    const blockedStats = newStats(); ingest(blockedDb, blocked, blockedStats);
    assert.equal(blockedStats.matchedByName, 0); assert.equal(blockedStats.companiesCreated, 1); assert.equal(blockedStats.ambiguous, 1);
    assert.equal(blockedDb.prepare('SELECT status_source FROM companies WHERE id=?').get(yc.id)!.status_source, 'yc_directory');
    assert.equal(blockedDb.prepare('SELECT founded_year FROM companies WHERE source_dataset=?').get(SOURCE)!.founded_year, null);
    const reasons = blockedDb.prepare('SELECT reason FROM identity_reviews ORDER BY reason').all().map(row => row.reason);
    assert.deepEqual(reasons, ['jurisdiction_unknown', 'name_year_occupied']);
  } finally { blockedDb.close(); }
  const db = database();
  try {
    ingestDirectory(db, [{ id: 1, name: 'A & B Company', batch: 'Winter 2014', status: 'Active', industry: 'B2B' }], '2026-01-01T00:00:00.000Z', () => {});
    const yc = db.prepare('SELECT * FROM companies').get()!;
    db.prepare('UPDATE companies SET incorporation_jurisdiction=? WHERE id=?').run('DELAWARE', yc.id);
    const linked = new Map<string, Filing>();
    collectLatest(linked, [filing({ name: 'A & B L.P.', foundedYear: 1999 })]);
    const stats = newStats(); ingest(db, linked, stats);
    const after = db.prepare('SELECT * FROM companies WHERE id=?').get(yc.id)!;
    assert.equal(stats.matchedByName, 1); assert.equal(stats.companiesCreated, 0);
    for (const field of ['id', 'name', 'name_normalized', 'status', 'status_source', 'status_checked_at', 'source_dataset', 'industry']) assert.equal(after[field], yc[field]);
    assert.equal(after.total_funding_usd, 10);
    assert.equal(db.prepare("SELECT source_dataset FROM provenance WHERE company_id=? AND field='status'").get(yc.id)!.source_dataset, 'yc_directory');
  } finally { db.close(); }
});

test('ambiguous name plus state is recorded and not merged; rerun stays idempotent', () => {
  const db = database();
  try {
    db.exec("INSERT INTO companies(id,name,name_normalized,source_dataset,incorporation_jurisdiction) VALUES ('a','Acme','acme','yc_directory','DELAWARE'),('b','Acme','acme','wikidata','DELAWARE')");
    const latest = new Map<string, Filing>();
    collectLatest(latest, [filing()]);
    const stats = newStats(); ingest(db, latest, stats);
    assert.equal(stats.matchedByName, 0); assert.equal(stats.companiesCreated, 1); assert.equal(stats.ambiguous, 1);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM companies').get()!.n, 3);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM identity_reviews').get()!.n, 2);
    const again = newStats(); ingest(db, latest, again);
    assert.equal(again.matchedById, 1); assert.equal(again.companiesCreated, 0);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM companies').get()!.n, 3);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM identity_reviews').get()!.n, 2);
  } finally { db.close(); }
});

test('same jurisdiction matches across different addresses and keeps the stored address', () => {
  const db = database();
  try {
    db.exec("INSERT INTO companies(id,name,name_normalized,source_dataset,incorporation_jurisdiction,business_address_state) VALUES ('existing','Acme','acme','yc_directory','DELAWARE','NY')");
    db.prepare('INSERT INTO provenance VALUES (?, ?, ?, ?)').run('existing', 'business_address_state', 'yc_directory', '2026-01-01');
    const latest = new Map<string, Filing>();
    collectLatest(latest, [filing({ addressState: 'CA' })]);
    const stats = newStats(); ingest(db, latest, stats);
    assert.equal(stats.matchedByName, 1); assert.equal(stats.companiesCreated, 0);
    assert.equal(db.prepare('SELECT business_address_state FROM companies').get()!.business_address_state, 'NY');
    assert.equal(db.prepare("SELECT detail FROM identity_reviews WHERE reason='address_conflict'").get()!.detail, 'CA');
    assert.equal(db.prepare("SELECT source_dataset FROM provenance WHERE field='business_address_state'").get()!.source_dataset, 'yc_directory');
    const again = newStats(); ingest(db, latest, again);
    assert.equal(again.matchedById, 1); assert.equal(db.prepare('SELECT COUNT(*) AS n FROM companies').get()!.n, 1);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM identity_reviews').get()!.n, 1);
  } finally { db.close(); }
});

test('same address and different incorporation jurisdictions stay separate companies', () => {
  const db = database();
  try {
    db.exec("INSERT INTO companies(id,name,name_normalized,source_dataset,incorporation_jurisdiction,business_address_state) VALUES ('existing','Acme','acme','yc_directory','DELAWARE','CA')");
    const latest = new Map<string, Filing>();
    collectLatest(latest, [filing({ jurisdiction: 'NEVADA', addressState: 'CA' })]);
    const stats = newStats(); ingest(db, latest, stats);
    assert.equal(stats.matchedByName, 0); assert.equal(stats.companiesCreated, 1); assert.equal(stats.ambiguous, 0);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM companies').get()!.n, 2);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM identity_reviews').get()!.n, 0);
  } finally { db.close(); }
});

test('unknown jurisdiction is not a wildcard, and a repeat filing does not add a company', () => {
  const db = database();
  try {
    db.exec("INSERT INTO companies(id,name,name_normalized,source_dataset,incorporation_jurisdiction) VALUES ('existing','Acme','acme','yc_directory','DELAWARE')");
    const latest = new Map<string, Filing>();
    collectLatest(latest, [filing({ jurisdiction: null })]);
    const stats = newStats(); ingest(db, latest, stats);
    assert.equal(stats.matchedByName, 0); assert.equal(stats.companiesCreated, 1); assert.equal(stats.ambiguous, 1);
    assert.equal(db.prepare("SELECT reason FROM identity_reviews").get()!.reason, 'jurisdiction_unknown');
    assert.equal(db.prepare('SELECT incorporation_jurisdiction FROM companies WHERE id=?').get('existing')!.incorporation_jurisdiction, 'DELAWARE');
    const again = newStats(); ingest(db, latest, again);
    assert.equal(again.matchedById, 1); assert.equal(again.companiesCreated, 0);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM companies').get()!.n, 2);
  } finally { db.close(); }
});

test('NULL founded year after a name/year collision does not grow a duplicate on rerun or a second CIK', () => {
  const db = database();
  try {
    db.exec("INSERT INTO companies(id,name,name_normalized,founded_year,source_dataset) VALUES ('yc','Acme','acme',2014,'yc_directory')");
    const latest = new Map<string, Filing>();
    collectLatest(latest, [filing({ foundedYear: 2014, jurisdiction: 'DELAWARE' })]);
    const stats = newStats(); ingest(db, latest, stats);
    assert.equal(stats.companiesCreated, 1);
    assert.equal(db.prepare('SELECT founded_year FROM companies WHERE source_dataset=?').get(SOURCE)!.founded_year, null);
    const rerun = newStats(); ingest(db, latest, rerun);
    assert.equal(rerun.matchedById, 1); assert.equal(rerun.companiesCreated, 0);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM companies').get()!.n, 2);
    const second = new Map<string, Filing>();
    collectLatest(second, [filing({ cik: '2', fileNumber: '021-2', foundedYear: null, jurisdiction: 'DELAWARE' })]);
    const linked = newStats(); ingest(db, second, linked);
    assert.equal(linked.matchedByName, 1); assert.equal(linked.companiesCreated, 0);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM companies').get()!.n, 2);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM external_ids').get()!.n, 2);
  } finally { db.close(); }
});

test('a conflicting incorporation jurisdiction on a CIK match is kept and recorded', () => {
  const db = database();
  try {
    db.exec("INSERT INTO companies(id,name,name_normalized,source_dataset,incorporation_jurisdiction) VALUES ('existing','Acme','acme','yc_directory','DELAWARE')");
    db.exec("INSERT INTO external_ids VALUES ('existing','sec_edgar_formd','1')");
    db.prepare('INSERT INTO provenance VALUES (?, ?, ?, ?)').run('existing', 'incorporation_jurisdiction', 'yc_directory', '2026-01-01');
    const latest = new Map<string, Filing>();
    collectLatest(latest, [filing({ jurisdiction: 'NEVADA' })]);
    ingest(db, latest, newStats());
    assert.equal(db.prepare('SELECT incorporation_jurisdiction FROM companies').get()!.incorporation_jurisdiction, 'DELAWARE');
    assert.equal(db.prepare("SELECT detail FROM identity_reviews WHERE reason='jurisdiction_conflict'").get()!.detail, 'NEVADA');
    const again = newStats(); ingest(db, latest, again);
    assert.equal(again.companiesCreated, 0);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM identity_reviews').get()!.n, 1);
  } finally { db.close(); }
});

test('migration adds state and review storage without changing existing ids', () => {
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE companies (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, name_normalized TEXT NOT NULL, founded_year INTEGER,
    status TEXT NOT NULL DEFAULT 'unknown', company_scale TEXT NOT NULL DEFAULT 'unknown', source_dataset TEXT NOT NULL
  )`);
  db.exec("INSERT INTO companies(id,name,name_normalized,founded_year,source_dataset) VALUES ('keep','Acme','acme',2014,'yc_directory')");
  db.exec(`CREATE TABLE identity_reviews (
    source_dataset TEXT NOT NULL, native_id TEXT NOT NULL, candidate_company_id TEXT NOT NULL,
    reason TEXT NOT NULL, recorded_at TEXT NOT NULL,
    PRIMARY KEY (source_dataset, native_id, candidate_company_id, reason)
  )`);
  migrate(db); migrate(db);
  const row = db.prepare('SELECT id, founded_year, incorporation_jurisdiction, business_address_state FROM companies').get()!;
  assert.equal(row.id, 'keep'); assert.equal(row.founded_year, 2014);
  assert.equal(row.incorporation_jurisdiction, null); assert.equal(row.business_address_state, null);
  assert.equal(db.prepare("SELECT name FROM pragma_table_info('identity_reviews') WHERE name='detail'").get()!.name, 'detail');
  db.close();
});

test('CLI through a symlinked directory runs instead of exiting silently', () => {
  const pipeline = fileURLToPath(new URL('../', import.meta.url));
  const root = mkdtempSync(join(tmpdir(), 'formd-link-'));
  const alias = join(root, 'linked');
  symlinkSync(pipeline, alias, 'dir');
  const env = { ...process.env };
  delete env.SEC_USER_AGENT;
  delete env.WIKIDATA_USER_AGENT;
  try {
    // Explicit directory alias reproduces macOS /tmp -> /private/tmp on Linux too.
    for (const directory of [alias, pipeline]) {
      const cli = spawnSync(process.execPath, [join(directory, 'scripts/ingest_formd.ts')], { cwd: root, env, encoding: 'utf8' });
      assert.equal(cli.status, 1, cli.stderr);
      assert.match(cli.stderr, /Form D import failed: SEC_USER_AGENT is required/);
      assert.equal(cli.stdout.trim(), '', cli.stdout);
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});
