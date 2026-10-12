# Outcomes importers

The outcomes pipeline is under `data-pipeline/` and is independent of the debate
app/API. Isolated ingestion script changes do not require a frontend preview.
Use Node 24 for native `.ts` execution and built-in `node:sqlite`; no loader or
new package is needed. Enable SQLite foreign keys before every transaction.

`data-pipeline/scripts/lib/normalize.ts` is the shared exact-match policy copied
verbatim from the Kaggle importer session. It trims, lowercases, collapses
whitespace and removes repeated legal suffixes. Match external ID before a
normalized name + known founded year; new canonical rows use UUID v4.

The Wikidata one-shot importer requires `WIKIDATA_USER_AGENT` with contact
details. It queries WDQS sequentially, partitions classes and entities, and
uses bounded failure retries. Its nine offline tests run with:

```bash
node --test data-pipeline/scripts/ingest_wikidata.test.ts
```

Shared status ranks are YC > SEC public > Kaggle = Wikidata > Form D. The SEC
public rank is reserved for its importer. `canWriteStatus` retains the YC
helper's equal-rank behavior; Wikidata uses the exported `rank` with its stricter
policy: no overwrite of YC/SEC public even when unknown, and no equal-rank
known-status overwrite. Do not assume the helper alone implements every
importer's status policy. See `data-pipeline/BUILD_REPORT.md` for details.
