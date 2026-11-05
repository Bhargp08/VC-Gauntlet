import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { mkdtempSync, writeFileSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { loadTags, main, readTaxonomy } from './load_tags.ts';

function fixture(t: { after: (fn: () => void) => void }) {
  const dir = mkdtempSync(resolve(tmpdir(), 'failure-tags-'));
  const dbPath = resolve(dir, 'outcomes.db');
  const db = new DatabaseSync(dbPath);
  db.exec(readFileSync(new URL('../schema.sql', import.meta.url), 'utf8'));
  db.prepare('INSERT INTO companies(id,name,name_normalized,status,source_dataset) VALUES (?,?,?,?,?)').run('id', 'Example', 'example', 'closed', 'test');
  const taxonomy = resolve(dir, 'taxonomy.json');
  writeFileSync(taxonomy, readFileSync(new URL('../taxonomy.json', import.meta.url)));
  const sources = resolve(dir, 'sources.json');
  writeFileSync(sources, JSON.stringify({ example: { company_id: 'id', source_url: 'https://example.com/retrospective' } }));
  const quote = 'We ran out of money and had to close.';
  writeFileSync(resolve(dir, 'example.txt'), `Intro.\n${quote}\nEnd.`);
  const draft = resolve(dir, 'tags_draft.jsonl');
  const logs: string[] = [];
  const options = { db: dbPath, taxonomy, sources, draft, texts: dir, log: (line: string) => logs.push(line) };
  const row = { company: 'Example', tag: 'ran out of capital', tag_type: 'final', source_quote: quote, source_url: 'https://example.com/retrospective' };
  const write = (rows: unknown[]) => writeFileSync(draft, rows.map(row => JSON.stringify(row)).join('\n') + '\n');
  t.after(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });
  return { db, taxonomy, sources, quote, draft, logs, options, row, write, dir };
}

test('seeds partial taxonomy, preserves descriptions, inserts verified evidence and deduplicates within/across runs', t => {
  const f = fixture(t);
  f.db.prepare('INSERT INTO taxonomy VALUES (?,?,?)').run('ran out of capital', 'final', 'Existing description');
  f.write([f.row, { ...f.row, company: 'example' }]);
  const result = loadTags(f.options);
  assert.equal(result.inserted, 1);
  assert.equal(result.duplicates, 1);
  assert.equal(result.verificationSkipped, 0);
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM taxonomy').get()?.n, 14);
  assert.equal(f.db.prepare('SELECT description FROM taxonomy WHERE tag=?').get('ran out of capital')?.description, 'Existing description');
  const stored = f.db.prepare('SELECT * FROM failure_tags').get();
  assert.equal(stored?.confidence, null);
  assert.equal(stored?.extracted_by, 'product-agent-manual-v1');
  assert.equal(stored?.source_quote, f.quote);
  assert.equal(loadTags(f.options).duplicates, 2);
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM failure_tags').get()?.n, 1);
});

test('logs malformed and unverifiable rows by reason without normalizing quotes', t => {
  const f = fixture(t);
  f.write([
    [], { ...f.row, tag_type: 'cause' }, { ...f.row, tag_type: 'root' },
    { ...f.row, tag: 'poor product-market fit' }, { ...f.row, source_quote: 'too short' },
    { ...f.row, company: 'Unknown' }, { ...f.row, source_url: 'https://wrong.example/' },
    { ...f.row, source_quote: f.quote.replaceAll(' ', '  ') }, f.row,
  ]);
  writeFileSync(f.draft, 'not json\n' + readFileSync(f.draft, 'utf8'));
  const result = loadTags(f.options);
  assert.equal(result.lines, 10);
  assert.equal(result.inserted, 1);
  assert.deepEqual(result.skipReasons, { invalid_json: 1, invalid_record: 1, invalid_tag_type: 1, unknown_taxonomy_pair: 2, quote_too_short: 1, company_unresolved: 1, source_url_mismatch: 1, quote_not_exact_substring: 1 });
  assert.equal(result.verificationSkipped, 9);
  assert.ok(f.logs.some(line => line.startsWith('Skipped line 1: invalid_json')));
});

test('rejects ambiguous source identity, stale status, missing text and unsafe slugs', t => {
  const f = fixture(t);
  f.write([f.row]);
  writeFileSync(f.sources, JSON.stringify({ example: { company_id: 'id', source_url: f.row.source_url }, alternate: { company_id: 'id', source_url: f.row.source_url } }));
  assert.equal(loadTags(f.options).skipReasons.company_ambiguous, 1);
  writeFileSync(f.sources, JSON.stringify({ example: { company_id: 'id', source_url: f.row.source_url } }));
  f.db.exec("UPDATE companies SET status='operating'");
  assert.equal(loadTags(f.options).skipReasons.company_not_closed, 1);
  f.db.exec("UPDATE companies SET status='closed'");
  rmSync(resolve(f.dir, 'example.txt'));
  assert.equal(loadTags(f.options).skipReasons.raw_text_unreadable, 1);
  writeFileSync(f.sources, JSON.stringify({ '../example': { company_id: 'id', source_url: f.row.source_url } }));
  assert.equal(loadTags(f.options).skipReasons.invalid_source_slug, 1);
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM failure_tags').get()?.n, 0);
});

test('invalid/missing taxonomy and missing drafts fail without writes; Step 0 works independently', t => {
  const f = fixture(t);
  for (const value of ['broken', '{}', '[]', '[{"tag":"x","tag_type":["root"],"description":"ok"}]', '[{"tag":"x","tag_type":"final","description":" "}]', '[{"tag":"x","tag_type":"final","description":"ok"},{"tag":"x","tag_type":"final","description":"ok"}]']) {
    writeFileSync(f.taxonomy, value);
    assert.throws(() => loadTags(f.options));
    assert.equal(f.db.prepare('SELECT count(*) AS n FROM taxonomy').get()?.n, 0);
  }
  rmSync(f.taxonomy);
  assert.throws(() => readTaxonomy(f.taxonomy), /ENOENT/);
  writeFileSync(f.taxonomy, readFileSync(new URL('../taxonomy.json', import.meta.url)));
  assert.throws(() => loadTags(f.options), /ENOENT/);
  const result = loadTags({ ...f.options, taxonomyOnly: true });
  assert.equal(result.inserted, 0);
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM taxonomy').get()?.n, 14);
  assert.throws(() => main(['--db']), /Usage/);
});

test('database failures roll back taxonomy and evidence together', t => {
  const f = fixture(t);
  f.write([f.row]);
  f.db.exec("CREATE TRIGGER reject_tag BEFORE INSERT ON failure_tags BEGIN SELECT RAISE(ABORT, 'test failure'); END");
  assert.throws(() => loadTags(f.options), /test failure/);
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM taxonomy').get()?.n, 0);
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM failure_tags').get()?.n, 0);
});

test('reports 20 newly inserted samples with canonical company names and exact quotes', t => {
  const f = fixture(t);
  const quotes = Array.from({ length: 21 }, (_, i) => `Evidence number ${i}: we ran out of capital.`);
  writeFileSync(resolve(f.dir, 'example.txt'), quotes.join('\n'));
  f.write(quotes.map(source_quote => ({ ...f.row, source_quote })));
  const result = loadTags(f.options);
  assert.equal(result.inserted, 21);
  assert.equal(result.samples.length, 20);
  assert.equal(f.logs.filter(line => line.startsWith('Inserted sample:')).length, 20);
  assert.equal(result.samples[0].company, 'Example');
  assert.equal(result.samples[0].source_quote, quotes[0]);
  assert.ok(f.logs.some(line => line.includes('"verificationSkipped":0')));
});

test('CLI through a symlinked directory runs instead of exiting silently', () => {
  const pipeline = fileURLToPath(new URL('../', import.meta.url));
  const root = mkdtempSync(resolve(tmpdir(), 'tags-link-'));
  const dbPath = resolve(root, 'outcomes.db');
  const db = new DatabaseSync(dbPath);
  db.exec(readFileSync(new URL('../schema.sql', import.meta.url), 'utf8'));
  db.close();
  const alias = resolve(root, 'linked');
  symlinkSync(pipeline, alias, 'dir');
  try {
    // Explicit directory alias reproduces macOS /tmp -> /private/tmp on Linux too.
    for (const directory of [alias, pipeline]) {
      const cli = spawnSync(process.execPath, [
        resolve(directory, 'scripts/load_tags.ts'),
        '--taxonomy-only', '--db', dbPath, '--taxonomy', resolve(pipeline, 'taxonomy.json'),
      ], { cwd: root, encoding: 'utf8' });
      assert.equal(cli.status, 0, cli.stderr);
      assert.ok(cli.stdout.trim(), `CLI must execute through ${directory}`);
      assert.match(cli.stdout, /Tag load summary/);
    }
    const check = new DatabaseSync(dbPath);
    try { assert.equal(check.prepare('SELECT count(*) AS n FROM taxonomy').get()?.n, 14); }
    finally { check.close(); }
  } finally { rmSync(root, { recursive: true, force: true }); }
});
