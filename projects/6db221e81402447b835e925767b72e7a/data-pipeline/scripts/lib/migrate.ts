import { DatabaseSync } from 'node:sqlite';

const REVIEW_TABLE = `CREATE TABLE IF NOT EXISTS identity_reviews (
  source_dataset TEXT NOT NULL,
  native_id TEXT NOT NULL,
  candidate_company_id TEXT NOT NULL REFERENCES companies(id),
  reason TEXT NOT NULL,
  recorded_at TEXT NOT NULL,
  detail TEXT,
  PRIMARY KEY (source_dataset, native_id, candidate_company_id, reason)
)`;

function columns(db: DatabaseSync, table: string): Set<string> {
  return new Set(db.prepare(`PRAGMA table_info(${table})`).all().map(row => String(row.name)));
}

/**
 * Idempotent upgrade for databases created before Form D's separate
 * jurisdiction and address columns. Does not rewrite company ids, drop
 * columns, or apply filings. A leftover `state` column from the unreleased
 * combined-token draft is ignored.
 */
export function migrate(db: DatabaseSync): void {
  const company = columns(db, 'companies');
  if (!company.has('incorporation_jurisdiction')) db.exec('ALTER TABLE companies ADD COLUMN incorporation_jurisdiction TEXT');
  if (!company.has('business_address_state')) db.exec('ALTER TABLE companies ADD COLUMN business_address_state TEXT');
  db.exec(REVIEW_TABLE);
  if (!columns(db, 'identity_reviews').has('detail')) db.exec('ALTER TABLE identity_reviews ADD COLUMN detail TEXT');
}
