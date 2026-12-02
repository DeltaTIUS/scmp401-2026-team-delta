# 3.1 High-Level Architecture Block Diagram

![High-level architecture block diagram of the Secure Banking Application](diagrams/high-level-block-diagram.png)

Source: [`diagrams/high-level-block-diagram.puml`](diagrams/high-level-block-diagram.puml) (PlantUML).

The diagram shows where every runtime component sits, which network zone it belongs to, which technology implements it and which protocol each connection uses. The pattern behind it is described in section 2.1; the internal module interfaces are in section 3.2.

## Mapping to the SRS actors

The Milestone 1 use case diagram (SRS 6.1) has two secondary actors. In the architecture they map to concrete components:

| SRS actor | Architecture components |
|---|---|
| Auth Server | The **Auth Module** inside Banking Core, its `auth` schema in PostgreSQL, and the **Redis** session store |
| Core Banking Database | The **PostgreSQL 16 cluster**: primary plus two standbys, with schemas `account`, `ledger`, `audit` and `outbox` |

The SMS gateway that delivers the one-time code (SR-1.3) is an external third-party service, outside the system boundary.

## Network zones

The system runs inside one cloud **Virtual Private Cloud (VPC)** split into three subnets. Each subnet has its own security group (SG), a firewall rule set that allows only the listed inbound traffic. Everything not listed is denied.

**Availability zones.** The app and data subnets each span several availability zones of the cloud region: the two Banking Core instances run in two different zones, and the PostgreSQL primary and its two standbys run in three different zones. Losing a whole zone therefore loses at most one app instance and one database node (section 5.2).

### Internet (client layer)

The **Web Client** is a React single-page application running in the customer's browser. It is the only client in scope. The **Mobile App** is drawn greyed and dashed because native mobile applications are out of scope (SRS 1.3); the architecture would admit it later through the same gateway.

### Public subnet (DMZ)

The only zone reachable from the internet. Security group **SG-edge** allows inbound port 443 (HTTPS) only.

- **WAF** (cloud WAF with the OWASP Core Rule Set) inspects every request first and blocks SQL injection, cross-site scripting and known bad bots before they reach any of our code (section 4.2).
- **API Gateway / Reverse Proxy** (Nginx) terminates TLS 1.3, applies rate limits (login and verify-otp: 5 requests per minute per IP; other calls: 60 per minute per session), enforces CORS, routes `/api/...` requests and load-balances across the two Banking Core instances using health checks.
- **NAT Gateway** gives the private app subnet outbound-only internet access, used for one purpose: calling the SMS gateway. Nothing on the internet can open a connection inwards through it.

### Private app subnet

No public IP addresses. Security group **SG-app** allows inbound port 8443 from SG-edge only, so the application can be reached only through the gateway.

- **Banking Core** (Java 17, Spring Boot) runs as **two identical instances**. Each contains the five modules (Auth Module, Account Engine, Transaction Processor, Audit Logger, Notification Adapter) and the Outbox Relay that forwards audit events to the broker. Modules call each other in-process through Java interfaces, so there are no network hops between them (section 2.1).
- **RabbitMQ** holds the queue `audit-events`. The Outbox Relay publishes audit events to it; the Audit Logger consumes them.

### Private data subnet

No route to or from the internet at all. Security group **SG-data** allows inbound port 5432 (PostgreSQL) and 6379 (Redis) from SG-app only.

- **PostgreSQL 16 primary** holds the schemas `auth`, `account`, `ledger`, `audit` and `outbox`, on AES-256 encrypted storage (NFR 5.1).
- **PostgreSQL standby 1 and standby 2** receive streaming replication. A commit is confirmed only after at least one standby has it (`synchronous_standby_names = 'ANY 1 (standby1, standby2)'`). No committed transaction is lost on failover (RPO = 0), and losing one standby does not stop writes.
- **Redis** (primary plus replica) stores session records, one-time code hashes, and rate-limit and failed-attempt counters.

### External

The **SMS Gateway** is a third-party SMS API. Banking Core's Notification Adapter calls it over HTTPS through the NAT gateway. It never calls into our system.

## Connections and protocols

| From | To | Protocol | Purpose |
|---|---|---|---|
| Web Client | WAF | HTTPS (TLS 1.3) | All customer traffic |
| WAF | API Gateway | HTTPS (TLS 1.3) | Filtered traffic |
| API Gateway | Banking Core | HTTPS (internal TLS), port 8443 | Routed and load-balanced API calls |
| Banking Core | PostgreSQL primary | SQL over JDBC with TLS, port 5432 | All persistent data |
| PostgreSQL primary | Standby 1, Standby 2 | Streaming replication over TLS | Synchronous copies for failover |
| Banking Core | Redis | RESP over TLS, port 6379 | Sessions, code hashes, counters |
| Banking Core | RabbitMQ | AMQPS | Outbox Relay publishes, Audit Logger consumes |
| Banking Core | NAT Gateway → SMS Gateway | HTTPS (TLS 1.3), outbound only | Sending the one-time code |

There is no gRPC: the modules are in one process, so a call between them is a Java method call. That keeps the withdrawal transaction local and avoids a network hop (section 2.1 (c)).

## Ingress path of one request

A customer checks a balance (UC-04, SR-3.3):

1. The browser sends `GET /api/accounts` over HTTPS (TLS 1.3) with the session cookie.
2. The **WAF** checks the request against the OWASP rules and passes it on.
3. **Nginx** terminates TLS, checks the per-session rate limit, and forwards the request over internal TLS to a healthy Banking Core instance.
4. In **Banking Core**, the Auth Module's `SessionValidator` verifies the JWT signature and checks the session record in **Redis**. A session idle for 15 minutes is rejected and the customer is sent back to Log In (section 4.1).
5. The Account Engine's `GetBalanceUseCase` reads the customer's own accounts from the **PostgreSQL primary** by primary key. Balances are always read from the primary, never from a standby, so a balance is never stale (section 5.1).
6. In the same short transaction, an audit event for the balance inquiry is inserted into `outbox.audit_event`.
7. The response returns along the same path. Later, the **Outbox Relay** publishes the event to **RabbitMQ** and the **Audit Logger** appends it to `audit.audit_log` (section 4.4).

## What happens if a component fails

| Component fails | Effect | Recovery |
|---|---|---|
| One Banking Core instance | Nginx health checks stop routing to it; the other instance serves all requests. Customers stay logged in, because sessions live in Redis, not in the instance. A request that was in flight on the failed instance is rolled back by PostgreSQL and the customer can retry it. | Instance restarted automatically |
| PostgreSQL primary | Writes stop for a short time | A standby that has every committed transaction is promoted (RPO = 0); Banking Core reconnects |
| One PostgreSQL standby | None for customers; commits are confirmed by the other standby | Standby rebuilt and re-attached |
| RabbitMQ | None for customers; audit events wait in `outbox.audit_event` | Relay publishes the backlog when the broker returns |
| SMS Gateway | New logins cannot complete the one-time code step (SR-1.3 exception); existing sessions continue | Provider recovers; logins resume |

Availability and recovery times are analysed in section 5.2, and the partition behaviour in section 5.1.
