import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, resolve, basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { inflateRawSync } from 'node:zlib';
import { setTimeout as delay } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { migrate } from './lib/migrate.ts';
import { normalizeName } from './lib/normalize.ts';

export const SOURCE = 'sec_edgar_formd';
export const DATASETS_URL = 'https://www.sec.gov/data-research/sec-markets-data/form-d-data-sets';
const PIPELINE = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const EXCLUDED = new Set(['pooled investment fund', 'reits and finance', 'commercial', 'residential', 'other real estate']);
type Row = Record<string, string>;
export type Filing = {
  accession: string; fileNumber: string; date: string; cik: string;
  name: string; foundedYear: number | null; amount: number | null;
  jurisdiction: string | null; addressState: string | null;
};
export type Stats = {
  zipsDownloaded: number; zipsCached: number; filingsRead: number; filingsInScope: number;
  skipped: Record<string, number>; matchedById: number; matchedByName: number;
  companiesCreated: number; companiesUpdated: number; ambiguous: number;
};
export function newStats(): Stats {
  return { zipsDownloaded: 0, zipsCached: 0, filingsRead: 0, filingsInScope: 0,
    skipped: {}, matchedById: 0, matchedByName: 0, companiesCreated: 0, companiesUpdated: 0, ambiguous: 0 };
}

/** Incorporation jurisdiction is the Form D match key. Blank is unknown, not a wildcard. Names such as DELAWARE are not mapped to codes. */
export function normalizeJurisdiction(value: string | null | undefined): string | null {
  const place = (value ?? '').trim().toUpperCase().replace(/\s+/gu, ' ');
  return place || null;
}

/** Business-address state is stored separately and is not an identity key. XX is the SEC unknown code. */
export function normalizeAddressState(value: string | null | undefined): string | null {
  const address = (value ?? '').trim().toUpperCase();
  if (!/^[A-Z0-9]{2}$/u.test(address) || address === 'XX') return null;
  return address;
}

export function requireUserAgent(value = process.env.SEC_USER_AGENT): string {
  if (!value || /[\r\n]/u.test(value) || !/\S+.*\s+\S+@\S+\.\S+/u.test(value)) {
    throw new Error('SEC_USER_AGENT is required: supply an organization name and contact email.');
  }
  return value;
}

/** Sequential requests with a one-shot throttle; retry only a failed request, at most 3 times. */
export function secClient(userAgent: string, fetcher: typeof fetch = fetch,
  sleep: (ms: number) => Promise<unknown> = delay, now = Date.now) {
  let lastRequest = -Infinity;
  return async (url: string): Promise<Buffer> => {
    if (new URL(url).origin !== 'https://www.sec.gov') throw new Error(`Unexpected SEC URL: ${url}`);
    let redirects = 0;
    for (let attempt = 0; attempt < 4; attempt++) {
      const wait = Math.max(0, lastRequest + 250 - now());
      if (wait) await sleep(wait);
      lastRequest = now();
      let retryAfter = 0;
      try {
        const response = await fetcher(url, { headers: { 'User-Agent': userAgent },
          redirect: 'manual', signal: AbortSignal.timeout(60_000) });
        if ([301, 302, 303, 307, 308].includes(response.status)) {
          const location = response.headers.get('location');
          if (!location || ++redirects > 5) throw new PermanentHttpError('Invalid or excessive SEC redirects');
          const next = new URL(location, url);
          if (next.origin !== 'https://www.sec.gov') throw new PermanentHttpError('SEC redirect leaves www.sec.gov');
          url = next.href;
          attempt--; // A redirect is navigation, not a failure retry; each hop is throttled.
          continue;
        }
        if (!response.ok) {
          if (![403, 408, 429].includes(response.status) && response.status < 500) {
            throw new PermanentHttpError(`SEC HTTP ${response.status} for ${url}`);
          }
          const header = response.headers.get('retry-after');
          retryAfter = header ? (/^\d+$/u.test(header) ? Number(header) * 1000 : Math.max(0, Date.parse(header) - now())) : 0;
          throw new Error(`SEC HTTP ${response.status} for ${url}`);
        }
        return Buffer.from(await response.arrayBuffer());
      } catch (error) {
        if (error instanceof PermanentHttpError || attempt === 3) throw error;
        await sleep(Math.max(1000 * 2 ** attempt, Number.isFinite(retryAfter) ? retryAfter : 0));
      }
    }
    throw new Error('Unreachable request state');
  };
}
class PermanentHttpError extends Error {}

export function discoverQuarters(html: string): { quarter: string; url: string }[] {
  const links = new Map<string, string>();
  for (const match of html.matchAll(/<a\b[^>]*href\s*=\s*["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/giu)) {
    const label = match[2].replace(/<[^>]+>/gu, '').replace(/&nbsp;|&#160;/gu, ' ').trim();
    const period = /^(20\d{2})\s*Q([1-4])$/iu.exec(label);
    if (!period || Number(period[1]) < 2015) continue;
    const url = new URL(match[1].replace(/&amp;/gu, '&'), DATASETS_URL);
    if (url.origin !== 'https://www.sec.gov' || !url.pathname.toLowerCase().endsWith('.zip')) continue;
    const quarter = `${period[1]}q${period[2]}`;
    if (links.has(quarter) && links.get(quarter) !== url.href) throw new Error(`Conflicting links for ${quarter}`);
    links.set(quarter, url.href);
  }
  const result = [...links].sort(([a], [b]) => a.localeCompare(b)).map(([quarter, url]) => ({ quarter, url }));
  if (!result.length) throw new Error('No 2015+ quarterly Form D ZIP links found on SEC page.');
  // Fail rather than silently recomputing incomplete funding totals.
  for (let index = 0; index < result.length; index++) {
    const expected = `${2015 + Math.floor(index / 4)}q${index % 4 + 1}`;
    if (result[index].quarter !== expected) throw new Error(`Missing SEC quarter ${expected}`);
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
/** Read only the three needed members; no extraction to disk or external ZIP dependency. */
export function readZip(bytes: Buffer): Record<string, string> {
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
    if (['FORMDSUBMISSION.TSV', 'ISSUERS.TSV', 'OFFERING.TSV', 'FORMDSUBMISSION.TXT', 'ISSUERS.TXT', 'OFFERING.TXT'].includes(name)) {
      const method = bytes.readUInt16LE(offset + 10);
      const compressed = bytes.readUInt32LE(offset + 20);
      const size = bytes.readUInt32LE(offset + 24);
      const local = bytes.readUInt32LE(offset + 42);
      if (bytes.readUInt16LE(offset + 8) & 1 || size > 128 * 1024 * 1024 || bytes.readUInt32LE(local) !== 0x04034b50) throw new Error('Unsupported SEC ZIP member');
      const start = local + 30 + bytes.readUInt16LE(local + 26) + bytes.readUInt16LE(local + 28);
      const data = bytes.subarray(start, start + compressed);
      const decoded = method === 0 ? data : method === 8 ? inflateRawSync(data, { maxOutputLength: 128 * 1024 * 1024 }) : null;
      if (!decoded || decoded.length !== size || crc32(decoded) !== bytes.readUInt32LE(offset + 16)) throw new Error(`Corrupt ZIP member ${name}`);
      const key = name.replace(/\.(TSV|TXT)$/u, '');
      if (files[key]) throw new Error(`Duplicate ZIP table ${key}`);
      files[key] = decoded.toString('utf8');
    }
    offset += 46 + nameLength + bytes.readUInt16LE(offset + 30) + bytes.readUInt16LE(offset + 32);
  }
  for (const name of ['FORMDSUBMISSION', 'ISSUERS', 'OFFERING']) if (!files[name]) throw new Error(`Missing ZIP table ${name}`);
  return files;
}

function tsv(text: string, required: string[]): Row[] {
  const lines = text.replace(/^\uFEFF/u, '').split(/\r?\n/u);
  const headers = lines.shift()!.split('\t').map(value => value.trim().toUpperCase());
  for (const key of required) if (!headers.includes(key)) throw new Error(`Missing SEC column ${key}`);
  return lines.filter(line => line.trim()).map((line, index) => {
    const values = line.split('\t');
    if (values.length !== headers.length) throw new Error(`Malformed SEC TSV row ${index + 2}`);
    return Object.fromEntries(headers.map((key, col) => [key, values[col].trim()]));
  });
}
export function filingDate(value: string): string | null {
  const months = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];
  const match = /^(\d{1,2})-([A-Z]{3})-(\d{2}|\d{4})$/iu.exec(value);
  const timestamp = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}):(\d{2}):(\d{2})$/u.exec(value);
  if (timestamp && (Number(timestamp[2]) > 23 || Number(timestamp[3]) > 59 || Number(timestamp[4]) > 59)) return null;
  let iso = timestamp ? timestamp[1] : value;
  if (match) {
    const year = match[3].length === 2 ? 2000 + Number(match[3]) : Number(match[3]);
    iso = `${year}-${String(months.indexOf(match[2].toUpperCase()) + 1).padStart(2, '0')}-${match[1].padStart(2, '0')}`;
  }
  if (!/^\d{4}-\d{2}-\d{2}$/u.test(iso)) return null;
  const time = Date.parse(`${iso}T00:00:00Z`);
  if (!Number.isFinite(time) || new Date(time).toISOString().slice(0, 10) !== iso) return null;
  // SEC's timestamp has no zone; preserve its wall-clock ordering without claiming UTC.
  return timestamp ? `${iso}T${timestamp[2]}:${timestamp[3]}:${timestamp[4]}` : iso;
}
function amountSold(value: string): number | null {
  if (!/^\d+(?:\.\d+)?$/u.test(value)) return null;
  const amount = Number(value);
  return Number.isFinite(amount) ? amount : null;
}
export function readFilings(tables: Record<string, string>, stats: Stats): Filing[] {
  const submissions = tsv(tables.FORMDSUBMISSION, ['ACCESSIONNUMBER', 'FILE_NUM', 'FILING_DATE', 'SUBMISSIONTYPE', 'TESTORLIVE']);
  const issuers = tsv(tables.ISSUERS, ['ACCESSIONNUMBER', 'IS_PRIMARYISSUER_FLAG', 'CIK', 'ENTITYNAME', 'YEAROFINC_VALUE_ENTERED', 'STATEORCOUNTRY', 'JURISDICTIONOFINC']);
  const offerings = tsv(tables.OFFERING, ['ACCESSIONNUMBER', 'INDUSTRYGROUPTYPE', 'TOTALAMOUNTSOLD']);
  const primary = new Map<string, Row>();
  for (const issuer of issuers) if (issuer.IS_PRIMARYISSUER_FLAG.toUpperCase() === 'YES') {
    if (primary.has(issuer.ACCESSIONNUMBER)) throw new Error(`Multiple primary issuers: ${issuer.ACCESSIONNUMBER}`);
    primary.set(issuer.ACCESSIONNUMBER, issuer);
  }
  const offeringById = new Map(offerings.map(row => [row.ACCESSIONNUMBER, row]));
  const result: Filing[] = [];
  for (const submission of submissions) {
    stats.filingsRead++;
    const date = filingDate(submission.FILING_DATE);
    const issuer = primary.get(submission.ACCESSIONNUMBER);
    const offering = offeringById.get(submission.ACCESSIONNUMBER);
    let reason: string | null = null;
    if (!date) reason = 'invalid_date';
    else if (date < '2015-01-01') reason = 'before_2015';
    else if (submission.TESTORLIVE.toUpperCase() !== 'LIVE') reason = 'not_live';
    else if (!['D', 'D/A'].includes(submission.SUBMISSIONTYPE.toUpperCase())) reason = 'not_form_d';
    else if (!issuer) reason = 'no_primary_issuer';
    else if (!offering) reason = 'no_offering';
    else if (EXCLUDED.has(offering.INDUSTRYGROUPTYPE.toLowerCase())) reason = `industry:${offering.INDUSTRYGROUPTYPE}`;
    else if (!/^\d{1,10}$/u.test(issuer.CIK) || Number(issuer.CIK) === 0) reason = 'invalid_cik';
    else if (!normalizeName(issuer.ENTITYNAME)) reason = 'missing_name';
    else if (!submission.FILE_NUM) reason = 'missing_file_number';
    if (reason) { stats.skipped[reason] = (stats.skipped[reason] ?? 0) + 1; continue; }
    const year = issuer!.YEAROFINC_VALUE_ENTERED;
    const foundedYear = /^\d{4}$/u.test(year) && Number(year) > 0 && Number(year) <= Number(date!.slice(0, 4)) ? Number(year) : null;
    result.push({ accession: submission.ACCESSIONNUMBER, fileNumber: submission.FILE_NUM, date: date!,
      cik: String(Number(issuer!.CIK)), name: issuer!.ENTITYNAME, foundedYear, amount: amountSold(offering!.TOTALAMOUNTSOLD),
      jurisdiction: normalizeJurisdiction(issuer!.JURISDICTIONOFINC), addressState: normalizeAddressState(issuer!.STATEORCOUNTRY) });
    stats.filingsInScope++;
  }
  return result;
}
function newer(a: Filing, b: Filing): boolean {
  return a.date > b.date || (a.date === b.date && a.accession > b.accession);
}
export function collectLatest(latest: Map<string, Filing>, filings: Filing[]) {
  for (const filing of filings) {
    const previous = latest.get(filing.fileNumber);
    if (!previous || newer(filing, previous)) latest.set(filing.fileNumber, filing);
  }
}

/** Full input is resolved to canonical IDs first, then funding is summed once per company. */
export function ingest(db: DatabaseSync, latest: Map<string, Filing>, stats: Stats, fetchedAt = new Date().toISOString()) {
  db.exec('PRAGMA foreign_keys = ON;');
  migrate(db);
  db.exec('BEGIN IMMEDIATE;');
  try {
    const byCik = new Map<string, Filing>();
    for (const filing of latest.values()) {
      const previous = byCik.get(filing.cik);
      if (!previous || newer(filing, previous)) byCik.set(filing.cik, filing);
    }
    const provenance = db.prepare(`INSERT INTO provenance(company_id, field, source_dataset, fetched_at) VALUES (?, ?, ?, ?)
      ON CONFLICT(company_id, field) DO UPDATE SET source_dataset=excluded.source_dataset, fetched_at=excluded.fetched_at`);
    const record = (id: string, field: string) => provenance.run(id, field, SOURCE, fetchedAt);
    const external = db.prepare('SELECT company_id FROM external_ids WHERE source_dataset=? AND native_id=?');
    const byName = db.prepare('SELECT id, incorporation_jurisdiction FROM companies WHERE name_normalized=?');
    const sameJurisdiction = db.prepare('SELECT id FROM companies WHERE name_normalized=? AND incorporation_jurisdiction=?');
    const review = db.prepare(`INSERT INTO identity_reviews(source_dataset, native_id, candidate_company_id, reason, recorded_at, detail)
      VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`);
    const mapping = db.prepare(`INSERT INTO external_ids(company_id, source_dataset, native_id) VALUES (?, ?, ?)
      ON CONFLICT(source_dataset, native_id) DO UPDATE SET company_id=excluded.company_id`);
    const ids = new Map<string, string>();
    const created = new Set<string>();
    for (const [cik, filing] of [...byCik].sort(([a], [b]) => a.localeCompare(b))) {
      const found = external.get(SOURCE, cik);
      let id = found?.company_id as string | undefined;
      if (id) stats.matchedById++;
      else {
        let noted = false;
        const note = (candidates: { id: string }[], reason: string, detail: string | null = null) => {
          if (!candidates.length) return;
          if (!noted) { stats.ambiguous++; noted = true; }
          for (const candidate of candidates) review.run(SOURCE, cik, candidate.id, reason, fetchedAt, detail);
        };
        const normalized = normalizeName(filing.name);
        // Unknown jurisdiction is not a wildcard: it never selects a name match.
        const named = byName.all(normalized) as { id: string; incorporation_jurisdiction: string | null }[];
        const same = filing.jurisdiction === null ? [] : sameJurisdiction.all(normalized, filing.jurisdiction) as { id: string }[];
        if (same.length === 1) { id = same[0].id; stats.matchedByName++; }
        else if (same.length > 1) note(same, 'ambiguous_jurisdiction', filing.jurisdiction);
        else if (filing.jurisdiction === null) note(named, 'jurisdiction_unknown', null);
        else note(named.filter(row => row.incorporation_jurisdiction === null), 'jurisdiction_unknown', filing.jurisdiction);
        if (!id) {
          // The name/year unique key is not permission to merge. Keep the new
          // company and leave the occupied year NULL, then record the candidate.
          let foundedYear = filing.foundedYear;
          if (foundedYear !== null) {
            const occupied = db.prepare('SELECT id FROM companies WHERE name_normalized=? AND founded_year=?').get(normalized, foundedYear) as { id: string } | undefined;
            if (occupied) {
              review.run(SOURCE, cik, occupied.id, 'name_year_occupied', fetchedAt, String(foundedYear));
              if (!noted) { stats.ambiguous++; noted = true; }
              foundedYear = null;
            }
          }
          id = randomUUID();
          db.prepare(`INSERT INTO companies(id, name, name_normalized, founded_year, status, company_scale, source_dataset, incorporation_jurisdiction, business_address_state)
            VALUES (?, ?, ?, ?, 'unknown', 'startup', ?, ?, ?)`).run(id, filing.name, normalized, foundedYear, SOURCE, filing.jurisdiction, filing.addressState);
          for (const field of ['id', 'name', 'name_normalized', 'status', 'company_scale', 'source_dataset']) record(id, field);
          if (foundedYear !== null) record(id, 'founded_year');
          if (filing.jurisdiction !== null) record(id, 'incorporation_jurisdiction');
          if (filing.addressState !== null) record(id, 'business_address_state');
          created.add(id); stats.companiesCreated++;
        }
      }
      mapping.run(id, SOURCE, cik); ids.set(cik, id);
    }
    const preserve = db.prepare('SELECT incorporation_jurisdiction, business_address_state FROM companies WHERE id=?');
    const geographyUpdated = new Set<string>();
    for (const [cik, filing] of byCik) {
      const id = ids.get(cik)!;
      if (created.has(id)) continue;
      const current = preserve.get(id) as { incorporation_jurisdiction: string | null; business_address_state: string | null };
      for (const [field, incoming, reason] of [
        ['incorporation_jurisdiction', filing.jurisdiction, 'jurisdiction_conflict'],
        ['business_address_state', filing.addressState, 'address_conflict'],
      ] as const) {
        if (incoming === null || current[field] === incoming) continue;
        if (current[field] !== null) { review.run(SOURCE, cik, id, reason, fetchedAt, incoming); continue; }
        db.prepare(`UPDATE companies SET ${field}=? WHERE id=?`).run(incoming, id);
        record(id, field);
        current[field] = incoming;
        geographyUpdated.add(id);
      }
    }
    const totals = new Map<string, { amount: number; numeric: boolean; year: number }>();
    for (const filing of latest.values()) {
      const id = ids.get(filing.cik)!;
      const total = totals.get(id) ?? { amount: 0, numeric: false, year: 0 };
      if (filing.amount !== null) { total.amount += filing.amount; total.numeric = true; }
      total.year = Math.max(total.year, Number(filing.date.slice(0, 4)));
      if (!Number.isFinite(total.amount)) throw new Error(`Funding total overflow for ${id}`);
      totals.set(id, total);
    }
    const getCompany = db.prepare('SELECT * FROM companies WHERE id=?');
    const getSource = db.prepare('SELECT source_dataset FROM provenance WHERE company_id=? AND field=?');
    for (const [id, total] of totals) {
      const row = getCompany.get(id)!;
      let changed = false;
      for (const [field, value] of [['total_funding_usd', total.numeric ? total.amount : null], ['last_funding_year', total.year]] as const) {
        if (row[field] !== null && getSource.get(id, field)?.source_dataset !== SOURCE) continue;
        if (row[field] !== value) {
          db.prepare(`UPDATE companies SET ${field}=? WHERE id=?`).run(value, id);
          record(id, field); changed = true;
        }
      }
      if (row.company_scale === 'unknown') {
        db.prepare("UPDATE companies SET company_scale='startup' WHERE id=?").run(id);
        record(id, 'company_scale'); changed = true;
      }
      if ((changed || geographyUpdated.has(id)) && !created.has(id)) stats.companiesUpdated++;
    }
    db.exec('COMMIT;');
  } catch (error) { db.exec('ROLLBACK;'); throw error; }
}

export async function main(args = process.argv.slice(2)) {
  const userAgent = requireUserAgent(); // Validate before any network, cache, or database access.
  const { values } = parseArgs({ args, options: { db: { type: 'string' }, 'raw-dir': { type: 'string' }, 'quarter': { type: 'string' } } });
  if (values.quarter && !/^20\d{2}q[1-4]$/u.test(values.quarter)) throw new Error('--quarter must look like 2015q1');
  const dbPath = resolve(values.db ?? resolve(PIPELINE, 'outcomes.db'));
  // Quarter-only verification must never truncate a production aggregate.
  if (values.quarter && (!values.db || dbPath === resolve(PIPELINE, 'outcomes.db') || existsSync(dbPath))) {
    throw new Error('--quarter requires an explicit, fresh disposable --db; use all quarters to update an existing database.');
  }
  const stats = newStats();
  const request = secClient(userAgent);
  let quarters = discoverQuarters((await request(DATASETS_URL)).toString('utf8'));
  if (values.quarter) {
    quarters = quarters.filter(item => item.quarter === values.quarter);
    if (!quarters.length) throw new Error(`SEC does not list quarter ${values.quarter}`);
  }
  const raw = resolve(values['raw-dir'] ?? resolve(PIPELINE, 'raw'));
  mkdirSync(raw, { recursive: true });
  const latest = new Map<string, Filing>();
  for (const { quarter, url } of quarters) {
    const path = resolve(raw, `${quarter}_d.zip`);
    let tables: Record<string, string>;
    if (existsSync(path)) { tables = readZip(readFileSync(path)); stats.zipsCached++; }
    else {
      const bytes = await request(url);
      tables = readZip(bytes); // Validate before publishing cache.
      writeFileSync(`${path}.tmp`, bytes); renameSync(`${path}.tmp`, path); stats.zipsDownloaded++;
    }
    collectLatest(latest, readFilings(tables, stats));
  }
  const existed = existsSync(dbPath);
  const db = new DatabaseSync(dbPath);
  try {
    db.exec('PRAGMA foreign_keys = ON;');
    if (!existed) db.exec(readFileSync(resolve(PIPELINE, 'schema.sql'), 'utf8'));
    ingest(db, latest, stats);
  } finally { db.close(); }
  console.log(JSON.stringify(stats, null, 2));
}
if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  main().catch(error => { console.error(`Form D import failed: ${(error as Error).message}`); process.exitCode = 1; });
}
