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
