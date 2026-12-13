# 2. User Flows

The four flows below are PlantUML activity diagrams with swimlanes for the actor (Customer or Admin), the Web UI, the API and the Database. Decision points show the checks, and every error branch ends in the error code the API returns. Endpoint paths follow the API contract in Section 5 (`/api/v1`, `Authorization: Bearer`).

## Flow 1: Registration and MFA enrollment

![Flow 1: registration and MFA enrollment](diagrams/flow-1-registration-mfa.png)

Source: [`diagrams/flow-1-registration-mfa.puml`](diagrams/flow-1-registration-mfa.puml)

1. The customer enters name, email, phone and password, and chooses a second factor: TOTP (default) or SMS (CR-2).
2. The Web UI checks the form; the API then checks the password policy (`400 ERR_WEAK_PASSWORD`) and that the email is not already registered (`409 ERR_EMAIL_TAKEN`).
3. The password is hashed with BCrypt at cost factor 12 (SR-1.1), and the user and an unverified MFA factor are stored.
4. The customer scans the QR code or receives the SMS code and enters the 6-digit code. A wrong code returns `401 ERR_INVALID_MFA` and can be retried.
5. When the code is correct, the factor is marked verified, an audit event is written in the same transaction, and the API issues the access token (SR-1.3). The customer lands on the dashboard.

## Flow 2: Login, second factor and dashboard

![Flow 2: login and dashboard](diagrams/flow-2-login-dashboard.png)

Source: [`diagrams/flow-2-login-dashboard.puml`](diagrams/flow-2-login-dashboard.puml)

1. The customer enters email and password. A locked account returns `403 ERR_ACCOUNT_LOCKED`.
2. A wrong password increments the failed-login counter and is audited. Three failures within 5 minutes lock the account for 15 minutes (SR-1.2). The response is `401 ERR_INVALID_CREDENTIALS`.
3. A correct password returns only a short-lived `mfaToken`. The 2FA prompt shows no account data until the code is verified (SR-1.3, NFR 5.1). A wrong code returns `401 ERR_INVALID_MFA`.
4. After the code is verified, the Web UI loads the customer's accounts. The balance is read from the primary database and the inquiry is audited (UR-3, SR-3.3).
5. The dashboard shows a Current card and a Savings card with balance, overdraft limit and available amount, plus recent transactions. A frozen customer also sees a banner explaining that money movements are disabled. Target: under 1.5 s at 50 concurrent requests (NFR 5.2).

## Flow 3: Transfer with overdraft handling and receipt

![Flow 3: transfer and overdraft](diagrams/flow-3-transfer-overdraft.png)

Source: [`diagrams/flow-3-transfer-overdraft.puml`](diagrams/flow-3-transfer-overdraft.puml)

1. The customer chooses the source account, the target (own account, or another customer in our bank by 10-digit account number) and the amount A (CR-1). The Web UI rejects A ≤ 0 or the same account as source and target (`ERR_INVALID_AMOUNT`, `ERR_SAME_ACCOUNT`).
2. If a Current Account transfer would take the balance below zero but stay within the $500.00 limit, the Web UI shows an overdraft warning modal that the customer must confirm (SR-2.1). Cancelling returns to the form.
3. The API starts one transaction, rejects a repeated `Idempotency-Key` (`409 ERR_DUPLICATE_REQUEST`), and locks both account rows with `SELECT ... FOR UPDATE` in account ID order, so two opposite transfers cannot deadlock.
4. It checks that both accounts exist and are active and that the customer is not frozen (`404 ERR_ACCOUNT_NOT_FOUND`, `403 ERR_ACCOUNT_FROZEN`), then applies the rule of the source account: Current `balance + 500 ≥ A`, Savings `balance − A ≥ 100` (SR-2.1, SR-2.3).
5. If the rule fails, the transaction is rolled back, the failed attempt is recorded and audited separately, and the Web UI shows the `ERR_INSUFFICIENT_FUNDS` error modal (SR-3.1).
6. Otherwise both balances are updated, the ledger entry and the outbox audit event are inserted, and the transaction commits. The Web UI shows the receipt and the updated balances.

## Flow 4: Admin freeze/unfreeze, audit filter and parameters

![Flow 4: admin](diagrams/flow-4-admin.png)

Source: [`diagrams/flow-4-admin.puml`](diagrams/flow-4-admin.puml)

1. The admin logs in with password and second factor, as in Flow 2. Only the `ADMIN` role can open the admin console; other roles receive `403 ERR_FORBIDDEN` (CR-3).
2. **Freeze or unfreeze:** the admin finds the customer, chooses Freeze or Unfreeze, and confirms in a modal with a required reason. A request for the state the customer is already in returns `409`. The status change is audited, and a frozen customer's money movements then return `403 ERR_ACCOUNT_FROZEN`.
3. **Audit log filter:** the admin filters by time range, transaction ID and event type. The results come from the append-only audit log and are read-only: there is no edit or delete action (NFR 5.4).
4. **Parameters:** the admin edits a system parameter and confirms the change in a modal showing the old and the new value. Values outside the allowed range return `400 ERR_VALIDATION`. The change records who made it and when, and is audited.
