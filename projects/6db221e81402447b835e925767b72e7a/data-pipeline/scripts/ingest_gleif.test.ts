import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { applyLei, newGleifStats, parseLeiApiRecord, type LeiRecord } from './ingest_gleif.ts';

function database() {
  const db = new DatabaseSync(':memory:');
  db.exec(readFileSync(new URL('../schema.sql', import.meta.url), 'utf8'));
  db.exec("INSERT INTO companies(id,name,name_normalized,status,status_source,source_dataset) VALUES ('existing','Apple','apple','operating','yc_directory','yc_directory')");
  db.exec("INSERT INTO external_ids VALUES ('existing','sec_edgar_public','320193')");
  return db;
}
function record(overrides: Partial<LeiRecord> = {}): LeiRecord {
  return { lei: 'LEI1', legalName: 'Apple Inc.', jurisdiction: 'US-DE', registeredAt: 'RA_SEC', registeredAs: '320193',
    entityStatus: 'INACTIVE', registrationStatus: 'LAPSED', nextRenewalDate: '2020-01-01T00:00:00Z', successorLei: 'LEI2', ...overrides };
}

test('an allowed authority links one CIK and does not relabel the company', () => {
  const db = database();
  try {
    const stats = newGleifStats();
    applyLei(db, record(), new Set(['RA_SEC']), stats, '2026-01-01T00:00:00.000Z');
    assert.equal(stats.linked, 1);
    assert.equal(stats.statusWrites, 0);
    assert.equal(db.prepare('SELECT status, status_source FROM companies').get()!.status, 'operating');
    assert.equal(db.prepare("SELECT native_id FROM external_ids WHERE source_dataset='gleif'").get()!.native_id, 'LEI1');
    const events = db.prepare('SELECT event_type, event_status FROM legal_entity_events ORDER BY event_type').all() as { event_type: string; event_status: string }[];
    assert.deepEqual(events.map(row => row.event_type), ['entity_status', 'registration_status', 'successor_lei']);
    assert.equal(events.find(row => row.event_type === 'registration_status')!.event_status, 'LAPSED');
    const again = newGleifStats();
    applyLei(db, record(), new Set(['RA_SEC']), again, '2026-02-01T00:00:00.000Z');
    assert.equal(again.events, 0);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM legal_entity_events').get()!.n, 3);
  } finally { db.close(); }
});

test('a registeredAs value is not a CIK unless the authority is allowed', () => {
  const db = database();
  try {
    const stats = newGleifStats();
    applyLei(db, record({ registeredAt: 'RA000598', registeredAs: '320193' }), new Set(), stats);
    assert.equal(stats.unmatched, 1);
    assert.equal(stats.linked, 0);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM external_ids WHERE source_dataset='gleif'").get()!.n, 0);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM legal_entity_events').get()!.n, 0);
    assert.equal(db.prepare('SELECT status FROM companies').get()!.status, 'operating');
  } finally { db.close(); }
});

test('two CIK matches stay unmerged', () => {
  const db = database();
  try {
    db.exec("INSERT INTO companies(id,name,name_normalized,source_dataset) VALUES ('other','Other','other','yc_directory')");
    db.exec("INSERT INTO external_ids VALUES ('other','sec_edgar_formd','320193')");
    const stats = newGleifStats();
    applyLei(db, record(), new Set(['RA_SEC']), stats);
    assert.equal(stats.ambiguous, 1);
    assert.equal(stats.linked, 0);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM identity_reviews').get()!.n, 2);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM legal_entity_events').get()!.n, 0);
  } finally { db.close(); }
});

test('API record parsing keeps successor and registration separate from a company outcome', () => {
  const parsed = parseLeiApiRecord({ id: 'LEI1', attributes: { lei: 'LEI1', entity: { legalName: { name: 'Apple Inc.' }, status: 'ACTIVE', jurisdiction: 'US-DE',
    registeredAt: { id: 'RA000598' }, registeredAs: '806592', successorEntity: { lei: null } }, registration: { status: 'ISSUED', nextRenewalDate: '2027-03-08T17:27:20Z' } } });
  assert.equal(parsed.registeredAt, 'RA000598');
  assert.equal(parsed.registeredAs, '806592');
  assert.equal(parsed.registrationStatus, 'ISSUED');
  assert.equal(parsed.successorLei, null);
});

test('CLI refuses a golden-copy load without a verified authority', () => {
  const cli = spawnSync(process.execPath, [new URL('./ingest_gleif.ts', import.meta.url).pathname], { encoding: 'utf8' });
  assert.equal(cli.status, 1);
  assert.match(cli.stderr, /registration-authority allow-list/);
});
