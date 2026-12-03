# 5.1 CAP Theorem Analysis

## 5.1.1 The theorem in short

The CAP theorem says that a system whose data is copied across several machines can guarantee at most two of these three properties at the same time:

| Property | Meaning |
|---|---|
| **Consistency (C)** | Every read sees the latest committed write. Every copy agrees. |
| **Availability (A)** | Every request to a working node gets an answer, even if that answer may be out of date. |
| **Partition tolerance (P)** | The system keeps working when the network between its machines breaks (a *partition*). |

In a real network, partitions do happen: a switch fails, a zone loses its link, a cable is cut. Partition tolerance is therefore not optional. The real choice is what the system does **during** a partition: stay consistent and refuse some requests (**CP**), or keep answering and risk copies disagreeing (**AP**).

## 5.1.2 Our choice: CP for money

For accounts and the ledger, the system is **CP**. A bank balance that is "eventually correct" is not acceptable: if two copies of an account disagreed, a customer could withdraw the same money twice, or see a balance that is wrong. During a partition, we would rather tell some customers "please try again" than ever show or store a wrong balance.

How the architecture enforces this:

- **One writer.** Only the PostgreSQL **primary** accepts writes. There is no second node that could accept a conflicting withdrawal.
- **Synchronous replication to any one of two standbys** (`synchronous_standby_names = 'ANY 1 (standby1, standby2)'`). A `COMMIT` returns only after at least one standby has the change. Every confirmed transaction therefore exists on two machines (RPO = 0).
- **Writes stop rather than diverge.** If the primary cannot reach **either** standby, commits wait and then fail with "Transaction could not be completed, please try again". Nothing is confirmed that exists in only one place.
- **Safe failover.** If the primary is cut off, the failover manager promotes only a standby that holds every committed transaction. The old primary is fenced off (it may no longer accept writes), so two primaries can never exist at once (no split brain).
- **Balances are always read from the primary**, never from a standby, so a customer never sees a stale balance (section 3.1).

## 5.1.3 Where we accept AP: the audit pipeline

The audit trail must be **complete**, but it does not have to be **instant**. The path from the outbox to the audit log is therefore available and eventually consistent:

- If RabbitMQ or the Audit Logger is cut off, modules keep writing events into `outbox.audit_event` as part of their own transactions. Customers are not affected.
- When the connection returns, the Outbox Relay publishes the backlog. The audit log catches up; nothing is lost, because the events were committed with the money changes (section 4.4).

## 5.1.4 Sessions: consistency over availability

Sessions, one-time code hashes and failed-attempt counters live in Redis. If Banking Core cannot reach Redis, it **fails closed**: it refuses logins and requests rather than skipping the session check or the lockout counter. Letting requests through without these checks would trade security for availability, which the drivers in section 1 rank the other way.

## 5.1.5 Partition scenarios

| Partition | What the system does | Why |
|---|---|---|
| Primary loses contact with **one** standby | Nothing visible; the other standby confirms commits | `ANY 1` needs only one confirmation |
| Primary loses contact with **both** standbys | Commits wait, then fail with "please try again"; reads from the primary still work | A commit that exists in one place only could be lost; C over A |
| Primary is cut off from the rest of the cluster | The failover manager fences the old primary and promotes the most up-to-date standby (about 30 s, section 5.2) | One writer only, no split brain, RPO = 0 |
| One Banking Core instance cut off from the database | The gateway's health check fails for that instance; traffic goes to the other instance | The other instance still reaches the primary |
| Banking Core cut off from Redis | Requests refused with "Service temporarily unavailable" until Redis is reachable or its replica is promoted | Fail closed: no request without a session check |
| Banking Core cut off from RabbitMQ | Customers unaffected; audit events queue in the outbox | Audit is the AP part of the system |
| Banking Core cut off from the SMS gateway | New logins stop at the code step; existing sessions continue | MFA is never skipped (SR-1.3) |

## 5.1.6 The cost of this choice

Choosing CP has a price: during a partition that cuts the primary off from both standbys, or during a failover, some customers see "Transaction could not be completed, please try again" for up to about 30 seconds. We accept this because:

- the error is honest and nothing is lost: no money moves until it is safe;
- the opposite (AP) would allow two different balances for one account, which could mean a double withdrawal; and
- the design makes such partitions rare and short: two standbys in different availability zones, automatic failover, and the 99.9% availability budget in section 5.2.

## Traceability

SR-3.1 and SR-3.2 (atomic, consistent money movements); SR-3.3 (balance always current); NFR 5.2 (availability: CP reduces availability only during partitions, inside the 99.9% budget); NFR 5.4 (audit trail complete, delivered eventually); SR-1.3 (MFA never skipped).
