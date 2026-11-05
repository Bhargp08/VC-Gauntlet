import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { createHash } from 'node:crypto';
import { buildCohorts, SNAPSHOT_COLUMNS } from './build_cohorts.ts';
import { cleanupCliRun, runCliBothWays } from './cli_symlink_harness.ts';

const hash = path => createHash('sha256').update(readFileSync(path)).digest('hex');
test('raw grouping, denominators, distinct tags, median boundaries, macro display and lossless CSV', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cohorts-'));
  try {
    const path = join(dir, 'test.db');
    const db = new DatabaseSync(path);
    db.exec(readFileSync(new URL('../schema.sql', import.meta.url), 'utf8'));
    db.exec("INSERT INTO taxonomy VALUES ('a','root','a'),('b','final','b')");
    const insert = db.prepare(`INSERT INTO companies (id,name,name_normalized,industry,business_model,company_scale,status,dissolved_year,last_funding_year,source_dataset) VALUES (?,?,?,?,?,?,?,?,?,'test')`);
    for (let i = 0; i < 6; i++) insert.run(`a${i}`, i ? `A${i}` : 'Comma, "quote"\r\nnext', `a${i}`, 'software', null, 'startup', 'closed', 2020, 2010 + i);
    for (let i = 0; i < 4; i++) insert.run(`b${i}`, `B${i}`, `b${i}`, 'software', null, 'public', 'closed', 2020, 2019);
    for (let i = 0; i < 30; i++) insert.run(`c${i}`, `C${i}`, `c${i}`, 'retail', '', 'smb', i ? 'operating' : 'acquired', null, null);
    insert.run('d', 'D', 'd', null, null, 'unknown', 'unknown', null, null);
    insert.run('e', 'E', 'e', ' Software ', null, 'startup', 'unknown', null, null);
    db.exec(`INSERT INTO failure_tags (company_id,tag,tag_type) VALUES ('a0','a','root'),('a0','a','root'),('a1','a','root'),('a0','b','final');
      INSERT INTO macro_rates VALUES ('Information',1,80,2020,'BLS'),('Retail trade',1,70,2020,'BLS');`);
    db.close();
    const before = hash(path);
    const summary = await buildCohorts(path, join(dir, 'out'));
    assert.equal(summary.n, 42);
    const document = JSON.parse(readFileSync(join(dir, 'out/cohorts.json'), 'utf8'));
    assert.equal(document.cohorts.reduce((n,c) => n+c.n, 0), 42);
    const startup = document.cohorts.find(c => c.industry === 'software' && c.company_scale === 'startup');
    assert.equal(startup.business_model, 'unknown');
    assert.equal(startup.tagged_n, 2);
    assert.deepEqual(startup.root_failure_tags, [{tag:'a',count:2,share:1,tagged_n:2}]);
    assert.equal(startup.final_failure_tags[0].share, 0.5);
    assert.deepEqual(startup.median_funding_to_closure_months, {value:90,sample_n:6,precision:'year',calculation:'(dissolved_year - last_funding_year) * 12'});
    assert.equal(startup.macro_rates.scope, 'aggregate_population');
    const publicCohort = document.cohorts.find(c => c.company_scale === 'public');
    assert.equal(Object.hasOwn(publicCohort,'median_funding_to_closure_months'), false);
    const large = document.cohorts.find(c => c.industry === 'retail');
    assert.equal(large.thin, false);
    assert.equal(Object.hasOwn(large,'macro_rates'), false);
    assert.equal(Object.hasOwn(document.cohorts.find(c => c.industry === ' Software '), 'macro_rates'), false);
    for (const c of document.cohorts) assert.ok(Math.abs(['closed','operating','acquired','unknown'].reduce((n,s) => n+c[`pct_${s}`].value, 0)-100)<1e-9);
    const csv = gunzipSync(readFileSync(join(dir,'out/companies_snapshot.csv.gz'))).toString();
    assert.ok(csv.startsWith(SNAPSHOT_COLUMNS.join(',')+'\r\n'));
    assert.ok(csv.includes('"Comma, ""quote""\r\nnext"'));
    assert.equal(Buffer.byteLength(csv), summary.snapshot_raw_bytes);
    const jsonHash = hash(join(dir,'out/cohorts.json')), gzipHash = hash(join(dir,'out/companies_snapshot.csv.gz'));
    await buildCohorts(path, join(dir,'out'));
    assert.equal(hash(path),before);
    assert.equal(hash(join(dir,'out/cohorts.json')),jsonHash);
    assert.equal(hash(join(dir,'out/companies_snapshot.csv.gz')),gzipHash);
    // Exact five-sample boundary and odd median.
    const edit = new DatabaseSync(path);
    edit.exec("DELETE FROM companies WHERE id='a5'");
    edit.close();
    await buildCohorts(path,join(dir,'out'));
    const five = JSON.parse(readFileSync(join(dir,'out/cohorts.json'),'utf8')).cohorts.find(c=>c.industry==='software'&&c.company_scale==='startup');
    assert.equal(five.median_funding_to_closure_months.sample_n,5);
    assert.equal(five.median_funding_to_closure_months.value,96);
  } finally { rmSync(dir,{recursive:true,force:true}); }
});

test('missing and empty databases cannot produce misleading exports', async () => {
  const dir = mkdtempSync(join(tmpdir(),'cohort-empty-'));
  try {
    await assert.rejects(buildCohorts(join(dir,'missing.db'),join(dir,'out')));
    const path = join(dir,'empty.db');
    const db = new DatabaseSync(path);
    db.exec(readFileSync(new URL('../schema.sql',import.meta.url),'utf8')); db.close();
    await assert.rejects(buildCohorts(path,join(dir,'out')), /empty companies/);
  } finally { rmSync(dir,{recursive:true,force:true}); }
});

test('CLI entry guard executes through a symlinked directory', () => {
  const run = runCliBothWays(new URL('./build_cohorts.ts', import.meta.url), ['a', 'b', 'c']);
  try {
    for (const result of [run.linked, run.direct]) {
      assert.equal(result.status, 1, result.stderr);
      assert.match(result.stderr, /Usage: node build_cohorts.ts \[database-path\] \[output-directory\]/);
      assert.equal(result.stdout.trim(), '');
    }
  } finally { cleanupCliRun(run.root); }
});
