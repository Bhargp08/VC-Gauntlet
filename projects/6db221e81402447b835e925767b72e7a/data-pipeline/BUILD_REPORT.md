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

## SEC EDGAR public outcomes importer (Issue #16)

Delivered `scripts/ingest_edgar_public.ts`, shared exact name normalization in
`scripts/lib/normalize_name.ts`, and standalone Node tests. No schema or app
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
The Form D implementation was not present on this branch; the shared module
implements its pinned normalization policy for reuse.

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
