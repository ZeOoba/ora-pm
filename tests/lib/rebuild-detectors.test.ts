// Each detector on small books: the error it exists for, and the look-alike it must leave alone.
import { describe, expect, it } from 'vitest'
import { detect, parseQbJournal, type BookCompany, type BookEntry, type Books, type Detector } from '../../server/lib/rebuild'

const ACCOUNTS = ([['Checking', 'asset'], ['AR', 'asset'], ['Building Improvements', 'asset'], ['Due from Affiliates', 'asset'], ['Accounts Payable', 'liability'], ['Security Deposits', 'liability'], ['Mortgage', 'liability'], ['Due to Affiliates', 'liability'],
  ['Member Distributions', 'equity'], ['Rent', 'income'], ['Service Income', 'income'], ['Repairs', 'expense'], ['Landscaping', 'expense'], ['Professional Fees', 'expense'], ['Mortgage Interest', 'expense']] as const).map(([name, type]) => ({ name, type }))
const co = (id: string, name: string, over: Partial<BookCompany> = {}): BookCompany => ({ id, name, aliases: [], basis: 'cash', from: '2024-01', through: '2024-12', accounts: ACCOUNTS, capitalize_over_cents: 500_000, ...over })
let n = 0
type Opt = Partial<BookEntry>
const e = (date: string, dr: string, cr: string, cents: number, memo: string, o: Opt = {}): BookEntry => ({ id: `e${++n}`, company: 'a', date, memo, lines: [{ account: dr, debit_cents: cents, credit_cents: 0 }, { account: cr, debit_cents: 0, credit_cents: cents }], ...o })
const books = (entries: BookEntry[], companies = [co('a', 'Plum Yard LLC'), co('b', 'Quince Dock LLC')]): Books => ({ companies, entries })
const kinds = (entries: BookEntry[], companies?: BookCompany[]): Detector[] => detect(books(entries, companies)).map((f) => f.detector)
const months = (skip: string[] = []) => Array.from({ length: 12 }, (_, i) => `2024-${String(i + 1).padStart(2, '0')}`).filter((m) => !skip.includes(m))

describe('detectors', () => {
  it('distributions booked as expense', () => {
    const f = detect(books([e('2024-03-25', 'Professional Fees', 'Checking', 900_000, 'Q1 owner distribution', { name: 'Pat Winterbourne' })]))
    expect(f).toHaveLength(1)
    expect(f[0]).toMatchObject({ detector: 'distribution_as_expense', amount_cents: 900_000, proposed: { lines: [{ account: 'Member Distributions', debit_cents: 900_000 }, { account: 'Professional Fees', credit_cents: 900_000 }] } })
    // No telling memo, but this person is paid distributions elsewhere
    expect(kinds([e('2024-03-25', 'Member Distributions', 'Checking', 500_000, 'Draw', { name: 'Pat Winterbourne' }), e('2024-06-25', 'Repairs', 'Checking', 500_000, 'Payment', { name: 'Pat Winterbourne' })])).toEqual(['distribution_as_expense'])
    expect(kinds([e('2024-03-25', 'Repairs', 'Checking', 700_000, 'Repair power distribution panel'), e('2024-04-25', 'Repairs', 'Checking', 9_000, 'Deliver parts from distribution center'), e('2024-05-01', 'Member Distributions', 'Checking', 900_000, 'Owner distribution')])).toEqual([])
  })
  it('security deposits counted as income', () => {
    expect(kinds([e('2024-02-01', 'Checking', 'Rent', 250_000, 'Security deposit suite 4', { name: 'Zephyr Kiteworks' })])).toEqual(['deposit_as_income'])
    expect(kinds([e('2024-02-01', 'Security Deposits', 'Rent', 250_000, 'Security deposit forfeited on default'), e('2024-02-03', 'Checking', 'Rent', 90_000, 'Direct deposit February rent'), e('2024-02-04', 'Checking', 'Security Deposits', 250_000, 'Security deposit')])).toEqual([])
  })
  it('loan payments inside operating costs, split only when a statement or the memo says how', () => {
    const [x] = detect(books([e('2024-02-01', 'Repairs', 'Checking', 610_000, 'Mortgage payment', { name: 'Harborlight Bank' })]))
    expect([x.detector, x.proposed, x.needs]).toEqual(['loan_in_operating_costs', null, expect.stringContaining('loan statement')])
    const [y] = detect(books([e('2024-02-01', 'Repairs', 'Checking', 110_000, 'Loan interest')]))
    expect(y.proposed?.lines[0].account).toBe('Mortgage Interest')
    expect(kinds([e('2024-01-01', 'Mortgage', 'Checking', 100_000, 'Loan principal', { name: 'Harborlight Bank' }), e('2024-02-01', 'Professional Fees', 'Checking', 4_500, 'Wire fee', { name: 'Harborlight Bank' }), e('2024-02-09', 'Professional Fees', 'Checking', 80_000, 'Principal Engineer site visit')])).toEqual([])
  })
  it('capital work expensed, including one job in several bills', () => {
    expect(kinds([e('2024-02-01', 'Repairs', 'Checking', 1_900_000, 'Roof replacement', { name: 'Northpeak' })])).toEqual(['capital_work_expensed'])
    const three = [1, 2, 3].map((k) => e(`2024-0${k}-15`, 'Repairs', 'Checking', 300_000, `Office build-out progress ${k} of 3`, { name: 'Bracket Interiors' }))
    const f = detect(books(three))
    expect([f.length, f[0].entries.length, f[0].amount_cents]).toEqual([1, 3, 900_000])
    expect(kinds([e('2024-02-01', 'Repairs', 'Checking', 1_900_000, 'Annual roof inspection and patching'), e('2024-02-01', 'Repairs', 'Checking', 42_000, 'Replace restroom faucet'), e('2024-02-01', 'Building Improvements', 'Checking', 1_900_000, 'New HVAC'), e('2024-05-01', 'Repairs', 'Checking', 700_000, 'New year HVAC maintenance plan')])).toEqual([])
  })
  it('reads the wording bookkeepers use, not only the generator\'s', () => { // reviewer's own lines
    const job = (memo: string, name: string, cents = 900_000) => kinds([e('2024-04-10', 'Repairs', 'Checking', cents, memo, { name })])
    for (const memo of ['Reroof bldg B per proposal 1182', '(2) 5-ton RTUs furnished and set', 'Mill and pave truck court', 'Swap out HVAC unit ste 4', 'TI work ste 200 demising wall', 'LED lighting conversion']) expect([memo, ...job(memo, 'Apex Trades')]).toEqual([memo, 'capital_work_expensed'])
    for (const memo of ['Roof leak repair and patch, bays 1-6', 'Replace HVAC filters and belts, all units', 'Parking lot sealcoat and restripe', 'Leasing commission new office tenant ste 3', 'New office layout study']) expect([memo, ...job(memo, 'Apex Trades')]).toEqual([memo])
    expect(job('Members dist Q3', 'R Halloran')).toEqual(['distribution_as_expense'])
    expect(job('P&I April', 'Cedar Bank')).toEqual(['loan_in_operating_costs'])
    expect(kinds([e('2024-04-10', 'Checking', 'Rent', 250_000, 'SD ste 12', { name: 'Kite Works' })])).toEqual(['deposit_as_income'])
    expect(kinds([e('2024-04-10', 'Checking', 'Rent', 250_000, 'Mobile deposit April rent suite 12', { name: 'Kite Works' })])).toEqual([])
    // One job, billed 1 to 3 of 3, described differently each time.
    const three = ['Restroom remodel draw 1 of 3', 'Install sprinkler system phase 2 of 3', 'Restroom remodel draw 3 of 3'].map((m, i) => e(`2024-0${i + 1}-15`, 'Repairs', 'Checking', 210_000, m, { name: 'Bracket Interiors' }))
    expect(kinds(three)).toEqual(['capital_work_expensed'])
  })
  it('duplicated bills, and the ways two real bills look alike', () => {
    const bill = (d: string, num: string, memo = 'Fix gate', o: Opt = {}) => e(d, 'Repairs', 'Accounts Payable', 45_000, memo, { type: 'Bill', name: 'Sturdy Doors', num, ...o })
    expect(kinds([bill('2024-03-01', 'INV-0088'), bill('2024-04-20', '88')])).toEqual(['duplicate_bill'])
    const [f] = detect(books([bill('2024-03-01', '88'), e('2024-03-20', 'Repairs', 'Checking', 45_000, 'Gate', { type: 'Check', name: 'Sturdy Doors', num: '1201' })]))
    expect([f.detector, f.proposed?.lines[0]]).toEqual(['duplicate_bill', { account: 'Accounts Payable', debit_cents: 45_000, credit_cents: 0 }])
    expect(kinds([bill('2024-03-01', '88'), bill('2024-03-01', '89')])).toEqual([]) // two invoices
    expect(kinds([bill('2024-03-01', '88'), e('2024-03-15', 'Accounts Payable', 'Checking', 45_000, 'Fix gate', { type: 'Bill Pmt -Check', name: 'Sturdy Doors' })])).toEqual([]) // a bill and its payment
    const undone = bill('2024-03-02', '88')
    expect(kinds([bill('2024-03-01', '88'), undone, { ...undone, id: 'r', date: '2024-03-03', memo: 'Reversal', lines: undone.lines.map((l) => ({ ...l, debit_cents: l.credit_cents, credit_cents: l.debit_cents })) }])).toEqual([])
    expect(kinds(['04', '11', '18', '25'].map((d) => e(`2024-06-${d}`, 'Landscaping', 'Checking', 9_000, 'Mowing', { name: 'Clover Lawncare' })))).toEqual([]) // weekly
  })
  it('transfers booked one-sided or as income, but not fees or transfers seen on both sides', () => {
    const out = (o: Opt = {}) => e('2024-05-30', 'Due from Affiliates', 'Checking', 800_000, 'Transfer to Quince Dock LLC', { name: 'Quince Dock LLC', ...o })
    const [one] = detect(books([out()]))
    expect([one.detector, one.proposed?.company, one.needs]).toEqual(['affiliate_transfer', 'b', expect.stringContaining('Quince Dock LLC')])
    const income = detect(books([out(), e('2024-06-01', 'Checking', 'Service Income', 800_000, 'Deposit', { company: 'b' })]))
    expect([income.length, income[0].company, income[0].proposed?.lines[0]]).toEqual([1, 'b', { account: 'Due to Affiliates', debit_cents: 0, credit_cents: 800_000 }])
    expect(kinds([out(), e('2024-06-02', 'Checking', 'Due to Affiliates', 800_000, 'Transfer from Plum Yard LLC', { company: 'b' })])).toEqual([])
    expect(kinds([e('2024-05-30', 'Professional Fees', 'Checking', 50_000, 'Shared bookkeeping fee', { name: 'Quince Dock LLC' }), e('2024-05-30', 'Checking', 'Service Income', 50_000, 'Shared bookkeeping fee', { name: 'Plum Yard LLC', company: 'b' })])).toEqual([])
    // Books that stop before the transfer cannot show it
    expect(kinds([out()], [co('a', 'Plum Yard LLC'), co('b', 'Quince Dock LLC', { through: '2024-05' })])).toEqual([])
  })
  it('a month missing a recurring item, but not a season, a late payment or a change of vendor', () => {
    const mow = (m: string, name = 'Clover Lawncare', d = '10') => e(`${m}-${d}`, 'Landscaping', 'Checking', 30_000, 'Grounds care', { name })
    const f = detect(books(months(['2024-07']).map((m) => mow(m))))
    expect(f.map((x) => [x.detector, x.month, x.amount_cents, x.proposed?.date])).toEqual([['missing_recurring', '2024-07', 30_000, '2024-07-10']])
    expect(detect(books(months(['2024-12']).map((m) => mow(m))))[0]).toMatchObject({ month: '2024-12', confidence: 0.5 })
    expect(kinds([...months(['2024-07']).map((m) => mow(m)), mow('2024-08', undefined, '02')])).toEqual([])
    expect(kinds(months(['2024-01', '2024-02', '2024-03', '2024-11', '2024-12']).map((m) => mow(m)))).toEqual([]) // April to October
    expect(kinds(months().map((m) => mow(m, m < '2024-08' ? 'Clover Lawncare' : 'Greenleaf Grounds')))).toEqual([])
    expect(kinds(['01', '04', '07', '10'].map((m) => mow(`2024-${m}`)))).toEqual([]) // quarterly
  })
  it('several errors at once are each found once', () => {
    const roof = () => e('2024-04-02', 'Repairs', 'Accounts Payable', 1_200_000, 'New roof section, invoice 501', { type: 'Bill', num: '501', name: 'Northpeak Roofing' })
    expect(kinds([roof(), roof(), e('2024-04-05', 'Repairs', 'Checking', 300_000, 'Member draw')]).sort()).toEqual(['capital_work_expensed', 'capital_work_expensed', 'distribution_as_expense', 'duplicate_bill'])
  })
  it('proposes only balanced entries', () => {
    for (const f of detect(books([e('2024-03-25', 'Repairs', 'Checking', 900_000, 'Owner distribution'), e('2024-02-01', 'Checking', 'Rent', 250_000, 'Security deposit')]))) expect(f.proposed!.lines.reduce((s, l) => s + l.debit_cents - l.credit_cents, 0)).toBe(0)
  })
})

describe('QuickBooks journal import', () => {
  const company = { id: 'a', accounts: ACCOUNTS }
  const head = 'Trans #,Type,Date,Num,Name,Memo,Account,Debit,Credit'
  it('reads continuation lines and subtotals', () => {
    const { entries, errors } = parseQbJournal(`Plum Yard LLC\n${head}\n12,Bill,03/01/2024,88,Sturdy Doors,Gate,Accounts Payable,,"1,450.00"\n,,,,Sturdy Doors,Gate,Repairs,"1,450.00",\n,,,,,,,"1,450.00","1,450.00"\nTOTAL,,,,,,,"1,450.00","1,450.00"\n`, company)
    expect(errors).toEqual([])
    expect(entries).toHaveLength(1)
    expect(entries[0]).toMatchObject({ id: 'a#12', date: '2024-03-01', num: '88', name: 'Sturdy Doors' })
  })
  it('refuses books with a missing line, an unknown account or a bad date', () => {
    expect(parseQbJournal(`${head}\n12,Bill,03/01/2024,,V,m,Repairs,5.00,`, company).errors[0]).toMatch(/does not balance/)
    expect(parseQbJournal(`${head}\n12,Bill,03/01/2024,,V,m,Mystery,5.00,`, company).errors[0]).toMatch(/not in this company's chart/)
    expect(parseQbJournal(`${head}\n12,Bill,02/30/2024,,V,m,Repairs,5.00,`, company).errors[0]).toMatch(/not a date/)
  })
})
