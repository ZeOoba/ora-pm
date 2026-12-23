// Adds to an invented portfolio what the first generator did not make: lenders' escrow histories, loans known only by
// their amortization schedule, and leasing commissions. Changes the papers and the truth together, by its own sums.
// Used only for testing. Shares nothing with the engine but types.
import { createHash } from 'node:crypto'
import type { CompanyInput, Fact, Paper } from '../../server/lib/rebuild/facts'
import type { World } from './generator'

const plus = (d: string, n: number) => new Date(Date.parse(`${d}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10)
const range = (a: string, b: string) => { const out: string[] = []; for (let m = a; m <= b;) { out.push(m); const [y, mm] = m.split('-').map(Number); m = new Date(Date.UTC(y, mm, 1)).toISOString().slice(0, 7) } return out }
const pick = (s: string, n: number) => parseInt(createHash('sha256').update(s).digest('hex').slice(0, 8), 16) % n
const money = (c: number) => `${c < 0 ? '-' : ''}$${Math.floor(Math.abs(c) / 100).toLocaleString('en-US')}.${String(Math.abs(c) % 100).padStart(2, '0')}`
const quote = (f: object) => Object.entries(f).filter(([k]) => k.endsWith('_cents')).map(([k, v]) => `${k.replace('_cents', '')} ${money(v as number)}`).join(' ')
type F = Record<string, unknown> & { type: string }

const ASSET = 'Deferred Leasing Costs'
const EXPENSE = 'Leasing Cost Amortization'

export function withExtras(w: World): World {
  const truth: World['truth'] = new Map([...w.truth].map(([c, ms]) => [c, new Map([...ms].map(([m, b]) => [m, new Map(b)]))]))
  let papers = [...w.papers]
  const make = (c: string, kind: string, name: string, from: string, to: string, facts: F[], subject?: string): Paper => {
    const id = `${c}-${kind}-${name}`
    const [document, sha256] = [`${id}.pdf`, createHash('sha256').update(`${w.seed}:extra:${id}`).digest('hex')]
    return { format: 'rebuild-facts/1', id, kind, company: c, ...(subject ? { subject } : {}), document, sha256, period_start: from, period_end: to, status: 'readable', facts: facts.map((f, i) => ({ ...f, id: `f${i + 1}`, source: { document, sha256, page: 1 + Math.floor(i / 20), quote: quote(f) } })) as unknown as Fact[] } as Paper
  }
  const again = (f: Fact): Fact => ({ ...f, source: { ...f.source, quote: quote(f) } })
  const companies = w.setup.companies.map((c): CompanyInput => {
    const key = (s: string) => `${w.seed}|${c.id}|${s}`
    const type = new Map<string, string>([...c.accounts.map((a) => [a.name, a.type] as const), [EXPENSE, 'expense']])
    const move = (date: string, account: string, cents: number) => {
      for (const [m, b] of truth.get(c.id)!) if (m >= date.slice(0, 7)) {
        const a = ['income', 'expense'].includes(type.get(account)!) && m.slice(0, 4) > date.slice(0, 4) ? c.roles!.retained_earnings! : account
        const n = (b.get(a) ?? 0) + cents
        if (n) b.set(a, n); else b.delete(a)
      }
    }

    // ── The lender's escrow history, one a year, in place of the escrow lines on the monthly statements ──
    const loan = c.loans?.[0]
    const statements = papers.filter((p) => p.company === c.id && p.kind === 'loan_statement')
    const style = pick(key('escrow'), 4)
    if (loan?.escrow_account && statements.length && style < 2) {
      const all = statements.flatMap((p) => p.facts)
      for (const y of [...new Set(statements.map((p) => p.period_start.slice(0, 4)))]) {
        const own = statements.filter((p) => p.period_start.startsWith(y))
        const facts = own.flatMap((p) => p.facts.flatMap((f): F[] => (f.type === 'loan_payment' && f.escrow_cents ? [{ type: 'escrow_deposit', date: f.date, amount_cents: f.escrow_cents }]
          : f.type === 'escrow_payment' ? [{ type: 'escrow_payment', date: f.date, payee: f.payee, category: f.category, amount_cents: f.amount_cents }]
            : f.type === 'loan_balance' && f.escrow_cents !== undefined ? [{ type: 'loan_balance', date: f.date, escrow_cents: f.escrow_cents }] : [])))
        papers.push(make(c.id, 'loan_statement', `escrow-${y}`, own[0].period_start, own[own.length - 1].period_end, facts, loan.key))
      }
      if (style === 0) {
        // No statement was kept for this loan: only its schedule and the escrow history speak of it.
        let i = 0
        papers = papers.filter((p) => !statements.includes(p))
        papers.push(make(c.id, 'amortization_schedule', 'plan', statements[0].period_start, statements[statements.length - 1].period_end, all.flatMap((f): F[] => {
          if (f.type !== 'loan_payment') return []
          const after = all.filter((x) => x.type === 'loan_balance')[i++] as Extract<Fact, { type: 'loan_balance' }>
          return [{ type: 'scheduled_payment', date: f.date, total_cents: f.principal_cents + f.interest_cents, principal_cents: f.principal_cents, interest_cents: f.interest_cents, balance_cents: after.principal_cents }]
        }), loan.key))
      } else papers = papers.map((p) => (!statements.includes(p) ? p : { ...p, facts: p.facts.filter((f) => f.type !== 'escrow_payment').map((f) => { if (f.type !== 'loan_balance') return f; const { escrow_cents: _e, ...rest } = f; return again(rest as Fact) }) }))
    }

    // ── A leasing commission, paid by the company, for a lease whose dates are on the lease ──
    const leases = papers.filter((p) => p.company === c.id && p.kind === 'lease')
    if (!leases.length || pick(key('commission'), 2)) return c
    const lease = leases[pick(key('lease'), leases.length)]
    const rent = lease.facts.find((f): f is Extract<Fact, { type: 'lease_charge' }> => f.type === 'lease_charge')!
    const months = range(rent.from.slice(0, 7), rent.to.slice(0, 7))
    const cents = 150_000 + pick(key('amount'), 900_000)
    const billed = plus(rent.from, 3 + pick(key('billed'), 40))
    const paid = plus(billed, 4 + pick(key('paid'), 20))
    if (paid.slice(0, 7) > w.setup.through) return c
    const accrual = c.basis === 'accrual'
    type.set(ASSET, 'asset')
    papers = papers.map((p) => {
      if (p === lease) { const f = { type: 'lease_term', tenant: rent.tenant, from: rent.from, to: rent.to }; return { ...p, facts: [...p.facts, { ...f, id: `f${p.facts.length + 1}`, source: { ...rent.source, quote: `lease ${rent.from} to ${rent.to}` } } as unknown as Fact] } }
      if (p.company !== c.id || p.kind !== 'bank_statement' || p.period_end < paid) return p
      const facts = p.facts.map((f) => (f.type === 'bank_balance' && (f.when === 'closing' || p.period_start > paid) ? again({ ...f, amount_cents: f.amount_cents - cents }) : f))
      if (p.period_start > paid) return { ...p, facts }
      const line = { type: 'bank_transaction', date: paid, amount_cents: -cents, description: 'CHECK 88 TALLGRASS BROKERAGE' }
      facts.splice(facts.length - 1, 0, { ...line, id: 'commission', source: { ...p.facts[0].source, quote: quote(line) } } as unknown as Fact)
      return { ...p, facts }
    })
    papers.push(make(c.id, 'invoice', 'commission', billed, billed, [{ type: 'bill', vendor: 'Tallgrass Brokerage', invoice_no: 'TB-88', date: billed, amount_cents: cents, category: 'leasing_commission', description: 'Leasing commission', tenant: rent.tenant }]))
    const booked = accrual ? billed : paid
    move(booked, ASSET, cents)
    if (accrual) { move(billed, 'Accounts Payable', -cents); move(paid, 'Accounts Payable', cents) }
    move(paid, 'Operating Checking', -cents)
    const shares = months.length > 12 ? months : [booked.slice(0, 7)]
    shares.forEach((m, i) => {
      const part = Math.floor(cents / shares.length) + (i < cents % shares.length ? 1 : 0)
      const on = m < booked.slice(0, 7) ? booked : `${m}-15`
      move(on, ASSET, -part); move(on, EXPENSE, part)
    })
    return { ...c, accounts: [...c.accounts, { name: ASSET, type: 'asset' }, { name: EXPENSE, type: 'expense' }], categories: { ...c.categories, leasing_commission: ASSET }, leasing_commissions: { categories: ['leasing_commission'], asset: ASSET, expense: EXPENSE } }
  })
  return { ...w, setup: { ...w.setup, companies }, papers, truth }
}

/** In one company of four the opening sheet is not in the folder, or one of its lines was not read. */
export function loseOpening(papers: Paper[], seed: number): Paper[] {
  return papers.flatMap((p): Paper[] => {
    if (p.kind !== 'opening_balance') return [p]
    const roll = pick(`${seed}|${p.company}|opening`, 8)
    return roll === 0 ? [] : roll === 1 ? [{ ...p, facts: p.facts.filter((_, i) => i !== pick(`${seed}|${p.company}|line`, p.facts.length)) }] : [p]
  })
}
