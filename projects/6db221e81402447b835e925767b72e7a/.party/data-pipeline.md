# Local data pipeline

`data-pipeline/` is independent of the debate UI and API. Its `outcomes.db`
and `raw/*` datasets are gitignored. Keep `schema.sql` unchanged unless a
schema task explicitly authorizes changes; consult `SCHEMA.md` first.

The offline Kaggle importer runs on Node 24 with no dependencies:

```bash
node data-pipeline/scripts/ingest_kaggle.ts [filename.csv]
node --test data-pipeline/scripts/ingest_kaggle.test.ts
```

Run from this project directory. The importer resolves input/schema/database
paths relative to its own location. A filename argument is a basename inside
`raw/`; without it exactly one `*.csv` must exist. Tests use temporary local
fixtures, never real datasets or network requests.

Kaggle's CLI entry-point guard compares `realpathSync` paths so invocation
through a symlinked directory works (including macOS temporary directories).
The existing CLI test exercises an explicit directory symlink on every run.

Other importers should reuse `data-pipeline/scripts/lib/normalize.ts`'s
`normalizeName`: trim, lowercase, collapse whitespace, strip repeated trailing
legal suffixes. Use source native IDs first, then exact normalized name plus a
known founding year; generate UUID v4 only for new companies. NULL years do
not identify a cross-source match. Keep original `source_dataset` attribution.
Kaggle preserves non-unknown statuses and all YC-attributed statuses, fills
only NULL facts, and skips previously linked native IDs. See the pipeline
build report for the exact dedup limitations and malformed-CSV policy.

## Wikidata ingestion

The Wikidata importer requires `WIKIDATA_USER_AGENT` with contact details.
It queries WDQS sequentially, partitions classes and entities, and uses bounded
failure retries. Run its nine offline tests from this project directory:

```bash
node --test data-pipeline/scripts/ingest_wikidata.test.ts
```

Shared status ranks are YC > SEC public > Kaggle = Wikidata > Form D. The SEC
public rank is reserved for its importer. `canWriteStatus` retains the YC
helper's equal-rank behavior; Wikidata uses the exported `rank` with its stricter
policy: no overwrite of YC/SEC public even when unknown, and no equal-rank
known-status overwrite. Do not assume the helper alone implements every
importer's status policy. See `data-pipeline/BUILD_REPORT.md` for details.
