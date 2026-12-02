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

