# 4.2 Edge Security: Gateway, WAF and Client

The edge is everything between the customer's browser and Banking Core: the network connection, the Web Application Firewall (WAF), the Nginx API gateway, and the web client itself. Its job is to stop attacks **before** they reach any business code, and to make sure the browser cannot be turned against the customer. This section covers the brief's API gateway defense requirements (rate limiting, WAF rules, CORS, input sanitization against SQL injection and XSS) and the TLS 1.3 requirement of NFR 5.1. The components are in the public subnet of the block diagram (section 3.1).

## 4.2.1 Transport security: TLS 1.3

| Rule | Detail |
|---|---|
| TLS 1.3 only on the internet side | The gateway accepts **TLS 1.3** only. Connections offering TLS 1.2 or lower are refused (NFR 5.1, validated by a forced TLS 1.2 connection that must fail and a Wireshark audit). |
| Strong certificates | A certificate from a public certificate authority for our domain; renewed automatically before expiry. |
| HTTPS everywhere | Port 80 only redirects to 443. The header `Strict-Transport-Security: max-age=31536000; includeSubDomains` (HSTS) tells the browser never to use plain HTTP for our site again. |
| Encrypted inside too | After the gateway terminates TLS, traffic to Banking Core is re-encrypted with internal TLS (port 8443). Nothing travels in plain text inside the VPC (section 3.1). |

## 4.2.2 Web Application Firewall rules

The cloud WAF inspects every request before it reaches the gateway.

| Rule set | What it blocks |
|---|---|
| OWASP Core Rule Set | SQL injection patterns (`' OR 1=1 --`, `UNION SELECT`), cross-site scripting patterns (`<script>`, `onerror=`), path traversal (`../`), command injection |
| Request size and shape | Bodies over 16 KB (our largest request is a few hundred bytes), unexpected content types (only `application/json` for the API), malformed JSON |
| Bot and reputation rules | Known malicious IP addresses and automated attack tools; challenges suspicious clients |
| Geo and method rules | Only `GET` and `POST` on `/api/*`; other HTTP methods are refused |

Blocked requests return HTTP 403 and are logged by the WAF. The WAF is the first layer, not the only one: the application validates every input again (4.2.5), so a request that slips past a WAF rule still cannot do harm.

## 4.2.3 Rate limiting at the gateway

Nginx limits how fast any client can call the API:

| Endpoint | Limit | Keyed by | When exceeded |
|---|---|---|---|
| `POST /api/auth/login`, `POST /api/auth/verify-otp` | **5 requests per minute** | client IP address | HTTP 429 "Too many requests, try again later" |
| All other `/api/*` calls | **60 requests per minute** | session | HTTP 429 |

**How this works with the SR-1.2 lockout.** The two controls stop different attacks:

- The **gateway rate limit** (per IP) stops one machine from trying passwords against **many** accounts quickly.
- The **lockout** (per User ID, in the Auth Module: 3 wrong passwords in 5 minutes → locked for 15 minutes, section 4.1) stops anyone, from any number of machines, from guessing **one** account's password.

Someone trying 100 passwords a minute from one machine is cut to 5 per minute by the gateway, and the target account locks after the third wrong one. Each failed attempt is also audited (section 4.4).

## 4.2.4 Cross-Origin Resource Sharing (CORS)

The browser only lets a web page call our API from another site if our server allows it. We allow exactly one origin:

| Header | Value |
|---|---|
| `Access-Control-Allow-Origin` | our own web origin only (for example `https://bank.example`), **never** `*` |
| `Access-Control-Allow-Credentials` | `true`, only for that origin (needed for the session cookie) |
| `Access-Control-Allow-Methods` | `GET, POST` |
| `Access-Control-Allow-Headers` | `Content-Type`, `Idempotency-Key` |

A malicious website therefore cannot read responses from our API using the customer's logged-in browser. Together with the `SameSite=Strict` session cookie (section 4.1), this blocks cross-site request forgery.

## 4.2.5 Input validation and sanitization

| Threat | Control | Where |
|---|---|---|
| Invalid values | Every field is validated on the server against a strict format: amount A > 0.00 with at most 2 decimals (otherwise ERR_INVALID_AMOUNT), Account ID numeric, User ID length and characters, one-time code exactly 6 digits | Banking Core (REST controllers), before any business logic |
| **SQL injection** | **Parameterized queries only.** User input is always passed as a parameter, never pasted into SQL text, so it can never change the query. The database role has no DELETE and no DDL, which limits damage even in the worst case (section 4.3) | Banking Core persistence adapters, PostgreSQL |
| **Cross-site scripting (XSS)** | React escapes all values it renders by default, and we never insert raw HTML. A strict `Content-Security-Policy: default-src 'self'; script-src 'self'; frame-ancestors 'none'` header stops injected or third-party scripts from running | Web Client, gateway headers |
| Token theft through XSS | The session token is in an **HttpOnly** cookie, so even a script that did run could not read it (section 4.1) | Browser |
| Clickjacking | `frame-ancestors 'none'` and `X-Frame-Options: DENY`: our pages cannot be embedded in another site | Gateway headers |
| Content sniffing | `X-Content-Type-Options: nosniff` | Gateway headers |

Client-side checks in the browser (for example, the amount field only accepts numbers) are there for usability only. The server never trusts them.

## 4.2.6 What the customer sees

The edge also decides what information an error message gives away. Messages are clear for the customer but tell an attacker nothing:

| Situation | Message shown | Why |
|---|---|---|
| Wrong User ID or wrong password | "Invalid User ID or password" (same for both) | An attacker cannot find out which User IDs exist (SR-1.1) |
| Account locked | "Account locked. Try again in 15 minutes" | Customer knows to wait (SR-1.2) |
| Wrong or expired code | "Invalid or expired code" | SR-1.3 |
| Idle 15 minutes | Returned to the Log In page with "Your session has expired, please log in again" | Session security (NFR 5.1); an active customer is never logged out mid-transaction, because the session renews on every request (section 4.1) |
| Account of another customer, or not ACTIVE | "Account not available" | Same message as for a non-existent account, so Account IDs cannot be probed |
| Too many requests | "Too many requests, try again later" | Rate limit (4.2.3) |
| Insufficient funds | ERR_INSUFFICIENT_FUNDS with the overdraft or minimum-balance warning | Display Overdraft Warning (UC-03) |

These match the Milestone 1 wireframes in [`docs/wireframes/`](../wireframes/) (login with one-time code, dashboard, deposit, withdrawal with the insufficient-funds message, account creation).

## 4.2.7 Where each attack is stopped

| Attack | Browser | WAF | Gateway | Application | Database |
|---|---|---|---|---|---|
| Eavesdropping on the network | | | TLS 1.3, HSTS | internal TLS | TLS, AES-256 at rest |
| SQL injection | | OWASP rules | | validation, parameterized queries | least-privilege role |
| Cross-site scripting | React escaping, CSP, HttpOnly cookie | OWASP rules | CSP header | output encoding | |
| Password guessing / credential stuffing | | bot rules | 5 per minute per IP | lockout, one-time code | |
| Cross-site request forgery | SameSite=Strict | | CORS (one origin) | | |
| Request flooding | | bot and size rules | rate limits, 429 | | |
| Clickjacking | frame-ancestors, X-Frame-Options | | headers | | |
| Probing other accounts | | | | ownership check, "Account not available" | |

No single layer is trusted alone: every attack in the table meets at least two controls (defense in depth).

## Traceability

NFR 5.1 (TLS 1.3, session timeout); SR-1.1 (generic error message); SR-1.2 (lockout, together with the rate limit); SR-1.3 (one-time code); SR-3.1 (ERR_INSUFFICIENT_FUNDS, Display Overdraft Warning); UR-1 to UR-5 wireframes (Milestone 1).
