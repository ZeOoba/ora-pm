// Owner funds (0045): request schemas, percentages, the largest-remainder split, the affiliate pair report
// and the member capital report. FINANCIAL-DECISION CODE (refute-gated). The database makes and checks the
// recorded split (owner_split); splitCents mirrors it so the two can be tested against each other.
import { z } from 'zod'
import { isoDate, positiveDollars, reason, uuid } from './deposits'
import { parseCents } from './gl'

/** 100% in units of 0.000001%. */
export const FULL_SHARE = 100_000_000

/** "33.333333" percent to exact units; null when malformed, zero, over 100 or finer than six decimals. */
export function parsePercent(input: string): number | null {
  const m = /^(\d{1,3})(?:\.(\d{1,6}))?$/.exec(input.trim())
  if (!m) return null
  const units = Number(m[1]) * 1_000_000 + Number((m[2] ?? '').padEnd(6, '0'))
  return units > 0 && units <= FULL_SHARE ? units : null
}
export function formatPercent(units: number): string {
  const s = `${Math.floor(units / 1_000_000)}.${String(units % 1_000_000).padStart(6, '0')}`
  return s.replace(/\.?0+$/, '')
}

/** Whole cents by share; leftover cents to the largest remainders, then the larger share, then the lower id. */
export function splitCents(cents: number, shares: { member_id: string; share_units: number }[]): { member_id: string; cents: number }[] {
  const total = shares.reduce((s, x) => s + x.share_units, 0)
  if (total !== FULL_SHARE) throw new Error('shares must add up to 100%')
  const parts = shares.map((s) => {
    const x = BigInt(cents) * BigInt(s.share_units)
    return { ...s, base: Number(x / BigInt(FULL_SHARE)), rem: Number(x % BigInt(FULL_SHARE)) }
  })
  const left = cents - parts.reduce((s, p) => s + p.base, 0)
  const order = [...parts].sort((a, b) => b.rem - a.rem || b.share_units - a.share_units || (a.member_id < b.member_id ? -1 : 1))
  const extra = new Set(order.slice(0, left).map((p) => p.member_id))
  return parts.map((p) => ({ member_id: p.member_id, cents: p.base + (extra.has(p.member_id) ? 1 : 0) }))
}

export const MemberSchema = z.object({ name: z.string().trim().min(1).max(200) }).strict()

export const OwnershipSchema = z.object({
  entity_id: uuid,
  effective_from: isoDate,
  shares: z.array(z.object({
    member_id: uuid,
    percent: z.string().max(12).transform((s, ctx) => {
      const u = parsePercent(s)
      if (u === null) { ctx.addIssue({ code: 'custom', message: 'Enter a percentage above 0 and up to 100, with at most six decimals' }); return z.NEVER }
      return u
    }),
  }).strict()).min(1).max(200),
}).strict().superRefine((o, ctx) => {
  if (new Set(o.shares.map((s) => s.member_id)).size !== o.shares.length) ctx.addIssue({ code: 'custom', path: ['shares'], message: 'A member is listed twice' })
  const total = o.shares.reduce((s, x) => s + (x.percent as number), 0)
  if (total !== FULL_SHARE) ctx.addIssue({ code: 'custom', path: ['shares'], message: `Percentages add up to ${formatPercent(total)}, not 100` })
})

export const OWNER_ROLES = ['due_from_affiliates', 'due_to_affiliates', 'member_contributions', 'member_distributions'] as const
export const OwnerAccountsSchema = z.object({
  entity_id: uuid,
  roles: z.object({
    due_from_affiliates: uuid.optional(), due_to_affiliates: uuid.optional(), member_contributions: uuid.optional(), member_distributions: uuid.optional(),
  }).strict().refine((r) => Object.values(r).some(Boolean), 'Choose at least one account'),
}).strict()

const side = z.object({ entity_id: uuid, account_id: uuid }).strict()
/** A zero is allowed here (a member who gets nothing); the total must still match. */
const splits = z.array(z.object({
  member_id: uuid,
  amount: z.string().max(20).transform((s, ctx) => {
    const c = parseCents(s)
    if (c === null) { ctx.addIssue({ code: 'custom', message: 'Enter a dollar amount with at most two decimals' }); return z.NEVER }
    return c
  }),
}).strict()).min(1).max(200)
const common = {
  id: uuid, transfer_date: isoDate, amount: positiveDollars,
  reference: z.string().trim().max(100).nullish(), memo: z.string().trim().max(500).nullish(),
  splits: splits.optional(), split_reason: reason.optional(),
}
export const TransferSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('intercompany'), treatment: z.enum(['loan', 'repayment', 'equity']), from: side, to: side, ...common }).strict(),
  z.object({ kind: z.literal('distribution'), from: side, ...common }).strict(),
  z.object({ kind: z.literal('contribution'), to: side, ...common }).strict(),
]).superRefine((t, ctx) => {
  if (t.kind === 'intercompany' && t.from.entity_id === t.to.entity_id) ctx.addIssue({ code: 'custom', path: ['to'], message: 'Choose two different companies' })
  if (t.splits && !t.split_reason) ctx.addIssue({ code: 'custom', path: ['split_reason'], message: 'Say why this split differs from the ownership percentages' })
  if (!t.splits && t.split_reason) ctx.addIssue({ code: 'custom', path: ['splits'], message: 'A reason needs the member amounts it explains' })
  if (t.splits) {
    if (new Set(t.splits.map((s) => s.member_id)).size !== t.splits.length) ctx.addIssue({ code: 'custom', path: ['splits'], message: 'A member is listed twice' })
    if (t.splits.reduce((s, x) => s + (x.amount as number), 0) !== t.amount) ctx.addIssue({ code: 'custom', path: ['splits'], message: 'The member amounts do not add up to the total' })
  }
})
export type Transfer = z.infer<typeof TransferSchema>

const dollarsOrZero = z.string().max(20).transform((s, ctx) => {
  const c = parseCents(s)
  if (c === null) { ctx.addIssue({ code: 'custom', message: 'Enter a dollar amount with at most two decimals' }); return z.NEVER }
  return c
})
export const AffiliateOpeningSchema = z.object({
  entity_id: uuid,
  rows: z.array(z.object({ counterparty_id: uuid, due_from: dollarsOrZero, due_to: dollarsOrZero }).strict()
    .refine((r) => (r.due_from as number) + (r.due_to as number) > 0, 'Enter an amount')).max(200),
}).strict().refine((o) => new Set(o.rows.map((r) => r.counterparty_id)).size === o.rows.length, 'A company is listed twice')
  .refine((o) => !o.rows.some((r) => r.counterparty_id === o.entity_id), 'A company cannot owe itself')

export type Position = { entity_id: string; counterparty_id: string; due_from_cents: number; due_to_cents: number }
export type AffiliatePair = { a: string; b: string; a_says_cents: number; b_says_cents: number; difference_cents: number }

/**
 * One row per pair, from each company's own books: a_says = what A's books show B owing A (negative: A owes B),
 * b_says = the same from B's books. They must add to zero.
 */
export function affiliatePairs(positions: Position[]): AffiliatePair[] {
  const pairs = new Map<string, AffiliatePair>()
  for (const p of positions) {
    const first = p.entity_id < p.counterparty_id
    const [a, b] = first ? [p.entity_id, p.counterparty_id] : [p.counterparty_id, p.entity_id]
    const row = pairs.get(`${a}|${b}`) ?? { a, b, a_says_cents: 0, b_says_cents: 0, difference_cents: 0 }
    const net = p.due_from_cents - p.due_to_cents
    if (first) row.a_says_cents += net
    else row.b_says_cents += net
    row.difference_cents = row.a_says_cents + row.b_says_cents
    pairs.set(`${a}|${b}`, row)
  }
  return [...pairs.values()].filter((p) => p.a_says_cents !== 0 || p.b_says_cents !== 0)
}

export type CapitalRow = { entity_id: string; member_id: string; year: number; contributions_cents: number; distributions_cents: number }
export type CapitalLedgerRow = { entity_id: string; year: number; contributions_cents: number; distributions_cents: number; same_account: boolean }
export type CapitalCheck = { entity_id: string; year: number; report_contributions_cents: number; report_distributions_cents: number; ledger_contributions_cents: number; ledger_distributions_cents: number; same_account: boolean; ties: boolean }

/** The member report against the equity accounts, per company and year. One shared account ties on the net only. */
export function capitalChecks(rows: CapitalRow[], ledger: CapitalLedgerRow[]): CapitalCheck[] {
  const out = new Map<string, CapitalCheck>()
  const at = (entity_id: string, year: number) => {
    const k = `${entity_id}|${year}`
    let c = out.get(k)
    if (!c) out.set(k, (c = { entity_id, year, report_contributions_cents: 0, report_distributions_cents: 0, ledger_contributions_cents: 0, ledger_distributions_cents: 0, same_account: false, ties: false }))
    return c
  }
  for (const r of rows) { const c = at(r.entity_id, r.year); c.report_contributions_cents += r.contributions_cents; c.report_distributions_cents += r.distributions_cents }
  for (const l of ledger) { const c = at(l.entity_id, l.year); c.ledger_contributions_cents += l.contributions_cents; c.ledger_distributions_cents += l.distributions_cents; c.same_account ||= l.same_account }
  for (const c of out.values()) {
    c.ties = c.same_account
      ? c.report_contributions_cents - c.report_distributions_cents === c.ledger_contributions_cents - c.ledger_distributions_cents
      : c.report_contributions_cents === c.ledger_contributions_cents && c.report_distributions_cents === c.ledger_distributions_cents
  }
  return [...out.values()].sort((a, b) => b.year - a.year || (a.entity_id < b.entity_id ? -1 : 1))
}
