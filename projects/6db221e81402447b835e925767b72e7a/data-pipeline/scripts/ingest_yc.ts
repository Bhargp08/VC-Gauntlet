import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { normalizeName } from './lib/normalize.ts';
import { canWriteStatus } from './lib/status_precedence.ts';

export const DIRECTORY_URL = 'https://yc-oss.github.io/api/companies/all.json';
const SOURCE = 'yc_directory';
const pipeline = fileURLToPath(new URL('../', import.meta.url));
type Company = Record<string, string | number | null>;
type Logger = (message: string) => void;
export type Counts = {
  fetched: number; matchedByExternalId: number; matchedByNameYear: number;
  created: number; statusChanged: number; fieldsFilled: number;
  unchanged: number; collisions: number; skipped: number;
  skipReasons: Record<string, number>;
};

export function batchYear(batch: unknown): number | null {
  if (typeof batch !== 'string') return null;
  const match = /^(?:Winter|Spring|Summer|Fall)\s+(\d{4})$/i.exec(batch.trim());
  return match ? Number(match[1]) : null;
}

export function mapStatus(status: unknown): string {
  switch (status) {
    case 'Active': case 'Public': return 'operating';
    case 'Inactive': return 'closed';
    case 'Acquired': return 'acquired';
    default: return 'unknown';
  }
}

/** A single successful fetch; only failed attempts trigger bounded retries. */
export async function fetchDirectory(
  request: typeof fetch = fetch,
  backoff: (ms: number) => Promise<unknown> = delay,
): Promise<unknown[]> {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const response = await request(DIRECTORY_URL, { signal: AbortSignal.timeout(30_000) });
      if (!response.ok) throw new Error(`YC directory HTTP ${response.status}`);
      const data: unknown = await response.json();
      if (!Array.isArray(data)) throw new Error('YC directory must be a JSON array');
      return data;
    } catch (error) {
      if (attempt === 2) throw error;
      await backoff(500 * 2 ** attempt);
    }
  }
  throw new Error('YC directory fetch failed');
}

/** Caller owns initialization/closing; all source writes commit atomically. */
export function ingestDirectory(db: DatabaseSync, records: unknown[], now = new Date().toISOString(), log: Logger = console.log): Counts {
  db.exec('PRAGMA foreign_keys = ON');
  const counts: Counts = { fetched: records.length, matchedByExternalId: 0, matchedByNameYear: 0, created: 0, statusChanged: 0, fieldsFilled: 0, unchanged: 0, collisions: 0, skipped: 0, skipReasons: {} };
  const byId = db.prepare('SELECT c.* FROM companies c JOIN external_ids e ON c.id=e.company_id WHERE e.source_dataset=? AND e.native_id=?');
  const byName = db.prepare('SELECT * FROM companies WHERE name_normalized=? AND founded_year=?');
  const otherYC = db.prepare('SELECT native_id FROM external_ids WHERE company_id=? AND source_dataset=? AND native_id<>? LIMIT 1');
  const mapping = db.prepare('INSERT INTO external_ids(company_id, source_dataset, native_id) VALUES (?, ?, ?) ON CONFLICT(source_dataset, native_id) DO NOTHING');
  const provenance = db.prepare('INSERT INTO provenance(company_id, field, source_dataset, fetched_at) VALUES (?, ?, ?, ?) ON CONFLICT(company_id, field) DO UPDATE SET source_dataset=excluded.source_dataset, fetched_at=excluded.fetched_at');
  const seen = new Set<string>();
  db.exec('BEGIN IMMEDIATE');
  try {
    for (const raw of records) {
      const record = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
      const nativeId = String(record.id ?? '');
      const name = typeof record.name === 'string' ? record.name.trim() : '';
      const normalized = normalizeName(name);
      const skip = (reason: string) => {
        counts.skipped++;
        counts.skipReasons[reason] = (counts.skipReasons[reason] ?? 0) + 1;
        log(`Skipped YC ${nativeId} ${JSON.stringify(name)}: ${reason}`);
      };
      if (!Number.isSafeInteger(record.id) || Number(record.id) <= 0) { skip('invalid numeric id'); continue; }
      if (!normalized) { skip('missing normalized name'); continue; }
      if (seen.has(nativeId)) { skip('duplicate native id'); continue; }
      seen.add(nativeId);
      const year = batchYear(record.batch);
      const industry = typeof record.industry === 'string' && record.industry.trim() && record.industry.trim() !== 'Unspecified' ? record.industry.trim() : null;
      const status = mapStatus(record.status);
      const scale = record.status === 'Public' ? 'public' : 'startup';
      let company = byId.get(SOURCE, nativeId) as Company | undefined;
      const externalMatch = Boolean(company);
      let collision = false;
      if (company) counts.matchedByExternalId++;
      else if (year !== null) {
        const candidate = byName.get(normalized, year) as Company | undefined;
        if (candidate && otherYC.get(candidate.id, SOURCE, nativeId)) collision = true;
        else if (candidate) { company = candidate; counts.matchedByNameYear++; }
      }
      const writes: Company = {};
      if (!company) {
        company = { id: randomUUID() };
        Object.assign(writes, { name, name_normalized: normalized, industry, yc_batch_year: collision ? null : year, status, status_source: SOURCE, status_checked_at: now, company_scale: scale, source_dataset: SOURCE });
        const fields = Object.keys(writes);
        db.prepare(`INSERT INTO companies(id, ${fields.join(',')}) VALUES (?, ${fields.map(() => '?').join(',')})`).run(company.id, ...Object.values(writes));
        counts.created++;
        counts.statusChanged++;
      } else {
        if (canWriteStatus(company.status_source as string | null, SOURCE) && (company.status !== status || company.status_source !== SOURCE || company.status_checked_at === null)) {
          Object.assign(writes, { status, status_source: SOURCE, status_checked_at: now });
          counts.statusChanged++;
        }
        if (company.industry === null && industry !== null) { writes.industry = industry; counts.fieldsFilled++; }
        if (company.yc_batch_year === null && year !== null) {
          const occupied = byName.get(company.name_normalized, year) as Company | undefined;
          if (occupied && occupied.id !== company.id) collision = true;
          else if (company.dissolved_year !== null && Number(company.dissolved_year) < year) {
            log(`YC ${nativeId} ${JSON.stringify(name)}: batch year exceeds dissolved year; yc_batch_year left NULL`);
          } else { writes.yc_batch_year = year; counts.fieldsFilled++; }
        }
        if (company.company_scale === 'unknown') { writes.company_scale = scale; counts.fieldsFilled++; }
        const fields = Object.keys(writes);
        if (fields.length) db.prepare(`UPDATE companies SET ${fields.map(field => `${field}=?`).join(',')} WHERE id=?`).run(...Object.values(writes), company.id);
        else if (externalMatch) counts.unchanged++;
      }
      if (collision) {
        counts.collisions++;
        log(`Collision YC ${nativeId} ${JSON.stringify(name)}: name/year belongs to another company; founded_year left NULL`);
      }
      mapping.run(company.id, SOURCE, nativeId);
      for (const field of Object.keys(writes)) provenance.run(company.id, field, SOURCE, now);
    }
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
  log(`YC ingestion counts: ${JSON.stringify(counts)}`);
  return counts;
}

export async function main(dbPath = resolve(pipeline, 'outcomes.db')): Promise<Counts> {
  // Fetch completely before opening/creating the database: failure writes nothing.
  const records = await fetchDirectory();
  const missing = !existsSync(dbPath);
  const db = new DatabaseSync(dbPath);
  try {
    db.exec('PRAGMA foreign_keys = ON');
    if (missing) db.exec(readFileSync(resolve(pipeline, 'schema.sql'), 'utf8'));
    return ingestDirectory(db, records);
  } finally { db.close(); }
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  main().catch(error => { console.error(`YC ingestion failed: ${error instanceof Error ? error.message : String(error)}`); process.exitCode = 1; });
}
