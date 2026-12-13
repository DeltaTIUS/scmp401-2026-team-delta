-- =====================================================================
-- Demo seed data (fake people, fake numbers). Run after schema.sql.
-- Demo logins (public test data, also used by the prototype):
--   sara@demo.bank  / Demo@1234   CUSTOMER  Current $1,200.00, Savings $3,000.00
--   omar@demo.bank  / Demo@1234   CUSTOMER  target for external transfers
--   admin@demo.bank / Admin@1234  ADMIN
-- Only BCrypt hashes (cost 12) are stored, never the passwords.
-- =====================================================================

BEGIN;

INSERT INTO auth.users (user_id, full_name, email, phone, password_hash, role) VALUES
  ('11111111-1111-4111-8111-111111111111', 'Sara Ahmed', 'sara@demo.bank',  '+9647500000001',
   '$2b$12$Cc2NwhS7knEdzOkM7IpytOB/qG.FU0YWz03vlrF78a4orvMLRxY4C', 'CUSTOMER'),
  ('22222222-2222-4222-8222-222222222222', 'Omar Karim', 'omar@demo.bank',  '+9647500000002',
   '$2b$12$9Eh1Oa0Gnpq2iNR7lehG8O0ZLfSVeHLgLlbpRNe09tACA9fpazq56', 'CUSTOMER'),
  ('33333333-3333-4333-8333-333333333333', 'Demo Admin', 'admin@demo.bank', '+9647500000003',
   '$2b$12$TZJ368d0dosQgCnwFzBvmuSCJzvcVyY6HnG8dkGHw0HkwXovEs2Em', 'ADMIN');

-- Mock MFA: SMS factors need no secret (the prototype accepts test code 123456).
INSERT INTO auth.mfa_factors (user_id, method, is_verified) VALUES
  ('11111111-1111-4111-8111-111111111111', 'SMS', TRUE),
  ('22222222-2222-4222-8222-222222222222', 'SMS', TRUE),
  ('33333333-3333-4333-8333-333333333333', 'SMS', TRUE);

INSERT INTO account.accounts (account_id, account_number, user_id, account_type, balance, overdraft_limit) VALUES
  ('aaaaaaa1-0000-4000-8000-000000000001', '1000000001', '11111111-1111-4111-8111-111111111111', 'CURRENT', 1200.00, 500.00),
  ('aaaaaaa1-0000-4000-8000-000000000002', '1000000002', '11111111-1111-4111-8111-111111111111', 'SAVINGS', 3000.00,   0.00),
  ('aaaaaaa2-0000-4000-8000-000000000003', '1000000003', '22222222-2222-4222-8222-222222222222', 'CURRENT',  800.00, 500.00),
  ('aaaaaaa2-0000-4000-8000-000000000004', '1000000004', '22222222-2222-4222-8222-222222222222', 'SAVINGS',  500.00,   0.00);

INSERT INTO config.system_parameters (param_key, param_value, description) VALUES
  ('OVERDRAFT_LIMIT_DEFAULT', '500.00', 'Default overdraft limit for a new Current Account (L_max)'),
  ('SAVINGS_MIN_BALANCE',     '100.00', 'Minimum balance of a Savings Account (B_min)'),
  ('SAVINGS_INTEREST_RATE',   '0.025',  'Annual Savings interest rate r'),
  ('MAX_FAILED_LOGINS',       '3',      'Failed logins within 5 minutes before lockout (SR-1.2)'),
  ('LOCKOUT_MINUTES',         '15',     'Lockout duration in minutes (SR-1.2)'),
  ('SESSION_IDLE_MINUTES',    '15',     'Session idle timeout in minutes');

COMMIT;
