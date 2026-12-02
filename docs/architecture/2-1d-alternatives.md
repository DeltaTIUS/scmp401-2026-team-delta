# 2.1 (d) Alternative Pattern Evaluation

Section 2.1 (a) to (c) presents the selected hybrid architecture: a Modular Monolith, with Hexagonal (Ports and Adapters) structure inside each module, and Event-Driven processing for the audit trail only. This subsection evaluates all twelve patterns of Chapter 5.2 against the drivers in Section 1.3 and explains why the patterns that were not selected lost.

Each pattern was judged on four criteria:

1. **Atomic money movement.** Can a withdrawal or deposit be one ACID transaction (SR-3.1, SR-3.2)?
2. **Security isolation.** Does it keep authentication and ledger code behind clear boundaries (UR-1, NFR 5.1)?
3. **Latency and availability.** Does it help or hurt the targets of NFR 5.2 at a load of 50 concurrent requests?
4. **Cost for this team.** Can six students build, run and defend it in one sprint?

## Evaluation of all twelve patterns

The "problem it solves" column follows the comparison matrix at the end of Chapter 5.2.

| # | Pattern | Problem it solves | Fit for our bank | Verdict | Reason |
|---|---|---|---|---|---|
| 1 | Monolith (2-tier / MVC) | Initial velocity and simple deployment | Partial | Rejected as a pure form | Gives easy ACID transactions, but no boundaries: any code could read the `auth` tables or write the ledger. |
| 2 | Modular Monolith | Code and domain coupling inside a monolith | Strong | **Selected** (base pattern) | Keeps one deployable and one database, so money movements stay local ACID transactions, while modules talk only through public interfaces. |
| 3 | Microservices | Team scale and independent deployment | Weak | Rejected | Splits account and ledger into separate services and databases, so a withdrawal needs a distributed transaction or a Saga. Too much operational load for 50 concurrent users. |
| 4 | Backends for Frontends (BFF) | Over- and under-fetching on mobile | None | Rejected | We have one web client; mobile apps are out of scope (SRS 1.3). A BFF would be a second gateway with nothing to adapt. |
| 5 | Micro Frontends | Release bottlenecks in a large frontend | None | Rejected | One small frontend built by one team member. Splitting it adds build complexity with no benefit. |
| 6 | Event-Driven (EDA) | Synchronous coupling and latency | Partial | **Partly used** (audit only) | Ideal for the append-only audit trail, which no customer waits for. Not used for money movements, because it makes balances eventually consistent. |
| 7 | Hexagonal (Ports and Adapters) | Infrastructure lock-in and testability | Strong | **Selected** (inside each module) | Business rules sit in the centre; PostgreSQL, Redis, RabbitMQ and the SMS Gateway are adapters. JUnit tests can mock them (NFR 5.3). |
| 8 | Clean / Onion | Framework dependency and tight coupling | Medium | Rejected | Very close to Hexagonal. We keep its main idea (dependencies point inward to the domain) through ports, without the extra concentric layers, which would add mapping code but no new protection. |
| 9 | CQRS | Imbalance between read and write load | Weak | Rejected | A separate read model can show a stale balance. Our read load (50 concurrent primary-key lookups) does not need a separate read store. |
| 10 | Zero Token Architecture (AI) | Personal data leaking to external language models | None | Rejected | The system sends no data to any language model. If an AI feature were added later, this pattern would become relevant. |
| 11 | AI Agent / Supervisor | Multi-step autonomous tasks | None | Rejected | Banking transactions must be deterministic and repeatable. An autonomous agent deciding on money movements is the opposite of what SR-3.1 requires. |
| 12 | Microkernel (Plugin) | Extending a core without rebuilding it | None | Rejected | No plugin ecosystem is needed: the rules are fixed (SRS 1.3). Third-party plugins inside a banking core would also enlarge the attack surface. |

Result: two patterns selected, one partly used, nine rejected.

## Detailed critique of the main alternatives

Four alternatives are close enough to our needs that they deserve a fuller explanation.

### Pure Monolith

A traditional monolith would satisfy the consistency driver easily: one application and one database make every withdrawal a local transaction, and with no network hops between parts it would also be fast.

It fails the security driver. In a monolith without enforced boundaries, any class can call any other class and query any table. Code for balance display could read password hashes in the `auth` schema, and a bug in any feature could write directly to the ledger. Chapter 5.1 notes that as a system grows more tangled, programmers are more likely to introduce security vulnerabilities when they change it.

The Modular Monolith keeps everything the plain monolith does well (one deployable, one database, local transactions, low latency) and adds module boundaries: the Auth Module owns the `auth` schema, and other modules can only use its public interfaces such as `SessionValidator`. Choosing the modular form therefore costs almost nothing and removes the main weakness.

### Microservices

Microservices would split the system into independently deployed services, for example an Account Service and a Transaction Service, each with its own database (database per service, Chapter 5.2).

The decisive problem is SR-3.1. A withdrawal must check the balance, deduct the amount and append the ledger entry as one atomic unit: either all of it happens or none of it does. With the account balance and the ledger in different databases, this needs either:

- **a distributed transaction (two-phase commit)**, which blocks both databases while a coordinator decides and fails badly if the coordinator crashes; or
- **a Saga**, a chain of local transactions with compensating steps. Between the steps, the system is in an intermediate state: the balance has been deducted but the ledger entry does not yet exist. If a compensating step fails, the money is inconsistent. This is eventual consistency, and a bank balance cannot be "eventually" correct.

Microservices would also hurt the other drivers:

- **Availability.** A withdrawal that has to pass through three services, each available 99.9% of the time, is only available about 0.999 × 0.999 × 0.999 ≈ 99.7% of the time. Every network call between services is one more point of failure.
- **Latency.** Each call between services adds a network round trip, serialisation and TLS, instead of an in-process method call.
- **Cost.** Each service needs its own pipeline, deployment, monitoring and distributed tracing (Chapter 5.2 names Jaeger and Zipkin). Chapter 5.2 rates the deployment complexity of microservices as high and recommends them for large, multi-team platforms. We are one team of six with a target of 50 concurrent requests.

The main benefit of microservices, independent scaling of each service, does not apply at our load. Because the Modular Monolith keeps strict module boundaries, a module could still be moved into its own service later if the bank grew to that scale.

### Pure Event-Driven Architecture

In a pure event-driven design, a withdrawal would be published as an event (for example `WithdrawalRequested`) and processed later by a consumer that updates the balance.

This breaks the consistency driver in two ways:

- **The overdraft and minimum-balance checks need the current balance at the moment of the decision.** The rules are Balance + 500 ≥ A for a Current Account and Balance − A ≥ 100 for a Savings Account (SR-2.1, SR-2.3, SR-3.1). If two withdrawal events are processed against a balance that has not yet been updated, both may be accepted and the overdraft limit L_max can be exceeded.
- **The customer needs an immediate answer.** UR-5 expects the withdrawal to succeed or be rejected with ERR_INSUFFICIENT_FUNDS. An asynchronous design can only reply "pending", and the customer could see an old balance right after withdrawing.

Event-driven processing also makes failures harder to trace, because one action is spread over several asynchronous steps.

Event-Driven Architecture is, however, the right tool for the audit trail. No customer waits for an audit entry, the audit log is append-only like an event log, and a few seconds of delay are harmless. The architecture therefore uses events for audit only: the audit event is written to an outbox table in the same transaction as the money movement, so it cannot be lost, and the Audit Logger stores it asynchronously (Section 4.4). Money movements stay synchronous.

### CQRS

CQRS (Command Query Responsibility Segregation) separates the write model from a read model, typically a fast store such as Redis or Elasticsearch, kept in sync through events.

For a bank, this creates the same eventual consistency problem as above, but on the read side. A balance inquiry (UR-3) would read from the read model, which lags behind the write model. A customer who has just withdrawn $200 could check the balance and still see the old amount. If any decision were ever taken on the read model, the overdraft rules could be broken.

The problem CQRS solves does not exist in our system. Chapter 5.2 recommends it for applications with very high read and write traffic, such as social platforms and trading systems. Our requirement is a balance inquiry under 1.5 s at 50 concurrent requests (NFR 5.2). A primary-key lookup in PostgreSQL meets this with a large margin (Section 5.2), without a second data store, a synchronisation pipeline and the extra failure modes they bring.

CQRS could become useful later for a different feature, such as searching a long transaction history, but not for balances.

## Summary

The rejected patterns fail for one of two reasons. Either they weaken immediate consistency of balances (Microservices, pure Event-Driven, CQRS), or they solve a problem our system does not have (BFF, Micro Frontends, Microkernel, Zero Token, AI Agent). The pure Monolith fails on security isolation only, which the Modular Monolith fixes at almost no cost.

The selected hybrid keeps one ACID database for all money movements and uses asynchronous processing only where a short delay is harmless: the audit trail.
