# Outcomes database build report

## Delivered

- `schema.sql`: six empty SQLite tables with the specified columns, primary
  keys, company foreign keys, composite taxonomy foreign key, and CHECK
  constraints. Company IDs are importer-assigned, source-independent UUIDs
  stored as TEXT. External source IDs map to the canonical company row.
- `taxonomy.json`: 14 described entries covering the ten agreed categories
  and their root/final split; the only vocabulary definition.
- `SCHEMA.md`: table/column meanings, UUID rationale, exact matching and NULL
  semantics, connection-local foreign-key requirements, aggregate granularity,
  and the taxonomy-loading handoff.
- `.gitignore` and `raw/.gitkeep`: raw inputs and `outcomes.db` stay out of
  source control; the placeholder, taxonomy, and future cohorts remain trackable.

All repository changes are under `data-pipeline/`. No importer, `load_tags.ts`,
`cohorts.json`, app code, dependency, or agent code was created or changed.
No dataset, provider, dependency-download, or app network requests were made;
Party control-plane calls were used only for required Flow and issue evidence.

## Verification

Validation ran locally with SQLite and Python's standard library, using a
temporary database and synthetic UUID/company data; no raw source data was
fetched or persisted. The temporary database was removed after validation.

- Applied the schema to a fresh database with the acceptance command
  `sqlite3 outcomes.db < schema.sql` (in a temporary working directory).
- Inspected `sqlite_master` and `PRAGMA table_info`: exactly the six specified
  tables, exact column lists, and every table initially empty, including taxonomy.
- Parsed `taxonomy.json`; checked all 14 unique `(tag, tag_type)` pairs against
  the agreed split and required a non-empty description for each entry.
- Exercised 20 invalid-row rejections: invalid status and scale (including
  NULL), both tables' tag-type CHECKs, confidence below 0 and above 1,
  survival percentage below 0 and above 100, dissolution before founding,
  negative funding, duplicate known name/year, duplicate external ID,
  orphan external ID/failure tag/provenance, unknown taxonomy pair,
  wrong root/final variant, and blank taxonomy description.
- Confirmed all allowed status/scale values, confidence bounds 0 and 1,
  survival bounds 0 and 100, zero funding, equal founding/dissolution years,
  nullable optional facts, and two same-name rows with NULL founding years.
- Confirmed two sources can map to one UUID and that no failure evidence
  means zero failure-tag rows.
- Loaded JSON entries into the temporary taxonomy with
  `ON CONFLICT (tag, tag_type) DO NOTHING`: a partially populated table reached
  14 rows and repeating the load kept it at 14. All 14 pairs were usable as
  failure tags. This is validation only, not a delivered loader.
- `PRAGMA foreign_key_check` returned no violations and
  `PRAGMA integrity_check` returned `ok`.
- Checked Git ignore behavior for raw input, nested raw input, `outcomes.db`,
  `raw/.gitkeep`, `taxonomy.json`, and future `cohorts.json`; checked the
  staged scope and whitespace with Git.

Continuum is not installed in this worker. No existing shared code changed;
direct schema, JSON, and Git checks cover the foundation. App tests and a
frontend preview were not needed for these isolated data files.

To repeat the basic checks from this directory (with a fresh database):

```bash
sqlite3 outcomes.db < schema.sql
python3 -m json.tool taxonomy.json > /dev/null
sqlite3 outcomes.db 'PRAGMA foreign_keys = ON; PRAGMA foreign_key_check; PRAGMA integrity_check;'
```

## Follow-ups

1. **Exact-match dedup only.** Later importers must check external IDs first,
   then use an agreed normalization policy plus a known founding year. Fuzzy
   matching, aliases, uncertain years, and reconciliation after corrected
   names/years are unresolved. NULL years may yield multiple canonical rows;
   that is the documented limitation, not a fuzzy-dedup solution in this phase.
2. **Taxonomy loading in the post-mortem tagger.** At the start of its
   `load_tags.ts`, enable foreign keys, validate and load all `taxonomy.json`
   entries idempotently, skipping existing `(tag, tag_type)` pairs, before
   inserting any `failure_tags`. Run this even when taxonomy is partially
   populated. The SQL template and transaction ordering are in `SCHEMA.md`.
3. **Importer responsibilities.** Generate and preserve UUIDs, agree on name
   normalization, format ISO-8601 timestamps, and apply source precedence when
   updating status and provenance. No importer or precedence policy is
   implemented by this schema-only foundation.

## Wikidata business importer — Issue #17

Delivered `scripts/ingest_wikidata.ts` and nine offline Node tests. No dependency,
SQL schema, app UI, API, scheduling, or taxonomy changes were required.

Run from the project directory with Node 24 (native TypeScript and `node:sqlite`):

```bash
WIKIDATA_USER_AGENT='YourImporter/1.0 (your contact URL or email)' node data-pipeline/scripts/ingest_wikidata.ts
node --test data-pipeline/scripts/ingest_wikidata.test.ts
```

The UA must be set before any request or database creation. The default output
is `data-pipeline/outcomes.db`, initialized from `schema.sql` when missing.
Every database connection enables foreign keys before transactions. Company,
external-ID and provenance writes commit together per entity. No database or raw
fixtures are committed.

### Query plan and request handling

1. Fetch distinct subclasses of business `Q4830453` via `P279*`.
2. Fetch descendants of excluded hotel `Q27686`, restaurant `Q11707`,
   [pub `Q212198`](https://www.wikidata.org/wiki/Q212198), and
   [shop/store `Q213441`](https://www.wikidata.org/wiki/Q213441). These four
   roots live in `EXCLUDED_CLASSES`. Remove excluded classes from discovery.
3. Query direct `P31` instances with truthy `P571` in batches of 32 classes,
   using 500-entity pages ordered by URI and a URI cursor. This is finite
   dataset pagination, not a change-detection loop. Exhausted discovery queries
   split class batches; a single class reduces its page size down to one before
   declaring the batch failed.
4. Fetch details for 50 QIDs at a time, using independent UNION branches for
   inception, dissolution, industry, country, employees, market cap and exchange.
   Missing branches yield no value and become NULL. UNION prevents property
   cross-products, and all statements for each entity arrive together rather
   than being split across binding-row pages. Use best-rank inception,
   dissolution and employee statements, and employee point-in-time qualifiers.
   A detail query also checks excluded class ancestry, catching entities typed
   both as a business and as a venue. QIDs are processed once per run.

Requests are sequential POSTs with the supplied User-Agent and a 55-second
client deadline. There are at most four attempts per query, with exponential
backoff after failures. A 429 waits at least Retry-After (seconds or HTTP date).
5xx/timeouts retry; permanent HTTP errors fail immediately. Exhausted detail
batches split down to individual QIDs. Irrecoverable batches are logged with
classes and QIDs/cursor, remaining batches continue, and the final exit is
non-zero. Already committed entities survive; a manual rerun fills gaps.

### Mapping, matching and source protection

English labels are required. Inception needs precision >= 9; use the earliest
best-rank precise year. Coarse-only inception or missing names skip an entity.
Industry selects the lowest numeric QID with an English label. Countries use
supplied ISO alpha-3 codes. Dissolution also requires year precision and must
not precede the founding year; invalid years are logged and omitted.

Exchange or market cap implies public scale. Otherwise use the latest dated
employee statement (largest value to break ties); if none is dated, use the
largest supplied count. At least 1,000 employees means enterprise; fewer means
smb; absent values mean unknown. Never infer startup or replace a known scale.

The shared normalizer is reused verbatim from the Kaggle branch. The YC
`status_precedence.ts` helper retains its existing `canWriteStatus` API and
exports its rank lookup. Ranking adds the future SEC public placeholder:
`yc_directory > sec_edgar_public > kaggle_crunchbase = wikidata > sec_edgar_formd`.
The Wikidata importer applies stricter writes: never overwrite YC/SEC public,
including their unknown statuses, and never overwrite an equal-rank known
status. Dissolution conflicts are counted. Valid dissolution may close an
unknown or lower-ranked status; otherwise new companies get unknown.

Match QID first, then exact normalized name + known founding year, otherwise
UUID v4. A different-QID name/year collision creates a separate NULL-year row.
Updates that collide with a unique name/year pair are skipped. Refresh
Wikidata-owned facts, fill other sources' NULL fields, preserve creator source
and other sources' names, and upsert provenance for each written column.
Unchanged fields, status timestamps and provenance timestamps are left alone,
so unchanged reruns preserve the database byte-for-byte. `fetched_at` records
when the field was actually written, rather than every observation.

Exact matching cannot resolve aliases, transliterations, name changes or
uncertain years across datasets. NULL-year collision rows can remain separate;
this importer does not implement fuzzy matching or reconciliation. Extending
the helper here protects this importer's writes; other sessions retain
responsibility for adopting their own status policies.

### Verification

- Nine offline tests passed with plain `node --test`: duplicate QIDs across
  classes, precision filtering, absent English labels, invalid dissolution,
  deterministic industry/country, latest employees and scale, status precedence
  (including protected unknown YC), different-QID and update collisions,
  field ownership/provenance, byte-identical reruns at later timestamps,
  sequential UA requests, Retry-After seconds/dates, 5xx/timeouts and retry
  exhaustion, adaptive splitting, non-zero failure propagation, CLI fail-fast,
  missing database creation and transaction rollback.
- Existing Kaggle and YC branch suites also passed all 12 tests against the
  reused helpers in an isolated temporary directory; no other importer code
  was added to this branch.
- One live WDQS detail query for Apple `Q312` succeeded in one request, returning
  13 bindings including inception precision and employee dates. No database was
  written by the live smoke check. A full production sweep was not run.
- `schema.sql` is unchanged; `git diff --check` passes. Continuum and the project-local
  TypeScript toolchain are unavailable; direct shared-helper inspection,
  native Node execution and the focused tests provide local validation.

This script is isolated from the frontend and API, so no preview or UI visual
was needed. The full sweep's duration and throughput remain unbenchmarked.
