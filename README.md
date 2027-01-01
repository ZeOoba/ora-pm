# ORA PM

**Property-management platform for a shallow-bay industrial/flex portfolio: an admin console and a tenant portal on one Hono API.**

[![CI](https://github.com/ZeOoba/ora-pm/actions/workflows/ci.yml/badge.svg)](https://github.com/ZeOoba/ora-pm/actions/workflows/ci.yml)
[![Migration numbers](https://github.com/ZeOoba/ora-pm/actions/workflows/migration-numbers.yml/badge.svg)](https://github.com/ZeOoba/ora-pm/actions/workflows/migration-numbers.yml)

> [!IMPORTANT]
> This repository is public and handles money. Never commit tenant data, deal terms or secrets. **A merge to `main` deploys to production.**

## Contents

- [At a glance](#at-a-glance)
- [Architecture](#architecture)
- [How it works](#how-it-works): [requests and auth](#requests-and-auth) · [monthly billing and payments](#monthly-billing-and-payments) · [lease intake](#lease-intake) · [loading company data](#loading-company-data) · [CAM and the ledger](#cam-and-the-ledger)
- [Tech stack](#tech-stack)
- [Repository layout](#repository-layout)
- [Getting started](#getting-started)
- [Commands](#commands)
- [Testing and CI](#testing-and-ci)
- [Deployment](#deployment)
- [Database and migrations](#database-and-migrations)
- [Scheduled jobs](#scheduled-jobs)
- [Security and operational notes](#security-and-operational-notes)
- [Contributing](#contributing)
- [Further reading](#further-reading)

More diagrams (payment status, CAM true-up, general ledger, data model): [`docs/diagrams.md`](docs/diagrams.md).

## At a glance

| Area | What it does |
|---|---|
| **Leasing** | Properties, units, tenants, leases, AI-assisted lease intake, renewals, critical dates, insurance certificates |
| **Money** | Monthly billing, payments, AR aging, collections (promises and disputes), tenant statements |
| **Recoveries** | Operating expenses, budgets, annual CAM reconciliation and true-up |
| **Books** | Native general ledger per LLC (accrual or cash basis), balance forwards from QuickBooks, QuickBooks Desktop IIF export |
| **Reports** | Rent roll, financial statements, cash activity, 12-month income statement |
| **Tenant portal** | `/portal`: lease, charges, payments, documents, insurance-certificate upload. ACH payment and autopay are built but not launched |

One Vite/React build serves both front ends. Cloudflare Pages has no native cron, so scheduled work runs as authenticated HTTP endpoints called from outside.

## Architecture

```mermaid
flowchart TB
    admin(["Admin"])
    tenant(["Tenant"])
    sched(["Cron callers"])

    subgraph spa["Browser: one Vite build"]
        console["Admin console<br/>src/pages"]
        portal["Tenant portal<br/>src/portal"]
    end

    api["Hono API<br/>Pages Functions"]

    subgraph supa["Supabase"]
        auth["Auth<br/>sessions and MFA"]
        db[("Postgres")]
        files[("Storage<br/>PDFs")]
    end

    stripe["Stripe<br/>ACH payments"]
    claude["Anthropic API<br/>lease extraction"]
    qb["QuickBooks Desktop"]

    admin --> console
    tenant --> portal
    console -->|"admin JWT"| api
    portal -->|"tenant JWT"| api
    sched -->|"CRON_SECRET"| api
    portal -->|"certificate upload"| files
    portal -->|"payment details"| stripe
    api -->|"verify JWT"| auth
    api --> db
    api -->|"lease PDFs"| files
    api <-->|"debits, webhooks"| stripe
    api -->|"extracted text"| claude
    api -->|"IIF file"| qb

    classDef actor fill:#6e40c9,stroke:#8957e5,color:#ffffff
    classDef code fill:#1f5fa8,stroke:#388bfd,color:#ffffff
    classDef store fill:#1a7f64,stroke:#2ea98a,color:#ffffff
    classDef ext fill:#57606a,stroke:#8b949e,color:#ffffff
    class admin,tenant,sched actor
    class console,portal,api code
    class db,files store
    class auth,stripe,claude,qb ext
    style spa fill:transparent,stroke:#8b949e,stroke-dasharray:4 3
    style supa fill:transparent,stroke:#8b949e,stroke-dasharray:4 3
```
<!-- diagram-verified: 2026-12-22 -->

**Colour key:** purple person or trigger · blue code · green data · grey external service · amber check · red blocked.

The browser talks to Supabase directly only to sign in and manage MFA, and the portal sends payment details straight to Stripe. Everything else goes through the API. The Pages Functions entry in [`functions/api/`](functions/api/) hands every `/api/*` request to the app assembled in [`server/index.ts`](server/index.ts). The IIF file is downloaded by an admin and imported into QuickBooks by hand.

## How it works

### Requests and auth

```mermaid
flowchart TB
    req(["/api/* request"]) --> root{"Webhook?"}
    root -->|"yes"| sig{"Signature"}
    root -->|"no"| cors["CORS allowlist"]
    cors --> kind{"Route"}

    kind -->|"cron"| cron{"CRON_SECRET"}
    kind -->|"portal, stripe"| ten{"Tenant JWT,<br/>MFA for money"}
    kind -->|"admin"| adm{"Admin JWT,<br/>allowlist, MFA"}

    sig --> hook["Event handler"]
    cron --> jobs["Cron routes"]
    ten --> troutes["Tenant routes"]
    adm --> aroutes["Admin routes"]

    hook --> db[("Postgres")]
    jobs --> db
    troutes --> db
    aroutes --> db

    classDef actor fill:#6e40c9,stroke:#8957e5,color:#ffffff
    classDef code fill:#1f5fa8,stroke:#388bfd,color:#ffffff
    classDef store fill:#1a7f64,stroke:#2ea98a,color:#ffffff
    classDef gate fill:#9a5b00,stroke:#d29922,color:#ffffff
    class req actor
    class cors,hook,jobs,troutes,aroutes code
    class db store
    class root,sig,kind,cron,ten,adm gate
```
<!-- diagram-verified: 2026-12-22 -->

A request that fails a credential check is refused. `/api/health`, not drawn, is public. The Stripe webhook is mounted before CORS so the raw body survives signature verification. Every other root passes `adminAuthMiddleware` unless it is listed in `ADMIN_EXEMPT` ([`server/index.ts`](server/index.ts)), which holds only roots that are public or authenticate themselves:

| Root | Gate | Rate limit |
|---|---|---|
| `/api/webhooks` | Stripe signature; each event recorded once in `stripe_webhook_events` | none |
| `/api/cron` | `cronAuthMiddleware`: `Bearer CRON_SECRET` | 10 calls/hour per path |
| `/api/portal`, `/api/stripe` | `tenantAuthMiddleware`: tenant JWT. Setup intent, payment intent and autopay changes also need MFA (AAL2) | payment intents: 5/minute |
| `/api/health` | public | none |
| everything else, including `/api/admin` | `adminAuthMiddleware`: valid JWT, `ADMIN_EMAILS` allowlist, confirmed email, not a tenant account, MFA | mutations: 120/minute; lease intake: 10/day |

<details>
<summary><strong>API route map</strong></summary>

| Mount | File | Notes |
|---|---|---|
| `/api/properties`, `/api/units`, `/api/tenants` | `properties.ts`, `units.ts`, `tenants.ts` | Records; tenants also has `/:id/correspondence` and `/:id/portal-preview` |
| `/api/leases` | `leases.ts` | Records, `/:id/amendments`, `/:id/notices` |
| `/api/charges`, `/api/payments` | `charges.ts`, `payments.ts` | Ledger posting. `POST /api/charges/void/preview` and `/void` take charges off a tenant's account (0058): final, dated now, all or nothing, kept in the list. `DELETE /api/charges/:id` hard-deletes a manual charge; auto-generated charges, voided charges and CAM true-ups tied to a billed reconciliation are refused |
| `/api/cam` | `cam.ts` | `/pool`, `/recoverable-expenses`, `/calculate`, `/:id/prior-estimates`, `/:id/approve` |
| `/api/expenses`, `/api/budgets` | `expenses.ts`, `budgets.ts` | Operating expenses and budgets |
| `/api/renewals`, `/api/insurance` | `renewals.ts`, `insurance.ts` | Renewal pipeline, certificate tracking |
| `/api/collections` | `collections.ts` | Payment promises and disputes |
| `/api/reports` | `reports.ts` | `ar-aging`, `cash-activity`, `financials`, `income-statement-12mo`, `rent-roll`, `critical-dates`, `billing-gaps` (charges the leases call for that were never posted; read-only), `actuals` |
| `/api/statements` | `statements.ts` | Per-lease statement, batch, Outlook draft packet |
| `/api/gl` | `gl.ts` | LLCs, chart of accounts (incl. QuickBooks IIF import), opening balances, AR posting (account roles, tie-out, preview and post), journal and reversal, trial balance, period lock |
| `/api/balance-forwards` | `balance-forwards.ts` | Per-LLC balance forward from the QuickBooks A/R Aging Summary (preview, then apply with plan hash), list, void |
| `/api/exports` | `exports.ts` | `GET /qb-iif`: QuickBooks Desktop IIF export |
| `/api/intake` | `intake.ts` | `POST /lease`, `/lease/recheck`, `/lease/approve` (see [Lease intake](#lease-intake)) |
| `/api/search` | `search.ts` | Global search |
| `/api/data-health` | `data-health.ts` | Incomplete or contradictory records and where to fix each; read-only |
| `/api/history` | `history.ts` | Who changed which property, unit, tenant, lease or team role, with the values before and after; read-only |
| `/api/team` | `team.ts` | Each admin's role; owners only once there is an owner |
| `/api/cron` | `cron.ts` | `monthly-billing`, `critical-dates-alerts` (+ `/ack`), `delinquency-check`, `maintenance-schedules` |
| `/api/stripe`, `/api/webhooks` | `stripe.ts`, `webhook.ts` | Tenant customer, setup intent, payment intent; `POST /webhooks/stripe` |
| `/api/portal`, `/api/portal/insurance` | `portal.ts`, `portal-insurance.ts` | `/me`, `/charges`, `/payments`, `/lease`, `/aging`, `/documents`, `PATCH /autopay`; certificate file (`/insurance/file`, 10 MB, PDF/JPG/PNG) and details |
| `/api/admin` | `portal-auth.ts` | Tenant portal invite and revoke access |

</details>

### Monthly billing and payments

```mermaid
flowchart TB
    laptop(["Primary task<br/>days 1-3"]) --> bill
    backup(["GitHub backup<br/>1st and 2nd, 17:40 UTC"]) --> bill
    bill["monthly-billing<br/>cron endpoint"] --> build["Build charges<br/>from schedules"]
    build --> charges[("charges")]
    charges --> ok{"Autopay on,<br/>amount normal?"}
    ok -->|"no"| manual["Stays open<br/>for collection"]
    ok -->|"yes"| reserve["Reserve a<br/>payment row"]
    pay(["Tenant: Pay Now"]) --> reserve
    reserve --> payments[("payments")]
    reserve --> stripe["Stripe<br/>ACH debit"]
    stripe -->|"signed webhook"| hook["Update payment<br/>status"]
    hook --> payments
    charges --> ar[("ar_ledger<br/>balance view")]
    payments --> ar

    classDef actor fill:#6e40c9,stroke:#8957e5,color:#ffffff
    classDef code fill:#1f5fa8,stroke:#388bfd,color:#ffffff
    classDef store fill:#1a7f64,stroke:#2ea98a,color:#ffffff
    classDef ext fill:#57606a,stroke:#8b949e,color:#ffffff
    classDef gate fill:#9a5b00,stroke:#d29922,color:#ffffff
    class laptop,backup,pay actor
    class bill,build,manual,reserve,hook code
    class charges,payments,ar store
    class stripe ext
    class ok gate
```
<!-- diagram-verified: 2026-12-22 -->

The endpoint first activates pending leases that have started, then bills each lease in term from its rent schedule, recurring charges and concessions; a lease without schedule rows bills its flat rent and CAM estimate. A lease is **not billed** if it is past its end date, has invalid dates or an unusable schedule, or is pending and cannot be activated (for example, it overlaps another lease on the unit). Those are returned in `leaseExceptions` for a person to resolve. Every charge has an idempotency key, so the primary and backup triggers can both fire without double-billing. Autopay collects only the period's recurring charges. It is held when the amount moves more than 15% from last month and the lease's own schedule does not explain it, or when there is no earlier month to compare. The payment row is reserved before Stripe is called. An ACH payment reduces the balance only once it has `succeeded`; a check or wire counts when it is recorded.

Tenant ACH payments and autopay are built but not launched: tenants cannot yet enroll in autopay from the portal.

**A tenant's own payment is one payment.** The portal keeps each try in the browser (`src/portal/lib/pay-memory.ts`) before it is sent, and drops it only when the server says how it ended, so a retry after a reload or a lost answer carries the same `client_request_id`. While a payment on the lease is on its way, the server answers a new one with 409 `second_payment`, and the tenant has to say yes (`confirm_second`). `tests/portal/portal-pay-once.test.ts` runs the whole path.

Status transitions: [payment status](docs/diagrams.md#payment-status). Triggers and schedules: [Scheduled jobs](#scheduled-jobs).

### Lease intake

```mermaid
flowchart TB
    up(["Admin uploads<br/>a lease PDF"]) --> terms{"Confidential<br/>term?"}
    terms -->|"yes"| blocked["Blocked:<br/>nothing sent"]
    terms -->|"no"| text{"Text on<br/>every page?"}
    text -->|"no"| blocked
    text -->|"yes"| claude["Claude Opus 5.6<br/>text only"]
    claude --> check["Check quotes,<br/>scan again"]
    check --> review(["Admin reviews<br/>and confirms"])
    review -->|"edits"| recheck["Recheck<br/>quotes"]
    recheck --> review
    review -->|"approve"| gate{"Confirmed<br/>and billable?"}
    gate -->|"no"| review
    gate -->|"yes"| pdf[("Store the<br/>lease PDF")]
    pdf --> save["Save in one<br/>transaction"]
    save --> rows[("Lease and<br/>schedules")]

    classDef actor fill:#6e40c9,stroke:#8957e5,color:#ffffff
    classDef code fill:#1f5fa8,stroke:#388bfd,color:#ffffff
    classDef store fill:#1a7f64,stroke:#2ea98a,color:#ffffff
    classDef ext fill:#57606a,stroke:#8b949e,color:#ffffff
    classDef gate fill:#9a5b00,stroke:#d29922,color:#ffffff
    classDef stop fill:#b62324,stroke:#f85149,color:#ffffff
    class up,review actor
    class check,recheck,save code
    class pdf,rows store
    class claude ext
    class terms,text,gate gate
    class blocked stop
```
<!-- diagram-verified: 2026-12-22 -->

The default **Full abstract** mode extracts the whole lease with a page and quote behind each billing value; a person must confirm every one before approval. Edits are rechecked against the PDF without another model call. Approval re-validates the abstract against the PDF, stores the PDF, then writes the lease, its billing schedules and critical dates in one database transaction (`approve_lease_abstract`). **Quick extract** only pre-fills the lease form. The default model is set in [`server/lib/models.ts`](server/lib/models.ts), and `INTAKE_MODEL` accepts only the ids allowlisted in [`server/routes/intake.ts`](server/routes/intake.ts). Uploads are limited to 10 MB PDFs.

### Loading company data

**Load company data** (Portfolio menu) takes CSV files, or one zip of them, that list the company's own records: companies, properties, units, tenants, leases, rent steps, options, amendments, vendors, loans, insurance, property tax, and where papers disagree. The columns are in [`server/lib/company-data/files.ts`](server/lib/company-data/files.ts).

- Existing records are matched first. Each row shows as new, same, different (old value beside new), or not matched, and only a person can settle a close match or two papers that disagree. The app's value stays unless someone accepts the file's.
- Each lease shows what its next bill goes from and to, worked out by the billing engine from the result. Changes start on the first of next month; no earlier month is billed.
- A month-to-month lease keeps billing until someone enters an end date, and is never listed as expiring (`server/lib/open-end.ts`). It is taken as one only when the papers or a person say so; a tenant who merely stayed past the end is not billed until terms are set.
- Where papers disagree and someone has weighed it (`why_used` in `conflicts.csv`), the figure loads. If only the owner can say, it loads marked unconfirmed and stays marked on the record until confirmed.
- `apply_company_load()` (`0056`) writes everything or nothing, to a fixed list of tables and columns. It cannot write a charge, a payment, a ledger entry or a lease's status, and it deletes nothing. The same files a second time change nothing.
- Loans, the owner's insurance and property tax sit on each property's page. They are records with reminders and post nothing.
- To try real files privately first: `npx tsx scripts/company-data/load.ts --files <folder> --db <new folder>` runs the same code on a database in a folder. It refuses any address, and any folder inside this repository.

### Data health

**Data health** (Portfolio menu) checks properties, units, tenants, leases, loans and vendors for missing details and records that contradict each other, says why each matters and where to fix it. The expense-recovery checks run the true-up's own rules (`server/lib/cam.ts`) without expenses, so they do not cover the guards that need the year's figures. The rules are in [`server/lib/data-health.ts`](server/lib/data-health.ts). The page changes nothing, and nothing reads its answer. Properties marked sold are left out. Unbilled months are on Today, not here.

### CAM and the ledger

- **CAM true-up.** The server computes each lease's share of the year's recoverable expenses and subtracts the CAM estimates billed. Before a true-up can be approved, an admin must enter any estimates or escrows billed outside the app and confirm that no "other" charge (or utility charge, when the lease shares utilities) already covered the same expenses. Approval recomputes everything, then posts in one transaction. [Diagram](docs/diagrams.md#cam-true-up).
- **General ledger.** Each LLC gets a chart of accounts, an opening balance and an AR tie-out that must match to the cent before tenant activity can post. Entries are balanced and immutable, and locked months stay locked. [Diagram](docs/diagrams.md#general-ledger).
- **Returned checks.** A check, wire or other manual payment the bank sends back is marked once, on Payments or from the bank line, with the bank's date, a reason and an optional fee (`0053_returned_payments.sql`). It counts as paid until that date, so earlier months keep their figures; the payment and its return both post. When a cash-basis company had already refunded the deposit that check paid, the person chooses the account that shows what the tenant owes back.

## Tech stack

| Layer | Technology |
|---|---|
| Front end | React 19, React Router 8, TanStack Query 5 and Table, Tailwind CSS 4, shadcn/ui on Radix primitives, Recharts, cmdk, sonner |
| Build | Vite 6, TypeScript 5 (`tsc --noEmit` before every build) |
| API | Hono 4 on Cloudflare Pages Functions (`hono/cloudflare-pages`), Zod validation |
| Data | Supabase Postgres (service-role client server-side), Supabase Auth (admin and tenant sessions, TOTP MFA), Supabase Storage |
| Payments | Stripe ACH (`us_bank_account`) via `stripe` and Stripe Elements |
| AI | Anthropic Messages API for lease extraction (default model in [`server/lib/models.ts`](server/lib/models.ts)); PDF text via `unpdf` |
| Accounting | QuickBooks Desktop IIF export and chart-of-accounts import |
| Tests | Vitest 4, pg-mem and PGlite (migration tests), real Postgres 17 for the GL SQL suite |
| CI/CD | GitHub Actions, Wrangler 4, Supabase CLI (pinned) |

## Repository layout

```text
.
├── functions/api/[[route]].ts   Pages Functions entry: hands every /api/* request to the Hono app
├── server/
│   ├── index.ts                 App assembly: middleware order, CORS allowlist, ADMIN_EXEMPT, route mounts
│   ├── routes/                  One Hono router per resource
│   ├── middleware/              admin-auth, tenant-auth, aal-guard (MFA), cron auth, error handler
│   ├── lib/                     Business logic: billing, rent schedule, CAM, AR aging, GL, statements,
│   │                            IIF export/import, lease extraction, confidentiality guard, Stripe, rate limit
│   └── db/client.ts             Supabase service-role client (server-only)
├── src/
│   ├── router.tsx               Admin route table (lazy-loaded pages behind AdminAuthGuard + AppShell)
│   ├── pages/                   Admin pages, one folder per area (today, portfolio, leases, money, books, …)
│   ├── portal/                  Tenant portal: PortalApp (session + MFA guard), PortalRouter, pages, lib
│   ├── components/              App shell, data table, charts, forms, shadcn ui/ primitives
│   └── lib/                     Admin Supabase client, API wrapper, formatting, validation
├── supabase/
│   ├── migrations/              Numbered SQL migrations: the schema source of truth (read its README)
│   ├── tests/                   GL SQL suites (posting, tie-out, balance forwards, permissions) on real Postgres
│   └── config.toml              Supabase CLI local config
├── tests/                       Vitest suites: components, config, db, evals, lib, middleware, pages,
│                                portal, routes, scripts, unit (+ fixtures/, setup.ts)
├── contracts/                   Copy of the shared ORA cross-repo contract, its schema and hash stamp
├── scripts/                     CI gates, cron triggers, backfills, import, pre-push confidentiality scan
├── evals/lease-intake-model-eval/  Opt-in model accuracy eval for lease intake (real API cost)
├── docs/                        Diagrams, design system and dated implementation plans
├── public/_headers              Cloudflare Pages security headers
├── .github/workflows/           ci, db-migrate, migration-numbers, delinquency-backup, monthly-billing-backup,
│                                maintenance-schedules, branch-cleanup
└── wrangler.toml                Pages project config (build output ./dist)
```

## Getting started

### Prerequisites

- Node.js 22 (the version CI uses) and npm
- A Supabase project (or the Supabase CLI for a local stack)
- Python 3 for the pre-push confidentiality hook
- Optional: `psql` and an empty Postgres 16+ database for `npm run verify:gl-sql`

### Install

```bash
npm install
python scripts/install_prepush_hook.py   # once per clone: installs the pre-push confidentiality gate
cp .env.example .env                      # fill in values locally; never commit them
```

### Environment variables

Names only. `scripts/check-deploy-env.mjs` is the authoritative classification, and `tests/scripts/check-deploy-env.test.ts` fails if the code reads a variable that is not classified there. A missing **required** variable fails the deploy; a missing **deferred** one only warns, until its feature launches.

| Variable | Where | Class | Purpose |
|---|---|---|---|
| `VITE_SUPABASE_URL` | build | required | Supabase URL inlined into the SPA |
| `VITE_SUPABASE_ANON_KEY` | build | required | Supabase anon key for browser auth |
| `VITE_STRIPE_PUBLISHABLE_KEY` | build | deferred | Stripe Elements for portal Pay Now |
| `SUPABASE_URL` | runtime | required | API database connection |
| `SUPABASE_SERVICE_ROLE_KEY` | runtime | required | Service-role key (server only; bypasses RLS) |
| `CRON_SECRET` | runtime | required | Bearer token for `/api/cron/*` |
| `ADMIN_EMAILS` | runtime | required | Comma-separated exact-match admin allowlist; admin routes return 503 when unset |
| `ADMIN_MFA_REQUIRED` | runtime | optional | `true` requires a TOTP (aal2) step of every admin. Set it once every `ADMIN_EMAILS` admin has enrolled |
| `ADMIN_ROLES_ENFORCED` | runtime | optional | `true` limits each admin to what their role allows. Give everyone a role on the Team page first: with it on, someone with no role can do nothing |
| `CONFIDENTIAL_TERMS` | runtime | required | Lease-intake denylist; intake returns 503 when unset |
| `ANTHROPIC_API_KEY` | runtime | required | Lease extraction |
| `STRIPE_SECRET_KEY` | runtime | deferred | Stripe API (tenant payments, autopay) |
| `STRIPE_WEBHOOK_SECRET` | runtime | deferred | Webhook signature verification |
| `CRIT_ALERT_RECIPIENTS` | runtime | required | Critical-date alert dedup recipient(s); must match the address on existing `sent_notifications` rows. Both alert endpoints return 503 when unset |
| `GL_PERIOD_LOCK_EMAILS` | runtime | required | Who may lock a GL period (comma-separated, exact match); unset means nobody (fails closed) and the deploy gate fails |
| `LATE_FEES_ENABLED` | runtime | optional | Automatic late fees post only when exactly `true`; unset means off. Leave off until every lease's app balance matches QuickBooks (balance-forward credits), or the first recorded payment triggers fees on lifetime charges |
| `SUBREQUEST_LIMIT` | runtime | optional | Outgoing calls one request may make; unset means 50, Cloudflare's Free plan. Set `10000` once the account is on Workers Paid, or autopay stays at a few debits per call |
| `INTAKE_MODEL` | runtime | optional | Intake model override; allowlisted values only, else the default |
| `RATE_LIMIT_KV` | binding | optional | KV namespace for durable rate limits |

> [!NOTE]
> `.env.example` does not list `ADMIN_EMAILS` or `CRIT_ALERT_RECIPIENTS`; add them locally. Without the first, admin routes return 503; without the second, the alert endpoints do. For `wrangler pages dev`, runtime variables go in `.dev.vars` (git-ignored).

### Run locally

```bash
npm run dev        # Vite dev server on :5173 (SPA only; there is no /api proxy)
```

`npm run dev` does not run the API. To exercise the SPA and the Pages Functions together, build and serve with Wrangler (not a package script):

```bash
npm run build
npx wrangler pages dev ./dist
```

## Commands

| Script | Command | Purpose |
|---|---|---|
| `dev` | `vite` | Dev server |
| `build` | `tsc --noEmit && vite build` | Typecheck, then production build to `dist/` |
| `preview` | `vite preview` | Serve the built SPA |
| `test` | `vitest run` | Full Vitest suite, once |
| `test:watch` | `vitest` | Watch mode |
| `typecheck` | `tsc --noEmit` | Type check only |
| `lint` | `eslint . --max-warnings 0` | ESLint flat config (`eslint.config.js`, palette rules in `eslint.palette.js`) |
| `check:refute` | `tsx scripts/check-refute-required.ts` | REFUTE-trailer gate for financial-decision files (warns locally; CI runs `--strict`) |
| `check:migrations` | `node scripts/check-migration-numbers.mjs` | Migration naming and number-collision gate |
| `check:shared-contract` | `node scripts/check-shared-contract.mjs` | Validates the shared contract copy in `contracts/` against its schema and hash stamp |
| `eval:lease-intake-model` | `tsx evals/lease-intake-model-eval/run-eval.ts` | Intake model eval; needs a real `ANTHROPIC_API_KEY` and incurs API cost |
| `verify:gl-sql` | `bash scripts/verify-gl-sql.sh` | GL money rules on real Postgres; needs `GL_TEST_DATABASE_URL` pointing at an **empty, throwaway** database |

## Testing and CI

- **Unit and integration:** `npm test` runs the Vitest files under `tests/`. The run pins `TZ=America/New_York` so date math crosses real DST days. Locally it uses the `vmThreads` pool; under `CI` it uses `forks`.
- **Migrations:** pg-mem and PGlite tests in `tests/db/` replay the SQL migrations.
- **General ledger:** `supabase/tests/*.test.sql` run against a real Postgres 17 service container, because pg-mem cannot execute the plpgsql triggers that enforce balance, immutability, period locks, the opening-balance and AR tie-out gates, and AR posting verification.

[`ci.yml`](.github/workflows/ci.yml) runs on every pull request and push to `main` (Node 22, one job; a new push cancels a superseded PR run, while on `main` one run can wait behind another and a newer push replaces the waiting one). Any failed step stops the run, so nothing ships; a failed run on `main` opens or updates a "Production deploy failed" issue. The deploy flow is drawn under [Deployment](#deployment).

| Step, in order | Runs on |
|---|---|
| `npm ci`, pre-push gate tests, shared-contract check, typecheck, lint, `npm test` | all |
| GL SQL suite on Postgres 17, backup-trigger self-test | all |
| Build-time variables (`check-deploy-env.mjs build`) | strict on `main`, warn-only on PRs |
| Pages variables preview (warn-only) | PRs |
| `npm run build` | all |
| REFUTE gate (`check:refute --strict`) | all: the PR diff, or each commit on `main` since the last successful run |
| Migration-number gate | all (against the base branch on PRs) |
| Tip-of-main check | push to `main` |
| Migrations applied, auth settings (`check-auth-posture.mjs`), Pages variables, `wrangler pages deploy` | push to `main`, only if the commit is still the tip |

[`migration-numbers.yml`](.github/workflows/migration-numbers.yml) repeats the migration-number check on every non-`main` branch push, because GitHub creates no `pull_request` run for a PR that conflicts with `main`.

[`branch-cleanup.yml`](.github/workflows/branch-cleanup.yml) deletes stale branches every Monday at 15:00 UTC with the repository token: a branch goes only when its tip is the head commit of a merged PR, or of a PR closed unmerged more than 14 days ago (rules and tests: `scripts/branch-cleanup.mjs`, `tests/unit/branch-cleanup.test.ts`). A manual run defaults to a dry run.

## Deployment

```mermaid
flowchart TB
    push(["PR or push<br/>to main"]) --> test["Lint, types,<br/>tests, build"]
    test --> review{"Money review,<br/>numbering OK?"}
    review -->|"no"| fail["Run fails,<br/>nothing deployed"]
    review -->|"yes"| tip{"Push, still<br/>tip of main?"}
    tip -->|"no"| done["Checks only,<br/>no deploy"]
    tip -->|"yes"| mig{"Migrations<br/>applied?"}
    mig -->|"no"| fail
    mig -->|"yes"| cfg{"Auth and<br/>variables OK?"}
    cfg -->|"no"| fail
    cfg -->|"yes"| deploy["wrangler<br/>pages deploy"]
    deploy --> prod["Cloudflare Pages<br/>production"]
    manual(["DB Migrate:<br/>run by hand"]) --> db[("Production<br/>Postgres")]
    db -.->|"read by"| mig

    classDef actor fill:#6e40c9,stroke:#8957e5,color:#ffffff
    classDef code fill:#1f5fa8,stroke:#388bfd,color:#ffffff
    classDef store fill:#1a7f64,stroke:#2ea98a,color:#ffffff
    classDef ext fill:#57606a,stroke:#8b949e,color:#ffffff
    classDef gate fill:#9a5b00,stroke:#d29922,color:#ffffff
    class push,manual actor
    class test,deploy,done code
    class db store
    class prod ext
    classDef stop fill:#b62324,stroke:#f85149,color:#ffffff
    class review,tip,mig,cfg gate
    class fail stop
```
<!-- diagram-verified: 2026-12-22 -->

Production deploys only from CI on a push to `main`: `npx wrangler pages deploy ./dist --project-name ora-pm`. The run fails closed, before deploying, if:

- a local migration is not yet applied to production (`scripts/check-migrations-applied.mjs`);
- production Supabase Auth has a sign-in setting the admin gate does not allow, such as email autoconfirm or an unapproved identity provider, or its settings cannot be read (`scripts/check-auth-posture.mjs`);
- a required runtime variable is missing from Pages production (`scripts/check-deploy-env.mjs pages`).

Configuration:

- Build-time `VITE_*` values come from GitHub Actions secrets.
- Runtime secrets are set on the Pages project: `wrangler pages secret put <NAME>`.
- Other repo secrets used by workflows: `CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_API_TOKEN`, `SUPABASE_ACCESS_TOKEN`, `SUPABASE_DB_PASSWORD`, `ORA_PM_CRON_SECRET`.

> [!IMPORTANT]
> Apply a migration **before** the app code that depends on it deploys. If you merge first, the deploy **fails**; it does not wait. Run **DB Migrate** with `dry_run` unchecked (the default only previews), then re-run the failed CI run. It deploys only if that commit is still the tip of `main`.

### Custom domains

`https://pm.oxfordra.net` (admin console) and `https://tenant.oxfordra.net` (tenant portal, `/portal`) serve the same build at every path. Three settings must agree, and changing any of them needs the owner's explicit go-ahead:

- **DNS:** the `oxfordra.net` zone is on Netlify DNS (shared with the public website). `CNAME` records `pm` and `tenant` point to `ora-pm.pages.dev`.
- **Cloudflare Pages:** both hostnames are attached as custom domains on the `ora-pm` project, which issues the TLS certificates. A CNAME without the attachment returns a Cloudflare error, not the app.
- **Supabase Auth** (URL Configuration): Site URL `https://pm.oxfordra.net`; redirect URLs for both hosts, `ora-pm.pages.dev` and `http://localhost:5173`. Magic links redirect to `window.location.origin`, so a host missing from the list falls back to the Site URL.

The API CORS allowlist in `server/index.ts` names both hosts and `ora-pm.pages.dev`, which stays live; sessions are per origin. Rollback: remove the two DNS records and Pages custom domains, and set the Site URL back to `https://ora-pm.pages.dev`.

## Database and migrations

`supabase/migrations/` is the schema source of truth. Read [`supabase/migrations/README.md`](supabase/migrations/README.md) before changing a migration or relying on an RLS policy.

- Migrations reach production through the manual **DB Migrate** workflow ([`db-migrate.yml`](.github/workflows/db-migrate.yml)): `workflow_dispatch` only, runs only from `main`, and `dry_run` defaults to true. The Supabase CLI is pinned to the same version in `ci.yml` and `db-migrate.yml`; bump both together.
- A Dashboard-paste fallback is scripted in `scripts/prepare-migration-for-dashboard.mjs`.
- `scripts/verify-rls.sql` is a manual, read-only check that the expected RLS policies exist on the live database.
- Migration files are named `NNNN_lower_snake.sql`; numbers must be unique and a new one must sort above everything on `main`.

## Scheduled jobs

| Endpoint | Behavior | GitHub Actions job |
|---|---|---|
| `POST /api/cron/monthly-billing` | Idempotent charge generation plus Stripe ACH autopay, at most 8 debits per call and fewer when the call has used most of its outgoing-call limit (`SUBREQUEST_LIMIT`). Returns `posted`, `skipped`, `chargeErrors`, `autopayErrors`, `remaining`; callers repeat until `remaining` is 0, for at most 8 calls, and fail if it stops falling | [`monthly-billing-backup.yml`](.github/workflows/monthly-billing-backup.yml), 17:40 UTC on the 1st and 2nd. A scheduled run fails, and opens an issue, if it had to bill most of the month itself or billing has errors |
| `POST /api/cron/delinquency-check` | Returns a delinquency digest. Posts one late fee per lease per month after a 30-day grace, only when `LATE_FEES_ENABLED` is `true` and a counted payment is dated in the last 45 days. When a payment is returned (a check, wire or other manual payment, or an online payment that had cleared and was returned or disputed), the amount it put back gets the same 30 days again, once, from the return date; money received since the return pays that amount first, and rent whose payment bounces again keeps its first return date, whatever is handed in for it. Anything else overdue still draws the fee ([`return-grace.ts`](server/lib/return-grace.ts)) | [`delinquency-backup.yml`](.github/workflows/delinquency-backup.yml), daily 16:10 UTC |
| `POST /api/cron/critical-dates-alerts` | 180-day-horizon digest plus an `ack_token`; read-only. Option and termination notices appear from 180 days ahead, other dates from 90. The caller POSTs the token to `/critical-dates-alerts/ack` only after a confirmed send, which records the dedup rows in `sent_notifications`, so a failed send repeats instead of being lost | none by design: the backup job has no send path, so it must neither call nor ack |
| `POST /api/cron/maintenance-schedules` | Creates the work orders that recurring maintenance has made due, one per due date ever, so a repeated call creates 0 and a missed day is caught up. Contacts no tenant or vendor. Returns `created` | [`maintenance-schedules.yml`](.github/workflows/maintenance-schedules.yml), daily 12:25 UTC; the only scheduled caller. Fails, naming the cause, until the app that has the endpoint is deployed and migration 0048 is applied |

The Worker sends no email; digest endpoints return an `email` field for the caller to deliver. The primary triggers are scheduled tasks on the ORA laptop, outside this repo: monthly billing on days 1–3 of the month (`scripts/trigger-billing.ps1`, which exits 0 only if every reply was readable, no charge or debit failed and `remaining` reached 0; it does not mean every lease was billed, so read the lease exceptions and held autopay it prints), and the alerts plus delinquency check weekly on Mondays (`ping-crons.ps1`, which also delivers the digests). The backups POST to the same endpoints and are safe to double-fire. Recurring maintenance has no laptop task: its GitHub job is the primary trigger, and staff can also run it from the Work orders page.

> [!WARNING]
> If every database-backed route fails at once, check the project status in the Supabase dashboard first.
>
> To catch up a missed month, run `monthly-billing-backup.yml` manually **with explicit `year` and `month` inputs**: a plain re-run bills the current month, or nothing after the 3rd. The endpoint bills only the current or previous America/New_York month by default; for an older month (up to 12 back) also set the `allow_backfill` input to `1`. A future month is always refused.

### Billing timer on Cloudflare

[`workers/billing-timer`](workers/billing-timer/index.ts) is a separate Worker that starts daily at 13:10 UTC, to replace the laptop's billing task. It has no public address, and nothing deploys it on a merge: run [`billing-timer.yml`](.github/workflows/billing-timer.yml) by hand and pick a mode.

- **practice** (the default): asks the app for a dry run every day, which writes nothing, and logs how many leases would bill.
- **live**: posts real charges on days 1–3 and does nothing on other days. It can run in the same month as the laptop and the GitHub backup, because each charge posts once.

To move billing over:

1. Once: register a `workers.dev` address in the Cloudflare dashboard (Workers & Pages) and give `CLOUDFLARE_API_TOKEN` the **Workers Scripts: Edit** permission.
2. Deploy in **practice** and read the Worker's log the next day.
3. Deploy in **live**, and leave the laptop task on for the next billing.
4. When the log shows that billing ran clean, turn off the laptop's billing task. The weekly alerts task stays on the laptop.

To stop it, deploy in **practice** again. The run list of `billing-timer.yml` shows the mode it is in. A failed run can still have changed the mode, so run it again until it succeeds.

Cloudflare sends no message when a run fails. The only notice is the GitHub issue the backup opens on the 1st or 2nd, which can come most of a day late. If the timer posts the charges but fails during the autopay debits, and the backup finishes them, no issue opens. While the laptop task still runs, it bills before the backup and hides a dead timer, so step 4 has to be read from the log. GitHub turns off scheduled jobs in a public repository that has had no activity for 60 days.

### Rotating CRON_SECRET

<details>
<summary>Where the secret lives and how to change it</summary>

`cronAuthMiddleware` (`server/middleware/auth.ts`) compares the `Authorization` header against exactly one value, `Bearer ${CRON_SECRET}`. A caller still holding the old value gets `401` from the moment the server flips until that caller is updated, so rotation is a coordinated cutover, not a rolling change.

The value lives in five places (four until the billing timer is deployed), and all must match:

| # | Where | Read by | How to set |
|---|---|---|---|
| 1 | Cloudflare Pages secret `CRON_SECRET` on the `ora-pm` project (production) | the API (`cronAuthMiddleware`); presence checked by `scripts/check-deploy-env.mjs pages` | `npx wrangler pages secret put CRON_SECRET --project-name ora-pm` |
| 2 | Environment variable `ORA_PM_CRON_SECRET` on the ORA laptop, for the account that runs the billing task | `scripts/trigger-billing.ps1` (default for `-Secret`) | set it at user scope; the scheduled task reads it at its next start |
| 3 | The secret store used by `ping-crons.ps1` (outside this repo) | `ping-crons.ps1` (weekly alerts and delinquency check) | replace the stored value; the script documents where it reads it |
| 4 | GitHub Actions repo secret `ORA_PM_CRON_SECRET` | [`monthly-billing-backup.yml`](.github/workflows/monthly-billing-backup.yml), [`delinquency-backup.yml`](.github/workflows/delinquency-backup.yml) and [`maintenance-schedules.yml`](.github/workflows/maintenance-schedules.yml) | GitHub → Settings → Secrets and variables → Actions, or `gh secret set ORA_PM_CRON_SECRET -R ZeOoba/ora-pm` |
| 5 | Secret `CRON_SECRET` on the Cloudflare Worker `ora-pm-billing-timer` | [`workers/billing-timer`](workers/billing-timer/index.ts) | after changing row 4, run `billing-timer.yml` with the mode its latest successful run shows. The form starts on practice, which would stop live billing |

Order:

1. **Pick a window with no scheduled caller.** Avoid days 1–3 of the month (billing, including the 17:40 UTC backup), Mondays (`ping-crons.ps1`), and 12:25 UTC (maintenance schedules), 13:10 UTC (billing timer) and 16:10 UTC (delinquency backup) daily.
2. **Generate the new value** (32+ random characters). Never commit it or paste it into an issue or PR.
3. **Stage the server value:** `wrangler pages secret put CRON_SECRET`. Cloudflare Pages applies a changed secret only to the **next deployment**; the running deployment keeps accepting the old value. Any production deploy from here on (including an unrelated merge to `main`) flips the server, so finish the remaining steps in the same sitting.
4. **Update the consumers** (rows 2–5). They now hold the new value while the server still expects the old one; no scheduled caller runs inside the window, so nothing fails.
5. **Flip the server** with a production redeploy of current `main`, by re-running the latest CI deploy. Do not deploy from a local build: it skips every gate above. This is a production deploy and needs the owner's go-ahead.
6. **Verify** with `POST /api/cron/critical-dates-alerts`, which is read-only (it never acks, so it records nothing). The new value must return anything other than `401`, and the old value must return `401`. Then run `delinquency-backup.yml` manually to confirm the GitHub secret.

If a scheduled call does fire in the gap, it fails loudly (`401`) and posts nothing. Re-run it after step 6: the delinquency check, monthly billing and maintenance schedules are idempotent.

</details>

## Security and operational notes

- **Tenant isolation is enforced in the API.** Every `/api/portal` and `/api/stripe` handler first resolves the caller's own tenant by `auth_user_id`, then scopes its queries to it. The API uses the service-role key, so RLS policies cover direct client access instead, which nothing uses today. Details: [`supabase/migrations/README.md`](supabase/migrations/README.md).
- **Admin access** requires a confirmed email on the `ADMIN_EMAILS` exact-match allowlist (not a domain suffix) that does not also resolve to a tenant record. The allowlist is the sole authority for who may sign in.
- **Admin roles** (`owner`, `manager`, `bookkeeper`, `viewer`) are handed out on the Team page (Control menu) and enforced when `ADMIN_ROLES_ENFORCED` is on. What each role may change is listed route by route in [`server/lib/admin-permissions.ts`](server/lib/admin-permissions.ts); a route that is not listed is for owners only, and a test fails until it is listed. A viewer reads everything except the team. To turn roles on: apply 0059, give every `ADMIN_EMAILS` person a role, then set the variable and redeploy. To undo, unset it. Limiting a role to some companies (`admin_users.entity_scope`) is not built, so such a row is refused.
- **Bill approval.** While roles are on, a bill or vendor credit above $5,000 needs an owner, and a manager cannot approve one they entered or changed. Owners may approve their own; the bill shows who entered, changed and approved it. The rule and the limit are in [`server/lib/bill-approval.ts`](server/lib/bill-approval.ts). Bills entered before 0060 do not say who changed them.
- **Two people editing one record.** Properties, units, tenants and leases have a `version` that goes up with every change (0060). The edit forms send back the one they opened with, and the API refuses the save (409, naming who got there first) if it has moved on. The unit status menu does not check: it saves the one value it shows.
- **Changing a lease.** **Change terms** on the lease page changes the rent, the CAM estimate, free rent or an earlier end date ([`server/lib/lease-change.ts`](server/lib/lease-change.ts), saved by `change_lease_terms()`, 0061 and 0062). Free rent waives base rent for the days entered; CAM and other monthly charges still bill, and the app does not check whether the tenant is in default. Before saving it runs the monthly billing code on the lease as it is and as it would be, and shows both amounts. It never changes a posted charge: months already billed at another amount are listed for a person to settle. A signed amendment goes on file and the tenant sees its date; a correction shows only in the change history. **Extend lease** moves the end later. **Edit details** holds what does not bill: deposit stated, TI allowance, notes, and marking a lease ended once its end date has passed. The start date, tenant and suite of a lease cannot be edited.
- **Change history.** The database records every change to a property, unit, tenant, lease, rent step, recurring charge, concession or team role, with the values before and after and who made it (0059, 0062). It cannot be edited or deleted, not even with the service-role key. A change with no signed-in admin (a scheduled job, the tenant portal, work in the database) shows as "System or tenant".
- **Admin MFA:** admins complete a TOTP step on every session. With `ADMIN_MFA_REQUIRED=true`, an admin who has not enrolled gets 403 `mfa_enrollment_required`.
- **Adding an admin:** create the Supabase Auth user; have them sign in at `/login` and enroll an authenticator; confirm the enrollment with them out of band; only then re-set the full `ADMIN_EMAILS` list with `wrangler pages secret put ADMIN_EMAILS` (it overwrites, it does not append).
- **Lost authenticator:** after confirming the request with the person out of band, remove the factor in the Supabase dashboard (Authentication → Users → MFA factors); they enroll a new one at next sign-in. The same applies to tenants, who enroll on the portal Account page. There are no backup codes.
- **Lease intake fails closed.** The filename and extracted page text (including annotations and form fields) are scanned against `CONFIDENTIAL_TERMS` before anything is sent, pages with no text layer are refused, only extracted text (never PDF bytes) goes to Anthropic, and the extracted fields are scanned again.
- **Money-moving code needs a REFUTE trailer.** A PR touching a path in `FINANCIAL_SOURCE_PATHS`, or a migration that references a financial table or `gl_` object (`scripts/check-refute-required.ts`), must carry a `Refute-Reviewed:` or `Refute-Skip:` commit trailer, or CI fails.
- **Public repository.** `scripts/prepush_confidential_scan.py` blocks a push that contains any active confidential term, or any string in the operator's machine-local `~/.ora-private/exposure-denylist.json`, and never prints the terms. Never commit real deal terms, tenant data or secrets; `.env`, `.dev.vars` and `.wrangler/` are git-ignored.
- **Security headers** are set in [`public/_headers`](public/_headers): `X-Frame-Options`, HSTS, `nosniff`, `Referrer-Policy`, `Permissions-Policy`, and a Content Security Policy.

## Contributing

1. Branch from `main` and open a pull request; `main` deploys to production on merge.
2. Run `npm run typecheck && npm run lint && npm test` before pushing. Lint allows zero warnings.
3. Use design tokens from [`docs/design-system.md`](docs/design-system.md) (live reference at `/styleguide`); arbitrary hex colors and raw Tailwind gray/blue/green/red utilities fail lint.
4. Schema changes go in a new numbered migration; never edit or renumber one that may already be applied.
5. Changes to financial-decision files need an adversarial review and a `Refute-Reviewed:` trailer.
6. Keep `scripts/check-deploy-env.mjs` in sync when the code reads a new environment variable.

## Further reading

| Document | Topic |
|---|---|
| [`supabase/migrations/README.md`](supabase/migrations/README.md) | RLS reality, migration process, Dashboard fallback |
| [`docs/diagrams.md`](docs/diagrams.md) | Payment status, portal payment, CAM true-up, general ledger, data model |
| [`docs/design-system.md`](docs/design-system.md) | Tokens, typography, component conventions |
| [`evals/lease-intake-model-eval/README.md`](evals/lease-intake-model-eval/README.md) | Intake model accuracy eval |
| [`docs/plans/`](docs/plans/) | Dated roadmap and implementation plans |
