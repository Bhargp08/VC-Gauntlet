// SEC Regulation Crowdfunding Form C. Financing facts only.
// C-TR ends reporting; it does not set a company outcome. Offered target and
// maximum stay separate from amount raised, which this extract does not provide.
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { basename, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { inflateRawSync } from 'node:zlib';
import { parseArgs } from 'node:util';
import { migrate } from './lib/migrate.ts';
import { normalizeName } from './lib/normalize.ts';
import { normalizeAddressState, normalizeJurisdiction, secClient } from './ingest_formd.ts';

export const SOURCE = 'sec_edgar_formc';
export const DATASETS_URL = 'https://www.sec.gov/data-research/sec-markets-data/crowdfunding-offerings-data-sets';
const PIPELINE = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const CIK_SOURCES = ['sec_edgar_formd', 'sec_edgar_public', 'sec_edgar_formc'];
type Row = Record<string, string>;
export type FormCFiling = {
  accession: string; cik: string; submissionType: string; filingDate: string | null;
  name: string; jurisdiction: string | null; addressState: string | null;
  legalStatusForm: string | null; incorporated: string | null;
  amountTarget: number | null; amountMaximum: number | null;
};
export type FormCStats = {
  filingsRead: number; filingsStored: number; skipped: Record<string, number>;
  matchedByCik: number; companiesCreated: number; ambiguous: number;
  reportingTerminated: number; unchanged: number;
};

export function newFormCStats(): FormCStats {
  return { filingsRead: 0, filingsStored: 0, skipped: {}, matchedByCik: 0, companiesCreated: 0, ambiguous: 0, reportingTerminated: 0, unchanged: 0 };
}

export function discoverFormCQuarters(html: string): { quarter: string; url: string }[] {
  const links = new Map<string, string>();
  for (const match of html.matchAll(/<a\b[^>]*href\s*=\s*["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/giu)) {
    const label = match[2].replace(/<[^>]+>/gu, '').replace(/&nbsp;|&#160;/gu, ' ').replace(/\s+/gu, ' ').trim();
    const period = /^(20\d{2})\s*Q([1-4])\s*CF$/iu.exec(label);
    if (!period) continue;
    const url = new URL(match[1].replace(/&amp;/gu, '&'), DATASETS_URL);
    if (url.origin !== 'https://www.sec.gov' || !url.pathname.toLowerCase().endsWith('.zip')) continue;
    const quarter = `${period[1]}q${period[2]}`;
    if (links.has(quarter) && links.get(quarter) !== url.href) throw new Error(`Conflicting links for ${quarter}`);
    links.set(quarter, url.href);
  }
  const result = [...links].sort(([a], [b]) => a.localeCompare(b)).map(([quarter, url]) => ({ quarter, url }));
  if (!result.length) throw new Error('No Form C quarterly ZIP links found on the SEC page.');
  const [startYear, startQuarter] = [Number(result[0].quarter.slice(0, 4)), Number(result[0].quarter.slice(-1))];
  for (let index = 0; index < result.length; index++) {
    const absolute = startYear * 4 + (startQuarter - 1) + index;
    const expected = `${Math.floor(absolute / 4)}q${absolute % 4 + 1}`;
    if (result[index].quarter !== expected) throw new Error(`Missing SEC Form C quarter ${expected}`);
  }
  return result;
}

function crc32(bytes: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

export function readFormCZip(bytes: Buffer): Record<string, string> {
  let end = -1;
  for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 65557); i--) {
    if (bytes.readUInt32LE(i) === 0x06054b50 && i + 22 + bytes.readUInt16LE(i + 20) === bytes.length) { end = i; break; }
  }
  if (end < 0 || bytes.readUInt16LE(end + 4) || bytes.readUInt16LE(end + 6)) throw new Error('Invalid or multi-disk SEC ZIP');
  let offset = bytes.readUInt32LE(end + 16);
  const files: Record<string, string> = {};
  for (let count = 0; count < bytes.readUInt16LE(end + 10); count++) {
    if (bytes.readUInt32LE(offset) !== 0x02014b50) throw new Error('Invalid ZIP directory');
    const nameLength = bytes.readUInt16LE(offset + 28);
    const name = basename(bytes.subarray(offset + 46, offset + 46 + nameLength).toString()).toUpperCase();
    if (name.endsWith('.TSV')) {
      const method = bytes.readUInt16LE(offset + 10);
      const compressed = bytes.readUInt32LE(offset + 20);
      const size = bytes.readUInt32LE(offset + 24);
      const local = bytes.readUInt32LE(offset + 42);
      if (bytes.readUInt16LE(offset + 8) & 1 || size > 128 * 1024 * 1024 || bytes.readUInt32LE(local) !== 0x04034b50) throw new Error('Unsupported SEC ZIP member');
      const start = local + 30 + bytes.readUInt16LE(local + 26) + bytes.readUInt16LE(local + 28);
      const data = bytes.subarray(start, start + compressed);
      const decoded = method === 0 ? data : method === 8 ? inflateRawSync(data, { maxOutputLength: 128 * 1024 * 1024 }) : null;
      if (!decoded || decoded.length !== size || crc32(decoded) !== bytes.readUInt32LE(offset + 16)) throw new Error(`Corrupt ZIP member ${name}`);
      const key = name.replace(/\.TSV$/u, '');
      if (files[key]) throw new Error(`Duplicate ZIP table ${key}`);
      files[key] = decoded.toString('utf8');
    }
    offset += 46 + nameLength + bytes.readUInt16LE(offset + 30) + bytes.readUInt16LE(offset + 32);
  }
  if (!files.FORM_C_SUBMISSION || !files.FORM_C_ISSUER_INFORMATION) throw new Error('Missing Form C submission or issuer table');
  return files;
}

function tsv(text: string, required: string[]): Row[] {
  const lines = text.replace(/^\uFEFF/u, '').split(/\r?\n/u);
  const headers = lines.shift()!.split('\t').map(value => value.trim().toUpperCase());
  for (const key of required) if (!headers.includes(key)) throw new Error(`Missing SEC column ${key}`);
  return lines.filter(line => line.trim()).map((line, index) => {
    const values = line.split('\t');
    if (values.length !== headers.length) throw new Error(`Malformed SEC TSV row ${index + 2}`);
    return Object.fromEntries(headers.map((key, col) => [key, values[col]?.trim() ?? '']));
  });
}

function formcDate(value: string): string | null {
  const compact = /^(\d{4})(\d{2})(\d{2})$/u.exec(value);
  const iso = compact ? `${compact[1]}-${compact[2]}-${compact[3]}` : value;
  if (!/^\d{4}-\d{2}-\d{2}$/u.test(iso)) return null;
  const time = Date.parse(`${iso}T00:00:00Z`);
  if (!Number.isFinite(time) || new Date(time).toISOString().slice(0, 10) !== iso) return null;
  return iso;
}

function amount(value: string | undefined): number | null {
  if (!value || !/^\d+(?:\.\d+)?$/u.test(value)) return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function canonicalCik(value: string): string | null {
  if (!/^\d{1,10}$/u.test(value) || Number(value) === 0) return null;
  return String(Number(value));
}

export function readFormCTables(tables: Record<string, string>, stats: FormCStats): FormCFiling[] {
  const submissions = tsv(tables.FORM_C_SUBMISSION, ['ACCESSION_NUMBER', 'SUBMISSION_TYPE', 'FILING_DATE', 'CIK']);
  const issuers = tsv(tables.FORM_C_ISSUER_INFORMATION, ['ACCESSION_NUMBER', 'NAMEOFISSUER', 'COMMISSIONCIK']);
  const disclosures = tables.FORM_C_DISCLOSURE ? tsv(tables.FORM_C_DISCLOSURE, ['ACCESSION_NUMBER']) : [];
  const issuerByAccession = new Map<string, Row>();
  for (const row of issuers) {
    if ((row.ISCOISSUER ?? '').toUpperCase() === 'Y') continue;
    if (!issuerByAccession.has(row.ACCESSION_NUMBER)) issuerByAccession.set(row.ACCESSION_NUMBER, row);
  }
  const disclosureByAccession = new Map(disclosures.map(row => [row.ACCESSION_NUMBER, row]));
  const result: FormCFiling[] = [];
  for (const submission of submissions) {
    stats.filingsRead++;
    const issuer = issuerByAccession.get(submission.ACCESSION_NUMBER);
    const cik = canonicalCik(submission.CIK);
    const name = issuer?.NAMEOFISSUER ?? '';
    let reason: string | null = null;
    if (!submission.ACCESSION_NUMBER) reason = 'missing_accession';
    else if (!cik) reason = 'invalid_cik';
    else if (!normalizeName(name)) reason = 'missing_name';
    else if (canonicalCik(issuer?.COMMISSIONCIK ?? '') === cik) reason = 'intermediary_cik';
    if (reason) { stats.skipped[reason] = (stats.skipped[reason] ?? 0) + 1; continue; }
    const disclosure = disclosureByAccession.get(submission.ACCESSION_NUMBER);
    result.push({
      accession: submission.ACCESSION_NUMBER, cik: cik!, submissionType: submission.SUBMISSION_TYPE.toUpperCase(),
      filingDate: formcDate(submission.FILING_DATE), name, jurisdiction: normalizeJurisdiction(issuer?.JURISDICTIONORGANIZATION),
      addressState: normalizeAddressState(issuer?.STATEORCOUNTRY), legalStatusForm: issuer?.LEGALSTATUSFORM || null,
      incorporated: formcDate(issuer?.DATEINCORPORATION ?? ''), amountTarget: amount(disclosure?.OFFERINGAMOUNT),
      amountMaximum: amount(disclosure?.MAXIMUMOFFERINGAMOUNT),
    });
  }
  return result;
}

export function ingestFormC(db: DatabaseSync, filings: FormCFiling[], stats: FormCStats, fetchedAt = new Date().toISOString()): FormCStats {
  db.exec('PRAGMA foreign_keys = ON;');
  migrate(db);
  db.exec('BEGIN IMMEDIATE;');
  try {
    const findCik = db.prepare(`SELECT DISTINCT c.id AS id FROM companies c JOIN external_ids e ON e.company_id=c.id
      WHERE e.source_dataset=? AND e.native_id IN (?, ?)`);
    const review = db.prepare(`INSERT INTO identity_reviews(source_dataset, native_id, candidate_company_id, reason, recorded_at, detail)
      VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`);
    const existingEvent = db.prepare('SELECT * FROM financing_events WHERE source_dataset=? AND native_id=?');
    const upsert = db.prepare(`INSERT INTO financing_events(source_dataset, native_id, company_id, cik, submission_type, filing_date,
      amount_target, amount_maximum, amount_raised, legal_status_form, reporting_terminated, fetched_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?)
      ON CONFLICT(source_dataset, native_id) DO UPDATE SET company_id=excluded.company_id, cik=excluded.cik,
        submission_type=excluded.submission_type, filing_date=excluded.filing_date, amount_target=excluded.amount_target,
        amount_maximum=excluded.amount_maximum, legal_status_form=excluded.legal_status_form,
        reporting_terminated=excluded.reporting_terminated, fetched_at=excluded.fetched_at`);
    for (const filing of filings) {
      const terminated = filing.submissionType === 'C-TR';
      if (terminated) stats.reportingTerminated++;
      const matches = CIK_SOURCES.flatMap(source => findCik.all(source, filing.cik, filing.cik.padStart(10, '0')) as { id: string }[]);
      const ids = [...new Set(matches.map(row => row.id))];
      let companyId: string | null = null;
      if (ids.length === 1) { companyId = ids[0]; stats.matchedByCik++; }
      else if (ids.length > 1) {
        stats.ambiguous++;
        for (const id of ids) review.run(SOURCE, filing.accession, id, 'ambiguous_cik', fetchedAt, filing.cik);
      } else {
        companyId = randomUUID();
        const year = filing.incorporated ? Number(filing.incorporated.slice(0, 4)) : null;
        const normalized = normalizeName(filing.name);
        const occupied = year === null ? undefined : db.prepare('SELECT id FROM companies WHERE name_normalized=? AND founded_year=?').get(normalized, year);
        const foundedYear = occupied ? null : year;
        db.prepare(`INSERT INTO companies(id, name, name_normalized, founded_year, status, company_scale, source_dataset, incorporation_jurisdiction, business_address_state)
          VALUES (?, ?, ?, ?, 'unknown', 'unknown', ?, ?, ?)`).run(companyId, filing.name, normalized, foundedYear, SOURCE, filing.jurisdiction, filing.addressState);
        db.prepare('INSERT INTO external_ids(company_id, source_dataset, native_id) VALUES (?, ?, ?)').run(companyId, SOURCE, filing.cik);
        if (occupied) review.run(SOURCE, filing.accession, (occupied as { id: string }).id, 'name_year_occupied', fetchedAt, String(year));
        stats.companiesCreated++;
      }
      const prior = existingEvent.get(SOURCE, filing.accession) as Record<string, unknown> | undefined;
      const next = { company_id: companyId, cik: filing.cik, submission_type: filing.submissionType, filing_date: filing.filingDate,
        amount_target: filing.amountTarget, amount_maximum: filing.amountMaximum, legal_status_form: filing.legalStatusForm,
        reporting_terminated: terminated ? 1 : 0 };
      if (prior && Object.entries(next).every(([key, value]) => prior[key] === value || (prior[key] == null && value == null))) {
        stats.unchanged++;
        continue;
      }
      upsert.run(SOURCE, filing.accession, companyId, filing.cik, filing.submissionType, filing.filingDate, filing.amountTarget, filing.amountMaximum, filing.legalStatusForm, terminated ? 1 : 0, fetchedAt);
      stats.filingsStored++;
    }
    db.exec('COMMIT;');
    return stats;
  } catch (error) { db.exec('ROLLBACK;'); throw error; }
}

export async function main(args = process.argv.slice(2)) {
  const userAgent = process.env.SEC_USER_AGENT ?? '';
  if (!userAgent.trim() || !/\S+.*\s+\S+@\S+\.\S+/u.test(userAgent)) throw new Error('SEC_USER_AGENT is required: supply an organization name and contact email.');
  const { values } = parseArgs({ args, options: { db: { type: 'string' }, 'raw-dir': { type: 'string' } } });
  const dbPath = resolve(values.db ?? resolve(PIPELINE, 'outcomes.db'));
  const request = secClient(userAgent);
  const quarters = discoverFormCQuarters((await request(DATASETS_URL)).toString('utf8'));
  const raw = resolve(values['raw-dir'] ?? resolve(PIPELINE, 'raw/formc'));
  mkdirSync(raw, { recursive: true });
  const filings: FormCFiling[] = [];
  const stats = newFormCStats();
  for (const { quarter, url } of quarters) {
    const path = resolve(raw, `${quarter}_cf.zip`);
    const bytes = existsSync(path) ? readFileSync(path) : await request(url);
    if (!existsSync(path)) { writeFileSync(`${path}.tmp`, bytes); renameSync(`${path}.tmp`, path); }
    filings.push(...readFormCTables(readFormCZip(bytes), stats));
  }
  const existed = existsSync(dbPath);
  const db = new DatabaseSync(dbPath);
  try {
    db.exec('PRAGMA foreign_keys = ON;');
    if (!existed) db.exec(readFileSync(resolve(PIPELINE, 'schema.sql'), 'utf8'));
    ingestFormC(db, filings, stats);
  } finally { db.close(); }
  console.log(JSON.stringify(stats, null, 2));
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  main().catch(error => { console.error(`Form C import failed: ${(error as Error).message}`); process.exitCode = 1; });
}
