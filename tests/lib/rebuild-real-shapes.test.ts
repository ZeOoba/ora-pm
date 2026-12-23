// Shapes met on real papers, written again by hand with invented names and amounts: a second report that adds to the
// first, a year report that leaves out what it never prints, one closing line for two companies, and what is said when
// a balance, a line or a date cannot be known.
import { describe, expect, it } from 'vitest'
import { SetupSchema, coverage, coverageMarkdown, gaps, ledgerLines, rebuild, trialBalanceAt, type Paper } from '../../server/lib/rebuild'
import { scoreExplained, type Balances, type StatedGaps } from '../../scripts/rebuild/score'
import { books, month, report, sheet, twoSites, willow, type F } from '../fixtures/rebuild-report-papers'

const op = { bank_accounts: [{ key: 'op', account: 'Bank', from: '2023-01' }] }
const noManager = { managers: [], ...op }
const line = (type: string, category: string, amount_cents: number, date: string): F => ({ type, category, amount_cents, date })
const cash = (when: string, date: string, amount_cents: number): F => ({ type: 'manager_balance', when, date, amount_cents })
const pine = (id: string, m: string, facts: F[], over: object = {}) => sheet(id, 'manager_statement', month(m), facts, { subject: 'pine', ...over })
const bank = (m: string, open: number, txs: [string, number, string][], close?: number) => sheet(`bank-${m}`, 'bank_statement', month(m), [
  { type: 'bank_balance', when: 'opening', date: month(m)[0], amount_cents: open }, ...txs.map(([date, amount_cents, description]) => ({ type: 'bank_transaction', date, amount_cents, description })),
  { type: 'bank_balance', when: 'closing', date: month(m)[1], amount_cents: close ?? open + txs.reduce((s, t) => s + t[1], 0) }], { subject: 'op' })

describe('a second report that adds to the first', () => {
  const first = () => pine('jan', '01', [line('manager_receipt', 'rent', 2_000_00, '2023-01-05'), line('manager_payment', 'repairs', 300_00, '2023-01-20'), cash('closing', '2023-01-31', 1_700_00)])
  const roof = (over: object = {}) => pine('jan-roof', '01', [{ type: 'manager_remittance', amount_cents: -9_000_00, date: '2023-01-22', paid_to: 'member' }, line('manager_payment', 'repairs', 9_000_00, '2023-01-23')], over)
  it('is used with it when it is marked, and the balance the first one prints still holds', () => {
    const x = books([first(), roof({ adds_to: 'jan' })], {}, [], '2023-01')
    expect(x.conflicts).toEqual([])
    expect(x.tb()).toEqual({ Rent: -2_000_00, Repairs: 9_300_00, 'Held by Pinecrest': 1_700_00, Capital: -9_000_00 })
    expect(x.at('01').grade).toBe('cent')
  })
  it('is still used when the first report was filed twice and the copy it names was set aside', () => {
    const copy = pine('jan-copy', '01', first().facts.map(({ id: _id, source, ...f }) => ({ ...f, quote: source.quote })))
    expect(books([first(), copy, roof({ adds_to: 'jan-copy' })], {}, [], '2023-01')).toMatchObject({ conflicts: [], duplicates: [{ dropped: 'jan-copy' }] })
  })
  it('is a rival when nothing marks it, and neither is used', () => {
    const x = books([first(), roof()], {}, [], '2023-01')
    expect(x.conflicts.map((c) => c.kind)).toEqual(['two_manager_statements'])
    expect(x.tb()).toEqual({})
  })
  it('stays a rival of another version of the first, and two additions are not rivals of each other', () => {
    const other = pine('jan-v2', '01', [line('manager_receipt', 'rent', 2_100_00, '2023-01-05'), cash('closing', '2023-01-31', 2_100_00)])
    const x = books([first(), roof({ adds_to: 'jan' }), other], {}, [], '2023-01')
    expect(x.tb()).toEqual({})
    expect(x.unposted.map((u) => u.fact)).toContain('jan-roof:f2')
    const chosen = books([first(), roof({ adds_to: 'jan' }), other], {}, [{ conflict: x.conflicts[0].id, keep_fact: 'jan:f3', reason: 'the manager withdrew the other one', decided_by: 'pat' }], '2023-01')
    expect(chosen.tb()).toMatchObject({ Repairs: 9_300_00 })
    const more = pine('jan-key', '01', [line('manager_receipt', 'rent', 10_00, '2023-01-09'), line('manager_payment', 'repairs', 10_00, '2023-01-09')], { adds_to: 'jan' })
    expect(books([first(), roof({ adds_to: 'jan' }), more], {}, [], '2023-01')).toMatchObject({ conflicts: [] })
  })
  it('is refused by name when it adds to nothing, to another month, or to another addition', () => {
    const why = (papers: Paper[]) => books(papers, {}, [], '2023-02').rejected.map((p) => [p.paper, p.problems[0]])
    expect(why([first(), roof({ adds_to: 'feb' })])).toEqual([['jan-roof', expect.stringMatching(/adds to feb, and that paper is not here/)]])
    const feb = pine('feb', '02', [line('manager_receipt', 'rent', 1_00, '2023-02-05')])
    expect(why([first(), feb, roof({ adds_to: 'feb' })])).toEqual([['jan-roof', expect.stringMatching(/feb is not one/)]])
    expect(why([first(), roof({ adds_to: 'jan' }), pine('third', '01', [line('manager_receipt', 'rent', 1_00, '2023-01-05')], { adds_to: 'jan-roof' })])).toEqual([['third', expect.stringMatching(/jan-roof is not one/)]])
  })
})

describe('a year report says nothing about what it does not print', () => {
  const lines = (m: string): F[] => [line('manager_receipt', 'rent', 1_000_10, `2023-${m}-05`), line('manager_receipt', 'deposit', 500_00, `2023-${m}-06`), line('manager_payment', 'repairs', 100_00, `2023-${m}-07`), line('manager_payment', 'works', 7_000_00, `2023-${m}-08`)]
  const over = { categories: { rent: 'Rent', repairs: 'Repairs', deposit: 'Deposits', works: 'Improvements' } }
  const q = (more: object = {}) => sheet('q', 'manager_statement', ['2023-01-01', '2023-03-31'], [['manager_receipt', 'rent', 3_000_30], ['manager_payment', 'repairs', 300_00]].map(([type, category, amount_cents]) => ({ type, category, amount_cents, period: { from: '2023-01-01', to: '2023-03-31' } }) as F), { subject: 'pine', use: 'control', ...more })
  it('neither for a missing month nor when every month is here', () => {
    for (const months of [['01', '02'], ['01', '02', '03']]) for (const more of [{}, { prints: 'profit_and_loss' }]) {
      const x = books([...months.map((m) => pine(`p-${m}`, m, lines(m))), q(more)], over)
      expect(x.controls.map((c) => c.category)).toEqual(['rent', 'repairs'])
      expect(JSON.stringify(x.gapList)).not.toMatch(/deposit, 2023|works, 2023/)
    }
  })
  it('unless it is declared to print it', () => {
    const x = books([pine('p-01', '01', lines('01')), pine('p-02', '02', lines('02')), q({ prints: ['works'] })], over)
    expect(x.controls.find((c) => c.category === 'works')).toMatchObject({ stated_cents: 0, found_cents: 14_000_00 })
    expect(books([q({ prints: ['nothing'] })], over).rejected[0].problems[0]).toMatch(/"nothing" is not one of this company's categories/)
  })
})

describe('one closing line for two companies', () => {
  const pair = (mine: F[], theirs: F[] | null, bankLine = -100_000_00) => {
    const setup = SetupSchema.parse({ format: 'rebuild-setup/1', through: '2023-02', companies: [willow(noManager), willow({ ...noManager, id: 'alder', name: 'Alder Bend Storage LLC' })] })
    const close = (company: string, facts: F[]) => { const p = sheet(`close-${company}`, 'closing_statement', ['2023-01-10', '2023-01-10'], facts); return { ...p, company } }
    const r = rebuild(setup, [close('willow', mine), ...(theirs ? [close('alder', theirs)] : []), bank('01', 0, [['2023-01-02', 100_000_00, 'WIRE IN'], ['2023-01-10', bankLine, 'WIRE OUT TITLE CO']]), bank('02', 100_000_00 + bankLine, [])], [], '2024-06-30')
    const months = coverage(setup, r)
    return { r, setup, months, gaps: gaps(setup, r, months).gaps, at: (c: string, m = '2023-02') => months.find((x) => x.company === c && x.month === m)!, tb: (c: string) => Object.fromEntries(trialBalanceAt(ledgerLines(r.entries, c), setup.companies.find((x) => x.id === c)!, '2023-02').map((x) => [x.account, x.net_cents])) }
  }
  const cl = (category: string, side: string, amount_cents: number, over: object = {}): F => ({ type: 'closing_line', entry: 'buy', date: '2023-01-10', category, side, amount_cents, description: `${category} at closing`, ...over })
  it('is not posted, and both companies are told that the split is missing', () => {
    const x = pair([cl('building', 'debit', 100_000_00), cl('cash', 'credit', 100_000_00), cl('fee', 'debit', 1_250_00, { shared_with: ['alder'] })], null)
    expect(x.tb('willow')).toMatchObject({ Building: 100_000_00 })
    expect(x.tb('willow')).not.toHaveProperty('PM Fee')
    for (const c of ['willow', 'alder']) {
      expect(x.gaps.filter((g) => g.company === c && /\$1,250\.00 on close-willow.*split of this line between the companies/.test(g.paper))).toHaveLength(1)
      expect(x.at(c, '2023-01').accounts.find((a) => a.account === 'PM Fee')).toMatchObject({ grade: 'not_proved' })
      expect(x.at(c, '2023-01').corrections.find((a) => a.account === 'PM Fee')).toMatchObject({ amount_cents: null })
      expect(x.at(c, '2023-02').grade).toBe('not_proved')
    }
  })
  it('is one gap each when both companies have a copy of the statement', () => {
    const fee = (o: string) => cl('fee', 'debit', 1_250_00, { shared_with: [o] })
    const x = pair([cl('building', 'debit', 100_000_00), cl('cash', 'credit', 100_000_00), fee('alder')], [fee('willow')])
    for (const c of ['willow', 'alder']) expect(x.gaps.filter((g) => g.company === c && /1,250\.00/.test(g.paper))).toHaveLength(1)
  })
  it('stops the closing, by name, when the rest does not balance without it', () => {
    const x = pair([cl('building', 'debit', 99_000_00), cl('cash', 'credit', 100_000_00), cl('fee', 'debit', 1_250_00, { shared_with: ['alder'] })], null)
    expect(x.tb('willow')).not.toHaveProperty('Building')
    expect(x.r.unposted.find((u) => u.amount_cents === 99_000_00)?.reason).toMatch(/until "fee at closing" \(1250\.00\) is split between the companies/)
  })
  it('names a company that exists', () => {
    expect(pair([cl('fee', 'debit', 1_00, { shared_with: ['birch'] })], null).r.rejected[0].problems[0]).toMatch(/shared_with "birch" is not another company/)
  })
})

describe('balances that disagree', () => {
  const held = (id: string, m: string, open: number, close: number) => sheet(id, 'manager_statement', month(m), [cash('opening', month(m)[0], open), cash('closing', month(m)[1], close)], { subject: 'pine', use: 'control' })
  it('do not stop the run when they are only on papers used as a check', () => {
    for (const papers of [[held('a', '01', 0, 500_00), held('b', '01', 0, 700_00)], [held('a', '01', 0, 500_00), held('b', '02', 600_00, 900_00)], [pine('p', '01', [line('manager_receipt', 'rent', 500_00, '2023-01-05'), cash('closing', '2023-01-31', 500_00)]), held('b', '02', 650_00, 900_00), held('c', '01', 0, 510_00)]]) {
      const x = books(papers, {}, [], '2023-02')
      expect(x.at('02').grade).toBe('not_proved')
      expect(coverageMarkdown(x.setup, x, x.months)).toMatch(/What to find or decide/)
    }
  })
  const rent: [string, number, string][] = [['2023-01-05', 400_00, 'DEPOSIT A']]
  it('say which one was probably misread when the next statement opens where the lines lead', () => {
    const x = books([bank('01', 0, rent, 490_00), bank('02', 400_00, [], 400_00)], noManager, [], '2023-02')
    expect(x.gapList.find((g) => /bank-01/.test(g.paper) && /may be misread/.test(g.paper))).toMatchObject({ effects: [], unplaced: [] })
    expect(x.at('01').grade).toBe('not_proved')
    // The unexplained deposit is the only amount needed; 90.00 is not.
    expect(JSON.stringify(x.months.map((m) => [m.corrections, m.unplaced]))).not.toMatch(/9000\b/)
  })
  it('give "about" when a balance is printed once and nothing confirms it, and the exact amount when a second one does', () => {
    const one = books([bank('01', 0, [], 90_00)], noManager, [], '2023-01')
    expect(one.gapList.map((g) => g.paper).join()).toMatch(/or the last balance itself was/)
    expect(one.at('01').corrections.find((c) => c.account === 'Bank')).toMatchObject({ amount_cents: null, about_cents: 90_00 })
    const two = books([bank('01', 0, [], 90_00), bank('02', 90_00, [])], noManager, [], '2023-02')
    expect(two.at('01').corrections.find((c) => c.account === 'Bank')).toMatchObject({ amount_cents: 90_00 })
  })
  it('are still checked when the report for all properties is set aside as a repeat', () => {
    const one = (p: string) => report('01', [['rent', 1_000]], { id: p, properties: [p] })
    const whole = (cents: number) => report('01', [['rent', 2_000]], { id: 'whole' }, [{ type: 'account_balance', date: '2023-01-31', accounts: ['Building'], side: 'debit', amount_cents: cents }])
    const x = books([one('east'), one('west'), whole(50_000_00)], twoSites, [], '2023-01')
    expect(x.duplicates.map((d) => d.dropped)).toEqual(['whole'])
    expect(x.tieouts.find((t) => t.accounts.includes('Building'))).toMatchObject({ paper_cents: 50_000_00, books_cents: 0, unexplained_cents: 50_000_00 })
    expect(x.at('01').accounts.find((a) => a.account === 'Building')).toMatchObject({ grade: 'not_proved' })
  })
})

describe('what is said about a missing amount', () => {
  it('a line missing from an opening sheet is given as the amount the sheet is short', () => {
    const o = (account: string, side: string, amount_cents: number): F => ({ type: 'opening_line', date: '2022-12-31', account, side, amount_cents })
    const x = books([sheet('open', 'opening_balance', ['2022-12-31', '2022-12-31'], [o('Building', 'debit', 80_000_00), o('Bank', 'debit', 5_000_00), o('Capital', 'credit', 97_000_00)])], noManager, [], '2023-01')
    expect(x.entries).toEqual([])
    const g = x.gapList.find((y) => /12,000\.00 short on the debit side, so a line was skipped or misread/.test(y.paper))!
    expect(x.at('01').unplaced).toContainEqual({ amount_cents: 12_000_00, gap: g.id })
  })
  const leasing = { ...noManager, accounts: [...willow().accounts, { name: 'Commissions', type: 'asset' as const }, { name: 'Commission cost', type: 'expense' as const }], categories: { ...willow().categories, commission: 'Commissions' }, leasing_commissions: { categories: ['commission'], asset: 'Commissions', expense: 'Commission cost' } }
  const lease = (): Paper => { const p = sheet('lease', 'lease', ['2023-01-01', '2025-12-31'], [{ type: 'lease_charge', tenant: 'Moss Tools', category: 'rent', from: '2023-01-01', to: '2025-12-31', monthly_cents: 500_00 }, { type: 'lease_term', tenant: 'Moss Tools', from: '2023-01-01', to: '2025-12-31' }]); return p }
  it('a payment around the start of a lease whose commission nobody read may be that commission, and its cost goes on for years', () => {
    const x = books([lease(), bank('01', 0, [['2023-01-02', 9_000_00, 'WIRE'], ['2023-01-20', -3_600_00, 'CHECK 7']])], leasing, [], '2024-03')
    const g = x.gapList.find((y) => /\$3,600\.00/.test(y.paper))!
    expect(g.paper).toMatch(/may be the commission for a lease whose commission was not read/)
    expect(g.effects.map((e) => e.account)).toEqual(expect.arrayContaining(['Commissions', 'Commission cost']))
    expect(x.months.find((m) => m.month === '2024-03')!.corrections.map((k) => k.account)).toContain('Commission cost')
    // Long after the lease began it is only a payment nobody explains.
    const late = books([lease(), bank('11', 9_000_00, [['2023-11-20', -3_600_00, 'CHECK 7']])], leasing, [], '2023-11')
    expect(late.gapList.find((y) => /\$3,600\.00/.test(y.paper))!.effects.map((e) => e.account)).not.toContain('Commission cost')
  })
  it('a deposit by a tenant whose lease is missing is rent, even when a commission bill names the tenant', () => {
    const bill = sheet('fee', 'invoice', ['2023-01-05', '2023-01-05'], [{ type: 'bill', vendor: 'Reed Brokers', invoice_no: '1', date: '2023-01-05', amount_cents: 700_00, category: 'commission', description: 'Leasing commission', tenant: 'Moss Tools' }])
    const x = books([bill, bank('01', 0, [['2023-01-09', 500_00, 'ZELLE MOSS TOOLS']])], leasing, [], '2023-01')
    expect(x.gapList.find((g) => /MOSS TOOLS/.test(g.paper))!.effects.map((e) => e.account)).toContain('Rent')
  })
  it('so is the other side of a CPA entry when only one line of it was read', () => {
    const x = books([sheet('cpa', 'cpa_schedule', ['2023-01-01', '2023-01-31'], [{ type: 'cpa_line', entry: 'a', date: '2023-01-31', account: 'Repairs', side: 'credit', amount_cents: 45_00, description: 'Reclass' }])], noManager, [], '2023-01')
    expect(x.at('01').unplaced.map((u) => u.amount_cents)).toEqual([45_00])
  })
  it('a closing with a line missing gives no exact amount for an account the missing line may be in', () => {
    const cl = (category: string, side: string, amount_cents: number): F => ({ type: 'closing_line', entry: 'buy', date: '2023-01-10', category, side, amount_cents, description: category })
    const x = books([sheet('close', 'closing_statement', ['2023-01-10', '2023-01-10'], [cl('building', 'debit', 2_000_00), cl('cash', 'credit', 90_000_00)])], noManager, [], '2023-01')
    expect(x.at('01').corrections.find((k) => k.account === 'Building')).toMatchObject({ amount_cents: null, about_cents: 2_000_00 })
    expect(x.at('01').unplaced.map((u) => u.amount_cents)).toEqual([88_000_00])
  })
  it('an escrow history for the year does not stand in for a loan statement: the principal is not proved by it', () => {
    const withLoan = { ...noManager, accounts: [...willow().accounts, { name: 'Escrow', type: 'asset' as const }], loans: [{ key: 'note', lender: 'Fernhill Bank', principal_account: 'Note', escrow_account: 'Escrow', from: '2023-01' }] }
    const st = (m: string, balance: number) => sheet(`note-${m}`, 'loan_statement', month(m), [{ type: 'loan_payment', date: `2023-${m}-01`, total_cents: 150_00, principal_cents: 100_00, interest_cents: 50_00, escrow_cents: 0, fees_cents: 0 }, { type: 'loan_balance', date: month(m)[1], principal_cents: balance }], { subject: 'note' })
    const open = sheet('open', 'opening_balance', ['2022-12-31', '2022-12-31'], [['Bank', 'debit', 600_00], ['Capital', 'debit', 400_00], ['Note', 'credit', 1_000_00]].map(([account, side, amount_cents]) => ({ type: 'opening_line', date: '2022-12-31', account, side, amount_cents }) as F))
    const history = sheet('escrow', 'loan_statement', ['2023-01-01', '2023-02-28'], [{ type: 'loan_balance', date: '2023-02-28', escrow_cents: 0 }], { subject: 'note' })
    const x = books([open, st('01', 900_00), history, bank('01', 600_00, [['2023-01-02', -150_00, 'FERNHILL BANK']]), bank('02', 450_00, [['2023-02-02', -150_00, 'FERNHILL BANK']])], withLoan, [], '2023-02')
    expect(x.proof('01', 'Note')).toMatchObject({ grade: 'cent' })
    expect(x.proof('02', 'Note')).toMatchObject({ grade: 'not_proved' })
  })
  it('a balance printed earlier does not prove a later month by the lines read since', () => {
    // The January closing is printed. February's lines are read, and its closing balance is not: a skipped line would not show.
    const jan = pine('p1', '01', [line('manager_receipt', 'rent', 100_00, '2023-01-05'), cash('opening', '2023-01-01', 0), cash('closing', '2023-01-31', 100_00)])
    const feb = pine('p2', '02', [line('manager_receipt', 'rent', 100_00, '2023-02-05')])
    const x = books([jan, feb], {}, [], '2023-02')
    expect(x.proof('01', 'Held by Pinecrest')).toMatchObject({ grade: 'cent' })
    expect(x.proof('02', 'Held by Pinecrest')).toMatchObject({ grade: 'not_proved' })
  })
  it('a cost only the year report mentions is named for the month that is missing', () => {
    const y = sheet('y', 'manager_statement', ['2023-01-01', '2023-02-28'], [['manager_receipt', 'rent', 200_10], ['manager_payment', 'utilities', 40_10]].map(([type, category, amount_cents]) => ({ type, category, amount_cents, period: { from: '2023-01-01', to: '2023-02-28' } }) as F), { subject: 'pine', use: 'control' })
    const x = books([pine('p1', '01', [line('manager_receipt', 'rent', 100_10, '2023-01-05'), cash('closing', '2023-01-31', 100_10)]), y], {}, [], '2023-02')
    expect(x.at('02').corrections.map((k) => k.account)).toContain('Utilities')
  })
  it('depreciation of a building the books never bought means that the opening balances are missing', () => {
    const cpa = sheet('cpa', 'cpa_schedule', ['2023-01-01', '2023-12-31'], [{ type: 'depreciation', kind: 'depreciation', date: '2023-12-31', amount_cents: 500_00 }])
    expect(books([cpa], { ...noManager, categories: { ...willow().categories } }, [], '2023-12').gapList.map((g) => g.paper).join()).toMatch(/opening balances as of 2022-12-31/)
  })
  it('a year with no escrow history, between years that have one, is named, and its balance is not worked out', () => {
    const withLoan = { ...noManager, accounts: [...willow().accounts, { name: 'Escrow', type: 'asset' as const }], loans: [{ key: 'note', lender: 'Fernhill Bank', principal_account: 'Note', escrow_account: 'Escrow', from: '2023-01' }] }
    const pays = Array.from({ length: 13 }, (_, i) => { const m = i < 12 ? `2023-${String(i + 1).padStart(2, '0')}` : '2024-01'; return sheet(`note-${m}`, 'loan_statement', [`${m}-01`, `${m}-28`], [{ type: 'loan_payment', date: `${m}-01`, total_cents: 200_00, principal_cents: 100_00, interest_cents: 50_00, escrow_cents: 50_00, fees_cents: 0 }], { subject: 'note' }) })
    const history = sheet('escrow-2024', 'loan_statement', ['2024-01-01', '2024-01-31'], [{ type: 'loan_balance', date: '2024-01-31', escrow_cents: 20_00 }], { subject: 'note' })
    const x = books([...pays, history], withLoan, [], '2024-01')
    expect(x.gapList.map((g) => g.paper).join('\n')).toMatch(/the Fernhill Bank escrow history for 2023: other years have one/)
    expect(x.at('11').corrections.find((k) => k.account === 'Escrow')).toMatchObject({ amount_cents: null })
  })
  it('the money a manager holds is not proved by the next report when the bank shows a payment no report explains', () => {
    // February's report is missing. March opens with 0.00, and the bank received 400.00 from the manager on March 2.
    const jan = pine('p1', '01', [cash('opening', '2023-01-01', 0), cash('closing', '2023-01-31', 0)])
    const mar = pine('p3', '03', [cash('opening', '2023-03-01', 0), cash('closing', '2023-03-31', 0)])
    const x = books([jan, mar, bank('01', 0, []), bank('02', 0, []), bank('03', 0, [['2023-03-02', 400_00, 'PINECREST MGMT']])], op, [], '2023-03')
    expect(x.at('02').corrections.find((k) => k.account === 'Held by Pinecrest')).toMatchObject({ amount_cents: null })
    const quiet = books([jan, mar, bank('01', 0, []), bank('02', 0, []), bank('03', 0, [])], op, [], '2023-03')
    expect(quiet.at('02').corrections.find((k) => k.account === 'Held by Pinecrest')).toBeUndefined()
  })
  it('a tenant that keeps paying more than its lease says is a charge nobody read, and a tenant that pays ahead is not', () => {
    const lease = sheet('l', 'lease', ['2023-01-01', '2023-12-31'], [{ type: 'lease_charge', tenant: 'Moss Tools', category: 'rent', from: '2023-01-01', to: '2023-12-31', monthly_cents: 100_00 }])
    const pays = (each: number, months = 8) => { let open = 0; return Array.from({ length: 12 }, (_, i) => { const m = String(i + 1).padStart(2, '0'); const n = i < months ? each : 0; const end = new Date(Date.UTC(2023, i + 1, 0)).toISOString().slice(0, 10); const p = sheet(`b-${m}`, 'bank_statement', [`2023-${m}-01`, end], [{ type: 'bank_balance', when: 'opening', date: `2023-${m}-01`, amount_cents: open }, ...(n ? [{ type: 'bank_transaction', date: `2023-${m}-05`, amount_cents: n, description: 'ACH MOSS TOOLS' }] : []), { type: 'bank_balance', when: 'closing', date: end, amount_cents: open + n }], { subject: 'op' }); open += n; return p }) }
    const accrual = { ...noManager, basis: 'accrual' as const }
    const gap = (x: ReturnType<typeof books>) => x.gapList.find((g) => /a charge on the lease for Moss Tools/.test(g.paper))
    const over = books([lease, ...pays(130_00, 12)], accrual, [], '2023-12')
    expect(gap(over)?.paper).toMatch(/it paid \$1,560\.00 .* billed \$1,200\.00/)
    expect(over.at('12').corrections.map((k) => k.account)).toContain('Rent')
    expect(gap(books([lease, ...pays(100_00, 12)], accrual, [], '2023-12'))).toBeUndefined()
  })
  it('on the cash basis, a receipt that is not what the lease charges is not called proved', () => {
    const lease = sheet('l', 'lease', ['2023-01-01', '2023-12-31'], [{ type: 'lease_charge', tenant: 'Moss Tools', category: 'rent', from: '2023-01-01', to: '2023-12-31', monthly_cents: 100_00 }])
    const x = (cents: number) => books([lease, bank('01', 0, [['2023-01-05', cents, 'ACH MOSS TOOLS']])], noManager, [], '2023-01')
    expect(x(100_00).at('01').grade).toBe('cent')
    expect(x(200_00).at('01').grade).toBe('cent') // two months at once
    const odd = x(130_00)
    expect(odd.at('01').grade).toBe('not_proved')
    expect(odd.gapList.map((g) => g.paper).join()).toMatch(/its lease as read charges \$100\.00 a month and nothing else/)
    expect(odd.at('01').corrections.map((k) => k.account)).toContain('Rent')
  })
  it('a tenant with no lease is named back through the months whose bank statements are missing', () => {
    const own = { ...noManager, basis: 'accrual' as const }
    const x = books([bank('01', 0, []), bank('04', 0, [['2023-04-03', 100_00, 'ACH MOSS TOOLS']])], own, [], '2023-04')
    const g = x.gapList.find((y) => /MOSS TOOLS/.test(y.paper))!
    expect(g.effects.filter((e) => e.account === 'Rent').map((e) => e.from)).toEqual(['2023-01-01'])
  })
  it('a skipped monthly bill stays named while an earlier payment to the same vendor could be hiding its trace', () => {
    const ms = Array.from({ length: 12 }, (_, i) => String(i + 1).padStart(2, '0'))
    const end = (m: string) => new Date(Date.UTC(2023, Number(m), 0)).toISOString().slice(0, 10)
    const bill = (m: string) => sheet(`cut-${m}`, 'invoice', [`2023-${m}-04`, `2023-${m}-04`], [{ type: 'bill', vendor: 'Fescue Lawns', invoice_no: `F${m}`, date: `2023-${m}-04`, amount_cents: 100_00, category: 'repairs', description: 'Mowing' }])
    const stmt = (m: string) => { const at = (n: number) => 9_000_00 - n * 100_00; const i = Number(m); return sheet(`b-${m}`, 'bank_statement', [`2023-${m}-01`, end(m)], [{ type: 'bank_balance', when: 'opening', date: `2023-${m}-01`, amount_cents: at(i - 1) }, { type: 'bank_transaction', date: `2023-${m}-15`, amount_cents: -100_00, description: 'ACH FESCUE LAWNS' }, { type: 'bank_balance', when: 'closing', date: end(m), amount_cents: at(i) }], { subject: 'op' }) }
    const accrual = { ...noManager, basis: 'accrual' as const }
    // The August bill is missing, and so is the statement that shows the payment of May's: each later payment settles the bill before.
    const hidden = books([...ms.filter((m) => m !== '08').map(bill), ...ms.filter((m) => m !== '05').map(stmt)], accrual, [], '2023-12')
    const named = (x: typeof hidden, m: string) => x.at(m).corrections.find((k) => k.account === 'Repairs')?.gaps.some((id) => /Fescue Lawns bill for 2023-08/.test(x.gapList.find((g) => g.id === id)!.paper)) ?? false
    expect(named(hidden, '12')).toBe(true)
    // With every statement here the payment has no bill, which says so by itself.
    const shown = books([...ms.filter((m) => m !== '08').map(bill), ...ms.map(stmt)], accrual, [], '2023-12')
    expect(named(shown, '12')).toBe(false)
  })
  it('a payment that could belong to either of two years is not given as the income or cost of one of them', () => {
    const pay: F = { type: 'loan_payment', date: '2022-12-01', total_cents: 1_000_00, principal_cents: 700_00, interest_cents: 300_00, escrow_cents: 0, fees_cents: 0 }
    const st = sheet('note-12', 'loan_statement', ['2022-12-01', '2022-12-31'], [pay], { subject: 'note' })
    const x = books([st], { ...noManager, books_from: '2022-12', bank_accounts: [{ key: 'op', account: 'Bank', from: '2022-12' }], loans: [{ key: 'note', lender: 'Fernhill Bank', principal_account: 'Note', from: '2022-12' }] }, [], '2024-01')
    const at = (m: string) => x.months.find((k) => k.month === m)!.corrections.find((c) => c.account === 'Interest')
    expect(at('2023-02')).toMatchObject({ amount_cents: null })
  })
  it('a payment assumed to have gone to the company\'s bank says so', () => {
    const p = (over: object) => books([pine('jan', '01', [line('manager_receipt', 'rent', 900_00, '2023-01-05'), { type: 'manager_remittance', amount_cents: 900_00, date: '2023-01-12', ...over }, cash('closing', '2023-01-31', 0)])], op, [], '2023-01')
    const silent = p({})
    expect(silent.clearing[0]).toMatchObject({ assumed: true })
    expect(silent.entries.find((e) => e.kind === 'manager_clearing')).toMatchObject({ match: expect.stringMatching(/assumption: the report does not say who was paid/) })
    expect(coverageMarkdown(silent.setup, silent, silent.months)).toMatch(/ASSUMPTION: the report does not say who was paid/)
    const said = p({ paid_to: 'company_bank' })
    expect(said.clearing[0]).toMatchObject({ assumed: false })
    expect(coverageMarkdown(said.setup, said, said.months)).not.toMatch(/ASSUMPTION/)
  })
  it('every paper taken as exact on trust is listed', () => {
    const x = books([report('01', [['rent', 2_000]], { amounts: 'spreadsheet' })], {}, [], '2023-01')
    expect(coverageMarkdown(x.setup, x, x.months)).toMatch(/Papers taken as exact because the facts file says so[\s\S]*pine-01\.txt \(pine-01\)/)
  })
})

describe('changes the second review made without a test', () => {
  it('a year total and the months it covers may each be rounded', () => {
    // Twelve different whole-dollar months, each up to 50 cents off: the year can be a few dollars from their sum.
    const ms = Array.from({ length: 12 }, (_, i) => String(i + 1).padStart(2, '0'))
    const span = { from: '2023-01-01', to: '2023-12-31' }
    const year = (off: number) => sheet('year', 'manager_statement', ['2023-01-01', '2023-12-31'], [{ type: 'manager_receipt', category: 'rent', amount_cents: (12 * 1_000 + 66 + off) * 100, period: span }], { subject: 'pine', use: 'control', amounts: 'whole_dollars' })
    let sum = 0
    const months = ms.map((m, i) => { sum += 1_000 + i; const d = new Date(Date.UTC(2023, i + 1, 0)).getUTCDate(); return sheet(`pine-${m}`, 'manager_statement', [`2023-${m}-01`, `2023-${m}-${d}`], [{ type: 'manager_receipt', category: 'rent', amount_cents: (1_000 + i) * 100, date: `2023-${m}-05` }, cash('closing', `2023-${m}-${d}`, sum * 100)], { subject: 'pine', amounts: 'whole_dollars' }) })
    const rent = (off: number) => books([...months, year(off)], {}, [], '2023-12').proof('12', 'Rent')!
    expect(rent(3)).toMatchObject({ grade: 'dollar' })
    expect(rent(3).rounding_cents).toBeGreaterThanOrEqual(3_00)
    expect(rent(8)).toMatchObject({ grade: 'not_proved' }) // more than rounding can do
  })
  it('one file read from different pages is two papers, and from the same page is a copy', () => {
    const slip = (id: string, page: number): Paper => { const p = sheet(id, 'deposit_detail', month('01'), [{ type: 'deposit_item', batch: 'b', date: '2023-01-05', tenant: 'Moss Tools', category: 'rent', amount_cents: 250_00 }]); const one = { sha256: 'ab'.repeat(32), document: 'scan.pdf' }; return { ...p, ...one, facts: p.facts.map((f) => ({ ...f, source: { ...f.source, ...one, section: undefined, page } })) } }
    const same = (a: number, b: number) => books([slip('s1', a), slip('s2', b)], noManager, [], '2023-01').duplicates.filter((d) => d.why === 'the same file twice').length
    expect(same(1, 1)).toBe(1)
    expect(same(1, 2)).toBe(0)
  })
})

describe('the scorer and rounding', () => {
  const b = (o: Record<string, number>): Map<string, Balances> => new Map([['a/2023-01', new Map(Object.entries(o))]])
  const g = (over: object): StatedGaps[] => [{ company: 'a', month: '2023-01', corrections: [], unplaced: [], ...over }]
  const rounding = [{ account: 'Rent', cents: 60 }]
  it('counts a month within rounding as tied to the dollar, never to the cent, whatever grade it claims', () => {
    expect(scoreExplained(b({ rent: -100_00, bank: 100_00 }), b({ rent: -100_40, bank: 100_40 }), g({ grade: 'dollar', rounding: [...rounding, { account: 'Bank', cents: 60 }] }))).toMatchObject({ tied: 0, toTheDollar: 1, claimedWrongly: 0 })
    expect(scoreExplained(b({ rent: -100_00, bank: 100_00 }), b({ rent: -100_40, bank: 100_40 }), g({ grade: 'cent', rounding: [...rounding, { account: 'Bank', cents: 60 }] }))).toMatchObject({ tied: 0, toTheDollar: 1, claimedWrongly: 1 })
    // Even when the cents happen to be right.
    expect(scoreExplained(b({ rent: -100_00, bank: 100_00 }), b({ rent: -100_00, bank: 100_00 }), g({ grade: 'dollar', rounding }))).toMatchObject({ tied: 0, toTheDollar: 1 })
  })
  it('does not count a month as explained to the cent when one account is only within rounding, or an amount matches only within rounding', () => {
    const off = [b({ rent: -100_00, bank: 100_00 }), b({ rent: -100_40, bank: 150_40, fee: -50_00 })] as const
    expect(scoreExplained(...off, g({ corrections: [{ account: 'Bank', amount_cents: 50_40, gaps: ['x'] }, { account: 'Fee', amount_cents: -50_00, gaps: ['x'] }], rounding }))).toMatchObject({ toTheCent: 0, named: 1 })
    const near = [b({ rent: -100_00, bank: 100_00 }), b({ rent: -100_00, bank: 150_30, fee: -50_30 })] as const
    expect(scoreExplained(...near, g({ corrections: [{ account: 'Fee', amount_cents: -50_30, gaps: ['x'] }], unplaced: [{ amount_cents: 50_00, gap: 'x', rounding_cents: 50 }] }))).toMatchObject({ toTheCent: 0, named: 1 })
  })
  it('counts every balance marked proved that is not right', () => {
    const accounts = [{ account: 'Rent', grade: 'cent' }, { account: 'Bank', grade: 'not_proved' }]
    expect(scoreExplained(b({ rent: -100_00, bank: 100_00 }), b({ rent: -100_40, bank: 100_40 }), g({ accounts, rounding }))).toMatchObject({ balancesProved: 1, balancesProvedWrongly: 1 })
  })
})
