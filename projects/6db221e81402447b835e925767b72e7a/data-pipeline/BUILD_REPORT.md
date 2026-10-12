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

## Kaggle Crunchbase importer

Added `scripts/ingest_kaggle.ts` and the reusable
`scripts/lib/normalize.ts` without changing the schema or adding dependencies.
Run from the Venture Gauntlet project directory with Node 24:

```bash
node data-pipeline/scripts/ingest_kaggle.ts
node data-pipeline/scripts/ingest_kaggle.ts investments_VC.csv
node --test data-pipeline/scripts/ingest_kaggle.test.ts
```

Paths resolve relative to the script, independent of the operator's working
directory. The optional argument is a basename in `raw/`, resolving multiple
CSV candidates. Discovery and header validation happen before the database
is opened. A missing database is initialized from `schema.sql` unchanged.
The importer uses only local files and built-in Node modules, including SQLite;
no network requests are made.

Identity is a generated UUID v4, retained across sources. Matching uses the
Kaggle permalink in `external_ids` first, then normalized name plus a known
founding year. Rows with neither key are skipped. A row without a permalink
can still be imported by name/year; no synthetic external ID is invented.
Its later runs use the same match and Kaggle provenance to skip it. The issue's
external-ID criterion is therefore fulfilled when a permalink is available.

Shared normalization trims, lowercases, collapses whitespace, and repeatedly
strips trailing Inc./Incorporated, LLC/L.L.C., Corp./Corporation,
Ltd./Limited, Co./Company and PLC suffixes. Form D and YC can import this
helper directly. Dedup remains **exact-match-only**: spelling differences,
aliases, corrected names/years, and absent founding years may prevent
cross-source matching. Two distinct companies with the same normalized
name/year are treated as one by the existing schema; no fuzzy reconciliation
is attempted.

Existing source attribution, known status, and non-NULL facts are preserved.
An unknown status attributed to YC is also protected. Other unknown statuses
may take Kaggle's mapped value. Every written company column has provenance;
status attribution and its check timestamp are written together when status
is eligible. Missing numeric/date facts stay NULL, blank or `-` funding is
never fabricated as zero, and invalid values reject the entire input row.
An already linked permalink is skipped rather than refreshed.

CSV parsing handles BOM, CRLF, quoted commas, escaped quotes and multiline
fields. Bad quote syntax is skipped through the next physical newline;
an unclosed quote at EOF conservatively discards its entire remaining record
because later row boundaries cannot be inferred safely. Logs are JSON lines:
each skip includes its physical starting line and reason, followed by a
summary with source file, rows read, inserted, linked and skipped by reason.
The CSV is read into memory; data changes use one transaction, so unexpected
database errors roll back the run's company, external-ID and provenance writes.

Verification: the four Node tests pass. They exercise the plain Node CLI,
no-file/ambiguous-file/missing-header failures with no database writes, a
17-row synthetic fixture (6 inserted, 11 skipped), malformed quoting and
column counts, legal suffixes, duplicate identities, every status mapping,
funding formatting, missing facts, UUIDs, provenance, foreign-key integrity,
cross-source NULL filling and YC status protection. Both fixture and
cross-source reruns leave the database **byte-for-byte identical** and report
zero inserted/linked. Tests create and remove temporary input/database files;
no fixtures are committed under `raw/`. No real operator CSV was supplied.
Continuum is unavailable in this worker. No UI or API surface changed.

---

# YC directory importer

From `projects/6db221e81402447b835e925767b72e7a`, run:

```bash
node data-pipeline/scripts/ingest_yc.ts
node --test data-pipeline/scripts/ingest_yc.test.ts
```

Uses Node 24's built-in SQLite and native TypeScript support, with no new
packages. Fetches the unofficial public yc-oss mirror at
https://yc-oss.github.io/api/companies/all.json on demand. Three attempts at
most, with 500 ms / 1 s backoff after failures and a 30 s per-request deadline.
Fetch and payload validation finish before the database opens, so fetch failure
cannot create or mutate the DB. A missing `outcomes.db` is initialized from
unchanged `schema.sql`; ingestion is atomic with foreign keys enabled.

Identity uses the numeric YC ID in `external_ids`, then exact normalized
name + batch year, then a fresh UUID v4. Distinct YC IDs cannot claim the same
name/year company: the second keeps NULL founded_year and its own UUID.
Previously linked IDs remain stable across YC renames. Existing canonical
names are preserved. Duplicate or malformed source records are logged/skipped.

`Public` maps to operating/public; other YC companies get startup scale.
Existing known scale is preserved, and industry/year fill only NULLs.
All changed/inserted company columns get current provenance attribution.
Status changes also write source and checked_at. Unchanged status/source retains
its checked_at and provenance timestamps, so a re-run is a true no-op.

## Shared contracts and limitations

- Batch year is a proxy for founding year and may be later than actual founding.
  Exact name/year matches across datasets can therefore be sparse. No fuzzy
  matching is performed; NULL years never name-match.
- `Unspecified` industry/batch is NULL; future batch years are retained.
- A year fill that would violate name/year uniqueness stays NULL and logs a
  collision. A batch year later than an existing dissolved year also stays NULL
  and logs the reason, preserving the schema constraint.
- `scripts/lib/normalize.ts` exports `normalizeName`: trim/lowercase, collapse whitespace, repeatedly strip trailing
  legal suffixes and their comma/period delimiters. Interior punctuation is preserved
  to keep compatibility with canonical Kaggle identities. Kaggle and Form D must import this same helper to share exact
  matching semantics. Kaggle now imports this helper; Form D must also adopt it.
- `scripts/lib/status_precedence.ts` exports `canWriteStatus(currentSource,
  incomingSource)`: YC > Kaggle/Wikidata > Form D > unrecognized/no source.
  Equal precedence may update. Kaggle currently protects YC status explicitly. Every lower-precedence importer should consult this helper
  before any status write (including filling unknown). The helper cannot stop
  arbitrary SQL that bypasses it. Form D's finalized spec forbids status writes.

## Verification

Eight YC Node tests plus four Kaggle tests pass: shared parsing/normalization, all status mappings and
precedence, cross-source matching, UUID identity, NULL-only fills, collisions,
rename matching, unchanged re-runs, skip/count logs, transaction rollback, and
bounded fetch failures/recovery/invalid payloads, and failed-fetch prevention of DB creation/mutation.

Live mirror verification ingested all 6,288 records into an isolated SQLite DB,
with 10 distinct-name/year collisions and no skips. A second run matched all
6,288 native IDs, created zero rows, changed zero statuses, filled zero fields,
and left every company, external ID, and provenance value identical.
`PRAGMA foreign_key_check` returned no violations. The plain CLI also created
and populated the local ignored `outcomes.db` successfully.

Continuum is not installed in this worker, so dependency impact checks were
unavailable. This importer is independent of the frontend/API and changes no UI.

Merge reconciliation retained the established Kaggle normalization helper and
all foundation/Kaggle build-report sections. A cross-importer test verifies
that later Kaggle ingestion links by that shared name/year policy without
overwriting even an unknown YC status or its checked timestamp. The live
6,288-record no-op verification passed again after reconciliation.
