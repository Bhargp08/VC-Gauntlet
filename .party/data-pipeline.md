# Outcomes pipeline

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
