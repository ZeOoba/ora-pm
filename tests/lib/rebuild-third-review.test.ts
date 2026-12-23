// Third independent review of the rebuild engine. The first block compares every claim with books worked out apart, for
// three companies neither author's papers resemble, with one paper damaged at a time. The rest is one test per finding.
import { describe, expect, it } from 'vitest'
import { coverage, detect, gaps, ledgerLines, monthRange, rebuild, trialBalanceAt, bookCompany, type Paper } from '../../server/lib/rebuild'
import { damages, duo, rng, tansy, type World } from '../fixtures/rebuild-third-papers'
import { bank, doc, held, pl, remit, run } from '../fixtures/rebuild-review-papers'

/** Runs the papers and lists every claim the true books contradict. */
function claims(w: World, papers: Paper[] = w.papers) {
  const r = rebuild(w.setup, papers, [], '2025-12-31')
  const months = coverage(w.setup, r)
  const wrong: string[] = []
  for (const c of w.setup.companies) {
    const lines = ledgerLines(r.entries, c.id)
    for (const month of monthRange(c.books_from, w.setup.through)) {
      const m = months.find((x) => x.company === c.id && x.month === month)!
      const [t, b] = [w.truth.get(`${c.id}/${month}`)!, new Map(trialBalanceAt(lines, c, month).map((x) => [x.account, x.net_cents]))]
      const off = (a: string) => (t.get(a) ?? 0) - (b.get(a) ?? 0)
      const rounding = (a: string) => m.accounts.find((x) => x.account === a)?.rounding_cents ?? 0
      const bad = [...new Set([...t.keys(), ...b.keys()])].filter((a) => off(a) !== 0)
      const say = (s: string) => wrong.push(`${c.id} ${month} ${s}`)
      if (m.grade !== 'not_proved') for (const a of bad) if (Math.abs(off(a)) > (m.grade === 'cent' ? 0 : rounding(a))) say(`called ${m.grade}, and ${a} is off by ${off(a)}`)
      for (const a of m.accounts) if (a.grade !== 'not_proved' && Math.abs(off(a.account)) > (a.grade === 'cent' ? 0 : a.rounding_cents)) say(`${a.account} proved ${a.grade}, off by ${off(a.account)}`)
      for (const x of m.corrections) if (x.amount_cents !== null && x.amount_cents !== off(x.account)) say(`${x.account} said to need exactly ${x.amount_cents}, really ${off(x.account)}`)
      const named = new Set(m.corrections.map((x) => x.account))
      for (const a of bad) if (!named.has(a) && Math.abs(off(a)) > rounding(a) && !m.unplaced.some((u) => Math.abs(u.amount_cents - off(a)) <= rounding(a) + (u.rounding_cents ?? 0))) say(`${a} is off by ${off(a)} and nothing says so`)
    }
  }
  return { r, months, wrong, grades: months.map((m) => `${m.company} ${m.month} ${m.grade}`), gapList: gaps(w.setup, r, months).gaps }
}
const swap = (w: World, id: string, as: Paper[]) => w.papers.flatMap((p) => (p.id === id ? as : [p]))
const damaged = (w: World, id: string, name: RegExp) => { const d = damages(w.papers.find((p) => p.id === id)!).find((x) => name.test(x.name)); if (!d) throw new Error(`no damage ${name}`); return claims(w, swap(w, id, d.as)) }

describe('three companies nobody tuned on', () => {
  const worlds: [string, () => World, number, string][] = [
    ['accrual, a manager who leaves on the 15th', () => tansy(rng(1)), 15, 'cent'], ['accrual, a manager who leaves at month end', () => tansy(rng(2), { handover: 'end' }), 15, 'cent'],
    ['cash, everything in cents', () => duo(rng(3), { whole: false }), 24, 'cent'], ['cash, one manager in whole dollars', () => duo(rng(4), { prints: true }), 24, 'dollar'],
  ]
  it.each(worlds)('ties every month with every paper present: %s', (_, make, months, best) => {
    const x = claims(make())
    expect(x.wrong).toEqual([])
    expect(x.grades.filter((g) => !g.endsWith('not_proved'))).toHaveLength(months)
    expect(x.grades.some((g) => g.endsWith(best))).toBe(true)
  })
  it.each([['tansy', () => tansy(rng(5))], ['duo', () => duo(rng(6), { whole: false, cycle: true })], ['duo, whole dollars', () => duo(rng(7), { prints: true })]] as [string, () => World][])('one paper damaged, a sample of every kind: %s', { timeout: 120_000 }, (_, make) => {
    const w = make()
    const all = w.papers.flatMap((p) => damages(p).map((d) => ({ p, d }))).filter(({ d }) => !/depreciation amount_cents misread/.test(d.name)) // one paper states it and nothing else can
    const wrong: string[] = []
    for (let i = 3; i < all.length; i += 17) wrong.push(...claims(w, swap(w, all[i].p.id, all[i].d.as)).wrong.map((s) => `${all[i].d.name}: ${s}`))
    expect(wrong).toEqual([])
  })
})

const NO_MANAGER = { managers: [] }
const owner = (d: string, n: number) => doc(`own-${d}`, 'owner_record', d, d, [{ type: 'owner_record', date: d, kind: 'contribution', amount_cents: n, description: 'Owner contribution' }])
const invoice = (id: string, vendor: string, d: string, n: number, category: string, over: object = {}) => doc(id, 'invoice', d, d, [{ type: 'bill', vendor, invoice_no: id, date: d, amount_cents: n, category, description: 'work', ...over }])
const grade = (x: ReturnType<typeof run>) => x.months.map((m) => m.grade)
const IN: [string, number, string] = ['2023-01-03', 900011, 'OWNER CONTRIBUTION']

describe('called proved, and was not', () => {
  it('a month whose lender statement, from the 21st to the 20th, is missing in part', () => {
    const x = damaged(duo(rng(1), { whole: false, cycle: true }), 'lb-2023-09', /gone/)
    expect(x.wrong).toEqual([])
    expect(x.months.find((m) => m.company === 'sorrel' && m.month === '2023-08')).toMatchObject({ grade: 'not_proved', needs: expect.arrayContaining([expect.objectContaining({ subject: 'lb', status: 'partial', detail: 'nothing covers 2023-08-21 to 2023-08-31' })]) })
  })
  it('a tax the lender paid from escrow while its bill, read with another amount, stays unpaid: the cost is in twice', () => {
    const x = damaged(tansy(rng(1)), 'tax-22', /misread/)
    expect(x.wrong).toEqual([])
    expect(x.r.conflicts.map((c) => c.kind)).toEqual(['cost_may_be_counted_twice'])
  })
  it('a cost the manager reports with a payee and no invoice number, next to the same payee\'s unpaid invoice', () => {
    const charge = { date: '2023-01-01', category: 'rent', amount_cents: 200011, tenant: 'Lynx Tiles' }
    const x = run([invoice('B1', 'Orchid Roofing', '2023-01-10', 59025, 'repairs'), bank('2023-01', 0, []), doc('marlin-2023-01', 'manager_statement', '2023-01-01', '2023-01-31', [held('2023-01', 0, 'opening'), { type: 'manager_charge', ...charge }, { type: 'manager_receipt', ...charge },
      { type: 'manager_payment', date: '2023-01-20', category: 'repairs', amount_cents: 50025, vendor: 'Orchid Roofing' }, held('2023-01', 149986)], { subject: 'marlin' })], { basis: 'accrual' }, '2023-01')
    expect(grade(x)).toEqual(['not_proved'])
    expect(x.at('2023-01').corrections.map((c) => c.account)).toEqual(expect.arrayContaining(['Repairs', 'AP']))
  })
  it('on the cash basis, one check that could pay either of two bills for different costs', () => {
    const papers = (text: string) => [owner('2023-01-03', 900011), invoice('A101', 'Orchid Roofing', '2023-01-10', 50025, 'repairs'), invoice('A102', 'Orchid Roofing', '2023-01-12', 50025, 'water'), bank('2023-01', 0, [IN, ['2023-01-25', -50025, text]])]
    const x = run(papers('CHECK 7 ORCHID ROOFING'), NO_MANAGER, '2023-01')
    expect(grade(x)).toEqual(['not_proved'])
    expect(x.unposted[0].reason).toBe('it could pay Orchid Roofing A101 (repairs) or Orchid Roofing A102 (water), for the same amount')
    const told = run(papers('ACH ORCHID ROOFING INV A102'), NO_MANAGER, '2023-01')
    expect(grade(told)).toEqual(['cent'])
    expect(told.tb('2023-01').Water).toBe(50025)
  })
  it('a deposit that names nobody, when two managers sent the same amount', () => {
    const two = { managers: [{ key: 'marlin', name: 'Marlin Realty Mgmt', account: 'Held by Marlin', from: '2023-01' }, { key: 'pike', name: 'Pike Leasing', account: 'Escrow', from: '2023-01' }] }
    const report = (k: string, d: string) => pl('2023-01', [['rent', 500011]], { id: k, subject: k }, [held('2023-01', 0, 'opening'), remit(d, 500011), held('2023-01', 0)])
    const x = run([report('marlin', '2023-01-30'), report('pike', '2023-01-20'), bank('2023-01', 0, [['2023-01-31', 500011, 'DEPOSIT']])], two, '2023-01')
    expect(grade(x)).toEqual(['not_proved'])
    expect(x.unposted[0].reason).toMatch(/more than one paper could explain this line/)
  })
  it('a commission paid as a lease ends, spread over the lease that is ending: the renewal was not read', () => {
    const over = { managers: [], leasing_commissions: { categories: ['lc'], asset: 'Escrow', expense: 'Fee' }, categories: { rent: 'Rent', repairs: 'Repairs', fee: 'Fee', lc: 'Escrow' } }
    const lease = doc('L', 'lease', '2020-04-01', '2023-03-31', [{ type: 'lease_term', tenant: 'Lynx Tiles', from: '2020-04-01', to: '2023-03-31' }])
    const x = run([owner('2023-01-03', 900011), lease, invoice('C1', 'Fennel Brokerage', '2023-01-12', 360036, 'lc', { tenant: 'Lynx Tiles' }), bank('2023-01', 0, [IN, ['2023-01-25', -360036, 'CHECK 7 FENNEL BROKERAGE']])], over, '2023-01')
    expect(grade(x)).toEqual(['not_proved'])
    expect(x.tb('2023-01')).toMatchObject({ Escrow: 360036 })
    expect(x.commissions[0].needs).toMatch(/the renewal or amendment with Lynx Tiles/)
  })
  it('a year whose CPA schedule is here and whose depreciation line was skipped, or read twice', () => {
    const w = tansy(rng(1))
    const x = damaged(w, 'cpa-23', /depreciation skipped/)
    expect(x.wrong).toEqual([])
    expect(x.gapList.map((g) => g.paper).join()).toMatch(/cpa schedule for 2023: the company owns a building and nothing read from it states its depreciation/)
    expect(damaged(w, 'cpa-22', /depreciation read twice/).r.conflicts.map((c) => c.kind)).toEqual(['possible_second_copy'])
  })
  it('a loan paid off at a closing that was not posted, because a later bank statement could hide the payoff', () => {
    const w = tansy(rng(1))
    const [refi, bankLine] = [['refi', /r1 closing_line amount_cents misread/], ['res-2023-06', /r3 bank_transaction read twice/]].map(([id, re]) => ({ id: id as string, as: damages(w.papers.find((p) => p.id === id)!).find((x) => (re as RegExp).test(x.name))!.as }))
    const x = claims(w, swap({ ...w, papers: swap(w, refi.id, refi.as) }, bankLine.id, bankLine.as))
    expect(x.wrong).toEqual([])
    expect(x.months.find((m) => m.month === '2023-05')!.accounts.find((a) => a.account === 'Note1')!.grade).toBe('not_proved')
  })
  it('the money a manager holds, when its payment may be the line skipped on the statement after the missing one', () => {
    const w = duo(rng(1), { whole: false })
    const p = w.papers.find((x) => x.id === 'ub-2024-05-31')!
    const skipped = { ...p, facts: p.facts.filter((f) => f.type !== 'bank_transaction' || !/CRAKE/.test(f.description)) }
    const x = claims(w, swap(w, p.id, [skipped]).filter((q) => q.id !== 'ub-2024-04-30'))
    expect(x.wrong).toEqual([])
    expect(x.months.find((m) => m.company === 'umbel' && m.month === '2024-04')!.accounts.find((a) => a.account === 'Crake Cash')!.why).toMatch(/may not have left by then/)
  })
  it('a rounded balance, by more than the rounding stated, while a rounded payment is still on its way', () => {
    for (const s of [1, 8, 9]) expect(claims(duo(rng(s), {})).wrong).toEqual([])
  })
})

describe('an amount called exact that was wrong', () => {
  it('retained earnings, when another line of that year was skipped and nobody knows its account', () => {
    const w = duo(rng(1), { whole: false })
    const skip = (id: string, text: RegExp) => { const p = w.papers.find((x) => x.id === id)!; const f = p.facts.find((x) => x.type === 'bank_transaction' && text.test(x.description))!; return { ...p, facts: p.facts.filter((x) => x !== f) } }
    const x = claims(w, swap({ ...w, papers: swap(w, 'sb-2023-08-31', [skip('sb-2023-08-31', /AVOCET/)]) }, 'sb-2023-07-31', [skip('sb-2023-07-31', /GREBE/)]))
    expect(x.wrong.filter((s) => /RE said/.test(s))).toEqual([])
    expect(x.months.find((m) => m.company === 'sorrel' && m.month === '2024-01')!.corrections.find((c) => c.account === 'RE')).toMatchObject({ amount_cents: null })
  })
  it('the cost of two missing months, when a line of the year report was read twice', () => {
    const w = duo(rng(1), { whole: false })
    const mgmt = damages(w.papers.find((p) => p.id === 'cy-2024')!).find((x) => /r3 manager_payment read twice/.test(x.name))!
    const x = claims(w, swap(w, 'cy-2024', mgmt.as).filter((p) => !['crake-2024-01', 'crake-2024-02'].includes(p.id)))
    expect(x.wrong).toEqual([])
    expect(x.r.controls.filter((k) => k.category === 'mgmt' && k.from === '2024-01-01')).toMatchObject([{ sure: false }])
  })
  it('every line of an opening sheet that does not add up, and of a CPA entry', () => {
    expect(damaged(tansy(rng(1)), 'opening', /r5 opening_line amount_cents misread/).wrong).toEqual([])
    expect(damaged(tansy(rng(1)), 'cpa-23', /r2 cpa_line amount_cents misread/).wrong).toEqual([])
  })
  it('the money a manager holds, when the payment it did not list was still on its way', () => {
    const w = duo(rng(1), { whole: false })
    const x = damaged(w, 'crake-2023-08', /manager_remittance skipped/)
    expect(x.wrong).toEqual([])
    expect(x.months.find((m) => m.company === 'umbel' && m.month === '2023-08')!.corrections.find((c) => c.account === 'Crake Cash')).toMatchObject({ amount_cents: null })
  })
  it('escrow, when one lender statement was filed twice: the copy asks for nothing', () => {
    const x = damaged(duo(rng(1), { whole: false }), 'lb-2023-09', /lb-2023-09 twice/)
    expect(x.wrong).toEqual([])
    expect(x.grades.filter((g) => g.endsWith('not_proved'))).toEqual([])
  })
  it('a new loan before its first statement, when that statement\'s payment was skipped', () => {
    expect(damaged(tansy(rng(1)), 'ridge-2023-06', /loan_payment skipped/).wrong).toEqual([])
  })
  it('a loan after a missing statement, when the payment on the next statement was skipped too', () => {
    const w = duo(rng(1), { whole: false })
    const d = damages(w.papers.find((p) => p.id === 'la-2023-09')!).find((x) => /loan_payment skipped/.test(x.name))!
    expect(claims(w, swap(w, 'la-2023-09', d.as).filter((p) => p.id !== 'la-2023-08')).wrong).toEqual([])
    // The same for a tax the lender paid, which no bank line would show.
    const tax = damages(w.papers.find((p) => p.id === 'lb-2023-09')!).find((x) => /escrow_payment skipped/.test(x.name))!
    expect(claims(w, swap(w, 'lb-2023-09', tax.as).filter((p) => p.id !== 'lb-2023-08')).wrong).toEqual([])
  })
  it('escrow money the lender sent back, in the month before the missing bank statement that shows it', () => {
    expect(damaged(tansy(rng(1)), 'op-2023-06', /gone/).wrong).toEqual([])
  })
})

describe('a wrong balance nothing named', () => {
  it('a sale filed twice whose wire was also read twice: it is posted once', () => {
    const w = tansy(rng(1))
    const line = w.papers.find((p) => p.id === 'op-2023-08')!.facts.find((f) => f.type === 'bank_transaction' && /PLOVER TITLE/.test(f.description))!
    const [sale, wire] = [damages(w.papers.find((p) => p.id === 'sale')!).find((x) => x.name === 'sale twice')!, damages(w.papers.find((p) => p.id === 'op-2023-08')!).find((x) => x.name === `op-2023-08:${line.id} bank_transaction read twice`)!]
    const x = claims(w, swap({ ...w, papers: swap(w, 'sale', sale.as) }, 'op-2023-08', wire.as))
    expect(x.r.entries.filter((e) => e.kind === 'closing' && e.date === '2023-08-17')).toHaveLength(1)
    expect(x.wrong).toEqual([])
  })
  it('payables, when an invoice and its payment were read with different amounts', () => {
    const x = damaged(tansy(rng(1)), 'lg-2022-10', /misread/)
    expect(x.wrong).toEqual([])
    expect(x.gapList.map((g) => g.paper).join()).toMatch(/is in the books unpaid, and one of the two amounts may be misread/)
  })
  it('the cost of a commission whose invoice is missing', () => expect(damaged(tansy(rng(1)), 'lc-1', /gone/).wrong).toEqual([]))
  it('what only the lost papers held: a payment to a member, a tax the lender paid, an income in no other month', () => {
    const w = duo(rng(1), { whole: false })
    const lose = (subject: string, from: string, to: string) => claims(w, w.papers.filter((p) => p.subject !== subject || p.use === 'control' || p.period_start < from || p.period_start > to)).wrong
    expect(lose('crake', '2023-07-01', '2024-03-31')).toEqual([])
    expect(lose('lb', '2023-08-01', '2024-04-30')).toEqual([])
    const late = w.papers.filter((p) => p.id !== 'crake-add-2023-10' && p.id !== 'crake-2024-03' && p.id !== 'crake-add-2024-03')
    expect(claims(w, late).wrong).toEqual([])
  })
  it('a commission whose bank line was skipped, though its invoice is here', () => {
    const over = { managers: [], leasing_commissions: { categories: ['lc'], asset: 'Escrow', expense: 'Fee' }, categories: { rent: 'Rent', repairs: 'Repairs', fee: 'Fee', lc: 'Escrow' } }
    const lease = doc('L', 'lease', '2023-01-01', '2025-12-31', [{ type: 'lease_term', tenant: 'Lynx Tiles', from: '2023-01-01', to: '2025-12-31' }])
    const b = bank('2023-01', 0, [IN, ['2023-01-25', -360036, 'CHECK 7 FENNEL BROKERAGE']])
    const x = run([owner('2023-01-03', 900011), lease, invoice('C1', 'Fennel Brokerage', '2023-01-12', 360036, 'lc', { tenant: 'Lynx Tiles' }), { ...b, facts: b.facts.filter((f) => f.type !== 'bank_transaction' || f.amount_cents > 0) }], over, '2023-01')
    expect(x.at('2023-01').corrections.map((c) => c.account)).toEqual(expect.arrayContaining(['Checking', 'Escrow', 'Fee']))
  })
  it('interest, when the first payment of a loan was split wrongly', () => expect(damaged(tansy(rng(1)), 'harrow-2022-10', /split misread/).wrong).toEqual([]))
})

describe('right, and called not proved', () => {
  it('a bank account opened on the 9th, unless its first statement shows money from before', () => {
    const from9 = (open: number) => { const b = bank('2023-01', open, [['2023-01-12', 900011, 'OWNER CONTRIBUTION']]); return { ...b, period_start: '2023-01-09', facts: b.facts.map((f) => (f.type === 'bank_balance' && f.when === 'opening' ? { ...f, date: '2023-01-09' } : f)) } as Paper }
    expect(grade(run([owner('2023-01-12', 900011), from9(0), bank('2023-02', 900011, [])], NO_MANAGER, '2023-02'))).toEqual(['cent', 'cent'])
    expect(grade(run([owner('2023-01-12', 900011), from9(100), bank('2023-02', 900111, [])], NO_MANAGER, '2023-02'))).toEqual(['not_proved', 'not_proved'])
  })
  it('a manager who left on the 15th, unless its last statement still holds money', () => {
    const w = tansy(rng(1))
    expect(claims(w).months.every((m) => m.grade === 'cent')).toBe(true)
    const left = damaged(w, 'dun-2023-06', /r(?!1 )\d+ manager_balance amount_cents misread/)
    expect(left.months.find((m) => m.month === '2023-06')!.grade).toBe('not_proved')
  })
  it('a wire or a transfer the bank returned', () => {
    const line = (category: string, side: string) => ({ type: 'closing_line', entry: 'b', date: '2023-02-10', category, side, amount_cents: 500050, description: category })
    const wire = run([owner('2023-01-03', 900011), bank('2023-01', 0, [IN, ['2023-01-10', -500050, 'WIRE OUT PLOVER TITLE'], ['2023-01-11', 500050, 'WIRE RETURNED PLOVER TITLE']]), bank('2023-02', 900011, [['2023-02-09', -500050, 'WIRE OUT PLOVER TITLE']]), doc('c', 'closing_statement', '2023-02-10', '2023-02-10', [line('site', 'debit'), line('cash', 'credit')])],
      { ...NO_MANAGER, roles: { retained_earnings: 'RE', closing_deposits: 'AR', contributions: 'Capital' }, categories: { site: 'Escrow' } }, '2023-02')
    expect(grade(wire)).toEqual(['cent', 'cent'])
    expect(wire.tb('2023-02')).toMatchObject({ Escrow: 500050, Checking: 399961 })
    const moved = run([owner('2023-01-03', 900011), bank('2023-01', 0, [IN, ['2023-01-10', -500050, 'ONLINE TRANSFER TO SAV'], ['2023-01-12', 500050, 'RETURNED ONLINE TRANSFER TO SAV']]), bank('2023-01', 0, [['2023-01-10', 500050, 'ONLINE TRANSFER FROM CHK'], ['2023-01-12', -500050, 'RETURNED ONLINE TRANSFER FROM CHK']], { id: 'sav', subject: 'sav' })],
      { ...NO_MANAGER, bank_accounts: [{ key: 'chk', account: 'Checking', from: '2023-01' }, { key: 'sav', account: 'Escrow', from: '2023-01' }] }, '2023-01')
    expect(grade(moved)).toEqual(['cent'])
    expect(moved.unposted).toEqual([])
  })
  it('a manager\'s total for an account the company also pays from itself', () => {
    const span = { from: '2023-01-01', to: '2023-01-31' }
    const total = (n: number) => doc('y', 'manager_statement', span.from, span.to, [{ type: 'control_total', account: 'Repairs', side: 'debit', amount_cents: n, period: span }], { subject: 'marlin', use: 'control' })
    const papers = [pl('2023-01', [['repairs', 45001]], {}, [held('2023-01', 100000, 'opening'), held('2023-01', 54999)]), doc('o', 'opening_balance', '2022-12-31', '2022-12-31', [{ type: 'opening_line', date: '2022-12-31', account: 'Held by Marlin', side: 'debit', amount_cents: 100000 }, { type: 'opening_line', date: '2022-12-31', account: 'Capital', side: 'credit', amount_cents: 100000 }]),
      owner('2023-01-03', 900011), invoice('A1', 'Orchid Roofing', '2023-01-10', 50025, 'repairs'), bank('2023-01', 0, [IN, ['2023-01-25', -50025, 'CHECK 7 ORCHID ROOFING']])]
    expect(grade(run([...papers, total(45001)], {}, '2023-01'))).toEqual(['cent'])
    expect(grade(run([...papers, total(45101)], {}, '2023-01'))).toEqual(['not_proved'])
  })
})

describe('the manager\'s statement against the books', () => {
  const w = duo(rng(1), { whole: false })
  const r = rebuild(w.setup, w.papers, [], '2025-12-31')
  const books = r.entries.map((e) => ({ ...e, name: e.memo }))
  const found = (entries: typeof books) => detect({ companies: w.setup.companies.map((c) => bookCompany(c, w.setup.through)), entries }, { papers: w.papers, companies: w.setup.companies })
  it('says nothing about the right books, and finds a rent booked twice by its amount', () => {
    expect(found(books)).toEqual([])
    const e = books.find((x) => x.memo.startsWith('Tern Leasing Co collected rent'))!
    expect(found([...books, { ...e, id: 'again' }]).filter((f) => f.detector === 'manager_disagrees')).toMatchObject([{ month: e.date.slice(0, 7), amount_cents: 455577 }])
  })
  it('gives the amount that is wrong, not the other bills of the month with it', () => {
    const t = tansy(rng(1))
    const x = rebuild(t.setup, t.papers, [], '2025-12-31')
    const all = x.entries.map((e) => ({ ...e, name: e.memo }))
    const e = all.find((q) => q.memo.includes('Teasel Repair Co'))!
    const off = all.map((q) => (q === e ? { ...q, lines: q.lines.map((l) => ({ ...l, debit_cents: l.debit_cents && l.debit_cents + 5000, credit_cents: l.credit_cents && l.credit_cents + 5000 })) } : q))
    expect(detect({ companies: t.setup.companies.map((c) => bookCompany(c, t.setup.through)), entries: off }, { papers: t.papers, companies: t.setup.companies })).toMatchObject([{ detector: 'manager_disagrees', amount_cents: 5000 }])
  })
})
