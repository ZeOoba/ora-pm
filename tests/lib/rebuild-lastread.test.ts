// The last reading of the rebuild engine before real books were frozen: false proofs the fifth reading's own fixes left.
import { describe, expect, it } from 'vitest'
import { coverage, ledgerLines, rebuild, trialBalanceAt } from '../../server/lib/rebuild'
import { rng, skua } from '../fixtures/rebuild-third-papers'
import { kestrel, bank, doc, held, pl, run } from '../fixtures/rebuild-review-papers'

const IN: [string, number, string] = ['2023-01-03', 900011, 'OWNER CONTRIBUTION']
const owner = doc('own', 'owner_record', '2023-01-03', '2023-01-03', [{ type: 'owner_record', date: '2023-01-03', kind: 'contribution', amount_cents: 900011, description: 'Owner contribution' }])
const invoice = (id: string, vendor: string, d: string, n: number, category: string) => doc(id, 'invoice', d, d, [{ type: 'bill', vendor, invoice_no: id, date: d, amount_cents: n, category, description: 'work' }])
const grade = (x: ReturnType<typeof run>) => x.months.map((m) => m.grade)

describe('called proved, and was not', () => {
  it('a payment that names an invoice nobody read, whose number only begins like one that is here', () => {
    const x = (no: string, text: string) => run([owner, invoice(no, 'Orchid Roofing', '2023-01-04', 50025, 'water'), bank('2023-01', 0, [IN, ['2023-01-25', -50025, text]])], { managers: [] }, '2023-01')
    for (const [no, text] of [['A10', 'ACH ORCHID ROOFING INV A102'], ['123', 'ACH ORCHID ROOFING INV 1234'], ['123', 'ACH ORCHID ROOFING INVOICE NO 1234 CCD'], ['6', 'ACH ORCHID ROOFING INV 7']]) expect([text, ...grade(x(no, text))]).toEqual([text, 'not_proved'])
    for (const [no, text] of [['A10', 'ACH ORCHID ROOFING INV A10 CCD 998812'], ['A10', 'ACH ORCHID ROOFING INV A 10'], ['12', 'ACH ORCHID ROOFING INV 12'], ['6', 'ACH ORCHID ROOFING INV 6'], ['FA-2023-01', 'ACH ORCHID ROOFING INV FA 2023 01 99']]) expect([text, ...grade(x(no, text))]).toEqual([text, 'cent'])
  })
  it.each([['2023-04', 'plan', 'r6'], ['2023-11', 'hist-2024', null]] as const)('the escrow a lender holds, when the report of %s is lost and a later payment is taken for the one it showed', (lost, id, fact) => {
    const w = skua(rng(35003), { plan: true })
    const papers = w.papers.flatMap((p) => (p.id === `lark-${lost}` ? [] : p.id !== id ? [p] : fact ? [{ ...p, facts: p.facts.filter((f) => f.id !== fact) }] : []))
    const r = rebuild(w.setup, papers, [], '2025-12-31')
    const lines = ledgerLines(r.entries, 'skua')
    const wrong = coverage(w.setup, r).flatMap((m) => {
      const b = new Map(trialBalanceAt(lines, w.setup.companies[0], m.month).map((x) => [x.account, x.net_cents]))
      const off = (k: string) => (w.truth.get(`skua/${m.month}`)!.get(k) ?? 0) - (b.get(k) ?? 0)
      return [...m.accounts.filter((k) => k.grade === 'cent' && off(k.account)).map((k) => `${m.month} ${k.account} proved, off by ${off(k.account)}`), ...m.corrections.filter((k) => k.amount_cents !== null && k.amount_cents !== off(k.account)).map((k) => `${m.month} ${k.account} exact, and wrong`)]
    })
    expect(wrong).toEqual([])
  })
  it('a check that names nobody, given to the bill of the month after it while its own is missing', () => {
    const bill = (m: string) => invoice(`M${m}`, 'Fescue Lawns', `2023-${m}-05`, 10010, 'repairs')
    const go = (ms: string[], pays: string[]) => { let open = 0; const banks = ['01', '02', '03'].map((m) => { const ls = pays.filter((p) => p.startsWith(`2023-${m}`)).map((p): [string, number, string] => [p, -10010, 'CHECK 7']); if (m === '01') ls.unshift(IN); const at = open; open += ls.reduce((s, l) => s + l[1], 0); return bank(`2023-${m}`, at, ls) }); return run([owner, ...ms.map(bill), ...banks], { managers: [], basis: 'accrual' }, '2023-03') }
    expect(grade(go(['01', '03'], ['2023-01-25', '2023-02-25']))[1]).toBe('not_proved')
    expect(grade(go(['01', '02', '03'], ['2023-01-25', '2023-02-25']))).toEqual(['cent', 'cent', 'cent'])
  })
})

describe('a mortgage the report prints as principal and interest, under the built-in categories', () => {
  const over = { loans: [{ key: 'heron', lender: 'Heron Bank', principal_account: 'Mortgage', from: '2023-01' }], categories: { rent: 'Rent', repairs: 'Repairs' } }
  const opening = doc('o', 'opening_balance', '2022-12-31', '2022-12-31', [{ type: 'opening_line', date: '2022-12-31', account: 'Mortgage', side: 'credit', amount_cents: 5000000 }, { type: 'opening_line', date: '2022-12-31', account: 'Capital', side: 'debit', amount_cents: 5000000 }])
  const plan = doc('s', 'amortization_schedule', '2023-01-01', '2023-12-31', [{ type: 'scheduled_payment', date: '2023-01-05', total_cents: 50025, principal_cents: 20001, interest_cents: 30024 }], { subject: 'heron' })
  const report = (lines: [string, number][], more: object = {}) => pl('2023-01', [['rent', 200011]], {}, [held('2023-01', 0, 'opening'), ...lines.map(([category, amount_cents]) => ({ type: 'manager_payment', category, amount_cents, period: { from: '2023-01-01', to: '2023-01-31' }, ...more })), held('2023-01', 200011 - lines.reduce((n, l) => n + l[1], 0))])
  const go = (lines: [string, number][], papers: Parameters<typeof run>[0], more: object = {}) => run([opening, report(lines, more), bank('2023-01', 0, []), ...papers], over, '2023-01')
  it.each([['with no schedule line for the month', 20001, 30024, []], ['with the two figures swapped', 30024, 20001, [plan]]] as [string, number, number, Parameters<typeof run>[0]][])('is posted as the report splits it, %s', (_, principal, interest, papers) => {
    for (const more of [{}, { vendor: 'Heron Bank' }]) {
      const x = go([['loan.heron', principal], ['loan_interest', interest]], papers, more)
      expect(x.unposted).toEqual([])
      expect(x.tb('2023-01')).toMatchObject({ Mortgage: -5000000 + principal, Interest: interest, 'Held by Marlin': 149986 })
      expect(grade(x)).toEqual(['not_proved']) // no statement of the lender's is here
    }
  })
  const statement = doc('l', 'loan_statement', '2023-01-01', '2023-01-31', [{ type: 'loan_payment', date: '2023-01-05', total_cents: 50025, principal_cents: 20001, interest_cents: 30024, escrow_cents: 0, fees_cents: 0 }, { type: 'loan_balance', date: '2023-01-31', principal_cents: 4979999 }], { subject: 'heron' })
  it('is the payment on the lender\'s statement when its lines are its parts: nothing is missing', () => {
    const x = go([['loan.heron', 20001], ['loan_interest', 30024]], [statement])
    expect(x.unposted).toEqual([])
    expect(x.conflicts).toEqual([])
    expect(x.at('2023-01').corrections).toEqual([])
    expect(x.tb('2023-01')).toMatchObject({ Mortgage: -4979999, Interest: 30024, 'Held by Marlin': 149986 })
    expect(grade(x)).toEqual(['cent'])
    // Lines that do not add up to it are another payment, and both are named.
    expect(go([['loan.heron', 20001], ['loan_interest', 30025]], [statement]).unposted.map((u) => u.amount_cents)).toContain(50025)
  })
  const roles = { ...kestrel().roles, loan_fees: 'Fee' }
  const lender = (principal_cents: number, interest_cents: number, more: { escrow_cents?: number; fees_cents?: number } = {}, balance?: number, date = '2023-01-05') => { const [escrow_cents, fees_cents] = [more.escrow_cents ?? 0, more.fees_cents ?? 0]; return doc(`l${date}`, 'loan_statement', '2023-01-01', '2023-01-31', [{ type: 'loan_payment', date, total_cents: principal_cents + interest_cents + escrow_cents + fees_cents, principal_cents, interest_cents, escrow_cents, fees_cents }, ...(balance === undefined ? [] : [{ type: 'loan_balance', date: '2023-01-31', principal_cents: balance }])], { subject: 'heron' }) }
  it.each([
    ['no balance printed', [['loan.heron', 20000], ['loan_interest', 30025]], lender(25000, 25025), -4975000, 25025],
    ['an escrow the statement does not have, its principal balance printed', [['loan.heron', 20000], ['loan_interest', 30025], ['escrow.heron', 1000]], lender(20000, 31025, {}, 4980000), -4980000, 31025],
    ['the two figures swapped, its principal balance printed', [['loan.heron', 30024], ['loan_interest', 20001]], statement, -4979999, 30024],
    ['a fee the report leaves inside the interest', [['loan.heron', 20000], ['loan_interest', 30025]], lender(20000, 29025, { fees_cents: 1000 }), -4980000, 29025],
  ] as [string, [string, number][], ReturnType<typeof doc>, number, number][])('is not proved when the report and the statement split it differently: %s', (_, lines, paper, mortgage, interest) => {
    const setup = { ...over, roles, loans: [{ ...over.loans[0], escrow_account: 'Escrow' }] }
    const x = run([opening, report(lines), bank('2023-01', 0, []), paper], setup, '2023-01')
    expect(x.unposted).toEqual([])
    expect(x.tb('2023-01')).toMatchObject({ Mortgage: mortgage, Interest: interest }) // the books follow the statement
    const cf = x.conflicts.find((k) => k.kind === 'loan_split_differs')!
    expect(new Set(cf.statements.map((k) => k.document)).size).toBe(2)
    expect(grade(x)).toEqual(['not_proved'])
    expect(x.at('2023-01').accounts.find((k) => k.account === 'Interest')!.grade).toBe('not_proved')
    expect(x.at('2023-01').corrections.filter((k) => k.amount_cents !== null)).toEqual([])
    // A decision for the statement settles it; one for the report cannot, for the books do not follow it.
    const by = (keep_fact: string) => run([opening, report(lines), bank('2023-01', 0, []), paper], setup, '2023-01', [{ conflict: cf.id, reason: 'asked the lender', decided_by: 'owner', keep_fact }])
    expect(by(cf.statements.find((k) => k.fact.startsWith(`${paper.id}:`))!.fact).conflicts.find((k) => k.id === cf.id)!.resolved).not.toBeNull()
    expect(by(cf.statements.find((k) => !k.fact.startsWith(`${paper.id}:`))!.fact).conflicts.find((k) => k.id === cf.id)!.resolved).toBeNull()
  })
  it('two payments of one total and different splits are each matched to their own', () => {
    const [a, b] = [lender(20001, 30024, {}, undefined, '2023-01-04'), lender(20101, 29924, {}, 4959898, '2023-01-26')]
    for (const lines of [[['loan.heron', 20101], ['loan_interest', 29924], ['loan.heron', 20001], ['loan_interest', 30024]], [['loan.heron', 20001], ['loan.heron', 20101], ['loan_interest', 29924], ['loan_interest', 30024]]] as [string, number][][]) {
      const x = go(lines, [a, b])
      expect(x.conflicts).toEqual([])
      expect(x.unposted).toEqual([])
      expect(x.tb('2023-01')).toMatchObject({ Mortgage: -4959898, Interest: 59948 })
    }
  })
  it('a payment of the next month, of the same amount, is not the one whose statement is missing', () => {
    const month = (m: string, open: number, p: number, i: number) => pl(m, [['rent', 200011]], {}, [held(m, open, 'opening'), ...([['loan.heron', p], ['loan_interest', i]] as const).map(([category, amount_cents]) => ({ type: 'manager_payment', category, amount_cents, period: { from: `${m}-01`, to: m === '2023-01' ? '2023-01-31' : '2023-02-28' } })), held(m, open + 149986)])
    const next = doc('l2', 'loan_statement', '2023-02-01', '2023-02-28', [{ type: 'loan_payment', date: '2023-02-05', total_cents: 50025, principal_cents: 20101, interest_cents: 29924, escrow_cents: 0, fees_cents: 0 }, { type: 'loan_balance', date: '2023-02-28', principal_cents: 4959898 }], { subject: 'heron' })
    const [jan, feb] = [month('2023-01', 0, 20001, 30024), month('2023-02', 149986, 20101, 29924)]
    const go2 = (papers: Parameters<typeof run>[0], resolutions: Parameters<typeof run>[3] = []) => run([opening, bank('2023-01', 0, []), bank('2023-02', 0, []), next, ...papers], over, '2023-02', resolutions)
    const both = go2([jan, feb])
    expect([both.conflicts, both.unposted]).toEqual([[], []])
    expect(both.tb('2023-01')).toMatchObject({ Mortgage: -4979999, Interest: 30024 })
    expect(both.tb('2023-02')).toMatchObject({ Mortgage: -4959898, Interest: 59948 })
    // February's report is missing too: one payment or two, and no exact amount is stated for either.
    const one = go2([jan])
    expect(one.tb('2023-01')).toMatchObject({ Mortgage: -4979999, Interest: 30024 })
    const cf = one.conflicts.find((k) => k.kind === 'loan_split_differs')!
    expect(cf.note).toMatch(/one payment or two/)
    expect(one.at('2023-01').grade).toBe('not_proved')
    expect(go2([jan], [{ conflict: cf.id, reason: 'one payment', decided_by: 'owner', keep_fact: 'l2:r1' }]).tb('2023-01')).toMatchObject({ Mortgage: -4979899, Interest: 29924 })
  })
  it('a separate $1 fee on a whole-dollar report is not taken into the payment', () => {
    for (const order of [[0, 1, 2], [2, 0, 1]]) {
      const ls = ([['loan.heron', 20000], ['loan_interest', 30000], ['fee', 100]] as const)
      const r = pl('2023-01', [['rent', 200000]], { amounts: 'whole_dollars' }, [held('2023-01', 0, 'opening'), ...order.map((i) => ls[i]).map(([category, amount_cents]) => ({ type: 'manager_payment', category, amount_cents, period: { from: '2023-01-01', to: '2023-01-31' } })), held('2023-01', 149900)])
      const x = run([opening, r, bank('2023-01', 0, []), statement], { ...over, roles, categories: { ...over.categories, fee: 'Fee' } }, '2023-01')
      expect(x.conflicts).toEqual([])
      expect(x.unposted).toEqual([])
      expect(x.tb('2023-01')).toMatchObject({ Mortgage: -4979999, Interest: 30024, Fee: 100 })
    }
  })
  it('the same in whole dollars', () => {
    const r = pl('2023-01', [['rent', 200000]], { amounts: 'whole_dollars' }, [held('2023-01', 0, 'opening'), ...([['loan.heron', 20000], ['loan_interest', 30000]] as const).map(([category, amount_cents]) => ({ type: 'manager_payment', category, amount_cents, period: { from: '2023-01-01', to: '2023-01-31' } })), held('2023-01', 150000)])
    const x = run([opening, r, bank('2023-01', 0, []), statement], over, '2023-01')
    expect(x.unposted).toEqual([])
    expect(x.tb('2023-01')).toMatchObject({ Mortgage: -4979999, Interest: 30024 })
    expect(grade(x)).toEqual(['dollar'])
  })
  it('the loan is not proved by a balance printed before a payment that had already left could arrive', () => {
    // Paid on January 30; the lender's January balance does not have it yet, and nothing says how it splits.
    const early = doc('l', 'loan_statement', '2023-01-01', '2023-01-31', [{ type: 'loan_balance', date: '2023-01-31', principal_cents: 5000000 }], { subject: 'heron' })
    const r = pl('2023-01', [['rent', 200011]], {}, [held('2023-01', 0, 'opening'), { type: 'manager_payment', category: 'loan.heron', amount_cents: 50025, date: '2023-01-30', vendor: 'Heron Bank' }, held('2023-01', 149986)])
    const x = run([opening, r, bank('2023-01', 0, []), early], over, '2023-01')
    expect(x.at('2023-01').accounts.find((k) => k.account === 'Mortgage')!.grade).toBe('not_proved')
  })
  it('is still held when only one amount is printed, and never goes whole to principal', () => {
    for (const papers of [[], [plan]]) {
      const x = go([['loan.heron', 53025]], papers)
      expect(x.unposted[0].reason).toMatch(/does not split this loan payment/)
      expect(x.tb('2023-01')).toMatchObject({ Mortgage: -5000000 })
      expect(x.tb('2023-01')).not.toHaveProperty('Interest')
    }
    // Next to a line for another cost it is no more split than before.
    expect(go([['loan.heron', 53025], ['repairs', 1000]], []).unposted[0].reason).toMatch(/does not split this loan payment/)
  })
})

describe('a cause that is not the cause', () => {
  it('a payment sent as the books end waits for the next statement, though a line of the last one was skipped', () => {
    const january = bank('2023-01', 0, [IN, ['2023-01-09', 12345, 'REFUND HERON FENCING']])
    const cut = { ...january, facts: january.facts.filter((f) => f.type !== 'bank_transaction' || f.amount_cents !== 12345) }
    const x = run([owner, cut, pl('2023-01', [['rent', 200000]], {}, [held('2023-01', 0, 'opening'), { type: 'manager_remittance', date: '2023-01-27', amount_cents: 150000 }, held('2023-01', 50000)])], {}, '2023-01')
    // February's statement is not missing: these books do not reach it. By the bank's dates the manager still has the money.
    expect(x.clearing).toEqual([])
    expect(x.tb('2023-01')).toMatchObject({ 'Held by Marlin': 200000 })
    expect(x.gapList.map((g) => g.paper).join()).not.toMatch(/no bank account is set up/)
    expect(x.at('2023-01').accounts.find((a) => a.account === 'Held by Marlin')!.grade).toBe('not_proved')
  })
})
