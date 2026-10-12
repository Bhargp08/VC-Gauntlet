# Outcomes importer contracts

The outcomes pipeline lives under
`projects/6db221e81402447b835e925767b72e7a/data-pipeline` and is independent of
the debate frontend/API. Importers use Node 24 native TypeScript and node:sqlite.
Enable foreign keys on every connection before starting transactions. Preserve
schema.sql and source-independent UUID v4 canonical IDs.

Shared helpers under `data-pipeline/scripts/lib`:

- `normalize.ts`: `normalizeName(name)` collapses whitespace, lowercases,
  collapses punctuation to spaces, and strips repeated trailing legal suffixes,
  including dotted LLC/LP. All company importers reuse this exact policy.
  Older persisted names normalized with interior punctuation may not match the
  current policy; native IDs still resolve them. No fuzzy matching or identity
  migration is performed by Form D.
  Reuse this exact helper for all name/year matching; unknown years never match.
- `status_precedence.ts`: `canWriteStatus(currentSource, incomingSource)` gives
  YC priority over SEC public, then Kaggle/Wikidata, then Form D, then
  unrecognized/no source. It also exports `rank` for stricter source policies.
  Consult it even when the existing status is unknown. It guards only callers;
  direct SQL is not protected by a database trigger.

YC is tracked by numeric ID, not slug. Another YC ID claiming the same known
name/year is stored separately with NULL year. Keep existing source_dataset.
Unchanged imports must preserve status_checked_at and provenance fetched_at.

Verified YC command/test from the project directory:

```bash
node data-pipeline/scripts/ingest_yc.ts
node --test data-pipeline/scripts/ingest_yc.test.ts
```
