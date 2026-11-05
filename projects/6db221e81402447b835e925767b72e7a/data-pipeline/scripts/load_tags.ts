import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const pipeline = fileURLToPath(new URL('../', import.meta.url));
type Row = Record<string, unknown>;
type Logger = (message: string) => void;
export type Options = { db?: string; taxonomy?: string; sources?: string; draft?: string; texts?: string; taxonomyOnly?: boolean; log?: Logger };
export type Summary = { lines: number; inserted: number; verificationSkipped: number; duplicates: number; skipReasons: Record<string, number>; samples: Row[] };
function object(value: unknown): value is Row { return value !== null && typeof value === 'object' && !Array.isArray(value); }
function nonempty(value: unknown): value is string { return typeof value === 'string' && value.trim().length > 0; }
function pair(tag: unknown, type: unknown): string { return JSON.stringify([tag, type]); }

/** Validate the whole vocabulary before opening a transaction; never partially seed it. */
export function readTaxonomy(path: string): Row[] {
  const rows: unknown = JSON.parse(readFileSync(path, 'utf8'));
  if (!Array.isArray(rows) || rows.length === 0) throw new Error('Invalid taxonomy: expected a nonempty array');
  const seen = new Set<string>();
  for (const row of rows) {
    if (!object(row) || !nonempty(row.tag) || (row.tag_type !== 'root' && row.tag_type !== 'final') || !nonempty(row.description)) {
      throw new Error('Invalid taxonomy: each row requires tag, root/final tag_type, and description');
    }
    const key = pair(row.tag, row.tag_type);
    if (seen.has(key)) throw new Error('Invalid taxonomy: duplicate tag/type pair');
    seen.add(key);
  }
  return rows;
}

/** A missing draft fails explicitly; --taxonomy-only performs Step 0 independently. */
export function loadTags(options: Options = {}): Summary {
  const log = options.log ?? console.log;
  const taxonomy = readTaxonomy(options.taxonomy ?? resolve(pipeline, 'taxonomy.json'));
  const texts = options.texts ?? resolve(pipeline, 'raw/postmortems');
  let sources: Row = {};
  let draft = '';
  if (!options.taxonomyOnly) {
    const parsed: unknown = JSON.parse(readFileSync(options.sources ?? resolve(texts, 'sources.json'), 'utf8'));
    if (!object(parsed)) throw new Error('Invalid sources: expected a slug-keyed object');
    sources = parsed;
    draft = readFileSync(options.draft ?? resolve(texts, 'tags_draft.jsonl'), 'utf8');
  }
  const dbPath = options.db ?? resolve(pipeline, 'outcomes.db');
  if (!existsSync(dbPath)) throw new Error('Missing outcomes.db: run the existing company importers first');
  const db = new DatabaseSync(dbPath);
  const summary: Summary = { lines: 0, inserted: 0, verificationSkipped: 0, duplicates: 0, skipReasons: {}, samples: [] };
  try {
    db.exec('PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000; BEGIN IMMEDIATE');
    try {
      const seed = db.prepare('INSERT INTO taxonomy(tag, tag_type, description) VALUES (?, ?, ?) ON CONFLICT(tag, tag_type) DO NOTHING');
      for (const row of taxonomy) seed.run(row.tag as string, row.tag_type as string, row.description as string);
      const allowed = new Set(taxonomy.map(row => pair(row.tag, row.tag_type)));
      const vocabulary = db.prepare('SELECT 1 FROM taxonomy WHERE tag=? AND tag_type=?');
      const companyById = db.prepare('SELECT id, name, status FROM companies WHERE id=?');
      const duplicate = db.prepare('SELECT 1 FROM failure_tags WHERE company_id=? AND tag=? AND tag_type=? AND source_quote=? LIMIT 1');
      const insert = db.prepare('INSERT INTO failure_tags(company_id, tag, tag_type, confidence, source_quote, source_url, extracted_by) VALUES (?, ?, ?, NULL, ?, ?, ?)');
      const textCache = new Map<string, string>();
      for (const [index, line] of draft.split('\n').entries()) {
        if (!line.trim()) continue;
        summary.lines++;
        const skip = (reason: string) => {
          summary.verificationSkipped++;
          summary.skipReasons[reason] = (summary.skipReasons[reason] ?? 0) + 1;
          log(`Skipped line ${index + 1}: ${reason}`);
        };
        let row: unknown;
        try { row = JSON.parse(line); } catch { skip('invalid_json'); continue; }
        if (!object(row)) { skip('invalid_record'); continue; }
        if (row.tag_type !== 'root' && row.tag_type !== 'final') { skip('invalid_tag_type'); continue; }
        if (!nonempty(row.tag) || !allowed.has(pair(row.tag, row.tag_type)) || !vocabulary.get(row.tag, row.tag_type)) { skip('unknown_taxonomy_pair'); continue; }
        if (typeof row.source_quote !== 'string' || Array.from(row.source_quote).length < 20) { skip('quote_too_short'); continue; }
        if (!nonempty(row.company)) { skip('company_unresolved'); continue; }
        // Product may identify a source by its slug or its exact canonical display name.
        const matches = Object.entries(sources).filter(([slug, source]) => {
          if (!object(source) || typeof source.company_id !== 'string') return false;
          const company = companyById.get(source.company_id);
          return slug === row.company || company?.name === row.company;
        });
        if (matches.length !== 1) { skip(matches.length ? 'company_ambiguous' : 'company_unresolved'); continue; }
        const [slug, source] = matches[0] as [string, Row];
        if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug)) { skip('invalid_source_slug'); continue; }
        const company = companyById.get(source.company_id as string);
        if (!company) { skip('company_unresolved'); continue; }
        if (company.status !== 'closed') { skip('company_not_closed'); continue; }
        if (!nonempty(source.source_url) || row.source_url !== source.source_url) { skip('source_url_mismatch'); continue; }
        let text: string;
        try {
          text = textCache.get(slug) ?? readFileSync(resolve(texts, `${slug}.txt`), 'utf8');
          textCache.set(slug, text);
        } catch { skip('raw_text_unreadable'); continue; }
        if (!text.includes(row.source_quote)) { skip('quote_not_exact_substring'); continue; }
        if (duplicate.get(company.id as string, row.tag, row.tag_type, row.source_quote)) {
          summary.duplicates++;
          log(`Skipped line ${index + 1}: already_loaded`);
          continue;
        }
        insert.run(company.id as string, row.tag, row.tag_type, row.source_quote, row.source_url as string, 'product-agent-manual-v1');
        summary.inserted++;
        if (summary.samples.length < 20) summary.samples.push({ company: company.name, tag: row.tag, tag_type: row.tag_type, source_quote: row.source_quote, source_url: row.source_url });
      }
      db.exec('COMMIT');
    } catch (error) { db.exec('ROLLBACK'); throw error; }
  } finally { db.close(); }
  for (const sample of summary.samples) log(`Inserted sample: ${JSON.stringify(sample)}`);
  log(`Tag load summary: ${JSON.stringify({ ...summary, samples: summary.samples.length })}`);
  if (!options.taxonomyOnly && summary.samples.length < 20) log(`Sample coverage: ${summary.samples.length}/20 newly inserted tags; no evidence fabricated to reach the target.`);
  return summary;
}

export function main(args = process.argv.slice(2)): Summary {
  const options: Options = {};
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--taxonomy-only') { options.taxonomyOnly = true; continue; }
    const key = args[i].slice(2);
    if (!['--db', '--taxonomy', '--sources', '--draft', '--texts'].includes(args[i]) || !args[i + 1] || args[i + 1].startsWith('--')) {
      throw new Error('Usage: node load_tags.ts [--taxonomy-only] [--db PATH] [--taxonomy PATH] [--sources PATH] [--draft PATH] [--texts DIR]');
    }
    Object.assign(options, { [key]: resolve(args[++i]) });
  }
  return loadTags(options);
}
if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  try { main(); } catch (error) { console.error(`Tag load failed: ${error instanceof Error ? error.message : String(error)}`); process.exitCode = 1; }
}
