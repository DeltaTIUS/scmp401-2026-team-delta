# 6. Traceability: SRS to Architecture

This section links every requirement of the Milestone 1 SRS to the architectural mechanism that satisfies it, the component that implements it, the diagram that shows it, the section that specifies it, and the JUnit class or validation method that will verify it. It extends the Requirements Traceability Matrix in SRS section 7.1 from requirements and tests to the architecture.

## 6.1 Functional requirements

| UR | SR | Use case | Architectural mechanism | Component | Diagram | Section | Verification |
|---|---|---|---|---|---|---|---|
| UR-1 Security | SR-1.1 User ID and password | UC-01 Log In | BCrypt cost 12, hash only, generic error, constant-time response | Auth Module, `auth` schema | 3.2 components | 4.1.1 | `AuthenticationTest` |
| UR-1 Security | SR-1.2 Lockout | UC-01 Log In | Failed-attempt counter in Redis, LOCKED status, `ACCOUNT_LOCKED` audit event; gateway rate limit per IP | Auth Module, Redis, API Gateway | 3.1 block, 3.2 components | 4.1.2, 4.2.3 | `AuthenticationTest` (controllable clock) |
| UR-1 Security | SR-1.3 One-time code | UC-01 Log In | 6-digit code, hashed in Redis, 5 min, single use; `OtpSender` port to the SMS gateway | Auth Module, Notification Adapter, SMS Gateway | 3.1 block, 3.2 components | 4.1.3 | `AuthenticationTest` with a mock `OtpSender` |
| UR-2 Account Creation | SR-2.1, SR-2.2, SR-2.3 | UC-02 Create Account | `OpenAccountUseCase`; Savings opening deposit ≥ B_min; balance CHECK constraints | Account Engine, `account` schema | 3.2 components | 3.2, 4.3.2 | `AccountCreationTest` |
| UR-3 Balance Inquiry | SR-3.3 | UC-04 Check Balance | `GetBalanceUseCase`, read from the primary only, ownership check, `BALANCE_INQUIRY` audit event | Account Engine, PostgreSQL primary | 3.1 block (request path), 3.2 components | 3.1, 4.3.4, 5.1.2 | `BalanceInquiryTest` |
| UR-4 Deposit | SR-3.2 | UC-05 Deposit Funds | One local transaction with row lock; ledger entry; outbox event; Idempotency-Key | Transaction Processor, Account Engine | 3.2 components | 3.3 (same flow), 4.4, 5.2.3 | `DepositTest` |
| UR-5 Withdrawal | SR-3.1, SR-2.1, SR-2.3 | UC-03 Withdraw Funds | `SELECT ... FOR UPDATE`, balance rule by account type, update + ledger + outbox in one commit, rollback on any failure, Idempotency-Key | Transaction Processor, Account Engine, PostgreSQL | 3.3 sequence | 3.3, 5.2.3 | `WithdrawalAtomicTest` |

## 6.2 Non-functional requirements

| NFR (SRS 5) | Target | Architectural mechanism | Component | Section | Validation (SRS 5) |
|---|---|---|---|---|---|
| 5.1 Data in transit | TLS 1.3, TLS 1.2 refused | TLS 1.3 at the gateway, HSTS, internal TLS on every hop | WAF, API Gateway, all links | 3.1, 4.2.1 | Wireshark audit; forced TLS 1.2 must fail |
| 5.1 Data at rest | AES-256 | Encrypted volumes and backups, column encryption for personal data, keys in KMS | PostgreSQL cluster | 4.3.1 | Configuration review, raw storage inspection |
| 5.1 Password storage | BCrypt cost 12 | BCrypt in the Auth Module, hash only | Auth Module | 4.1.1 | `AuthenticationTest` (`$2b$12$` prefix) |
| 5.1 Brute-force protection | Lock after 3 failures in 5 min | Lockout per User ID + rate limit per IP | Auth Module, API Gateway | 4.1.2, 4.2.3 | `AuthenticationTest` |
| 5.1 MFA | 100% of logins | No session before the one-time code is verified | Auth Module | 4.1.3 | `AuthenticationTest`, manual check |
| 5.1 Session timeout | 15 min idle | Redis session record with last activity; JWT renewed while active | Auth Module, Redis | 4.1.4 | Manual idle test |
| 5.2 Response time | < 1.5 s at 50 concurrent | In-process modules, Redis session check, indexed primary-key read; ≈ 240 ms budget | Banking Core, PostgreSQL, Redis | 5.2.1 | Apache JMeter, 50 threads |
| 5.2 Availability | ≥ 99.9% of business hours | 2 app instances in 2 zones, primary + 2 synchronous standbys, automatic failover, Redis replica, rolling deployments | Whole system | 5.2.2, 5.1 | Uptime check every minute |
| 5.3 Automated testing | 100% of PRs pass JUnit | Hexagonal ports allow mock adapters; GitHub Actions `build-and-test` required | Every module; CI | 2.1, 7 | GitHub Actions |
| 5.3 Peer review | 100% of changes reviewed | Branch protection, CODEOWNERS | Repository | 7 | Branch protection rules, PR history |
| 5.4 Audit trail | Every monetary transaction and security event, immutable | Transactional outbox → RabbitMQ → append-only `audit.audit_log`; INSERT-only role; trigger blocks UPDATE/DELETE | Outbox Relay, RabbitMQ, Audit Logger | 4.4, 4.3.3 | Database audit review |

## 6.3 Brief requirements beyond the SRS

The assignment brief asks for some properties the SRS does not state. They are covered as follows and recorded as decisions in section 7.3.

| Brief requirement | Mechanism | Section |
|---|---|---|
| Audit balance inquiries and every login attempt | `BALANCE_INQUIRY`, `LOGIN_SUCCESS`, `LOGIN_FAILED` events through the outbox (Product Owner decision D4) | 4.4, 7.3 |
| WAF and rate limiting | Cloud WAF with OWASP Core Rule Set; Nginx limits 5/min per IP for login, 60/min per session | 4.2.2, 4.2.3 |
| CORS and input sanitization (SQLi, XSS) | One allowed origin; server-side validation; parameterized queries; CSP | 4.2.4, 4.2.5 |
| RBAC with least-privilege database credentials | `CUSTOMER` and `AUDITOR` roles; DB roles `bank_app`, `audit_writer`, `audit_reader`, `bank_migrator` | 4.3.3, 4.3.4 |
| Transaction logs isolated from administrators | DBAs have no SELECT on `ledger` or `audit` | 4.3.3 |
| CAP theorem and partition strategy | CP for money, eventual consistency only for audit delivery | 5.1 |
| JWT session tokens | RS256 JWT in an HttpOnly cookie plus Redis session record | 4.1.4 |
| Atomic transfer sequence | Withdraw Funds shown; a transfer is the same flow with both rows locked (future scope) | 3.3 |

## 6.4 Coverage check

- Every user requirement UR-1 to UR-5 and every system requirement SR-1.1 to SR-3.3 has at least one mechanism, component and section above.
- Every NFR row of SRS section 5 has a mechanism and keeps its original validation method.
- Every component in the component diagram (section 3.2) implements at least one requirement above. The Notification Adapter serves SR-1.3; the Outbox Relay and Audit Logger serve NFR 5.4.
- Changes to requirements follow the change control process in SRS section 7.2. A change that affects the architecture also updates this matrix in the same pull request.
