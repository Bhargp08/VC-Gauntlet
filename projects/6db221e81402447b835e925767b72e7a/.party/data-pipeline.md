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

## Failure-tag verification

Run `node data-pipeline/scripts/load_tags.ts --taxonomy-only` to seed every
validated taxonomy pair before the manual draft exists. After Product tags,
run the same command without `--taxonomy-only`. Tests:
`node --test data-pipeline/scripts/load_tags.test.ts`.
The loader defaults to ignored `raw/postmortems/sources.json` and
`tags_draft.jsonl`. Manifest keys are safe lowercase hyphenated slugs; values
are `{company_id, source_url}`. Draft `company` accepts a manifest slug or
exact canonical name, resolving exactly one source entry. Local UUIDs are
specific to the DB; rebuild source mappings after rebuilding that DB.
Duplicate skips are separate from verification skips. Output samples represent
only new inserts from that invocation. No database or raw corpus is committed.

For a long live importer run, enable local SQLite WAL mode before concurrent
status reads. The default rollback journal can allow even read-only aggregate
checks to block a writer whose connection has no busy timeout. The observed
Wikidata run aborted with `database is locked`; the exact lock owner was not
identified. WAL reduces reader/writer contention without changing importer
logic or schema. Keep `outcomes.db-*` sidecars ignored alongside `outcomes.db`.
The Wikidata importer has no persisted scan cursor: a recovery rerun re-fetches
discovery and details while its QID identity mappings retain existing rows.

Manual-tagging source handoff: the ignored `raw/postmortems/sources.json`
manifest now records display names and text hashes as well as IDs/URLs. Product
copies quotes directly from final TXT files; never edit or regenerate these
texts once a draft exists without re-verifying every quote. Avoid attaching a
homonymous article to a company based only on its slug: compare the company,
industry and location. In this run CB Insights curl returned 403; report that
source as unavailable, and use accessible original founder pages rather than
saving web-tool summaries. All downloaded source URLs belong in BUILD_REPORT.md.
