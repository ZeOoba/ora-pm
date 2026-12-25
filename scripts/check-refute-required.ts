/// <reference types="node" />
// scripts/check-refute-required.ts — OI-255
//
// ora-pm is the only ORA repo that moves real money: Stripe ACH autopay debits, late-fee posting,
// tenant-initiated ACH PaymentIntents, and the webhook transitions that decide whether a payment
// counts. A change to one of those files must carry a `Refute-Reviewed:` (or, with justification,
// `Refute-Skip:`) commit trailer attesting that an adversarial REFUTE pass ran on it. This turns
// the Engineering-OS done-bar doctrine into a mechanical check so it cannot silently lapse.
//
// Ported from oxford-command-center/scripts/check-refute-required.ts (same mechanism); the path set
// is THIS repo's, verified file-by-file — see FINANCIAL_SOURCE_PATHS below.
//
// Default mode WARNS and exits 0 (local dev — never blocks WIP). `--strict` EXITS 1 on a violation
// (wired into CI for pull requests). A git/tooling gap (unresolvable base ref, shallow clone) warns
// and exits 0 in default mode, but FAILS CLOSED (exit 1) under `--strict` (M12, 2026-11-08): a CI
// misconfiguration must not silently pass every money PR.
//
// Usage: tsx scripts/check-refute-required.ts [--strict] [--base=<ref>]
//   base defaults to $REFUTE_BASE, else 'origin/main'.
//
// Exported functions are pure (no I/O — git, the SQL reader and the logger are injected) so they
// unit-test without the process.exit side effects; the bottom-of-file guard runs main() only when
// executed directly.
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'

// Enumerated, not a directory prefix: server/routes/ and server/lib/ are mostly CRUD and reporting
// plumbing (tenants, properties, units, reports, insurance). Each entry below was verified by
// reading the file. When a NEW file starts posting charges, inserting payments, or calling Stripe,
// add it here AND to tests/unit/check-refute-required.test.ts — the membership test pins the count
// so an omission is a visible diff, not a silent gap, and its import-closure test fails when a
// gated file imports a server/lib module that is neither gated nor classified non-financial.
export const FINANCIAL_SOURCE_PATHS: ReadonlySet<string> = new Set([
  // Monthly billing cron: bulk charges upsert, autopay PaymentIntent creation + payments insert,
  // delinquency sweep + $50 late_fee inserts. The autopay debit path is the largest blast radius
  // in the repo.
  'server/routes/cron.ts',
  // Tenant-initiated ACH: SetupIntent (bank attach), PaymentIntent create with the $50k ceiling and
  // outstanding-balance cap, payments insert.
  'server/routes/stripe.ts',
  // Stripe client config — maxNetworkRetries bounds the retry budget every debit relies on.
  'server/lib/stripe.ts',
  // Webhook handler: payment_intent.succeeded / failed / canceled, charge.failed (ACH return),
  // charge.dispute.created / charge.dispute.closed → payments.stripe_status transitions.
  'server/lib/stripe-events.ts',
  // Webhook route: signature verification + the idempotency read that decides whether a
  // side-effecting handler re-runs (OI-222) — a double-apply gate, not just plumbing.
  'server/routes/webhook.ts',
  // CAM true-up math (pro-rata share, owed, true-up amount).
  'server/lib/cam.ts',
  // CAM route: recoverable-expense total feeding /calculate, and /bill which posts cam_true_up
  // charges.
  'server/routes/cam.ts',
  // Manual payment recording (check/wire/other) — inserts into payments.
  'server/routes/payments.ts',
  // Manual charge posting + delete (auto charges protected) — inserts into charges.
  'server/routes/charges.ts',
  // Monthly charge builder: rent / cam_estimate amounts, proration, due dates, idempotency keys.
  'server/lib/billing.ts',
  // The far date that keeps a month-to-month lease in term.
  'server/lib/open-end.ts',
  // Rent-schedule engine (lease abstraction Phase 2): per-day rent steps, concessions/waivers,
  // recurring lines and the CAM source rule that billing.ts posts from; escalation expansion.
  'server/lib/rent-schedule.ts',
  // Lease abstraction Phase 7: groups the 0020 rows the cron bills from (NUMERIC coercion, superseded
  // rows kept so they fail closed) and the autopay variance guard that holds a surprise debit.
  'server/lib/billing-run.ts',
  // Cloudflare timer that starts monthly billing: which month it asks for, and practice or live.
  'workers/billing-timer/index.ts',
  // OI-390: decides which month monthly-billing posts charges for (and autopay then debits): the
  // current/previous America/New_York month, backfill bound, future periods refused.
  'server/lib/billing-period.ts',
  // Lease abstraction Phase 4/7: builds the approve payload whose rent schedule, concessions and recurring
  // charges monthly billing then bills, and refuses a schedule the billing engine cannot bill.
  'server/lib/lease-approve.ts',
  // Phase 7: refuses lease edits that billing would ignore or that move the term outside the schedule.
  'server/lib/lease-edit-guard.ts',
  // Lease extension: decides which rent and recurring rows are retired and added.
  'server/lib/lease-extension.ts',
  // Rent, CAM and end-date changes: the same, within the current term.
  'server/lib/lease-change.ts',
  // Months due but not billed, and the day billing's retry window closes (lease-extension.ts relies on it).
  'server/lib/billing-gaps.ts',
  // Lease abstraction v2 (Phase 3): the money/date fields and cross-checks a human approves into the
  // rent schedule, plus the billing-engine dry run that gates approval.
  'server/lib/lease-abstract.ts',
  // Backfill: writes the one-row rent schedule that moves an existing lease onto the engine.
  'scripts/backfill-rent-schedule.ts',
  // Zod schemas bounding charge / payment inserts and the payment-intent request id — a contract
  // change here carries the same blast radius the reference repo learned from its LTV bound.
  'server/lib/schemas.ts',
  // M3 (2026-11-08): keyset/chunked PostgREST reads under the cron's autopay debit amounts and
  // delinquency sweep, the CAM recoverable-expense pool and the IIF journal. A paging bug silently
  // truncates a money total with no gated file changing.
  'server/lib/postgrest-paging.ts',
  // How many outgoing calls a billing run has left: it decides whether an autopay debit starts.
  'server/lib/call-budget.ts',
  // QuickBooks IIF journal (books of record): which charges post, to which accounts, for how much.
  'server/routes/exports.ts',
  'server/lib/iif-export.ts',
  // AR-aging oldest-first allocation of payments to charges (the aging buckets and their totals).
  'server/lib/ar-aging.ts',
  // AR-aging report read (2026-11-10, B13): the ledger + charges reads, snapshot cross-check and
  // bucket totals behind /api/reports/ar-aging AND the tenant-facing /api/portal/aging. A paging or
  // filter bug here misstates what a tenant is told they owe.
  'server/lib/ar-aging-report.ts',
  // Tenant account statements (2026-11-09): opening/closing balance, counted-vs-pending payment
  // classification, as-of-end aging, the ar_ledger cross-check, and the rendered figures and
  // signing entity that go out to tenants as Outlook drafts.
  'server/lib/statement.ts',
  'server/lib/statement-render.ts',
  'server/routes/statements.ts',
  // B8 native general ledger core (2026-11-10): journal posting, reversal, period lock and the
  // trial balance. The ledger becomes the book of record at QB cutover.
  'server/lib/gl.ts',
  'server/routes/gl.ts',
  // B8 slice 1: QuickBooks chart import — maps each QB account type to the ledger type every
  // posting to that account inherits.
  'server/lib/qb-iif-accounts.ts',
  // B8 slice 2: opening trial balance import — decides each LLC's opening position.
  'server/lib/gl-opening-balance.ts',
  // B8 slice 3: AR posting planner — chooses which charges, payments, voids and returns post when.
  'server/lib/gl-ar-posting.ts',
  'server/lib/gl-ar-cash-posting.ts',
  // How much of a returned payment is still inside the late-fee grace window (delinquency check).
  'server/lib/return-grace.ts',
  // Balance forward from QuickBooks (0030): each lease's starting balance — the CSV parse, the
  // customer-to-lease matching and the per-lease adjustment, and the route that applies them.
  'server/lib/balance-forward-import.ts',
  'server/routes/balance-forwards.ts',
  // Audit 2026-11-23 MED (refute-gate-misses-portal-and-financial-report):
  // portal.ts PATCH /autopay writes autopay_enabled / autopay_payment_method_id, which choose the
  // leases and bank accounts the monthly autopay debits; portal-data.ts computes the balance a
  // tenant is told they owe (portalBalance); financial-report.ts builds the income statement.
  // Which payments and expenses count as cash in and out in the cash reports.
  'server/routes/reports.ts',
  'server/routes/portal.ts',
  'server/lib/portal-data.ts',
  'server/lib/financial-report.ts',
  // Full books (0044+): bills, bank matching, statements, deposits, transfers and distributions, 1099
  // data, the month-end close, the QuickBooks comparison and the source-paper rebuild.
  'server/routes/ap.ts',
  'server/routes/banking.ts',
  'server/routes/gl-reports.ts',
  'server/routes/deposits.ts',
  'server/routes/owner-funds.ts',
  'server/routes/tax-forms.ts',
  'server/routes/compare.ts',
  'server/routes/close.ts',
  'server/routes/work-orders.ts',
  // Company data load (0056): writes leases, rent schedules and recurring charges that monthly billing then bills.
  'server/routes/company-data.ts',
  'server/lib/company-data/files.ts',
  'server/lib/company-data/match.ts',
  'server/lib/company-data/groups.ts',
  'server/lib/company-data/state.ts',
  'server/lib/company-data/writer.ts',
  'server/lib/company-data/lease-rent.ts',
  'server/lib/company-data/billing-effect.ts',
  'server/lib/company-data/plan.ts',
  'scripts/company-data/load.ts',
  'server/lib/ap.ts',
  // Who may approve a bill: the owner's limit, and not one's own.
  'server/lib/bill-approval.ts',
  'server/lib/bank-import.ts',
  'server/lib/bank-match.ts',
  'server/lib/work-orders.ts',
  'server/lib/void-dates.ts',
  'server/lib/gl-statements.ts',
  'server/lib/gl-statements-export.ts',
  'server/lib/deposits.ts',
  'server/lib/owner-funds.ts',
  'server/lib/tax-1099.ts',
  'server/lib/close.ts',
  'server/lib/compare.ts',
  'server/lib/compare-findings.ts',
  'server/lib/rebuild.ts',
  'server/lib/rebuild/facts.ts',
  'server/lib/rebuild/ledger.ts',
  'server/lib/rebuild/engine.ts',
  'server/lib/rebuild/coverage.ts',
  'server/lib/rebuild/controls.ts',
  'server/lib/rebuild/proof.ts',
  'server/lib/rebuild/gaps.ts',
  'server/lib/rebuild/books.ts',
  'server/lib/rebuild/detectors.ts',
  'server/lib/rebuild/names.ts',
  'server/lib/rebuild/index.ts',
  'scripts/rebuild/score.ts',
  'scripts/rebuild/private-paths.ts',
])

// Tables whose schema/view/index changes are financial: charges (what tenants owe), payments
// (what was collected / debited), ar_ledger (the balance view the autopay debit and delinquency
// sweep read).
// gl_* (B8): the native general ledger's accounts, periods and journal.
// balance_forwards (0030): the opening-balance adjustment inside ar_ledger.balance.
export const FINANCIAL_TABLES: readonly string[] = ['charges', 'payments', 'ar_ledger', 'balance_forwards', 'gl_accounts', 'gl_periods', 'gl_journal_entries', 'gl_journal_lines', 'bills', 'bank_transactions', 'deposit_events', 'owner_transfers', 'work_order_charges', 'charge_voids', 'lease_rent_schedule', 'lease_recurring_charges']

const MIGRATION_RE = /^supabase\/migrations\/[^/]+\.sql$/

function normalize(p: string): string {
  return p.replace(/\\/g, '/')
}

/** True when a changed path is an enumerated financial-decision SOURCE file (never a test/doc/json). */
export function isFinancialSourcePath(p: string): boolean {
  const path = normalize(p)
  if (/\.(test|spec)\.(ts|tsx)$/.test(path) || path.endsWith('.md') || path.endsWith('.json')) return false
  return FINANCIAL_SOURCE_PATHS.has(path)
}

/** True for supabase/migrations/<name>.sql — the files whose CONTENT decides financial relevance. */
export function isMigrationPath(p: string): boolean {
  return MIGRATION_RE.test(normalize(p))
}

// Identifier-aware match: underscore counts as a separator, so `idx_charges_lease`, `ar_ledger_v2`,
// `public.payments` and `"charges"` all match, while `recharges` and `stripe_payment_intent_id` do
// not. Deliberately not comment-stripped — a comment-only edit in a money migration is cheap to
// attest and expensive to miss.
const FINANCIAL_TABLE_RE = new RegExp(`(^|[^a-z0-9])(${FINANCIAL_TABLES.join('|')})(?![a-z0-9])`, 'i')

// Every gl_ identifier is ledger: the tables above, but also gl_entities (accounting basis) and the
// gl_ trigger/write functions that carry the money rules, which a later migration could replace
// with CREATE OR REPLACE FUNCTION without naming any table (REFUTE D6, 2026-11-10).
const GL_IDENTIFIER_RE = /(^|[^a-z0-9_])gl_[a-z0-9_]/i

/** True when a migration's SQL references any financial table or any gl_ ledger object. */
export function migrationTouchesFinancialTables(sql: string): boolean {
  return FINANCIAL_TABLE_RE.test(sql) || GL_IDENTIFIER_RE.test(sql)
}

/**
 * From a list of changed paths, return (normalized) the ones that require a refute attestation.
 * `readSql` is consulted only for migration paths; a `null` result (deleted / unreadable) fails
 * CLOSED — a vanished money migration deserves a look, and attesting is one trailer away.
 */
export function selectFinancialChanges(changed: readonly string[], readSql: (path: string) => string | null): string[] {
  const out: string[] = []
  for (const raw of changed) {
    const path = normalize(raw)
    if (isFinancialSourcePath(path)) {
      out.push(path)
    } else if (isMigrationPath(path)) {
      const sql = readSql(path)
      if (sql === null || migrationTouchesFinancialTables(sql)) out.push(path)
    }
  }
  return out
}

/**
 * True when a refute attestation trailer appears at the start of a line anywhere in the blob, in
 * git trailer form (`Token: value`). Requiring whitespace + a value after the colon is what keeps
 * prose that merely mentions the tokens — e.g. a wrapped body line beginning
 * "Refute-Reviewed:/Refute-Skip: trailer when…" — from counting as an attestation (found while
 * writing this gate's own commit message).
 */
export function hasRefuteApproval(messageBlob: string): boolean {
  return /(^|\n)[ \t]*Refute-(Reviewed|Skip):[ \t]+\S/i.test(messageBlob)
}

function git(args: string[]): string {
  return execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
}

// Read a migration as committed at `rev` -- the --head of the checked range, so a push checked one
// commit at a time judges each commit's OWN migration content, not the tip's (review round 3: a
// later commit could neutralise an earlier unreviewed money migration). The working-tree fallback
// (local runs with uncommitted edits) applies only to the default HEAD. null = deleted or
// unreadable → fail closed upstream.
function readMigrationSql(path: string, rev = 'HEAD'): string | null {
  try {
    return git(['show', `${rev}:${path}`])
  } catch {
    if (rev !== 'HEAD') return null
    try {
      return readFileSync(path, 'utf8')
    } catch {
      return null
    }
  }
}

export interface RefuteCheckIO {
  argv: readonly string[]
  env: Readonly<Record<string, string | undefined>>
  /** Runs git with the given args and returns stdout; throws on a non-zero exit. */
  git: (args: string[]) => string
  /** Migration SQL as landed; null = deleted/unreadable (fails closed in selectFinancialChanges). */
  /** A migration's SQL as of `rev` (the checked range's head); null = deleted/unreadable. */
  readSql: (path: string, rev: string) => string | null
  logger: { log: (m: string) => void; warn: (m: string) => void; error: (m: string) => void }
}

/** The gate's whole decision, with I/O injected. Returns the process exit code (0 or 1). */
export function runRefuteCheck(io: RefuteCheckIO): number {
  const strict = io.argv.includes('--strict')
  const base = io.argv.find((a) => a.startsWith('--base='))?.slice('--base='.length) ?? io.env.REFUTE_BASE ?? 'origin/main'
  // --head (audit 2026-11-23, push gate): CI checks a push to main one first-parent commit at a
  // time (`--base=<C>^1 --head=<C>`), so one reviewed commit's trailer cannot approve an unreviewed
  // money commit pushed later in the same range. Defaults to HEAD (unchanged for PRs and local runs).
  const head = io.argv.find((a) => a.startsWith('--head='))?.slice('--head='.length) ?? 'HEAD'

  let changed: string[]
  let messageBlob: string
  try {
    // REFUTE finding: an empty base made the range `...HEAD` (= HEAD...HEAD), an empty diff that
    // reported "OK". Require a non-empty base that resolves to a commit before trusting the range.
    if (base.trim() === '') throw new Error('base ref is empty')
    if (head.trim() === '') throw new Error('head ref is empty')
    io.git(['rev-parse', '--verify', '--quiet', `${base}^{commit}`])
    io.git(['rev-parse', '--verify', '--quiet', `${head}^{commit}`])
    changed = io.git(['diff', '--name-only', `${base}...${head}`]).split('\n').map((s) => s.trim()).filter(Boolean)
    messageBlob = io.git(['log', `${base}..${head}`, '--format=%B'])
  } catch (err) {
    // No usable base ref (shallow clone, detached HEAD, fresh repo, misnamed base).
    const reason = `could not diff against '${base}' (${String((err as Error)?.message ?? err).split('\n')[0]})`
    if (strict) {
      // M12: under --strict an unverifiable range is a failure, not a pass. CI must fetch the
      // base (fetch-depth: 0 or an explicit fetch) for the gate to run at all.
      io.logger.error(`check:refute — FAILED (--strict): ${reason}. The financial-change range cannot be verified, so the gate fails closed.`)
      return 1
    }
    // Local runs never block on a tooling gap.
    io.logger.warn(`check:refute — skipped: ${reason}.`)
    return 0
  }

  const financial = selectFinancialChanges(changed, (path) => io.readSql(path, head))
  if (financial.length === 0) {
    io.logger.log('check:refute — OK: no financial-decision files changed in this range.')
    return 0
  }
  if (hasRefuteApproval(messageBlob)) {
    io.logger.log(`check:refute — OK: ${financial.length} financial file(s) changed; a Refute-Reviewed/Skip trailer is present.`)
    return 0
  }

  const msg = [
    `check:refute — ${financial.length} financial-decision file(s) changed WITHOUT a refute attestation:`,
    ...financial.map((f) => `    ${f}`),
    '',
    'Run an adversarial REFUTE pass on the change, then add a commit trailer:',
    '    Refute-Reviewed: <review ref>        (or, with justification)  Refute-Skip: <reason>',
    `(checked range: ${base}..${head})`,
  ].join('\n')

  if (strict) {
    io.logger.error(msg)
    return 1
  }
  io.logger.warn(msg)
  return 0
}

function main(): void {
  const code = runRefuteCheck({
    argv: process.argv.slice(2),
    env: process.env,
    git,
    readSql: readMigrationSql,
    logger: { log: console.log, warn: console.warn, error: console.error },
  })
  if (code !== 0) process.exit(code)
}

if (process.argv[1] && normalize(process.argv[1]).endsWith('check-refute-required.ts')) {
  main()
}
