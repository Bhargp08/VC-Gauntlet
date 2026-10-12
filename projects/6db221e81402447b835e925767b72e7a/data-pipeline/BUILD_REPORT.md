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

## SEC Form D importer — FormD Ingest

Implemented `scripts/ingest_formd.ts` for [FormD Ingest](https://app.party.build/issues/14),
with reusable `scripts/lib/normalize.ts` and focused Node tests. No schema or npm
dependency changes. Uses Node's built-in SQLite, fetch, and ZIP/deflate support.
Verified with Node 24.21.0; use Node 24+ for plain TypeScript execution.

### Run

From `projects/6db221e81402447b835e925767b72e7a`:

```bash
export SEC_USER_AGENT='Your Organization your-contact@example.com'
node data-pipeline/scripts/ingest_formd.ts
node --test data-pipeline/scripts/ingest_formd.test.ts
```

The header must name an organization and contact email; a missing or malformed
value fails before any network, cache, or database access. The example must be
replaced with your real contact. Optional `--db <path>` and `--raw-dir <path>`
select the database and download cache. A missing database is initialized using
the unmodified `schema.sql`; existing databases must already contain that schema.

For a single-quarter smoke test, use an explicit fresh disposable database:

```bash
node data-pipeline/scripts/ingest_formd.ts --quarter 2015q1 --db data-pipeline/raw/formd-smoke.db
```

`--quarter` refuses an existing database or the default `outcomes.db`, preventing
partial-history recomputation from replacing full-history totals. Run without
`--quarter` for normal ingestion and re-runs. All input is parsed before database
writes; company changes, mappings, and attribution commit in one transaction.
Foreign keys are enabled before transactions on each connection.

### Source and calculation

Read published ZIP links from the [SEC Form D Data Sets page](https://www.sec.gov/data-research/sec-markets-data/form-d-data-sets),
from 2015 Q1 onward, without constructing ZIP URLs. Gaps in the quarter list fail
the import instead of silently recomputing incomplete totals. Validated archives
are cached under `raw/<year>q<quarter>_d.zip` (gitignored). Invalid archives fail
rather than silently producing a partial aggregate; remove a bad cached archive
and rerun to download it again.

The [SEC access guidance](https://www.sec.gov/os/accessing-edgar-data) requires a
descriptive User-Agent and caps requests at 10/second. This importer uses
sequential requests, at least 250 ms between starts (at most 4/second), a 60-second
request timeout, and at most three retries after a failure with exponential
backoff and Retry-After support. Redirects stay on SEC's host and each hop is also
throttled. There is no polling or schedule.

The real TSVs use `TESTORLIVE=LIVE`, `SUBMISSIONTYPE=D` or `D/A`, and
`FILING_DATE=YYYY-MM-DD HH:MM:SS`; this differs from the date representation in
the SEC PDF. Dates retain filing time for ordering; equal timestamps use accession
number as a deterministic tie-break. Only primary issuers and filings from 2015
onward count. Skip the five specified fund/real-estate industry
labels (Pooled Investment Fund, REITS and Finance, Commercial, Residential, Other
Real Estate). Missing primary issuers, invalid identifiers/dates, empty names,
and missing file numbers are logged separately; malformed tables fail the run.

Each `FILE_NUM` contributes only its latest `TOTALAMOUNTSOLD`. Non-numeric and
negative values contribute nothing; a company with no numeric amounts gets NULL
rather than an invented zero. A newer non-numeric amendment never falls back to
an older numeric amount. Totals are recomputed from all available 2015+ quarters,
never incremented from stored totals. `last_funding_year` uses the latest filing
date, including filings whose amounts are unknown. Multiple CIKs matching one
canonical company contribute to one combined total.

CIKs are stored as decimal strings without zero-padding. Match CIK external ID
first, then exact normalized name plus a known incorporation year, otherwise
insert a UUID v4 from `crypto.randomUUID()`. Normalization lowercases, collapses
whitespace/punctuation and removes repeated trailing legal suffixes, including
dotted LLC and LP. Existing company names and founding years are preserved.

Existing status, status source/check time, original source dataset, industry and
country are untouched. Scale changes only from `unknown` to `startup`. Each
funding field is writable independently only if NULL or attributed to Form D;
other sources' non-NULL values are preserved even without provenance. New rows
have unknown status, startup scale, Form D source, and NULL status source.
Provenance records each actual company field write with an ISO-8601 UTC timestamp;
unchanged fields keep their existing attribution/timestamp. This preserves all
stored values, including provenance timestamps, on identical reruns.

### Verification

- Focused synthetic tests cover scope/TSV joins, required headers, request rate,
  bounded retries, redirects, normalization, exact matching and missing years,
  UUIDs, new-row defaults, source protection, independent field eligibility,
  amendments across quarters and within one day, shared-company CIK aggregation,
  non-numeric amounts, unchanged reruns, ZIP integrity, and rollback/foreign keys.
- Strict standalone TypeScript checking passes for importer and tests.
- Real SEC 2015 Q1 ZIP downloaded once, then used from cache. Read **11,436**
  filings: **4,094** in scope and **7,342** excluded (6,307 pooled investment funds,
  317 other real estate, 250 commercial, 226 residential, 242 REITS and finance).
  Latest filings represent **3,800** offerings and **3,504** companies.
- The real-quarter rerun matched **3,504** by CIK, created/updated **zero**, and
  retained identical snapshots of companies, external IDs, and provenance:
  **3,504**, **3,504**, and **30,394** rows respectively.
- An independent Python `zipfile`/CSV/SQLite calculation agreed on every real
  company funding total and latest year. SQLite integrity returned `ok`; foreign
  key check returned no violations. No live production database was modified.
- Missing `SEC_USER_AGENT` was checked through the CLI and exits clearly with
  code 1. Cached raw inputs and smoke databases remain gitignored.
- Continuum is not installed in this worker, so direct importer tests and strict
  type checking cover the changes. Full-history downloading was not run; the
  live-quarter smoke test plus cross-quarter synthetic amendments cover ingestion.

### Known limitations

- Cross-source dedup is **exact normalized matching only**, without fuzzy matching.
- Filers incorporated over five years ago often provide no year, so they cannot
  name-match and may duplicate a company from another source. External-ID matching
  still keeps re-runs idempotent.
- Incorporation year may differ from another source's founding year.
- Filings are self-reported. A Form D describes fundraising and never establishes
  current operating/closed/acquired status; amounts sold are not verified receipts.
- Published quarterly data is not a live feed. The importer has no scheduler.
