import { createHash, randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { access, mkdir, readFile, writeFile, rename } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { normalizeName } from './lib/normalize.ts';

const SOURCE = 'sec_edgar_public';
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DAY = 86400000;
export interface Filing { cik: string; date: string; form: string; accession: string; url: string; items?: string[]; chapter?: 7 | 11; }
export interface CompanyEvidence { cik: string; name: string; sic: string; history: Filing[]; events: Filing[]; fetchedAt: string; }
export interface Outcome { status?: 'closed' | 'acquired'; date?: string; reason: string; }
export const canonicalCik = (value: string) => String(Number(value));
const periodic = (f: Filing) => /^(10-K|10-Q)(\/A)?$/.test(f.form);
const delisting = (f: Filing) => ['25', '25-NSE'].includes(f.form);
const deregistration = (f: Filing) => delisting(f) || /^15(?:-|$)/.test(f.form);
export function detectChapter(text: string): 7 | 11 | undefined {
  const plain = text.replace(/<[^>]*>/g, ' ').replace(/&(?:nbsp|#160|#xA0);/gi, ' ');
  return /\bchapter\s+7\b/i.test(plain) ? 7 : /\bchapter\s+11\b/i.test(plain) ? 11 : undefined;
}
export function extractItems(text: string): string[] {
  return [...new Set([...text.replace(/<[^>]*>/g, ' ').replace(/&(?:nbsp|#160);/gi, ' ').matchAll(/\bItem\s+(\d\.\d{2})\b/gi)].map(m => m[1]))];
}
export function classify(e: CompanyEvidence): Outcome {
  if (e.sic === '6770') return { reason: 'SPAC' };
  const outcomes: Required<Outcome>[] = [];
  let reason = 'unclassified';
  const bankruptcies = e.history.filter(f => f.form === '8-K' && f.items?.includes('1.03'));
  for (const f of e.events) {
    if (f.form === '8-K' && f.items?.includes('1.03')) {
      if (f.chapter === 7) outcomes.push({ status: 'closed', date: f.date, reason: 'chapter_7' });
      else if (f.chapter === 11) {
        const d = e.history.filter(h => deregistration(h) && h.date > f.date && !e.history.some(p => periodic(p) && p.date > h.date)).sort((a,b) => a.date.localeCompare(b.date))[0];
        if (d) outcomes.push({ status: 'closed', date: d.date, reason: 'chapter_11_deregistered' });
        else reason = 'chapter_11_not_closed';
      }
    } else if (delisting(f)) {
      const acquisition = e.history.filter(h => h.form === '8-K' && h.items?.some(i => ['2.01', '5.01'].includes(i)) && Math.abs(Date.parse(h.date) - Date.parse(f.date)) <= 90 * DAY).sort((a,b) => b.date.localeCompare(a.date))[0];
      if (acquisition) outcomes.push({ status: 'acquired', date: acquisition.date, reason: 'acquisition_delisting' });
      // Continuing reports exclude closure even if an earlier Chapter 11 exists.
      if (e.history.some(h => periodic(h) && h.date > f.date)) reason = 'still_filing';
      else if (bankruptcies.some(b => b.date < f.date)) outcomes.push({ status: 'closed', date: f.date, reason: 'bankruptcy_delisting' });
    }
  }
  // Latest evidence wins; acquisition wins an equal-date tie.
  outcomes.sort((a,b) => b.date.localeCompare(a.date) || (a.status === 'acquired' ? -1 : 1));
  return outcomes[0] ?? { reason };
}

/** Initial request plus about five retries. Each wait doubles and stays at or under 60 seconds. */
export const SEC_SERVER_ATTEMPTS = 6;
export function secBackoffMs(retry: number): number {
  return Math.min(1000 * 2 ** retry, 60_000);
}
export class SecThrottleError extends Error {}
export const isSecServerError = (error: unknown) => /^SEC HTTP 5\d\d:/.test(error instanceof Error ? error.message : String(error));

export class SecClient {
  private nextRequest = 0;
  private userAgent: string;
  private cacheDir: string;
  private refresh: boolean;
  constructor(userAgent: string, cacheDir = resolve(ROOT, 'raw/edgar_public'), refresh = false) {
    this.userAgent = userAgent; this.cacheDir = cacheDir; this.refresh = refresh;
    if (!userAgent.trim()) throw new Error('SEC_USER_AGENT is required (organization and contact email).');
  }
  async get(url: string): Promise<{ text: string; fetchedAt: string }> {
    const path = resolve(this.cacheDir, createHash('sha256').update(url).digest('hex') + '.json');
    if (!this.refresh) {
      try { const saved = JSON.parse(await readFile(path, 'utf8')); if (saved.url === url && typeof saved.text === 'string' && saved.fetchedAt) return saved; }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    }
    for (let attempt = 0; attempt < SEC_SERVER_ATTEMPTS; attempt++) {
      const slot = Math.max(Date.now(), this.nextRequest);
      this.nextRequest = slot + 150;
      const wait = slot - Date.now();
      if (wait > 0) await new Promise(r => setTimeout(r, wait)); // one-shot throttle, under 10 requests/second
      try {
        const response = await fetch(url, { headers: { 'User-Agent': this.userAgent, Accept: '*/*' }, signal: AbortSignal.timeout(60000) });
        if (response.status === 429 || response.status === 403) {
          await response.body?.cancel();
          throw new SecThrottleError(`SEC throttled HTTP ${response.status}: ${url}`);
        }
        if (!response.ok) {
          await response.body?.cancel();
          throw new Error(`SEC HTTP ${response.status}: ${url}`);
        }
        const result = { url, text: await response.text(), fetchedAt: new Date().toISOString() };
        await mkdir(this.cacheDir, { recursive: true });
        await writeFile(path + '.tmp', JSON.stringify(result));
        await rename(path + '.tmp', path);
        return result;
      } catch (error) {
        if (error instanceof SecThrottleError) throw error;
        const message = error instanceof Error ? error.message : String(error);
        const status = /^SEC HTTP (\d+)/.exec(message)?.[1];
        if (status && !status.startsWith('5')) throw error;
        if (attempt === SEC_SERVER_ATTEMPTS - 1) throw error;
        await new Promise(r => setTimeout(r, secBackoffMs(attempt)));
      }
    }
    throw new Error('Unreachable');
  }
}

export function parseFormIndex(text: string): Filing[] {
  const result: Filing[] = [];
  for (const line of text.split('\n')) {
    const m = line.match(/^(25(?:-NSE)?)\s+(.+?)\s+(\d+)\s+(\d{4}-\d{2}-\d{2})\s+(edgar\/data\/\S+\.txt)\s*$/);
    if (m) result.push({ form: m[1], cik: canonicalCik(m[3]), date: m[4], accession: m[5].split('/').pop()!.replace('.txt',''), url: 'https://www.sec.gov/Archives/' + m[5] });
  }
  return result;
}
interface SearchHit { _id: string; _source: { ciks: string[]; adsh: string; file_date: string; file_type: string; items?: string[] }; }
export async function searchBankruptcies(client: SecClient, start: string, end: string, cik?: string): Promise<Filing[]> {
  try {
    return await searchBankruptcyWindow(client, start, end, cik);
  } catch (error) {
    if (error instanceof SecThrottleError || !isSecServerError(error) || start === end) throw error;
    const mid = new Date(Math.floor((Date.parse(start) + Date.parse(end)) / (2 * DAY)) * DAY).toISOString().slice(0, 10);
    const next = new Date(Date.parse(mid) + DAY).toISOString().slice(0, 10);
    if (next > end) throw error;
    return [...await searchBankruptcies(client, start, mid, cik), ...await searchBankruptcies(client, next, end, cik)];
  }
}
async function searchBankruptcyWindow(client: SecClient, start: string, end: string, cik?: string): Promise<Filing[]> {
  const query = async (from: number) => {
    const params = new URLSearchParams({ forms: '8-K', dateRange: 'custom', startdt: start, enddt: end, from: String(from), size: '100' });
    // Item 1.03's heading is Bankruptcy or Receivership; retain both search terms.
    params.set('q', '"bankruptcy" OR "receivership"');
    if (cik) params.set('ciks', cik.padStart(10, '0'));
    const json = JSON.parse((await client.get('https://efts.sec.gov/LATEST/search-index?' + params)).text);
    if (json.timed_out || json._shards?.failed || !json.hits?.hits) throw new Error('Incomplete EDGAR search response');
    return json as { hits: { total: { value: number; relation: string }; hits: SearchHit[] } };
  };
  const first = await query(0);
  if (first.hits.total.value >= 10000 || first.hits.total.relation !== 'eq') {
    if (start === end) throw new Error(`EDGAR result cap reached for ${start}; refusing incomplete results`);
    const mid = new Date(Math.floor((Date.parse(start) + Date.parse(end)) / (2 * DAY)) * DAY).toISOString().slice(0,10);
    const next = new Date(Date.parse(mid) + DAY).toISOString().slice(0,10);
    return [...await searchBankruptcies(client, start, mid, cik), ...await searchBankruptcies(client, next, end, cik)];
  }
  const filings = new Map<string, Filing>();
  const add = (hits: SearchHit[]) => {
    for (const hit of hits) {
      const s = hit._source;
      if (s.file_type !== '8-K' || !s.items?.includes('1.03')) continue;
      // Multi-filer documents are attributed to every identified filer, never a guessed CIK.
      for (const rawCik of s.ciks) {
        const id = canonicalCik(rawCik);
        if (cik && id !== canonicalCik(cik)) continue;
        const doc = hit._id.slice(hit._id.indexOf(':') + 1);
        filings.set(id + ':' + s.adsh, { cik: id, date: s.file_date, form: '8-K', accession: s.adsh, items: s.items, url: `https://www.sec.gov/Archives/edgar/data/${id}/${s.adsh.replaceAll('-', '')}/${doc}` });
      }
    }
  };
  add(first.hits.hits);
  for (let from = 100; from < first.hits.total.value; from += 100) {
    const page = await query(from);
    if (!page.hits.hits.length) throw new Error('EDGAR search ended before reported total');
    add(page.hits.hits);
  }
  return [...filings.values()];
}
function fromColumns(cik: string, columns: Record<string, string[]>): Filing[] {
  if (!Array.isArray(columns.filingDate) || !Array.isArray(columns.form) || !Array.isArray(columns.accessionNumber)) throw new Error(`Incomplete submission history for CIK ${cik}`);
  return columns.filingDate.map((date, i) => ({ cik, date, form: columns.form[i], accession: columns.accessionNumber[i], url: columns.primaryDocument?.[i] ? `https://www.sec.gov/Archives/edgar/data/${cik}/${columns.accessionNumber[i].replaceAll('-', '')}/${columns.primaryDocument[i]}` : `https://www.sec.gov/Archives/edgar/data/${cik}/${columns.accessionNumber[i]}.txt` }));
}
export async function loadCompany(client: SecClient, cik: string, events: Filing[], asOf: string): Promise<CompanyEvidence> {
  const response = await client.get(`https://data.sec.gov/submissions/CIK${cik.padStart(10,'0')}.json`);
  const data = JSON.parse(response.text);
  let history = fromColumns(cik, data.filings.recent);
  for (const page of data.filings.files ?? []) {
    const columns = JSON.parse((await client.get('https://data.sec.gov/submissions/' + page.name)).text);
    history.push(...fromColumns(cik, columns));
  }
  const all = new Map(history.filter(f => f.date <= asOf).map(f => [f.accession, f]));
  for (const event of events) all.set(event.accession, event);
  history = [...all.values()];
  if (String(data.sic) === '6770') return { cik, name: data.name, sic: '6770', history, events, fetchedAt: response.fetchedAt };
  // A bounded-quarter run still needs earlier bankruptcy evidence for its delistings.
  if (events.some(delisting)) {
    const previous = await searchBankruptcies(client, '2001-01-01', asOf, cik);
    for (const f of previous) all.set(f.accession, f);
    history = [...all.values()];
  }
  const dels = history.filter(delisting);
  for (const f of history) {
    if (f.form !== '8-K') continue;
    const bankruptcy = f.items?.includes('1.03');
    const nearby = dels.some(d => Math.abs(Date.parse(d.date) - Date.parse(f.date)) <= 90 * DAY);
    if (bankruptcy || nearby) {
      const text = (await client.get(f.url)).text;
      f.items = f.items ?? extractItems(text);
      if (f.items.includes('1.03')) f.chapter = detectChapter(text);
    }
  }
  return { cik, name: data.name, sic: String(data.sic), history, events: events.map(f => all.get(f.accession)!), fetchedAt: response.fetchedAt };
}

export interface Counts { filings: Record<string, number>; classified: Record<string, number>; skipped: Record<string, number>; matched: Record<string, number>; ambiguous: number; created: number; updated: number; conflicts: number; yearCollisions: number; fetchFailures: number; }
export const newCounts = (): Counts => ({ filings: { '8-K 1.03': 0, '25': 0, '25-NSE': 0 }, classified: { closed: 0, acquired: 0, skipped: 0 }, skipped: {}, matched: { external_id: 0, formd_cik: 0, name: 0 }, ambiguous: 0, created: 0, updated: 0, conflicts: 0, yearCollisions: 0, fetchFailures: 0 });
export const isReportedFetchFailure = (error: unknown) => /^(?:SEC HTTP \d+|EDGAR |Incomplete EDGAR)/.test(error instanceof Error ? error.message : String(error));
const increment = (counts: Record<string, number>, reason: string) => { counts[reason] = (counts[reason] ?? 0) + 1; };
interface CompanyRow { id: string; name_normalized: string; founded_year: number | null; dissolved_year: number | null; status: string; status_source: string | null; company_scale: string; [key: string]: unknown; }
export function ingestCompanies(db: DatabaseSync, evidence: CompanyEvidence[], counts = newCounts(), log = console.log): Counts {
  db.exec('PRAGMA foreign_keys = ON; BEGIN IMMEDIATE;');
  try {
    for (const e of evidence) {
      const outcome = classify(e);
      if (!outcome.status) { counts.classified.skipped++; increment(counts.skipped, outcome.reason); continue; }
      counts.classified[outcome.status]++;
      const name = normalizeName(e.name);
      if (!name) { increment(counts.skipped, 'empty_name'); continue; }
      let row: CompanyRow | undefined;
      let ambiguousCik = false;
      for (const [source, path] of [[SOURCE, 'external_id'], ['sec_edgar_formd', 'formd_cik']]) {
        const matches = db.prepare('SELECT DISTINCT c.* FROM companies c JOIN external_ids e ON c.id=e.company_id WHERE e.source_dataset=? AND e.native_id IN (?, ?)').all(source, canonicalCik(e.cik), e.cik.padStart(10,'0')) as unknown as CompanyRow[];
        if (matches.length > 1) { log(JSON.stringify({ reason: 'ambiguous_cik', cik: e.cik, name: e.name, candidates: matches.map(m => m.id) })); counts.ambiguous++; ambiguousCik = true; break; }
        if (matches.length) { row = matches[0]; counts.matched[path]++; break; }
      }
      if (ambiguousCik) continue;
      if (!row) {
        const matches = db.prepare('SELECT * FROM companies WHERE name_normalized=?').all(name) as unknown as CompanyRow[];
        if (matches.length > 1) { counts.ambiguous++; log(JSON.stringify({ reason: 'ambiguous_name', cik: e.cik, name: e.name, candidates: matches.map(m => m.id) })); continue; }
        if (matches.length) { row = matches[0]; counts.matched.name++; }
      }
      const dates = e.history.map(f => f.date).filter(d => /^\d{4}-\d{2}-\d{2}$/.test(d)).sort();
      const year = dates.length ? Number(dates[0].slice(0,4)) : null;
      const fields: Record<string, string | number | null> = {};
      let id: string;
      if (!row) {
        id = randomUUID();
        Object.assign(fields, { id, name: e.name, name_normalized: name, founded_year: year, status: outcome.status, status_source: SOURCE, status_checked_at: e.fetchedAt, company_scale: 'public', source_dataset: SOURCE });
        const keys = Object.keys(fields);
        db.prepare(`INSERT INTO companies (${keys.join(',')}) VALUES (${keys.map(() => '?').join(',')})`).run(...Object.values(fields));
        counts.created++;
      } else {
        id = row.id;
        if (['unknown','operating'].includes(row.status) || row.status_source === SOURCE) {
          if (row.status !== outcome.status || row.status_source !== SOURCE) Object.assign(fields, { status: outcome.status, status_source: SOURCE, status_checked_at: e.fetchedAt });
        } else { counts.conflicts++; log(JSON.stringify({ reason: 'status_preserved', cik: e.cik, id, existing: row.status, incoming: outcome.status, source: row.status_source })); }
        if (['unknown','startup'].includes(row.company_scale)) fields.company_scale = 'public';
        if (row.founded_year === null && year !== null) {
          const collision = db.prepare('SELECT id FROM companies WHERE name_normalized=? AND founded_year=? AND id<>?').get(row.name_normalized, year, id);
          if (collision || (row.dissolved_year !== null && year > row.dissolved_year)) { counts.yearCollisions++; log(JSON.stringify({ reason: 'founded_year_constraint', cik: e.cik, id, year })); }
          else fields.founded_year = year;
        }
        const keys = Object.keys(fields);
        if (keys.length) { db.prepare(`UPDATE companies SET ${keys.map(k => k+'=?').join(',')} WHERE id=?`).run(...Object.values(fields), id); counts.updated++; }
      }
      db.prepare('INSERT INTO external_ids VALUES (?,?,?) ON CONFLICT(source_dataset,native_id) DO UPDATE SET company_id=excluded.company_id WHERE company_id<>excluded.company_id').run(id, SOURCE, canonicalCik(e.cik));
      for (const field of Object.keys(fields)) db.prepare('INSERT INTO provenance VALUES (?,?,?,?) ON CONFLICT(company_id,field) DO UPDATE SET source_dataset=excluded.source_dataset,fetched_at=excluded.fetched_at').run(id, field, SOURCE, e.fetchedAt);
    }
    db.exec('COMMIT;');
  } catch (error) { db.exec('ROLLBACK;'); throw error; }
  return counts;
}

/** One company at a time. Completed CIKs are skipped from company-status.json; a fetch failure does not roll back earlier commits. */
export async function ingestGrouped(db: DatabaseSync, groups: Iterable<[string, Filing[]]>, load: (cik: string, events: Filing[]) => Promise<CompanyEvidence>, cacheDir: string, counts = newCounts(), log = console.log): Promise<Counts> {
  await mkdir(cacheDir, { recursive: true });
  const path = resolve(cacheDir, 'company-status.json');
  let status: Record<string, { status: string; error?: string }> = {};
  try {
    const parsed = JSON.parse(await readFile(path, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('EDGAR company-status.json is unreadable');
    status = parsed;
  } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  const save = async () => { const temporary = `${path}.${process.pid}.tmp`; await writeFile(temporary, JSON.stringify(status)); await rename(temporary, path); };
  for (const [cik, events] of groups) {
    if (status[cik]?.status === 'done') continue;
    try {
      ingestCompanies(db, [await load(cik, events)], counts, log);
      status[cik] = { status: 'done' };
      await save();
    } catch (error) {
      if (!isReportedFetchFailure(error)) throw error;
      const message = error instanceof Error ? error.message : String(error);
      counts.fetchFailures++;
      status[cik] = { status: 'failed', error: message };
      await save();
      log(JSON.stringify({ reason: 'fetch_failed', cik, error: message }));
    }
  }
  return counts;
}

export async function main(args = process.argv.slice(2)): Promise<void> {
  const userAgent = process.env.SEC_USER_AGENT ?? '';
  if (!userAgent.trim()) throw new Error('SEC_USER_AGENT is required (organization and contact email).');
  const options: Record<string,string> = {};
  let refresh = false;
  for (let i=0; i<args.length; i++) {
    if (args[i] === '--refresh') { refresh = true; continue; }
    if (!['--db','--start','--end','--as-of','--cache'].includes(args[i]) || !args[i+1]) throw new Error('Usage: node ingest_edgar_public.ts [--db path] [--start YYYY-MM-DD] [--end YYYY-MM-DD] [--as-of YYYY-MM-DD] [--cache path] [--refresh]');
    options[args[i].slice(2)] = args[++i];
  }
  const today = new Date().toISOString().slice(0,10);
  const start = options.start ?? '2001-01-01', end = options.end ?? today, asOf = options['as-of'] ?? today;
  for (const date of [start,end,asOf]) if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || new Date(date).toISOString().slice(0,10) !== date) throw new Error('Dates must be valid YYYY-MM-DD');
  if (start < '2001-01-01' || start > end || end > asOf || asOf > today) throw new Error('Require 2001-01-01 <= start <= end <= as-of <= today');
  const dbPath = options.db ?? resolve(ROOT,'outcomes.db');
  await access(dbPath).catch(() => { throw new Error(`Database not found: ${dbPath}; initialize it from schema.sql first.`); });
  const check = new DatabaseSync(dbPath);
  try { check.exec('PRAGMA foreign_keys = ON;'); check.prepare('SELECT id FROM companies LIMIT 0').all(); } finally { check.close(); }
  const cacheDir = options.cache ?? resolve(ROOT, 'raw/edgar_public');
  const client = new SecClient(userAgent, cacheDir, refresh);
  const filings = await searchBankruptcies(client, start, end);
  for (let year = Number(start.slice(0,4)); year <= Number(end.slice(0,4)); year++) {
    for (let quarter=1; quarter<=4; quarter++) {
      const qstart = `${year}-${String(quarter*3-2).padStart(2,'0')}-01`;
      const qend = new Date(Date.UTC(year, quarter*3, 0)).toISOString().slice(0,10);
      if (qstart > end || qend < start) continue;
      filings.push(...parseFormIndex((await client.get(`https://www.sec.gov/Archives/edgar/full-index/${year}/QTR${quarter}/form.idx`)).text).filter(f => f.date >= start && f.date <= end));
    }
  }
  const counts = newCounts();
  const grouped = new Map<string,Filing[]>();
  for (const f of filings) { increment(counts.filings, f.form === '8-K' ? '8-K 1.03' : f.form); const list = grouped.get(f.cik) ?? []; list.push(f); grouped.set(f.cik,list); }
  console.log(JSON.stringify({ discovered: counts.filings, companies: grouped.size }));
  const db = new DatabaseSync(dbPath);
  try {
    db.exec('PRAGMA foreign_keys = ON;');
    await ingestGrouped(db, grouped, (cik, events) => loadCompany(client, cik, events, asOf), cacheDir, counts);
    console.log(JSON.stringify(counts, null, 2));
  } finally { db.close(); }
  if (counts.fetchFailures) throw new Error(`${counts.fetchFailures} EDGAR company fetches failed after retries; completed companies stay committed and cached responses are kept`);
}
if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) main().catch(error => { console.error(error.message); process.exitCode=1; });
