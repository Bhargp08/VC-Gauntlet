// Plain Node TypeScript: no transpiler or third-party dependencies required.
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { mkdir, readFile, writeFile, rename, rm } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { DatabaseSync } from 'node:sqlite';

export const SECTORS = ['00', '11', '21', '22', '23', '31', '42', '44', '48',
  '51', '52', '53', '54', '55', '56', '61', '62', '71', '72', '81'];
export const SOURCE = 'bls_bed_table7';
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const USER_AGENT = 'VC-Guantlet/1.0 (population survival research; BLS BED Table 7)';

export function parseTable(text, file, log = console.log) {
  const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/);
  const industry = lines[2]?.trim();
  if (!/^Table 7\. Survival of private sector establishments by opening year\s*$/.test(lines[0])
      || !industry || /[<>]/.test(industry)) {
    throw new Error('Unrecognized Table 7 header or missing sector name');
  }
  const rows = [];
  const skipped = { unavailable: 0, suppressed: 0, malformed: 0, out_of_range: 0 };
  let cohort;
  let cohorts = 0;
  function skip(reason, index) {
    skipped[reason]++;
    log(`${file}:${index + 1}: skipped ${reason}: ${lines[index].trim()}`);
  }
  for (let i = 3; i < lines.length; i++) {
    const line = lines[i].trim();
    const opening = /^Year ended:\s*March\s+(\d{4})$/.exec(line);
    if (opening) {
      cohort = Number(opening[1]);
      cohorts++;
      continue;
    }
    if (line.startsWith('Year ended:')) {
      cohort = undefined;
      skip('malformed', i);
      continue;
    }
    if (!line || line === 'Annual openings' || line.startsWith('NOTE:')) continue;
    // Ignore column headings before the first cohort, but report broken data lines.
    if (cohort === undefined && !line.startsWith('March')) continue;
    const row = /^March\s+(\d{4})\s+(\S+)\s+(\S+)\s+(\S+)\s+(\S+)\s+(\S+)$/.exec(line);
    const number = /^(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d+)?$/;
    const rateNumber = /^-?\d+(?:\.\d+)?$/;
    if (!row || cohort === undefined || Number(row[1]) < cohort
        || ![row[2], row[3], row[5], row[6]].every(v => number.test(v) || v === '_' || v === 'N')) {
      skip('malformed', i);
      continue;
    }
    if (row[4] === '_' || row[4] === 'N') {
      skip(row[4] === '_' ? 'unavailable' : 'suppressed', i);
      continue;
    }
    if (!rateNumber.test(row[4])) { skip('malformed', i); continue; }
    const rate = Number(row[4]);
    if (rate < 0 || rate > 100) { skip('out_of_range', i); continue; }
    rows.push({ industry, firm_age_years: Number(row[1]) - cohort,
      pct_survived: rate, sample_year: cohort, source: SOURCE });
  }
  if (!cohorts) throw new Error('No opening-year cohorts found');
  return { industry, rows, skipped };
}

export async function download(url, fetchImpl = fetch, wait = delay, log = console.log) {
  // Only retry failed requests, at most three attempts; this is not a watcher.
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const response = await fetchImpl(url, {
        headers: { 'User-Agent': USER_AGENT }, signal: AbortSignal.timeout(20_000),
      });
      if (!response.ok) {
        await response.body?.cancel();
        throw new Error(`HTTP ${response.status}`);
      }
      return await response.text();
    } catch (error) {
      log(`${url}: attempt ${attempt}/3 failed: ${error.message}`);
      if (attempt === 3) throw error;
      await wait(1000 * 2 ** (attempt - 1));
    }
  }
}

export function loadRows(db, rows) {
  const find = db.prepare(`SELECT pct_survived FROM macro_rates
    WHERE industry = ? AND firm_age_years = ? AND sample_year = ? AND source = ?`);
  const upsert = db.prepare(`INSERT INTO macro_rates
    (industry, firm_age_years, pct_survived, sample_year, source) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT (industry, firm_age_years, sample_year, source)
    DO UPDATE SET pct_survived = excluded.pct_survived`);
  const counts = { inserted: 0, updated: 0, unchanged: 0 };
  db.exec('BEGIN IMMEDIATE');
  try {
    for (const row of rows) {
      const previous = find.get(row.industry, row.firm_age_years, row.sample_year, row.source);
      if (previous?.pct_survived === row.pct_survived) { counts.unchanged++; continue; }
      upsert.run(row.industry, row.firm_age_years, row.pct_survived, row.sample_year, row.source);
      counts[previous ? 'updated' : 'inserted']++;
    }
    db.exec('COMMIT');
    return counts;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export async function run({ offline = false, dbPath = join(ROOT, 'outcomes.db'),
  cacheDir = join(ROOT, 'raw/bls'), fetchImpl = fetch, wait = delay, log = console.log } = {}) {
  await mkdir(dirname(dbPath), { recursive: true });
  await mkdir(cacheDir, { recursive: true });
  const fresh = !existsSync(dbPath);
  const db = new DatabaseSync(dbPath);
  const summary = { files: { fetched: 0, cached: 0, failed: 0 },
    rows: { parsed: 0, inserted: 0, updated: 0, unchanged: 0, skipped: 0 },
    skipped: { unavailable: 0, suppressed: 0, malformed: 0, out_of_range: 0 }, industries: {} };
  try {
    db.exec('PRAGMA foreign_keys = ON');
    if (fresh) db.exec(readFileSync(join(ROOT, 'schema.sql'), 'utf8'));
    for (const sector of SECTORS) {
      const file = `us_age_naics_${sector}_table7.txt`;
      const path = join(cacheDir, file);
      try {
        if (!offline) {
          const text = await download(`https://www.bls.gov/bdm/${file}`, fetchImpl, wait, log);
          // Never overwrite a usable cache with an HTML error page or truncated header.
          parseTable(text, file, () => {});
          const temporary = `${path}.${process.pid}.tmp`;
          try {
            await writeFile(temporary, text);
            await rename(temporary, path);
          } finally { await rm(temporary, { force: true }); }
          summary.files.fetched++;
        }
        const parsed = parseTable(await readFile(path, 'utf8'), file, log);
        if (offline) summary.files.cached++;
        const counts = loadRows(db, parsed.rows);
        summary.rows.parsed += parsed.rows.length;
        for (const key of Object.keys(counts)) summary.rows[key] += counts[key];
        for (const [reason, count] of Object.entries(parsed.skipped)) {
          summary.skipped[reason] += count;
          summary.rows.skipped += count;
        }
        summary.industries[parsed.industry] = (summary.industries[parsed.industry] ?? 0) + parsed.rows.length;
        log(`${file}: ${parsed.industry}: ${JSON.stringify({ parsed: parsed.rows.length, ...counts, skipped: parsed.skipped })}`);
      } catch (error) {
        summary.files.failed++;
        log(`${file}: failed: ${error.message}`);
      }
    }
    log(`Summary: ${JSON.stringify(summary)}`);
    return summary;
  } finally { db.close(); }
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  const args = process.argv.slice(2);
  const options = {};
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--offline') options.offline = true;
    else if (['--db', '--cache'].includes(args[i]) && args[i + 1] && !args[i + 1].startsWith('--')) {
      options[args[i] === '--db' ? 'dbPath' : 'cacheDir'] = resolve(args[++i]);
    } else {
      console.error('Usage: node data-pipeline/scripts/load_macro_rates.ts [--offline] [--db PATH] [--cache DIR]');
      process.exit(1);
    }
  }
  try {
    const summary = await run(options);
    if (summary.files.failed) process.exitCode = 1;
  } catch (error) { console.error(`Load failed: ${error.message}`); process.exitCode = 1; }
}
