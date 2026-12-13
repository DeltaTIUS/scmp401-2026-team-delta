-- =====================================================================
-- Secure Web-Based Banking System: physical schema (Milestone 3)
-- Target: PostgreSQL 16
-- Implements docs/database/3-data-dictionary.md (constraints C1-C14,
-- indexes in section 3.9) and the roles of architecture section 4.3.
-- Run as the migration owner (bank_migrator) on an empty database.
-- =====================================================================

CREATE EXTENSION IF NOT EXISTS pgcrypto;   -- gen_random_uuid()

CREATE SCHEMA IF NOT EXISTS auth;
CREATE SCHEMA IF NOT EXISTS account;
CREATE SCHEMA IF NOT EXISTS ledger;
CREATE SCHEMA IF NOT EXISTS audit;
CREATE SCHEMA IF NOT EXISTS outbox;
CREATE SCHEMA IF NOT EXISTS config;

-- ---------------------------------------------------------------------
-- auth.users  (SR-1.1, SR-1.2, CR-2, CR-3)
-- ---------------------------------------------------------------------
CREATE TABLE auth.users (
    user_id             UUID          NOT NULL DEFAULT gen_random_uuid(),
    full_name           VARCHAR(100)  NOT NULL,
    email               VARCHAR(254)  NOT NULL,
    phone               VARCHAR(20)   NOT NULL,
    password_hash       CHAR(60)      NOT NULL,              -- BCrypt cost 12
    role                VARCHAR(10)   NOT NULL DEFAULT 'CUSTOMER',
    status              VARCHAR(10)   NOT NULL DEFAULT 'ACTIVE',
    failed_login_count  SMALLINT      NOT NULL DEFAULT 0,
    locked_until        TIMESTAMPTZ   NULL,
    created_at          TIMESTAMPTZ   NOT NULL DEFAULT now(),
    CONSTRAINT pk_users              PRIMARY KEY (user_id),
    CONSTRAINT uq_users_email        UNIQUE (email),
    CONSTRAINT uq_users_phone        UNIQUE (phone),
    CONSTRAINT ck_users_role         CHECK (role IN ('CUSTOMER','ADMIN','AUDITOR')),
    CONSTRAINT ck_users_status       CHECK (status IN ('ACTIVE','LOCKED','FROZEN')),
    CONSTRAINT ck_users_failed_login CHECK (failed_login_count >= 0)
);

-- ---------------------------------------------------------------------
-- auth.mfa_factors  (SR-1.3, CR-2)   users 1:N mfa_factors
-- ---------------------------------------------------------------------
CREATE TABLE auth.mfa_factors (
    factor_id    UUID        NOT NULL DEFAULT gen_random_uuid(),
    user_id      UUID        NOT NULL,
    method       VARCHAR(4)  NOT NULL,
    secret_enc   BYTEA       NULL,                -- AES-256 encrypted TOTP secret
    is_verified  BOOLEAN     NOT NULL DEFAULT FALSE,
    created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT pk_mfa_factors        PRIMARY KEY (factor_id),
    CONSTRAINT fk_mfa_factors_user   FOREIGN KEY (user_id)
        REFERENCES auth.users (user_id) ON DELETE RESTRICT,
    CONSTRAINT ck_mfa_factors_method CHECK (method IN ('TOTP','SMS')),
    CONSTRAINT ck_mfa_factors_secret CHECK (method = 'SMS' OR secret_enc IS NOT NULL)
);
CREATE INDEX ix_mfa_factors_user ON auth.mfa_factors (user_id);

-- ---------------------------------------------------------------------
-- account.accounts  (SR-2.1, SR-2.2, SR-2.3)   users 1:N accounts
-- ---------------------------------------------------------------------
CREATE TABLE account.accounts (
    account_id       UUID          NOT NULL DEFAULT gen_random_uuid(),
    account_number   CHAR(10)      NOT NULL,
    user_id          UUID          NOT NULL,
    account_type     VARCHAR(7)    NOT NULL,
    currency         CHAR(3)       NOT NULL DEFAULT 'USD',
    balance          DECIMAL(15,2) NOT NULL DEFAULT 0.00,
    overdraft_limit  DECIMAL(15,2) NOT NULL DEFAULT 0.00,
    status           VARCHAR(6)    NOT NULL DEFAULT 'ACTIVE',
    created_at       TIMESTAMPTZ   NOT NULL DEFAULT now(),
    CONSTRAINT pk_accounts               PRIMARY KEY (account_id),
    CONSTRAINT uq_accounts_number        UNIQUE (account_number),                                  -- C10
    CONSTRAINT fk_accounts_user          FOREIGN KEY (user_id)
        REFERENCES auth.users (user_id) ON DELETE RESTRICT,                                          -- C14
    CONSTRAINT ck_accounts_number_format CHECK (account_number ~ '^[0-9]{10}$'),
    CONSTRAINT ck_accounts_type          CHECK (account_type IN ('CURRENT','SAVINGS')),
    CONSTRAINT ck_accounts_status        CHECK (status IN ('ACTIVE','FROZEN','CLOSED')),
    CONSTRAINT ck_accounts_balance_floor CHECK (balance + overdraft_limit >= 0.00),                -- C1
    CONSTRAINT ck_accounts_overdraft     CHECK (overdraft_limit BETWEEN 0 AND 500),                -- C2
    CONSTRAINT ck_accounts_savings_rule  CHECK (account_type = 'CURRENT'
                                                OR (overdraft_limit = 0 AND balance >= 100.00))     -- C3
);
CREATE INDEX ix_accounts_user ON account.accounts (user_id);

-- ---------------------------------------------------------------------
-- ledger.transactions  (SR-3.1, SR-3.2, CR-1)
-- Resolves the M:N relationship between accounts. Immutable.
-- ---------------------------------------------------------------------
CREATE TABLE ledger.transactions (
    transaction_id     UUID          NOT NULL DEFAULT gen_random_uuid(),
    source_account_id  UUID          NULL,           -- NULL for DEPOSIT / INTEREST
    target_account_id  UUID          NULL,           -- NULL for WITHDRAWAL
    amount             DECIMAL(15,2) NOT NULL,
    tx_type            VARCHAR(17)   NOT NULL,
    status             VARCHAR(9)    NOT NULL,
    failure_code       VARCHAR(40)   NULL,
    request_id         UUID          NOT NULL,        -- Idempotency-Key
    initiated_by       UUID          NOT NULL,
    created_at         TIMESTAMPTZ   NOT NULL DEFAULT now(),
    CONSTRAINT pk_transactions             PRIMARY KEY (transaction_id),
    CONSTRAINT uq_transactions_request     UNIQUE (request_id),                                     -- C7
    CONSTRAINT fk_transactions_source      FOREIGN KEY (source_account_id)
        REFERENCES account.accounts (account_id) ON DELETE RESTRICT,
    CONSTRAINT fk_transactions_target      FOREIGN KEY (target_account_id)
        REFERENCES account.accounts (account_id) ON DELETE RESTRICT,
    CONSTRAINT fk_transactions_initiator   FOREIGN KEY (initiated_by)
        REFERENCES auth.users (user_id) ON DELETE RESTRICT,
    CONSTRAINT ck_transactions_amount      CHECK (amount > 0),                                      -- C4
    CONSTRAINT ck_transactions_not_same    CHECK (source_account_id <> target_account_id),          -- C5
    CONSTRAINT ck_transactions_has_account CHECK (source_account_id IS NOT NULL
                                                  OR target_account_id IS NOT NULL),                -- C6
    CONSTRAINT ck_transactions_type        CHECK (tx_type IN ('DEPOSIT','WITHDRAWAL','TRANSFER_INTERNAL',
                                                              'TRANSFER_EXTERNAL','INTEREST')),
    CONSTRAINT ck_transactions_status      CHECK (status IN ('PENDING','COMPLETED','FAILED'))
);
CREATE INDEX ix_transactions_source ON ledger.transactions (source_account_id, created_at);
CREATE INDEX ix_transactions_target ON ledger.transactions (target_account_id, created_at);

-- ---------------------------------------------------------------------
-- audit.audit_logs  (NFR 5.4, CR-3)
-- Append-only. actor_user_id, account_id and transaction_id are plain
-- reference values with NO foreign keys (architecture 4.3): the trail
-- stays independent of the tables it describes.
-- ---------------------------------------------------------------------
CREATE TABLE audit.audit_logs (
    log_id          BIGINT        GENERATED ALWAYS AS IDENTITY,
    event_id        UUID          NOT NULL,
    occurred_at     TIMESTAMPTZ   NOT NULL,
    logged_at       TIMESTAMPTZ   NOT NULL DEFAULT now(),
    actor_user_id   UUID          NULL,
    event_type      VARCHAR(40)   NOT NULL,
    account_id      UUID          NULL,
    transaction_id  UUID          NULL,
    amount          DECIMAL(15,2) NULL,
    result          VARCHAR(40)   NOT NULL,
    ip_address      INET          NULL,
    CONSTRAINT pk_audit_logs       PRIMARY KEY (log_id),
    CONSTRAINT uq_audit_logs_event UNIQUE (event_id)                                                -- C8
);
CREATE INDEX ix_audit_logs_time      ON audit.audit_logs (occurred_at);
CREATE INDEX ix_audit_logs_tx        ON audit.audit_logs (transaction_id);
CREATE INDEX ix_audit_logs_type_time ON audit.audit_logs (event_type, occurred_at);

-- ---------------------------------------------------------------------
-- outbox.audit_event  (architecture 3.2, 4.4: transactional outbox)
-- ---------------------------------------------------------------------
CREATE TABLE outbox.audit_event (
    event_id        UUID          NOT NULL DEFAULT gen_random_uuid(),
    occurred_at     TIMESTAMPTZ   NOT NULL DEFAULT now(),
    user_id         UUID          NULL,
    event_type      VARCHAR(40)   NOT NULL,
    account_id      UUID          NULL,
    transaction_id  UUID          NULL,
    amount          DECIMAL(15,2) NULL,
    result          VARCHAR(40)   NOT NULL,
    ip_address      INET          NULL,
    published_at    TIMESTAMPTZ   NULL,
    CONSTRAINT pk_audit_event PRIMARY KEY (event_id)
);
CREATE INDEX ix_outbox_unpublished ON outbox.audit_event (published_at)
    WHERE published_at IS NULL;

-- ---------------------------------------------------------------------
-- config.system_parameters  (CR-3)
-- ---------------------------------------------------------------------
CREATE TABLE config.system_parameters (
    param_key    VARCHAR(50)  NOT NULL,
    param_value  VARCHAR(100) NOT NULL,
    description  VARCHAR(255) NULL,
    updated_by   UUID         NULL,
    updated_at   TIMESTAMPTZ  NOT NULL DEFAULT now(),
    CONSTRAINT pk_system_parameters PRIMARY KEY (param_key),
    CONSTRAINT fk_system_parameters_user FOREIGN KEY (updated_by)
        REFERENCES auth.users (user_id) ON DELETE RESTRICT
);

-- ---------------------------------------------------------------------
-- Immutability triggers (C13): history can only be appended.
-- ---------------------------------------------------------------------
CREATE OR REPLACE FUNCTION ledger.reject_modification() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    RAISE EXCEPTION '% on %.% is not allowed: history is append-only',
        TG_OP, TG_TABLE_SCHEMA, TG_TABLE_NAME
        USING ERRCODE = 'insufficient_privilege';
END;
$$;

CREATE TRIGGER trg_transactions_immutable
    BEFORE UPDATE OR DELETE ON ledger.transactions
    FOR EACH ROW EXECUTE FUNCTION ledger.reject_modification();

CREATE TRIGGER trg_audit_logs_immutable
    BEFORE UPDATE OR DELETE ON audit.audit_logs
    FOR EACH ROW EXECUTE FUNCTION ledger.reject_modification();

-- TRUNCATE skips row triggers, so it is blocked by a statement trigger.
CREATE TRIGGER trg_transactions_no_truncate
    BEFORE TRUNCATE ON ledger.transactions
    FOR EACH STATEMENT EXECUTE FUNCTION ledger.reject_modification();
CREATE TRIGGER trg_audit_logs_no_truncate
    BEFORE TRUNCATE ON audit.audit_logs
    FOR EACH STATEMENT EXECUTE FUNCTION ledger.reject_modification();

-- ---------------------------------------------------------------------
-- Database roles and privileges (architecture 4.3)
-- No role has DELETE anywhere. DBAs get nothing on ledger or audit.
-- Passwords are set at deployment from the secret store, never here.
-- ---------------------------------------------------------------------
DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'bank_app')      THEN CREATE ROLE bank_app      LOGIN; END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'audit_writer')  THEN CREATE ROLE audit_writer  LOGIN; END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'audit_reader')  THEN CREATE ROLE audit_reader  LOGIN; END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'bank_migrator') THEN CREATE ROLE bank_migrator LOGIN; END IF;
END
$$;

REVOKE ALL ON ALL TABLES IN SCHEMA auth, account, ledger, audit, outbox, config FROM PUBLIC;

-- bank_app: the Banking Core (Auth Module, Account Engine, Transaction Processor, Outbox Relay)
GRANT USAGE ON SCHEMA auth, account, ledger, outbox, config TO bank_app;
GRANT SELECT, INSERT, UPDATE ON auth.users, auth.mfa_factors     TO bank_app;
GRANT SELECT, INSERT, UPDATE ON account.accounts                 TO bank_app;
GRANT SELECT, INSERT         ON ledger.transactions              TO bank_app;   -- no UPDATE
GRANT SELECT, INSERT         ON outbox.audit_event               TO bank_app;
GRANT UPDATE (published_at)  ON outbox.audit_event               TO bank_app;   -- relay marks sent
GRANT SELECT, UPDATE         ON config.system_parameters         TO bank_app;

-- audit_writer: the Audit Logger, INSERT only
GRANT USAGE  ON SCHEMA audit      TO audit_writer;
GRANT INSERT ON audit.audit_logs  TO audit_writer;

-- audit_reader: AUDITOR and the admin audit screen (CR-3, D1a), SELECT only
GRANT USAGE  ON SCHEMA audit      TO audit_reader;
GRANT SELECT ON audit.audit_logs  TO audit_reader;

-- bank_migrator: deployment pipeline only, owns the DDL
GRANT CREATE, USAGE ON SCHEMA auth, account, ledger, audit, outbox, config TO bank_migrator;
