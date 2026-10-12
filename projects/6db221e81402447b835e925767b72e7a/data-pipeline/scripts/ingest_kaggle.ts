import { randomUUID } from 'node:crypto';
import { existsSync, globSync, readFileSync, realpathSync } from 'node:fs';
import { basename, dirname, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { SQLInputValue } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { normalizeName } from './lib/normalize.ts';

const SOURCE = 'kaggle_crunchbase';
const PIPELINE = resolve(dirname(fileURLToPath(import.meta.url)), '..');
type CsvRecord = { line: number; fields: string[]; error?: string };
type Fields = Record<string, SQLInputValue>;

/** RFC-style quoted fields, escaped quotes, CRLF and multiline records.
 * Bad quote syntax discards through the next physical newline. An unclosed
 * quoted field at EOF discards the entire remaining record, never guesses rows.
 */
export function* parseCsv(input: string): Generator<CsvRecord> {
  const text = input.replace(/^\uFEFF/, '');
  let fields: string[] = [];
  let field = '';
  let state: 'start' | 'plain' | 'quoted' | 'closed' = 'start';
  let line = 1;
  let startLine = 1;
  let error: string | undefined;
  let active = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    const newline = c === '\n' || c === '\r';
    if (newline) {
      if (c === '\r' && text[i + 1] === '\n') i++;
      if (state === 'quoted' && !error) {
        field += '\n';
      } else {
        // Blank physical lines aren't data records.
        if (active || fields.length) yield { line: startLine, fields: [...fields, field], error };
        fields = [];
        field = '';
        state = 'start';
        error = undefined;
        active = false;
        startLine = line + 1;
      }
      line++;
      continue;
    }
    active = true;
    if (error) continue;
    if (state === 'quoted') {
      if (c === '"') {
        if (text[i + 1] === '"') { field += '"'; i++; }
        else state = 'closed';
      } else field += c;
    } else if (c === ',') {
      fields.push(field);
      field = '';
      state = 'start';
    } else if (c === '"') {
      if (state === 'start') state = 'quoted';
      else error = 'malformed CSV: unexpected quote';
    } else if (state === 'closed') {
      // Allow whitespace outside a quoted value, not arbitrary trailing text.
      if (!/\s/.test(c)) error = 'malformed CSV: text after closing quote';
    } else {
      field += c;
      state = 'plain';
    }
  }
  if (active || fields.length) {
    if (state === 'quoted' && !error) error = 'malformed CSV: unterminated quoted field';
    yield { line: startLine, fields: [...fields, field], error };
  }
}

function year(value: string, label: string, date = false): number | null {
  if (!value || value === '-') return null;
  const pattern = date ? /^(\d{4})(?:-\d{2}(?:-\d{2})?)?$/ : /^(\d{4})$/;
  const match = pattern.exec(value);
  if (!match || Number(match[1]) === 0) throw new Error(`invalid year: ${label}`);
  if (date && value.length > 4) {
    const [y, m, d = '01'] = value.split('-');
    const parsed = new Date(`${y}-${m}-${d}T00:00:00Z`);
    if (!Number.isFinite(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== `${y}-${m}-${d}`) {
      throw new Error(`invalid year: ${label}`);
    }
  }
  return Number(match[1]);
}

function funding(value: string): number | null {
  if (!value || value === '-') return null;
  // Accept western and Indian thousands separators, plus whitespace grouping.
  const compact = value.replace(/\s/g, '');
  if (!/^(?:\d+|\d{1,3}(?:,\d{3})+|\d{1,2}(?:,\d{2})*,\d{3})(?:\.\d+)?$/.test(compact)) {
    throw new Error('negative or unparseable funding');
  }
  const amount = Number(compact.replace(/,/g, ''));
  if (!Number.isFinite(amount)) throw new Error('negative or unparseable funding');
  return amount;
}

function businessModel(text: string): string {
  if (/\bsaas\b|software as a service/i.test(text)) return 'saas';
  if (/\bmarketplace\b/i.test(text)) return 'marketplace';
  if (/\be[ -]?commerce\b/i.test(text)) return 'e-commerce';
  if (/\bhardware\b/i.test(text)) return 'hardware';
  return 'unknown';
}

export function ingestKaggle(pipeline = PIPELINE, filename?: string) {
  const raw = resolve(pipeline, 'raw');
  const candidates = globSync('*.csv', { cwd: raw }).sort();
  if (filename && (basename(filename) !== filename || !candidates.includes(filename))) {
    throw new Error(`Choose a filename in ${raw}: ${candidates.join(', ') || '(none)'}`);
  }
  if (!filename && candidates.length !== 1) {
    throw new Error(`Expected exactly one CSV in ${raw}; found ${candidates.length}: ${candidates.join(', ') || '(none)'}. Pass its filename as the argument.`);
  }
  const sourceFile = resolve(raw, filename ?? candidates[0]);
  const records = parseCsv(readFileSync(sourceFile, 'utf8'));
  const header = records.next().value as CsvRecord | undefined;
  if (!header || header.error) throw new Error('Missing or malformed CSV header');
  const names = header.fields.map((name) => name.trim().toLowerCase());
  if (!names.includes('name')) throw new Error('Missing required CSV column: name');
  if (new Set(names).size !== names.length) throw new Error('Duplicate CSV column names');
  // Discovery and header validation must finish before opening/creating the DB.
  const dbPath = resolve(pipeline, 'outcomes.db');
  const fresh = !existsSync(dbPath);
  const schema = fresh ? readFileSync(resolve(pipeline, 'schema.sql'), 'utf8') : null;
  const db = new DatabaseSync(dbPath);
  const fetchedAt = new Date().toISOString();
  const summary = { source_file: sourceFile, rows_read: 0, inserted: 0, linked: 0, skipped: 0, skipped_by_reason: {} as Record<string, number> };
  const skip = (line: number, reason: string) => {
    summary.skipped++;
    summary.skipped_by_reason[reason] = (summary.skipped_by_reason[reason] ?? 0) + 1;
    console.log(JSON.stringify({ line, skipped: reason }));
  };
  try {
    db.exec('PRAGMA foreign_keys = ON');
    if (schema !== null) db.exec(schema);
    const external = db.prepare('SELECT company_id FROM external_ids WHERE source_dataset = ? AND native_id = ?');
    const match = db.prepare('SELECT * FROM companies WHERE name_normalized = ? AND founded_year = ?');
    const attributed = db.prepare('SELECT 1 FROM provenance WHERE company_id = ? AND source_dataset = ? LIMIT 1');
    const link = db.prepare('INSERT INTO external_ids (company_id, source_dataset, native_id) VALUES (?, ?, ?)');
    const provenance = db.prepare(`INSERT INTO provenance (company_id, field, source_dataset, fetched_at)
      VALUES (?, ?, ?, ?) ON CONFLICT(company_id, field) DO UPDATE SET
      source_dataset = excluded.source_dataset, fetched_at = excluded.fetched_at`);
    const seenIds = new Set<string>();
    const seenNames = new Set<string>();
    db.exec('BEGIN IMMEDIATE');
    try {
      for (const record of records) {
        summary.rows_read++;
        if (record.error) { skip(record.line, record.error); continue; }
        if (record.fields.length !== names.length) { skip(record.line, 'malformed CSV: wrong column count'); continue; }
        const row = Object.fromEntries(names.map((name, i) => [name, record.fields[i].trim()]));
        let values: Fields;
        let nativeId: string;
        let nameKey: string | null;
        try {
          if (!row.name) throw new Error('missing name');
          const normalized = normalizeName(row.name);
          if (!normalized) throw new Error('missing normalized name');
          const foundedYear = year(row.founded_year ?? '', 'founded_year') ?? year(row.founded_at ?? '', 'founded_at', true);
          const lastYear = year(row.last_funding_at ?? '', 'last_funding_at', true);
          const amount = funding(row.funding_total_usd ?? '');
          nativeId = row.permalink ?? '';
          if (!nativeId && foundedYear === null) throw new Error('missing identity: permalink and founded year');
          nameKey = foundedYear === null ? null : JSON.stringify([normalized, foundedYear]);
          const status = (row.status ?? '').toLowerCase();
          const category = (row.category_list ?? '').split('|').find((value) => value.trim())?.trim();
          values = {
            name: row.name, name_normalized: normalized,
            industry: row.market || category || null,
            business_model: businessModel(`${row.market ?? ''} ${row.category_list ?? ''}`),
            country: row.country_code || null, founded_year: foundedYear,
            last_funding_year: lastYear, total_funding_usd: amount,
            status: ['operating', 'closed', 'acquired'].includes(status) ? status : 'unknown',
            status_source: SOURCE, status_checked_at: fetchedAt,
            company_scale: 'startup', source_dataset: SOURCE,
          };
        } catch (error) {
          skip(record.line, (error as Error).message);
          continue;
        }
        if ((nativeId && seenIds.has(nativeId)) || (nameKey && seenNames.has(nameKey))) {
          skip(record.line, 'duplicate within file'); continue;
        }
        if (nativeId) seenIds.add(nativeId);
        if (nameKey) seenNames.add(nameKey);
        if (nativeId && external.get(SOURCE, nativeId)) { skip(record.line, 'already ingested'); continue; }
        const existing = values.founded_year === null ? undefined : match.get(values.name_normalized, values.founded_year);
        // Rows without native IDs are still idempotent through exact name/year
        // matching and existing Kaggle field attribution; no synthetic IDs.
        if (existing && !nativeId && attributed.get(existing.id, SOURCE)) { skip(record.line, 'already ingested'); continue; }
        const id = existing?.id ?? randomUUID();
        const writes: Fields = {};
        if (existing) {
          for (const [field, value] of Object.entries(values)) {
            if (['source_dataset', 'status', 'status_source', 'status_checked_at'].includes(field)) continue;
            if (existing[field] === null && value !== null) writes[field] = value;
          }
          if ((existing.status === null || existing.status === 'unknown') && existing.status_source !== 'yc_directory') {
            for (const field of ['status', 'status_source', 'status_checked_at']) {
              if (existing[field] !== values[field]) writes[field] = values[field];
            }
          }
          if (!nativeId && !Object.keys(writes).length) { skip(record.line, 'already ingested'); continue; }
          if (Object.keys(writes).length) {
            db.prepare(`UPDATE companies SET ${Object.keys(writes).map((field) => `${field} = ?`).join(', ')} WHERE id = ?`)
              .run(...Object.values(writes), id);
          }
        } else {
          Object.assign(writes, { id, ...values });
          db.prepare(`INSERT INTO companies (${Object.keys(writes).join(', ')}) VALUES (${Object.keys(writes).map(() => '?').join(', ')})`)
            .run(...Object.values(writes));
        }
        if (nativeId) link.run(id, SOURCE, nativeId);
        for (const field of Object.keys(writes)) provenance.run(id, field, SOURCE, fetchedAt);
        if (existing) summary.linked++;
        else summary.inserted++;
      }
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  } finally {
    db.close();
  }
  console.log(JSON.stringify(summary));
  return summary;
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  try {
    if (process.argv.length > 3) throw new Error('Usage: node data-pipeline/scripts/ingest_kaggle.ts [filename.csv]');
    ingestKaggle(PIPELINE, process.argv[2]);
  } catch (error) {
    console.error(`Kaggle import failed: ${(error as Error).message}`);
    process.exitCode = 1;
  }
}
