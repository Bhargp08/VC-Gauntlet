# Outcomes data importers

The outcomes pipeline lives at `projects/6db221e81402447b835e925767b72e7a/data-pipeline`.
Use Node 24+ for plain `.ts` execution and built-in `node:sqlite`, without adding
npm dependencies. Apply the existing schema and enable foreign keys before
transactions. Importer IDs are persistent UUID v4; external IDs resolve before
exact name plus known founding-year matching. NULL years never name-match.

Form D supplies fundraising evidence, never company-status evidence. Its importer
preserves existing status fields and other sources' funding provenance. The
shared `scripts/lib/normalize.ts` exports `normalizeName`: lowercase, collapse
punctuation/whitespace, remove repeated legal suffixes, including dotted LLC/LP.
Other importers should reuse this helper for consistent exact matches.

The real SEC quarterly tables use `TESTORLIVE` for LIVE/TEST, `SUBMISSIONTYPE` for
D/D/A, and `FILING_DATE` with a time (`2015-03-31 17:28:10`). Preserve time when
selecting the latest amendment. These were verified against 2015 Q1; the PDF
uses a different date representation. Read actual quarter links from the SEC
Form D datasets page; ZIP paths changed in 2026. `SEC_USER_AGENT` must contain
an organization and contact email. Raw archives and smoke databases go in the
ignored `raw/` directory. Use `--quarter` only with a fresh disposable `--db`;
normal reruns must recompute the full history.

Run focused Form D checks from the project directory:

```bash
node --test data-pipeline/scripts/ingest_formd.test.ts
```

`BUILD_REPORT.md` records source precedence, funding calculation, live-quarter
verification, and exact-match/missing-year limitations. The pipeline has no web
surface; running it does not require modifying the app or API.

## Macro rates

The pipeline lives in `projects/6db221e81402447b835e925767b72e7a/data-pipeline`.
It is independent of the debate app; the app does not read `outcomes.db`.
The standalone BLS loader runs directly on Node 24 using native SQLite and
TypeScript support. See the pipeline's `SCHEMA.md` for commands and semantics.
Focused checks: `node --test data-pipeline/tests/load_macro_rates.test.mjs`
from the project directory. Raw BLS caches and SQLite output are gitignored;
test fixtures belong under `tests/fixtures`, never `raw`.

BLS Table 7 is establishment-level data. Do not join its rates to companies
or introduce company-table access in this loader. `sample_year` identifies
the opening cohort, not the observation year.

The worker's successful live validation used Node 24's `--use-env-proxy`
flag to honor its network proxy. This is an environment-specific Node option,
not a loader dependency. Ordinary offline runs need no network flags.

## EDGAR public outcomes

The pipeline lives in `projects/6db221e81402447b835e925767b72e7a/data-pipeline`.
Importers use the existing `schema.sql` and importer-assigned UUID v4 IDs.
`raw/` and `outcomes.db` are ignored; never commit fetched SEC data.

`ingest_edgar_public.ts` runs directly on Node 24+ with native TypeScript
stripping and `node:sqlite`. It requires `SEC_USER_AGENT` and an initialized
SQLite database. Its standalone tests run with
`node --test scripts/ingest_edgar_public.test.ts` from `data-pipeline`.
`EDGAR_LIVE_QUARTER=1` additionally checks 2023 Q1 source discovery and three
sample filers, requiring SEC access and the user-agent environment variable.

Shared Form D-spec normalization lives at `scripts/lib/normalize.ts`
(export `normalizeName`). Public outcomes match CIK before unique name only;
the earliest filing year is a coverage proxy and is never a matching key.
See `data-pipeline/BUILD_REPORT.md` for source precedence and cache refresh.

## Derived cohorts and snapshot

`node data-pipeline/scripts/build_cohorts.ts [database-path] [output-directory]`
reads an existing database without modifying it and writes `cohorts.json` and
`companies_snapshot.csv.gz`. Defaults are relative to the script. Focused tests:
`node --test data-pipeline/scripts/build_cohorts.test.ts` from the project directory.
The CSV preserves all companies but excludes linkage, provenance and failure-tag
rows. Read BUILD_REPORT.md's dated coverage section before interpreting this
first snapshot: source coverage is incomplete, macro_rates is empty, and only
17 companies have failure tags. Do not assume isolated importer-session databases
were merged. Verify actual source counts; Session 7's supplied database included
YC rows despite its handoff describing Wikidata+SEC only. The database remains
ignored; the two derived outputs are intentionally tracked.
