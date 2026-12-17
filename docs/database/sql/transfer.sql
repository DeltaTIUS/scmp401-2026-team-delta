-- =====================================================================
-- Atomic fund transfer (SR-2.1, SR-2.3, SR-3.1, CR-1)
-- Target: PostgreSQL 16. Run after schema.sql (and seed.sql for the demo).
--
-- Part 1: the transfer as a plain transaction script (what the Transaction
--         Processor sends on one connection).
-- Part 2: the same steps as a PL/pgSQL function ledger.transfer_funds(...),
--         including the failure path that records a FAILED row.
-- Part 3: two concurrent sessions, showing the second one waiting on the
--         row lock.
-- Analysis: docs/database/4-acid-transactions.md
-- =====================================================================


-- =====================================================================
-- Part 1: transaction script
-- Example: Sara moves $1,500.00 from Current (balance 1,200.00, overdraft
-- 500.00) to Savings. Allowed because 1,200 + 500 >= 1,500.
-- =====================================================================

BEGIN ISOLATION LEVEL READ COMMITTED;
SET LOCAL lock_timeout = '3s';

-- 1. Idempotency: this request_id must not have been used (C7).
SELECT 1 FROM ledger.transactions
 WHERE request_id = '9f1c2b3a-0000-4000-8000-000000000001';
-- (application: if a row comes back -> ROLLBACK and return the earlier result)

-- 2. Lock BOTH rows, always in account_id order (prevents deadlocks).
SELECT account_id, account_type, balance, overdraft_limit, status
  FROM account.accounts
 WHERE account_id IN ('aaaaaaa1-0000-4000-8000-000000000001',
                      'aaaaaaa1-0000-4000-8000-000000000002')
 ORDER BY account_id
   FOR UPDATE;

-- 3. Rule check on the locked values (application, or Part 2 below):
--    CURRENT : balance + overdraft_limit >= A        (L_max = 500.00)
--    SAVINGS : balance - A >= 100.00                  (B_min, no overdraft)
--    fails   -> ROLLBACK, return 400 ERR_INSUFFICIENT_FUNDS

-- 4. Move the money.
UPDATE account.accounts SET balance = balance - 1500.00
 WHERE account_id = 'aaaaaaa1-0000-4000-8000-000000000001';
UPDATE account.accounts SET balance = balance + 1500.00
 WHERE account_id = 'aaaaaaa1-0000-4000-8000-000000000002';

-- 5. Immutable ledger row and the audit event, in the same transaction.
INSERT INTO ledger.transactions
       (transaction_id, source_account_id, target_account_id, amount,
        tx_type, status, request_id, initiated_by)
VALUES ('bbbbbbbb-0000-4000-8000-000000000001',
        'aaaaaaa1-0000-4000-8000-000000000001',
        'aaaaaaa1-0000-4000-8000-000000000002', 1500.00,
        'TRANSFER_INTERNAL', 'COMPLETED',
        '9f1c2b3a-0000-4000-8000-000000000001',
        '11111111-1111-4111-8111-111111111111');

INSERT INTO outbox.audit_event
       (user_id, event_type, account_id, transaction_id, amount, result)
VALUES ('11111111-1111-4111-8111-111111111111', 'TRANSFER_COMPLETED',
        'aaaaaaa1-0000-4000-8000-000000000001',
        'bbbbbbbb-0000-4000-8000-000000000001', 1500.00, 'SUCCESS');

COMMIT;
-- On ANY error in steps 1-5 the application issues:
--   ROLLBACK;
-- so neither balance changes, and then records the FAILED row in a new,
-- small transaction (see Part 2).


-- =====================================================================
-- Part 2: ledger.transfer_funds(...)
--
-- A PL/pgSQL function runs inside the caller's transaction. The inner
-- BEGIN ... EXCEPTION block is a savepoint: when any error is raised in
-- it, PostgreSQL rolls back everything the block did (both UPDATEs and
-- the ledger insert), then the handler records the FAILED attempt.
--
-- Usage (one statement = one transaction in autocommit mode):
--   SELECT * FROM ledger.transfer_funds(
--       p_request_id      => gen_random_uuid(),
--       p_user_id         => '11111111-1111-4111-8111-111111111111',
--       p_source_account  => 'aaaaaaa1-0000-4000-8000-000000000001',
--       p_target_number   => '1000000003',
--       p_amount          => 250.00,
--       p_ip              => '10.0.0.5');
-- =====================================================================

CREATE OR REPLACE FUNCTION ledger.transfer_funds(
    p_request_id      UUID,
    p_user_id         UUID,
    p_source_account  UUID,
    p_target_number   CHAR(10),
    p_amount          DECIMAL(15,2),
    p_ip              INET DEFAULT NULL
)
RETURNS TABLE (transaction_id UUID, status VARCHAR, failure_code VARCHAR)
LANGUAGE plpgsql
AS $$
#variable_conflict use_column
DECLARE
    v_tx_id       UUID := gen_random_uuid();
    v_target_id   UUID;
    v_user_status VARCHAR(10);
    v_src         account.accounts%ROWTYPE;
    v_dst         account.accounts%ROWTYPE;
    v_tx_type     VARCHAR(17);
    v_code        VARCHAR(40);
    v_min_savings DECIMAL(15,2);
BEGIN
    PERFORM set_config('lock_timeout', '3s', true);

    -- Idempotency: a retry with the same key returns the first result and
    -- moves no money a second time.
    RETURN QUERY
        SELECT t.transaction_id, t.status, t.failure_code
          FROM ledger.transactions t
         WHERE t.request_id = p_request_id;
    IF FOUND THEN
        RETURN;
    END IF;

    SELECT a.account_id,
           CASE WHEN a.user_id = p_user_id THEN 'TRANSFER_INTERNAL' ELSE 'TRANSFER_EXTERNAL' END
      INTO v_target_id, v_tx_type
      FROM account.accounts a WHERE a.account_number = p_target_number;

    SELECT CAST(param_value AS DECIMAL(15,2)) INTO v_min_savings
      FROM config.system_parameters WHERE param_key = 'SAVINGS_MIN_BALANCE';
    v_min_savings := COALESCE(v_min_savings, 100.00);

    BEGIN  -- ---------- savepoint: all or nothing ----------
        IF p_amount IS NULL OR p_amount <= 0 THEN
            RAISE EXCEPTION 'ERR_INVALID_AMOUNT';
        END IF;
        IF v_target_id IS NULL THEN
            RAISE EXCEPTION 'ERR_ACCOUNT_NOT_FOUND';
        END IF;
        IF v_target_id = p_source_account THEN
            RAISE EXCEPTION 'ERR_SAME_ACCOUNT';
        END IF;

        SELECT u.status INTO v_user_status FROM auth.users u WHERE u.user_id = p_user_id;
        IF v_user_status = 'FROZEN' THEN
            RAISE EXCEPTION 'ERR_ACCOUNT_FROZEN';
        END IF;

        -- Lock both rows in account_id order: two opposite transfers
        -- (A->B and B->A) take the locks in the same order, so they queue
        -- instead of deadlocking.
        PERFORM 1 FROM account.accounts a
          WHERE a.account_id IN (p_source_account, v_target_id)
          ORDER BY a.account_id
          FOR UPDATE;

        -- Read the values only after the lock is held.
        SELECT * INTO v_src FROM account.accounts a WHERE a.account_id = p_source_account;
        SELECT * INTO v_dst FROM account.accounts a WHERE a.account_id = v_target_id;

        IF v_src.account_id IS NULL THEN
            RAISE EXCEPTION 'ERR_ACCOUNT_NOT_FOUND';
        END IF;
        IF v_src.user_id <> p_user_id THEN
            RAISE EXCEPTION 'ERR_FORBIDDEN';
        END IF;
        IF v_src.status <> 'ACTIVE' OR v_dst.status <> 'ACTIVE' THEN
            RAISE EXCEPTION 'ERR_ACCOUNT_FROZEN';
        END IF;
        -- Freezing sets the status of the customer, not of their accounts, so a
        -- frozen recipient is refused here.
        SELECT u.status INTO v_user_status FROM auth.users u WHERE u.user_id = v_dst.user_id;
        IF v_user_status = 'FROZEN' THEN
            RAISE EXCEPTION 'ERR_ACCOUNT_FROZEN';
        END IF;

        -- Business rule of the source account type (SR-2.1, SR-2.3).
        IF v_src.account_type = 'CURRENT'
           AND v_src.balance + v_src.overdraft_limit < p_amount THEN
            RAISE EXCEPTION 'ERR_INSUFFICIENT_FUNDS';
        END IF;
        IF v_src.account_type = 'SAVINGS'
           AND v_src.balance - p_amount < v_min_savings THEN
            RAISE EXCEPTION 'ERR_INSUFFICIENT_FUNDS';
        END IF;

        UPDATE account.accounts SET balance = balance - p_amount
         WHERE account_id = v_src.account_id;
        UPDATE account.accounts SET balance = balance + p_amount
         WHERE account_id = v_dst.account_id;

        INSERT INTO ledger.transactions
               (transaction_id, source_account_id, target_account_id, amount,
                tx_type, status, request_id, initiated_by)
        VALUES (v_tx_id, v_src.account_id, v_dst.account_id, p_amount,
                v_tx_type, 'COMPLETED', p_request_id, p_user_id);

        INSERT INTO outbox.audit_event
               (user_id, event_type, account_id, transaction_id, amount, result, ip_address)
        VALUES (p_user_id, 'TRANSFER_COMPLETED', v_src.account_id, v_tx_id,
                p_amount, 'SUCCESS', p_ip);

        RETURN QUERY SELECT v_tx_id, 'COMPLETED'::VARCHAR, NULL::VARCHAR;
        RETURN;

    EXCEPTION
        WHEN raise_exception THEN
            v_code := SQLERRM;                       -- our own ERR_* code
        WHEN lock_not_available THEN
            v_code := 'ERR_SERVICE_UNAVAILABLE';     -- lock_timeout (3 s) hit
        WHEN unique_violation THEN
            v_code := 'ERR_DUPLICATE_REQUEST';       -- same key, concurrent retry
        WHEN check_violation THEN
            v_code := 'ERR_INSUFFICIENT_FUNDS';      -- CHECK constraint safety net
    END;   -- ---------- everything above is rolled back here ----------

    -- Failure path: record the attempt. The ledger row needs a valid amount,
    -- two different existing accounts and an unused key, otherwise only the
    -- audit event is written.
    IF v_code NOT IN ('ERR_DUPLICATE_REQUEST', 'ERR_INVALID_AMOUNT',
                      'ERR_ACCOUNT_NOT_FOUND', 'ERR_SAME_ACCOUNT', 'ERR_FORBIDDEN') THEN
        INSERT INTO ledger.transactions
               (transaction_id, source_account_id, target_account_id, amount,
                tx_type, status, failure_code, request_id, initiated_by)
        VALUES (v_tx_id, p_source_account, v_target_id, p_amount,
                v_tx_type, 'FAILED', v_code, p_request_id, p_user_id);
    ELSE
        v_tx_id := NULL;
    END IF;

    INSERT INTO outbox.audit_event
           (user_id, event_type, account_id, transaction_id, amount, result, ip_address)
    VALUES (p_user_id, 'TRANSFER_FAILED', p_source_account, v_tx_id,
            CASE WHEN p_amount > 0 THEN p_amount END, v_code, p_ip);

    RETURN QUERY SELECT v_tx_id, 'FAILED'::VARCHAR, v_code;
END;
$$;

GRANT EXECUTE ON FUNCTION ledger.transfer_funds(UUID, UUID, UUID, CHAR, DECIMAL, INET) TO bank_app;


-- =====================================================================
-- Part 3: two concurrent sessions (run in two psql windows)
--
-- Sara's Current balance is 1,200.00 with a 500.00 overdraft, so at most
-- 1,700.00 can leave it. Both sessions try to send 1,000.00 at once.
--
--  time | Session 1                              | Session 2
-- ------+----------------------------------------+---------------------------------------
--  t1   | BEGIN;                                 |
--  t2   | SELECT ... FROM account.accounts       |
--       |  WHERE account_id IN (src, dst)        |
--       |  ORDER BY account_id FOR UPDATE;       |
--       |  -> gets the locks, balance = 1200.00  |
--  t3   |                                        | BEGIN;
--  t4   |                                        | SELECT ... same rows ... FOR UPDATE;
--       |                                        |  -> WAITS (row locked by session 1)
--  t5   | check 1200 + 500 >= 1000  OK           |
--       | UPDATE src  balance = 200.00           |
--       | UPDATE dst, INSERT ledger, outbox      |
--  t6   | COMMIT;  -> locks released             |
--  t7   |                                        |  -> lock granted, re-reads the row:
--       |                                        |     balance = 200.00 (not 1200.00)
--  t8   |                                        | check 200 + 500 >= 1000  FAILS
--  t9   |                                        | ROLLBACK;  -> 400 ERR_INSUFFICIENT_FUNDS
--
-- Without FOR UPDATE both sessions would read 1,200.00 at t2/t4, both
-- checks would pass, and the account would end at -800.00 (a lost update
-- beyond the overdraft). Even then ck_accounts_balance_floor would reject
-- the second UPDATE, so the CHECK constraint is the last safety net.
--
-- If session 1 held the lock for more than 3 s, session 2 would stop with
-- lock_not_available (lock_timeout) and return 503 ERR_SERVICE_UNAVAILABLE
-- instead of hanging.
-- =====================================================================
