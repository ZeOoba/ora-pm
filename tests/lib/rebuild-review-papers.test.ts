// Second independent review of the rebuild engine: papers written by hand from docs/rebuild.md before the engine was
// read. The first block holds what the engine called proved and was not; the second, ordinary paperwork it refused.
import { describe, expect, it } from 'vitest'
import { SetupSchema, detect, roundingAllowance, type BookEntry } from '../../server/lib/rebuild'
import { bank, doc, held, kestrel, lastDay, longReport, noBank, pl, remit, rows, run, twoYards, type Row } from '../fixtures/rebuild-review-papers'

const WHOLE = { amounts: 'whole_dollars' }
const TWO = { ...noBank, properties: twoYards }
const NO_MANAGER = { managers: [] }
/** Rent 2,000 or more, repairs 450 and fee 100, in whole dollars with both balances. */
const month = (m: string, open: number, over: Record<string, unknown> = {}, rent = 200000) => pl(m, [['rent', rent], ['repairs', 45000], ['fee', 10000]], { ...WHOLE, ...over }, [held(m, open, 'opening'), held(m, open + rent - 55000)])
/** The same in cents. The balance follows the true costs, whatever category they were read into. */
const exact = (m: string, open: number, repairs = 45001, fee = 10000) => pl(m, [['rent', 200012], ['repairs', repairs], ['fee', fee]], {}, [held(m, open, 'opening'), held(m, open + 145011)])
const year = (list: Row[], over: Record<string, unknown> = {}, to = '2023-03-31') => longReport('ytd', '2023-01-01', to, list, over)
const contribution = (id: string, over: Record<string, unknown> = {}) => doc(id, 'owner_record', '2023-01-10', '2023-01-10', [{ type: 'owner_record', date: '2023-01-10', kind: 'contribution', amount_cents: 100037, description: 'Owner contribution' }], over)
const ownerBank = () => [bank('2023-01', 0, [['2023-01-10', 100037, 'OWNER CONTRIBUTION']]), bank('2023-02', 100037, []), bank('2023-03', 100037, [])]
const sheet = (d: string, accounts: string[], amount_cents: number, side = 'debit') => doc(`sheet-${accounts[0]}`, 'cpa_schedule', d, d, [{ type: 'account_balance', date: d, accounts, side, amount_cents }])
const grades = (x: ReturnType<typeof run>) => x.months.map((m) => m.grade)

describe('never called proved when it is not', () => {
  it('a month with no bank account, manager or loan to send a paper', () => {
    expect(grades(run([], { bank_accounts: [], managers: [] }, '2023-02'))).toEqual(['not_proved', 'not_proved'])
  })
  it('a statement whose closing balance is dated before its last day', () => {
    const b = bank('2023-01', 0, [['2023-01-10', 100037, 'OWNER CONTRIBUTION']])
    b.facts.forEach((f) => { if (f.type === 'bank_balance' && f.when === 'closing') f.date = '2023-01-15' })
    const x = run([b, contribution('o')], NO_MANAGER, '2023-01')
    expect(grades(x)).toEqual(['not_proved'])
    expect(x.at('2023-01').needs[0].detail).toMatch(/closing balance is dated 2023-01-15/)
  })
  it('whole dollars that pass as cents because the page prints a rate such as 8.00%', () => {
    const p = pl('2023-01', [['rent', 200000], ['fee', 16000]], {}, [held('2023-01', 184000)])
    const quotes = ['Rent $2,000', 'Management fee 8.00% at $1.25 a foot $160', 'Ending cash $1,840']
    p.facts.forEach((f, i) => { f.source.quote = quotes[i] })
    expect(run([p], noBank, '2023-01').rejected[0].problems.join()).toMatch(/no amount on it shows cents/)
  })
  it('later months, after a sum of a bank account and another account did not agree', () => {
    const x = run([...ownerBank(), contribution('o'), sheet('2023-02-28', ['Checking', 'Escrow'], 150037)], NO_MANAGER)
    expect(grades(x).slice(1)).toEqual(['not_proved', 'not_proved'])
    expect(x.gapList[0].effects.map((e) => e.account)).toEqual(['Escrow'])
  })
  it('any month of a year whose report states other remittances', () => {
    const ms = ['2023-01', '2023-02']
    const x = run([...ms.map((m) => pl(m, [['rent', 200012]], {}, [remit(`${m}-20`, 200012), held(m, 0)])), ...ms.map((m, i) => bank(m, 200012 * i, [[`${m}-21`, 200012, 'MARLIN REALTY MGMT']])),
      doc('y', 'manager_statement', '2023-01-01', '2023-02-28', [{ type: 'manager_remittance', amount_cents: 300000, period: { from: '2023-01-01', to: '2023-02-28' } }], { subject: 'marlin', use: 'control' })], {}, '2023-02')
    expect(grades(x)).toEqual(['not_proved', 'not_proved'])
  })
  it('an exact amount for a missing month, when another category shows that a month was misread', () => {
    const all: Row[] = [['rent', 600036], ['repairs', 135003], ['fee', 30000]]
    const clean = run([exact('2023-01', 0), exact('2023-03', 290022), year(all)], noBank)
    expect(clean.at('2023-03').corrections.find((c) => c.account === 'Repairs')).toMatchObject({ amount_cents: 45001 })
    // January's repairs were read as the fee and the fee as repairs: its balance still agrees.
    const swapped = run([exact('2023-01', 0, 10000, 45001), exact('2023-03', 290022), year(all)], noBank)
    for (const a of ['Rent', 'Repairs', 'Fee']) expect(swapped.at('2023-03').corrections.find((c) => c.account === a)).toMatchObject({ amount_cents: null })
    expect(swapped.controls.find((c) => c.category === 'fee')!.note).toMatch(/already .* more than this report/)
  })
  it('the year so far of one property as the whole company\'s', () => {
    const only = (over: object) => doc('t', 'manager_statement', '2023-01-01', '2023-01-31', [{ type: 'control_total', period: { from: '2023-01-01', to: '2023-01-31' }, account: 'Rent', side: 'credit', amount_cents: 200000, ...over }], { subject: 'marlin', use: 'control', ...WHOLE })
    const why = (p: ReturnType<typeof only>) => run([month('2023-01', 0), p], TWO, '2023-01').at('2023-01').accounts.find((a) => a.account === 'Rent')!.grade
    expect(why(only({}))).toBe('dollar')
    expect(why(only({ property: 'north' }))).toBe('not_proved')
  })
  it('an amount for a second copy of an owner\'s record or a closing: it asks whether both are real', () => {
    const x = run([...ownerBank(), contribution('o'), contribution('o2', { source_uri: 'https://files.example.test/o' })], NO_MANAGER)
    expect(x.conflicts.map((c) => c.kind)).toEqual(['possible_second_copy'])
    expect(x.at('2023-03').corrections.find((c) => c.account === 'Capital')).toMatchObject({ amount_cents: null })
  })
  it('months whose costs are each read two dollars high, every month', () => {
    // Each month alone is inside its own rounding. Costs that differ every month do not all lean one way for years.
    const ms = Array.from({ length: 24 }, (_, i) => `${2023 + Math.floor(i / 12)}-${String((i % 12) + 1).padStart(2, '0')}`)
    let open = 0
    const papers = (by: number) => ms.map((m, i) => { const [repairs, fee] = [40000 + i * 1300, 9000 + i * 100]; const p = pl(m, [['rent', 200000], ['repairs', repairs + by], ['fee', fee]], WHOLE, [held(m, open, 'opening'), held(m, open += 200000 - repairs - fee)]); return p })
    expect(new Set(grades(run(papers(0), noBank, '2024-12')))).toEqual(new Set(['dollar']))
    open = 0
    expect(run(papers(200), noBank, '2024-12').at('2024-12').grade).toBe('not_proved')
  })
  it('an account by the manager\'s year total, while a line of the bank statement is missing', () => {
    const invoice = doc('roof', 'invoice', '2023-01-10', '2023-01-10', [{ type: 'bill', vendor: 'Orchid Roofing', date: '2023-01-10', amount_cents: 51500, category: 'repairs', description: 'Roof patch' }])
    const world = (read: boolean) => {
      const b = bank('2023-01', 0, [['2023-01-05', 100037, 'OWNER CONTRIBUTION'], ['2023-01-18', -51500, 'CHECK 1044 ORCHID ROOFING']])
      if (!read) b.facts = b.facts.filter((f) => !(f.type === 'bank_transaction' && f.amount_cents < 0))
      return run([b, contribution('o'), invoice, exact('2023-01', 0), year([['repairs', 45001]], {}, '2023-01-31')], {}, '2023-01').at('2023-01').accounts.find((a) => a.account === 'Repairs')!
    }
    expect(world(true).grade).toBe('not_proved') // the total is the manager's share only
    expect(world(false).grade).toBe('not_proved') // and it equals the books only because the check is missing
  })
  it('the money a manager holds, when the bank statement that would show a remittance is missing or shows another amount', () => {
    const manager = pl('2023-01', [['rent', 200012]], {}, [remit('2023-01-25', 150012), held('2023-01', 0, 'opening'), held('2023-01', 50000)])
    const holds = (papers: Parameters<typeof run>[0]) => run([manager, ...papers], {}, '2023-01').at('2023-01').accounts.find((a) => a.account === 'Held by Marlin')!
    expect(holds([bank('2023-01', 0, [['2023-01-26', 150012, 'MARLIN REALTY MGMT']])])).toMatchObject({ grade: 'cent', net_cents: 50000 })
    expect(holds([])).toMatchObject({ grade: 'not_proved' })
    expect(holds([bank('2023-01', 0, [['2023-01-26', 150112, 'MARLIN REALTY MGMT']])])).toMatchObject({ grade: 'not_proved' })
    // Really on its way: the bank statement is here and shows nothing yet.
    expect(holds([bank('2023-01', 0, [])])).toMatchObject({ grade: 'cent', net_cents: 200012 })
  })
  it('the money a manager holds, when the last report of one property is missing', () => {
    const x = run([month('2023-01', 0, { id: 'n1', properties: ['north'] }), month('2023-01', 0, { id: 's1', properties: ['south'] }), month('2023-02', 145000, { id: 's2', properties: ['south'] })], TWO, '2023-02')
    expect(x.at('2023-02').accounts.find((a) => a.account === 'Held by Marlin')!.grade).toBe('not_proved')
  })
  it('an exact amount on an account that also holds rounded ones', () => {
    // The loan payment has no statement, so its interest is unknown; the skipped deposit of rent paid to the bank is known.
    const x = run([pl('2023-12', [['rent', 200000]], WHOLE, [held('2023-12', 0, 'opening'), held('2023-12', 200000)]), pl('2024-01', [['rent', 200000]], WHOLE, [held('2024-01', 400000)]),
      doc('cpa', 'cpa_schedule', '2023-12-31', '2023-12-31', [{ type: 'cpa_line', entry: 'a', date: '2023-12-31', account: 'Interest', side: 'debit', amount_cents: 12345, description: 'Accrued interest' }, { type: 'cpa_line', entry: 'a', date: '2023-12-31', account: 'AP', side: 'credit', amount_cents: 12344, description: 'Accrued interest' }])],
    { ...noBank, books_from: '2023-12', managers: [{ key: 'marlin', name: 'Marlin Realty Mgmt', account: 'Held by Marlin', from: '2023-12' }] }, '2024-01')
    expect(x.at('2024-01').corrections.find((c) => c.account === 'RE')).toMatchObject({ amount_cents: null, about_cents: 12345 })
    expect(x.at('2024-01').corrections.find((c) => c.account === 'AP')).toMatchObject({ amount_cents: -12344 })
    expect(x.at('2024-01').accounts.find((a) => a.account === 'RE')!.why).toMatch(/about \$123\.45 debit is missing/)
  })
})

describe('ordinary paperwork is not refused', () => {
  it('a property with nothing to report, next to a report for all of them', () => {
    const x = run([month('2023-01', 0, { id: 'n', properties: ['north'] }), month('2023-01', 0, { id: 'all' })], TWO, '2023-01')
    expect(grades(x)).toEqual(['dollar'])
    expect(x.tb().Rent).toBe(-200000)
  })
  it('one file with two properties whose amounts are the same', () => {
    const file = { sha256: 'cd'.repeat(32), document: 'both.xlsx' }
    const x = run([month('2023-01', 0, { id: 'n', properties: ['north'], ...file }), month('2023-01', 0, { id: 's', properties: ['south'], ...file })], TWO, '2023-01')
    expect(x.tb().Rent).toBe(-400000)
    expect(grades(x)).toEqual(['dollar'])
  })
  it('one report with a column and a balance for each property', () => {
    const facts = ['north', 'south'].flatMap((property) => [...rows('2023-01', [['rent', 200000], ['repairs', 50000]]), held('2023-01', 0, 'opening'), held('2023-01', 150000)].map((f) => ({ ...f, property })))
    const x = run([doc('columns', 'manager_statement', '2023-01-01', '2023-01-31', facts, { subject: 'marlin', ...WHOLE })], TWO, '2023-01')
    expect(grades(x)).toEqual(['dollar'])
    expect(x.at('2023-01').accounts.find((a) => a.account === 'Held by Marlin')).toMatchObject({ net_cents: 300000, grade: 'dollar' })
  })
  it('a year-to-date report for each property that repeats its closing balance', () => {
    const papers = ['north', 'south'].flatMap((k) => [month('2023-01', 0, { id: `a-${k}`, properties: [k] }), month('2023-02', 145000, { id: `b-${k}`, properties: [k] }),
      doc(`y-${k}`, 'manager_statement', '2023-01-01', '2023-02-28', [{ type: 'manager_receipt', category: 'rent', amount_cents: 400000, period: { from: '2023-01-01', to: '2023-02-28' } }, held('2023-02', 290000)], { subject: 'marlin', use: 'control', properties: [k], ...WHOLE })])
    expect(grades(run(papers, TWO, '2023-02'))).toEqual(['dollar', 'dollar'])
  })
  it('a report or total for one property, when the months do not say which property is which', () => {
    const months = [month('2023-01', 0), month('2023-02', 145000)]
    const x = run([...months, year([['rent', 100000]], { ...WHOLE, properties: ['north'] }, '2023-02-28')], TWO, '2023-02')
    expect(x.controls[0]).toMatchObject({ result: 'cannot_check', note: expect.stringContaining('property') })
    expect(grades(x)).toEqual(['dollar', 'dollar'])
    const total = (property: string, amount_cents: number) => ({ type: 'control_total', period: { from: '2023-01-01', to: '2023-02-28' }, account: 'Rent', side: 'credit', amount_cents, property })
    const totals = (list: ReturnType<typeof total>[]) => run([...months, doc('t', 'manager_statement', '2023-01-01', '2023-02-28', list, { subject: 'marlin', use: 'control', ...WHOLE })], TWO, '2023-02').controls.map((c) => c.result)
    expect(totals([total('north', 100000)])).toEqual(['cannot_check'])
    expect(totals([total('north', 100000), total('south', 300000)])).toEqual(['agrees_to_the_dollar'])
    expect(totals([total('north', 100000), total('south', 400000)])).toEqual(['differs'])
  })
  it('a missing bank statement is named for the deposits a tenant may have paid into it', () => {
    const x = run([...ownerBank().slice(0, 2), contribution('o')], NO_MANAGER)
    expect(x.gapList.find((g) => g.paper.startsWith('bank statement'))!.effects.map((e) => e.account)).toContain('Deposits')
  })
  it('two lines of one return that go to one account', () => {
    const total = (amount_cents: number) => ({ type: 'control_total', period: { from: '2023-01-01', to: '2023-01-31' }, account: 'Repairs', side: 'debit', amount_cents })
    const x = (list: ReturnType<typeof total>[]) => run([exact('2023-01', 0), doc('r', 'tax_return', '2023-01-01', '2023-01-31', list, { use: 'control' })], noBank, '2023-01')
    expect(x([total(40001), total(5000)]).controls.map((c) => c.result)).toEqual(['agrees'])
    expect(x([total(45001), total(45001)]).controls.map((c) => c.result)).toEqual(['agrees']) // one total, printed twice
    expect(x([total(40001), total(5001)]).controls.map((c) => c.result)).toEqual(['differs'])
  })
  it('a report that cuts the cents off every amount: those all lean one way', () => {
    const list = Array.from({ length: 40 }, (_, i) => 10000 + i * 700)
    expect(roundingAllowance(list, 100)).toBeGreaterThanOrEqual(2600)
    expect(roundingAllowance(list, 100)).toBeLessThan(4000)
    expect(roundingAllowance(list, 50)).toBe(Math.floor(150 * Math.sqrt(40)))
    const out = list.reduce((s, n) => s + n, 0) + 2000
    const x = run([doc('cut', 'manager_statement', '2023-01-01', lastDay('2023-01'), [...list.map((amount_cents, i) => ({ type: 'manager_payment', category: 'repairs', vendor: `Vendor ${i}`, amount_cents, date: '2023-01-10' })), held('2023-01', 0, 'opening'), held('2023-01', -out)], { subject: 'marlin', ...WHOLE, rounding_cents: 100 })], noBank, '2023-01')
    expect(grades(x)).toEqual(['dollar'])
  })
})

describe('the manager\'s report against someone else\'s books', () => {
  const company = kestrel()
  const setup = SetupSchema.parse({ format: 'rebuild-setup/1', through: '2023-12', companies: [company] })
  const book = { id: 'kestrel', name: company.name, aliases: [], basis: 'cash' as const, from: '2023-01', through: '2023-12', accounts: company.accounts, capitalize_over_cents: 500_000 }
  const ms = Array.from({ length: 12 }, (_, i) => `2023-${String(i + 1).padStart(2, '0')}`)
  let n = 0
  const entry = (date: string, debit: string, credit: string, cents: number, name: string, memo = name): BookEntry => ({ id: `b${++n}`, company: 'kestrel', date, name, memo, lines: [{ account: debit, debit_cents: cents, credit_cents: 0 }, { account: credit, debit_cents: 0, credit_cents: cents }] })
  /** Books kept from the manager's reports: two tenants, repairs and the fee, through the manager's account. */
  const kept = (m: string) => [entry(`${m}-03`, 'Held by Marlin', 'Rent', 120012, 'Tern Pottery'), entry(`${m}-04`, 'Held by Marlin', 'Rent', 80000, 'Plover Prints'), entry(`${m}-12`, 'Repairs', 'Held by Marlin', 45020, 'Sturdy Doors'), entry(`${m}-28`, 'Fee', 'Held by Marlin', 10030, 'Marlin Realty Mgmt')]
  // No remittance on the report, only income and costs.
  const report = (m: string, rent = 200000) => pl(m, [['rent', rent], ['repairs', 45000], ['fee', 10000]], WHOLE)
  const find = (entries: BookEntry[], papers = ms.map((m) => report(m))) => detect({ companies: [book], entries }, { papers, companies: setup.companies })

  it('says once that only the net was booked, even when the report does not print what it sent', () => {
    const net = entry('2023-07-05', 'Checking', 'Rent', 144962, 'Marlin Realty Mgmt', 'June proceeds')
    // One tenant paid July's rent in June, so the books show that tenant in neither month: one cause, one finding.
    const f = find([...ms.filter((m) => m !== '2023-06').flatMap(kept).filter((e) => e.date !== '2023-07-04'), net], ms.map((m) => report(m, m === '2023-06' ? 280000 : m === '2023-07' ? 120000 : 200000)))
    expect(f.map((x) => [x.detector, x.month])).toEqual([['manager_disagrees', '2023-06']])
    expect(f[0]).toMatchObject({ entries: [net.id], explanation: expect.stringMatching(/^Only the \$1,449\.62/) })
  })
  it('names the entry that makes the difference', () => {
    const extra = entry('2023-05-20', 'Repairs', 'Held by Marlin', 380000, 'Bracket Interiors', 'Dock work')
    const f = find([...ms.flatMap(kept), extra]).filter((x) => x.detector === 'manager_disagrees')
    expect(f.map((x) => [x.month, x.entries])).toEqual([['2023-05', [extra.id]]])
  })
  it('still reports each month when costs are missing and no net payment is in the books', () => {
    const f = find(ms.flatMap(kept).filter((e) => !(e.date.startsWith('2023-06') && e.lines[1].account === 'Held by Marlin')))
    expect(f.filter((x) => x.detector === 'manager_disagrees').map((x) => x.month)).toEqual(['2023-06'])
    expect(f.some((x) => x.explanation.startsWith('Only the'))).toBe(false)
  })
})
