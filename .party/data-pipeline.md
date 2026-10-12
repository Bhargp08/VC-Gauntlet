# Outcomes data pipeline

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

Shared Form D-spec normalization lives at `scripts/lib/normalize_name.ts`
(export `normalizeName`). Public outcomes match CIK before unique name only;
the earliest filing year is a coverage proxy and is never a matching key.
See `data-pipeline/BUILD_REPORT.md` for source precedence and cache refresh.
