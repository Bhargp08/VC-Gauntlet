import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';
import { createHash } from 'node:crypto';
import { buildCohorts, SNAPSHOT_COLUMNS } from './build_cohorts.ts';

const hash = path => createHash('sha256').update(readFileSync(path)).digest('hex');
const WITHHELD = ['pct_closed', 'pct_operating', 'pct_acquired', 'pct_unknown', 'root_failure_tags', 'final_failure_tags', 'median_funding_to_closure_months'];
test('raw grouping, thin cohorts withhold statistics, macro display and lossless CSV', async () => {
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
    assert.equal(startup.n, 6);
    assert.equal(startup.tagged_n, 2);
    assert.equal(startup.insufficient_data, true);
    assert.equal(Object.hasOwn(startup, 'root_failure_tags'), false);
    assert.equal(Object.hasOwn(startup, 'final_failure_tags'), false);
    assert.equal(Object.hasOwn(startup, 'median_funding_to_closure_months'), false);
    assert.equal(startup.macro_rates.scope, 'aggregate_population');
    const publicCohort = document.cohorts.find(c => c.company_scale === 'public');
    assert.equal(Object.hasOwn(publicCohort,'median_funding_to_closure_months'), false);
    const large = document.cohorts.find(c => c.industry === 'retail');
    assert.equal(large.thin, false);
    assert.equal(Object.hasOwn(large,'macro_rates'), false);
    assert.equal(Object.hasOwn(document.cohorts.find(c => c.industry === ' Software '), 'macro_rates'), false);
    for (const c of document.cohorts) {
      if (c.n < 30) {
        assert.equal(c.insufficient_data, true);
        for (const key of WITHHELD) assert.equal(Object.hasOwn(c, key), false);
      } else {
        assert.equal(c.thin, false);
        assert.equal(Object.hasOwn(c, 'insufficient_data'), false);
        assert.ok(Math.abs(['closed','operating','acquired','unknown'].reduce((n,s) => n+c[`pct_${s}`].value, 0)-100)<1e-9);
      }
    }
    const csv = gunzipSync(readFileSync(join(dir,'out/companies_snapshot.csv.gz'))).toString();
    assert.ok(csv.startsWith(SNAPSHOT_COLUMNS.join(',')+'\r\n'));
    assert.ok(csv.includes('"Comma, ""quote""\r\nnext"'));
    assert.equal(Buffer.byteLength(csv), summary.snapshot_raw_bytes);
    const jsonHash = hash(join(dir,'out/cohorts.json')), gzipHash = hash(join(dir,'out/companies_snapshot.csv.gz'));
    await buildCohorts(path, join(dir,'out'));
    assert.equal(hash(path),before);
    assert.equal(hash(join(dir,'out/cohorts.json')),jsonHash);
    assert.equal(hash(join(dir,'out/companies_snapshot.csv.gz')),gzipHash);
    // Still under the threshold after one deletion, so no median is published.
    const edit = new DatabaseSync(path);
    edit.exec("DELETE FROM companies WHERE id='a5'");
    edit.close();
    await buildCohorts(path,join(dir,'out'));
    const five = JSON.parse(readFileSync(join(dir,'out/cohorts.json'),'utf8')).cohorts.find(c=>c.industry==='software'&&c.company_scale==='startup');
    assert.equal(five.n, 5);
    assert.equal(five.tagged_n, 2);
    assert.equal(five.insufficient_data, true);
    assert.equal(Object.hasOwn(five, 'median_funding_to_closure_months'), false);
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

const MEDIAN = { precision: 'year', calculation: '(dissolved_year - last_funding_year) * 12' };

function cohortFixture(dir) {
  const path = join(dir, 'boundary.db');
  const db = new DatabaseSync(path);
  db.exec(readFileSync(new URL('../schema.sql', import.meta.url), 'utf8'));
  db.exec("INSERT INTO taxonomy VALUES ('a','root','a'),('b','final','b')");
  db.exec("INSERT INTO macro_rates VALUES ('Information',1,80,2020,'BLS')");
  const insert = db.prepare(`INSERT INTO companies (id,name,name_normalized,industry,business_model,company_scale,status,dissolved_year,last_funding_year,source_dataset)
    VALUES (?,?,?,?,?,?,?,?,?,'test')`);
  const add = (id, industry, model, scale, status, fundingYear) => insert.run(id, id, id, industry, model, scale, status, fundingYear == null ? null : 2020, fundingYear);
  // Six closure gaps sort to 60,72,84,96,108,120 months. Even median is 90; the first five (odd) median is 96.
  for (let i = 0; i < 30; i++) {
    const status = i < 15 ? 'closed' : i < 24 ? 'operating' : i < 27 ? 'acquired' : 'unknown';
    add(`p${i}`, 'publishing', 'saas', 'startup', status, i < 6 ? 2010 + i : null);
  }
  for (let i = 0; i < 30; i++) add(`o${i}`, 'publishing-odd', 'saas', 'startup', i < 5 ? 'closed' : 'operating', i < 5 ? 2010 + i : null);
  for (let i = 0; i < 30; i++) add(`s${i}`, 'publishing-short', 'saas', 'startup', i < 4 ? 'closed' : 'operating', i < 4 ? 2010 + i : null);
  for (let i = 0; i < 29; i++) add(`t${i}`, 'software', 'saas', 'startup', i < 6 ? 'closed' : 'operating', i < 6 ? 2010 + i : null);
  add('one', 'solo', null, 'unknown', 'unknown', null);
  for (let i = 0; i < 3; i++) add(`d${i}`, 'Internet dating', null, 'unknown', i === 0 ? 'closed' : 'operating', null);
  db.exec(`INSERT INTO failure_tags (company_id,tag,tag_type) VALUES
    ('p0','a','root'),('p0','a','root'),('p1','a','root'),('p0','b','final'),
    ('t0','a','root'),('t0','b','final'),
    ('d0','a','root'),('d0','b','final')`);
  db.close();
  return path;
}

test('n=29 is insufficient_data and n=30 keeps outcome statistics', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cohort-boundary-'));
  try {
    const path = join(dir, 'out');
    await buildCohorts(cohortFixture(dir), path);
    const cohorts = JSON.parse(readFileSync(join(path, 'cohorts.json'), 'utf8')).cohorts;
    const byIndustry = industry => cohorts.find(cohort => cohort.industry === industry);
    const published = byIndustry('publishing');
    assert.equal(published.n, 30);
    assert.equal(published.thin, false);
    assert.equal(Object.hasOwn(published, 'insufficient_data'), false);
    assert.deepEqual(published, {
      industry: 'publishing', business_model: 'saas', company_scale: 'startup', n: 30, tagged_n: 2, thin: false,
      pct_closed: { value: 50, count: 15, n: 30 },
      pct_operating: { value: 30, count: 9, n: 30 },
      pct_acquired: { value: 10, count: 3, n: 30 },
      pct_unknown: { value: 10, count: 3, n: 30 },
      root_failure_tags: [{ tag: 'a', count: 2, share: 1, tagged_n: 2 }],
      final_failure_tags: [{ tag: 'b', count: 1, share: 0.5, tagged_n: 2 }],
      median_funding_to_closure_months: { value: 90, sample_n: 6, ...MEDIAN },
    });
    const odd = byIndustry('publishing-odd');
    assert.equal(odd.n, 30);
    assert.equal(odd.thin, false);
    assert.equal(Object.hasOwn(odd, 'insufficient_data'), false);
    assert.deepEqual(odd.root_failure_tags, []);
    assert.deepEqual(odd.final_failure_tags, []);
    assert.deepEqual(odd.median_funding_to_closure_months, { value: 96, sample_n: 5, ...MEDIAN });
    assert.equal(odd.pct_closed.count, 5);
    const short = byIndustry('publishing-short');
    assert.equal(short.n, 30);
    assert.equal(short.thin, false);
    assert.equal(Object.hasOwn(short, 'insufficient_data'), false);
    assert.equal(Object.hasOwn(short, 'median_funding_to_closure_months'), false);
    assert.equal(Object.hasOwn(byIndustry('publishing'), 'macro_rates'), false);
    const thin = byIndustry('software');
    assert.equal(thin.n, 29);
    assert.equal(thin.tagged_n, 1);
    assert.equal(thin.insufficient_data, true);
    for (const key of WITHHELD) assert.equal(Object.hasOwn(thin, key), false, `n=29 published ${key}`);
    assert.deepEqual(thin, {
      industry: 'software', business_model: 'saas', company_scale: 'startup', n: 29, tagged_n: 1, thin: true, insufficient_data: true,
      macro_rates: {
        scope: 'aggregate_population', population: 'BLS establishments; not company-level data', industry: 'Information',
        population_n: null, denominator_note: 'Population size is not supplied by the macro_rates table',
        rates: [{ industry: 'Information', firm_age_years: 1, pct_survived: 80, sample_year: 2020, source: 'BLS' }],
      },
    });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('n=1 cohort publishes no outcome percentages', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cohort-one-'));
  try {
    await buildCohorts(cohortFixture(dir), join(dir, 'out'));
    const one = JSON.parse(readFileSync(join(dir, 'out/cohorts.json'), 'utf8')).cohorts.find(cohort => cohort.industry === 'solo');
    assert.equal(one.insufficient_data, true);
    assert.deepEqual(one, {
      industry: 'solo', business_model: 'unknown', company_scale: 'unknown', n: 1, tagged_n: 0, thin: true, insufficient_data: true,
    });
    assert.equal(Object.hasOwn(one, 'macro_rates'), false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('thin cohort with tags keeps tagged_n and publishes no cause shares', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cohort-tagged-thin-'));
  try {
    await buildCohorts(cohortFixture(dir), join(dir, 'out'));
    const dating = JSON.parse(readFileSync(join(dir, 'out/cohorts.json'), 'utf8')).cohorts.find(cohort => cohort.industry === 'Internet dating');
    assert.equal(dating.n, 3);
    assert.equal(dating.tagged_n, 1);
    assert.equal(dating.insufficient_data, true);
    for (const key of WITHHELD) assert.equal(Object.hasOwn(dating, key), false, `tagged thin cohort published ${key}`);
    assert.deepEqual(dating, {
      industry: 'Internet dating', business_model: 'unknown', company_scale: 'unknown', n: 3, tagged_n: 1, thin: true, insufficient_data: true,
    });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('CLI through a symlinked directory runs instead of exiting silently', async () => {
  const pipeline = fileURLToPath(new URL('../', import.meta.url));
  const root = mkdtempSync(join(tmpdir(), 'cohort-link-'));
  const dbPath = join(root, 'fixture.db');
  const db = new DatabaseSync(dbPath);
  db.exec(readFileSync(new URL('../schema.sql', import.meta.url), 'utf8'));
  db.exec("INSERT INTO macro_rates VALUES ('Information',1,80,2020,'BLS')");
  db.prepare(`INSERT INTO companies (id,name,name_normalized,industry,business_model,company_scale,status,source_dataset)
    VALUES (?,?,?,?,?,?,?,?)`).run('solo', 'Solo', 'solo', 'software', null, 'startup', 'unknown', 'test');
  db.close();
  const alias = join(root, 'linked');
  symlinkSync(pipeline, alias, 'dir');
  try {
    // Explicit directory alias reproduces macOS /tmp -> /private/tmp on Linux too.
    for (const directory of [alias, pipeline]) {
      const out = join(root, directory === alias ? 'out-alias' : 'out-real');
      const cli = spawnSync(process.execPath, [join(directory, 'scripts/build_cohorts.ts'), dbPath, out], { cwd: root, encoding: 'utf8' });
      assert.equal(cli.status, 0, cli.stderr);
      assert.ok(cli.stdout.trim(), `CLI must execute through ${directory}`);
      const summary = JSON.parse(cli.stdout.trim());
      assert.equal(summary.n, 1);
      assert.equal(summary.cohorts, 1);
      const cohort = JSON.parse(readFileSync(join(out, 'cohorts.json'), 'utf8')).cohorts[0];
      assert.equal(cohort.insufficient_data, true);
      assert.equal(cohort.n, 1);
      assert.equal(cohort.tagged_n, 0);
      for (const key of WITHHELD) assert.equal(Object.hasOwn(cohort, key), false);
      assert.equal(cohort.macro_rates.scope, 'aggregate_population');
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});
