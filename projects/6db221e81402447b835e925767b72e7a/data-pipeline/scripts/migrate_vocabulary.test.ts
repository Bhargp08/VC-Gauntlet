import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { migrateVocabulary, outOfVocabulary } from './migrate_vocabulary.ts';

function database() {
  const db = new DatabaseSync(':memory:');
  db.exec(readFileSync(new URL('../schema.sql', import.meta.url), 'utf8'));
  return db;
}

test('out-of-vocabulary industry rows stop the migration before any change', () => {
  const db = database();
  try {
    db.prepare(`INSERT INTO companies(id, name, name_normalized, industry, source_dataset) VALUES ('b2b','B2B Co','b2b co','B2B','wikidata'), ('consumer','Consumer Co','consumer co','Consumer','wikidata')`).run();
    const before = db.prepare('PRAGMA table_info(companies)').all().map((row: { name: string }) => row.name);
    assert.throws(() => migrateVocabulary(db), /Refusing vocabulary migration: 2 industry/);
    assert.deepEqual(db.prepare('PRAGMA table_info(companies)').all().map((row: { name: string }) => row.name), before);
    assert.equal(db.prepare("SELECT industry FROM companies WHERE id='b2b'").get()!.industry, 'B2B');
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM taxonomy_label_audit").get()!.n, 0);
    const counts = outOfVocabulary(db);
    assert.deepEqual(counts.industry.map(row => row.value), ['B2B', 'Consumer']);
  } finally { db.close(); }
});

test('a clean database moves a YC batch year out of founded_year and records both old labels', () => {
  const db = database();
  try {
    db.prepare(`INSERT INTO companies(id, name, name_normalized, founded_year, industry, source_dataset) VALUES ('yc','Acme','acme',2014,'Software','yc_directory')`).run();
    db.prepare(`INSERT INTO provenance(company_id, field, source_dataset, fetched_at) VALUES ('yc','founded_year','yc_directory','2026-01-01')`).run();
    db.prepare(`INSERT INTO taxonomy(tag, tag_type, description) VALUES ('poor PMF','root','old'), ('no market need','root','kept')`).run();
    db.prepare(`INSERT INTO failure_tags(company_id, tag, tag_type, source_quote, source_url, extracted_by) VALUES ('yc','poor PMF','root','quote of at least twenty chars','https://example.test','test')`).run();
    migrateVocabulary(db);
    const company = db.prepare('SELECT founded_year, yc_batch_year, industry FROM companies').get()!;
    assert.equal(company.founded_year, null);
    assert.equal(company.yc_batch_year, 2014);
    assert.equal(company.industry, 'Software');
    assert.equal(db.prepare("SELECT tag FROM failure_tags").get()!.tag, 'no market need');
    const notes = db.prepare('SELECT old_tag, new_tag, note FROM taxonomy_label_audit ORDER BY old_tag').all() as { old_tag: string; new_tag: string; note: string }[];
    assert.deepEqual(notes.map(row => [row.old_tag, row.new_tag]), [['no market need', 'no market need'], ['poor PMF', 'no market need']]);
    assert.ok(notes.every(row => row.note.includes('poor PMF') && row.note.includes('no market need')));
  } finally { db.close(); }
});
