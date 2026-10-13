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

### Reconciliation before opening the Form D PR

Integrated the merged Kaggle and YC importers and retained both build reports.
All three importers use the shared normalization helper. It now follows the
Form D spec's punctuation collapse and LP suffix rules, while retaining the
existing `company` suffix support. The YC punctuation assertion was updated
for this common policy; an integration test verifies Form D reuses the YC UUID
and preserves YC status attribution. All **26** importer tests pass (14 Form D,
4 Kaggle, 8 YC); standalone strict TypeScript checking and the application
production build pass. Cached real 2015 Q1 verification still creates 3,504
companies and leaves all values unchanged on rerun.

Older stored `name_normalized` values containing interior punctuation were
produced with the earlier Kaggle/YC policy. They may miss a new cross-source
exact name/year match; external IDs remain stable. This PR does not migrate
existing identities or perform fuzzy reconciliation. No existing status write
is made by Form D, so preserving YC priority does not depend on calling a
precedence helper.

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

### Form D merge verification

Integrated the subsequent Wikidata merge, preserved every importer report, and
retained the common normalization policy and extended status-precedence helper.
All **35** company-importer tests pass (Form D, Kaggle, YC, Wikidata), standalone
Form D strict TypeScript checking passes, and the production application build
passes. No importer logic changes were needed during this reconciliation.

## SEC EDGAR public outcomes importer (Issue #16)

Delivered `scripts/ingest_edgar_public.ts`, reuse of shared exact name
normalization in `scripts/lib/normalize.ts`, and standalone Node tests. No schema or app
changes. Requires Node 24+ (native TypeScript stripping and `node:sqlite`);
no additional runtime dependencies.

From `data-pipeline/`, initialize a new database once, then run:

```bash
sqlite3 outcomes.db < schema.sql
export SEC_USER_AGENT='Your Organization contact@your-domain.example'
node scripts/ingest_edgar_public.ts
# Bounded discovery window; assess later-report evidence through a fixed date:
node scripts/ingest_edgar_public.ts --start 2023-01-01 --end 2023-03-31 --as-of 2026-10-12
node --test scripts/ingest_edgar_public.test.ts
# Repeat real-quarter discovery and three-company ingestion sample:
EDGAR_LIVE_QUARTER=1 node --test scripts/ingest_edgar_public.test.ts
```

`--db path`, `--cache path`, and `--refresh` are optional. Dates default to
2001-01-01 through today, with evidence assessed through today. The database
must already exist and contain the schema; the importer does not migrate it.
Each invocation completes once, with no scheduler or state polling.

### Sources and SEC requests

- Bankruptcy: `https://efts.sec.gov/LATEST/search-index`, forms=8-K,
  query `"bankruptcy" OR "receivership"` (Item 1.03 heading), custom date bounds.
  Keep primary 8-K hits with Item 1.03; discard exhibits and deduplicate by
  filer/accession. Paginate in 100-hit pages, recursively bisect date windows
  reaching 10,000 hits. Fail rather than silently truncate a capped single day
  or an incomplete search response.
- Delisting: `https://www.sec.gov/Archives/edgar/full-index/YYYY/QTRn/form.idx`;
  retain only exact Form 25 / 25-NSE within the discovery dates.
- Details: `https://data.sec.gov/submissions/CIK##########.json`, following all
  `filings.files` pages for earliest filing and later reports. Read primary
  filing documents under `https://www.sec.gov/Archives/edgar/data/` to detect
  chapters and nearby acquisition items. Delisting candidates also retrieve
  earlier Item 1.03 history, even for a bounded discovery window.

Every request sends the required `SEC_USER_AGENT`, spaces start times by at
least 150 ms, uses a 60-second timeout, and retries at most three times with
1/2/4-second backoff only after failure. The user must provide their actual
organization/contact. Cache envelopes preserve URL, text and UTC fetch time
in ignored `raw/edgar_public/`. Cache is a reproducible snapshot; use
`--refresh` explicitly in a later invocation to obtain newer evidence.

### Classification and matching

SIC 6770 is skipped before document downloads. Chapter 7 wins if both chapters
occur in text, and is classified closed. Chapter 11 requires later Form 15
(including 15-* variants) or 25/25-NSE, with no subsequent 10-K/10-Q (including
amendments); other Chapter 11 cases are skipped. A delisting with nearby
(±90 calendar days) 8-K Item 2.01/5.01 is acquired. A bankruptcy preceding
its delisting yields closed only without later periodic reports. Otherwise
continued filers and unclassified delistings are skipped. When closure and
acquisition evidence compete, the latest evidence date wins; acquisition wins
an equal-date tie. Closure confirmed by deregistration is dated to that filing;
acquisition evidence is dated to its 8-K.

Matching: public-source CIK, then Form D CIK, then unique normalized name only,
then a UUID v4 insert. Numeric and ten-digit padded CIKs are recognized;
new external IDs use an unpadded numeric CIK. Multiple name candidates or
inconsistent CIK mappings are logged with candidate IDs and skipped without
writes. The shared normalization lowercases, collapses punctuation/whitespace,
and removes repeated trailing legal suffixes, including dotted LLC/LP forms.
The merged Form D implementation supplies `scripts/lib/normalize.ts`; the
public importer reuses it directly for consistent cross-source matching.

Only unknown/operating or public-source-owned statuses can change. Another
source's terminal status is preserved and logged; scale changes only from
unknown/startup. Earliest-filing year fills NULL only, with uniqueness and
existing dissolution-year constraint checks. Matched source_dataset, funding,
country, industry and dissolved_year remain intact. Every explicitly written
field gets provenance; new rows also record their canonical ID and source.
Foreign keys are enabled on each connection, and writes are one transaction.

Unchanged fields, status_checked_at and provenance fetch timestamps remain
unchanged on identical reruns, even with a later fetch timestamp. Changed
statuses receive the detail response's UTC fetched_at. CIK mappings are
upserted without duplicate rows. JSON logs include filing types, outcomes,
skip reasons, matching paths, creation/update counts, ambiguity, conflicts,
and skipped year fills.

### Verification and limits

- 18 synthetic tests passed, covering classification, latest evidence,
  matching/ambiguity, source/scale preservation, year collisions, provenance,
  exact rerun equality, rollback, index parsing, pagination/cap splitting,
  complete history/as-of checks, user-agent headers, caching, throttling,
  bounded retries, and fail-fast missing user agent.
- Strict TypeScript check passed for importer and tests.
- Live full-quarter source discovery for 2023 Q1: 28 primary Item 1.03 filings,
  36 Form 25 filings, 582 Form 25-NSE filings. End-to-end ingestion sampled
  three filers: Tuesday Morning (1,170 history entries), Starry (181), and
  1Life Healthcare (390). The written outcomes were two closed and one acquired
  under the specified text rules. Repeating the sample produced identical
  companies, external_ids and provenance values; foreign_key_check was empty
  and integrity_check returned ok. This verifies quarter-wide discovery and
  a three-company ingestion sample, not an import of every filer in the quarter.
- Continuum is unavailable in this worker. Direct behavioral tests and strict
  typing verify the isolated pipeline; no shared app code was edited.

Name-only matching can produce false positives. The earliest EDGAR filing
is a coverage proxy, not a founding date: the spec calls it a lower bound,
but a company can predate that filing. Electronic coverage only begins around
1994–96, and outcome search starts in 2001. The schema cannot store a per-field
source URL or proxy-year label; this report and source_dataset provenance
record that interpretation without a schema change. Chapter detection scans
filing text, so references to another entity's proceedings can misclassify a
filer. Similarly, Item 2.01/5.01 is the spec's acquisition proxy and can
represent asset purchases or other changes in control. SIC identifies current
blank-check filers and may miss former SPACs. As-of limits use filing dates,
not event timestamps. Complete history and historical searches make an all-years
run potentially expensive; bounded dates and reusable caches reduce requests.

## Failure-tag corpus — verified manual load (Issue #19)

Status: loader and Step 0 verified; the user supplied both contact headers.
The SEC public importer completed successfully. Wikidata finished its full
discovery scan with 17 missing-detail gaps (exit 1), described below. Source
collection prepared 17 matched closed-company texts. Product manually
authored the draft; the verified loader inserted 30 tags with zero
verification skips and a rerun skipped all 30 duplicates. Product tagging and the
real 20-tag acceptance output have not happened.

### Existing importers and local coverage

Ran the already-merged `scripts/ingest_yc.ts`, unmodified, with Node 24:

```bash
node --use-env-proxy data-pipeline/scripts/ingest_yc.ts
```

Live results: 6,288 companies created; 1,089 closed, 832 acquired, 4,367
operating. Ten name/year collisions were handled by the existing importer;
zero records skipped. The specific YC source was
[YC directory JSON](https://yc-oss.github.io/api/companies/all.json).
No company importer code was added or changed.

The approved order remains YC → Wikidata → EDGAR public. Wikidata requires
`WIKIDATA_USER_AGENT` with contact details; EDGAR requires `SEC_USER_AGENT`
with organization and contact email. The user supplied both values on resumption. They are passed only as process
environment variables, never written into source or tracked configuration.
Started the already-merged scripts without modifying them:

```bash
node --use-env-proxy data-pipeline/scripts/ingest_wikidata.ts
node --use-env-proxy data-pipeline/scripts/ingest_edgar_public.ts
```

Kaggle is a **known coverage gap**: the raw CSV has not been provided, so
Kaggle remains empty. This session does not solve that gap. Tagging coverage
can improve after a later Kaggle import.

### Step 0 and verified loader

`load_tags.ts` validates the entire nonempty taxonomy before writing. It enables
foreign keys, seeds every pair with `ON CONFLICT DO NOTHING`, then processes
draft lines in the same `BEGIN IMMEDIATE` transaction. Existing taxonomy
descriptions stay intact; missing, malformed, invalid, or duplicate-pair
vocabularies stop the load. Unexpected database errors roll back the transaction.

The local Step 0 command succeeded, loading all 14 vocabulary pairs and no tags:

```bash
node data-pipeline/scripts/load_tags.ts --taxonomy-only
```

The full command, after Product writes the draft, is:

```bash
node data-pipeline/scripts/load_tags.ts
```

Expected `sources.json` shape (example format only; not a collected source):

```json
{
  "company-slug": {
    "company_id": "canonical UUID from the local database",
    "source_url": "https://example.com/postmortem"
  }
}
```

Product's `company` may be that slug or the exact canonical company name.
Exactly one manifest entry must resolve; its ID must exist and be closed.
Every line also needs a root/final type, an exact taxonomy pair, a quote of
at least 20 Unicode characters, the exact manifest URL, and a verbatim
substring of `<slug>.txt`. No quote whitespace normalization occurs. Unsafe
slugs, unreadable texts, malformed JSON and ambiguous mappings are logged and
skipped. Confidence is NULL; extracted_by is `product-agent-manual-v1`.

The loader checks existing company/tag/type/quote tuples under the write lock,
including duplicates within the same draft. Output includes up to 20 newly
inserted samples with canonical names and quotes, plus `verificationSkipped`,
`skipReasons`, and a separate `duplicates` count. Fewer than 20 actual inserts
are reported explicitly; samples are never fabricated. Path overrides are
available as `--db`, `--taxonomy`, `--sources`, `--draft`, and `--texts`.

### Verification and remaining source work

Six offline behavioral tests passed:

```bash
node --test data-pipeline/scripts/load_tags.test.ts
```

They cover partial taxonomy seeding, stored metadata, exact-quote rejection,
each verification category, unsafe/stale source mappings, rerun deduplication,
transaction rollback, fail-fast inputs, and the 20-sample output limit. Synthetic
evidence stays in temporary test databases and is not corpus evidence.
Continuum is unavailable in this worker; the pipeline does not connect to the UI/API.

Post-mortem source URLs used so far: **none**. As agreed, source collection
starts after all three existing importers have populated the local DB. Then
fetch CB Insights, Failory and other matched public retrospectives with curl,
strip HTML into `raw/postmortems/<slug>.txt`, write `sources.json`, and append
every specific downloaded URL here. Do not substitute web-tool summaries.
Product must subsequently read those texts and write `tags_draft.jsonl` by
hand; the Engineer will run the verified load after the user-triggered handoff.

Raw texts, source manifests, drafts and `outcomes.db` remain gitignored. No API
key was added and no LLM API was called. Real corpus insertion/skip counts and
the 20 actual sample tags remain pending; the Step 0 run reported zero draft
lines, zero inserted tags, zero verification skips, and zero duplicates.

### Public importer continuation

Wikidata and then SEC public were started with their default full coverage
settings and Node 24 proxy support. These are potentially long-running imports;
counts will be recorded when they finish. No contact-header value is stored in
this report or source files. Candidate retrospective discovery has begun, but
no post-mortem corpus text has been saved before the full importer run finishes.

### Import-run recovery

The original tool execution session was unavailable at the scheduled follow-up,
and no importer process remained. Completion and exit status therefore cannot
be claimed. A read-only database check found 897 Wikidata-attributed companies:
139 closed and 758 unknown, alongside the 6,288 YC rows already reported.
These are observed partial coverage counts, not a completed Wikidata result.

Resumed the same unmodified Wikidata script, followed by the same unmodified
SEC public script, in a detached runner. Both still use the user-supplied contact
headers exclusively in their process environment. Logs and exit codes now write
to ignored `raw/import-runs/` paths. The runner invokes a one-shot Party follow-up
on completion, rather than relying on an execution-session handle across turns.
The full-database precondition for post-mortem collection remains pending.

### Wikidata lock failure and bounded recovery

The durable Wikidata run exited 1 at 00:14 UTC on October 13 with
`database is locked`, retaining 158,169 Wikidata-attributed companies
(13,429 closed). It issued 4,309 queries, discovered 194,899 entity rows
and visited 180,319 unique QIDs before aborting; these are partial-run
counters, not a completed full import. Five missing-detail entity failures
were also logged: Q137757917, Q141176352, Q24571595, Q55442854, Q7117233.

A status reader can contend with a rollback-journal writer; this may have
contributed to the lock failure, but the failing lock owner is unconfirmed.
Changed only the local DB journal mode to WAL, without editing importer
logic or schema. Integrity check returned ok and foreign_key_check was empty.
Added ignore coverage for SQLite WAL/shared-memory sidecars. Retried the
unchanged Wikidata script once in a durable runner with separate
`raw/import-runs/wikidata-recovery.log` and `.exit` evidence and a
completion-triggered wakeup. It must scan again because the existing
importer has no durable discovery cursor; identity mapping retains existing
rows. Successful full coverage remains unverified, and missing-detail
results may remain gaps even after lock recovery.

### User-requested SEC-first scheduling

Paused the live Wikidata recovery process in place at the user request,
preserving its current in-memory discovery cursor. Verified a separate
SQLite connection could acquire and release a write transaction while it
was paused, so the pause does not hold a database write lock. The existing
SEC run continues unchanged. A detached completion watcher waits on the SEC
process exit event through a Linux pidfd, then resumes Wikidata via its
process handle and requests a one-shot Party follow-up. No status polling,
importer edits, contact-header files, or restarted discovery scan are added.
If an outstanding network request expires during suspension, the existing
importer failure-retry policy handles it after resumption. SEC exit status
and Wikidata completion remain to be verified from durable logs.

### SEC public import completion — October 13, 07:11 UTC

The unchanged existing SEC public importer finished with exit code 0.
Discovery covered 12,885 distinct company CIKs from 4,840 Form 25 filings,
32,772 Form 25-NSE filings and 3,604 primary Item 1.03 filings.
It classified 990 company records as closed and 4,264 as acquired, skipped
7,631 (4,692 unclassified, 370 Chapter 11 without closure, 709 SPAC,
1,860 still filing), matched 242 by name, created 5,007 companies and updated
188. Five ambiguous-name cases and 54 status conflicts were logged.
Classification counts describe incoming evidence, not final stored statuses;
existing terminal status preservation can retain another source outcome.

The completion watcher resumed the suspended Wikidata recovery process and
successfully requested a one-shot follow-up. Wikidata is active again and
must finish before source collection. No company importer logic was modified.
The source/identity coverage is still subject to the documented SEC name-only
matching and bankruptcy/delisting interpretation limits from its original build.

The original sequential-run completion callback reported Wikidata exit 1 and
SEC exit 0. Verified that exit 1 belongs to the aborted first durable
Wikidata run, not the active WAL recovery: `wikidata-recovery.exit` is
absent and its process remains active. Do not treat the original callback
as completion of the recovery or start corpus collection from it.

### Wikidata recovery completion and coverage gaps

The WAL recovery finished its full discovery loop with exit 1 because of
17 missing detail results, not a new lock failure. Counters: 8,233 classes
scanned, 1,035 classes excluded, 12,494 queries issued, 3 retries, 683,494
discovery rows, 516,370 unique QIDs visited, 280,509 companies created,
158,195 QID matches, 175 name/year matches, 166 updates, 24,915 closure writes
and 9 status conflicts. Discovery rows can repeat companies across classes;
they are not a company count. Source filtering skipped 72,856 entities without
English labels, 3,392 excluded entities, 1,243 imprecise/missing inception dates,
18 invalid date orderings and 2,310 name/year update collisions. The retained
DB contains 438,678 Wikidata-origin companies, including 38,357 closed.
All importer logic remains unchanged. The accepted local importer-population
step is performed, but clean Wikidata completion/full detail coverage is not
claimed. No further full rescan was launched for persistent missing details.

Missing-detail QIDs:
Q137757917, Q141176352, Q24571595, Q55442854, Q7117233, Q113691064, Q130210574, Q113446744, Q7037800, Q85140373, Q24207757, Q24567076, Q27566435, Q29649944, Q29842243, Q131319986, Q118070913.

### Collected source texts — Product handoff

Prepared 17 company-specific filenames and a slug-keyed sources.json under
ignored raw/postmortems, using only companies currently closed in this DB.
Each page was fetched directly with curl, then stripped using Python's standard
HTMLParser, decoding HTML entities and dropping script/style/noscript/SVG data.
Block elements became newlines; runs of blank lines were reduced. This is
mechanical text extraction, not summarization or generated retrospective prose.
Product must copy quotes from these final TXT files without further whitespace
changes. Manifest records canonical UUID, display name, exact source URL and
SHA-256 of the final text. Do not edit saved text after tagging begins.

Names and retrospective subjects were checked. Excluded homonymous interview
matches (e.g. a form-builder Tally vs a 1949 company, an airline Swoop vs an app,
and Kolos/Aura/SIP), and success interviews, rather than inventing identity
links. YC founding years are cohort proxies and need not equal article founding
years. Netscape is retained as a non-startup retrospective for Product to assess;
its company/acquisition versus browser-product distinctions must not be guessed.

Corpus sources (one canonical page per company):

| Company | Specific downloaded source |
|---|---|
| Atrium | [Retrospective](https://www.failory.com/cemetery/atrium) |
| Daqri | [Retrospective](https://www.failory.com/cemetery/daqri) |
| Netscape | [Retrospective](https://www.failory.com/cemetery/netscape) |
| 99dresses | [Retrospective](https://mixergy.com/interviews/nikki-durkin-99dresses-interview/) |
| Auctionata | [Retrospective](https://www.failory.com/cemetery/auctionata) |
| BitPass | [Retrospective](https://www.failory.com/cemetery/bitpass) |
| Call9 | [Retrospective](https://www.failory.com/cemetery/call9) |
| Friendster | [Retrospective](https://www.failory.com/cemetery/friendster) |
| Move Loot | [Retrospective](https://www.failory.com/cemetery/move-loot) |
| Munchery | [Retrospective](https://www.failory.com/cemetery/munchery) |
| Shyp | [Retrospective](https://www.failory.com/cemetery/shyp) |
| SideCar | [Retrospective](https://www.failory.com/cemetery/sidecar) |
| Theranos | [Retrospective](https://www.failory.com/cemetery/theranos) |
| Tutorspree | [Retrospective](https://www.failory.com/cemetery/tutorspree) |
| WOW air | [Retrospective](https://www.failory.com/cemetery/wow-air) |
| Observa | [Retrospective](https://www.failory.com/interview/observa) |
| Starsky Robotics | [Retrospective](https://blog.seltzaxmacher.com/the-end-of-starsky-robotics) |

Discovery and supplemental pages fetched:

- [Failory interview index](https://www.failory.com/interview)
- [Failory cemetery index](https://www.failory.com/cemetery)
- [99dresses secondary retrospective](https://www.failory.com/cemetery/99dresses)
  was downloaded for research; the founder interview is the canonical corpus file.

[CB Insights' published post-mortem list](https://www.cbinsights.com/research/startup-failure-post-mortem/)
was consulted through public search to locate original accounts, but direct curl
returned HTTP 403. No blocked-page summary or browser-tool prose was saved as
corpus evidence. Direct CB Insights text remains unavailable; the corpus uses
accessible Failory retrospectives/interview and original founder sources.

Product must now read the files and write tags_draft.jsonl using exact taxonomy
pairs and verbatim evidence, leaving unsupported companies untagged. No draft
was authored by Engineer and no real failure_tags were inserted. Product should
aim for both root and final tags where supported, without assuming that every
source provides either. The Engineer will subsequently run the loader and
report actual insert/skip counts and 20 sample new inserts if evidence supports
that many. Kaggle remains empty due to the absent raw CSV.

### Final manual draft and verified corpus load

Product read all 17 source texts and wrote 30 draft lines, using canonical
manifest slugs, exact taxonomy pairs and verbatim quotes of at least 20
characters. Engineer did not author or reinterpret those tags. Product left
unsupported root or terminal tags absent. Known evidence limitations include
secondary retrospective interpretations, browser/company distinctions in
Netscape, and the 99dresses terminal quote being the interviewer's statement
rather than the founder speaking. Mechanical verification does not establish
independent causal truth or Product acceptance.

Executed the unchanged completed loader against the actual local database:

```bash
node data-pipeline/scripts/load_tags.ts
```

First-run output:

```json
{"lines":30,"inserted":30,"verificationSkipped":0,"duplicates":0,"skipReasons":{},"samples":20}
```

It printed 20 new inserted samples, each including canonical company name,
tag, tag_type, complete source_quote and source_url. The full captured command
output is retained in ignored raw/postmortems/load-result.log. All 30 lines
passed; there are no verification skip reasons to report.

An immediate identical rerun verified actual database deduplication:

```json
{"lines":30,"inserted":0,"verificationSkipped":0,"duplicates":30,"skipReasons":{},"samples":0}
```

Each duplicate was logged as already_loaded. No evidence was removed or
reinserted to manufacture a second sample output. Rerun output is captured
in ignored raw/postmortems/rerun-result.log.

Independent database verification found exactly 30 rows across 17 companies,
18 root tags and 12 final tags. These stored type counts differ from Product's
informal 17-root/13-final summary; all rows retain the draft's actual tag types.
Every row has NULL confidence and extracted_by=product-agent-manual-v1.
Taxonomy contains all 14 pairs. Integrity returned ok; foreign_key_check
was empty. All 17 source-text SHA-256 values still match the manifest.
No raw texts, draft, local database, logs, sidecars or credentials are tracked.
The previously passed six loader behavioral tests cover rejection checks,
rollback, metadata, idempotence and output sample counts; no loader code
changed after those tests. Importer logic remains unchanged. The 17 Wikidata
missing-detail gaps, unavailable direct CB Insights download and absent Kaggle
CSV remain documented coverage limits. No PR is opened in this turn.

### Pre-PR validation

The six standalone loader behavioral tests passed again. `npm ci` completed,
all 164 application tests passed, and the production build passed using a
project-local ignored output directory. A strict standalone TypeScript check
also passed for load_tags.ts and its tests (NodeNext, ESNext, Node types,
allowImportingTsExtensions, noEmit). git diff --check was clean. Continuum
remains unavailable in the worker; these direct checks cover the isolated
loader and confirm the existing application still builds and tests.

## Cohort builder and lean snapshot — 2026-10-13

Delivered `scripts/build_cohorts.ts`, `cohorts.json` and
`companies_snapshot.csv.gz`. Run with Node 24+ from the project directory:

```bash
node data-pipeline/scripts/build_cohorts.ts
node --test data-pipeline/scripts/build_cohorts.test.ts
# Optional positional paths for another initialized database and output directory:
node data-pipeline/scripts/build_cohorts.ts /path/to/outcomes.db /path/to/output
```

No dependencies or importer changes. The reader enables foreign keys, opens
SQLite read-only, and holds a read transaction across both exports. Companies
are streamed in ID order into RFC 4180 CSV (CRLF records, escaped quotes,
quoted commas/newlines, NULL as empty), then gzip level 9. Only the requested
12 columns are exported. IDs are retained for re-aggregation; linkage tables,
external IDs, provenance, tag evidence and internal normalization are excluded.
No plain CSV is persisted or committed. Empty or missing databases fail.

### Source verification and known gaps

All ten Session 7 parts were joined in numeric order before building. The
compressed SHA-256 is
`3d46269e30b919f21e60900a10758623291a70500885c6c4fdb175d50398d08b`.
Decompression completed with gzip integrity validation, SQLite integrity is
`ok`, and `outcomes.db` remains local and gitignored by design.

The handoff described a Wikidata+SEC-only dataset, with Kaggle, YC, Form D and
macro rates absent because importer sessions were isolated. **The supplied
verified database differs on YC:** its company `source_dataset` counts are
438,678 Wikidata, 5,007 `sec_edgar_public`, and 6,288 `yc_directory`, totaling
449,973. There are no Kaggle-origin company rows. No Form D external IDs or
provenance and no macro rates are present (verified directly). We preserve the
actual supplied rows rather than dropping YC to fit the handoff. Separate
importer runs are not a merged comprehensive dataset; restoring missing
sources is out of scope. All companies have NULL `last_funding_year`, so no
median funding-to-closure stat can be emitted from this dataset.

### Coverage and interpretation

There are **6,760 raw cohorts**, preserving industry, business_model and
company_scale without normalization. NULL becomes `unknown`; an existing
literal `unknown` shares that bucket, while empty strings remain distinct.
The sum of cohort n is **449,973**, equal to the full companies table count.

**364 cohorts meet n >= 30**, covering 428,582 of 449,973 companies. These are
large enough for descriptive outcome mix under the specified threshold, but
are not representative population estimates. **6,396 cohorts are thin
(n < 30)**, covering 21,391 of 449,973 companies. Raw labels fragment cohorts,
and the large unknown-industry bucket limits meaningful industry inference.
The largest cohorts meeting the threshold are:

| Raw industry | Business model | Scale | n (base: 449,973 companies) |
|---|---|---|---|
| unknown | unknown | unknown | 342384 |
| unknown | unknown | public | 9729 |
| unknown | unknown | smb | 5870 |
| B2B | unknown | startup | 3191 |
| video game industry | unknown | unknown | 3061 |
| automotive industry | unknown | unknown | 2821 |
| retail | unknown | unknown | 2696 |
| financial services | unknown | unknown | 2250 |
| unknown | unknown | enterprise | 1811 |
| software industry | unknown | unknown | 1663 |

The exact industry-to-BLS-sector map is exported in metadata and used only for
separate display blocks on thin cohorts; it never changes grouping. The map
is ready but unpopulated: **macro_rates has 0 rows**, so **0 of 6,396 thin
cohorts have macro supplementation** today. No aggregate fallback is fabricated.
After merging macro data, matched blocks identify BLS establishments as an
aggregate population, include source and sample_year, and explicitly state
that population n is unavailable in the existing macro schema. Unmapped raw
labels remain without supplementation; no fuzzy matching is used.

Failure tags cover **17 of 449,973 companies (0.00378%)**, with 30 evidence
rows (18 root and 12 final). **Failure-tag statistics are not statistically
usable yet**; they describe a tiny selected retrospective corpus. tagged_n
counts companies with any tag. Root/final lists rank distinct companies per
tag, avoiding duplicate evidence inflation; each share divides by tagged_n,
not full cohort n. Multiple tags per company mean shares need not sum to 1.
Outcome percentages each carry their count and full cohort n. Median months
use `(dissolved_year - last_funding_year) * 12`, explicitly label year
precision, carry sample_n, and are omitted below five eligible closed companies.
Negative gaps, if present in a future dataset, are preserved by that formula;
no unsupported filtering is introduced.

### Snapshot reconciliation and verification

- Database companies: **449,973**; parsed CSV data rows: **449,973** — exact
  match, with no silent truncation. Cohort n totals also match.
- Decompressed CSV: **47,054,361 bytes**; committed gzip: **18,360,804 bytes**.
- Independent Python `csv` parsing compared all 12 fields of every exported
  row with `SELECT ... FROM companies ORDER BY id`, including NULL handling.
- Focused Node tests pass: scale separation, raw and NULL grouping, n=30
  thin boundary, distinct tag counts/shares, four outcome percentages, median
  omission below five and odd/even medians, separate macro population blocks,
  no mapping normalization, multiline/comma/quote CSV escaping, empty-input
  refusal, read-only database and deterministic reruns.
- Full-data rerun produces identical JSON and gzip SHA-256 values; the database
  SHA-256 is unchanged. JSON is sorted by raw tuple, tag ties by exact text,
  CSV by ID, macro rows by industry/year/age/source, with no clock metadata.
- Continuum is unavailable in this worker. Focused tests and direct full-data
  checks cover the standalone pipeline; no app/API/UI code changed.

Derived-file SHA-256 values:

```text
cohorts.json: eb1b94a915c48fcf7cede1e13b3d832a421f314d3d5de53c41f3e40c01eae67a
companies_snapshot.csv.gz: 490805c0d773fa9c71ec66b4a9ed3b71a49ca3abfc6e6da686ddf625e0aef6be
```

This is the first commit of database-derived data to the repository. Only the
two derived data files are committed, alongside the builder, tests and report;
`outcomes.db` itself remains local/gitignored. The lean snapshot supports later
re-slicing without rerunning importers, but intentionally cannot reconstruct
excluded linkage/provenance/tag tables. Delivery is through the existing
session branch and a PR against main, never a direct push to main.
