-- Enable this on every importer/reader connection, before any transaction.
PRAGMA foreign_keys = ON;

BEGIN;

CREATE TABLE companies (
    id TEXT NOT NULL PRIMARY KEY,
    name TEXT NOT NULL,
    name_normalized TEXT NOT NULL,
    industry TEXT,
    business_model TEXT,
    country TEXT,
    founded_year INTEGER,
    -- YC batch year only. Never a substitute for founded_year.
    yc_batch_year INTEGER,
    dissolved_year INTEGER,
    last_funding_year INTEGER,
    total_funding_usd REAL CHECK (total_funding_usd >= 0),
    status TEXT NOT NULL DEFAULT 'unknown'
        CHECK (status IN ('operating', 'closed', 'acquired', 'ipo', 'unknown')),
    status_source TEXT,
    status_checked_at TEXT,
    company_scale TEXT NOT NULL DEFAULT 'unknown'
        CHECK (company_scale IN ('startup', 'smb', 'public', 'enterprise', 'unknown')),
    source_dataset TEXT NOT NULL,
    -- NULL incorporation jurisdiction is unknown and is not a match wildcard.
    -- Form D matches on this value, never on the business address.
    incorporation_jurisdiction TEXT,
    -- SEC STATEORCOUNTRY. Stored and attributed separately; not an identity key.
    business_address_state TEXT,
    customer_type TEXT
        CHECK (customer_type IS NULL OR customer_type IN ('B2B', 'B2C', 'B2B2C', 'B2G')),
    CHECK (dissolved_year >= founded_year),
    UNIQUE (name_normalized, founded_year)
);

CREATE TABLE external_ids (
    company_id TEXT NOT NULL REFERENCES companies(id),
    source_dataset TEXT NOT NULL,
    native_id TEXT NOT NULL,
    PRIMARY KEY (source_dataset, native_id)
);

CREATE INDEX external_ids_company_id ON external_ids(company_id);

CREATE TABLE taxonomy (
    tag TEXT NOT NULL,
    tag_type TEXT NOT NULL CHECK (tag_type IN ('root', 'final')),
    description TEXT NOT NULL CHECK (length(trim(description)) > 0),
    PRIMARY KEY (tag, tag_type)
);

CREATE TABLE failure_tags (
    company_id TEXT NOT NULL REFERENCES companies(id),
    tag TEXT NOT NULL,
    tag_type TEXT NOT NULL CHECK (tag_type IN ('root', 'final')),
    confidence REAL CHECK (confidence BETWEEN 0 AND 1),
    source_quote TEXT,
    source_url TEXT,
    extracted_by TEXT,
    FOREIGN KEY (tag, tag_type) REFERENCES taxonomy(tag, tag_type)
);

CREATE INDEX failure_tags_company_id ON failure_tags(company_id);

CREATE TABLE provenance (
    company_id TEXT NOT NULL REFERENCES companies(id),
    field TEXT NOT NULL,
    source_dataset TEXT NOT NULL,
    fetched_at TEXT NOT NULL,
    PRIMARY KEY (company_id, field)
);

-- Ambiguous Form D name collisions held for review. A row here is not a merge.
CREATE TABLE identity_reviews (
    source_dataset TEXT NOT NULL,
    native_id TEXT NOT NULL,
    candidate_company_id TEXT NOT NULL REFERENCES companies(id),
    reason TEXT NOT NULL,
    recorded_at TEXT NOT NULL,
    -- Incoming value that was not written, such as a conflicting jurisdiction.
    detail TEXT,
    PRIMARY KEY (source_dataset, native_id, candidate_company_id, reason)
);

-- Form C financing facts. Amounts stay distinct and never update companies.status.
CREATE TABLE financing_events (
    source_dataset TEXT NOT NULL,
    native_id TEXT NOT NULL,
    company_id TEXT REFERENCES companies(id),
    cik TEXT,
    submission_type TEXT,
    filing_date TEXT,
    amount_target REAL CHECK (amount_target IS NULL OR amount_target >= 0),
    amount_maximum REAL CHECK (amount_maximum IS NULL OR amount_maximum >= 0),
    amount_raised REAL CHECK (amount_raised IS NULL OR amount_raised >= 0),
    legal_status_form TEXT,
    reporting_terminated INTEGER NOT NULL DEFAULT 0 CHECK (reporting_terminated IN (0, 1)),
    fetched_at TEXT NOT NULL,
    PRIMARY KEY (source_dataset, native_id)
);

CREATE INDEX financing_events_company_id ON financing_events(company_id);

-- Raw GLEIF legal-entity events. These rows do not change companies.status.
CREATE TABLE legal_entity_events (
    source_dataset TEXT NOT NULL,
    native_id TEXT NOT NULL,
    company_id TEXT REFERENCES companies(id),
    lei TEXT NOT NULL,
    event_type TEXT NOT NULL,
    event_status TEXT,
    effective_date TEXT,
    recorded_date TEXT,
    fetched_at TEXT NOT NULL,
    PRIMARY KEY (source_dataset, native_id)
);

CREATE INDEX legal_entity_events_company_id ON legal_entity_events(company_id);

-- Provenance for a later field edit. Not written by the population importers.
CREATE TABLE field_changes (
    company_id TEXT NOT NULL REFERENCES companies(id),
    field TEXT NOT NULL,
    old_value TEXT,
    new_value TEXT,
    source_dataset TEXT NOT NULL,
    source_url TEXT,
    evidence_url TEXT,
    recorded_at TEXT NOT NULL
);

CREATE INDEX field_changes_company_id ON field_changes(company_id);

-- Old taxonomy labels kept when two labels were merged. Not a company merge.
CREATE TABLE taxonomy_label_audit (
    old_tag TEXT NOT NULL,
    old_tag_type TEXT NOT NULL,
    new_tag TEXT NOT NULL,
    new_tag_type TEXT NOT NULL,
    note TEXT NOT NULL,
    PRIMARY KEY (old_tag, old_tag_type)
);

CREATE TABLE macro_rates (
    industry TEXT NOT NULL,
    firm_age_years INTEGER NOT NULL,
    pct_survived REAL NOT NULL CHECK (pct_survived BETWEEN 0 AND 100),
    sample_year INTEGER NOT NULL,
    source TEXT NOT NULL,
    PRIMARY KEY (industry, firm_age_years, sample_year, source)
);

COMMIT;
