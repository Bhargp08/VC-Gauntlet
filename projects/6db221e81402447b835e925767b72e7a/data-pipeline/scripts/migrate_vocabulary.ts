import { DatabaseSync } from 'node:sqlite';

export const INDUSTRIES = ['Software', 'Consumer Products', 'Media', 'Energy', 'Transportation', 'Healthcare', 'Fintech', 'Industrials', 'Real Estate and Construction', 'Education', 'Government'];
export const BUSINESS_MODELS = ['saas', 'marketplace', 'e-commerce', 'hardware', 'services', 'api', 'advertising', 'subscription'];
export const CUSTOMER_TYPES = ['B2B', 'B2C', 'B2B2C', 'B2G'];
export const KEPT_TAG = 'no market need';
export const MERGED_TAG = 'poor PMF';

export type VocabularyCounts = { industry: { value: string; n: number }[]; business_model: { value: string; n: number }[] };

const list = (values: string[]) => values.map(value => `'${value.replaceAll("'", "''")}'`).join(', ');

export function outOfVocabulary(db: DatabaseSync): VocabularyCounts {
  const industry = db.prepare(`SELECT industry AS value, COUNT(*) AS n FROM companies
    WHERE industry IS NOT NULL AND industry NOT IN (${list(INDUSTRIES)}) GROUP BY industry ORDER BY n DESC, industry`).all() as { value: string; n: number }[];
  const business_model = db.prepare(`SELECT business_model AS value, COUNT(*) AS n FROM companies
    WHERE business_model IS NOT NULL AND business_model NOT IN (${list(BUSINESS_MODELS)}) GROUP BY business_model ORDER BY n DESC, business_model`).all() as { value: string; n: number }[];
  return { industry, business_model };
}

/** Adds vocabulary columns and merges the two market labels. Refuses, and changes nothing, when a company value is outside the frozen lists. */
export function migrateVocabulary(db: DatabaseSync): void {
  db.exec('PRAGMA foreign_keys = ON; BEGIN IMMEDIATE;');
  try {
    const offenders = outOfVocabulary(db);
    const industryRows = offenders.industry.reduce((sum, row) => sum + row.n, 0);
    const modelRows = offenders.business_model.reduce((sum, row) => sum + row.n, 0);
    if (industryRows || modelRows) {
      throw new Error(`Refusing vocabulary migration: ${industryRows} industry and ${modelRows} business_model values are outside the frozen lists. Nothing was changed.`);
    }
    const company = new Set(db.prepare('PRAGMA table_info(companies)').all().map((row: { name: string }) => row.name));
    if (!company.has('yc_batch_year')) db.exec('ALTER TABLE companies ADD COLUMN yc_batch_year INTEGER');
    if (!company.has('customer_type')) db.exec(`ALTER TABLE companies ADD COLUMN customer_type TEXT CHECK (customer_type IS NULL OR customer_type IN (${list(CUSTOMER_TYPES)}))`);
    db.exec(`CREATE TABLE IF NOT EXISTS field_changes (
      company_id TEXT NOT NULL REFERENCES companies(id), field TEXT NOT NULL, old_value TEXT, new_value TEXT,
      source_dataset TEXT NOT NULL, source_url TEXT, evidence_url TEXT, recorded_at TEXT NOT NULL)`);
    db.exec('CREATE INDEX IF NOT EXISTS field_changes_company_id ON field_changes(company_id)');
    db.exec(`CREATE TABLE IF NOT EXISTS taxonomy_label_audit (
      old_tag TEXT NOT NULL, old_tag_type TEXT NOT NULL, new_tag TEXT NOT NULL, new_tag_type TEXT NOT NULL, note TEXT NOT NULL,
      PRIMARY KEY (old_tag, old_tag_type))`);
    db.prepare(`INSERT INTO taxonomy_label_audit(old_tag, old_tag_type, new_tag, new_tag_type, note) VALUES (?, 'root', ?, 'root', ?)
      ON CONFLICT DO NOTHING`).run(MERGED_TAG, KEPT_TAG, `Remapped '${MERGED_TAG}' to '${KEPT_TAG}'. The kept label remains '${KEPT_TAG}'.`);
    db.prepare(`INSERT INTO taxonomy_label_audit(old_tag, old_tag_type, new_tag, new_tag_type, note) VALUES (?, 'root', ?, 'root', ?)
      ON CONFLICT DO NOTHING`).run(KEPT_TAG, KEPT_TAG, `Kept '${KEPT_TAG}' as the merged market label. '${MERGED_TAG}' was the other old label.`);
    const hasTags = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='failure_tags'").get();
    if (hasTags) db.prepare("UPDATE failure_tags SET tag=? WHERE tag=? AND tag_type='root'").run(KEPT_TAG, MERGED_TAG);
    const hasTaxonomy = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='taxonomy'").get();
    if (hasTaxonomy) db.prepare("DELETE FROM taxonomy WHERE tag=? AND tag_type='root'").run(MERGED_TAG);
    // Batch years that YC itself wrote move out of founded_year. A different source's year is left in place.
    const ycYears = db.prepare(`SELECT p.company_id AS id, c.founded_year AS year FROM provenance p
      JOIN companies c ON c.id=p.company_id WHERE p.field='founded_year' AND p.source_dataset='yc_directory' AND c.founded_year IS NOT NULL`).all() as { id: string; year: number }[];
    const move = db.prepare('UPDATE companies SET yc_batch_year=?, founded_year=NULL WHERE id=? AND founded_year=?');
    for (const row of ycYears) move.run(row.year, row.id, row.year);
    db.exec('COMMIT;');
  } catch (error) {
    db.exec('ROLLBACK;');
    throw error;
  }
}
