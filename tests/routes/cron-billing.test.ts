import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import Stripe from 'stripe'
import { createApp } from '../../server/index'
import { MONTHLY_AUTO_TYPES } from '../../server/routes/cron'

// ---------------------------------------------------------------------------
// Mock server/lib/stripe — controllable stub (same pattern as stripe.test.ts)
// ---------------------------------------------------------------------------
const mockStripe = {
  paymentIntents: {
    create: vi.fn(),
  },
}

vi.mock('../../server/lib/stripe', () => ({
  getStripe: vi.fn(() => mockStripe),
}))

// checkRateLimit is now applied to /api/cron/* (OI-038 remainder) — mocked to
// always allow, same pattern as tests/routes/stripe.test.ts, so this file's
// many sequential postBilling() calls across its test cases don't trip the
// module-scope in-memory fallback's fixed window (no RATE_LIMIT_KV in test env).
vi.mock('../../server/lib/rate-limit', () => ({
  checkRateLimit: vi.fn(async () => ({ allowed: true, retryAfterMs: 0 })),
}))

// ---------------------------------------------------------------------------
// Mock @supabase/supabase-js — stateful, arg-aware mock.
//
// OI-162/#1 round 2 (2026-08-16, post-adversarial-review): charges are
// posted via ONE bulk `.upsert(rows, { onConflict, ignoreDuplicates }).select()`
// call, the autopay prior-period pre-check is ONE bulk `.in().eq()` query,
// and — new in round 2 — the per-eligible-lease debit inputs (open charges,
// period-paid, ar_ledger balance) are ALSO bulk `.in(lease_id, ids)` queries
// across a bounded batch (AUTOPAY_BATCH_LIMIT), not one query per lease.
//
// `state.charges` is the SINGLE simulated charges table, mutated by the
// upsert mock and read back by the bulk open-charges query — so these tests
// prove step 1's writes are what step 3 actually reads, not two independent
// fixtures that happen to agree (an adversarial-review-caught gap in round 1's
// tests). ON CONFLICT (idempotency_key) DO NOTHING is simulated by checking
// membership before appending, mirroring real PostgREST `Prefer:
// return=representation` semantics (only actually-inserted rows return).
//
// `state.payments` is a real in-memory payments table: the autopay pre-check
// (bulk `.in().eq()`), the period-paid lookup (bulk `.in().gte().lte()`), and
// payments.insert() all operate on it directly — invoking the handler twice
// genuinely reflects run 1's recorded payment in run 2.
//
// Arrears (charges outside the current period's due_date range) are seeded directly into
// state.charges with an explicit out-of-period due_date — the SAME array the in-period rent/CAM
// charges live in, so the bulk open-charges query's date filter (not just a separate fixture) is
// what actually excludes them. `ar_ledger.balance` is computed the same way migration 0011's view
// does: total charged (lifetime, no date scoping) minus payments that count as paid.
// ---------------------------------------------------------------------------
const mockFrom = vi.hoisted(() => vi.fn())
const mockRpc = vi.hoisted(() => vi.fn())
vi.mock('@supabase/supabase-js', () => ({ createClient: () => ({ from: mockFrom, rpc: mockRpc }) }))

type PaymentRow = {
  id?: string
  lease_id: string
  amount: number
  method: string
  stripe_status?: string
  stripe_payment_intent_id?: string | null
  autopay_period?: string | null
  payment_date?: string
  client_request_id?: string | null
  notes?: string | null
}

type ChargeRow = {
  lease_id: string
  idempotency_key: string
  amount: number
  due_date: string
  [key: string]: unknown
}

const upsertChargesSpy = vi.hoisted(() => vi.fn())
const inPaymentsSpy = vi.hoisted(() => vi.fn())
const inChargesSpy = vi.hoisted(() => vi.fn())
const inArLedgerSpy = vi.hoisted(() => vi.fn())
const inIdemRecheckSpy = vi.hoisted(() => vi.fn())
const paymentsUpdateSpy = vi.hoisted(() => vi.fn())
const priorChargesSpy = vi.hoisted(() => vi.fn())

const state = {
  leases: [] as Record<string, unknown>[],
  // state.charges is the ONE simulated charges table — in-period rent/CAM (posted by step 1's
  // upsert mock) AND out-of-period arrears (hand-seeded by a test with an explicit due_date
  // outside the current period) live in the SAME array, distinguished only by due_date — exactly
  // like the real table. The bulk open-charges query (step 3) filters this by due_date range for
  // real, closing round-2 review finding #4 (mutating the date bounds away used to still pass).
  charges: [] as ChargeRow[],
  payments: [] as PaymentRow[],
  chargesUpsertError: null as { code?: string; message: string } | null,
  priorAutopayCheckError: null as { code?: string; message: string } | null,
  debitInputsError: null as { code?: string; message: string } | null,
  voidRecheckError: null as { code?: string; message: string } | null,
  arLedgerPaddingRows: 0,
  // Live balance forwards from QuickBooks (migration 0030): lease → as_of.
  balanceForwards: [] as { lease_id: string; as_of: string }[],
  balanceForwardsError: null as { code?: string; message: string } | null,
  reserveRpcError: null as { code?: string; message: string } | null,
  writeBackError: null as { code?: string; message: string } | null,
  // Phase 7: 0020 schedule rows (all three tables), the activation RPC, the variance-guard read.
  rentSchedule: [] as Record<string, unknown>[],
  recurringCharges: [] as Record<string, unknown>[],
  concessions: [] as Record<string, unknown>[],
  scheduleError: null as { code?: string; message: string } | null,
  activation: null as Record<string, unknown> | null,
  activationError: null as { code?: string; message: string } | null,
  priorChargesError: null as { code?: string; message: string } | null,
  // Variance guard's read of EVERY open charge due in the period (what the debit draws on).
  // true = the reservation behaves like 0031 (counts EVERY charge due in the period), i.e. the cron is
  // deployed before migration 0038 is applied. Default false = 0038 (this period's monthly auto lines only).
  legacyReservation: false,
  beforeReserve: null as ((leaseId: string) => void) | null,
  baselinePriorMonth: true,
  syncError: null as { code?: string; message: string } | null,
}

function paymentCounts(p: PaymentRow): boolean {
  if (p.method === 'ach_stripe' && p.stripe_status === 'succeeded') return true
  return ['check', 'wire', 'other'].includes(p.method) && p.stripe_status !== 'returned' // 0053
}

// Mirrors migration 0016's ar_ledger view: lifetime totals per lease, no date scoping — sums
// EVERY non-voided charge regardless of due_date (unlike the step-3 open-charges query, which is
// period-scoped). Voided charges (OI-278) are excluded exactly as the view's `voided_at IS NULL`.
function ledgerBalance(leaseId: string): number {
  const chargedTotal = state.charges.filter(c => c.lease_id === leaseId && (c.voided_at ?? null) === null).reduce((s, c) => s + c.amount, 0)
  const paidTotal = state.payments.filter(p => p.lease_id === leaseId && paymentCounts(p)).reduce((s, p) => s + p.amount, 0)
  return chargedTotal - paidTotal
}
// Back-compat helper for tests written against a single lease ('lease_1').
function ledgerBalanceLease1(): number {
  return ledgerBalance('lease_1')
}

// PostgREST's `max_rows` (supabase/config.toml, 1000): every SELECT response is silently cut to
// this many rows, with no error and no marker. Every read path in this mock applies it, so a
// handler that trusts a response's length as "complete" fails these tests the way it would in
// production — not only when a test happens to hand it exactly 1000 rows.
const PG_MAX_ROWS = 1000
const capped = <T>(rows: T[]): T[] => rows.slice(0, PG_MAX_ROWS)

// `leases` builder: records `.eq`/`.gt`/`.order`/`.limit` and applies them at `await` (the
// builder is thenable at any point, like supabase-js), then applies the row cap. A keyset-paged
// handler (`.gt('id', last).order('id').limit(n)`) and the pre-fix single `.select().eq()` both
// run against the same honest table.
const leasesPageSpy = vi.hoisted(() => vi.fn())
function leasesTable() {
  const calls: { method: string; args: unknown[] }[] = []
  const b: Record<string, unknown> = {}
  for (const m of ['select', 'eq', 'in', 'gt', 'gte', 'lte', 'order', 'limit']) {
    b[m] = (...args: unknown[]) => { calls.push({ method: m, args }); return b }
  }
  b.then = (resolve: (v: unknown) => void) => {
    leasesPageSpy(calls)
    let rows = state.leases.map((l) => ({ status: 'active', ...l })) as unknown as { id: string }[]
    for (const c of calls) {
      if (c.method === 'gt') rows = rows.filter(r => (r as Record<string, unknown>)[c.args[0] as string] as string > (c.args[1] as string))
      if (c.method === 'in') rows = rows.filter(r => (c.args[1] as unknown[]).includes((r as Record<string, unknown>)[c.args[0] as string]))
      if (c.method === 'eq') rows = rows.filter(r => (r as Record<string, unknown>)[c.args[0] as string] === c.args[1])
      if (c.method === 'gte') rows = rows.filter(r => String((r as Record<string, unknown>)[c.args[0] as string]) >= String(c.args[1]))
      if (c.method === 'lte') rows = rows.filter(r => String((r as Record<string, unknown>)[c.args[0] as string]) <= String(c.args[1]))
    }
    const order = calls.find(c => c.method === 'order')
    if (order) {
      const key = (r: unknown) => String((r as Record<string, unknown>)[order.args[0] as string])
      rows.sort((x, y) => (key(x) < key(y) ? -1 : key(x) > key(y) ? 1 : 0)) // bytewise, like uuid ordering
    }
    const limit = calls.find(c => c.method === 'limit')
    if (limit) rows = rows.slice(0, limit.args[0] as number)
    return resolve({ data: capped(rows), error: null })
  }
  return b
}

// Keyset-paged whole-table read (0020 schedule tables): .select().gt('id', after).order('id').limit(n).
const scheduleSelectSpy = vi.hoisted(() => vi.fn())
function keysetTable(table: string, rowsOf: () => Record<string, unknown>[]) {
  return {
    select: (cols: string) => {
      scheduleSelectSpy(table, cols)
      const calls: { method: string; args: unknown[] }[] = []
      const b: Record<string, unknown> = {}
      for (const m of ['gt', 'order', 'limit']) b[m] = (...args: unknown[]) => { calls.push({ method: m, args }); return b }
      b.then = (resolve: (v: unknown) => void) => {
        if (state.scheduleError) return resolve({ data: null, error: state.scheduleError })
        let rows = [...rowsOf()].sort((x, y) => (String(x.id) < String(y.id) ? -1 : 1))
        const gt = calls.find(c => c.method === 'gt')
        if (gt) rows = rows.filter(r => String(r.id) > String(gt.args[1]))
        const limit = calls.find(c => c.method === 'limit')
        if (limit) rows = rows.slice(0, limit.args[0] as number)
        return resolve({ data: capped(rows), error: null })
      }
      return b
    },
  }
}

// JS stand-in for reserve_autopay_payment() (supabase/migrations/0031_autopay_reservation.sql),
// over the SAME state tables the bulk reads use. The SQL body itself is executed on real Postgres
// by tests/db/autopay-reservation-0031.test.ts against the same scenarios; this stand-in exists so
// the route's control flow around each outcome can be driven here.
let rpcSeq = 0
function cents(n: number): number { return Math.round(n * 100) }
function reserveAutopayStandIn(args: { p_lease_id: string; p_period_start: string; p_period_end: string; p_payment_date: string; p_notes: string | null }) {
  const { p_lease_id: lease, p_period_start: start, p_period_end: end } = args
  // A writer that commits between the variance guard's read and this RPC (REFUTE C6).
  state.beforeReserve?.(lease)
  const existing = state.payments.find(p => p.lease_id === lease && p.autopay_period === start)
  if (existing) {
    return { outcome: 'existing', payment_id: existing.id ?? null, stripe_payment_intent_id: existing.stripe_payment_intent_id ?? null, stripe_status: existing.stripe_status ?? null, amount_cents: cents(existing.amount) }
  }
  // A row stamped for ANOTHER autopay period pays that period, wherever its date falls (0031 c).
  const inPeriod = (d?: string, p?: PaymentRow) => d !== undefined && d >= start && d <= end
    && !(p?.autopay_period != null && p.autopay_period !== start)
  const inFlight = (p: PaymentRow) => p.method === 'ach_stripe' && (p.stripe_status === 'pending' || p.stripe_status === 'processing')
  const mine = state.payments.filter(p => p.lease_id === lease)
  // 0031 c: a charge dated on or before a live balance forward's as_of is outside the period total.
  const bfAsOf = state.balanceForwards.filter(b => b.lease_id === lease).map(b => b.as_of).sort().pop()
  // 0038 c: only this period's monthly auto lines (MONTHLY_AUTO_TYPES) count; 0031 c counted every charge.
  const periodCharges = cents(state.charges.filter(c => c.lease_id === lease && (c.voided_at ?? null) === null && c.due_date >= start && c.due_date <= end
    && (state.legacyReservation || (c.source === 'auto' && MONTHLY_AUTO_TYPES.has(c.type as string) && c.period_start === start))
    && (bfAsOf === undefined || c.charge_date === undefined || (c.charge_date as string) > bfAsOf)).reduce((s, c) => s + c.amount, 0))
  const periodPaid = cents(mine.filter(p => inPeriod(p.payment_date, p) && paymentCounts(p)).reduce((s, p) => s + p.amount, 0))
  const periodInFlight = cents(mine.filter(p => inPeriod(p.payment_date, p) && inFlight(p)).reduce((s, p) => s + p.amount, 0))
  const balance = cents(ledgerBalance(lease))
  const allInFlight = cents(mine.filter(inFlight).reduce((s, p) => s + p.amount, 0))
  const amount = Math.min(periodCharges - periodPaid - periodInFlight, balance - allInFlight)
  if (amount <= 0) return { outcome: 'nothing_due', period_charges_cents: periodCharges, balance_cents: balance, in_flight_cents: allInFlight }
  rpcSeq++
  const row: PaymentRow = {
    id: `pay_res_${rpcSeq}`, lease_id: lease, payment_date: args.p_payment_date, amount: amount / 100,
    method: 'ach_stripe', stripe_payment_intent_id: null, stripe_status: 'pending', notes: args.p_notes,
    autopay_period: start, client_request_id: `00000000-0000-4000-8000-${String(rpcSeq).padStart(12, '0')}`,
  }
  state.payments.push(row)
  return { outcome: 'reserved', payment_id: row.id, client_request_id: row.client_request_id, amount_cents: amount, period_charges_cents: periodCharges }
}

function installDbMock() {
  mockRpc.mockImplementation(async (fn: string, args: Parameters<typeof reserveAutopayStandIn>[0] & { p_dry_run?: boolean }) => {
    if (fn === 'activate_pending_leases') {
      if (state.activationError) return { data: null, error: state.activationError }
      return { data: state.activation ?? { activated: [], blocked: [], dry_run: args.p_dry_run ?? false }, error: null }
    }
    if (fn === 'sync_scheduled_lease_amounts') {
      if (state.syncError) return { data: null, error: state.syncError }
      return { data: { rent_updated: 0, cam_updated: 0 }, error: null }
    }
    if (fn !== 'reserve_autopay_payment') return { data: null, error: { message: `unexpected rpc ${fn}` } }
    if (state.reserveRpcError) return { data: null, error: state.reserveRpcError }
    return { data: reserveAutopayStandIn(args), error: null }
  })
  mockFrom.mockImplementation((table: string) => {
    if (table === 'leases') return leasesTable()
    if (table === 'lease_rent_schedule') return keysetTable(table, () => state.rentSchedule)
    if (table === 'lease_recurring_charges') return keysetTable(table, () => state.recurringCharges)
    if (table === 'lease_concessions') return keysetTable(table, () => state.concessions)
    if (table === 'balance_forwards') {
      return {
        select: vi.fn().mockReturnValue({
          in: vi.fn().mockImplementation((_col: string, leaseIds: string[]) => ({
            is: vi.fn().mockImplementation(async () => state.balanceForwardsError
              ? { data: null, error: state.balanceForwardsError }
              : { data: capped(state.balanceForwards.filter((b) => leaseIds.includes(b.lease_id))), error: null }),
          })),
        }),
      }
    }
    if (table === 'charges') {
      return {
        // Step 1: bulk upsert — simulates INSERT ... ON CONFLICT (idempotency_key) DO NOTHING
        // RETURNING idempotency_key. Writes into state.charges, the SAME store step 3's bulk
        // open-charges query below reads from.
        upsert: vi.fn().mockImplementation((rows: ChargeRow[]) => ({
          select: upsertChargesSpy.mockImplementation(async () => {
            if (state.chargesUpsertError) return { data: null, error: state.chargesUpsertError }
            const inserted: { idempotency_key: string }[] = []
            for (const row of rows) {
              if (!state.charges.some(c => c.idempotency_key === row.idempotency_key)) {
                state.charges.push(row)
                inserted.push({ idempotency_key: row.idempotency_key })
              }
            }
            return { data: inserted, error: null }
          }),
        })),
        // `.select(cols)` branches by column list — two entirely different queries share the
        // 'charges' table mock:
        //   - Step 3's open-charges lookup: 'lease_id, amount'
        //   - The PR #42 review-follow-up voided-charge re-check: 'idempotency_key, voided_at'
        select: vi.fn().mockImplementation((cols?: string) => {
          if (cols === 'lease_id, amount, type, voided_at, period_start, idempotency_key') {
            // Phase 7 autopay variance guard: last AND this period's auto charges.
            //   .in('lease_id', ids).in('period_start', [prior, current]).eq('source', 'auto')
            // state.baselinePriorMonth (default true) stands for "last month was billed normally": each lease
            // gets a synthetic 2026-05 auto rent row at its flat rent + CAM, unless a test seeds May itself.
            return {
              in: priorChargesSpy.mockImplementation((_col: string, leaseIds: string[]) => ({
                in: (c1: string, periods: string[]) => ({
                  eq: async (c2: string, v2: string) => {
                    if (state.priorChargesError) return { data: null, error: state.priorChargesError }
                    const synthetic = state.baselinePriorMonth
                      ? (state.leases as { id: string; base_rent_monthly: number; cam_estimate_monthly?: number }[])
                        .filter(l => !state.charges.some(c => c.lease_id === l.id && c.period_start === '2026-05-01'))
                        .map(l => ({ lease_id: l.id, amount: l.base_rent_monthly + (l.cam_estimate_monthly ?? 0), type: 'rent', voided_at: null, period_start: '2026-05-01', source: 'auto', idempotency_key: `auto:${l.id}:2026-05-01:rent` }))
                      : []
                    const rows: Record<string, unknown>[] = [...state.charges.map(c => ({ ...c, voided_at: c.voided_at ?? null })), ...synthetic]
                    return {
                      data: capped(rows
                        .filter(c => leaseIds.includes(c.lease_id as string) &&periods.includes(c[c1] as string) && c[c2] === v2)
                        .map(c => ({ lease_id: c.lease_id, amount: c.amount, type: c.type, voided_at: c.voided_at, period_start: c.period_start, idempotency_key: c.idempotency_key }))),
                      error: null,
                    }
                  },
                }),
              })),
            }
          }
          if (cols === 'idempotency_key') {
            // Balance-forward existence check for charges kept out of the batch.
            return {
              in: vi.fn().mockImplementation(async (_col: string, keys: string[]) => ({
                data: capped(state.charges.filter(c => keys.includes(c.idempotency_key)).map(c => ({ idempotency_key: c.idempotency_key }))),
                error: null,
              })),
            }
          }
          if (cols === 'idempotency_key, voided_at') {
            // Voided-charge re-check — .in('idempotency_key', chunk), resolves directly (no
            // further chain), mirroring the real fetchChunked-driven query in cron.ts step 1.
            return {
              in: inIdemRecheckSpy.mockImplementation(async (_col: string, keys: string[]) => {
                if (state.voidRecheckError) return { data: null, error: state.voidRecheckError }
                return {
                  data: capped(state.charges
                    .filter(c => keys.includes(c.idempotency_key))
                    .map(c => ({ idempotency_key: c.idempotency_key, voided_at: c.voided_at ?? null }))),
                  error: null,
                }
              }),
            }
          }
          // Step 3: bulk open-charges lookup —
          //   .in('lease_id', ids).is('voided_at', null).gte('due_date',y).lte('due_date',z)
          // Filters by the ACTUAL due_date bounds, not just lease_id — a charge outside the period
          // (arrears) must not appear here even though it's in the same state.charges array as the
          // in-period ones (round-2 review finding #4: removing this date filter used to still pass).
          // OI-278 / migration 0016: `.is('voided_at', null)` is applied for real too — a voided
          // charge (an audit row, not money owed) must not inflate periodChargeTotal.
          return {
            in: inChargesSpy.mockImplementation((_col: string, leaseIds: string[]) => ({
              is: vi.fn().mockImplementation((isCol: string, isVal: unknown) => ({
                gte: vi.fn().mockImplementation((gteCol: string, gteVal: string) => ({
                  lte: vi.fn().mockImplementation(async (lteCol: string, lteVal: string) => {
                    if (state.debitInputsError) return { data: null, error: state.debitInputsError }
                    return {
                      data: capped(state.charges
                        .filter(c =>
                          leaseIds.includes(c.lease_id) &&
                          isCol === 'voided_at' && isVal === null && (c.voided_at ?? null) === null &&
                          gteCol === 'due_date' && lteCol === 'due_date' &&
                          c.due_date >= gteVal && c.due_date <= lteVal
                        )
                        .map(c => ({ lease_id: c.lease_id, amount: c.amount, type: c.type, source: c.source, period_start: c.period_start }))),
                      error: null,
                    }
                  }),
                })),
              })),
            })),
          }
        }),
      }
    }
    if (table === 'payments') {
      return {
        select: vi.fn().mockReturnValue({
          in: inPaymentsSpy.mockImplementation((col: string, leaseIds: string[]) => ({
            // Step 2: bulk prior-autopay pre-check — .in('lease_id',[...]).eq('autopay_period',y)
            eq: vi.fn().mockImplementation(async (col2: string, val2: string) => {
              if (state.priorAutopayCheckError) return { data: null, error: state.priorAutopayCheckError }
              return {
                data: capped(state.payments
                  .filter(p => col === 'lease_id' && leaseIds.includes(p.lease_id) && col2 === 'autopay_period' && p.autopay_period === val2)
                  .map(p => ({ lease_id: p.lease_id }))),
                error: null,
              }
            }),
            // Step 3: bulk period-paid lookup — .in('lease_id',[...]).gte('payment_date',y).lte('payment_date',z)
            gte: vi.fn().mockImplementation((gteCol: string, gteVal: string) => ({
              lte: vi.fn().mockImplementation(async (lteCol: string, lteVal: string) => {
                if (state.debitInputsError) return { data: null, error: state.debitInputsError }
                return {
                  data: capped(state.payments.filter(p =>
                    col === 'lease_id' && leaseIds.includes(p.lease_id) &&
                    gteCol === 'payment_date' && lteCol === 'payment_date' &&
                    p.payment_date !== undefined && p.payment_date >= gteVal && p.payment_date <= lteVal
                  )),
                  error: null,
                }
              }),
            })),
          })),
        }),
        insert: vi.fn().mockImplementation(async (row: PaymentRow) => {
          state.payments.push(row)
          return { error: null }
        }),
        // Autopay reservation write-back / release (migration 0031):
        //   .update(patch).eq('id', paymentId).in('stripe_status', [...]).select('id')
        update: paymentsUpdateSpy.mockImplementation((patch: Partial<PaymentRow>) => ({
          eq: vi.fn().mockImplementation((eqCol: string, eqVal: string) => ({
            in: vi.fn().mockImplementation((inCol: string, inVals: string[]) => ({
              select: vi.fn().mockImplementation(async () => {
                if (state.writeBackError) return { data: null, error: state.writeBackError }
                const hits = state.payments.filter(p =>
                  (p as Record<string, unknown>)[eqCol] === eqVal &&
                  inVals.includes((p as Record<string, unknown>)[inCol] as string))
                for (const h of hits) Object.assign(h, patch)
                return { data: hits.map(h => ({ id: h.id })), error: null }
              }),
            })),
          })),
        })),
      }
    }
    if (table === 'ar_ledger') {
      return {
        select: vi.fn().mockReturnValue({
          // Step 3: bulk balance lookup — .in('lease_id', ids)
          in: inArLedgerSpy.mockImplementation(async (_col: string, leaseIds: string[]) => {
            if (state.debitInputsError) return { data: null, error: state.debitInputsError }
            // ar_ledger is one row per lease, so a real chunk of <= 100 ids can't reach the cap;
            // `arLedgerPaddingRows` injects foreign rows AHEAD of the real ones to exercise the
            // guard anyway (defence in depth if the view ever stops being one-row-per-lease).
            const padding = Array.from({ length: state.arLedgerPaddingRows }, (_, i) => ({ lease_id: `pad_${i}`, balance: 0 }))
            return {
              data: capped([...padding, ...leaseIds.map((id: string) => ({ lease_id: id, balance: ledgerBalance(id) }))]),
              error: null,
            }
          }),
        }),
      }
    }
    return { select: vi.fn() }
  })
}

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------
const AUTOPAY_LEASE = {
  id: 'lease_1',
  tenant_id: 't1',
  base_rent_monthly: 5000,
  cam_estimate_monthly: 0,
  start_date: '2025-01-01',
  end_date: '2030-12-31',
  autopay_enabled: true,
  autopay_payment_method_id: 'pm_bank_1',
  tenants: { id: 't1', stripe_customer_id: 'cus_1' },
}

function autopayLease(id: string, rent = 5000) {
  return {
    id,
    tenant_id: `t_${id}`,
    base_rent_monthly: rent,
    cam_estimate_monthly: 0,
    start_date: '2025-01-01',
    end_date: '2030-12-31',
    autopay_enabled: true,
    autopay_payment_method_id: 'pm_bank_1',
    tenants: { id: `t_${id}`, stripe_customer_id: `cus_${id}` },
  }
}

function nonAutopayLease(id: string, rent = 4000) {
  return {
    id,
    tenant_id: `t_${id}`,
    base_rent_monthly: rent,
    cam_estimate_monthly: 0,
    start_date: '2025-01-01',
    end_date: '2030-12-31',
    autopay_enabled: false,
    autopay_payment_method_id: null,
    tenants: { id: `t_${id}`, stripe_customer_id: null },
  }
}

const env = {
  SUPABASE_URL: 'http://localhost',
  SUPABASE_SERVICE_ROLE_KEY: 'test',
  CRON_SECRET: 'test',
  STRIPE_SECRET_KEY: 'sk_test_dummy',
  STRIPE_WEBHOOK_SECRET: 'whsec_dummy',
}

const app = createApp()

function postBilling() {
  return app.request('/api/cron/monthly-billing?year=2026&month=6', {
    method: 'POST',
    headers: { Authorization: 'Bearer test' },
  }, env)
}

beforeEach(() => {
  vi.clearAllMocks()
  // OI-390: monthly-billing now refuses any period other than the current or previous
  // America/New_York month (older only with allow_backfill=1, never a future one). postBilling()
  // bills 2026-06, so pin "now" inside that month; describes that need another instant call
  // their own setSystemTime. Date only: timers stay real.
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date('2026-06-15T16:00:00Z'))
  state.leases = [AUTOPAY_LEASE]
  state.charges = []
  state.payments = []
  state.chargesUpsertError = null
  state.priorAutopayCheckError = null
  state.debitInputsError = null
  state.voidRecheckError = null
  state.arLedgerPaddingRows = 0
  state.balanceForwards = []
  state.balanceForwardsError = null
  state.reserveRpcError = null
  state.writeBackError = null
  state.rentSchedule = []
  state.recurringCharges = []
  state.concessions = []
  state.scheduleError = null
  state.activation = null
  state.activationError = null
  state.priorChargesError = null
  state.legacyReservation = false
  state.beforeReserve = null
  state.baselinePriorMonth = true
  state.syncError = null
  installDbMock()
  mockStripe.paymentIntents.create.mockResolvedValue({ id: 'pi_auto_1', status: 'processing' })
})

// ---------------------------------------------------------------------------
// POST /api/cron/monthly-billing — autopay idempotency + balance cap (OI-034)
// ---------------------------------------------------------------------------
describe('POST /api/cron/monthly-billing — balance forwards from QuickBooks (0030)', () => {
  // The database refuses any charge dated on or before a lease's live balance-forward cut-off, and
  // the upsert is one statement, so such charges must never enter the batch.
  it('sends the bulk upsert in lease-id order (the same lock order as apply_balance_forwards, 0032 REFUTE-11 D1)', async () => {
    state.leases = [nonAutopayLease('lease_c'), nonAutopayLease('lease_a'), nonAutopayLease('lease_b')]
    const res = await postBilling()
    expect(res.status).toBe(200)
    const ids = state.charges.map(c => c.lease_id)
    expect(ids.length).toBeGreaterThan(2)
    expect(ids).toEqual([...ids].sort())
  })

  it('keeps a frozen lease’s charges out of the batch; other leases still bill; an already-posted one is just skipped', async () => {
    state.leases = [nonAutopayLease('lease_a'), nonAutopayLease('lease_b')]
    state.balanceForwards = [{ lease_id: 'lease_a', as_of: '2026-06-15' }]
    state.charges = [{ lease_id: 'lease_a', idempotency_key: 'auto:lease_a:2026-06-01:rent', amount: 4000, due_date: '2026-06-01' }]
    const res = await postBilling()
    expect(res.status).toBe(200)
    const body = await res.json() as { posted: number; skipped: number; frozenByBalanceForward: number; errorMessages: string[]; errors: number }
    expect(body.errors).toBe(0)
    expect(body.skipped).toBe(1)
    // lease_a keeps only its pre-existing row; lease_b was billed.
    expect(state.charges.filter(c => c.lease_id === 'lease_a')).toHaveLength(1)
    expect(state.charges.some(c => c.lease_id === 'lease_b')).toBe(true)
    expect(body.frozenByBalanceForward).toBeGreaterThan(0)
    expect(body.posted).toBeGreaterThan(0)
    expect(body.errorMessages.join()).not.toMatch(/NOT posted/)
  })

  it('a genuinely new charge before the cut-off is surfaced, never posted', async () => {
    state.leases = [nonAutopayLease('lease_a')]
    state.balanceForwards = [{ lease_id: 'lease_a', as_of: '2026-06-30' }]
    const res = await postBilling()
    const body = await res.json() as { posted: number; errors: number; chargeErrors: number; errorMessages: string[] }
    expect(body.posted).toBe(0)
    // Counted as an error too, so it shows in the run's error count (trigger-billing.ps1 prints every message).
    expect(body.chargeErrors).toBe(1)
    expect(body.errors).toBe(1)
    expect(state.charges.filter(c => c.lease_id === 'lease_a')).toEqual([])
    expect(body.errorMessages.join()).toMatch(/new charge\(s\) dated on or before a lease's balance forward from QuickBooks were NOT posted \(leases: lease_a\)/)
  })

  it('a charge after the cut-off bills normally', async () => {
    state.leases = [nonAutopayLease('lease_a')]
    state.balanceForwards = [{ lease_id: 'lease_a', as_of: '2026-05-31' }]
    const body = await (await postBilling()).json() as { posted: number; frozenByBalanceForward: number }
    expect(body.posted).toBeGreaterThan(0)
    expect(body.frozenByBalanceForward).toBe(0)
  })

  it('if the balance-forward read fails, the batch goes out unfiltered as an error (the database guard is the backstop) and autopay is deferred', async () => {
    state.leases = [AUTOPAY_LEASE]
    state.balanceForwardsError = { message: 'boom' }
    const body = await (await postBilling()).json() as { posted: number; errors: number; remaining: number; errorMessages: string[] }
    expect(body.posted).toBeGreaterThan(0)
    expect(body.errors).toBeGreaterThan(0)
    expect(body.remaining).toBe(1)
    expect(body.errorMessages.join()).toMatch(/balance-forward lookup failed/)
    expect(mockStripe.paymentIntents.create).not.toHaveBeenCalled()
  })

  it('never autopay-debits a month its balance forward covers (it cannot see QuickBooks payments for it)', async () => {
    state.leases = [AUTOPAY_LEASE]
    state.balanceForwards = [{ lease_id: 'lease_1', as_of: '2026-06-01' }]
    // A real auto rent row (source/type/period_start), as the billing run posts it — the variance guard
    // reviews it as this period's monthly auto line.
    state.charges = [{ lease_id: 'lease_1', idempotency_key: 'auto:lease_1:2026-06-01:rent', amount: 5000, due_date: '2026-06-01', type: 'rent', source: 'auto', period_start: '2026-06-01' }]
    const res = await postBilling()
    expect(res.status).toBe(200)
    expect(mockStripe.paymentIntents.create).not.toHaveBeenCalled()
    // A cut-off before the month: autopay runs normally.
    state.balanceForwards = [{ lease_id: 'lease_1', as_of: '2026-05-31' }]
    await postBilling()
    expect(mockStripe.paymentIntents.create).toHaveBeenCalledTimes(1)
  })

  it('checks existing keys in chunks of at most 50 (URL length)', async () => {
    state.leases = Array.from({ length: 60 }, (_, i) => nonAutopayLease(`lease_${String(i).padStart(3, '0')}`))
    state.balanceForwards = state.leases.map((l) => ({ lease_id: l.id as string, as_of: '2026-06-30' }))
    await postBilling()
    const chargesTable = mockFrom.mock.results.map(r => r.value).filter(v => v && typeof v.select === 'function' && v.upsert)
    const keyChunks = chargesTable.flatMap(t => (t.select as ReturnType<typeof vi.fn>).mock.results)
      .map(r => r.value).filter(v => v && v.in && (v.in as ReturnType<typeof vi.fn>).mock?.calls.length)
      .flatMap(v => (v.in as ReturnType<typeof vi.fn>).mock.calls.filter((c: unknown[]) => c[0] === 'idempotency_key').map((c: unknown[]) => (c[1] as string[]).length))
    expect(keyChunks.length).toBeGreaterThan(1)
    expect(Math.max(...keyChunks)).toBeLessThanOrEqual(50)
  })
})

describe('POST /api/cron/monthly-billing', () => {
  it('returns 401 without cron secret', async () => {
    const res = await app.request('/api/cron/monthly-billing', { method: 'POST' }, env)
    expect(res.status).toBe(401)
  })

  // RED 1 — re-run of the same period must not create a second debit
  it('creates only one PaymentIntent across two runs of the same period', async () => {
    const res1 = await postBilling()
    expect(res1.status).toBe(200)
    expect(mockStripe.paymentIntents.create).toHaveBeenCalledTimes(1)

    // Run 2: run 1's payments row (autopay_period stamped) and charge (idempotency_key) both
    // now exist in state, driving the SAME bulk-mock code path run 1 used.
    const res2 = await postBilling()
    expect(res2.status).toBe(200)
    const body2 = await res2.json() as { skipped: number; errors: number }

    expect(mockStripe.paymentIntents.create).toHaveBeenCalledTimes(1)
    expect(body2.errors).toBe(0)
    // charge upsert skip (already-posted idempotency_key) + autopay skip (already collected)
    expect(body2.skipped).toBe(2)
  })

  // RED 2 — deterministic Stripe idempotency key as second argument. Since migration 0031 it is
  // per RESERVATION (autopay:<leaseId>:<periodStart>:<client_request_id>): the reservation row,
  // not the key, is what stops a second run debiting the period, and a key shared across
  // reservations replays the first attempt's error (or rejects changed params) — REFUTE C3/C6.
  it('passes idempotencyKey autopay:<leaseId>:<periodStart>:<reservation client_request_id> to paymentIntents.create', async () => {
    const res = await postBilling()
    expect(res.status).toBe(200)
    const reservation = state.payments.find(p => p.autopay_period === '2026-06-01')
    expect(mockStripe.paymentIntents.create).toHaveBeenCalledWith(
      expect.objectContaining({ amount: 500000, currency: 'usd' }),
      expect.objectContaining({ idempotencyKey: `autopay:lease_1:2026-06-01:${reservation?.client_request_id}` }),
    )
  })

  // RED 3 — fully paid period: no PaymentIntent, lease counted as skipped
  it('skips a lease whose period charges are already fully paid manually', async () => {
    state.payments = [{ lease_id: 'lease_1', amount: 5000, method: 'check' }]

    const res = await postBilling()
    expect(res.status).toBe(200)
    const body = await res.json() as { posted: number; skipped: number; errors: number }

    expect(mockStripe.paymentIntents.create).not.toHaveBeenCalled()
    expect(body.skipped).toBe(1) // the autopay skip (charge upsert posted fresh)
    expect(body.errors).toBe(0)
  })

  it('debits the period again when the check that paid it was returned by the bank (0053)', async () => {
    state.payments = [{ lease_id: 'lease_1', amount: 5000, method: 'check', stripe_status: 'returned', payment_date: '2026-06-02' }]
    expect((await postBilling()).status).toBe(200)
    expect(mockStripe.paymentIntents.create).toHaveBeenCalledWith(expect.objectContaining({ amount: 500000 }), expect.anything())
  })

  // RED 4 — partial manual payment: debit only the outstanding balance
  it('debits min(period charges, outstanding balance) after a partial manual payment', async () => {
    state.payments = [{ lease_id: 'lease_1', amount: 2000, method: 'check' }]

    const res = await postBilling()
    expect(res.status).toBe(200)

    expect(mockStripe.paymentIntents.create).toHaveBeenCalledTimes(1)
    expect(mockStripe.paymentIntents.create).toHaveBeenCalledWith(
      expect.objectContaining({ amount: 300000 }), // $3,000 in cents, not $5,000
      expect.anything(),
    )
  })

  // RED 5 — the balance cap must be PERIOD-scoped, not lifetime (REFUTE finding,
  // 2026-08-03): ar_ledger.balance is a lifetime total. A tenant with old,
  // unresolved arrears who pays THIS period's rent in full manually must not
  // be auto-debited for the old arrears — that's outside what autopay was
  // authorized to collect for this period, and contradicts this file's own
  // "already paid manually must not be re-debited" guarantee.
  it('does not sweep prior-period arrears when the current period is paid in full manually', async () => {
    // Unpaid arrears from a prior period — due_date OUTSIDE the current period (2026-06),
    // so step 3's date-scoped open-charges query must exclude it from periodChargeTotal even
    // though it's the same lease and the same simulated table as the in-period rent charge.
    state.charges = [{ lease_id: 'lease_1', idempotency_key: 'arrears-1', amount: 500, due_date: '2026-04-05' }]
    state.payments = [{ lease_id: 'lease_1', amount: 5000, method: 'check', payment_date: '2026-06-15' }]

    const res = await postBilling()
    expect(res.status).toBe(200)

    // Lifetime balance is still $500 (arrears never collected elsewhere) —
    // proves this is a period-scoping fix, not a "credit balance" false pass.
    expect(ledgerBalanceLease1()).toBe(500)
    expect(mockStripe.paymentIntents.create).not.toHaveBeenCalled()
  })

  // Positive-balance variant of "does not sweep prior-period arrears" above: arrears exist AND
  // are paid off by an out-of-period payment, current-period rent is untouched by either. Full
  // rent must still be debited. NOTE (round-4 review): this does NOT independently kill the
  // unbounded-date-window mutation on its own — under that mutation periodChargeTotal ($5,500)
  // and periodPaid (also picking up the $500 out-of-period payment) both grow by $500 and cancel
  // out, landing on the same $5,000 debit for the wrong reason. The sibling test above ("does not
  // sweep prior-period arrears...") is the one that actually catches that mutation (its lifetime-
  // balance assertion diverges). Kept as a real scenario worth covering, not as mutation coverage.
  it('debits the full current-period rent even with unpaid prior-period arrears and an unrelated out-of-period payment', async () => {
    state.charges = [{ lease_id: 'lease_1', idempotency_key: 'arrears-1', amount: 500, due_date: '2026-04-05' }]
    state.payments = [{ lease_id: 'lease_1', amount: 500, method: 'check', payment_date: '2026-04-10' }] // pays off the arrears, not this period

    const res = await postBilling()
    expect(res.status).toBe(200)

    expect(ledgerBalanceLease1()).toBe(5000) // arrears paid off, only this period's $5,000 rent remains
    expect(mockStripe.paymentIntents.create).toHaveBeenCalledWith(
      expect.objectContaining({ amount: 500000 }), // full $5,000 this-period rent, not $5,500 or $0
      expect.anything(),
    )
  })

  // OI-278 / migration 0016: a VOIDED in-period charge is an audit row, not money owed. The debit is
  // min(periodCharges − periodPaid, arBalance); ar_ledger already excludes voided rows, but with
  // unpaid prior arrears the lifetime cap is loose, so an un-filtered period sum would collect the
  // voided amount as if it were this period's rent. Here: $5,000 rent + $50 voided fee in-period,
  // $500 prior arrears → correct debit $5,000, not $5,050.
  it('does not debit a voided in-period charge even when prior arrears leave headroom under the balance cap', async () => {
    state.charges = [
      { lease_id: 'lease_1', idempotency_key: 'arrears-1', amount: 500, due_date: '2026-04-05' },
      { lease_id: 'lease_1', idempotency_key: 'late_fee_lease_1_2026_06', amount: 50, due_date: '2026-06-02', voided_at: '2026-09-13T12:00:00Z', void_reason: 'OI-278 test' },
    ]

    const res = await postBilling()
    expect(res.status).toBe(200)

    expect(ledgerBalanceLease1()).toBe(5500) // 500 arrears + 5,000 this-period rent; the voided 50 never counts
    expect(mockStripe.paymentIntents.create).toHaveBeenCalledWith(
      expect.objectContaining({ amount: 500000 }), // $5,000 — not $5,050
      expect.anything(),
    )
  })

  // Round-3 review finding #4 (mutation M7): an in-period payment that is 'ach_stripe' but did
  // NOT succeed must not count as paid — only method+status together determine that, not method
  // alone. This fails if `counts` is mutated to ignore stripe_status.
  it('does not credit a failed in-period ACH payment against the current period', async () => {
    state.payments = [{ lease_id: 'lease_1', amount: 5000, method: 'ach_stripe', stripe_status: 'failed', payment_date: '2026-06-10' }]

    const res = await postBilling()
    expect(res.status).toBe(200)

    expect(mockStripe.paymentIntents.create).toHaveBeenCalledWith(
      expect.objectContaining({ amount: 500000 }), // the failed payment must not reduce the debit at all
      expect.anything(),
    )
  })

  // A payment dated OUTSIDE the current period must not count as "this
  // period paid" even though it reduces the lifetime balance — otherwise a
  // payment for an old period would incorrectly suppress this period's debit.
  it('does not credit an out-of-period payment against the current period', async () => {
    state.payments = [{ lease_id: 'lease_1', amount: 5000, method: 'check', payment_date: '2026-05-15' }]

    const res = await postBilling()
    expect(res.status).toBe(200)

    expect(mockStripe.paymentIntents.create).not.toHaveBeenCalled() // lifetime balance is $0 → safety cap still applies
  })

  // Partial in-period payment: the gap must still be collected via autopay.
  it('debits the remaining period balance when the manual payment was in-period but partial', async () => {
    state.payments = [{ lease_id: 'lease_1', amount: 2000, method: 'check', payment_date: '2026-06-10' }]

    const res = await postBilling()
    expect(res.status).toBe(200)

    expect(mockStripe.paymentIntents.create).toHaveBeenCalledTimes(1)
    expect(mockStripe.paymentIntents.create).toHaveBeenCalledWith(
      expect.objectContaining({ amount: 300000 }), // $3,000 remaining on this period
      expect.anything(),
    )
  })

  // Edge: lease with no charges in the period → no $0 PaymentIntent
  it('does not create a PaymentIntent when the lease has no charges in the period', async () => {
    state.leases = [{ ...AUTOPAY_LEASE, base_rent_monthly: 0, cam_estimate_monthly: 0 }]

    const res = await postBilling()
    expect(res.status).toBe(200)
    expect(mockStripe.paymentIntents.create).not.toHaveBeenCalled()
  })

  // Stamping: the recorded payment carries the canonical period + actual amount
  it('records the payment with autopay_period = period start and the debited amount', async () => {
    state.payments = [{ lease_id: 'lease_1', amount: 2000, method: 'check' }]

    const res = await postBilling()
    expect(res.status).toBe(200)

    const autopayRows = state.payments.filter(p => p.method === 'ach_stripe')
    expect(autopayRows).toHaveLength(1)
    expect(autopayRows[0]).toMatchObject({
      lease_id: 'lease_1',
      amount: 3000,
      autopay_period: '2026-06-01',
      stripe_payment_intent_id: 'pi_auto_1',
    })
  })

  // M11 (2026-11-08 audit): the per-lease catch around paymentIntents.create had no test. It is a
  // per-lease failure, NOT a whole-batch failure, so the run still answers 200; the error must be
  // counted, attributed to the right lease, and must not stop the next lease's debit. Since
  // migration 0031 the row is reserved before the call: a non-Stripe error is indeterminate, so
  // lease A's reservation stays pending (in flight), and B's is written back. The definitive /
  // write-back-failure branches are covered in the in-flight describe block at the end.
  it('M11: a Stripe create rejection for lease A is counted and named, and lease B is still debited and recorded', async () => {
    state.leases = [autopayLease('lease_A'), autopayLease('lease_B')]
    mockStripe.paymentIntents.create.mockImplementation(async (params: { metadata: { lease_id: string } }) => {
      if (params.metadata.lease_id === 'lease_A') throw new Error('Your card was declined (bank_account_unusable)')
      return { id: 'pi_B', status: 'processing' }
    })

    const res = await postBilling()
    expect(res.status).toBe(200)
    const body = await res.json() as { autopayErrors: number; errors: number; errorMessages: string[] }
    expect(body.autopayErrors).toBe(1)
    expect(body.errors).toBe(1)
    expect(body.errorMessages).toHaveLength(1)
    expect(body.errorMessages[0]).toMatch(/autopay lease lease_A: .*bank_account_unusable/)
    expect(mockStripe.paymentIntents.create).toHaveBeenCalledTimes(2)
    const recorded = state.payments.filter(p => p.method === 'ach_stripe' && p.stripe_payment_intent_id)
    expect(recorded).toHaveLength(1)
    expect(recorded[0]).toMatchObject({ lease_id: 'lease_B', amount: 5000, autopay_period: '2026-06-01', stripe_payment_intent_id: 'pi_B' })
    expect(state.payments.find(p => p.lease_id === 'lease_A')).toMatchObject({ stripe_status: 'pending', stripe_payment_intent_id: null })
  })

  // -------------------------------------------------------------------------
  // OI-162/#1 regression coverage — round 1: bulk charge posting
  // -------------------------------------------------------------------------

  it('posts charges for a large portfolio in a SINGLE bulk upsert call, not one insert per charge', async () => {
    const N = 150 // comfortably over the ~49-lease point where the O(leases) code broke in production
    state.leases = Array.from({ length: N }, (_, i) => nonAutopayLease(`lease_${i}`, 4000 + i))

    const res = await postBilling()
    expect(res.status).toBe(200)
    const body = await res.json() as { posted: number; skipped: number; errors: number }

    expect(body.posted).toBe(N) // one rent charge per lease, all non-autopay so no CAM/eligibility noise
    expect(body.skipped).toBe(0)
    expect(body.errors).toBe(0)
    // The actual fix: exactly ONE upsert().select() round trip for the whole run, carrying all
    // N charges — not O(N) calls. A hoisted spy proves the call count, not just that the mock
    // object happens to have an 'upsert' key.
    expect(upsertChargesSpy).toHaveBeenCalledTimes(1)
    expect(state.charges).toHaveLength(N)
  })

  it('does not double-post charges on a second run for the same period (bulk idempotency)', async () => {
    state.leases = [nonAutopayLease('lease_a'), nonAutopayLease('lease_b')]

    const res1 = await postBilling()
    const body1 = await res1.json() as { posted: number; skipped: number }
    expect(body1.posted).toBe(2)
    expect(body1.skipped).toBe(0)

    const res2 = await postBilling()
    const body2 = await res2.json() as { posted: number; skipped: number; errors: number }
    expect(body2.posted).toBe(0)
    expect(body2.skipped).toBe(2)
    expect(body2.errors).toBe(0)
    expect(state.charges).toHaveLength(2) // still 2, not 4 — no duplicate rows
  })

  // -------------------------------------------------------------------------
  // PR #42 review finding (CONFIRMED): idempotency_key survives voiding (migration 0016 only
  // ever sets voided_at/void_reason), so the upsert's ignoreDuplicates skip could not tell
  // "already posted and fine" from "the existing row was voided" — indistinguishable from a
  // routine already-posted skip in every count and log line.
  //
  // Auto-reposting a distinct-keyed correction charge was the first design here and was REJECTED
  // on adversarial review: this endpoint has no way to read WHY a charge was voided, so silently
  // re-billing on the next run would just as silently reverse a legitimate void (termination,
  // abatement). The fix instead FLAGS a voided skip (`voidedSkipped` + an errorMessages line) for
  // a human to act on manually — it must never itself create a new charge.
  // -------------------------------------------------------------------------

  it('flags a skip whose existing charge was voided, WITHOUT auto-reposting it', async () => {
    state.leases = [nonAutopayLease('lease_a', 4000)]
    // Pre-existing VOIDED charge occupying the exact key buildMonthlyCharges would generate.
    state.charges = [{
      lease_id: 'lease_a',
      idempotency_key: 'auto:lease_a:2026-06-01:rent',
      amount: 4000,
      due_date: '2026-06-05',
      voided_at: '2026-09-13T12:00:00Z',
      void_reason: 'tenant terminated — legitimate write-off, not a mistake',
    }]

    const res = await postBilling()
    expect(res.status).toBe(200)
    const body = await res.json() as { posted: number; skipped: number; errors: number; voidedSkipped: number; errorMessages: string[] }

    expect(body.voidedSkipped).toBe(1)
    // Never auto-reposted: posted/skipped counts are the ordinary "already exists" shape, and no
    // second row of any kind appears in the table — a legitimate void must not be silently reversed.
    expect(body.posted).toBe(0)
    expect(body.skipped).toBe(1)
    expect(body.errors).toBe(0)
    expect(state.charges).toHaveLength(1) // exactly the original voided row — nothing added
    expect(body.errorMessages.some(m => /VOIDED existing row/.test(m))).toBe(true)

    // Running it again changes nothing — the flag is not itself a mutation, and repeats safely.
    const res2 = await postBilling()
    const body2 = await res2.json() as { voidedSkipped: number }
    expect(body2.voidedSkipped).toBe(1)
    expect(state.charges).toHaveLength(1)
  })

  it('does not flag an ordinary already-posted skip whose existing charge is NOT voided', async () => {
    state.leases = [nonAutopayLease('lease_a', 4000)]
    state.charges = [{
      lease_id: 'lease_a',
      idempotency_key: 'auto:lease_a:2026-06-01:rent',
      amount: 4000,
      due_date: '2026-06-05',
    }]

    const res = await postBilling()
    expect(res.status).toBe(200)
    const body = await res.json() as { posted: number; skipped: number; voidedSkipped: number; errorMessages: string[] }

    expect(body.voidedSkipped).toBe(0)
    expect(body.posted).toBe(0)
    expect(body.skipped).toBe(1)
    expect(body.errorMessages).toEqual([])
    expect(state.charges).toHaveLength(1)
  })

  it('correctly separates voided from non-voided skips within the SAME mixed-lease batch', async () => {
    state.leases = [nonAutopayLease('lease_a', 4000), nonAutopayLease('lease_b', 3000)]
    state.charges = [
      { lease_id: 'lease_a', idempotency_key: 'auto:lease_a:2026-06-01:rent', amount: 4000, due_date: '2026-06-05', voided_at: '2026-09-13T12:00:00Z' },
      { lease_id: 'lease_b', idempotency_key: 'auto:lease_b:2026-06-01:rent', amount: 3000, due_date: '2026-06-05' },
    ]

    const res = await postBilling()
    expect(res.status).toBe(200)
    const body = await res.json() as { posted: number; skipped: number; voidedSkipped: number }

    expect(body.posted).toBe(0)
    expect(body.skipped).toBe(2)
    expect(body.voidedSkipped).toBe(1) // only lease_a's skip is voided
    expect(state.charges).toHaveLength(2) // no rows added for either lease
  })

  it('fails closed (500) when the voided-charge re-check itself fails, rather than silently miscounting a flag', async () => {
    state.leases = [nonAutopayLease('lease_a', 4000)]
    state.charges = [{
      lease_id: 'lease_a',
      idempotency_key: 'auto:lease_a:2026-06-01:rent',
      amount: 4000,
      due_date: '2026-06-05',
    }]
    state.voidRecheckError = { message: 'connection reset' }

    const res = await postBilling()
    expect(res.status).toBe(500)
    const body = await res.json() as { errorMessages: string[]; errors: number }
    expect(body.errorMessages.some(m => /voided-charge re-check failed/.test(m))).toBe(true)
    expect(body.errors).toBeGreaterThan(0)
  })

  it('chunks the voided-charge re-check at IDEMPOTENCY_KEY_CHUNK_SIZE (50), never issuing one over that size', async () => {
    const N = 120 // over the 50-key chunk size
    state.leases = Array.from({ length: N }, (_, i) => nonAutopayLease(`lease_${i}`, 4000))
    // Every lease's rent charge already exists (and is not voided) — all N are skipped, so the
    // re-check must run against the full 120-key set, chunked.
    state.charges = state.leases.map((l) => ({
      lease_id: (l as { id: string }).id,
      idempotency_key: `auto:${(l as { id: string }).id}:2026-06-01:rent`,
      amount: 4000,
      due_date: '2026-06-05',
    }))

    const res = await postBilling()
    expect(res.status).toBe(200)
    const body = await res.json() as { skipped: number; voidedSkipped: number }
    expect(body.skipped).toBe(N)
    expect(body.voidedSkipped).toBe(0)

    const chunkSizes = inIdemRecheckSpy.mock.calls.map((call) => (call[1] as string[]).length)
    expect(chunkSizes.length).toBeGreaterThan(1) // proves chunking happened, not one oversized call
    expect(chunkSizes.every((len) => len <= 50)).toBe(true)
    expect(chunkSizes).toContain(50)
  })

  it('a bulk charge-upsert failure posts ZERO charges portfolio-wide and returns HTTP 500', async () => {
    state.leases = [nonAutopayLease('lease_a'), nonAutopayLease('lease_b')]
    state.chargesUpsertError = { message: 'connection reset' }

    const res = await postBilling()
    const body = await res.json() as { posted: number; chargeErrors: number; errors: number; errorMessages: string[] }

    // Review finding #2: a total charge-posting failure must not look like success.
    expect(res.status).toBe(500)
    expect(body.posted).toBe(0)
    expect(body.chargeErrors).toBe(2) // one per charge in the failed batch
    expect(body.errors).toBe(2)
    expect(body.errorMessages).toHaveLength(1) // ONE aggregated message, not one per lease
    expect(body.errorMessages[0]).toMatch(/bulk charge upsert failed/)
  })

  // Round-5 review finding #2: a charges-bulk-upsert failure must stop autopay processing
  // entirely, not run it against charges known NOT to have been posted. Before this fix, every
  // autopay-eligible lease would compute periodChargeTotal=0 (nothing in the DB), get counted
  // `skipped` ("nothing outstanding to collect") instead of deferred, and `remaining` would read
  // 0 ("nothing left to do") even though the whole portfolio still needs billing.
  it('defers autopay entirely (no DB calls, no Stripe calls) when the charge upsert fails', async () => {
    state.leases = [AUTOPAY_LEASE]
    state.chargesUpsertError = { message: 'connection reset' }

    const res = await postBilling()
    expect(res.status).toBe(500)
    const body = await res.json() as { skipped: number; remaining: number }

    expect(mockStripe.paymentIntents.create).not.toHaveBeenCalled()
    expect(inPaymentsSpy).not.toHaveBeenCalled()
    expect(inChargesSpy).not.toHaveBeenCalled()
    expect(inArLedgerSpy).not.toHaveBeenCalled()
    // The lease is still outstanding, not resolved as "nothing to collect."
    expect(body.skipped).toBe(0)
    expect(body.remaining).toBe(1)
  })

  // -------------------------------------------------------------------------
  // OI-162/#1 regression coverage — round 2 (post-review): bounded, bulk-fetched
  // autopay debit processing, closing the relocated-subrequest-wall finding.
  // -------------------------------------------------------------------------

  it('bulk-checks prior autopay collection for many eligible leases in a SINGLE query', async () => {
    const N = 6 // under AUTOPAY_BATCH_LIMIT so every eligible lease is actually processed
    state.leases = Array.from({ length: N }, (_, i) => autopayLease(`autopay_lease_${i}`))
    // Half already collected this period — must be skipped without a Stripe call.
    state.payments = state.leases.slice(0, 3).map(l => ({
      lease_id: (l as { id: string }).id,
      amount: 5000,
      method: 'ach_stripe',
      stripe_status: 'succeeded',
      autopay_period: '2026-06-01',
    }))

    const res = await postBilling()
    expect(res.status).toBe(200)
    const body = await res.json() as { skipped: number; errors: number }

    // Two bulk .in() calls on 'payments' this run — one for step 2's prior-period pre-check
    // (all 6 eligible leases), one for step 3's period-paid lookup (only the 3 not yet
    // collected) — both O(1) regardless of portfolio size, never one query per lease.
    expect(inPaymentsSpy).toHaveBeenCalledTimes(2)
    expect(mockStripe.paymentIntents.create).toHaveBeenCalledTimes(3) // only the not-yet-collected half
    expect(body.errors).toBe(0)
    expect(body.skipped).toBeGreaterThanOrEqual(3) // at least the 3 already-collected autopay skips
  })

  it('bulk-fetches open-charges, period-paid, and ar_ledger balance ONCE each for a batch of eligible leases', async () => {
    const N = 8
    state.leases = Array.from({ length: N }, (_, i) => autopayLease(`autopay_lease_${i}`))

    const res = await postBilling()
    expect(res.status).toBe(200)
    const body = await res.json() as { errors: number }
    expect(body.errors).toBe(0)

    // Step 3's three debit-input lookups are each ONE bulk .in() call, not one per lease.
    expect(inChargesSpy).toHaveBeenCalledTimes(1)
    expect(inArLedgerSpy).toHaveBeenCalledTimes(1)
    expect(mockStripe.paymentIntents.create).toHaveBeenCalledTimes(N)
  })

  it('bounds autopay debit processing to AUTOPAY_BATCH_LIMIT and reports the remainder', async () => {
    const N = 25 // over the batch limit (8)
    state.leases = Array.from({ length: N }, (_, i) => autopayLease(`autopay_lease_${i}`))

    const res = await postBilling()
    expect(res.status).toBe(200)
    const body = await res.json() as { remaining: number }

    expect(mockStripe.paymentIntents.create).toHaveBeenCalledTimes(8) // AUTOPAY_BATCH_LIMIT (round 3: 10 -> 8)
    expect(body.remaining).toBe(N - 8)
  })

  // Round-4 review finding #1 (CRITICAL): reproduces the exact deadlock the review found —
  // AUTOPAY_BATCH_LIMIT (8) already-fully-paid (zero-debit) leases at the front of the eligible
  // list must NOT occupy the whole batch and starve leases that genuinely need a debit. Before
  // this fix, debit inputs were only bulk-fetched for the first AUTOPAY_BATCH_LIMIT not-yet-
  // collected leases, so a run of zero-debit leases there meant zero Stripe calls AND zero
  // progress on `remaining` every single invocation — the drain loop in trigger-billing.ps1 would
  // never converge. Fixed by resolving every not-yet-collected lease's debit amount first (a
  // bulk fetch over the FULL set, not just a batch), THEN applying the batch limit only to
  // leases that actually need a Stripe call.
  it('does not let a batch-limit\'s worth of already-paid leases starve leases that actually need a debit', async () => {
    const ZERO_DEBIT_COUNT = 8 // == AUTOPAY_BATCH_LIMIT
    const REAL_DEBIT_COUNT = 4
    // Ids prefixed so the zero-debit leases sort first: the handler pages leases ordered by id.
    const zeroDebitLeases = Array.from({ length: ZERO_DEBIT_COUNT }, (_, i) => autopayLease(`a_paid_${i}`))
    const realDebitLeases = Array.from({ length: REAL_DEBIT_COUNT }, (_, i) => autopayLease(`b_owes_${i}`))
    // Zero-debit leases come FIRST in eligibleLeases — the exact ordering that deadlocked round 3.
    state.leases = [...zeroDebitLeases, ...realDebitLeases]
    // Each zero-debit lease's rent is paid in full by check, in-period.
    state.payments = zeroDebitLeases.map(l => ({
      lease_id: (l as { id: string }).id,
      amount: 5000,
      method: 'check',
      payment_date: '2026-06-10',
    }))

    const res = await postBilling()
    expect(res.status).toBe(200)
    const body = await res.json() as { remaining: number; skipped: number }

    // All 4 real-debit leases get processed in this ONE invocation — not starved by the 8
    // zero-debit leases ahead of them in the list.
    expect(mockStripe.paymentIntents.create).toHaveBeenCalledTimes(REAL_DEBIT_COUNT)
    for (const l of realDebitLeases) {
      expect(mockStripe.paymentIntents.create).toHaveBeenCalledWith(
        expect.objectContaining({ customer: (l as { tenants: { stripe_customer_id: string } }).tenants.stripe_customer_id }),
        expect.anything(),
      )
    }
    // Nothing left pending — the 8 zero-debit leases resolved (skipped) and all 4 real-debit
    // leases were processed, all within AUTOPAY_BATCH_LIMIT's Stripe-call budget.
    expect(body.remaining).toBe(0)
    expect(body.skipped).toBeGreaterThanOrEqual(ZERO_DEBIT_COUNT)
  })

  // A declined debit leaves its lease owing, first in id order, so eight of them took every slot of every later call.
  // On Cloudflare's Free plan fewer debits fit one call, so about six were enough.
  it('tries leases whose debit was declined after the ones not tried yet', async () => {
    const declined = Array.from({ length: 9 }, (_, i) => autopayLease(`a_declined_${i}`))
    const good = Array.from({ length: 3 }, (_, i) => autopayLease(`b_good_${i}`))
    state.leases = [...declined, ...good]
    mockStripe.paymentIntents.create.mockImplementation(async (p: { metadata: { lease_id: string } }) => {
      if (p.metadata.lease_id.startsWith('a_')) throw new Stripe.errors.StripeCardError({ type: 'card_error', message: 'declined' } as never)
      return { id: `pi_${p.metadata.lease_id}`, status: 'processing' }
    })
    expect((await (await postBilling()).json() as { remaining: number }).remaining).toBe(4)
    await postBilling()
    expect(state.payments.filter((p) => p.stripe_status === 'processing').map((p) => p.lease_id).sort()).toEqual(['b_good_0', 'b_good_1', 'b_good_2'])
  })

  it('never debits blind: a failed bulk prior-autopay pre-check skips the ENTIRE autopay phase, returns HTTP 500, and reports the full batch as remaining', async () => {
    state.leases = [AUTOPAY_LEASE, { ...AUTOPAY_LEASE, id: 'lease_2', tenants: { id: 't2', stripe_customer_id: 'cus_2' } }]
    state.priorAutopayCheckError = { message: 'timeout' }

    const res = await postBilling()
    const body = await res.json() as { autopayErrors: number; errors: number; errorMessages: string[]; remaining: number }

    expect(res.status).toBe(500)
    expect(mockStripe.paymentIntents.create).not.toHaveBeenCalled()
    expect(body.autopayErrors).toBe(2) // one per eligible lease in the failed batch
    expect(body.errors).toBe(2)
    expect(body.errorMessages).toHaveLength(1) // ONE aggregated message
    expect(body.errorMessages[0]).toMatch(/autopay period pre-check failed/)
    // Round-3 review finding #1: a failed pre-check leaves BOTH eligible leases unprocessed —
    // `remaining` must say so, not silently read 0 (which would look like "nothing left to do").
    expect(body.remaining).toBe(2)
  })

  it('a failed bulk debit-input lookup returns HTTP 500 and adds the whole failed batch back into remaining', async () => {
    state.leases = [AUTOPAY_LEASE, { ...AUTOPAY_LEASE, id: 'lease_2', tenants: { id: 't2', stripe_customer_id: 'cus_2' } }]
    state.debitInputsError = { message: 'connection reset' }

    const res = await postBilling()
    // Round-3 review finding #7: this is the same class of whole-batch failure as the other two
    // (chargesBulkFailed, priorAutopayCheckFailed) — must not report 200 either.
    expect(res.status).toBe(500)
    const body = await res.json() as { autopayErrors: number; errorMessages: string[]; remaining: number }

    expect(mockStripe.paymentIntents.create).not.toHaveBeenCalled()
    expect(body.autopayErrors).toBe(2)
    expect(body.errorMessages.some(m => /autopay input lookup failed/.test(m))).toBe(true)
    // Round-3 review finding #1: the pre-check succeeded (both leases were "not yet collected"
    // and selected into toProcess), but the debit-input lookup for that batch then failed — the
    // whole toProcess batch must be added back into `remaining`, not silently dropped.
    expect(body.remaining).toBe(2)
  })

  it('chunks every bulk .in() query at 100 ids, never issuing one over that size', async () => {
    const N = 150 // over the 100-id chunk size (BULK_QUERY_CHUNK_SIZE)
    state.leases = Array.from({ length: N }, (_, i) => autopayLease(`autopay_lease_${i}`))

    const res = await postBilling()
    expect(res.status).toBe(200)

    // Round-4 review finding #3: the prior version of this test only checked that an 'eq' key
    // existed on the mock's return value, which is true for every .in() call regardless of
    // whether chunking actually happened (removing PRIOR_CHECK_CHUNK_SIZE entirely still passed
    // it). Assert on the ACTUAL argument lengths instead — this call spans both the prior-autopay
    // pre-check (step 2) and the debit-input period-paid lookup (step 3), both chunked via the
    // same fetchChunked helper, so every call's id-array length must be <= 100, and at least one
    // call must genuinely hit the 100-id ceiling (proving chunking happened, not that 150 ids
    // just happened to arrive under some other limit).
    const chunkSizes = inPaymentsSpy.mock.calls
      .filter(call => call[0] === 'lease_id')
      .map(call => (call[1] as string[]).length)
    expect(chunkSizes.length).toBeGreaterThan(0)
    expect(chunkSizes.every(len => len <= 100)).toBe(true)
    expect(chunkSizes).toContain(100)
  })

  it('does not call payments.in() (the prior-autopay bulk check) at all when there are zero autopay-eligible leases', async () => {
    state.leases = [nonAutopayLease('lease_a'), nonAutopayLease('lease_b')]

    const res = await postBilling()
    expect(res.status).toBe(200)

    expect(inPaymentsSpy).not.toHaveBeenCalled()
    expect(inChargesSpy).not.toHaveBeenCalled()
    expect(inArLedgerSpy).not.toHaveBeenCalled()
    expect(mockStripe.paymentIntents.create).not.toHaveBeenCalled()
  })

  it('proves step 1\'s charge posting is what step 3 actually reads (same-run integration)', async () => {
    // A single autopay-eligible lease with NO charges seeded up front — step 1 must post its
    // $5,000 rent charge, and step 3's bulk open-charges query must see that SAME charge (not a
    // hand-set fixture) in order to compute the correct debit amount.
    state.leases = [AUTOPAY_LEASE]

    const res = await postBilling()
    expect(res.status).toBe(200)

    expect(state.charges).toHaveLength(1)
    expect(state.charges[0]).toMatchObject({ lease_id: 'lease_1', amount: 5000 })
    expect(mockStripe.paymentIntents.create).toHaveBeenCalledWith(
      expect.objectContaining({ amount: 500000 }), // the exact charge step 1 just posted, read back by step 3
      expect.anything(),
    )
  })

  // -------------------------------------------------------------------------
  // PostgREST max_rows (1000) — silent truncation. Each test is built so the pre-fix handler
  // does the WRONG money thing against a capped response (bills too few leases, debits twice,
  // over-debits, under-collects), not merely so a length check trips.
  // -------------------------------------------------------------------------
  describe('PostgREST max_rows truncation', () => {
    type Body = { posted: number; remaining: number; autopayErrors: number; errorMessages: string[] }

    it('bills EVERY active lease when the portfolio exceeds one PostgREST page (leases select is paged, not truncated)', async () => {
      // Direction: a truncated leases select drops leases from the run entirely — no rent charge
      // posted and no autopay attempted for them, with a 200 and no error.
      const N = PG_MAX_ROWS + 1
      state.leases = Array.from({ length: N }, (_, i) => nonAutopayLease(`lease_${String(i).padStart(5, '0')}`))

      const res = await postBilling()
      expect(res.status).toBe(200)
      const body = await res.json() as Body

      expect(new Set(state.charges.map(c => c.lease_id)).size).toBe(N)
      expect(body.posted).toBe(N)
      // Keyset-paged, each page within the cap — not one oversized request.
      // Only the billing select (status active/pending); the past-month catch-up report is a separate read.
      const billingPages = (leasesPageSpy.mock.calls as [{ method: string; args: unknown[] }[]][])
        .filter(([calls]) => calls.some(c => c.method === 'in' && (c.args[1] as string[]).includes('active')))
      expect(billingPages).toHaveLength(2)
      for (const [calls] of billingPages) {
        expect(calls.find(c => c.method === 'order')?.args[0]).toBe('id')
        const limit = calls.find(c => c.method === 'limit')
        expect(limit).toBeDefined()
        expect(limit!.args[0] as number).toBeLessThanOrEqual(PG_MAX_ROWS)
      }
    })

    it('fails closed (500, no Stripe call) when the prior-autopay pre-check chunk reaches the row cap — never re-debits a lease whose collection row was cut off', async () => {
      // Direction: WRONG charge. lease_2 was already autopay-collected this period, but its row
      // (still `processing`, as monthly-billing inserts it) sits past row 1000. Truncated, lease_2
      // looks uncollected; its processing payment counts toward neither period-paid nor the
      // ar_ledger balance, so the pre-fix handler debits it a second time.
      const lease1 = autopayLease('lease_1')
      const lease2 = autopayLease('lease_2')
      state.leases = [lease1, lease2]
      state.payments = [
        ...Array.from({ length: PG_MAX_ROWS }, () => ({ lease_id: 'lease_1', amount: 0, method: 'ach_stripe', stripe_status: 'failed', autopay_period: '2026-06-01', payment_date: '2026-05-01' })),
        { lease_id: 'lease_2', amount: 5000, method: 'ach_stripe', stripe_status: 'processing', autopay_period: '2026-06-01', payment_date: '2026-06-01' },
      ]

      const res = await postBilling()
      expect(mockStripe.paymentIntents.create).not.toHaveBeenCalled()
      expect(res.status).toBe(500)
      const body = await res.json() as Body
      expect(body.remaining).toBe(2)
      expect(body.errorMessages.join(' ')).toMatch(/row cap/)
    })

    it('fails closed (500, no Stripe call) when a period-payments chunk reaches the row cap — never over-debits a tenant whose manual payment was cut off', async () => {
      // Direction: WRONG charge. lease_2 paid June by check (row 1001 of the chunk) but carries
      // May arrears, so its ar_ledger balance still covers a full debit. Truncated, the check
      // disappears, June looks unpaid, and the pre-fix handler debits lease_2 $5,000 for a period
      // it already paid — sweeping the arrears via an ACH the tenant never authorized for that.
      state.leases = [autopayLease('lease_1'), autopayLease('lease_2')]
      state.charges = [{ lease_id: 'lease_2', idempotency_key: 'arrears_lease_2_may', amount: 5000, due_date: '2026-05-01' }]
      state.payments = [
        ...Array.from({ length: PG_MAX_ROWS }, () => ({ lease_id: 'lease_1', amount: 1, method: 'ach_stripe', stripe_status: 'failed', payment_date: '2026-06-02' })),
        { lease_id: 'lease_2', amount: 5000, method: 'check', payment_date: '2026-06-03' },
      ]

      const res = await postBilling()
      expect(mockStripe.paymentIntents.create).not.toHaveBeenCalled()
      expect(res.status).toBe(500)
      const body = await res.json() as Body
      expect(body.remaining).toBe(2)
      expect(body.errorMessages.join(' ')).toMatch(/period-payments/)
    })

    it('fails closed (500, lease left in remaining) when an open-charges chunk reaches the row cap — never under-collects from a truncated period total', async () => {
      // Direction: MISSED collection. 1000 $0 in-period charge rows precede this month's rent
      // charge; truncated, the rent charge vanishes, the period total reads $0, and the pre-fix
      // handler resolves lease_1 as "nothing to collect" (200, remaining 0).
      state.charges = Array.from({ length: PG_MAX_ROWS }, (_, i) => ({ lease_id: 'lease_1', idempotency_key: `zero_${i}`, amount: 0, due_date: '2026-06-15' }))

      const res = await postBilling()
      expect(res.status).toBe(500)
      const body = await res.json() as Body
      expect(mockStripe.paymentIntents.create).not.toHaveBeenCalled()
      expect(body.remaining).toBe(1)
      expect(body.errorMessages.join(' ')).toMatch(/open-charges/)
    })

    it('fails closed (500, lease left in remaining) when an ar_ledger balance chunk reaches the row cap', async () => {
      // Direction: MISSED collection. A lease whose balance row is cut off reads balance 0, so
      // min(periodOutstanding, 0) = 0 and the pre-fix handler resolves it as "nothing to collect."
      state.arLedgerPaddingRows = PG_MAX_ROWS

      const res = await postBilling()
      expect(res.status).toBe(500)
      const body = await res.json() as Body
      expect(mockStripe.paymentIntents.create).not.toHaveBeenCalled()
      expect(body.remaining).toBe(1)
      expect(body.errorMessages.join(' ')).toMatch(/ar_ledger/)
    })
  })
})


// ---------------------------------------------------------------------------
// Audit finding billing-ignores-lease-term: monthly billing used to charge every
// status='active' lease regardless of start_date/end_date. A lease past its
// end_date is now EXCLUDED from auto-billing and autopay and surfaced for review
// (holdover terms are a business decision; no holdover rate is invented here).
// ---------------------------------------------------------------------------
describe('monthly-billing: lease term enforcement', () => {
  type TermBody = {
    posted: number; skipped: number; errors: number; errorMessages: string[]
    notStarted: number; expiredUnbilled: number
    leaseExceptions: { lease_id: string; reason: string; start_date: string | null; end_date: string | null }[]
  }

  it('selects end_date for the lease query', async () => {
    await postBilling()
    const calls = leasesPageSpy.mock.calls[0][0] as { method: string; args: unknown[] }[]
    const select = calls.find(c => c.method === 'select')!
    expect(String(select.args[0])).toMatch(/\bend_date\b/)
  })

  it('past-end lease: no charges, no autopay debit, reported as an exception (200, not an error)', async () => {
    state.leases = [{ ...AUTOPAY_LEASE, end_date: '2026-05-31' }]

    const res = await postBilling()
    expect(res.status).toBe(200)
    const body = await res.json() as TermBody

    expect(state.charges).toHaveLength(0)
    expect(mockStripe.paymentIntents.create).not.toHaveBeenCalled()
    expect(body.posted).toBe(0)
    expect(body.errors).toBe(0)
    expect(body.expiredUnbilled).toBe(1)
    expect(body.leaseExceptions).toEqual([
      { lease_id: 'lease_1', reason: 'past_end_date', start_date: '2025-01-01', end_date: '2026-05-31' },
    ])
    expect(body.errorMessages.join(' ')).toMatch(/past its end_date/i)
  })

  it('future-start lease: no charges, no autopay debit, counted as not started (not an exception)', async () => {
    state.leases = [{ ...AUTOPAY_LEASE, start_date: '2026-07-01' }]

    const res = await postBilling()
    expect(res.status).toBe(200)
    const body = await res.json() as TermBody

    expect(state.charges).toHaveLength(0)
    expect(mockStripe.paymentIntents.create).not.toHaveBeenCalled()
    expect(body.notStarted).toBe(1)
    expect(body.leaseExceptions).toEqual([])
    expect(body.errorMessages).toEqual([])
  })

  it('mid-month end: the final month is prorated and autopay debits only the prorated amount', async () => {
    state.leases = [{ ...AUTOPAY_LEASE, end_date: '2026-06-15' }] // 15 of 30 days of $5,000

    const res = await postBilling()
    expect(res.status).toBe(200)

    const rent = state.charges.find(c => c.type === 'rent')!
    expect(rent.amount).toBe(2500)
    expect(mockStripe.paymentIntents.create).toHaveBeenCalledWith(
      expect.objectContaining({ amount: 250000 }),
      expect.anything(),
    )
  })

  it('a lease with an unusable end_date is excluded and surfaced, never billed blind', async () => {
    state.leases = [{ ...AUTOPAY_LEASE, end_date: null }]

    const res = await postBilling()
    const body = await res.json() as TermBody
    expect(state.charges).toHaveLength(0)
    expect(mockStripe.paymentIntents.create).not.toHaveBeenCalled()
    expect(body.leaseExceptions).toEqual([
      { lease_id: 'lease_1', reason: 'invalid_term_dates', start_date: '2025-01-01', end_date: null },
    ])
  })

  it('in-term leases in the same run are billed normally alongside an excluded one', async () => {
    state.leases = [
      { ...autopayLease('lease_a'), end_date: '2030-12-31' },
      { ...nonAutopayLease('lease_b'), end_date: '2026-04-30' },
    ]

    const res = await postBilling()
    expect(res.status).toBe(200)
    const body = await res.json() as TermBody
    expect(state.charges.map(c => c.lease_id)).toEqual(['lease_a'])
    expect(body.expiredUnbilled).toBe(1)
    expect(body.leaseExceptions.map(e => e.lease_id)).toEqual(['lease_b'])
    expect(mockStripe.paymentIntents.create).toHaveBeenCalledTimes(1)
  })
})

// ---------------------------------------------------------------------------
// 2026-11-12 audit finding 1 (autopay-ignores-inflight-portal-ach): a portal ACH still
// 'pending'/'processing' is money already moving. ar_ledger and the period-paid sum count ACH
// only once it is 'succeeded', so before migration 0031 the cron debited the same rent again.
// ---------------------------------------------------------------------------
describe('monthly-billing: in-flight portal ACH (audit 2026-11-12 #1)', () => {
  const portalRow = (amount: number, status: 'pending' | 'processing', payment_date: string): PaymentRow => ({
    id: `pay_portal_${amount}_${payment_date}`, lease_id: 'lease_1', amount, method: 'ach_stripe',
    stripe_status: status, stripe_payment_intent_id: 'pi_portal_1', payment_date,
    client_request_id: '11111111-1111-4111-8111-111111111111',
  })

  it('does not debit a tenant whose in-period portal ACH for the full rent is still processing', async () => {
    state.payments = [portalRow(5000, 'processing', '2026-06-01')]

    const res = await postBilling()
    expect(res.status).toBe(200)
    const body = await res.json() as { skipped: number; errors: number }
    expect(mockStripe.paymentIntents.create).not.toHaveBeenCalled()
    expect(body.errors).toBe(0)
    expect(body.skipped).toBe(1) // the autopay skip (the charge upsert posted fresh)
  })

  it('debits only the remainder when an in-period portal ACH for part of the rent is still pending', async () => {
    state.payments = [portalRow(2000, 'pending', '2026-06-02')]

    const res = await postBilling()
    expect(res.status).toBe(200)
    expect(mockStripe.paymentIntents.create).toHaveBeenCalledTimes(1)
    expect(mockStripe.paymentIntents.create).toHaveBeenCalledWith(
      expect.objectContaining({ amount: 300000 }),
      expect.anything(),
    )
  })

  it('caps the debit at the balance net of ALL in-flight ACH (a prepayment dated last month still processing)', async () => {
    // Paid on May 30 for June's rent; still processing on June 1. Out of period, so it never
    // reduces the period outstanding — but the balance it is paying down is the same $5,000.
    state.payments = [portalRow(5000, 'processing', '2026-05-30')]

    const res = await postBilling()
    expect(res.status).toBe(200)
    expect(mockStripe.paymentIntents.create).not.toHaveBeenCalled()
  })

  it('writes the autopay row BEFORE calling Stripe, and stamps its client_request_id into the PaymentIntent metadata', async () => {
    let seenAtCall: PaymentRow | undefined
    mockStripe.paymentIntents.create.mockImplementation(async () => {
      const row = state.payments.find(p => p.lease_id === 'lease_1' && p.autopay_period === '2026-06-01')
      seenAtCall = row ? { ...row } : undefined
      return { id: 'pi_auto_1', status: 'processing' }
    })

    const res = await postBilling()
    expect(res.status).toBe(200)
    expect(seenAtCall).toMatchObject({ stripe_status: 'pending', stripe_payment_intent_id: null, amount: 5000 })
    const [params, opts] = mockStripe.paymentIntents.create.mock.calls[0] as [{ amount: number; metadata: Record<string, string> }, { idempotencyKey: string }]
    expect(params.amount).toBe(500000)
    expect(params.metadata.client_request_id).toBe(seenAtCall?.client_request_id)
    expect(opts.idempotencyKey).toBe(`autopay:lease_1:2026-06-01:${seenAtCall?.client_request_id}`)
    // Written back onto the SAME row, not a second insert.
    const rows = state.payments.filter(p => p.method === 'ach_stripe')
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ stripe_payment_intent_id: 'pi_auto_1', stripe_status: 'processing', autopay_period: '2026-06-01' })
  })

  it('debits the amount the reservation returned, not the pre-filter estimate', async () => {
    // The bulk pre-filter cannot see an in-flight row dated outside the period; the reservation
    // (under the lock) can. $5,000 rent + $1,000 prior arrears; a $3,000 portal payment from May
    // is still processing → balance net of in-flight = $3,000, so that is the most autopay takes.
    state.charges = [{ lease_id: 'lease_1', idempotency_key: 'arrears-1', amount: 1000, due_date: '2026-04-05' }]
    state.payments = [portalRow(3000, 'processing', '2026-05-28')]

    const res = await postBilling()
    expect(res.status).toBe(200)
    expect(mockStripe.paymentIntents.create).toHaveBeenCalledWith(expect.objectContaining({ amount: 300000 }), expect.anything())
  })

  it('a concurrent run that already reserved the period is skipped without a Stripe call', async () => {
    const base = mockRpc.getMockImplementation()!
    mockRpc.mockImplementation(async (fn: string, args: unknown) => fn === 'reserve_autopay_payment'
      ? ({ data: { outcome: 'existing', payment_id: 'pay_other', stripe_payment_intent_id: null, stripe_status: 'pending', amount_cents: 500000 }, error: null })
      : base(fn, args))

    const res = await postBilling()
    expect(res.status).toBe(200)
    const body = await res.json() as { skipped: number; errors: number }
    expect(mockStripe.paymentIntents.create).not.toHaveBeenCalled()
    expect(body.errors).toBe(0)
    expect(body.skipped).toBe(1)
  })

  it('never calls Stripe when the reservation RPC fails, names the lease, counts it in remaining and answers 500', async () => {
    // REFUTE C5(b): no debit attempt was made, so the lease is still outstanding — `remaining`
    // must say so (trigger-billing.ps1 loops on it), and an unknown-state failure is never a 200.
    state.reserveRpcError = { code: 'XX000', message: 'function reserve_autopay_payment does not exist' }

    const res = await postBilling()
    const body = await res.json() as { autopayErrors: number; remaining: number; errorMessages: string[] }
    expect(mockStripe.paymentIntents.create).not.toHaveBeenCalled()
    expect(res.status).toBe(500)
    expect(body.autopayErrors).toBe(1)
    expect(body.remaining).toBe(1)
    expect(body.errorMessages[0]).toMatch(/autopay lease lease_1: reservation failed/)
  })

  // A Stripe stand-in that honours idempotency keys the way Stripe does: the same key with the
  // same params replays the stored result (or error); the same key with DIFFERENT params is
  // rejected with StripeIdempotencyError. `first` decides the outcome of the first request per key.
  function stripeHonouringIdempotency(first: (params: Record<string, unknown>, n: number) => unknown) {
    const seen = new Map<string, { params: string; outcome: { ok: unknown } | { err: unknown } }>()
    let n = 0
    mockStripe.paymentIntents.create.mockImplementation(async (params: Record<string, unknown>, opts: { idempotencyKey: string }) => {
      const key = opts.idempotencyKey
      const p = JSON.stringify(params)
      const prior = seen.get(key)
      if (prior) {
        if (prior.params !== p) throw new Stripe.errors.StripeIdempotencyError({ type: 'idempotency_error', message: 'Keys for idempotent requests can only be used with the same parameters they were first used with.' } as never)
        if ('err' in prior.outcome) throw prior.outcome.err
        return prior.outcome.ok
      }
      n++
      try {
        const ok = first(params, n)
        seen.set(key, { params: p, outcome: { ok } })
        return ok
      } catch (err) {
        seen.set(key, { params: p, outcome: { err } })
        throw err
      }
    })
  }

  // Audit 2026-11-23 MED (autopay-no-absolute-ceiling): the portal refuses > $50,000, but autopay
  // debited whatever reserve_autopay_payment returned -- a rent mistyped with extra digits was billed
  // and debited off-session in the same run.
  function reserveWithAmount(cents: number) {
    const base = mockRpc.getMockImplementation()!
    mockRpc.mockImplementation(async (fn: string, args: unknown) => {
      const r = await base(fn, args) as { data: { outcome: string; payment_id?: string; amount_cents?: number } | null }
      if (fn === 'reserve_autopay_payment' && r.data?.outcome === 'reserved') {
        const row = state.payments.find(p => p.id === r.data!.payment_id)!
        row.amount = cents / 100
        r.data.amount_cents = cents
      }
      return r
    })
  }

  it('never debits above the payment ceiling: no Stripe call, the reservation is released, the run reports it', async () => {
    reserveWithAmount(5_000_001)
    const res = await postBilling()
    const body = await res.json() as { autopayErrors: number; errorMessages: string[] }
    expect(mockStripe.paymentIntents.create).not.toHaveBeenCalled()
    expect(body.autopayErrors).toBe(1)
    expect(body.errorMessages.join(' | ')).toMatch(/autopay lease lease_1: .*exceeds the \$50,000 autopay ceiling/)
    const rows = state.payments.filter(p => p.method === 'ach_stripe')
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ stripe_status: 'failed', autopay_period: null })
  })

  it('debits an amount exactly at the payment ceiling', async () => {
    reserveWithAmount(5_000_000)
    mockStripe.paymentIntents.create.mockResolvedValue({ id: 'pi_at_ceiling', status: 'processing' })
    await postBilling()
    expect(mockStripe.paymentIntents.create).toHaveBeenCalledWith(expect.objectContaining({ amount: 5_000_000 }), expect.anything())
  })

  it('a definitive Stripe rejection releases the reservation (failed, period freed) and a later run really retries', async () => {
    stripeHonouringIdempotency((_p, n) => {
      if (n === 1) throw new Stripe.errors.StripeInvalidRequestError({ type: 'invalid_request_error', message: 'No such payment_method: pm_bank_1' } as never)
      return { id: 'pi_retry', status: 'processing' }
    })

    const res = await postBilling()
    const body = await res.json() as { autopayErrors: number; errorMessages: string[] }
    expect(body.autopayErrors).toBe(1)
    const released = state.payments.filter(p => p.method === 'ach_stripe')
    expect(released).toHaveLength(1)
    expect(released[0]).toMatchObject({ stripe_status: 'failed', autopay_period: null })
    expect(ledgerBalanceLease1()).toBe(5000) // a failed row neither pays nor stays in flight

    // Next run: the period is free again, re-reserves, and Stripe accepts the new attempt.
    const res2 = await postBilling()
    expect(res2.status).toBe(200)
    expect((await res2.json() as { autopayErrors: number }).autopayErrors).toBe(0)
    const live = state.payments.filter(p => p.autopay_period === '2026-06-01')
    expect(live).toHaveLength(1)
    expect(live[0]).toMatchObject({ stripe_payment_intent_id: 'pi_retry', stripe_status: 'processing' })
  })

  it('a deterministic decline repeated on every run never leaves a stuck pending row (REFUTE C6)', async () => {
    stripeHonouringIdempotency(() => {
      throw new Stripe.errors.StripeCardError({ type: 'card_error', message: 'The bank account is unusable', payment_intent: { id: `pi_declined_${Math.random()}` } } as never)
    })

    for (let i = 0; i < 3; i++) await postBilling()
    const rows = state.payments.filter(p => p.method === 'ach_stripe')
    expect(rows.every(p => p.stripe_status === 'failed' && p.autopay_period === null)).toBe(true)
    expect(rows.filter(p => p.stripe_status === 'pending')).toHaveLength(0)
  })

  it('a "definitive" error class whose PaymentIntent is already processing is treated as indeterminate (row not released)', async () => {
    mockStripe.paymentIntents.create.mockRejectedValueOnce(
      new Stripe.errors.StripeCardError({ type: 'card_error', message: 'odd', payment_intent: { id: 'pi_live', status: 'processing' } } as never),
    )
    await postBilling()
    expect(state.payments.filter(p => p.method === 'ach_stripe')).toMatchObject([{ stripe_status: 'pending', autopay_period: '2026-06-01' }])
    await postBilling()
    expect(mockStripe.paymentIntents.create).toHaveBeenCalledTimes(1)
  })

  it('a rate-limit error is indeterminate (the first attempt may have run): reservation stays pending', async () => {
    mockStripe.paymentIntents.create.mockRejectedValueOnce(new Stripe.errors.StripeRateLimitError({ type: 'rate_limit_error', message: 'Too many requests' } as never))

    await postBilling()
    expect(state.payments.filter(p => p.method === 'ach_stripe')).toMatchObject([{ stripe_status: 'pending', autopay_period: '2026-06-01' }])
  })

  it('a prior period\'s catch-up autopay dated inside this period is NOT counted as this period\'s payment (REFUTE C5a)', async () => {
    // May's autopay ran late, on June 2: autopay_period 2026-05-01, payment_date 2026-06-02.
    // It pays May's rent. June's rent is still owed, whether May's debit is processing or settled.
    for (const status of ['processing', 'succeeded'] as const) {
      vi.clearAllMocks(); installDbMock()
      mockStripe.paymentIntents.create.mockResolvedValue({ id: 'pi_june', status: 'processing' })
      state.charges = [{ lease_id: 'lease_1', idempotency_key: 'may-rent', amount: 5000, due_date: '2026-05-01' }]
      state.payments = [{ id: 'pay_may', lease_id: 'lease_1', amount: 5000, method: 'ach_stripe', stripe_status: status, stripe_payment_intent_id: 'pi_may', autopay_period: '2026-05-01', payment_date: '2026-06-02' }]

      const res = await postBilling()
      expect(res.status).toBe(200)
      expect(mockStripe.paymentIntents.create).toHaveBeenCalledWith(expect.objectContaining({ amount: 500000 }), expect.anything())
    }
  })

  it('an indeterminate Stripe failure leaves the reservation pending (in flight), so no later run debits again', async () => {
    mockStripe.paymentIntents.create.mockRejectedValueOnce(new Stripe.errors.StripeConnectionError({ message: 'socket hang up' } as never))

    const res = await postBilling()
    const body = await res.json() as { autopayErrors: number; errorMessages: string[] }
    expect(body.autopayErrors).toBe(1)
    expect(body.errorMessages[0]).toMatch(/autopay lease lease_1: .*socket hang up.*left pending/)
    const rows = state.payments.filter(p => p.method === 'ach_stripe')
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ stripe_status: 'pending', stripe_payment_intent_id: null, autopay_period: '2026-06-01' })

    await postBilling()
    expect(mockStripe.paymentIntents.create).toHaveBeenCalledTimes(1)
  })

  it('a failed write-back after a successful debit is reported with the PaymentIntent and the reservation id', async () => {
    mockStripe.paymentIntents.create.mockResolvedValue({ id: 'pi_orphan', status: 'processing' })
    state.writeBackError = { code: 'XX000', message: 'internal error' }

    const res = await postBilling()
    expect(res.status).toBe(200)
    const body = await res.json() as { autopayErrors: number; errorMessages: string[] }
    expect(body.autopayErrors).toBe(1)
    expect(body.errorMessages[0]).toMatch(/autopay lease lease_1: payment pi_orphan created but not written back to reservation pay_res_\d+: internal error/)
    // The reservation row is the recoverable trace: still pending, still blocking a second debit.
    expect(state.payments.filter(p => p.method === 'ach_stripe')).toMatchObject([{ stripe_status: 'pending', autopay_period: '2026-06-01' }])
  })
})

// ---------------------------------------------------------------------------
// Lease abstraction Phase 7: billing reads the 0020 schedule; activation; variance guard; dry run.
// ---------------------------------------------------------------------------
describe('monthly-billing: lease schedule (Phase 7)', () => {
  type Body = {
    posted: number; errors: number; chargeErrors: number; autopayErrors: number; remaining: number; errorMessages: string[]
    leaseExceptions: { lease_id: string; reason: string; code?: string; detail?: string }[]
    autopayHeld: { lease_id: string; reason: string }[]
  }
  const rentRow = (id: string, lease_id: string, effective_start: string, effective_end: string, base_rent_monthly: number | string, superseded_at: string | null = null) =>
    ({ id, lease_id, effective_start, effective_end, base_rent_monthly, superseded_at })
  const rentOf = (lease: string) => state.charges.filter(c => c.lease_id === lease && c.type === 'rent')

  it('bills the schedule row in effect, not leases.base_rent_monthly', async () => {
    state.leases = [nonAutopayLease('lease_s', 4000)]
    state.rentSchedule = [rentRow('r1', 'lease_s', '2025-01-01', '2026-05-31', 4000), rentRow('r2', 'lease_s', '2026-06-01', '2030-12-31', 4120)]
    const res = await postBilling()
    expect(res.status).toBe(200)
    expect(rentOf('lease_s').map(c => c.amount)).toEqual([4120])
  })

  it('reads every schedule table, keyset-paged, superseded rows included', async () => {
    await postBilling()
    const tables = scheduleSelectSpy.mock.calls.map(c => c[0]).sort()
    expect(tables).toEqual(['lease_concessions', 'lease_recurring_charges', 'lease_rent_schedule'])
    for (const [, cols] of scheduleSelectSpy.mock.calls) expect(String(cols)).toMatch(/\bsuperseded_at\b/)
  })

  it('a full abatement month posts no rent and debits nothing', async () => {
    state.rentSchedule = [rentRow('r1', 'lease_1', '2025-01-01', '2030-12-31', 5000)]
    state.concessions = [{ id: 'c1', lease_id: 'lease_1', charge_type: 'rent', period_start: '2026-06-01', period_end: '2026-06-30', kind: 'full_waiver', value: null, reason: 'Free rent', clause_ref: '§4.3', superseded_at: null }]
    const res = await postBilling()
    expect(res.status).toBe(200)
    expect(rentOf('lease_1')).toEqual([])
    expect(mockStripe.paymentIntents.create).not.toHaveBeenCalled()
  })

  it('a 50% abatement bills half with the reason in the description (string NUMERICs coerced)', async () => {
    state.leases = [nonAutopayLease('lease_s', 4000)]
    state.rentSchedule = [rentRow('r1', 'lease_s', '2025-01-01', '2030-12-31', '4000.00')]
    state.concessions = [{ id: 'c1', lease_id: 'lease_s', charge_type: 'rent', period_start: '2026-06-01', period_end: '2026-06-30', kind: 'pct', value: '0.5', reason: 'Half rent', clause_ref: '§4.3', superseded_at: null }]
    await postBilling()
    expect(rentOf('lease_s').map(c => [c.amount, c.description])).toEqual([[2000, 'Rent – June 2026 (abatement: Half rent, §4.3)']])
  })

  it('a schedule gap bills nothing and debits nothing for that lease, and is reported (200)', async () => {
    state.leases = [AUTOPAY_LEASE, nonAutopayLease('lease_ok')]
    state.rentSchedule = [rentRow('r1', 'lease_1', '2025-01-01', '2026-05-31', 5000)]
    const res = await postBilling()
    expect(res.status).toBe(200)
    const body = await res.json() as Body
    expect(state.charges.filter(c => c.lease_id === 'lease_1')).toEqual([])
    expect(rentOf('lease_ok')).toHaveLength(1)
    expect(mockStripe.paymentIntents.create).not.toHaveBeenCalled()
    expect(body.leaseExceptions).toEqual([expect.objectContaining({ lease_id: 'lease_1', reason: 'schedule_exception', code: 'schedule_gap' })])
    expect(body.errorMessages.join(' ')).toMatch(/schedule that cannot bill/)
  })

  it('a superseded-only schedule fails closed instead of billing the flat rent (plan §5a item 3)', async () => {
    state.rentSchedule = [rentRow('r1', 'lease_1', '2025-01-01', '2030-12-31', 5000, '2026-05-20T00:00:00Z')]
    const body = await (await postBilling()).json() as Body
    expect(state.charges).toEqual([])
    expect(body.leaseExceptions[0]).toMatchObject({ reason: 'schedule_exception', code: 'schedule_missing_rent' })
  })

  it("an 'all' + fixed_amount concession is refused (plan §5a item 6)", async () => {
    state.rentSchedule = [rentRow('r1', 'lease_1', '2025-01-01', '2030-12-31', 5000)]
    state.concessions = [{ id: 'c1', lease_id: 'lease_1', charge_type: 'all', period_start: '2026-06-01', period_end: '2026-06-30', kind: 'fixed_amount', value: 100, reason: 'x', clause_ref: null, superseded_at: null }]
    const body = await (await postBilling()).json() as Body
    expect(state.charges).toEqual([])
    expect(body.leaseExceptions[0]).toMatchObject({ code: 'invalid_row' })
  })

  it('a failed schedule read posts ZERO charges, defers autopay, and answers 500', async () => {
    state.leases = [AUTOPAY_LEASE, nonAutopayLease('lease_ok')]
    state.scheduleError = { message: 'boom' }
    const res = await postBilling()
    expect(res.status).toBe(500)
    const body = await res.json() as Body
    expect(upsertChargesSpy).not.toHaveBeenCalled()
    expect(state.charges).toEqual([])
    expect(mockStripe.paymentIntents.create).not.toHaveBeenCalled()
    expect(body.errorMessages.join(' ')).toMatch(/schedule lookup failed/)
  })

  it('REFUTE C4 (R1): a failed schedule read counts the autopay lease in remaining and autopayErrors', async () => {
    state.scheduleError = { message: 'boom' }
    const body = await (await postBilling()).json() as Body
    expect(body.remaining).toBe(1)
    expect(body.autopayErrors).toBe(1)
  })
})

describe('monthly-billing: autopay variance guard (Phase 7)', () => {
  type Body = { remaining: number; autopayHeld: { lease_id: string; reason: string }[]; errorMessages: string[] }
  const priorRent = (amount: number, extra: Record<string, unknown> = {}) => state.charges.push({
    lease_id: 'lease_1', idempotency_key: 'auto:lease_1:2026-05-01:rent', amount, due_date: '2026-05-05', period_start: '2026-05-01', type: 'rent', source: 'auto', ...extra,
  })
  const paidMay = () => state.payments.push({ lease_id: 'lease_1', amount: 5000, method: 'check', payment_date: '2026-05-03' })
  beforeEach(() => { state.baselinePriorMonth = false })

  it('holds the debit when the rent moved >15% unexplained by the lease inputs; the charge still posts', async () => {
    state.leases = [{ ...AUTOPAY_LEASE, base_rent_monthly: 6000 }]
    priorRent(5000); paidMay()
    const res = await postBilling()
    expect(res.status).toBe(200)
    const body = await res.json() as Body
    expect(state.charges.some(c => c.idempotency_key === 'auto:lease_1:2026-06-01:rent' && c.amount === 6000)).toBe(true)
    expect(mockStripe.paymentIntents.create).not.toHaveBeenCalled()
    expect(body.autopayHeld).toEqual([{ lease_id: 'lease_1', reason: expect.stringMatching(/15%/) }])
    expect(body.remaining).toBe(0)
  })

  it('debits a step the approved schedule explains', async () => {
    state.rentSchedule = [
      { id: 'r1', lease_id: 'lease_1', effective_start: '2025-01-01', effective_end: '2026-05-31', base_rent_monthly: 5000, superseded_at: null },
      { id: 'r2', lease_id: 'lease_1', effective_start: '2026-06-01', effective_end: '2030-12-31', base_rent_monthly: 6000, superseded_at: null },
    ]
    priorRent(5000); paidMay()
    const body = await (await postBilling()).json() as Body
    expect(body.autopayHeld).toEqual([])
    expect(mockStripe.paymentIntents.create).toHaveBeenCalledWith(expect.objectContaining({ amount: 600000 }), expect.anything())
  })

  it('a prior month whose charges were all voided is a $0 baseline (held), not a missing one', async () => {
    priorRent(5000, { voided_at: '2026-05-10T00:00:00Z' })
    const body = await (await postBilling()).json() as Body
    expect(body.autopayHeld.map(h => h.lease_id)).toEqual(['lease_1'])
    expect(mockStripe.paymentIntents.create).not.toHaveBeenCalled()
  })

  it('REFUTE C5 (R2): checks what the debit will draw on — a stale posted amount is held even after the lease is corrected', async () => {
    priorRent(5000); paidMay()
    // An earlier run posted June at $50,000 and its debit was held; the lease row is then corrected to $5,000.
    state.charges.push({ lease_id: 'lease_1', idempotency_key: 'auto:lease_1:2026-06-01:rent', amount: 50000, due_date: '2026-06-05', period_start: '2026-06-01', type: 'rent', source: 'auto' })
    const body = await (await postBilling()).json() as Body
    expect(body.autopayHeld.map(h => h.lease_id)).toEqual(['lease_1'])
    expect(mockStripe.paymentIntents.create).not.toHaveBeenCalled()
  })

  it('REFUTE C5 (R3): no baseline last month is held when the lease was already in term', async () => {
    const body = await (await postBilling()).json() as Body
    expect(body.autopayHeld).toEqual([{ lease_id: 'lease_1', reason: expect.stringMatching(/no monthly auto charge/) }])
    expect(mockStripe.paymentIntents.create).not.toHaveBeenCalled()
  })

  it('REFUTE round 3: the first app-billed month after a QuickBooks cutover is held once (no baseline), whatever was keyed', async () => {
    state.leases = [{ ...AUTOPAY_LEASE, base_rent_monthly: 50000 }]
    state.balanceForwards = [{ lease_id: 'lease_1', as_of: '2026-05-31' }]
    const body = await (await postBilling()).json() as Body
    expect(body.autopayHeld.map(h => h.lease_id)).toEqual(['lease_1'])
    expect(mockStripe.paymentIntents.create).not.toHaveBeenCalled()
  })

  it('no baseline is fine for a lease whose term began this period', async () => {
    state.leases = [{ ...AUTOPAY_LEASE, start_date: '2026-06-01' }]
    const body = await (await postBilling()).json() as Body
    expect(body.autopayHeld).toEqual([])
    expect(mockStripe.paymentIntents.create).toHaveBeenCalledTimes(1)
  })

  it('a failed variance read defers ALL autopay, counts it remaining, and answers 500 (charges still post)', async () => {
    state.priorChargesError = { message: 'down' }
    const res = await postBilling()
    expect(res.status).toBe(500)
    const body = await res.json() as Body
    expect(mockStripe.paymentIntents.create).not.toHaveBeenCalled()
    expect(body.remaining).toBe(1)
    expect(state.charges.some(c => c.idempotency_key === 'auto:lease_1:2026-06-01:rent')).toBe(true)
  })
})

// Audit 2026-12-10 (ora-pm #1, HIGH): the variance guard compared only this period's monthly auto lines,
// but reserve_autopay_payment() (0031) debited EVERY non-voided charge due in the period. Decision
// (Gabriel, 2026-12-10): autopay takes rent only. 0038 narrows the reservation to the reviewed lines;
// manual charges, CAM true-ups and late fees stay on the ledger. The cron releases any reservation that
// counts more than the guard judged (0038 not yet applied, or any drift).
describe('monthly-billing: autopay debits only the monthly lines the variance check reviewed', () => {
  type Body = { remaining: number; autopayHeld: { lease_id: string; reason: string }[]; errorMessages: string[] }
  const priorRent = () => state.charges.push({
    lease_id: 'lease_1', idempotency_key: 'auto:lease_1:2026-05-01:rent', amount: 5000, due_date: '2026-05-05', period_start: '2026-05-01', type: 'rent', source: 'auto',
  })
  const paidMay = () => state.payments.push({ lease_id: 'lease_1', amount: 5000, method: 'check', payment_date: '2026-05-03' })
  const extra = (key: string, amount: number, more: Record<string, unknown> = {}) => state.charges.push({
    lease_id: 'lease_1', idempotency_key: key, amount, due_date: '2026-06-10', charge_date: '2026-06-02', period_start: '2026-06-02', type: 'other', source: 'manual', ...more,
  })
  const debitedOnce = (cents: number) => {
    expect(mockStripe.paymentIntents.create).toHaveBeenCalledTimes(1)
    expect(mockStripe.paymentIntents.create).toHaveBeenCalledWith(expect.objectContaining({ amount: cents }), expect.anything())
  }
  beforeEach(() => { state.baselinePriorMonth = false; priorRent(); paidMay() })

  it('a mis-keyed $40,000 manual charge due this period is NOT debited: autopay takes the $5,000 rent only', async () => {
    extra('manual:1', 40000)
    const body = await (await postBilling()).json() as Body
    expect(body.autopayHeld).toEqual([])
    debitedOnce(500000)
    expect(state.charges.some(c => c.idempotency_key === 'manual:1' && (c.voided_at ?? null) === null)).toBe(true) // stays on the ledger
  })

  it.each([
    ['an approved CAM true-up (manual)', { type: 'cam_true_up' }],
    ['an AUTO late fee for this period', { type: 'late_fee', source: 'auto', period_start: '2026-06-01' }],
    ['a manual rent line', { type: 'rent' }],
    ['an auto monthly line stamped for another period', { type: 'cam_estimate', source: 'auto', period_start: '2026-04-01' }],
  ])('%s due this period is left for manual collection; the rent still debits', async (_label, more) => {
    extra('x:1', 1800, more)
    const body = await (await postBilling()).json() as Body
    expect(body.autopayHeld).toEqual([])
    debitedOnce(500000)
  })

  it('REFUTE C5: rent already paid + an extra due resolves in the pre-filter — no reservation call, no batch slot, nothing remaining', async () => {
    extra('manual:1', 40000)
    state.payments.push({ lease_id: 'lease_1', amount: 5000, method: 'check', payment_date: '2026-06-02' })
    const body = await (await postBilling()).json() as Body & { skipped: number }
    expect(mockRpc.mock.calls.filter(([fn]) => fn === 'reserve_autopay_payment')).toEqual([])
    expect(mockStripe.paymentIntents.create).not.toHaveBeenCalled()
    expect(body.remaining).toBe(0)
  })

  it('a charge posted between the variance check and the reservation is not debited', async () => {
    state.beforeReserve = () => { extra('manual:race', 40000) }
    const body = await (await postBilling()).json() as Body
    expect(body.autopayHeld).toEqual([])
    debitedOnce(500000)
  })

  it('code deployed before 0038: a reservation counting extras is released, never sent to Stripe, and the lease is held', async () => {
    state.legacyReservation = true
    extra('manual:1', 40000)
    const body = await (await postBilling()).json() as Body
    expect(mockStripe.paymentIntents.create).not.toHaveBeenCalled()
    expect(body.autopayHeld).toEqual([{ lease_id: 'lease_1', reason: expect.stringMatching(/counted \$45000\.00 .* reviewed \$5000\.00 .*0038/) }])
    const reserved = state.payments.filter(p => p.method === 'ach_stripe')
    expect(reserved).toHaveLength(1)
    expect(reserved[0]).toEqual(expect.objectContaining({ stripe_status: 'failed', autopay_period: null }))
  })

  it('code deployed before 0038, no extras due: the legacy reservation equals the reviewed total and debits normally', async () => {
    state.legacyReservation = true
    const body = await (await postBilling()).json() as Body
    expect(body.autopayHeld).toEqual([])
    debitedOnce(500000)
  })

  it('a reservation that reports no period total is released (fail closed)', async () => {
    const origRpc = mockRpc.getMockImplementation()!
    mockRpc.mockImplementation(async (fn: string, args: Parameters<typeof reserveAutopayStandIn>[0] & { p_dry_run?: boolean }) => {
      const r = await origRpc(fn, args)
      if (fn === 'reserve_autopay_payment' && r.data && (r.data as { outcome: string }).outcome === 'reserved') {
        const { period_charges_cents: _drop, ...rest } = r.data as Record<string, unknown>
        return { data: rest, error: null }
      }
      return r
    })
    const body = await (await postBilling()).json() as Body
    expect(mockStripe.paymentIntents.create).not.toHaveBeenCalled()
    expect(body.autopayHeld.map(h => h.lease_id)).toEqual(['lease_1'])
  })
})

describe('monthly-billing: pending → active (Phase 7)', () => {
  type Body = { leaseExceptions: { lease_id: string; reason: string; code?: string }[]; errorMessages: string[] }
  afterEach(() => { vi.useRealTimers() })
  const at = (iso: string) => { vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(new Date(`${iso}T12:00:00Z`)) }

  it('selects active AND pending leases', async () => {
    await postBilling()
    const calls = leasesPageSpy.mock.calls[0][0] as { method: string; args: unknown[] }[]
    expect(calls.find(c => c.method === 'in')!.args).toEqual(['status', ['active', 'pending']])
    expect(String(calls.find(c => c.method === 'select')!.args[0])).toMatch(/\bstatus\b/)
  })

  it('calls activate_pending_leases with today, live', async () => {
    at('2026-06-01')
    await postBilling()
    expect(mockRpc).toHaveBeenCalledWith('activate_pending_leases', { p_today: '2026-06-01', p_dry_run: false, p_as_of: '2026-06-01' })
  })

  it('a pending lease starting later this month bills its prorated days but is never autopay-debited', async () => {
    at('2026-06-01')
    state.leases = [{ ...AUTOPAY_LEASE, status: 'pending', start_date: '2026-06-16' }]
    const res = await postBilling()
    expect(res.status).toBe(200)
    expect(state.charges.map(c => c.amount)).toEqual([2500])
    expect(mockStripe.paymentIntents.create).not.toHaveBeenCalled()
  })

  it('a pending lease the activation step activated bills as active', async () => {
    at('2026-06-01')
    state.leases = [{ ...AUTOPAY_LEASE, status: 'pending', start_date: '2026-06-01' }]
    state.activation = { activated: [{ lease_id: 'lease_1', unit_id: 'u', start_date: '2026-06-01', prior_lease_id: null }], blocked: [], dry_run: false }
    await postBilling()
    expect(state.charges.map(c => c.amount)).toEqual([5000])
  })

  it('a started pending lease the activation step blocked is not billed and is surfaced', async () => {
    at('2026-06-20')
    state.leases = [{ ...AUTOPAY_LEASE, status: 'pending', start_date: '2026-06-01' }]
    state.activation = { activated: [], blocked: [{ lease_id: 'lease_1', unit_id: 'u', reason: 'unit_has_active_lease', blocking_lease_id: 'old', blocking_end_date: '2027-12-31' }], dry_run: false }
    const res = await postBilling()
    expect(res.status).toBe(200)
    const body = await res.json() as Body
    expect(state.charges).toEqual([])
    expect(body.leaseExceptions).toEqual([expect.objectContaining({ lease_id: 'lease_1', reason: 'pending_not_activated', code: 'unit_has_active_lease' })])
  })

  it('REFUTE C8b: activation runs as of the billing month start, so a catch-up run bills the prior tenant to its end AND the successor from its start', async () => {
    at('2026-06-20')
    state.leases = [
      { ...nonAutopayLease('lease_old', 3000), unit_id: 'u1', end_date: '2026-06-15' },
      { ...nonAutopayLease('lease_new', 3000), unit_id: 'u1', status: 'pending', start_date: '2026-06-16' },
    ]
    const res = await postBilling()
    expect(res.status).toBe(200)
    expect(mockRpc).toHaveBeenCalledWith('activate_pending_leases', { p_today: '2026-06-20', p_dry_run: false, p_as_of: '2026-06-01' })
    expect(state.charges.map(c => [c.lease_id, c.amount]).sort()).toEqual([['lease_new', 1500], ['lease_old', 1500]])
  })

  it('REFUTE C8a (R4): a pending lease overlapping another lease on its unit is never billed and is surfaced', async () => {
    at('2026-06-01')
    state.leases = [
      { ...nonAutopayLease('lease_cur', 4000), unit_id: 'u1' },
      { ...nonAutopayLease('lease_new', 3000), unit_id: 'u1', status: 'pending', start_date: '2026-06-16' },
    ]
    const res = await postBilling()
    expect(res.status).toBe(200)
    const body = await res.json() as Body
    expect(state.charges.map(c => c.lease_id)).toEqual(['lease_cur'])
    expect(body.leaseExceptions).toEqual([expect.objectContaining({ lease_id: 'lease_new', reason: 'pending_overlaps_unit_lease' })])
  })

  it('REFUTE round 2 (C8b residual): a catch-up run for a past month reports leases closed out since, with days in that month', async () => {
    at('2026-07-20')
    state.leases = [
      { ...nonAutopayLease('lease_P', 3000), unit_id: 'u1', status: 'expired', end_date: '2026-06-14' },
      { ...nonAutopayLease('lease_S', 3000), unit_id: 'u1', start_date: '2026-06-15' },
    ]
    const res = await postBilling()
    expect(res.status).toBe(200)
    const body = await res.json() as Body
    expect(state.charges.map(c => c.lease_id)).toEqual(['lease_S'])
    expect(body.leaseExceptions).toEqual([expect.objectContaining({ lease_id: 'lease_P', reason: 'closed_in_period_not_billed', code: 'expired' })])
  })

  it('a current-month run does not run the catch-up check', async () => {
    at('2026-06-01')
    state.leases = [{ ...nonAutopayLease('lease_P', 3000), status: 'expired', end_date: '2026-06-14' }]
    const body = await (await postBilling()).json() as Body
    expect(body.leaseExceptions).toEqual([])
  })

  it('an activation failure answers 500, bills active leases, and does not bill started pending ones', async () => {
    at('2026-06-20')
    state.leases = [nonAutopayLease('lease_a'), { ...nonAutopayLease('lease_p'), status: 'pending', start_date: '2026-06-01' }]
    state.activationError = { message: 'missing function' }
    const res = await postBilling()
    expect(res.status).toBe(500)
    expect(state.charges.map(c => c.lease_id)).toEqual(['lease_a'])
  })
})

describe('monthly-billing: ?dryRun=1 (Phase 7)', () => {
  type Dry = {
    dryRun: boolean
    leases: { lease_id: string; path: string; total: number; legacy_total: number; autopay: boolean; charges: { idempotency_key: string; amount: number }[] }[]
  }
  const dry = (q = 'dryRun=1') => app.request(`/api/cron/monthly-billing?year=2026&month=6&${q}`, { method: 'POST', headers: { Authorization: 'Bearer test' } }, env)

  it('writes nothing: no activation, no charge, no reservation, no Stripe call', async () => {
    state.leases = [AUTOPAY_LEASE, nonAutopayLease('lease_2')]
    const res = await dry()
    expect(res.status).toBe(200)
    expect(upsertChargesSpy).not.toHaveBeenCalled()
    expect(state.charges).toEqual([])
    expect(state.payments).toEqual([])
    expect(mockRpc).toHaveBeenCalledWith('activate_pending_leases', expect.objectContaining({ p_dry_run: true }))
    expect(mockRpc).not.toHaveBeenCalledWith('reserve_autopay_payment', expect.anything())
    expect(mockStripe.paymentIntents.create).not.toHaveBeenCalled()
  })

  it("lists each lease's charges next to what flat billing would post", async () => {
    state.leases = [nonAutopayLease('lease_2', 4000), AUTOPAY_LEASE]
    state.rentSchedule = [{ id: 'r1', lease_id: 'lease_2', effective_start: '2025-01-01', effective_end: '2030-12-31', base_rent_monthly: 4120, superseded_at: null }]
    const body = await (await dry()).json() as Dry
    expect(body.dryRun).toBe(true)
    const byId = Object.fromEntries(body.leases.map(l => [l.lease_id, l]))
    expect(byId.lease_2).toMatchObject({ path: 'schedule', total: 4120, legacy_total: 4000, autopay: false })
    expect(byId.lease_1).toMatchObject({ path: 'legacy', total: 5000, legacy_total: 5000, autopay: true })
    expect(byId.lease_1.charges[0].idempotency_key).toBe('auto:lease_1:2026-06-01:rent')
  })

  it('does not sync lease display amounts in a dry run; a live run does', async () => {
    await dry()
    expect(mockRpc).not.toHaveBeenCalledWith('sync_scheduled_lease_amounts', expect.anything())
    await postBilling()
    expect(mockRpc).toHaveBeenCalledWith('sync_scheduled_lease_amounts', { p_as_of: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/) })
  })

  it('a display-sync failure is reported but billing proceeds (200)', async () => {
    state.syncError = { message: 'nope' }
    const res = await postBilling()
    expect(res.status).toBe(200)
    expect(((await res.json()) as { errorMessages: string[] }).errorMessages.join(' ')).toMatch(/display sync failed/)
    expect(state.charges.length).toBeGreaterThan(0)
  })

  it('rejects any dryRun value other than 0 or 1', async () => {
    expect((await dry('dryRun=true')).status).toBe(400)
    expect(upsertChargesSpy).not.toHaveBeenCalled()
  })
})

// ---------------------------------------------------------------------------
// OI-390: the billing period is bounded server-side. Anyone holding CRON_SECRET (or able to
// dispatch monthly-billing-backup.yml) could otherwise post rent/CAM charges for any future
// period onto every active lease, which autopay would then debit. The period must be the current
// or previous America/New_York month; an older one needs allow_backfill=1 and is capped at 12
// months back; a future one is always refused.
// ---------------------------------------------------------------------------
describe('monthly-billing: billing period bound (OI-390)', () => {
  const bill = (q: string) => app.request(`/api/cron/monthly-billing?${q}`, { method: 'POST', headers: { Authorization: 'Bearer test' } }, env)
  const nowIs = (iso: string) => vi.setSystemTime(new Date(iso))

  it('bills the current ET month', async () => {
    expect((await bill('year=2026&month=6')).status).toBe(200)
  })

  it('bills the previous ET month (catch-up after a missed run)', async () => {
    expect((await bill('year=2026&month=5')).status).toBe(200)
  })

  it('bills the previous month across a year boundary', async () => {
    nowIs('2027-01-10T16:00:00Z')
    expect((await bill('year=2026&month=12')).status).toBe(200)
  })

  it.each([
    ['next month', 'year=2026&month=7'],
    ['next year', 'year=2027&month=6'],
    ['far future', 'year=9999&month=1'],
  ])('refuses a future period (%s) and writes nothing', async (_l, q) => {
    const res = await bill(q)
    expect(res.status).toBe(400)
    expect(upsertChargesSpy).not.toHaveBeenCalled()
    expect(mockStripe.paymentIntents.create).not.toHaveBeenCalled()
  })

  it('refuses a future period even with allow_backfill=1', async () => {
    expect((await bill('year=2026&month=7&allow_backfill=1')).status).toBe(400)
    expect(upsertChargesSpy).not.toHaveBeenCalled()
  })

  it('refuses a period older than the previous month without allow_backfill', async () => {
    const res = await bill('year=2026&month=4')
    expect(res.status).toBe(400)
    expect(upsertChargesSpy).not.toHaveBeenCalled()
  })

  it('bills an older period with allow_backfill=1', async () => {
    expect((await bill('year=2026&month=4&allow_backfill=1')).status).toBe(200)
  })

  it('caps backfill at 12 months back', async () => {
    expect((await bill('year=2025&month=6&allow_backfill=1')).status).toBe(200)
    expect((await bill('year=2025&month=5&allow_backfill=1')).status).toBe(400)
    expect((await bill('year=1999&month=1&allow_backfill=1')).status).toBe(400)
  })

  it.each([
    ['allow_backfill=true', 'year=2026&month=4&allow_backfill=true'],
    ['allow_backfill=0', 'year=2026&month=4&allow_backfill=0'],
  ])('only allow_backfill=1 opens a backfill (%s refused)', async (_l, q) => {
    expect((await bill(q)).status).toBe(400)
  })

  it.each([
    ['trailing junk on year', 'year=2026abc&month=6'],
    ['trailing junk on month', 'year=2026&month=6x'],
    ['decimal month', 'year=2026&month=6.5'],
    ['negative year', 'year=-2026&month=6'],
    ['month 0', 'year=2026&month=0'],
    ['month 13', 'year=2026&month=13'],
    ['empty year', 'year=&month=6'],
  ])('rejects a malformed period (%s)', async (_l, q) => {
    expect((await bill(q)).status).toBe(400)
    expect(upsertChargesSpy).not.toHaveBeenCalled()
  })

  // The Worker runs in UTC. 03:00Z on Dec 1 is still Nov 30 in New York, so December is a
  // FUTURE period at that instant and November is the current one.
  it('uses the America/New_York month, not the UTC month', async () => {
    nowIs('2026-12-01T03:00:00Z')
    expect((await bill('year=2026&month=12')).status).toBe(400)
    expect((await bill('year=2026&month=11')).status).toBe(200)
  })

  it('defaults an omitted year/month to the current ET month', async () => {
    nowIs('2026-12-01T03:00:00Z')
    const res = await app.request('/api/cron/monthly-billing', { method: 'POST', headers: { Authorization: 'Bearer test' } }, env)
    expect(res.status).toBe(200)
    const body = await res.json() as { year: number; month: number }
    expect([body.year, body.month]).toEqual([2026, 11])
  })
})
