// The reviewer's own papers (tests/fixtures/rebuild-hand-papers.ts): right books worked out by hand,
// written without reading the generator the engine was built against.
import { describe, expect, it } from 'vitest'
import { CLEARING_ACCOUNT, PaperSchema, SetupSchema, checkPaper, checkSetup, coverage, coverageMarkdown, gaps, ledgerLines, monthRange, rebuild, roundingAllowance, trialBalanceAt, type CompanyInput, type Paper } from '../../server/lib/rebuild'
import { provedTrialBalanceCsv } from '../../scripts/rebuild/run'
import { scoreExplained, type Balances } from '../../scripts/rebuild/score'
import { THROUGH, handBalances, handWorld } from '../fixtures/rebuild-hand-papers'
import { books, closingCash, month, report, sheet, twoSites, willow, type F } from '../fixtures/rebuild-report-papers'

const setupOf = (over: Partial<CompanyInput> = {}) => SetupSchema.parse({ format: 'rebuild-setup/1', through: '2023-03', companies: [willow(over)] })

const w = handWorld()
const setup = SetupSchema.parse({ format: 'rebuild-setup/1', through: THROUGH, companies: w.companies })
const all = w.papers.map((p) => PaperSchema.parse(p))
const lower = (m: Map<string, number>): Balances => new Map([...m].map(([a, n]) => [a.toLowerCase(), n]))
const hidden = new Map(w.companies.flatMap((c) => monthRange(c.books_from, THROUGH).map((m) => [`${c.id}/${m}`, lower(handBalances(w.truth, c, m))] as const)))

function run(papers: Paper[]) {
  const r = rebuild(setup, papers, [], '2026-12-01')
  const months = coverage(setup, r)
  const books = new Map(setup.companies.flatMap((c) => { const lines = ledgerLines(r.entries, c.id); return monthRange(c.books_from, THROUGH).map((m) => [`${c.id}/${m}`, lower(new Map(trialBalanceAt(lines, c, m).map((x) => [x.account, x.net_cents])))] as const) }))
  return { r, months, books, score: scoreExplained(books, hidden, months), gaps: gaps(setup, r, months).gaps }
}
const without = (...ids: string[]) => { const left = all.filter((p) => !ids.includes(p.id)); expect(left).toHaveLength(all.length - ids.length); return run(left) }

describe('papers written by hand', () => {
  it('ties all 57 company-months, posts everything and leaves nothing unaccounted for', () => {
    const x = run(all)
    expect(x.score).toMatchObject({ months: 57, tied: 57 })
    expect(x.r.unposted).toEqual([])
    expect(x.r.rejected).toEqual([])
    expect(x.months.filter((m) => m.state !== 'complete').map((m) => `${m.company} ${m.month}`)).toEqual([])
    expect([...new Set(x.r.notUsed.map((u) => u.reason))].sort()).toEqual([
      'dated before these books start; the opening balances should hold it', 'paid before these books start', 'still on its way when the books end; the next bank statement will show it', 'the payoff; the closing statement already records it'])
  })
  it('never calls a wrong month complete, whichever single paper is missing', () => {
    let untied = 0, named = 0
    const silent: string[] = []
    // Every paper was tried once by hand; the suite keeps each kind that used to slip through and a spread of the rest.
    const slipped = ['j-cpa-2021', 'k-cpa-2021', 'm-lease-bell', 'm-elec-2022-08', 'j-tax']
    for (const p of all.filter((x, i) => i % 6 === 0 || slipped.includes(x.id))) {
      const { books, months, score } = without(p.id)
      for (const m of months) if (m.state === 'complete') {
        const k = `${m.company}/${m.month}` as const
        const [got, want] = [books.get(k)!, hidden.get(k)!]
        // A bill nobody has paid yet, or paper with no trace anywhere else, cannot be missed by anyone.
        const off = [...new Set([...got.keys(), ...want.keys()])].filter((a) => (got.get(a) ?? 0) !== (want.get(a) ?? 0))
        if (off.length) silent.push(`${p.id} ${k} ${off.join()}`)
      }
      untied += score.months - score.tied
      named += score.toTheCent + score.named
    }
    expect(silent).toEqual([])
    expect(untied).toBeGreaterThan(200)
    expect(named / untied).toBeGreaterThan(0.9)
  }, 120_000)
})

describe('a missing paper', () => {
  it('bank statement: the next one fixes the cash amount, and later months are only carrying it', () => {
    const { months, gaps: g, score } = without('jb-op-2022-03')
    const jun = months.filter((m) => m.company === 'juniper')
    const mar = jun.find((m) => m.month === '2022-03')!
    expect(mar.state).toBe('incomplete')
    // Received 9,004.00 (sent February 28) and 9,005.00 from Birch, paid the 5,200.00 loan payment.
    expect(mar.corrections.find((c) => c.account === 'JB Checking')).toMatchObject({ amount_cents: 1_800_900 - 520_000 })
    // Birch's own reports prove the money left, so it waits by name for the statement that shows it arriving.
    expect(mar.corrections.find((c) => c.account === 'Held by Birch')).toBeUndefined()
    expect(mar.corrections.find((c) => c.account === CLEARING_ACCOUNT)).toMatchObject({ amount_cents: -1_800_900 })
    for (const m of ['2022-04', '2022-08']) expect(jun.find((x) => x.month === m)).toMatchObject({ state: 'carried' })
    expect(jun.find((x) => x.month === '2022-08')!.corrections.find((c) => c.account === 'JB Checking')).toMatchObject({ amount_cents: 1_280_900 })
    expect(g.map((x) => x.paper).join('\n')).toContain('bank statement jb-op for 2022-03: not in the folder')
    expect(score.unexplained).toBe(0)
  })
  it('loan statement: principal and escrow are known from the balances on either side', () => {
    const { months } = without('cedar-2021-08')
    const at = (m: string, a: string) => months.find((x) => x.company === 'juniper' && x.month === m)!.corrections.find((c) => c.account === a)
    // At the end of the missing month they are counted back over the next statement's lines, and no balance shows that all of
    // those were read: about. From the next balance the lender prints they are exact.
    expect(at('2021-08', 'Cedar Loan')).toMatchObject({ amount_cents: null, about_cents: 139_167 + 3 * 580 })
    expect(at('2021-08', 'Cedar Escrow')).toMatchObject({ amount_cents: null, about_cents: 110_000 })
    for (const m of ['2021-09', '2022-06']) {
      expect(at(m, 'Cedar Loan')).toMatchObject({ amount_cents: 139_167 + 3 * 580 })
      expect(at(m, 'Cedar Escrow')).toMatchObject({ amount_cents: 110_000 })
    }
    expect(at('2021-08', 'Mortgage Interest')).toMatchObject({ amount_cents: null }) // not worked out as what is left
  })
  it('manager statement: the remittance still reaches the bank, and what the manager holds is restated', () => {
    const { r, months, score } = without('birch-2022-03-31')
    expect(r.entries.filter((e) => e.match.includes('manager statement is missing'))).toHaveLength(1)
    const apr = months.find((x) => x.company === 'juniper' && x.month === '2022-04')!
    expect(apr.corrections.find((c) => c.account === 'JB Checking')).toBeUndefined()
    expect(apr.corrections.find((c) => c.account === 'Held by Birch')!.amount_cents).not.toBeNull()
    expect(score.unexplained).toBe(0)
  })
})

describe('reports in whole dollars', () => {
  const cash = (m: string, dollars: number, fact: number) => sheet(`bank-${m}`, 'bank_statement', month(m), [
    { type: 'bank_balance', when: 'opening', date: month(m)[0], amount_cents: fact }, { type: 'bank_transaction', date: `2023-${m}-28`, amount_cents: dollars, description: 'ACH PINECREST MGMT' }, { type: 'bank_balance', when: 'closing', date: month(m)[1], amount_cents: fact + dollars }], { subject: 'op' })
  const op = { bank_accounts: [{ key: 'op', account: 'Bank', from: '2023-01' }] }
  const jan = () => report('01', [['rent', 9_120], ['repairs', 450], ['fee', 456]], {}, [{ type: 'manager_remittance', amount_cents: 8_214_00, period: { from: '2023-01-01', to: '2023-01-31' } }, closingCash('01', 0)])
  it('accepts a bare number only in the amount column, and only when the paper says so', () => {
    const line = (quote: string, dollars: number, amounts?: string) => checkPaper(sheet('q', 'manager_statement', month('01'), [{ type: 'manager_payment', category: 'repairs', amount_cents: dollars * 100, date: '2023-01-31', quote }], { subject: 'pine', ...(amounts ? { amounts } : {}) }), setupOf())
    expect(line('6100 Repairs 450', 450)).toEqual([expect.stringContaining('450.00 is not printed')])
    expect(line('6100 Repairs 450', 450, 'whole_dollars')).toEqual([])
    expect(line('Repairs 450 5,400 8.2%', 450, 'whole_dollars')).toEqual([])
    for (const [quote, wrong] of [['6100 Repairs 450', 6_100], ['CHECK 1043 450', 1_043], ['Suite 210 Repairs 450', 210], ['Repairs January 2023 450', 2_023]] as const) expect(line(quote, wrong, 'whole_dollars')).toHaveLength(1)
    expect(line('Repairs 450.5', 450.5, 'spreadsheet')).toEqual([])
    expect(checkPaper(sheet('q', 'manager_statement', month('01'), [{ type: 'manager_payment', category: 'repairs', amount_cents: 45_050, date: '2023-01-31', quote: 'Repairs 450.50' }], { subject: 'pine', amounts: 'whole_dollars' }), setupOf())[0]).toMatch(/carries cents/)
  })
  it('refuses a report with no cents that does not say it is rounded, and a rounded bank statement', () => {
    expect(books([{ ...report('01', [['rent', 9_120], ['repairs', 4_500], ['fee', 1_456]]), amounts: undefined }]).rejected[0].problems.join()).toMatch(/no amount on it shows cents/)
    expect(checkPaper({ ...cash('01', 5_00, 0), amounts: 'whole_dollars' }, setupOf(op)).join()).toMatch(/cash is never taken from a rounded amount/)
  })
  it('ties to the dollar, never to the cent, and takes the bank\'s exact amount for the money', () => {
    const x = books([jan(), cash('01', 8_213_62, 0)], op, [], '2023-01')
    expect(x.tb()).toEqual({ Bank: 8_213_62, 'Held by Pinecrest': 38, Rent: -9_120_00, Repairs: 450_00, 'PM Fee': 456_00 })
    expect(x.at('01')).toMatchObject({ state: 'complete', grade: 'dollar' })
    expect(x.proof('01', 'Bank')).toMatchObject({ grade: 'cent' })
    expect(x.proof('01', 'Held by Pinecrest')).toMatchObject({ grade: 'dollar' })
    expect(x.proof('01', 'Rent')).toMatchObject({ grade: 'not_proved', why: 'NOT PROVED: no paper states this balance' })
    // A difference larger than rounding is still a difference.
    const off = books([jan(), cash('01', 8_190_00, 0)], op, [], '2023-01')
    expect(off.unposted.map((u) => u.amount_cents)).toEqual([8_190_00]) // the manager's 8,214 is still on its way
    expect(off.at('01').grade).toBe('not_proved')
  })
  it('allows for rounding by the amounts there are, and a rent that repeats leans the same way every month', () => {
    const many = Array.from({ length: 100 }, (_, i) => i + 1)
    expect([roundingAllowance([700], 50), roundingAllowance(many.slice(0, 9), 50), roundingAllowance(many, 50), roundingAllowance(many.map(() => 5), 50), roundingAllowance([5], 0)]).toEqual([50, 450, 1500, 5000, 0])
    expect(books([jan(), cash('01', 8_214_00, 0)], op, [], '2023-01').tieouts.find((t) => t.subject === 'pine')).toMatchObject({ unexplained_cents: 0 })
    const wrong = books([report('01', [['rent', 9_120], ['repairs', 430], ['fee', 456]], {}, [{ type: 'manager_remittance', amount_cents: 8_214_00, date: '2023-01-31' }, closingCash('01', 0)]), cash('01', 8_214_00, 0)], op, [], '2023-01')
    expect(wrong.at('01').state).toBe('incomplete')
  })
  it('posts a month that has no date on its last day, and refuses to post a quarter', () => {
    expect(books([jan()], {}, [], '2023-01').entries.map((e) => e.date)).toEqual(Array(4).fill('2023-01-31')) // rent, two costs and the money sent to the owner
    const q = sheet('q1', 'manager_statement', ['2023-01-01', '2023-03-31'], [{ type: 'manager_receipt', category: 'rent', amount_cents: 27_000_00, period: { from: '2023-01-01', to: '2023-03-31' } }], { subject: 'pine', amounts: 'whole_dollars' })
    expect(books([q]).rejected[0].problems[0]).toMatch(/more than one month.*use: "control"/)
  })
})

describe('a report that names nobody', () => {
  const invoice = (cents: number, date = '2023-01-09', id = 'inv') => sheet(id, 'invoice', [date, date], [{ type: 'bill', vendor: 'Tallow Gate Co', invoice_no: id, date, amount_cents: cents, category: 'repairs', description: 'Gate' }])
  it('pays the invoices it fits, with the exact amount', () => {
    const x = books([report('01', [['repairs', 450]]), invoice(449_63)], {}, [], '2023-01')
    expect(x.tb()).toEqual({ Repairs: 449_63, 'Held by Pinecrest': -449_63 })
    const two = books([report('01', [['repairs', 1_000]]), invoice(449_63), invoice(550_20, '2023-01-20', 'inv2')], { basis: 'accrual' }, [], '2023-01')
    expect(two.tb()).toEqual({ Repairs: 999_83, AP: -999_83 + 1_000_00, 'Held by Pinecrest': -1_000_00 })
    expect(two.conflicts).toEqual([])
  })
  it('asks when an open invoice may be inside the total', () => {
    const x = books([report('01', [['repairs', 800]]), invoice(449_63)], { basis: 'accrual' }, [], '2023-01')
    expect(x.conflicts.map((c) => c.kind)).toEqual(['cost_may_be_counted_twice'])
    expect(x.at('01').state).toBe('incomplete')
  })
})

describe('one company, several properties', () => {
  const east = (rent = 5_000) => report('01', [['rent', rent], ['fee', 250]], { id: 'east', properties: ['east'] }, [closingCash('01', rent - 250)])
  const west = () => report('01', [['rent', 4_000], ['fee', 200]], { id: 'west', properties: ['west'] }, [closingCash('01', 3_800)])
  const both = (rent = 9_000) => report('01', [['rent', rent], ['fee', 450]], { id: 'all' })
  it('adds one report per property, and says when a property has none', () => {
    const x = books([east(), west()], twoSites, [], '2023-01')
    expect(x.tb()).toMatchObject({ Rent: -9_000_00, 'Held by Pinecrest': 8_550_00 })
    expect(x.proof('01', 'Held by Pinecrest')).toMatchObject({ grade: 'dollar' })
    const half = books([east()], twoSites, [], '2023-01')
    expect(half.at('01').needs[0]).toMatchObject({ status: 'partial', detail: 'nothing covers property west' })
    expect(half.at('01').grade).toBe('not_proved')
  })
  it('counts the money once when a report for all of them is there too', () => {
    const x = books([east(), west(), both()], twoSites, [], '2023-01')
    expect(x.tb().Rent).toBe(-9_000_00)
    expect(x.duplicates).toMatchObject([{ dropped: 'all', why: 'the reports for single properties add up to it' }])
    expect(x.conflicts).toEqual([])
  })
  it('warns when the whole is larger than its parts', () => {
    const x = books([east(), both()], twoSites, [], '2023-01')
    expect(x.conflicts[0]).toMatchObject({ kind: 'whole_differs_from_parts', note: expect.stringMatching(/larger than the sum.*receipt rent by 4000\.00.*No report was read for west/) })
    expect(x.tb().Rent).toBe(-9_000_00)
    expect(x.at('01').grade).toBe('not_proved')
    const less = books([east(5_600), west(), both()], twoSites, [], '2023-01')
    expect(less.entries).toEqual([]) // smaller than its parts: neither, until someone decides
    expect(less.unposted.length).toBeGreaterThan(0)
  })
  it('refuses a property nobody set up', () => expect(books([east()], {}, [], '2023-01').rejected[0].problems.join()).toMatch(/property "east" is not in this company's setup/))
})

describe('control papers', () => {
  const exact = (m: string, rent: number, repairs: number, held: number, over: Record<string, unknown> = {}) => sheet(`pine-${m}`, 'manager_statement', month(m), [
    { type: 'manager_receipt', category: 'rent', amount_cents: rent, date: month(m)[1] }, { type: 'manager_payment', category: 'repairs', amount_cents: repairs, date: month(m)[1] },
    { type: 'manager_balance', when: 'opening', date: month(m)[0], amount_cents: held - rent + repairs }, { type: 'manager_balance', when: 'closing', date: month(m)[1], amount_cents: held }], { subject: 'pine', ...over })
  const quarter = (rent: number, repairs: number) => sheet('quarter', 'manager_statement', ['2023-01-01', '2023-03-31'], [
    { type: 'manager_receipt', category: 'rent', amount_cents: rent, period: { from: '2023-01-01', to: '2023-03-31' } }, { type: 'manager_payment', category: 'repairs', amount_cents: repairs, period: { from: '2023-01-01', to: '2023-03-31' } }], { subject: 'pine', use: 'control' })
  const all = () => [exact('01', 1_000_10, 100_00, 900_10), exact('02', 1_100_20, 90_00, 1_910_30), exact('03', 1_200_30, 80_00, 3_030_60)]
  it('posts nothing, does not collide with the months, and proves the year so far', () => {
    const x = books([...all(), quarter(3_300_60, 270_00)])
    expect(x.entries).toHaveLength(6)
    expect(x.conflicts).toEqual([])
    expect(x.controls.map((c) => [c.category, c.result])).toEqual([['rent', 'agrees'], ['repairs', 'agrees']])
    expect(x.proof('03', 'Rent')).toMatchObject({ grade: 'cent', why: expect.stringContaining('total for the year so far') })
    expect(x.proof('02', 'Rent')).toMatchObject({ grade: 'not_proved' })
  })
  it('says what two missing months total together, and knows the balance once both have passed', () => {
    const x = books([all()[2], quarter(3_300_60, 270_00)])
    expect(x.controls[0]).toMatchObject({ result: 'months_missing', difference_cents: 2_100_30, missing_months: ['2023-01', '2023-02'], note: expect.stringContaining('must total $2,100.30 together') })
    const rent = (m: string) => x.at(m).corrections.find((c) => c.account === 'Rent')
    expect(rent('01')).toMatchObject({ amount_cents: null }) // how it splits is not known
    expect(rent('02')).toMatchObject({ amount_cents: -2_100_30 })
    expect(rent('03')).toMatchObject({ amount_cents: -2_100_30 })
    expect(x.tb('03')).toMatchObject({ Rent: -1_200_30 }) // and nothing is posted for it
  })
  it('gives no exact amount when another month was misread too, or nothing proves it was read in full', () => {
    const jan = all()[0]
    jan.facts = jan.facts.filter((f) => f.id !== 'f2') // the repairs line was skipped
    const x = books([jan, all()[2], quarter(3_300_60, 270_00)])
    expect(x.controls[1]).toMatchObject({ missing_months: ['2023-01', '2023-02'] })
    expect(x.at('02').corrections.find((c) => c.account === 'Repairs')).toMatchObject({ amount_cents: null })
    const plain = [all()[0], all()[2]].map((p) => ({ ...p, facts: p.facts.filter((f) => f.type !== 'manager_balance') }))
    const y = books([...plain, quarter(3_300_60, 270_00)])
    expect(y.controls[0]).toMatchObject({ sure: false, note: expect.stringContaining('if the other months were read in full') })
    expect(y.at('02').corrections.find((c) => c.account === 'Rent')).toMatchObject({ amount_cents: null })
  })
  it('puts every month in doubt when all are here and the total differs, until someone decides', () => {
    const papers = [...all(), quarter(3_300_60, 275_00)]
    const x = books(papers)
    const c = x.conflicts.find((k) => k.kind === 'control_differs')!
    expect(c.statements).toHaveLength(4)
    expect(x.months.map((m) => m.grade)).toEqual(['not_proved', 'not_proved', 'not_proved'])
    const done = books(papers, {}, [{ conflict: c.id, reason: 'The quarter report includes an April credit', decided_by: 'pat' }])
    expect(done.months.map((m) => m.grade)).toEqual(['cent', 'cent', 'cent'])
    expect(done.controls.find((k) => k.result === 'differs')).toMatchObject({ decided: true })
  })
  it('notices a cost the months have and the total leaves out', () => {
    const feb = exact('02', 1_100_20, 78_00, 1_910_30) // 90.00 of costs, 12.00 of it for a lamp
    Object.assign(feb.facts[2], { amount_cents: 900_10 }); feb.facts[2].source.quote = 'opening 900.10'
    const lamp = sheet('x', 'manager_statement', month('02'), [{ type: 'manager_payment', category: 'utilities', amount_cents: 12_00, date: '2023-02-20' }], { subject: 'pine' }).facts[0]
    feb.facts.push({ ...lamp, id: 'f9', source: { ...lamp.source, document: feb.document, sha256: feb.sha256 } })
    const lampOn = (prints?: Paper['prints']) => books([all()[0], feb, all()[2], { ...quarter(3_300_60, 258_00), prints }]).controls.find((c) => c.category === 'utilities')
    expect(lampOn('profit_and_loss')).toMatchObject({ result: 'differs', stated_cents: 0, found_cents: 12_00 })
    expect(lampOn(['utilities'])).toMatchObject({ result: 'differs' })
    expect(lampOn()).toBeUndefined() // nothing says this report would print it
  })
  it('checks one account of the books against a yearly form', () => {
    const form = (cents: number) => sheet('form', 'tax_return', ['2023-01-01', '2023-03-31'], [{ type: 'control_total', account: 'Rent', side: 'credit', amount_cents: cents, period: { from: '2023-01-01', to: '2023-03-31' } }], { use: 'control' })
    expect(books([...all(), form(3_300_60)]).proof('03', 'Rent')?.grade).toBe('cent')
    expect(books([...all(), form(3_000_00)]).conflicts.map((c) => c.kind)).toEqual(['control_differs'])
  })
})

describe('files, places and balances', () => {
  it('takes an address for identity, and says the file was not hashed', () => {
    const p = report('01', [['rent', 900]])
    const x = books([p, { ...p, id: 'again' }], {}, [], '2023-01')
    expect(x.duplicates).toHaveLength(1)
    expect(coverageMarkdown(x.setup, x, x.months)).toMatch(/## Not hashed\n\n1 papers are known only by their address/)
    const { source_uri: _gone, ...rest } = p
    expect(checkPaper({ ...rest, facts: [] , status: 'partial' }, x.setup).join()).toMatch(/neither a hash nor a permanent address/)
  })
  it('needs a page or a section for every fact', () => {
    const p = report('01', [['rent', 900]])
    delete p.facts[0].source.section
    expect(checkPaper(p, setupOf())[0]).toMatch(/say which page, section or line/)
  })
  it('marks the money a manager holds as not proved when its report states no balance', () => {
    const x = books([report('01', [['rent', 9_000]]), report('02', [['rent', 9_000]]), report('03', [['rent', 9_000]])])
    expect(x.tb('03')['Held by Pinecrest']).toBe(27_000_00)
    expect(x.at('03').needs[0]).toMatchObject({ status: 'partial', detail: expect.stringContaining('states no balance for the money the manager holds') })
    expect(x.proof('03', 'Held by Pinecrest')).toMatchObject({ grade: 'not_proved' })
    expect(provedTrialBalanceCsv(x.at('03').accounts)).toMatch(/^Held by Pinecrest,27000\.00,,"?NOT PROVED: /m)
  })
  it('checks an account against a year-end balance sheet, and only on that day', () => {
    const opening = sheet('open', 'opening_balance', ['2022-12-31', '2022-12-31'], [['Building', 'debit', 90_000_00], ['Note', 'credit', 60_000_00], ['Capital', 'credit', 30_000_00]].map(([account, side, amount_cents]) => ({ type: 'opening_line', date: '2022-12-31', account, side, amount_cents }) as never))
    const ret = (f: object, date = '2023-02-28') => sheet('return', 'tax_return', ['2023-01-01', '2023-03-31'], [{ type: 'account_balance', date, side: 'debit', ...f }], { amounts: 'whole_dollars' })
    const ok = books([opening, ret({ accounts: ['Building'], amount_cents: 90_000_00 })], { managers: [] })
    expect(ok.proof('02', 'Building')).toMatchObject({ grade: 'dollar' })
    expect(ok.proof('01', 'Building')).toMatchObject({ grade: 'not_proved', why: 'NOT PROVED: no paper states this balance' })
    expect(ok.proof('03', 'Building')?.why).toMatch(/last stated on 2023-02-28/)
    const sum = books([opening, ret({ accounts: ['Building', 'Improvements'], amount_cents: 90_000_00 })], { managers: [] })
    expect(sum.proof('02', 'Building')?.why).toMatch(/states only its sum with Improvements/)
    const off = books([opening, ret({ accounts: ['Building'], amount_cents: 97_000_00 })], { managers: [] })
    expect(off.tb('03').Building).toBe(90_000_00) // stated, not posted
    expect(off.months.map((m) => m.grade)).toEqual(['not_proved', 'not_proved', 'not_proved'])
    expect(off.gapList[0].paper).toMatch(/it states \$97,000\.00 for Building on 2023-02-28 and the books have \$90,000\.00; the difference arose after the books began/)
  })
})

describe('schedules and closings', () => {
  const op = { managers: [], bank_accounts: [{ key: 'op', account: 'Bank', from: '2023-01' }], loans: [{ key: 'note', lender: 'Harborlight Bank', principal_account: 'Note', from: '2023-01' }] }
  const pays = sheet('bank', 'bank_statement', month('01'), [{ type: 'bank_transaction', date: '2023-01-04', amount_cents: -1_000_00, description: 'HARBORLIGHT BANK LOAN' }, { type: 'bank_balance', when: 'opening', date: '2023-01-01', amount_cents: 0 }, { type: 'bank_balance', when: 'closing', date: '2023-01-31', amount_cents: -1_000_00 }], { subject: 'op' })
  const plan = sheet('plan', 'amortization_schedule', ['2023-01-01', '2023-12-31'], [{ type: 'scheduled_payment', date: '2023-01-01', total_cents: 1_000_00, principal_cents: 700_00, interest_cents: 300_00, balance_cents: 59_300_00 }], { subject: 'note' })
  it('splits a payment by the schedule only without a statement, and the month still lacks one', () => {
    const x = books([pays, plan], op, [], '2023-01')
    expect(x.tb()).toEqual({ Bank: -1_000_00, Note: 700_00, Interest: 300_00 })
    expect(x.entries[0].match).toMatch(/expected, not a statement/)
    expect(x.at('01')).toMatchObject({ grade: 'not_proved' })
    expect(x.at('01').needs.find((n) => n.kind === 'loan_statement')?.status).toBe('missing')
    const real = sheet('stmt', 'loan_statement', month('01'), [{ type: 'loan_payment', date: '2023-01-01', total_cents: 1_000_00, principal_cents: 650_00, interest_cents: 350_00, escrow_cents: 0, fees_cents: 0 }], { subject: 'note' })
    const y = books([pays, plan, real], op, [], '2023-01')
    expect(y.tb()).toMatchObject({ Note: 650_00 })
    expect(y.notUsed.map((u) => u.reason)).toEqual([expect.stringContaining('states a different split')])
  })
  it('says what an unreadable closing line must be, and posts nothing', () => {
    const lines: F[] = [['building', 'debit', 90_000_00], ['loan.note', 'credit', 60_000_00]].map(([category, side, amount_cents]) => ({ type: 'closing_line', entry: 'x', date: '2023-01-10', category, side, amount_cents, description: String(category) }))
    const close = (more: F[]) => sheet('close', 'closing_statement', ['2023-01-10', '2023-01-10'], [...lines, ...more], { status: 'partial', note: 'one line is smudged' })
    const x = books([close([])], op, [], '2023-01')
    expect(x.entries).toEqual([])
    expect(x.unposted[0].reason).toMatch(/if one line was not read, it is a credit of 30000\.00\. This is a check, not a fact/)
    const totals = (n: number): F[] => ['debit', 'credit'].map((side) => ({ type: 'closing_total', entry: 'x', date: '2023-01-10', side, amount_cents: n }))
    expect(books([close(totals(91_500_00))], op, [], '2023-01').unposted[0].reason).toMatch(/the debit lines not read must total 1500\.00, and the credit lines not read must total 31500\.00/)
  })
})

describe('money a manager sends out', () => {
  const op = { bank_accounts: [{ key: 'op', account: 'Bank', from: '2023-01' }] }
  const stmt = (m: string, rent: number, sent: F[], held = 0) => sheet(`pine-${m}`, 'manager_statement', month(m), [{ type: 'manager_receipt', category: 'rent', amount_cents: rent, date: `2023-${m}-05` }, ...sent, { type: 'manager_balance', when: 'closing', date: month(m)[1], amount_cents: held }], { subject: 'pine' })
  const sent = (m: string, n: number, over: object = {}): F => ({ type: 'manager_remittance', amount_cents: n, date: `2023-${m}-12`, ...over })
  const bank = (m: string, txs: [string, number, string][], open = 0) => sheet(`bank-${m}`, 'bank_statement', month(m), [{ type: 'bank_balance', when: 'opening', date: month(m)[0], amount_cents: open }, ...txs.map(([date, amount_cents, description]) => ({ type: 'bank_transaction', date, amount_cents, description })), { type: 'bank_balance', when: 'closing', date: month(m)[1], amount_cents: open + txs.reduce((s, t) => s + t[1], 0) }], { subject: 'op' })
  it('waits by name for a missing bank statement, ties the manager, and is never proved', () => {
    const x = books([stmt('01', 900_00, [sent('01', 900_00)]), stmt('02', 800_00, [sent('02', 750_00)], 50_00)], op, [], '2023-02')
    expect(x.tb()).toEqual({ Rent: -1_700_00, 'Held by Pinecrest': 50_00, [CLEARING_ACCOUNT]: 1_650_00 })
    // The balance agrees with the report. Whether the money had left the manager by that day, only the bank shows.
    expect(x.proof('02', 'Held by Pinecrest')).toMatchObject({ grade: 'not_proved', net_cents: 50_00, why: expect.stringMatching(/it agrees with pine-02\.txt.*\$750\.00 the manager says it sent.*needs bank statement op for 2023-02/) })
    expect(x.proof('02', CLEARING_ACCOUNT)).toMatchObject({ grade: 'not_proved', why: expect.stringMatching(/2 payments the manager reports.*needs bank statement op for 2023-01, bank statement op for 2023-02/) })
    expect(x.clearing.map((c) => [c.fact, c.amount_cents])).toEqual([['pine-01:f2', 900_00], ['pine-02:f2', 750_00]])
    expect(x.months.map((m) => m.grade)).toEqual(['not_proved', 'not_proved'])
    expect(coverageMarkdown(x.setup, x, x.months)).toMatch(/not yet seen at the bank\n[\s\S]*\$900\.00, pine-01\.txt/)
  })
  it('clears when the statement arrives', () => {
    const papers = [stmt('01', 900_00, [sent('01', 900_00)]), stmt('02', 800_00, [sent('02', 750_00)], 50_00), bank('01', [['2023-01-13', 900_00, 'PINECREST MGMT']])]
    expect(books(papers, op, [], '2023-02').tb()).toMatchObject({ Bank: 900_00, [CLEARING_ACCOUNT]: 750_00 })
    const all = books([...papers, bank('02', [['2023-02-13', 750_00, 'PINECREST MGMT']], 900_00)], op, [], '2023-02')
    expect(all.tb()[CLEARING_ACCOUNT]).toBeUndefined()
    expect(all.months.map((m) => m.grade)).toEqual(['cent', 'cent'])
  })
  it('is not used to hide a payment the bank statement is there for and does not show', () => {
    const x = books([stmt('01', 900_00, [sent('01', 900_00)]), bank('01', []), bank('02', [])], op, [], '2023-02')
    expect(x.clearing).toEqual([])
    expect(x.unposted.map((u) => u.amount_cents)).toEqual([900_00])
  })
  it('takes nothing but payments a manager states', () => {
    const clear = (over: Partial<CompanyInput>) => checkSetup(setupOf(over)).join()
    expect(clear({ categories: { rent: 'Rent', other: CLEARING_ACCOUNT } })).toMatch(/only payments a manager's report states may go there/)
    const cpa = sheet('cpa', 'cpa_schedule', month('01'), [['Rent', 'debit'], [CLEARING_ACCOUNT, 'credit']].map(([account, side]) => ({ type: 'cpa_line', entry: 'e', date: '2023-01-31', account, side, amount_cents: 5_00, description: 'tidy up' }) as never))
    const x = books([cpa], {}, [], '2023-01')
    expect(x.entries).toEqual([])
    expect(x.unposted[0].reason).toMatch(/takes only payments a manager's report states/)
  })
  it('posts a payment to a member as a distribution, from the report alone, once', () => {
    const record = sheet('memo', 'owner_record', ['2023-01-12', '2023-01-12'], [{ type: 'owner_record', date: '2023-01-12', kind: 'distribution', amount_cents: 600_00, description: 'Quill Harrowgate' }])
    const x = books([stmt('01', 900_00, [sent('01', 600_00, { paid_to: 'member', payee: 'Quill Harrowgate' })], 300_00), bank('01', []), record], op, [], '2023-01')
    expect(x.tb()).toEqual({ Rent: -900_00, 'Held by Pinecrest': 300_00, Draws: 600_00 })
    expect(x.unposted).toEqual([])
    expect(x.at('01').grade).toBe('cent')
    const back = books([stmt('01', 900_00, [sent('01', -100_00, { paid_to: 'member' })], 1_000_00), bank('01', [])], op, [], '2023-01')
    expect(back.tb()).toMatchObject({ Capital: -100_00 })
  })
  it('lists one gap for a run of missing statements, and leaves out costs the manager pays', () => {
    const cost: F = { type: 'manager_payment', category: 'repairs', amount_cents: 40_00, date: '2023-01-20' }
    const x = books([stmt('01', 900_00, [cost], 860_00), stmt('02', 0 + 10_00, [], 870_00), stmt('03', 10_00, [], 880_00)], op)
    const g = x.gapList.filter((y) => y.paper.startsWith('bank statement'))
    expect(g).toHaveLength(1)
    expect(g[0]).toMatchObject({ months: ['2023-01', '2023-02', '2023-03'], paper: expect.stringMatching(/op for 2023-01 to 2023-03 \(3 months\): not in the folder; a cost or rent paid straight through this account would not show/) })
    expect(x.at('03').corrections.map((c) => c.account)).not.toContain('Repairs')
    expect(x.months.every((m) => m.state === 'incomplete')).toBe(true)
  })
  it('calls a cost proved without the bank only when a document says the manager handles everything', () => {
    const cost: F = { type: 'manager_payment', category: 'repairs', amount_cents: 40_00, date: '2023-01-20' }
    const papers = [stmt('01', 900_00, [cost], 860_00), sheet('ytd', 'manager_statement', month('01'), [{ type: 'manager_payment', category: 'repairs', amount_cents: 40_00, period: { from: '2023-01-01', to: '2023-01-31' } }], { subject: 'pine', use: 'control' })]
    expect(books(papers, op, [], '2023-01').proof('01', 'Repairs')).toMatchObject({ grade: 'not_proved', why: expect.stringContaining('for what went through the manager') })
    const told = { ...op, managers: [{ ...willow().managers![0], handles_all: { document: 'Management agreement.pdf', reason: 'Section 4: all receipts and costs' } }] }
    expect(books(papers, told, [], '2023-01').proof('01', 'Repairs')).toMatchObject({ grade: 'cent' })
  })
  it('lets cash printed on a later report prove the months before it', () => {
    const plain = (m: string) => { const p = stmt(m, 100_00, []); return { ...p, facts: p.facts.filter((f) => f.type !== 'manager_balance') } }
    const year = (cents: number) => sheet('year', 'manager_statement', ['2023-01-01', '2023-03-31'], [{ type: 'manager_receipt', category: 'rent', amount_cents: 300_00, period: { from: '2023-01-01', to: '2023-03-31' } }, { type: 'manager_balance', when: 'closing', date: '2023-03-31', amount_cents: cents }], { subject: 'pine', use: 'control' })
    const x = books([plain('01'), plain('02'), plain('03'), year(300_00)])
    expect(x.months.map((m) => [m.needs[0].status, m.grade])).toEqual(Array(3).fill(['present', 'cent']))
    expect(x.proof('01', 'Held by Pinecrest')).toMatchObject({ grade: 'cent' })
    const off = books([plain('01'), plain('02'), plain('03'), year(290_00)])
    expect(off.months.map((m) => m.needs[0].status)).toEqual(['partial', 'partial', 'partial'])
    // Balances on two year reports that the months between them do not lead to.
    const opened = sheet('early', 'manager_statement', month('01'), [{ type: 'manager_receipt', category: 'rent', amount_cents: 100_00, period: { from: '2023-01-01', to: '2023-01-31' } }, { type: 'manager_balance', when: 'closing', date: '2023-01-31', amount_cents: 100_00 }], { subject: 'pine', use: 'control' })
    const later = books([plain('01'), plain('02'), plain('03'), opened, year(290_00)])
    expect(later.months.map((m) => m.grade)).toEqual(['cent', 'not_proved', 'not_proved'])
    expect(later.gapList.map((g) => g.paper).join()).toMatch(/\$10\.00 was skipped or misread/)
  })
})

describe('a loan whose papers show parts of it', () => {
  const loan = { managers: [], bank_accounts: [{ key: 'op', account: 'Bank', from: '2023-01' }], roles: { ...willow().roles, amortization: 'Depr' }, accounts: [...willow().accounts, { name: 'Escrow', type: 'asset' as const }, { name: 'Tax', type: 'expense' as const }], categories: { ...willow().categories, tax: 'Tax' }, loans: [{ key: 'note', lender: 'Harborlight Bank', principal_account: 'Note', escrow_account: 'Escrow', from: '2023-01' }] }
  const history = (facts: F[], id = 'escrow') => sheet(id, 'loan_statement', ['2023-01-01', '2023-02-28'], facts, { subject: 'note' })
  const paid = sheet('bank', 'bank_statement', ['2023-01-01', '2023-02-28'], [{ type: 'bank_balance', when: 'opening', date: '2023-01-01', amount_cents: 0 }, { type: 'bank_transaction', date: '2023-01-04', amount_cents: -1_200_00, description: 'HARBORLIGHT BANK' }, { type: 'bank_balance', when: 'closing', date: '2023-02-28', amount_cents: -1_200_00 }], { subject: 'op' })
  const plan = sheet('plan', 'amortization_schedule', ['2023-01-01', '2023-12-31'], [{ type: 'scheduled_payment', date: '2023-01-01', total_cents: 1_000_00, principal_cents: 700_00, interest_cents: 300_00 }], { subject: 'note' })
  it('records an escrow balance with no principal, and expenses escrow when the lender pays', () => {
    const x = books([paid, plan, history([{ type: 'escrow_deposit', date: '2023-01-04', amount_cents: 200_00 }, { type: 'escrow_payment', date: '2023-02-10', payee: 'Fairhaven Treasurer', category: 'tax', amount_cents: 150_00 }, { type: 'loan_balance', date: '2023-02-28', escrow_cents: 50_00 }])], loan, [], '2023-02')
    expect(x.rejected).toEqual([])
    expect(x.tb('01')).toEqual({ Bank: -1_200_00, Note: 700_00, Interest: 300_00, Escrow: 200_00 })
    expect(x.tb('02')).toMatchObject({ Escrow: 50_00, Tax: 150_00 })
    expect(x.proof('02', 'Escrow')).toMatchObject({ grade: 'cent' })
    expect(x.at('02').needs.find((n) => n.kind === 'loan_statement')).toMatchObject({ status: 'partial', detail: expect.stringContaining('escrow account only') })
    expect(checkPaper(history([{ type: 'loan_balance', date: '2023-02-28', quote: 'none' }]), x.setup).join()).toMatch(/give the principal, the escrow balance, or both/)
  })
  it('does not add a deposit the loan statement already splits, and lists one nobody explains', () => {
    const real = sheet('stmt', 'loan_statement', month('01'), [{ type: 'loan_payment', date: '2023-01-02', total_cents: 1_200_00, principal_cents: 700_00, interest_cents: 300_00, escrow_cents: 200_00, fees_cents: 0 }], { subject: 'note' })
    const x = books([paid, real, history([{ type: 'escrow_deposit', date: '2023-01-04', amount_cents: 200_00 }])], loan, [], '2023-02')
    expect(x.tb().Escrow).toBe(200_00)
    expect(x.notUsed.map((u) => u.reason).join()).toMatch(/already states this deposit/)
    expect(books([history([{ type: 'escrow_deposit', date: '2023-01-04', amount_cents: 200_00 }])], loan, [], '2023-02').unposted[0].reason).toMatch(/received this escrow deposit/)
  })
  it('reports one missing opening entry once, and shows that later payments agree', () => {
    const stmt = (m: string, principal: number, balance: number) => sheet(`note-${m}`, 'loan_statement', month(m), [{ type: 'loan_payment', date: `2023-${m}-02`, total_cents: 1_000_00, principal_cents: principal, interest_cents: 1_000_00 - principal, escrow_cents: 0, fees_cents: 0 }, { type: 'loan_balance', date: month(m)[1], principal_cents: balance }], { subject: 'note' })
    const cash = sheet('b', 'bank_statement', ['2023-01-01', '2023-03-31'], [{ type: 'bank_balance', when: 'opening', date: '2023-01-01', amount_cents: 0 }, ...['01', '02', '03'].map((m) => ({ type: 'bank_transaction', date: `2023-${m}-03`, amount_cents: -1_000_00, description: 'HARBORLIGHT BANK' })), { type: 'bank_balance', when: 'closing', date: '2023-03-31', amount_cents: -3_000_00 }], { subject: 'op' })
    const x = books([cash, stmt('01', 600_00, 49_400_00), stmt('02', 610_00, 48_790_00), stmt('03', 620_00, 48_170_00)], loan)
    expect(x.tieouts.filter((t) => t.what === 'loan principal').map((t) => [t.unexplained_cents, t.unchanged_since])).toEqual([[-50_000_00, null], [-50_000_00, '2023-01-31'], [-50_000_00, '2023-01-31']])
    expect(x.gapList.filter((g) => /Note/.test(g.paper))).toHaveLength(1)
    expect(x.proof('03', 'Note')).toMatchObject({ grade: 'not_proved', why: expect.stringMatching(/\$50,000\.00 credit is missing.*the same difference as on 2023-01-31/) })
    expect(x.months.map((m) => m.state)).toEqual(['incomplete', 'carried', 'carried'])
  })
})

describe('leasing commissions', () => {
  const rule = { accounts: [...willow().accounts, { name: 'Deferred Leasing', type: 'asset' as const }, { name: 'Leasing Expense', type: 'expense' as const }], categories: { ...willow().categories, commission: 'Deferred Leasing' }, leasing_commissions: { categories: ['commission'], asset: 'Deferred Leasing', expense: 'Leasing Expense' } }
  const fee = (tenant?: string) => sheet('pine-02', 'manager_statement', month('02'), [{ type: 'manager_payment', category: 'commission', amount_cents: 2_400_00, date: '2023-02-10', ...(tenant ? { tenant } : {}) }], { subject: 'pine' })
  const lease = (from: string, to: string) => sheet(`lease-${from}`, 'lease', [from, to], [{ type: 'lease_term', tenant: 'Zephyr Kiteworks Inc', from, to, quote: `Term: ${from} to ${to}` }])
  it('spreads one over the lease, catching up months before it was paid', () => {
    const x = books([fee('Zephyr Kiteworks'), lease('2023-01-01', '2024-12-31')], rule)
    expect([x.tb('01'), x.tb('02'), x.tb('03')].map((t) => [t['Deferred Leasing'], t['Leasing Expense']])).toEqual([[undefined, undefined], [2_200_00, 200_00], [2_100_00, 300_00]])
    expect(x.commissions).toEqual([])
  })
  it('expenses one for a lease of a year or less at once', () => {
    expect(books([fee('Zephyr Kiteworks'), lease('2023-02-01', '2024-01-31')], rule).tb('03')).toMatchObject({ 'Leasing Expense': 2_400_00 })
  })
  it('keeps it whole and names the paper when the lease dates, or the tenant, are not known', () => {
    const x = books([fee('Zephyr Kiteworks')], rule)
    expect(x.tb('03')).toMatchObject({ 'Deferred Leasing': 2_400_00 })
    expect(x.gapList.map((g) => g.paper).join()).toMatch(/the lease with Zephyr Kiteworks, for its start and end dates: \$2,400\.00 of leasing commission/)
    expect(x.proof('03', 'Deferred Leasing')).toMatchObject({ grade: 'not_proved' })
    expect(books([fee(), lease('2023-01-01', '2024-12-31')], rule).commissions[0].needs).toMatch(/which tenant and lease/)
    expect(books([fee('Zephyr Kiteworks'), lease('2023-01-01', '2024-12-31'), lease('2022-06-01', '2023-05-31')], rule).commissions[0].needs).toMatch(/which of Zephyr Kiteworks's leases/)
  })
})
