# 4.1 Authentication and Session Security

This section specifies how the architecture implements UR-1 and SR-1.1 to SR-1.3, and the session rules of NFR 5.1. All of it lives in the **Auth Module** of Banking Core, with credentials in the `auth` schema of PostgreSQL and short-lived security state in Redis. Together these form the SRS actor **Auth Server** (section 3.1).

A login has two factors. Only after both succeed does the customer receive a session:

1. User ID and password (something the customer knows), SR-1.1.
2. A one-time code sent to the registered mobile number (something the customer has), SR-1.3.

## 4.1.1 Password storage and verification (SR-1.1)

- Passwords are hashed with **BCrypt, cost factor 12**. BCrypt adds a random salt per password, so two customers with the same password get different hashes. Only the hash is stored, in `auth.credential`; the plain-text password is never stored or logged.
- **Why cost 12:** each +1 doubles the work. Cost 12 means 2¹² = 4,096 rounds, roughly **250 ms per hash** on a normal server core. One login pays that once, which a customer does not notice. An attacker who steals the hash table can test only about 4 guesses per second per core instead of billions with a fast hash. Cost 14 (about 1 s) would slow every login and eat into the latency budget for no real gain.
- **Generic error message:** an unknown User ID and a wrong password both return "Invalid User ID or password", and both take the same time (a dummy BCrypt check runs for unknown IDs). The response therefore reveals neither which User IDs exist nor, through timing, which part was wrong.

## 4.1.2 Account lockout (SR-1.2)

- Each failed password increments a counter in Redis keyed by User ID, with a 5-minute expiry. The third failure inside that window sets the account to LOCKED in `auth.credential` with an unlock time 15 minutes later, and writes an `ACCOUNT_LOCKED` audit event.
- While locked, every login attempt is rejected with "Account locked. Try again in 15 minutes", even with the correct password, and the lock time is not extended.
- The lockout is **per User ID**. The API gateway adds a separate limit **per IP address** (login and verify-otp: at most 5 requests per minute, section 4.2). Together they stop both attacks on one account and one machine attacking many accounts.

## 4.1.3 Multi-factor authentication: one-time code (SR-1.3)

- After a correct password, the Auth Module generates a random **6-digit code** with a cryptographically secure random number generator.
- Only a hash of the code is stored, in Redis, with a **5-minute expiry**. The plain code is passed to the `OtpSender` port and leaves the system once, as an SMS through the Notification Adapter and the SMS gateway.
- The code is **single use**: it is deleted from Redis as soon as it is verified.
- **3 wrong codes** delete the code and the pending login; the customer must start again from the password step.
- No session exists, and no account data is returned, until the code is verified.

## 4.1.4 Session token and expiry (NFR 5.1)

After both factors succeed, the Auth Module creates a session in two parts:

| Part | Where | Contents | Purpose |
|---|---|---|---|
| **JWT** signed with **RS256** | Browser cookie | User ID, role (`CUSTOMER`), session ID, issue time, expiry 15 minutes | Proves who the caller is; cannot be altered without the private key |
| **Session record** | Redis, key = session ID | User ID, last-activity time | Enforces the idle timeout and allows instant logout or revocation |

**Rules:**

- **RS256** (asymmetric): only the Auth Module holds the private signing key; the `SessionValidator` checks signatures with the public key. A leaked public key cannot be used to forge tokens.
- **15-minute idle timeout:** every authenticated request updates the last-activity time in Redis. If 15 minutes pass with no request, the session record is deleted and the next request is sent back to Log In (NFR 5.1).
- **Renewal:** the JWT is valid for 15 minutes, and Banking Core issues a fresh one with each authenticated request while the session record exists. An active customer is never cut off in the middle of a transaction; an idle one is logged out after 15 minutes.
- **Logout** deletes the session record immediately, so the JWT stops working at once even though its expiry time has not passed. The same mechanism lets the bank revoke a session.
- **Both checks on every request:** `SessionValidator` accepts a request only if the JWT signature and expiry are valid **and** the session record exists in Redis.

**Cookie settings:** `HttpOnly; Secure; SameSite=Strict; Path=/api`.

- **HttpOnly:** JavaScript in the page cannot read the cookie. If an attacker managed to inject a script (XSS), it still could not steal the token. This is why the token is **not kept in localStorage**: anything in localStorage can be read by any script running on the page.
- **Secure:** the cookie is sent only over HTTPS, never in plain text.
- **SameSite=Strict:** the browser does not send the cookie on requests started by another website, which blocks cross-site request forgery.

## 4.1.5 Threats and controls

| Threat | What the attacker tries | Controls |
|---|---|---|
| Credential stuffing | Logging in with User ID / password pairs leaked from other sites | One-time code (a correct password alone is not enough); gateway rate limit per IP; lockout per User ID; WAF bot rules |
| Brute force | Guessing one customer's password | Lockout after 3 failures in 5 minutes for 15 minutes (SR-1.2); rate limit 5 per minute per IP |
| Stolen database | Cracking passwords offline from a copy of `auth.credential` | BCrypt cost 12 with per-password salt; AES-256 encrypted storage and backups |
| Stolen password | Logging in as the customer with the real password | Second factor: the attacker would also need the customer's phone (SR-1.3) |
| Session hijacking | Stealing the session token from the browser or the network | HttpOnly cookie (no script access), Secure + TLS 1.3 (no plain-text exposure), 15-minute idle timeout, server-side revocation in Redis |
| Replayed one-time code | Reusing a code seen or intercepted earlier | Single use (deleted on success), 5-minute expiry, 3 wrong attempts cancel it |
| Forged token | Editing the JWT, for example to change the User ID | RS256 signature checked on every request; only the Auth Module has the private key |
| Cross-site request forgery | Making the customer's browser send a request from another website | `SameSite=Strict` cookie; CORS allows only our own origin (section 4.2) |
| User ID discovery | Finding which User IDs exist | Same message and same response time for unknown User ID and wrong password |

Every login attempt (success, failure, lockout) also produces an audit event through the outbox, so attacks leave a permanent trace (section 4.4).
