# Database Schema

This file describes the database of the Secure Banking Application: the tables, their relationships and the integrity rules that support SR-2.1 to SR-2.3 and the audit trail requirement in section 5.4 of the SRS. Money values are stored as DECIMAL(12,2), never as floating point. Credentials are held by the Auth Module in its own `auth` schema as BCrypt hashes, so the tables below store no passwords. Which schema each table belongs to, and which database role may access it, is specified in `docs/architecture/4-3-data-isolation-rbac.md`.

## ER Diagram

```mermaid
erDiagram
    CUSTOMER ||--o{ ACCOUNT : owns
    ACCOUNT ||--o{ LEDGER_ENTRY : records

    CUSTOMER {
        int customer_id PK
        string full_name "encrypted column"
        string email UK "encrypted column"
        datetime created_at
    }
    ACCOUNT {
        int account_id PK
        int customer_id FK
        string account_type "CURRENT or SAVINGS"
        string status "ACTIVE or CLOSED"
        decimal balance
        datetime opened_at
    }
    LEDGER_ENTRY {
        int entry_id PK
        int account_id FK
        string entry_type "DEPOSIT, WITHDRAWAL or INTEREST"
        decimal amount
        decimal balance_after
        uuid request_id UK "Idempotency-Key of the request"
        datetime created_at
    }
    AUDIT_LOG {
        uuid event_id PK
        datetime occurred_at
        int user_id
        string event_type "for example WITHDRAWAL_ACCEPTED, ACCOUNT_LOCKED"
        int account_id "if any"
        decimal amount "if any"
        string result "SUCCESS or error code"
        datetime logged_at
    }
```

## Integrity Rules

1. Primary keys: customer_id, account_id, entry_id and event_id are the primary keys of their tables. CUSTOMER.email is UNIQUE and NOT NULL. LEDGER_ENTRY.request_id is UNIQUE, so the same request can never create two ledger entries.
2. Foreign keys: ACCOUNT.customer_id references CUSTOMER.customer_id. LEDGER_ENTRY.account_id references ACCOUNT.account_id. No account can exist without a customer. AUDIT_LOG keeps user_id and account_id as plain values without foreign keys, so the audit trail is independent of the tables it describes.
3. Account type and status: ACCOUNT.account_type must be CURRENT or SAVINGS, and ACCOUNT.status must be ACTIVE or CLOSED (CHECK constraints). A new account is created with status ACTIVE, and only ACTIVE accounts accept transactions (SR-3.1, SR-3.2).
4. Current Account balance: balance >= -500.00 (SR-2.1, L_max).
5. Savings Account balance: balance >= 100.00 (SR-2.3, B_min). Savings Accounts never have an overdraft.
6. Amount: LEDGER_ENTRY.amount > 0.00.
7. Append-only: LEDGER_ENTRY and AUDIT_LOG rows can only be inserted and read. UPDATE and DELETE are refused by the database roles and by a trigger. A correction is made by appending a new entry.
8. Audit entries: every AUDIT_LOG row has an event_id, a timestamp and a User ID (all NOT NULL). One entry is written for every monetary transaction, every security event such as an account lockout (SRS section 5.4), every login attempt and every balance inquiry (architecture section 4.4). A duplicate delivery of the same event_id is skipped.
