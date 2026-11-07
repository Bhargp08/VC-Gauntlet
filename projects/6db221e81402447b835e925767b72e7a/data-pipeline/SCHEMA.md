# Outcomes database foundation

This SQLite database will supply a future read-only `cohorts.json` feed to
Venture Gauntlet. The debate app does not open or mutate this database. This
foundation contains no importer, tagger, cohort generator, or app integration.

## Creating the database

From this directory, create a fresh database:

```bash
sqlite3 outcomes.db < schema.sql
```

`schema.sql` creates the empty tables in a transaction, including nullable
`companies.incorporation_jurisdiction`, `companies.business_address_state`,
and `identity_reviews`. It does not seed the vocabulary.
`scripts/lib/migrate.ts` adds those objects to a database created before
them, without rewriting company ids or rows and without reading filings.
Run it before Form D writes to an older file; fresh databases already
include the objects. A leftover `state` column from the unreleased
combined-token draft is ignored and is not the match key. `taxonomy.json` is the single source of truth for the
agreed CB Insights-derived categories and their root/final variants; the
descriptions are local explanations, not quotations from source material.

**Every connection must execute `PRAGMA foreign_keys = ON` before starting a
transaction.** SQLite foreign-key enforcement is connection-local; the pragma
in `schema.sql` does not configure later connections. Parent deletes and key
updates are restricted when referenced; no automatic cascade is configured.

## Tables

### companies

One canonical row per company, across startup, SMB, public, enterprise, and
unknown scale. `company_scale` is a best-effort source classification, not a
partition or exclusion rule. It and `status` are required, default to
`unknown`, and have CHECK constraints for the allowed values.

| Columns | Meaning |
|---|---|
| `id` | Source-independent UUID stored as TEXT; assigned once by the importer and retained on updates. |
| `name`, `name_normalized` | Display name and required normalized name for exact matching. |
| `industry`, `business_model`, `country` | Optional source-supplied company attributes. |
| `incorporation_jurisdiction` | Optional exact incorporation jurisdiction. NULL is unknown and is not a match wildcard. Form D stores normalized `JURISDICTIONOFINC` and matches on it. |
| `business_address_state` | Optional business-address code from SEC `STATEORCOUNTRY`. Not an identity key. |
| `founded_year`, `dissolved_year`, `last_funding_year` | Optional INTEGER calendar years; dissolution cannot precede founding when both are known. |
| `total_funding_usd` | Optional REAL funding amount in USD, constrained to be nonnegative. |
| `status` | `operating`, `closed`, `acquired`, or `unknown`. |
| `status_source`, `status_checked_at` | Source for the current status and when it was checked. |
| `company_scale` | `startup`, `smb`, `public`, `enterprise`, or `unknown`. |
| `source_dataset` | Required dataset that first created this row; it does not change when another source updates a field. |

Choose UUIDs rather than hashes of name and founding year: correcting a name
or filling in a year must not change identity. Importers generate UUIDs (for
example UUID v4); SQL stores them as TEXT and does not generate, validate the
UUID format, or enforce immutability. The primary key rejects duplicate IDs.
Missing optional facts use NULL, rather than fabricated zeros or dates.
Timestamp columns use ISO-8601 TEXT (prefer UTC, such as
`2026-10-12T20:00:00Z`); importers are responsible for timestamp formatting.

### external_ids

`company_id` references `companies.id`. The composite primary key
`(source_dataset, native_id)` ensures each source record maps to exactly one
canonical company. A company can have multiple source identifiers, including
multiple identifiers within one dataset; all three columns are required.
The index on `company_id` supports finding a company's source mappings.

Later importers must follow this matching sequence:

1. Look up `(source_dataset, native_id)` in `external_ids`; update the matched
   canonical row in place if found.
2. Otherwise, exact-match `name_normalized` and a known `founded_year` in
   `companies` using the same normalization policy across importers.
3. If matched, reuse its UUID and add the external mapping. Otherwise generate
   a new UUID, insert the company, and add the mapping in one transaction.

Form D does not use step 2. Bharg's rule is that incorporation jurisdiction
is the match key and business-address state stays a separate fact. After the
CIK exact id, Form D matches only when the normalized name and a known
`incorporation_jurisdiction` hit exactly one row. Unknown jurisdiction does
not match any name. More than one row with the same name and jurisdiction is
recorded in `identity_reviews` and is not merged. A different non-NULL
jurisdiction or address already stored on the matched row is left in place;
the incoming value is kept in `identity_reviews.detail`. Name-only and
name-plus-year are not confident Form D matches. `JURISDICTIONOFINC` is stored
as normalized text, not mapped onto the address code.

`UNIQUE(name_normalized, founded_year)` rejects duplicate known name/year
pairs. SQLite permits multiple rows with the same normalized name and NULL
founding year; a missing year is not a reliable cross-source match. This phase
does not implement normalization, fuzzy deduplication, or uncertain matches.
Importers must agree on a normalization policy before ingestion.

For example, `yc_directory` can attach its external identifier to a row first
created by `kaggle` and update its status with the later importer’s source
precedence policy. The original `source_dataset` stays `kaggle`; update
`status_source`, `status_checked_at`, and relevant provenance together.
This foundation supplies the identity model but implements no precedence rule.

### taxonomy

`tag` and `tag_type` form the composite primary key; a tag may have both a
`root` and a `final` variant. `tag_type` is CHECK-constrained to those two
values. `description` is required and cannot be empty or whitespace-only
spaces. The JSON vocabulary is not duplicated in SQL or this document.

A root tag describes an underlying cause; a final tag describes the terminal
event. Evidence determines which variant applies. Do not infer a root cause
solely from a final event.

### failure_tags

`company_id` references the canonical company. `(tag, tag_type)` references
the exact taxonomy pair, and `tag_type` also has a CHECK constraint. An
optional REAL `confidence` is in the inclusive range 0–1; NULL means not
assessed. `source_quote`, `source_url`, and `extracted_by` retain optional
evidence text, its location, and the extractor identity or version.

This table allows multiple evidence rows for a company/tag pair; it does not
choose an evidence deduplication policy. The company index supports lookups.
A company with no documented failure reason has **zero rows** here. Do not
add an `other` tag for missing evidence: that tag requires a documented reason
outside the named categories. No flag or separate undocumented-failure table
exists. Tags do not automatically change company status.

### provenance

Required `company_id`, `field`, `source_dataset`, and `fetched_at` identify
which dataset supplied a field of the canonical company row and when it was
fetched. `company_id` is a foreign key. `(company_id, field)` is the primary
key: this records current attribution, not a history log. Later importers
upsert attribution when they replace a field. `field` names the attributed
company column; its spelling is an importer responsibility. `fetched_at` is
ISO-8601 TEXT.

### macro_rates

Required `industry`, INTEGER `firm_age_years`, REAL `pct_survived`, INTEGER
`sample_year`, and `source` describe population-level survival observations
such as Census/BLS rates. `pct_survived` is a percentage in the inclusive
range 0–100, not a fraction. `(industry, firm_age_years, sample_year, source)`
identifies an observation and permits comparisons between sources and years.

These facts describe populations rather than individual companies. That
**difference in granularity** is why this table is separate and has no company
foreign key. It is not a scale/category split: all companies still live in
`companies`, regardless of `company_scale`. A population survival rate is not
evidence for an individual company's status or failure reason.

The `bls_bed_table7` source measures **establishments** (business locations),
not firms. For this source, `sample_year` is the opening-year cohort and
`firm_age_years` is years since that cohort opened, despite the column name.
`industry` is the published sector name; `pct_survived` is survival since birth.
The loader uses all 20 files at
`https://www.bls.gov/bdm/us_age_naics_{NN}_table7.txt`, listed on the
[BLS establishment age page](https://www.bls.gov/bdm/bdmage.htm).
It does not match these population observations to companies.

From the project directory, run with Node 24 (native TypeScript and SQLite):

```bash
node data-pipeline/scripts/load_macro_rates.ts
node data-pipeline/scripts/load_macro_rates.ts --offline
node --test data-pipeline/tests/load_macro_rates.test.mjs
```

Downloads use a descriptive User-Agent and are cached in `raw/bls/`.
Offline mode never fetches. `--db PATH` and `--cache DIR` allow isolated runs;
defaults are relative to the script, independent of the working directory.
Each file commits independently. Missing or failed files are reported while
others continue; any file failure sets a nonzero exit status. A failed online
download never silently falls back to stale cache. Revisions update existing
rates, and identical observations are left unchanged. Only the survival-since-
birth column's `_`/`N` markers suppress a rate; a missing previous-year
comparison does not suppress the valid age-zero observation.

## Taxonomy loading: post-mortem tagger handoff

The later post-mortem tagger session must add a step at the start of its
`load_tags.ts`, before inserting any `failure_tags`:

1. Enable foreign keys before beginning a transaction.
2. Read and validate `taxonomy.json` as an array of
   `{tag, tag_type, description}` entries.
3. Insert every vocabulary entry using a prepared statement, within the
   loading transaction:

```sql
INSERT INTO taxonomy (tag, tag_type, description)
VALUES (?, ?, ?)
ON CONFLICT (tag, tag_type) DO NOTHING;
```

4. Only then insert the extracted failure tags and commit.

Skipping existing pairs is idempotent and also loads newly added entries
when the table is already partially populated. Do not only test whether the
table is empty. Existing descriptions remain unchanged; changes to them need
an explicit later update policy. A missing or invalid JSON file must fail the
load rather than silently bypass vocabulary constraints. This session creates
no `load_tags.ts` and does not persist taxonomy rows in a database.

## Form C financing and GLEIF legal events

`financing_events` stores one SEC Form C accession. `amount_target` is
`OFFERINGAMOUNT` and `amount_maximum` is `MAXIMUMOFFERINGAMOUNT`.
`amount_raised` stays NULL because the quarterly extract has no sold-amount
column. `reporting_terminated` is 1 only for submission type `C-TR` and does
not change `companies.status`. The issuer is `FORM_C_SUBMISSION.CIK`.
`COMMISSIONCIK` is the intermediary and is not a company id. Co-issuer rows
do not create companies. A CIK already on `sec_edgar_formd`,
`sec_edgar_public`, or `sec_edgar_formc` attaches to that company. More than
one company for the same CIK is an `identity_reviews` row and the event is
stored without a company. Unmatched issuers get a new company with status
`unknown`.

`legal_entity_events` stores raw GLEIF entity status, registration status,
and successor LEIs. None of those update `companies.status`. A LEI links only
when its registration authority is in the caller-supplied allow-list and
`registeredAs` equals exactly one existing SEC CIK. No SEC registration
authority id was verified, and a bare `registeredAs` value is not treated as
a CIK, so the command-line entry refuses to load a golden copy.

## Git hygiene

`raw/.gitkeep` preserves the raw directory. `.gitignore` excludes `raw/*`
except that placeholder and excludes `outcomes.db`. `taxonomy.json` and any
future `cohorts.json` remain trackable. No raw dataset or database is committed.
