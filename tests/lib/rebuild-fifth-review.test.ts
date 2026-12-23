// Fifth reading of the rebuild engine: bills, loans a manager pays, names told apart by a letter, managers with their own
// buildings and the terms of commissions. One company whose books are kept apart (`skua`), and one test per finding.
import { describe, expect, it } from 'vitest'
import { coverage, gaps, ledgerLines, monthRange, rebuild, trialBalanceAt, type Paper } from '../../server/lib/rebuild'
import { rng, skua, type World } from '../fixtures/rebuild-third-papers'
import { bank, doc, held, pl, run } from '../fixtures/rebuild-review-papers'

function books(w: World, papers: Paper[] = w.papers) {
  const r = rebuild(w.setup, papers, [], '2025-12-31')
  const c = w.setup.companies[0]
  const lines = ledgerLines(r.entries, c.id)
  const months = coverage(w.setup, r)
  const off = monthRange(c.books_from, w.setup.through).flatMap((m) => {
    const b = new Map(trialBalanceAt(lines, c, m).map((x) => [x.account, x.net_cents]))
    return [...new Set([...b.keys(), ...w.truth.get(`${c.id}/${m}`)!.keys()])].filter((a) => (b.get(a) ?? 0) !== (w.truth.get(`${c.id}/${m}`)!.get(a) ?? 0)).map((a) => `${m} ${a}`)
  })
  return { r, months, off, sure: months.filter((m) => m.grade !== 'not_proved').map((m) => m.month) }
}
const IN: [string, number, string] = ['2023-01-03', 900011, 'OWNER CONTRIBUTION']
const owner = doc('own', 'owner_record', '2023-01-03', '2023-01-03', [{ type: 'owner_record', date: '2023-01-03', kind: 'contribution', amount_cents: 900011, description: 'Owner contribution' }])
const invoice = (id: string, vendor: string, d: string, n: number, category: string, over: object = {}) => doc(id, 'invoice', d, d, [{ type: 'bill', vendor, invoice_no: id, date: d, amount_cents: n, category, description: 'work', ...over }])
const grade = (x: ReturnType<typeof run>) => x.months.map((m) => m.grade)
const NO_MANAGER = { managers: [] }

describe('a company whose books are kept apart', () => {
  it('is right in every month, on either basis, with bills of one amount for two costs and a building that changes hands', () => {
    expect(books(skua(rng(1)))).toMatchObject({ off: [], sure: { length: 18 } })
    // Two managers pay one vendor the same amount: each one's payment settles its own bill.
    expect(books(skua(rng(2), { accrual: true })).off).toEqual([])
  })
  it('gives the interest of every payment the lost manager reports held, and asks for those reports', () => {
    const w = skua(rng(4))
    const x = books(w, w.papers.filter((p) => !['lark-2024-05', 'lark-2024-06'].includes(p.id)))
    const paid = w.papers.filter((p) => ['moth-2024-05', 'moth-2024-06'].includes(p.id)).flatMap((p) => p.facts).reduce((n, f) => n + (f.type === 'loan_payment' ? f.interest_cents : 0), 0)
    expect(x.months.find((m) => m.month === '2024-06')!.corrections.find((c) => c.account === 'Interest')).toMatchObject({ amount_cents: paid })
    expect(x.r.unposted.map((u) => u.needs)).toEqual(['the Lark Realty statement for 2024-05', 'the Lark Realty statement for 2024-06'])
  })
  it('on the accrual basis, does not give a payment to a bill dated after it, when one before it is missing', () => {
    for (const seed of [802, 902]) { // paid in May, and in June
      const w = skua(rng(seed), { accrual: true })
      const x = books(w, w.papers.filter((p) => p.id !== 'rm-2023-05'))
      expect(x.sure.filter((m) => x.off.some((o) => o.startsWith(m)))).toEqual([])
    }
  })
  it.each(['skipped', 'misread'])('sees a charge of the last month, %s, by the two months before it', (how) => {
    const w = skua(rng(5), { accrual: true })
    const papers = w.papers.map((p) => {
      if (p.id !== 'rook-2024-06') return p
      const f = p.facts.find((x) => x.type === 'manager_charge')!
      const more = f.type === 'manager_charge' ? f.amount_cents + 90000 : 0
      return { ...p, facts: how === 'skipped' ? p.facts.filter((x) => x !== f) : p.facts.map((x) => (x === f ? { ...f, amount_cents: more, source: { ...f.source, quote: `rent printed ${(more / 100).toLocaleString('en-US', { minimumFractionDigits: 2 })}` } } : x)) } as Paper
    })
    const x = books(w, papers)
    expect(x.r.rejected).toEqual([])
    expect(x.sure).not.toContain('2024-06')
    expect(x.months.at(-1)!.corrections.map((c) => c.account)).toEqual(expect.arrayContaining(['AR', 'Rent']))
  })
  it('does not prove a manager\'s cash when its payment may be the line skipped on the statement before the missing one', () => {
    const w = skua(rng(907))
    const april = w.papers.find((p) => p.id === 'bk-2023-04')!
    const line = april.facts.filter((f) => f.type === 'bank_transaction' && /ROOKERY/.test(f.description)).pop()!
    expect('date' in line && line.date).toBe('2023-04-30')
    const x = books(w, w.papers.filter((p) => !['bk-2023-05', 'bk-2023-06'].includes(p.id)).map((p) => (p === april ? { ...p, facts: p.facts.filter((f) => f !== line) } : p)))
    expect(gaps(w.setup, x.r, x.months).gaps.filter((g) => /no bank account is set up/.test(g.paper))).toEqual([])
    expect(x.months.find((m) => m.month === '2023-04')!.accounts.find((k) => k.account === 'Rook Cash')).toMatchObject({ grade: 'not_proved' })
  })
  it('names no skipped escrow line when the manager pays the mortgage by the schedule', () => {
    const x = books(skua(rng(3), { plan: true }))
    expect(x.off).toEqual([])
    expect(x.months.flatMap((m) => m.corrections).filter((c) => c.account === 'Esc' && (c.amount_cents !== null || c.about_cents !== undefined))).toEqual([])
    expect(x.r.tieouts.filter((t) => t.what === 'loan escrow' && (t.unexplained_cents || t.waiting_cents))).toEqual([])
  })
})

describe('an invoice and the manager put one cost in two accounts', () => {
  const report = pl('2023-01', [['rent', 200011]], {}, [held('2023-01', 0, 'opening'), { type: 'manager_payment', date: '2023-01-20', category: 'water', amount_cents: 50025, vendor: 'Orchid Roofing' }, held('2023-01', 149986)])
  const papers = (category: string) => [report, invoice('A1', 'Orchid Roofing', '2023-01-10', 50025, category), bank('2023-01', 0, [])]
  it.each(['cash', 'accrual'] as const)('the books follow the invoice, both papers are named and neither account is proved: %s', (basis) => {
    const x = run(papers('repairs'), { basis }, '2023-01')
    expect(x.tb('2023-01').Repairs).toBe(50025)
    const c = x.conflicts.find((k) => k.kind === 'cost_in_two_accounts')!
    expect(c.statements.map((s) => s.document)).toEqual(['A1.pdf', 'marlin-2023-01.pdf'])
    expect(grade(x)).toEqual(['not_proved'])
    expect(x.at('2023-01').corrections.map((k) => k.account)).toEqual(expect.arrayContaining(['Repairs', 'Water']))
    const decide = (keep_fact: string) => run(papers('repairs'), { basis }, '2023-01', [{ conflict: c.id, keep_fact, reason: 'The invoice is right about it', decided_by: 'pat' }]).conflicts.find((k) => k.id === c.id)!.resolved
    expect(decide('A1:r1')).not.toBeNull()
    expect(decide(c.statements[1].fact)).toBeNull() // the books cannot follow the report by a decision alone
  })
  it('and nothing is said when they agree', () => expect(run(papers('water'), {}, '2023-01').conflicts).toEqual([]))
})

describe('a mortgage paid in one amount', () => {
  const loan = { loans: [{ key: 'heron', lender: 'Heron Bank', principal_account: 'Mortgage', from: '2023-01' }], categories: { rent: 'Rent', debt: 'Mortgage', interest: 'Interest', repairs: 'Repairs' } }
  const opening = doc('o', 'opening_balance', '2022-12-31', '2022-12-31', [{ type: 'opening_line', date: '2022-12-31', account: 'Mortgage', side: 'credit', amount_cents: 5000000 }, { type: 'opening_line', date: '2022-12-31', account: 'Capital', side: 'debit', amount_cents: 5000000 }])
  const plan = (day: string) => doc('s', 'amortization_schedule', '2023-01-01', '2023-12-31', [1, 2, 3, 4].map((k) => ({ type: 'scheduled_payment', date: `2023-0${k}-${day}`, total_cents: 50025, principal_cents: 20000 + k, interest_cents: 30025 - k })), { subject: 'heron' })
  /** Reports for January to March with no days, and this many payments of these amounts in each. */
  const reports = (paid: number[][], category = 'debt') => { let open = 0; return paid.flatMap((ns, i) => { const m = `2023-0${i + 1}`; const at = open; open += 200011 - ns.reduce((s, n) => s + n, 0); return [bank(m, 0, []), pl(m, [['rent', 200011]], {}, [held(m, at, 'opening'), ...ns.map((amount_cents) => ({ type: 'manager_payment', category, amount_cents, period: { from: `${m}-01`, to: held(m, 0).date } })), held(m, open)])] }) }
  const go = (paid: number[][], more: Paper[], category?: string) => run([opening, ...more, ...reports(paid, category)], loan, `2023-0${paid.length}`)
  it('is split by the line of its own month, though the next one is days away', () => {
    for (const day of ['01', '05', '28']) {
      const x = go([[50025], [50025], [50025]], [plan(day)])
      expect([x.tb('2023-01'), x.tb('2023-03')]).toMatchObject([{ Mortgage: -4979999, Interest: 30024 }, { Mortgage: -5000000 + 60006, Interest: 90069 }])
      expect(x.unposted).toEqual([])
    }
  })
  it('is split by the lender\'s statement when there is one, with no payee on the report', () => {
    const s = doc('l', 'loan_statement', '2023-01-01', '2023-01-31', [{ type: 'loan_payment', date: '2023-01-03', total_cents: 50025, principal_cents: 21000, interest_cents: 29025, escrow_cents: 0, fees_cents: 0 }, { type: 'loan_balance', date: '2023-01-31', principal_cents: 4979000 }], { subject: 'heron' })
    const x = go([[50025]], [s, plan('01')])
    expect(x.tb('2023-01')).toMatchObject({ Mortgage: -4979000, Interest: 29025 })
    expect(grade(x)).toEqual(['cent'])
  })
  it('twice in a month, one of them the month before\'s, takes both lines; once, it is held with both named', () => {
    const twice = go([[], [50025, 50025], [50025]], [plan('15')])
    expect(twice.tb('2023-03')).toMatchObject({ Mortgage: -5000000 + 60006, Interest: 90069 })
    const late = go([[], [50025]], [plan('15')])
    expect(late.tb('2023-02')).toMatchObject({ Mortgage: -5000000 })
    expect(late.unposted[0]).toMatchObject({ reason: expect.stringContaining('2023-01-15 and 2023-02-15'), needs: expect.stringContaining('the Heron Bank statement for 2023-02') })
    expect(late.at('2023-02').corrections.map((c) => c.account)).toEqual(expect.arrayContaining(['Held by Marlin', 'Mortgage', 'Interest']))
  })
  it('never goes whole to principal: with no schedule, with a fee in it, or a third time in a month', () => {
    for (const x of [go([[50025]], []), go([[53025]], [plan('01')]), go([[50025, 50025, 50025]], [plan('01')])]) {
      expect(x.unposted[0].reason).toMatch(/split/)
      expect(x.tb('2023-01').Mortgage).not.toBeGreaterThan(-4979999)
      expect(grade(x)).toEqual(['not_proved'])
    }
    // One odd payment does not hold up the months after it.
    expect(go([[53025], [50025]], [plan('01')]).tb('2023-02')).toMatchObject({ Mortgage: -5000000 + 20002, Interest: 30023 })
  })
  it('is left as the report has it when the report splits it itself', () => {
    const span = { period: { from: '2023-01-01', to: '2023-01-31' } }
    const r = pl('2023-01', [['rent', 200011]], {}, [held('2023-01', 0, 'opening'), { type: 'manager_payment', category: 'debt', amount_cents: 20001, ...span }, { type: 'manager_payment', category: 'interest', amount_cents: 30024, ...span }, held('2023-01', 149986)])
    expect(run([opening, plan('01'), r, bank('2023-01', 0, [])], loan, '2023-01')).toMatchObject({ unposted: [], entries: expect.any(Array) })
    expect(run([opening, plan('01'), r, bank('2023-01', 0, [])], loan, '2023-01').tb('2023-01')).toMatchObject({ Mortgage: -4979999, Interest: 30024 })
  })
  it('from the company\'s own bank follows the same rules, and no bank rule sends it whole to the loan', () => {
    const statements = (days: string[]) => { let b = 0; return ['2023-01', '2023-02'].map((m) => { const ls = days.filter((d) => d.startsWith(m)).map((d): [string, number, string] => [d, -50025, 'ACH HERON BANK MTG']); if (m === '2023-01') ls.unshift(IN); const at = b; b += ls.reduce((s, l) => s + l[1], 0); return bank(m, at, ls) }) }
    const pay = (days: string[], more: Paper[] = [plan('15')], over: object = {}) => run([opening, owner, ...more, ...statements(days)], { ...loan, ...NO_MANAGER, ...over }, '2023-02')
    expect(pay(['2023-01-16', '2023-02-15']).tb('2023-02')).toMatchObject({ Mortgage: -5000000 + 40003, Interest: 60047 })
    expect(pay(['2023-02-15', '2023-02-20']).tb('2023-02')).toMatchObject({ Mortgage: -5000000 + 40003, Interest: 60047 })
    expect(pay(['2023-02-15']).unposted[0].reason).toMatch(/2023-01-15 and 2023-02-15/)
    const ruled = pay(['2023-01-16'], [], { bank_rules: [{ contains: 'HERON BANK', category: 'debt', document: 'Note', reason: 'mortgage' }] })
    expect(ruled.tb('2023-02').Mortgage).toBe(-5000000)
    expect(ruled.unposted[0].reason).toMatch(/nothing says how it splits/)
  })
})

describe('called proved, and was not', () => {
  const pay = (text: string, bills: Paper[]) => run([owner, ...bills, bank('2023-01', 0, [IN, ['2023-01-25', -50025, text]])], NO_MANAGER, '2023-01')
  it('a payment that names an invoice nobody read, given to another one of that amount', () => {
    const one = [invoice('FA-2023-01', 'Orchid Roofing', '2023-01-04', 50025, 'water')]
    expect(grade(pay('ACH ORCHID ROOFING INV FB-2023-01', one))).toEqual(['not_proved'])
    for (const t of ['ACH ORCHID ROOFING INV FA-2023-01', 'ACH ORCHID ROOFING INV FA-2023', 'ACH ORCHID ROOFING INVOICE PAYMENT']) expect(grade(pay(t, one))).toEqual(['cent'])
  })
  it('a payment that names an open invoice of another amount, given to one that fits', () => {
    expect(grade(pay('ACH ORCHID ROOFING INV A101', [invoice('A101', 'Orchid Roofing', '2023-01-04', 59025, 'repairs'), invoice('A102', 'Orchid Roofing', '2023-01-05', 50025, 'water')]))).toEqual(['not_proved'])
  })
  it('a payment to a vendor with more open bills than can be tried', () => {
    const many = Array.from({ length: 21 }, (_, i) => invoice(`W${100 + i}`, 'Orchid Roofing', `2023-01-0${(i % 6) + 4}`, 3000 + i, 'repairs'))
    const x = pay('CHECK 7 ORCHID ROOFING', [...many, invoice('X1', 'Orchid Roofing', '2023-01-04', 10025, 'water'), invoice('X2', 'Orchid Roofing', '2023-01-10', 40000, 'water'), invoice('X3', 'Orchid Roofing', '2023-01-11', 50025, 'repairs')])
    expect(grade(x)).toEqual(['not_proved'])
  })
  it('a line that prints the letters of both payees', () => {
    const two = [invoice('A1', 'R Moss Paving', '2023-01-10', 50025, 'repairs'), invoice('A2', 'T Moss Paving', '2023-01-10', 50025, 'water')]
    for (const t of ['CHECK 7 T MOSS PAVING LOT R', 'CHECK 7 R MOSS PAVING LOT T']) expect(grade(pay(t, two))).toEqual(['not_proved'])
    expect(pay('CHECK 7 T MOSS PAVING', two).tb('2023-01').Water).toBe(50025)
  })
  describe('a commission', () => {
    const over = { managers: [], leasing_commissions: { categories: ['lc'], asset: 'Escrow', expense: 'Fee' }, categories: { rent: 'Rent', repairs: 'Repairs', fee: 'Fee', lc: 'Escrow' } }
    const term = (id: string, from: string, to: string) => doc(id, 'lease', from, to, [{ type: 'lease_term', tenant: 'Lynx Tiles', from, to }])
    const ended = doc('E', 'lease', '2023-02-10', '2023-02-10', [{ type: 'lease_end', tenant: 'Lynx Tiles', date: '2023-02-10' }])
    const go = (service: object, ...more: Paper[]) => run([owner, ...more, invoice('C1', 'Fennel Brokerage', '2023-01-12', 360036, 'lc', { tenant: 'Lynx Tiles', ...service }), bank('2023-01', 0, [IN, ['2023-01-25', -360036, 'CHECK 7 FENNEL BROKERAGE']]), bank('2023-02', 539975, [])], over, '2023-02')
    const long = term('L1', '2023-01-01', '2025-12-31')
    it('whose invoice gives only the day of the work is still spread over the lease, and waits when it names another term', () => {
      expect(go({ service_from: '2023-01-12', service_to: '2023-01-12' }, long).tb('2023-01')).toMatchObject({ Escrow: 350035, Fee: 10001 })
      const x = go({ service_from: '2023-01-01', service_to: '2023-12-31' }, long)
      expect(x.tb('2023-01')).toMatchObject({ Escrow: 360036 })
      expect(x.commissions[0].needs).toMatch(/the invoice says 2023-01-01 to 2023-12-31, and the lease with Lynx Tiles 2023-01-01 to 2025-12-31/)
    })
    it('of one unit is not over because the tenant left another', () => {
      const x = go({}, long, term('L2', '2021-06-01', '2026-05-31'), ended)
      expect(x.commissions[0].needs).toMatch(/to see which one it ends/)
      expect(x.tb('2023-02')).toMatchObject({ Escrow: 360036 })
    })
    it('used the lease and the day it ended, and the list of unused facts says so', () => {
      const x = go({}, long, ended)
      expect(x.tb('2023-02')).toMatchObject({ Fee: 360036 })
      expect(x.notUsed.filter((u) => /^(L1|E):/.test(u.fact)).map((u) => u.reason)).toEqual(Array(2).fill("used for its dates: they set how the tenant's leasing commission is expensed"))
    })
  })
})
