import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { normalizeName } from './lib/normalize.ts';
import { rank } from './lib/status_precedence.ts';

const SOURCE = 'wikidata';
const pipeline = fileURLToPath(new URL('../', import.meta.url));
export const ENDPOINT = 'https://query.wikidata.org/sparql';
// Hotel, restaurant, pub, shop/store. Descendants are excluded too.
export const EXCLUDED_CLASSES = ['Q27686', 'Q11707', 'Q212198', 'Q213441'];
const prefixes = `PREFIX wd: <http://www.wikidata.org/entity/>
PREFIX wdt: <http://www.wikidata.org/prop/direct/>
PREFIX p: <http://www.wikidata.org/prop/>
PREFIX ps: <http://www.wikidata.org/prop/statement/>
PREFIX psv: <http://www.wikidata.org/prop/statement/value/>
PREFIX pq: <http://www.wikidata.org/prop/qualifier/>
PREFIX wikibase: <http://wikiba.se/ontology#>
PREFIX rdfs: <http://www.w3.org/2000/01/rdf-schema#>`;
type Binding = Record<string, { value: string }>;
type Value = string | number | null;
type Company = Record<string, Value>;
type Logger = (message: string) => void;
export type Counts = {
  classesScanned: number; classesExcluded: number; queriesIssued: number; queriesRetried: number;
  failedBatches: number; entitiesFetched: number; uniqueQids: number; matchedByQid: number;
  matchedByNameYear: number; created: number; updated: number; statusSetClosed: number;
  statusConflicts: number; skips: Record<string, number>;
};
export function newCounts(): Counts {
  return { classesScanned: 0, classesExcluded: 0, queriesIssued: 0, queriesRetried: 0,
    failedBatches: 0, entitiesFetched: 0, uniqueQids: 0, matchedByQid: 0,
    matchedByNameYear: 0, created: 0, updated: 0, statusSetClosed: 0, statusConflicts: 0, skips: {} };
}
function skip(counts: Counts, reason: string) { counts.skips[reason] = (counts.skips[reason] ?? 0) + 1; }
function qid(uri: string): string {
  const id = /(?:^|\/)Q([1-9]\d*)$/.exec(uri);
  if (!id) throw new Error(`Invalid entity URI: ${uri}`);
  return `Q${id[1]}`;
}
function values(ids: string[]): string { return ids.map(id => `wd:${qid(id)}`).join(' '); }
function chunks<T>(items: T[], size: number): T[][] {
  const result: T[][] = [];
  for (let i = 0; i < items.length; i += size) result.push(items.slice(i, i + size));
  return result;
}
class QueryError extends Error {
  retryable: boolean;
  constructor(message: string, retryable: boolean) { super(message); this.retryable = retryable; }
}
export function retryAfter(value: string | null, now = Date.now()): number {
  if (!value) return 0;
  if (/^\d+(?:\.\d+)?$/.test(value)) return Number(value) * 1000;
  const date = Date.parse(value);
  return Number.isFinite(date) ? Math.max(0, date - now) : 0;
}
export function queryClient(userAgent: string, counts: Counts, request: typeof fetch = fetch,
  sleep: (ms: number) => Promise<unknown> = delay) {
  if (!userAgent.trim()) throw new Error('WIKIDATA_USER_AGENT is required (include contact details)');
  return async (query: string): Promise<Binding[]> => {
    for (let attempt = 0; attempt < 4; attempt++) {
      let wait = 1000 * 2 ** attempt;
      try {
        counts.queriesIssued++;
        const response = await request(ENDPOINT, {
          method: 'POST', headers: { 'User-Agent': userAgent, Accept: 'application/sparql-results+json',
            'Content-Type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({ query: `${prefixes}\n${query}` }), signal: AbortSignal.timeout(55_000),
        });
        if (!response.ok) {
          wait = Math.max(wait, retryAfter(response.headers.get('Retry-After')));
          await response.body?.cancel();
          throw new QueryError(`WDQS HTTP ${response.status}`, response.status === 429 || response.status >= 500);
        }
        const data = await response.json();
        if (!Array.isArray(data?.results?.bindings)) throw new QueryError('Invalid SPARQL JSON result', false);
        return data.results.bindings;
      } catch (error) {
        if (attempt === 3 || (error instanceof QueryError && !error.retryable)) throw error;
        counts.queriesRetried++;
        await sleep(wait); // Bounded failure retry, never a refresh or scheduled scan.
      }
    }
    throw new Error('WDQS retries exhausted');
  };
}
export function discoveryQuery(classes: string[], cursor = '', pageSize = 500): string {
  return `SELECT DISTINCT ?c WHERE {
    VALUES ?k { ${values(classes)} }
    ?c wdt:P31 ?k ; wdt:P571 ?date .
    ${cursor ? `FILTER(STR(?c) > "http://www.wikidata.org/entity/${qid(cursor)}")` : ''}
  } ORDER BY ?c LIMIT ${pageSize}`;
}
export function detailQuery(ids: string[]): string {
  // UNION avoids a country × industry × dates × employee-statements cross product.
  return `SELECT ?c ?name ?excluded ?inception ?precision ?dissolved ?dissolvedPrecision
    ?industry ?industryName ?country ?employees ?employeeDate ?marketCap ?exchange WHERE {
    VALUES ?c { ${values(ids)} }
    OPTIONAL { ?c rdfs:label ?name FILTER(LANG(?name) = "en") }
    BIND(EXISTS { VALUES ?root { ${values(EXCLUDED_CLASSES)} }
      ?c wdt:P31/wdt:P279* ?root } AS ?excluded)
    {
      ?c p:P571 ?s . ?s a wikibase:BestRank ; psv:P571 ?v .
      ?v wikibase:timeValue ?inception ; wikibase:timePrecision ?precision .
    } UNION {
      ?c p:P576 ?d . ?d a wikibase:BestRank ; psv:P576 ?dv .
      ?dv wikibase:timeValue ?dissolved ; wikibase:timePrecision ?dissolvedPrecision .
    } UNION {
      ?c wdt:P452 ?industry . ?industry rdfs:label ?industryName FILTER(LANG(?industryName) = "en")
    } UNION { ?c wdt:P17/wdt:P298 ?country }
      UNION { ?c p:P1128 ?e . ?e a wikibase:BestRank ; ps:P1128 ?employees . OPTIONAL { ?e pq:P585 ?employeeDate } }
      UNION { ?c wdt:P2226 ?marketCap }
      UNION { ?c wdt:P414 ?exchange }
  }`;
}
function year(value: string | undefined): number | null {
  const match = value && /^([+-]?\d+)-\d\d-\d\dT/.exec(value);
  if (!match) return null;
  const result = Number(match[1]);
  return Number.isSafeInteger(result) ? result : null;
}
export function mapEntity(rows: Binding[], counts: Counts): Company | null {
  const text = (field: string) => rows.map(row => row[field]?.value).filter((v): v is string => v !== undefined);
  if (text('excluded').includes('true')) { skip(counts, 'excluded_entity'); return null; }
  const name = text('name').map(s => s.trim()).filter(Boolean).sort()[0];
  if (!name) { skip(counts, 'missing_english_label'); return null; }
  const normalized = normalizeName(name);
  if (!normalized) { skip(counts, 'empty_normalized_name'); return null; }
  const years = rows.filter(r => Number(r.precision?.value) >= 9).map(r => year(r.inception?.value)).filter((y): y is number => y !== null);
  if (!years.length) { skip(counts, 'imprecise_or_missing_inception'); return null; }
  const founded = Math.min(...years);
  const dissolution = rows.filter(r => Number(r.dissolvedPrecision?.value) >= 9).map(r => year(r.dissolved?.value)).filter((y): y is number => y !== null);
  let dissolved = dissolution.length ? Math.min(...dissolution) : null;
  if (dissolved !== null && dissolved < founded) { skip(counts, 'dissolved_before_founded'); dissolved = null; }
  const industries = rows.filter(r => r.industry && r.industryName).sort((a, b) =>
    Number(qid(a.industry.value).slice(1)) - Number(qid(b.industry.value).slice(1)) || a.industryName.value.localeCompare(b.industryName.value));
  const employeeRows = rows.filter(r => r.employees && Number.isFinite(Number(r.employees.value)) && Number(r.employees.value) >= 0);
  const dated = employeeRows.filter(r => r.employeeDate && Number.isFinite(Date.parse(r.employeeDate.value)));
  const latest = dated.length ? Math.max(...dated.map(r => Date.parse(r.employeeDate.value))) : null;
  const employeeValues = (latest === null ? employeeRows : dated.filter(r => Date.parse(r.employeeDate!.value) === latest)).map(r => Number(r.employees.value));
  const employees = employeeValues.length ? Math.max(...employeeValues) : null;
  return { name, name_normalized: normalized, founded_year: founded, dissolved_year: dissolved,
    industry: industries[0]?.industryName.value ?? null, country: text('country').filter(s => /^[A-Z]{3}$/.test(s)).sort()[0] ?? null,
    company_scale: text('exchange').length || text('marketCap').length ? 'public' : employees === null ? 'unknown' : employees >= 1000 ? 'enterprise' : 'smb' };
}

/** One transaction per entity; unchanged values and timestamps are never rewritten. */
export function writeEntity(db: DatabaseSync, id: string, facts: Company, counts: Counts, now: string, log: Logger) {
  const before = { ...counts, skips: { ...counts.skips } };
  db.exec('PRAGMA foreign_keys = ON');
  db.exec('BEGIN IMMEDIATE');
  try {
    const byName = db.prepare('SELECT * FROM companies WHERE name_normalized=? AND founded_year=?');
    let current = db.prepare(`SELECT c.* FROM companies c JOIN external_ids e ON c.id=e.company_id
      WHERE e.source_dataset=? AND e.native_id=?`).get(SOURCE, id) as Company | undefined;
    let collision = false;
    if (current) counts.matchedByQid++;
    else {
      const candidate = byName.get(facts.name_normalized, facts.founded_year) as Company | undefined;
      if (candidate && db.prepare('SELECT 1 FROM external_ids WHERE company_id=? AND source_dataset=? AND native_id<>?').get(candidate.id, SOURCE, id)) {
        collision = true; skip(counts, 'different_qid_collision'); log(`Collision ${id}: creating with NULL founded_year`);
      } else if (candidate) { current = candidate; counts.matchedByNameYear++; }
    }
    const writes: Company = {};
    if (!current) {
      current = { id: randomUUID() };
      Object.assign(writes, facts, { founded_year: collision ? null : facts.founded_year,
        source_dataset: SOURCE, status: facts.dissolved_year === null ? 'unknown' : 'closed',
        status_source: SOURCE, status_checked_at: now });
      const fields = Object.keys(writes);
      db.prepare(`INSERT INTO companies(id,${fields.join(',')}) VALUES (?,${fields.map(() => '?').join(',')})`).run(current.id, ...Object.values(writes));
      counts.created++;
      if (writes.status === 'closed') counts.statusSetClosed++;
    } else {
      const owners = new Map(db.prepare('SELECT field,source_dataset FROM provenance WHERE company_id=?').all(current.id).map(r => [r.field, r.source_dataset]));
      for (const field of ['industry', 'country', 'founded_year', 'dissolved_year']) {
        if ((owners.get(field) === SOURCE || current[field] === null) && current[field] !== facts[field]) writes[field] = facts[field];
      }
      if (current.source_dataset === SOURCE && owners.get('name') === SOURCE && current.name !== facts.name) {
        writes.name = facts.name; writes.name_normalized = facts.name_normalized;
      }
      if (current.company_scale === 'unknown' && facts.company_scale !== 'unknown') writes.company_scale = facts.company_scale;
      const next = { ...current, ...writes };
      const occupied = next.founded_year === null ? undefined : byName.get(next.name_normalized, next.founded_year) as Company | undefined;
      if (occupied && occupied.id !== current.id) {
        delete writes.founded_year; delete writes.name; delete writes.name_normalized;
        skip(counts, 'name_year_update_collision'); log(`Skipped name/year update ${id}: unique pair occupied`);
      }
      const founded = writes.founded_year !== undefined ? writes.founded_year : current.founded_year;
      const dissolved = writes.dissolved_year !== undefined ? writes.dissolved_year : current.dissolved_year;
      if (founded !== null && dissolved !== null && Number(dissolved) < Number(founded)) {
        // Never clear another source's dissolution to make a founding correction fit.
        if (writes.dissolved_year !== undefined) delete writes.dissolved_year;
        if (writes.founded_year !== undefined && current.dissolved_year !== null && Number(current.dissolved_year) < Number(founded)) delete writes.founded_year;
        skip(counts, 'existing_year_conflict');
      }
      const canClose = current.status_source !== 'yc_directory' && current.status_source !== 'sec_edgar_public'
        && (current.status === 'unknown' || rank(current.status_source as string | null) < rank(SOURCE));
      // A rejected dissolution must not close a company either.
      const effectiveFounded = writes.founded_year !== undefined ? writes.founded_year : current.founded_year;
      if (facts.dissolved_year !== null && (effectiveFounded === null || Number(facts.dissolved_year) >= Number(effectiveFounded))) {
        if (canClose && (current.status !== 'closed' || current.status_source !== SOURCE)) {
          Object.assign(writes, { status: 'closed', status_source: SOURCE, status_checked_at: now }); counts.statusSetClosed++;
        } else if (!canClose && current.status !== 'closed') counts.statusConflicts++;
      }
      const fields = Object.keys(writes);
      if (fields.length) {
        db.prepare(`UPDATE companies SET ${fields.map(f => `${f}=?`).join(',')} WHERE id=?`).run(...Object.values(writes), current.id);
        counts.updated++;
      }
    }
    db.prepare(`INSERT INTO external_ids(company_id,source_dataset,native_id) VALUES (?,?,?)
      ON CONFLICT(source_dataset,native_id) DO NOTHING`).run(current.id, SOURCE, id);
    const provenance = db.prepare(`INSERT INTO provenance(company_id,field,source_dataset,fetched_at) VALUES (?,?,?,?)
      ON CONFLICT(company_id,field) DO UPDATE SET source_dataset=excluded.source_dataset,fetched_at=excluded.fetched_at`);
    for (const field of Object.keys(writes)) provenance.run(current.id, field, SOURCE, now);
    db.exec('COMMIT');
  } catch (error) { db.exec('ROLLBACK'); Object.assign(counts, before); throw error; }
}

type Options = { userAgent?: string; dbPath?: string; request?: typeof fetch; sleep?: (ms: number) => Promise<unknown>;
  log?: Logger; now?: string; pageSize?: number; classBatchSize?: number; detailBatchSize?: number };
export async function main(options: Options = {}): Promise<Counts> {
  const counts = newCounts();
  const log = options.log ?? console.log;
  const query = queryClient(options.userAgent ?? process.env.WIKIDATA_USER_AGENT ?? '', counts, options.request, options.sleep);
  for (const size of [options.pageSize ?? 500, options.classBatchSize ?? 32, options.detailBatchSize ?? 50]) {
    if (!Number.isSafeInteger(size) || size < 1) throw new Error('Batch and page sizes must be positive integers');
  }
  let db: DatabaseSync | undefined;
  const seen = new Set<string>();
  const now = options.now ?? new Date().toISOString();
  const failed = (batch: string, error: unknown) => {
    counts.failedBatches++; log(`Failed batch ${batch}: ${error instanceof Error ? error.message : String(error)}`);
  };
  try {
    const classes = [...new Set((await query('SELECT DISTINCT ?k WHERE { ?k wdt:P279* wd:Q4830453 }')).map(r => qid(r.k.value)))].sort();
    const excluded = new Set((await query(`SELECT DISTINCT ?k WHERE { VALUES ?root { ${values(EXCLUDED_CLASSES)} } ?k wdt:P279* ?root }`)).map(r => qid(r.k.value)));
    const included = classes.filter(id => !excluded.has(id));
    counts.classesExcluded = classes.length - included.length;
    counts.classesScanned = included.length;
    const dbPath = options.dbPath ?? resolve(pipeline, 'outcomes.db');
    const missing = !existsSync(dbPath);
    db = new DatabaseSync(dbPath);
    db.exec('PRAGMA foreign_keys = ON');
    if (missing) db.exec(readFileSync(resolve(pipeline, 'schema.sql'), 'utf8'));
    async function details(ids: string[], context: string): Promise<void> {
      let rows: Binding[];
      try { rows = await query(detailQuery(ids)); }
      catch (error) {
        if (ids.length > 1 && !(error instanceof QueryError && !error.retryable)) {
          const half = Math.ceil(ids.length / 2);
          await details(ids.slice(0, half), context); await details(ids.slice(half), context); return;
        }
        failed(`${context} entities=${ids.join(',')}`, error); return;
      }
      const grouped = new Map<string, Binding[]>();
      for (const row of rows) {
        const id = qid(row.c.value);
        if (!ids.includes(id)) throw new Error(`Unexpected QID ${id} in detail result`);
        const group = grouped.get(id) ?? []; group.push(row); grouped.set(id, group);
      }
      for (const id of ids) {
        if (seen.has(id)) continue;
        const group = grouped.get(id);
        if (!group) { failed(`${context} entity=${id}`, 'missing detail result'); continue; }
        seen.add(id); counts.uniqueQids++;
        const facts = mapEntity(group, counts);
        if (facts) writeEntity(db!, id, facts, counts, now, log);
      }
    }
    async function scan(batch: string[], pageSize: number): Promise<void> {
      let cursor = '';
      for (;;) {
        let rows: Binding[];
        try { rows = await query(discoveryQuery(batch, cursor, pageSize)); }
        catch (error) {
          if (!(error instanceof QueryError && !error.retryable)) {
            if (batch.length > 1) {
              const half = Math.ceil(batch.length / 2);
              await scan(batch.slice(0, half), pageSize); await scan(batch.slice(half), pageSize); return;
            }
            if (pageSize > 1) { pageSize = Math.max(1, Math.floor(pageSize / 2)); continue; }
          }
          failed(`classes=${batch.join(',')} after=${cursor || 'start'}`, error); return;
        }
        if (!rows.length) return;
        const ids = rows.map(r => qid(r.c.value));
        const last = ids.at(-1)!;
        if (cursor && `http://www.wikidata.org/entity/${last}` <= `http://www.wikidata.org/entity/${cursor}`) throw new Error('Non-advancing WDQS page');
        counts.entitiesFetched += ids.length;
        for (const group of chunks(ids.filter(id => !seen.has(id)), options.detailBatchSize ?? 50)) await details(group, `classes=${batch.join(',')}`);
        cursor = last;
        if (rows.length < pageSize) return;
      }
    }
    for (const batch of chunks(included, options.classBatchSize ?? 32)) await scan(batch, options.pageSize ?? 500);
    if (counts.failedBatches) throw new Error(`${counts.failedBatches} failed batches; re-run to fill gaps`);
    return counts;
  } catch (error) {
    if (!db) failed('class discovery', error);
    throw error;
  } finally { db?.close(); log(`Wikidata ingestion counts: ${JSON.stringify(counts)}`); }
}
if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  main().catch(error => { console.error(`Wikidata ingestion failed: ${error instanceof Error ? error.message : String(error)}`); process.exitCode = 1; });
}
