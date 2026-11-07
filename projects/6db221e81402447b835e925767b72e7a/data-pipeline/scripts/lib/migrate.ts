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
  db.exec(`CREATE TABLE IF NOT EXISTS financing_events (
    source_dataset TEXT NOT NULL,
    native_id TEXT NOT NULL,
    company_id TEXT REFERENCES companies(id),
    cik TEXT,
    submission_type TEXT,
    filing_date TEXT,
    amount_target REAL CHECK (amount_target IS NULL OR amount_target >= 0),
    amount_maximum REAL CHECK (amount_maximum IS NULL OR amount_maximum >= 0),
    amount_raised REAL CHECK (amount_raised IS NULL OR amount_raised >= 0),
    legal_status_form TEXT,
    reporting_terminated INTEGER NOT NULL DEFAULT 0 CHECK (reporting_terminated IN (0, 1)),
    fetched_at TEXT NOT NULL,
    PRIMARY KEY (source_dataset, native_id)
  )`);
  db.exec('CREATE INDEX IF NOT EXISTS financing_events_company_id ON financing_events(company_id)');
  db.exec(`CREATE TABLE IF NOT EXISTS legal_entity_events (
    source_dataset TEXT NOT NULL,
    native_id TEXT NOT NULL,
    company_id TEXT REFERENCES companies(id),
    lei TEXT NOT NULL,
    event_type TEXT NOT NULL,
    event_status TEXT,
    effective_date TEXT,
    recorded_date TEXT,
    fetched_at TEXT NOT NULL,
    PRIMARY KEY (source_dataset, native_id)
  )`);
  db.exec('CREATE INDEX IF NOT EXISTS legal_entity_events_company_id ON legal_entity_events(company_id)');
}
