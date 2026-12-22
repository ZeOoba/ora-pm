import { describe, expect, it } from 'vitest'
import {
  Ledger, PaperSchema, SetupSchema, checkPaper, checkSetup, coverage, invoiceKey, ledgerLines, named, namesNobody, quotedCents, rebuild, serviceMonths, share, trialBalanceAt, verifyLedger,
  type CompanyInput, type Entry, type Fact, type Paper, type Resolution,
} from '../../server/lib/rebuild'

type F = { type: string } & Record<string, unknown>
const SHA = 'ab'.repeat(32)
let n = 0
function paper(kind: string, period: [string, string], facts: F[], over: Partial<Paper> = {}): Paper {
  const id = over.id ?? `p${++n}`
  const sha256 = over.sha256 ?? String(++n).padStart(64, '0')
  return PaperSchema.parse({
    format: 'rebuild-facts/1', id, kind, company: 'plum', document: `${id}.pdf`, sha256, period_start: period[0], period_end: period[1], status: 'readable',
    facts: facts.map((f, i) => ({ id: `f${i}`, source: { document: `${id}.pdf`, sha256, page: 1, quote: Object.entries(f).filter(([k]) => k.endsWith('_cents')).map(([, v]) => `$${(Math.abs(v as number) / 100).toLocaleString('en-US', { minimumFractionDigits: 2 })}`).join(' ') }, ...f })), ...over,
  })
}
const company = (over: Partial<CompanyInput> = {}): CompanyInput => ({
  id: 'plum', name: 'Plum Yard LLC', basis: 'cash', books_from: '2024-01',
  accounts: ([['Bank', 'asset'], ['Savings', 'asset'], ['Held by PM', 'asset'], ['AR', 'asset'], ['Escrow', 'asset'], ['Prepaid', 'asset'], ['Closing', 'asset'], ['Due from', 'asset'], ['Building', 'asset'], ['Accum', 'asset'],
    ['AP', 'liability'], ['Deposits', 'liability'], ['Loan', 'liability'], ['Old Loan', 'liability'], ['Due to', 'liability'], ['RE', 'equity'], ['Contrib', 'equity'], ['Distrib', 'equity'],
    ['Rent', 'income'], ['CAM', 'income'], ['Repairs', 'expense'], ['Insurance', 'expense'], ['Tax', 'expense'], ['PM Fee', 'expense'], ['Interest', 'expense'], ['Depr', 'expense'], ['Suspense', 'expense']] as const).map(([name, type]) => ({ name, type })),
  roles: { receivable: 'AR', payable: 'AP', deposits_held: 'Deposits', prepaid: 'Prepaid', loan_interest: 'Interest', closing_deposits: 'Closing', depreciation: 'Depr', accumulated_depreciation: 'Accum', distributions: 'Distrib', contributions: 'Contrib', due_from_affiliates: 'Due from', due_to_affiliates: 'Due to', retained_earnings: 'RE' },
  categories: { rent: 'Rent', cam: 'CAM', repairs: 'Repairs', insurance: 'Insurance', tax: 'Tax', fee: 'PM Fee', building: 'Building' },
  bank_accounts: [{ key: 'op', account: 'Bank', from: '2024-01' }], managers: [{ key: 'pm', name: 'Crestline Mgmt', account: 'Held by PM', from: '2024-01' }],
  loans: [{ key: 'loan', lender: 'Harborlight Bank', principal_account: 'Loan', escrow_account: 'Escrow', from: '2024-01' }], ...over,
})
const setup = (over: Partial<CompanyInput> = {}, more: CompanyInput[] = []) => SetupSchema.parse({ format: 'rebuild-setup/1', through: '2024-03', companies: [company(over), ...more] })
const JAN: [string, string] = ['2024-01-01', '2024-01-31']
const bank = (txs: [string, number, string][], open = 0, period = JAN, over: Partial<Paper> = {}) => paper('bank_statement', period, [
  { type: 'bank_balance', when: 'opening', date: period[0], amount_cents: open }, ...txs.map(([date, amount_cents, description]) => ({ type: 'bank_transaction', date, amount_cents, description })),
  { type: 'bank_balance', when: 'closing', date: period[1], amount_cents: open + txs.reduce((s, t) => s + t[1], 0) }], { subject: 'op', ...over })
const bill = (cents: number, over: Record<string, unknown> = {}, id?: string) => paper('invoice', ['2024-01-05', '2024-01-05'], [{ type: 'bill', vendor: 'Wrenfield Plumbing', invoice_no: 'INV-7', date: '2024-01-05', amount_cents: cents, category: 'repairs', description: 'Fix leak', ...over }], id ? { id } : {})
const run = (papers: Paper[], over: Partial<CompanyInput> = {}, resolutions: Resolution[] = [], more: CompanyInput[] = []) => {
  const s = setup(over, more)
  const r = rebuild(s, papers, resolutions, '2024-12-31')
  const tb = (m = '2024-03', c = s.companies[0]) => Object.fromEntries(trialBalanceAt(ledgerLines(r.entries, c.id), c, m).map((x) => [x.account, x.net_cents]))
  return { ...r, tb, setup: s, months: coverage(s, r) }
}

describe('facts carry their proof', () => {
  it('refuses an amount that is not printed in its quote', () => {
    const p = bill(12_345)
    expect(checkPaper(p, setup())).toEqual([])
    p.facts[0].source.quote = 'Total due $123.54'
    expect(checkPaper(p, setup())).toEqual([expect.stringContaining('123.45 is not printed in its quoted text')])
    expect(run([p]).rejected).toHaveLength(1)
  })
  it('reads printed amounts, not parts of longer numbers', () => {
    expect([...quotedCents('Acct 100234, 1,234.56 and $2,000 (12.00)')].sort((a, b) => a - b)).toEqual([1200, 123456, 200000])
    expect([...quotedCents('03/01/2024 CHECK 1043 at 5.25% and 12% $450')]).toEqual([45000])
    expect(quotedCents('12,345.678').size).toBe(0)
  })
  it('refuses a statement line dated outside the statement, and doubts a statement with no closing balance', () => {
    expect(checkPaper(bank([['2023-01-05', -900, 'MISREAD YEAR']]), setup())[0]).toMatch(/outside the statement period/)
    const p = bank([])
    p.facts.pop()
    expect(run([p]).months[0].needs[0]).toMatchObject({ status: 'partial', detail: 'its closing balance was not read' })
  })
  it('refuses the wrong hash, a wrong subject, a loan split that does not add up, and unreadable papers with facts', () => {
    const p = bill(100)
    p.facts[0].source.sha256 = SHA
    expect(checkPaper(p, setup())[0]).toMatch(/different document or hash/)
    expect(checkPaper(bank([], 0, JAN, { subject: 'nope' }), setup())[0]).toMatch(/subject "nope"/)
    const loan = paper('loan_statement', JAN, [{ type: 'loan_payment', date: '2024-01-01', total_cents: 100, principal_cents: 60, interest_cents: 39, escrow_cents: 0, fees_cents: 0 }], { subject: 'loan' })
    expect(checkPaper(loan, setup())[0]).toMatch(/do not add up/)
    expect(checkPaper({ ...bill(100), status: 'unreadable' }, setup())[0]).toMatch(/cannot carry facts/)
  })
  it('refuses a setup that points at an account for unexplained items', () => {
    const c = company(); c.categories = { ...c.categories, other: 'Suspense' }
    expect(checkSetup(SetupSchema.parse({ format: 'rebuild-setup/1', through: '2024-03', companies: [c] }))[0]).toMatch(/unexplained items/)
  })
})

describe('a plug cannot be written', () => {
  const s = setup()
  const facts = new Map(paper('invoice', JAN, [{ type: 'bill', vendor: 'V', date: '2024-01-05', amount_cents: 100, category: 'repairs', description: 'x' }, { type: 'bill', vendor: 'W', date: '2024-01-05', amount_cents: 60, category: 'repairs', description: 'y' }]).facts.map((f) => [f.id, f as Fact]))
  const book = () => new Ledger(facts, new Map(s.companies.map((c) => [c.id, c])))
  const part = (fact: string, more = {}) => ({ fact, field: 'amount_cents', ...more })
  it('refuses lines that cite nothing, do not balance, reuse an amount or go to suspense', () => {
    const l = book()
    const post = (...lines: Parameters<Ledger['post']>[5]) => l.post('plum', '2024-01-05', 'k', 'm', 'x', lines)
    expect(() => post({ account: 'Repairs', side: 'debit', parts: [part('f0')] }, { account: 'AP', side: 'credit', parts: [] })).toThrow(/cites nothing/)
    expect(() => post({ account: 'Repairs', side: 'debit', parts: [part('f0')] }, { account: 'AP', side: 'credit', parts: [part('f1')] })).toThrow(/do not balance \(off by 0\.40\)/)
    expect(() => post({ account: 'Suspense', side: 'debit', parts: [part('f0')] }, { account: 'AP', side: 'credit', parts: [part('f0')] })).toThrow(/unexplained items/)
    post({ account: 'Repairs', side: 'debit', parts: [part('f0')] }, { account: 'AP', side: 'credit', parts: [part('f0')] })
    expect(() => post({ account: 'Repairs', side: 'debit', parts: [part('f0')] }, { account: 'AP', side: 'credit', parts: [part('f0')] })).toThrow(/already used/)
    expect(l.entries).toHaveLength(1)
  })
  it('is caught by the final check when an entry is altered by hand', () => {
    const good: Entry = { id: 'e', company: 'plum', date: '2024-01-05', kind: 'k', memo: 'm', match: 'x', lines: [{ account: 'Repairs', debit_cents: 100, credit_cents: 0, parts: [part('f0')] }, { account: 'AP', debit_cents: 0, credit_cents: 100, parts: [part('f0')] }] }
    const check = (e: Entry) => () => verifyLedger([e], s.companies, facts)
    expect(check(good)).not.toThrow()
    // 60 of cited cost and 40 of "whatever is left"
    expect(check({ ...good, lines: [{ ...good.lines[0], debit_cents: 60, parts: [part('f1')] }, { account: 'Rent', debit_cents: 40, credit_cents: 0, parts: [] }, good.lines[1]] })).toThrow(/plain sum/)
    expect(check({ ...good, lines: [{ ...good.lines[0], debit_cents: 60, parts: [part('f1')] }, { account: 'Rent', debit_cents: 40, credit_cents: 0, parts: [part('f1')] }, good.lines[1]] })).toThrow(/does not equal the amounts/)
    expect(() => verifyLedger([good, { ...good, id: 'e2' }], s.companies, facts)).toThrow(/counted twice/)
  })
  it('splits evenly to the cent', () => {
    for (let c = 1; c < 400; c += 7) for (const k of [2, 3, 7, 12]) expect(Array.from({ length: k }, (_, i) => share(c, i + 1, k)).reduce((a, b) => a + b)).toBe(c)
    expect(serviceMonths('2024-10-15', '2025-10-14')).toHaveLength(12)
    expect(serviceMonths('2024-10-15', '2025-10-10')).toBeNull()
  })
})

describe('outside managers', () => {
  const statement = (facts: F[], over: Partial<Paper> = {}) => paper('manager_statement', JAN, facts, { subject: 'pm', ...over })
  const lines: F[] = [
    { type: 'manager_receipt', date: '2024-01-05', category: 'rent', amount_cents: 100_000, tenant: 'Bluefin Inc' },
    { type: 'manager_payment', date: '2024-01-10', category: 'repairs', amount_cents: 7_000, vendor: 'Wrenfield Plumbing', invoice_no: '0007' },
    { type: 'manager_payment', date: '2024-01-28', category: 'fee', amount_cents: 5_000, vendor: 'Crestline Mgmt' },
    { type: 'manager_remittance', date: '2024-01-30', amount_cents: 80_000 },
    { type: 'manager_balance', when: 'closing', date: '2024-01-31', amount_cents: 8_000 },
  ]
  const feb: [string, string] = ['2024-02-01', '2024-02-29']
  it('records gross rents and costs, never the net, and explains money in transit', () => {
    const r = run([statement(lines), bill(7_000), bank([]), bank([['2024-02-02', 80_000, 'ACH CRESTLINE MGMT']], 0, feb)])
    expect(r.tb()).toEqual({ Bank: 80_000, 'Held by PM': 8_000, Rent: -100_000, Repairs: 7_000, 'PM Fee': 5_000 })
    expect(r.unposted).toEqual([])
    const t = r.tieouts.find((x) => x.subject === 'pm')!
    expect([t.paper_cents, t.books_cents, t.waiting_cents, t.unexplained_cents]).toEqual([8_000, 88_000, -80_000, 0])
  })
  it('on the accrual basis puts the cost on the invoice date and the income where it was billed', () => {
    const r = run([statement([{ type: 'manager_charge', date: '2024-01-01', category: 'rent', amount_cents: 120_000, tenant: 'Bluefin Inc' }, ...lines]), bill(7_000)], { basis: 'accrual' })
    expect(r.tb()).toMatchObject({ Rent: -120_000, AR: 20_000, Repairs: 7_000 })
    expect(r.tb().AP).toBeUndefined()
  })
  it('does not post a remittance the bank never shows, and says so', () => {
    const r = run([statement(lines), bill(7_000), bank([]), bank([['2024-02-02', 79_000, 'ACH CRESTLINE MGMT']], 0, feb)])
    expect(r.tb().Bank).toBeUndefined()
    expect(r.unposted.map((u) => Math.abs(u.amount_cents)).sort()).toEqual([79_000, 80_000])
  })
  it('uses neither of two different statements until someone chooses', () => {
    const [a, b] = [statement(lines, { id: 'one' }), statement(lines.map((f) => (f.category === 'fee' ? { ...f, amount_cents: 5_500 } : f)), { id: 'two' })]
    const r = run([a, b])
    expect(r.entries).toHaveLength(0)
    const c = r.conflicts[0]
    expect([c.kind, c.statements.map((x) => x.document)]).toEqual(['two_manager_statements', ['one.pdf', 'two.pdf']])
    const fixed = run([a, b], {}, [{ conflict: c.id, keep_fact: 'two:f0', reason: 'The manager reissued it', decided_by: 'pat' }])
    expect(fixed.tb()['PM Fee']).toBe(5_500)
    expect(fixed.conflicts[0].resolved?.decided_by).toBe('pat')
  })
  it('reports a payment that differs from its invoice instead of splitting the difference', () => {
    const r = run([statement(lines), bill(7_500)], { basis: 'accrual' })
    expect(r.conflicts.map((c) => [c.kind, c.statements.map((s) => s.amount_cents)])).toEqual([['paid_differs_from_invoice', [7_000, 7_500]]])
    expect(r.tb()).toMatchObject({ AP: -7_500, Repairs: 7_500 })
  })
  it('reports a lease charge the manager did not bill', () => {
    const lease = paper('lease', ['2024-01-01', '2024-12-31'], [{ type: 'lease_charge', tenant: 'Bluefin Inc', category: 'cam', from: '2024-01-01', to: '2024-01-31', monthly_cents: 900 }])
    const r = run([statement([{ type: 'manager_charge', date: '2024-01-01', category: 'rent', amount_cents: 100_000, tenant: 'Bluefin Inc' }]), lease], { basis: 'accrual' })
    expect(r.conflicts.map((c) => c.kind)).toEqual(['lease_charge_not_billed'])
    expect(r.tb().CAM).toBeUndefined()
  })
})

describe('bills, loans, escrow', () => {
  it('follows the basis: accrual on the bill date, cash on the payment date', () => {
    const papers = [bill(9_900, { date: '2024-01-05' }), bank([]), bank([['2024-02-10', -9_900, 'CHECK 204 WRENFIELD PLUMB']], 0, ['2024-02-01', '2024-02-29'])]
    expect(run(papers, { basis: 'accrual' }).tb('2024-01')).toEqual({ Repairs: 9_900, AP: -9_900 })
    expect(run(papers).tb('2024-01')).toEqual({})
    for (const basis of ['accrual', 'cash'] as const) expect(run(papers, { basis }).tb('2024-02')).toEqual({ Repairs: 9_900, Bank: -9_900 })
  })
  it('keeps one of two copies, and neither of two amounts for one invoice', () => {
    const same = run([bill(9_900), bill(9_900, { invoice_no: 'inv 0007' })], { basis: 'accrual' })
    expect([same.tb().AP, same.duplicates.length]).toEqual([-9_900, 1])
    const differ = run([bill(9_900, {}, 'a'), bill(9_100, {}, 'b')], { basis: 'accrual' })
    expect([differ.entries.length, differ.conflicts[0].kind, differ.unposted.length]).toEqual([0, 'two_invoice_amounts', 2])
  })
  it('settles several bills with one payment, and never guesses between vendors on an unnamed check', () => {
    const [a, b] = [bill(5_000, { invoice_no: '1' }), bill(6_000, { invoice_no: '2' })]
    expect(run([a, b, bank([['2024-01-20', -11_000, 'ACH WRENFIELD PLUMBING']])]).tb()).toEqual({ Repairs: 11_000, Bank: -11_000 })
    const other = bill(5_000, { invoice_no: '3', vendor: 'Umbrella Oak', category: 'insurance' })
    const r = run([a, other, bank([['2024-01-20', -5_000, 'CHECK 88']])])
    expect([r.entries.length, r.unposted.length]).toEqual([0, 1])
    expect(run([a, bank([['2024-01-20', -5_000, 'CHECK 88']])]).entries[0].match).toBe('amount and date only')
    expect(run([a, bank([['2024-01-20', -5_000, 'ZORBLATT TOYS']])]).entries).toHaveLength(0)
  })
  const loanPaper = (interest = 4_000, id?: string) => paper('loan_statement', JAN, [
    { type: 'loan_payment', date: '2024-01-01', total_cents: 10_000, principal_cents: 9_000 - interest, interest_cents: interest, escrow_cents: 1_000, fees_cents: 0 },
    { type: 'loan_balance', date: '2024-01-31', principal_cents: 95_000, escrow_cents: 1_000 }], { subject: 'loan', ...(id ? { id } : {}) })
  it('splits a loan payment only from the statement', () => {
    const b = bank([['2024-01-03', -10_000, 'HARBORLIGHT BANK LOAN PMT']])
    expect(run([b, loanPaper()]).tb()).toEqual({ Bank: -10_000, Loan: 5_000, Interest: 4_000, Escrow: 1_000 })
    const r = run([b])
    expect(r.entries).toHaveLength(0)
    expect(r.months[0].needs.find((x) => x.kind === 'loan_statement')).toMatchObject({ status: 'missing', prevents: expect.stringContaining('principal, interest and escrow') })
    const two = run([b, loanPaper(4_000, 'x'), loanPaper(4_100, 'y')])
    expect([two.conflicts[0].kind, two.entries.length]).toEqual(['two_loan_splits', 0])
  })
  it('matches a tax bill to the lender\'s escrow payment once', () => {
    const l = paper('loan_statement', JAN, [{ type: 'escrow_payment', date: '2024-01-25', payee: 'Fairhaven County Treasurer', category: 'tax', amount_cents: 80_000 }], { subject: 'loan' })
    const t = paper('tax_bill', JAN, [{ type: 'bill', vendor: 'Fairhaven County Treasurer', date: '2024-01-10', amount_cents: 80_000, category: 'tax', description: '2023 tax' }])
    expect(run([l, t], { basis: 'accrual' }).tb()).toEqual({ Tax: 80_000, Escrow: -80_000 })
    expect(run([l, t]).tb()).toEqual({ Tax: 80_000, Escrow: -80_000 })
  })
  it('spreads insurance over its term on the accrual basis only', () => {
    const p = bill(1_200, { category: 'insurance', service_from: '2024-01-01', service_to: '2024-12-31' })
    expect(run([p], { basis: 'accrual', spread_categories: ['insurance'] }).tb('2024-02')).toEqual({ Prepaid: 1_000, AP: -1_200, Insurance: 200 })
  })
})

describe('closings, owners, the CPA', () => {
  const close = (lines: [string, string, number][]) => paper('closing_statement', ['2024-02-01', '2024-02-01'], lines.map(([category, side, amount_cents]) => ({ type: 'closing_line', entry: 'x', date: '2024-02-01', category, side, amount_cents, description: category })))
  const buy: [string, string, number][] = [['building', 'debit', 500_000], ['loan.loan', 'credit', 400_000], ['cash', 'credit', 20_000], ['cash', 'credit', 80_000]]
  it('posts a purchase when every wire is found, and holds it back when one is not', () => {
    const jan = bank([['2024-01-10', -20_000, 'WIRE KEYSTONE TITLE EARNEST']])
    const feb = (t: [string, number, string][]) => bank(t, -20_000, ['2024-02-01', '2024-02-29'])
    expect(run([close(buy), jan, feb([['2024-02-01', -80_000, 'WIRE KEYSTONE TITLE']])]).tb()).toEqual({ Building: 500_000, Loan: -400_000, Bank: -100_000 })
    const short = run([close(buy), jan, feb([])])
    expect(short.tb()).toEqual({ Bank: -20_000, Closing: 20_000 })
    expect(short.unposted[0].reason).toContain('800.00')
  })
  it('refuses a closing statement that does not balance', () => {
    const r = run([close([['building', 'debit', 500_000], ['loan.loan', 'credit', 400_000]])])
    expect(r.entries).toHaveLength(0)
    expect(r.unposted[0].reason).toMatch(/off by 1000\.00/)
  })
  it('handles a refinance that pays off the old loan and returns cash', () => {
    const loans = [...company().loans!, { key: 'old', lender: 'Prairie Savings', principal_account: 'Old Loan', from: '2024-01', to: '2024-02' }]
    const r = run([close([['loan.loan', 'credit', 300_000], ['loan.old', 'debit', 200_000], ['loan_interest', 'debit', 700], ['cash', 'debit', 99_300]]), bank([['2024-02-02', 99_300, 'WIRE IN TITLE CLOSING']], 0, ['2024-02-01', '2024-02-29'])], { loans })
    expect(r.tb()).toEqual({ Loan: -300_000, 'Old Loan': 200_000, Interest: 700, Bank: 99_300 })
  })
  it('takes depreciation and year-end entries only as the CPA states them', () => {
    const cpa = paper('cpa_schedule', ['2024-01-01', '2024-03-31'], [{ type: 'depreciation', kind: 'depreciation', date: '2024-03-31', amount_cents: 1_000, monthly_from: '2024-01', monthly_to: '2024-03' },
      { type: 'cpa_line', entry: 'a', date: '2024-03-31', account: 'Building', side: 'debit', amount_cents: 500, description: 'Capitalize' }, { type: 'cpa_line', entry: 'a', date: '2024-03-31', account: 'Repairs', side: 'credit', amount_cents: 500, description: 'Capitalize' },
      { type: 'cpa_line', entry: 'b', date: '2024-03-31', account: 'Tax', side: 'debit', amount_cents: 300, description: 'One sided' }])
    const r = run([cpa])
    expect(r.tb()).toEqual({ Depr: 1_000, Accum: -1_000, Building: 500, Repairs: -500 })
    expect(r.tb('2024-01').Depr).toBe(334)
    expect(r.unposted).toHaveLength(1)
  })
  it('needs a record to call a payment a distribution', () => {
    const b = bank([['2024-01-25', -50_000, 'WIRE OUT OWNER DRAW']])
    expect(run([b]).entries).toHaveLength(0)
    expect(run([b, paper('owner_record', JAN, [{ type: 'owner_record', date: '2024-01-25', kind: 'distribution', amount_cents: 50_000, description: 'Pat Winterbourne' }])]).tb()).toEqual({ Distrib: 50_000, Bank: -50_000 })
  })
})

describe('tenants and transfers', () => {
  const lease = paper('lease', ['2024-01-01', '2024-12-31'], [{ type: 'lease_charge', tenant: 'Bluefin Aquatics', category: 'rent', from: '2024-01-01', to: '2024-12-31', monthly_cents: 10_000 }, { type: 'lease_charge', tenant: 'Bluefin Aquatics', category: 'cam', from: '2024-01-01', to: '2024-12-31', monthly_cents: 2_000 }, { type: 'lease_deposit', tenant: 'Bluefin Aquatics', date: '2024-01-01', amount_cents: 12_000 }])
  it('asks when a deposit and a month of rent are the same amount', () => {
    const r = run([lease, bank([['2024-01-03', 12_000, 'DEPOSIT BLUEFIN AQUATICS']])])
    expect(r.unposted[0].reason).toMatch(/same amount/)
    expect(run([lease, bank([['2024-01-03', 12_000, 'BLUEFIN AQUATICS SEC DEP']])]).tb()).toEqual({ Bank: 12_000, Deposits: -12_000 })
  })
  it('breaks a mixed deposit down from the deposit slip', () => {
    const slip = paper('deposit_detail', JAN, [{ type: 'deposit_item', batch: 'b', date: '2024-01-03', tenant: 'Bluefin Aquatics', category: 'rent', amount_cents: 10_000 }, { type: 'deposit_item', batch: 'b', date: '2024-01-03', tenant: 'Zephyr', category: 'security_deposit', amount_cents: 500 }])
    expect(run([slip, bank([['2024-01-04', 10_500, 'COUNTER DEPOSIT']])]).tb()).toEqual({ Bank: 10_500, Rent: -10_000, Deposits: -500 })
  })
  const quince = { ...company(), id: 'quince', name: 'Quince Dock LLC' }
  const theirs = (txs: [string, number, string][]) => bank(txs, 0, JAN, { company: 'quince' })
  it('books both sides of a transfer, or neither', () => {
    const mine = bank([['2024-01-05', -7_000, 'ONLINE TRANSFER TO QUINCE DOCK LLC']])
    const r = run([mine, theirs([['2024-01-06', 7_000, 'ONLINE TRANSFER']])], {}, [], [quince])
    expect([r.tb(), r.tb('2024-03', r.setup.companies[1])]).toEqual([{ Bank: -7_000, 'Due from': 7_000 }, { Bank: 7_000, 'Due to': -7_000 }])
    const alone = run([mine, theirs([])], {}, [], [quince])
    expect([alone.entries.length, alone.conflicts[0].kind]).toEqual([0, 'one_sided_transfer'])
  })
  it('moves money between two accounts of one company without income', () => {
    const accounts = [...company().bank_accounts!, { key: 'sav', account: 'Savings', from: '2024-01' }]
    expect(run([bank([['2024-01-05', -900, 'TRANSFER TO SAV']]), bank([['2024-01-05', 900, 'TRANSFER FROM CHK']], 0, JAN, { subject: 'sav' })], { bank_accounts: accounts }).tb()).toEqual({ Bank: -900, Savings: 900 })
  })
})

describe('what is missing is said out loud', () => {
  it('finds a line skipped while reading a statement', () => {
    const p = bank([['2024-01-05', -900, 'MONTHLY FEE'], ['2024-01-09', -100, 'OTHER']])
    p.facts.splice(1, 1)
    expect(run([p]).conflicts[0].kind).toBe('bank_statement_does_not_add_up')
  })
  it('counts days: a statement cycle that is not the calendar month leaves a gap', () => {
    const r = run([bank([], 0, ['2024-01-01', '2024-01-14'])])
    expect(r.months[0].needs[0]).toMatchObject({ status: 'partial', detail: 'nothing covers 2024-01-15 to 2024-01-31' })
    expect(r.months[1].needs[0].status).toBe('missing')
  })
  it('keeps one copy of a line shown on two overlapping statements', () => {
    const rule = [{ contains: 'MONTHLY FEE', category: 'fee', document: 'Fee schedule', reason: 'bank fee' }]
    const tx: [string, number, string][] = [['2024-01-20', -900, 'MONTHLY FEE'], ['2024-01-20', -900, 'MONTHLY FEE']]
    const r = run([bank(tx, 0, ['2024-01-01', '2024-01-31']), bank(tx, 0, ['2024-01-15', '2024-02-14'])], { bank_rules: rule })
    expect(r.tb()).toEqual({ Bank: -1_800, 'PM Fee': 1_800 })
  })
  it('gives the same books whatever order the papers arrive in', () => {
    const papers = [bill(5_000, { invoice_no: '1' }), bill(6_000, { invoice_no: '2' }), bank([['2024-01-20', -5_000, 'WRENFIELD PLUMBING'], ['2024-01-21', -6_000, 'WRENFIELD PLUMBING']])]
    expect(run([...papers].reverse()).entries).toEqual(run(papers).entries)
  })
})

describe('names', () => {
  it('matches bank shorthand but not a neighbour with one shared word', () => {
    expect(named('Northpeak Roofing LLC', 'ACH NORTHPEAK ROOF 0091')).toBe(true)
    expect(named('Birch Flex LLC', 'TRANSFER TO BIRCH YARD LLC')).toBe(false)
    expect([namesNobody('CHECK 1043'), namesNobody('DEPOSIT ZEPHYR')]).toEqual([true, false])
    expect(new Set(['INV-01043', '#1043', 'Invoice 1043', '1043'].map(invoiceKey)).size).toBe(1)
  })
})
