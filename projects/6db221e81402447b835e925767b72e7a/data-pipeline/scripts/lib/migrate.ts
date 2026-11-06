import { DatabaseSync } from 'node:sqlite';

/** Idempotent upgrade for databases created before state and identity_reviews existed. */
export function migrate(db: DatabaseSync): void {
  const columns = new Set(db.prepare('PRAGMA table_info(companies)').all().map(row => String(row.name)));
  if (!columns.has('state')) db.exec('ALTER TABLE companies ADD COLUMN state TEXT');
  db.exec(`CREATE TABLE IF NOT EXISTS identity_reviews (
    source_dataset TEXT NOT NULL,
    native_id TEXT NOT NULL,
    candidate_company_id TEXT NOT NULL REFERENCES companies(id),
    reason TEXT NOT NULL,
    recorded_at TEXT NOT NULL,
    PRIMARY KEY (source_dataset, native_id, candidate_company_id, reason)
  )`);
}
