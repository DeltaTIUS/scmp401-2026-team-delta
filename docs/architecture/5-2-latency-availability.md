# 5.2 Latency, Availability and Failure Recovery

This section shows how the architecture meets the two quantitative quality targets of SRS 5.2, response time and availability, and what happens when individual components fail. In the terms of Chapter 5.1, it covers the quality attributes *performance* and *availability*; the consistency side of the same trade-off (CAP) is in section 5.1.

## 5.2.1 Latency

**Target (SRS 5.2):** every balance inquiry (SR-3.3) completes in **< 1.5 s** under **50 concurrent requests**, validated with an Apache JMeter load test of 50 threads in which the maximum response time must stay below 1.5 s.

### Latency budget for one balance inquiry

| Step | Component | Estimated time |
|---|---|---|
| Network round trip browser → edge and back, TLS 1.3 (resumed session, 1-RTT) | Internet, WAF | 100 ms |
| OWASP rule inspection and gateway routing, rate-limit check | WAF, Nginx | 50 ms |
| Internal hop gateway → Banking Core (internal TLS, kept-alive connection) | Private app subnet | 5 ms |
| JWT signature check and session lookup | `SessionValidator`, Redis | 5 ms |
| Read the customer's accounts by indexed key from the primary | Account Engine, PostgreSQL | 20 ms |
| Insert the `BALANCE_INQUIRY` audit event into the outbox and commit (including the synchronous standby confirmation) | Account Engine, PostgreSQL | 10 ms |
| Business logic, JSON serialisation | Banking Core | 50 ms |
| **Total (estimate)** | | **≈ 240 ms** |

The estimate leaves a safety margin of more than six times against the 1.5 s target. The JMeter test (SRS 5.2) confirms the real figure before release.

### Why the design is fast enough

- **No network hop between modules.** The Auth Module, Account Engine and Transaction Processor run in the same process (Modular Monolith, section 2.1). A call between them is a Java method call measured in microseconds, not an HTTP or gRPC call of several milliseconds. A microservice design would add at least two internal network round trips per request.
- **Sessions in memory.** The session check reads Redis, not the relational database.
- **Indexed reads.** Balance inquiries read by primary key and customer index; they take no row lock, so they never wait for a withdrawal on another account.
- **Connection pooling.** Each instance keeps a pool of 20 database connections (40 in total). One balance inquiry holds a connection for about 30 ms, so 40 connections can serve well over 1,000 inquiries per second, about twenty times the required 50 concurrent requests.
- **Audit off the critical path.** The customer waits only for the outbox insert; publishing to RabbitMQ and writing the audit log happen afterwards (section 4.4).

### Cost of auditing balance inquiries (Product Owner decision D4)

Auditing every balance inquiry, as the brief requires, turns a pure read into a read plus **one small outbox insert** in the same short transaction. This adds a few milliseconds (the insert and the commit with synchronous replication, about 10 ms in the budget above). The audit entry itself is written **asynchronously** by the Outbox Relay and the Audit Logger, so the customer never waits for RabbitMQ. The inquiry still fits comfortably within the 1.5 s budget. The read itself still changes no balance, account or ledger data, so SR-3.3's postcondition holds.

### Withdrawals and deposits under load

A withdrawal holds its row lock only for the few statements between `SELECT ... FOR UPDATE` and `COMMIT`, typically under 20 ms. Requests on different accounts lock different rows and run in parallel; only requests on the **same** account queue behind each other, which is exactly the required behaviour (section 3.3). A `lock_timeout` of 3 s stops a request from waiting indefinitely: it is rolled back and the customer is asked to try again.

## 5.2.2 Availability

**Target (SRS 5.2):** available at least 99.9% of scheduled business hours in each calendar month. The architecture is designed for **99.9% around the clock**, which allows at most **43.8 minutes of downtime per month** and therefore more than covers the business-hours target.

### How 99.9% is reached

| Measure | What it protects against |
|---|---|
| **Two Banking Core instances** behind Nginx, in two availability zones, with health checks on `/actuator/health` every 5 s | Loss of one instance or one zone. Nginx stops routing to an instance after two failed checks. Sessions are in Redis, so the surviving instance serves every customer without a new login. |
| **PostgreSQL primary + two synchronous standbys**, the three in three different availability zones, with `synchronous_standby_names = 'ANY 1 (standby1, standby2)'` | Every commit is on at least one standby in another zone (RPO = 0). Losing one standby does not stop writes. |
| **Automatic failover** (failover manager such as Patroni) | If the primary fails, the standby holding the latest commit is promoted within about 30 seconds and Banking Core reconnects. A standby that is behind is never promoted. |
| **Redis primary + replica** with automatic promotion (Redis Sentinel) | Loss of the session store node. |
| **Transactional outbox** | RabbitMQ downtime does not affect customers (section 4.4). |
| **Rolling deployment** | A release updates one instance at a time, so planned deployments cause no downtime. |
| **Daily encrypted base backup + continuous WAL archiving** (`archive_timeout` 60 s) to storage in a second region | Point-in-time recovery after data corruption, operator error or loss of the whole region. |
| **Monitoring** with a one-minute uptime check, as in the SRS 5.2 validation method | Fast detection, and the monthly uptime figure itself. |

### Downtime budget (per month)

| Event | Assumed frequency | Customer-visible downtime |
|---|---|---|
| PostgreSQL failover | 1 | about 1 min |
| Redis failover | 1 | under 1 min |
| One application instance or standby lost | any | 0 (in-flight requests only) |
| Planned releases (rolling) | 4 | 0 |
| Planned database maintenance (controlled switchover) | 1 | about 1 min |
| **Total** | | **about 3 minutes, well inside the 43.8-minute budget** |

## 5.2.3 Failure Recovery

| Failure | What the customer sees | How the system recovers | Data lost? |
|---|---|---|---|
| **Banking Core instance crashes in the middle of a withdrawal, before `COMMIT`** (for example after the balance `UPDATE` but before the ledger `INSERT`) | The request fails with an error; the customer can retry | The database connection drops and PostgreSQL aborts the open transaction. The uncommitted balance change is discarded, the row lock is released, and the next request goes to the other instance. | **None.** No commit means no balance change, no ledger entry and no audit event. The balance is exactly as before. |
| **Instance crashes after `COMMIT` but before the response reaches the browser** | An error, although the withdrawal or deposit succeeded | The transaction is committed, recorded in the ledger and its audit event is in the outbox. The Web Client sends a unique `Idempotency-Key` header with every `POST /api/transactions/withdraw` **and** `POST /api/transactions/deposit`. The key is stored as `request_id` on the ledger entry under a UNIQUE constraint, so a retry with the same key returns the original result instead of withdrawing or depositing a second time (SR-3.1, SR-3.2). The customer can also confirm the new balance with Check Balance. | **None.** The withdrawal or deposit happened exactly once. |
| **PostgreSQL primary down** | For about 30 s, transactions fail with "Transaction could not be completed, please try again"; balance inquiries show "Balance could not be loaded, please try again" | The failover manager promotes the standby holding the latest commit; Banking Core reconnects through the cluster address. | **None** (RPO = 0): every confirmed commit is already on a standby. Uncommitted transactions are rolled back. |
| **One PostgreSQL standby down** | Nothing | The other standby confirms commits; the failed standby is rebuilt and re-attached. | None |
| **Redis down** | For the few seconds until the replica is promoted, requests are refused with "Service temporarily unavailable". Sessions created in the last moment before the failure may be lost, so those customers log in again. | Sentinel promotes the replica. The system **fails closed**: without Redis it cannot validate a session or the failed-attempt counter, so it refuses requests rather than letting them through unchecked. | No money data (Redis holds only sessions, code hashes and counters) |
| **RabbitMQ down** | Nothing | Audit events wait in `outbox.audit_event`; the Outbox Relay publishes the backlog when the broker returns. | None; audit entries arrive later |
| **SMS Gateway down** | New logins stop at the one-time code step with "Verification code could not be sent" (SR-1.3); customers already logged in continue normally | The provider recovers; logins resume. MFA is never skipped. | None |
| **Whole availability zone down** | Requests in flight in that zone fail; after about 30 s the service continues | The instance in the other zone takes all traffic; if the primary was in the failed zone, a standby in another zone is promoted. | **None**, because every commit is confirmed by a standby in another zone |
| **Whole region lost, or data corrupted by an operator error** | Outage until restored (disaster recovery, outside the normal 99.9% budget) | Restore the latest base backup in the second region and replay the archived WAL up to the moment before the incident (point-in-time recovery). | At most the last minute of transactions (`archive_timeout` 60 s) in a full region loss; none for an operator error |

## Traceability

SRS 5.2 (response time and availability); SR-3.1 to SR-3.3 (rollback on failure, read-only inquiry); SR-1.3 (SMS failure); Product Owner decision D4 (section 7); CAP choices in section 5.1; component placement in section 3.1.
