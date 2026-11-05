import { DatabaseSync } from 'node:sqlite';
import { createWriteStream, mkdirSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { resolve, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createGzip } from 'node:zlib';

export const THIN_COHORT_N = 30;
export const MIN_MEDIAN_N = 5;
// Exact display-only aliases; never change the raw company grouping keys.
export const INDUSTRY_TO_BLS_SECTOR = Object.freeze({
  manufacturing: 'Manufacturing', Manufacturing: 'Manufacturing',
  retail: 'Retail trade', 'retail trade': 'Retail trade',
  construction: 'Construction', Construction: 'Construction',
  information: 'Information', software: 'Information',
  'software industry': 'Information', telecommunications: 'Information',
  transportation: 'Transportation and warehousing',
  'finance and insurance': 'Finance and insurance',
});
export const SNAPSHOT_COLUMNS = ['id', 'name', 'industry', 'business_model',
  'company_scale', 'country', 'founded_year', 'dissolved_year',
  'last_funding_year', 'total_funding_usd', 'status', 'status_source'];
const STATUSES = ['closed', 'operating', 'acquired', 'unknown'];
const dimensions = (row) => [row.industry ?? 'unknown', row.business_model ?? 'unknown', row.company_scale ?? 'unknown'];
const key = (row) => JSON.stringify(dimensions(row));
const csv = (value) => {
  const text = value == null ? '' : String(value);
  return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
};

export async function buildCohorts(dbPath, outDir) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  const cohorts = new Map();
  const snapshotTemp = join(outDir, 'companies_snapshot.csv.gz.tmp');
  const jsonTemp = join(outDir, 'cohorts.json.tmp');
  try {
    db.exec('PRAGMA foreign_keys = ON; BEGIN;');
    const total = db.prepare('SELECT COUNT(*) AS n FROM companies').get().n;
    if (!total) throw new Error('Refusing to export an empty companies table');
    const tagged = db.prepare('SELECT COUNT(DISTINCT company_id) AS n FROM failure_tags').get().n;
    const macro = db.prepare('SELECT * FROM macro_rates ORDER BY industry, sample_year, firm_age_years, source').all();
    mkdirSync(outDir, { recursive: true });
    let snapshotRows = 0, rawBytes = 0;
    function* records() {
      const header = SNAPSHOT_COLUMNS.join(',') + '\r\n';
      rawBytes += Buffer.byteLength(header);
      yield header;
      for (const row of db.prepare(`SELECT ${SNAPSHOT_COLUMNS.join(',')} FROM companies ORDER BY id`).iterate()) {
        const k = key(row);
        if (!cohorts.has(k)) cohorts.set(k, { dimensions: dimensions(row), n: 0, tagged_n: 0,
          statuses: Object.fromEntries(STATUSES.map(s => [s, 0])), root: new Map(), final: new Map(), gaps: [] });
        const c = cohorts.get(k);
        c.n++;
        c.statuses[row.status]++;
        if (row.status === 'closed' && row.dissolved_year != null && row.last_funding_year != null)
          c.gaps.push((row.dissolved_year - row.last_funding_year) * 12);
        const record = SNAPSHOT_COLUMNS.map(column => csv(row[column])).join(',') + '\r\n';
        rawBytes += Buffer.byteLength(record);
        snapshotRows++;
        yield record;
      }
    }
    await pipeline(Readable.from(records()), createGzip({ level: 9 }), createWriteStream(snapshotTemp));
    for (const row of db.prepare(`SELECT c.industry, c.business_model, c.company_scale, COUNT(*) AS n
      FROM companies c WHERE EXISTS (SELECT 1 FROM failure_tags f WHERE f.company_id=c.id)
      GROUP BY COALESCE(c.industry,'unknown'), COALESCE(c.business_model,'unknown'), COALESCE(c.company_scale,'unknown')`).iterate())
      cohorts.get(key(row)).tagged_n += row.n;
    // Multiple evidence rows for one company's tag count as one company occurrence.
    for (const row of db.prepare(`SELECT c.industry, c.business_model, c.company_scale, f.tag_type, f.tag,
      COUNT(DISTINCT c.id) AS n FROM failure_tags f JOIN companies c ON c.id=f.company_id
      GROUP BY COALESCE(c.industry,'unknown'), COALESCE(c.business_model,'unknown'),
        COALESCE(c.company_scale,'unknown'), f.tag_type, f.tag`).iterate())
      cohorts.get(key(row))[row.tag_type].set(row.tag, row.n);
    const compare = (a, b) => a < b ? -1 : a > b ? 1 : 0;
    const output = [...cohorts.entries()].sort(([a], [b]) => compare(a, b)).map(([, c]) => {
      const [industry, business_model, company_scale] = c.dimensions;
      const result = { industry, business_model, company_scale, n: c.n, tagged_n: c.tagged_n, thin: c.n < THIN_COHORT_N };
      // n < 30 is insufficient_data. Keep identity, n, and tagged_n. The labeled macro block below stays separate.
      if (result.thin) result.insufficient_data = true;
      else {
        for (const status of STATUSES) result[`pct_${status}`] = { value: c.statuses[status] / c.n * 100, count: c.statuses[status], n: c.n };
        for (const type of ['root', 'final']) result[`${type}_failure_tags`] = [...c[type]]
          .sort(([a, na], [b, nb]) => nb - na || compare(a, b))
          .map(([tag, count]) => ({ tag, count, share: count / c.tagged_n, tagged_n: c.tagged_n }));
        if (c.gaps.length >= MIN_MEDIAN_N) {
          c.gaps.sort((a, b) => a - b);
          const middle = Math.floor(c.gaps.length / 2);
          result.median_funding_to_closure_months = { value: c.gaps.length % 2 ? c.gaps[middle] : (c.gaps[middle - 1] + c.gaps[middle]) / 2,
            sample_n: c.gaps.length, precision: 'year', calculation: '(dissolved_year - last_funding_year) * 12' };
        }
      }
      const sector = Object.hasOwn(INDUSTRY_TO_BLS_SECTOR, industry) ? INDUSTRY_TO_BLS_SECTOR[industry] : undefined;
      const rates = result.thin && sector ? macro.filter(row => row.industry === sector) : [];
      if (rates.length) result.macro_rates = { scope: 'aggregate_population', population: 'BLS establishments; not company-level data',
        industry: sector, population_n: null, denominator_note: 'Population size is not supplied by the macro_rates table', rates };
      return result;
    });
    if (snapshotRows !== total || output.reduce((sum, c) => sum + c.n, 0) !== total)
      throw new Error('Company count reconciliation failed');
    const document = { metadata: { n: total, tagged_n: tagged, thin_cohort_n: THIN_COHORT_N,
      median_min_sample_n: MIN_MEDIAN_N, grouping: ['industry', 'business_model', 'company_scale'],
      null_group_key: 'unknown', percentage_units: 'percent', tag_share_units: 'fraction',
      tag_frequency: 'distinct companies per tag', industry_to_bls_sector: INDUSTRY_TO_BLS_SECTOR }, cohorts: output };
    writeFileSync(jsonTemp, JSON.stringify(document, null, 2) + '\n');
    db.exec('COMMIT');
    renameSync(snapshotTemp, join(outDir, 'companies_snapshot.csv.gz'));
    renameSync(jsonTemp, join(outDir, 'cohorts.json'));
    return { n: total, tagged_n: tagged, cohorts: output.length, snapshot_rows: snapshotRows, snapshot_raw_bytes: rawBytes };
  } finally {
    db.close();
    rmSync(snapshotTemp, { force: true });
    rmSync(jsonTemp, { force: true });
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  const base = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const args = process.argv.slice(2);
  if (args.length > 2) throw new Error('Usage: node build_cohorts.ts [database-path] [output-directory]');
  console.log(JSON.stringify(await buildCohorts(resolve(args[0] ?? join(base, 'outcomes.db')), resolve(args[1] ?? base))));
}
