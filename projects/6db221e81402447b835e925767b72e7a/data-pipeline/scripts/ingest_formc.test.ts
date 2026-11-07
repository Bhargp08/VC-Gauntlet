import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { discoverFormCQuarters, ingestFormC, newFormCStats, readFormCTables } from './ingest_formc.ts';

function database() {
  const db = new DatabaseSync(':memory:');
  db.exec(readFileSync(new URL('../schema.sql', import.meta.url), 'utf8'));
  return db;
}
function tables(overrides: { type?: string; cik?: string; commission?: string; name?: string; target?: string; maximum?: string } = {}) {
  const type = overrides.type ?? 'C';
  const cik = overrides.cik ?? '0000000001';
  const commission = overrides.commission ?? '0000000099';
  const name = overrides.name ?? 'Shark Co';
  return {
    FORM_C_SUBMISSION: `ACCESSION_NUMBER\tSUBMISSION_TYPE\tFILING_DATE\tCIK\nA-1\t${type}\t20160628\t${cik}\n`,
    FORM_C_ISSUER_INFORMATION: `ACCESSION_NUMBER\tNAMEOFISSUER\tLEGALSTATUSFORM\tJURISDICTIONORGANIZATION\tDATEINCORPORATION\tSTATEORCOUNTRY\tCOMMISSIONCIK\tISCOISSUER\nA-1\t${name}\tCorporation\tDE\t2016-05-11\tNY\t${commission}\tN\n`,
    FORM_C_DISCLOSURE: `ACCESSION_NUMBER\tOFFERINGAMOUNT\tMAXIMUMOFFERINGAMOUNT\nA-1\t${overrides.target ?? '70000'}\t${overrides.maximum ?? '100000'}\n`,
    FORM_C_COISSUER_INFORMATION: 'ACCESSION_NUMBER\tCOISSUERCIK\tNAMEOFCOISSUER\nA-1\t0000000088\tOther Co\n',
    FORM_C_SIGNATURE: 'ACCESSION_NUMBER\tPERSONSIGNATURE\nA-1\t/s/ Person\n',
  };
}

test('quarter discovery keeps published SEC links and rejects gaps', () => {
  const html = '<a href="/files/dera/data/crowdfunding-offerings-data-sets/2016q2_cf.zip">2016 Q2 CF</a><a href="/files/a.zip">2016 Q4 CF</a>';
  assert.throws(() => discoverFormCQuarters(html), /Missing SEC Form C quarter 2016q3/);
  const ok = discoverFormCQuarters('<a href="/files/dera/data/crowdfunding-offerings-data-sets/2016q2_cf.zip">2016 Q2 CF</a><a href="/files/b.zip">2016 Q3 CF</a>');
  assert.deepEqual(ok.map(item => item.quarter), ['2016q2', '2016q3']);
  assert.equal(ok[0].url, 'https://www.sec.gov/files/dera/data/crowdfunding-offerings-data-sets/2016q2_cf.zip');
});

test('CIK join keeps outcome and funding, and C-TR does not close the company', () => {
  const db = database();
  try {
    db.exec("INSERT INTO companies(id,name,name_normalized,status,status_source,source_dataset,total_funding_usd) VALUES ('existing','Shark','shark','operating','yc_directory','yc_directory',99)");
    db.exec("INSERT INTO external_ids VALUES ('existing','sec_edgar_formd','1')");
    const stats = newFormCStats();
    const filings = readFormCTables(tables({ type: 'C-TR' }), stats);
    assert.equal(filings[0].amountTarget, 70000);
    assert.equal(filings[0].amountMaximum, 100000);
    ingestFormC(db, filings, stats, '2026-01-01T00:00:00.000Z');
    const company = db.prepare('SELECT status, status_source, total_funding_usd FROM companies WHERE id=?').get('existing') as { status: string; status_source: string; total_funding_usd: number };
    assert.equal(company.status, 'operating');
    assert.equal(company.status_source, 'yc_directory');
    assert.equal(company.total_funding_usd, 99);
    const event = db.prepare('SELECT amount_target, amount_maximum, amount_raised, reporting_terminated, company_id FROM financing_events').get() as { amount_target: number; amount_maximum: number; amount_raised: number | null; reporting_terminated: number; company_id: string };
    assert.equal(event.amount_target, 70000);
    assert.equal(event.amount_maximum, 100000);
    assert.equal(event.amount_raised, null);
    assert.equal(event.reporting_terminated, 1);
    assert.equal(event.company_id, 'existing');
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM companies').get()!.n, 1);
    const again = newFormCStats();
    ingestFormC(db, filings, again, '2026-02-01T00:00:00.000Z');
    assert.equal(again.unchanged, 1);
    assert.equal(again.companiesCreated, 0);
    assert.equal(db.prepare('SELECT fetched_at FROM financing_events').get()!.fetched_at, '2026-01-01T00:00:00.000Z');
  } finally { db.close(); }
});

test('intermediary and co-issuer CIKs do not become companies', () => {
  const db = database();
  try {
    const stats = newFormCStats();
    const filings = readFormCTables(tables(), stats);
    assert.equal(filings[0].cik, '1');
    ingestFormC(db, filings, stats);
    assert.equal(db.prepare("SELECT native_id FROM external_ids").get()!.native_id, '1');
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM companies').get()!.n, 1);
    assert.equal(db.prepare('SELECT status FROM companies').get()!.status, 'unknown');
    const skipped = newFormCStats();
    assert.equal(readFormCTables(tables({ commission: '0000000001' }), skipped).length, 0);
    assert.equal(skipped.skipped.intermediary_cik, 1);
  } finally { db.close(); }
});

test('two companies sharing a CIK are not merged', () => {
  const db = database();
  try {
    db.exec("INSERT INTO companies(id,name,name_normalized,source_dataset) VALUES ('a','A','a','yc_directory'),('b','B','b','yc_directory')");
    db.exec("INSERT INTO external_ids VALUES ('a','sec_edgar_formd','1'),('b','sec_edgar_public','1')");
    const stats = newFormCStats();
    ingestFormC(db, readFormCTables(tables(), stats), stats);
    assert.equal(stats.ambiguous, 1);
    assert.equal(stats.companiesCreated, 0);
    assert.equal(db.prepare('SELECT company_id FROM financing_events').get()!.company_id, null);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM identity_reviews').get()!.n, 2);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM companies').get()!.n, 2);
  } finally { db.close(); }
});

test('CLI through a symlinked directory fails closed without a user-agent', () => {
  const pipeline = fileURLToPath(new URL('../', import.meta.url));
  const root = mkdtempSync(join(tmpdir(), 'formc-link-'));
  const alias = join(root, 'linked');
  symlinkSync(pipeline, alias, 'dir');
  const env = { ...process.env };
  delete env.SEC_USER_AGENT;
  try {
    const cli = spawnSync(process.execPath, [join(alias, 'scripts/ingest_formc.ts')], { cwd: root, env, encoding: 'utf8' });
    assert.equal(cli.status, 1, cli.stderr);
    assert.match(cli.stderr, /SEC_USER_AGENT is required/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
