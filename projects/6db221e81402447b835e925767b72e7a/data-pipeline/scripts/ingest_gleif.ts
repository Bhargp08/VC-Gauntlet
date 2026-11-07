// GLEIF LEI enrichment. CC0 data from the GLEIF Access Service.
// Links only when an explicitly allowed registration authority's registeredAs
// equals one existing SEC CIK. Entity status, lapsed renewal, and successor
// LEIs are stored as legal events and never change companies.status.
import { realpathSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { migrate } from './lib/migrate.ts';

export const SOURCE = 'gleif';
const CIK_SOURCES = ['sec_edgar_formd', 'sec_edgar_public', 'sec_edgar_formc'];
export type LeiRecord = {
  lei: string; legalName: string | null; jurisdiction: string | null;
  registeredAt: string | null; registeredAs: string | null;
  entityStatus: string | null; registrationStatus: string | null;
  nextRenewalDate: string | null; successorLei: string | null;
};
export type GleifStats = { linked: number; ambiguous: number; unmatched: number; events: number; statusWrites: number };

export function newGleifStats(): GleifStats {
  return { linked: 0, ambiguous: 0, unmatched: 0, events: 0, statusWrites: 0 };
}

export function parseLeiApiRecord(record: { id?: string; attributes?: Record<string, unknown> }): LeiRecord {
  const attributes = record.attributes ?? {};
  const entity = (attributes.entity ?? {}) as Record<string, unknown>;
  const legalName = entity.legalName as { name?: string } | undefined;
  const registeredAt = entity.registeredAt as { id?: string } | undefined;
  const registration = (attributes.registration ?? {}) as { status?: string; nextRenewalDate?: string };
  const successor = entity.successorEntity as { lei?: string } | undefined;
  return {
    lei: String(attributes.lei ?? record.id ?? ''), legalName: legalName?.name ?? null,
    jurisdiction: typeof entity.jurisdiction === 'string' ? entity.jurisdiction : null,
    registeredAt: registeredAt?.id ?? null, registeredAs: typeof entity.registeredAs === 'string' ? entity.registeredAs : null,
    entityStatus: typeof entity.status === 'string' ? entity.status : null,
    registrationStatus: registration.status ?? null, nextRenewalDate: registration.nextRenewalDate ?? null,
    successorLei: successor?.lei ?? null,
  };
}

function cikKeys(value: string): string[] {
  const digits = value.replace(/\D/gu, '');
  if (!digits || Number(digits) === 0) return [value];
  const canonical = String(Number(digits));
  return [...new Set([value, canonical, canonical.padStart(10, '0')])];
}

export function applyLei(db: DatabaseSync, record: LeiRecord, allowedAuthorities: ReadonlySet<string>, stats: GleifStats, fetchedAt = new Date().toISOString()): GleifStats {
  db.exec('PRAGMA foreign_keys = ON;');
  migrate(db);
  db.exec('BEGIN IMMEDIATE;');
  try {
    const beforeStatus = db.prepare('SELECT id, status, status_source FROM companies').all();
    let companyId: string | null = null;
    const authorityAllowed = record.registeredAt !== null && allowedAuthorities.has(record.registeredAt);
    if (!record.lei || !authorityAllowed || !record.registeredAs) stats.unmatched++;
    else {
      const keys = cikKeys(record.registeredAs);
      const matches = CIK_SOURCES.flatMap(source => keys.flatMap(key =>
        db.prepare('SELECT DISTINCT company_id AS id FROM external_ids WHERE source_dataset=? AND native_id=?').all(source, key) as { id: string }[]));
      const ids = [...new Set(matches.map(row => row.id))];
      if (ids.length === 1) {
        companyId = ids[0];
        stats.linked++;
        db.prepare(`INSERT INTO external_ids(company_id, source_dataset, native_id) VALUES (?, ?, ?)
          ON CONFLICT(source_dataset, native_id) DO NOTHING`).run(companyId, SOURCE, record.lei);
      } else if (ids.length > 1) {
        stats.ambiguous++;
        const review = db.prepare(`INSERT INTO identity_reviews(source_dataset, native_id, candidate_company_id, reason, recorded_at, detail)
          VALUES (?, ?, ?, 'ambiguous_lei', ?, ?) ON CONFLICT DO NOTHING`);
        for (const id of ids) review.run(SOURCE, record.lei, id, fetchedAt, record.registeredAs);
      } else stats.unmatched++;
    }
    if (companyId) {
      const insert = db.prepare(`INSERT INTO legal_entity_events(source_dataset, native_id, company_id, lei, event_type, event_status, effective_date, recorded_date, fetched_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(source_dataset, native_id) DO NOTHING`);
      const events: [string, string | null, string | null][] = [
        [`${record.lei}:entity_status`, 'entity_status', record.entityStatus],
        [`${record.lei}:registration_status`, 'registration_status', record.registrationStatus],
      ];
      if (record.successorLei) events.push([`${record.lei}:successor:${record.successorLei}`, 'successor_lei', record.successorLei]);
      for (const [nativeId, eventType, eventStatus] of events) {
        if (!eventStatus) continue;
        const exists = db.prepare('SELECT 1 FROM legal_entity_events WHERE source_dataset=? AND native_id=?').get(SOURCE, nativeId);
        insert.run(SOURCE, nativeId, companyId, record.lei, eventType, eventStatus, record.nextRenewalDate, null, fetchedAt);
        if (!exists) stats.events++;
      }
    }
    const afterStatus = db.prepare('SELECT id, status, status_source FROM companies').all();
    if (JSON.stringify(beforeStatus) !== JSON.stringify(afterStatus)) stats.statusWrites++;
    db.exec('COMMIT;');
    return stats;
  } catch (error) { db.exec('ROLLBACK;'); throw error; }
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  console.error('GLEIF import requires an explicit registration-authority allow-list. No SEC authority id was verified, so this command does not read a golden copy or write the database.');
  process.exitCode = 1;
}
