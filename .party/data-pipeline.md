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
