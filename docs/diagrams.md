# Diagrams

Detail behind the overview in the [README](../README.md#architecture), which covers the system, request path, monthly billing, lease intake and deployment.

- [Payment status](#payment-status)
- [Portal payment](#portal-payment)
- [CAM true-up](#cam-true-up)
- [General ledger](#general-ledger)
- [Data model](#data-model)

**Colour key:** purple person or trigger · blue code · green data · amber check · red blocked.

## Payment status

```mermaid
stateDiagram-v2
    state "in flight" as inflight
    [*] --> inflight: row reserved
    inflight --> succeeded: debit cleared
    inflight --> failed: declined or cancelled
    succeeded --> returned: ACH return
    succeeded --> disputed: dispute opened
    disputed --> succeeded: dispute won
    disputed --> failed: dispute lost
    disputed --> returned: ACH return
    failed --> [*]
    returned --> [*]

    classDef code fill:#1f5fa8,stroke:#388bfd,color:#ffffff
    classDef store fill:#1a7f64,stroke:#2ea98a,color:#ffffff
    classDef gate fill:#9a5b00,stroke:#d29922,color:#ffffff
    classDef stop fill:#b62324,stroke:#f85149,color:#ffffff
    class inflight code
    class succeeded store
    class disputed gate
    class failed,returned stop
```
<!-- diagram-verified: 2026-12-22 -->

`payments.stripe_status` for ACH payments. "In flight" covers `pending`, `processing` and the other unfinished Stripe statuses. The main paths are shown; returns and disputes can also arrive while a payment is in flight, and a lost dispute can move a `succeeded` payment straight to `failed`. Stripe can deliver events late or twice, so each update applies only if the row is in an allowed prior status (`ALLOWED_FROM` in [`server/lib/stripe-events.ts`](../server/lib/stripe-events.ts)). Only `succeeded` counts toward the tenant's balance; checks, wires and other manual payments count when recorded.

## Portal payment

```mermaid
sequenceDiagram
    participant P as Portal
    participant A as API
    participant D as Postgres
    participant S as Stripe

    P->>A: POST /api/stripe/payment-intent
    A->>A: Tenant JWT, MFA, rate limit
    A->>D: Tenant owns this lease?
    A->>D: reserve_payment_intent()
    alt no balance due, or amount too high
        D-->>A: refused
        A-->>P: 422
    else reserved
        D-->>A: pending payment row
        A->>S: Create and confirm ACH debit
        S-->>A: PaymentIntent
        A->>D: Save its id and status
        A-->>P: Payment processing
        S->>A: Signed webhook
        A->>D: Record event, update status
    end
```
<!-- diagram-verified: 2026-12-22 -->

The reservation checks the open balance net of payments already in flight, under a per-lease lock that autopay also takes. Each attempt carries a client request id, used as the Stripe idempotency key, so a retry cannot create a second debit. Code: [`server/routes/stripe.ts`](../server/routes/stripe.ts), [`server/routes/webhook.ts`](../server/routes/webhook.ts).

## CAM true-up

```mermaid
flowchart TB
    calc["Calculate share<br/>of expenses"] --> draft[("Draft<br/>reconciliation")]
    draft --> approve(["Admin approves"])
    approve --> prior{"Outside billing<br/>answered?"}
    prior -->|"no"| enter(["Admin enters<br/>the amount"])
    enter -->|"reprices"| draft
    prior -->|"yes"| same{"Draft still<br/>current?"}
    same -->|"no"| calc
    same -->|"yes"| other{"Other charges<br/>reviewed?"}
    other -->|"no"| confirm(["Admin rules<br/>them out"])
    confirm --> approve
    other -->|"yes"| post["Post in one<br/>transaction"]
    post -->|"tenant owes"| charge[("cam_true_up<br/>charge")]
    post -->|"credit"| credit["Billed, credit<br/>by hand"]
    post -->|"zero"| none["No charge,<br/>stays draft"]

    classDef actor fill:#6e40c9,stroke:#8957e5,color:#ffffff
    classDef code fill:#1f5fa8,stroke:#388bfd,color:#ffffff
    classDef store fill:#1a7f64,stroke:#2ea98a,color:#ffffff
    classDef gate fill:#9a5b00,stroke:#d29922,color:#ffffff
    class approve,enter,confirm actor
    class calc,post,credit,none code
    class draft,charge store
    class prior,same,other gate
```
<!-- diagram-verified: 2026-12-22 -->

One reconciliation per lease per year, posted by the `approve_cam_reconciliation` database function. A question with nothing to ask counts as answered. The true-up subtracts only CAM estimates, so the two questions exist to avoid billing the same cost twice: estimates or escrows billed in another system for months this app did not bill, and charges typed "other" (or utilities, when utilities are in the lease's pool) that may have been escrows. The confirmation is recorded on the reconciliation with the admin's email. Once billed, a reconciliation cannot be recalculated. Code: [`server/routes/cam.ts`](../server/routes/cam.ts), [`server/lib/cam.ts`](../server/lib/cam.ts).

## General ledger

```mermaid
flowchart TB
    chart["Chart of<br/>accounts"] --> opening["Post opening<br/>balance"]
    opening --> roles["Map roles<br/>and properties"]
    roles --> tie{"Tie-out exact<br/>to the cent?"}
    tie -->|"no"| refused["Tie-out refused"]
    tie -->|"yes"| preview["Preview AR run<br/>through a date"]
    source[("charges and<br/>payments")] --> preview
    preview --> same{"Plan unchanged<br/>at posting?"}
    same -->|"no"| preview
    same -->|"yes"| post["Post the batch"]
    post --> journal[("Journal")]
    journal --> tb["Trial balance"]
    lock(["Approver locks<br/>the month"]) --> journal

    classDef actor fill:#6e40c9,stroke:#8957e5,color:#ffffff
    classDef code fill:#1f5fa8,stroke:#388bfd,color:#ffffff
    classDef store fill:#1a7f64,stroke:#2ea98a,color:#ffffff
    classDef gate fill:#9a5b00,stroke:#d29922,color:#ffffff
    classDef stop fill:#b62324,stroke:#f85149,color:#ffffff
    class lock actor
    class chart,opening,roles,preview,post,tb code
    class source,journal store
    class tie,same gate
    class refused stop
```
<!-- diagram-verified: 2026-12-22 -->

Each LLC has its own ledger and accounting basis (accrual or cash). Its chart is entered by hand or imported from a QuickBooks IIF file. For an accrual LLC the tie-out compares open receivables with the AR account; for a cash-basis LLC it compares tenant credits with prepaid rent. Posting must send back the hash of the previewed plan, so activity that changed in between forces a new preview. Database triggers enforce balance, immutability and period locks, and corrections are made by reversal. Only addresses on `GL_PERIOD_LOCK_EMAILS` can lock a month, and a lock is permanent. Code: [`server/routes/gl.ts`](../server/routes/gl.ts), [`supabase/tests/`](../supabase/tests/).

## Data model

Core tables only, with key columns. The full schema is [`supabase/migrations/`](../supabase/migrations/).

### Leasing and receivables

```mermaid
erDiagram
    properties ||--o{ units : has
    properties ||--o{ expenses : incurs
    units ||--o{ leases : "leased under"
    tenants ||--o{ leases : signs
    leases ||--o{ lease_rent_schedule : "bills from"
    leases ||--o{ charges : owes
    leases ||--o{ payments : receives
    leases ||--o{ cam_reconciliations : "trued up by"
    leases ||--o{ balance_forwards : "opens with"

    leases {
        uuid tenant_id FK
        uuid unit_id FK
        date start_date
        date end_date
        text status
    }
    charges {
        text type
        numeric amount
        date due_date
    }
    payments {
        numeric amount
        text method
        text stripe_status
    }
```
<!-- diagram-verified: 2026-12-22 -->

The `ar_ledger` view computes each lease's balance: charges that are not voided, minus counted payments, plus the live balance forward. A lease has at most one live balance forward and one reconciliation per year.

### Ledger

```mermaid
erDiagram
    gl_entities |o--o{ properties : owns
    gl_entities ||--o{ gl_accounts : "has chart"
    gl_entities ||--o{ gl_periods : locks
    gl_entities ||--o{ gl_journal_entries : posts
    gl_journal_entries ||--|{ gl_journal_lines : contains
    gl_accounts ||--o{ gl_journal_lines : "posted to"

    gl_entities {
        text accounting_basis
        date ledger_start_date
    }
    gl_journal_entries {
        date entry_date
        text source
        text posted_by
    }
    gl_journal_lines {
        bigint debit_cents
        bigint credit_cents
    }
```
<!-- diagram-verified: 2026-12-22 -->
