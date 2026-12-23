import { describe, it, expect } from 'vitest'
import {
  accountLedger, addDays, balanceSheet, cashFlow, incomeStatement, incomeStatementMonths, monthEnd, placeIncome, priorPeriod, priorYear, rangeLabel, trialBalanceReport,
  type AccountType, type Book, type Bucket, type LedgerLine, type StAccount, type Statement,
} from '../../server/lib/gl-statements'
import { ledgerSheets, statementSheets, toCsvFile, toXlsxFile } from '../../server/lib/gl-statements-export'

// ── A tiny ledger: entries in, book out (bucketed the way the route loads it) ────────────────────
type Entry = { date: string; lines: [string, number][]; ob?: boolean } // account name, net debit cents
const QB: Record<string, [AccountType, string | null]> = {
  Checking: ['asset', 'BANK'], 'Undeposited Funds': ['asset', 'OCASSET'], 'Accounts Receivable': ['asset', 'AR'], 'Prepaid Insurance': ['asset', 'OCASSET'],
  Building: ['asset', 'FIXASSET'], 'Building:Roof': ['asset', 'FIXASSET'], 'Accumulated Depreciation': ['asset', 'FIXASSET'], 'Loan Costs': ['asset', 'OASSET'],
  'Due from Affiliates': ['asset', 'OCASSET'], 'Due from Affiliates:Beta': ['asset', 'OCASSET'],
  'Accounts Payable': ['liability', 'AP'], 'Tenant Security Deposits': ['liability', 'OCLIAB'], 'Mortgage Payable': ['liability', 'LTLIAB'], 'Due to Affiliates': ['liability', 'OCLIAB'],
  'Retained Earnings': ['equity', 'EQUITY'], Contributions: ['equity', 'EQUITY'], 'Owner Distributions': ['equity', 'EQUITY'],
  'Rental Income': ['income', 'INC'], 'Rental Income:CAM': ['income', 'INC'], 'Interest Income': ['income', 'EXINC'],
  Repairs: ['expense', 'EXP'], 'Repairs:Roof': ['expense', 'EXP'], 'Repairs:HVAC': ['expense', 'EXP'], 'Property Taxes': ['expense', 'EXP'],
  'Mortgage Interest': ['expense', 'EXP'], 'Depreciation Expense': ['expense', 'EXP'], 'Amortization Expense': ['expense', 'EXEXP'],
}
const NAMES = Object.keys(QB)
const acctId = (e: string, name: string) => `${e}/${name}`
const chart = (e: string): StAccount[] => NAMES.map((n, i) => ({ id: acctId(e, n), entity_id: e, number: String(1000 + i * 10), qb_name: n, account_type: QB[n][0], qb_account_type: QB[n][1] }))
function book(e: string, entries: Entry[], cuts: string[] = [], over: Partial<Book> & { basis?: 'accrual' | 'cash' } = {}): Book {
  const m = new Map<string, Bucket>()
  for (const en of entries) for (const [name, net] of en.lines) {
    const month = `${en.date.slice(0, 7)}-01`
    const start = [month, ...cuts.filter((c) => c.slice(0, 7) === month.slice(0, 7) && c <= en.date)].sort().pop()!
    const next = [addDays(monthEnd(month), 1), ...cuts.filter((c) => c.slice(0, 7) === month.slice(0, 7) && c > en.date)].sort()[0]
    const k = `${name}|${start}`
    const b = m.get(k) ?? { account_id: acctId(e, name), start, end: addDays(next, -1), debit_cents: 0, credit_cents: 0 }
    if (net > 0) b.debit_cents += net
    else b.credit_cents -= net
    m.set(k, b)
  }
  const { basis, ...rest } = over
  return {
    entity: { id: e, name: `${e} LLC`, accounting_basis: basis ?? 'accrual', ledger_start_date: null }, accounts: chart(e),
    roles: { retained_earnings: acctId(e, 'Retained Earnings'), due_from_affiliates: acctId(e, 'Due from Affiliates'), due_to_affiliates: acctId(e, 'Due to Affiliates') },
    openingDate: entries.find((x) => x.ob)?.date ?? null, buckets: [...m.values()], ...rest,
  }
}
const row = (s: Statement, label: string) => {
  const hits = s.rows.filter((r) => r.label === label && r.values.some((v) => v !== null))
  if (hits.length !== 1) throw new Error(`${hits.length} rows labelled "${label}" in: ${s.rows.map((r) => r.label).join(' | ')} ${s.problems.join(' ')}`)
  return hits[0].values
}

// Opening trial balance June 30, 2026, with six months of income and expense in it.
const OPENING: Entry = { date: '2026-06-30', ob: true, lines: [
  ['Checking', 50_000_00], ['Building', 900_000_00], ['Accumulated Depreciation', -100_000_00], ['Mortgage Payable', -600_000_00],
  ['Contributions', -200_000_00], ['Retained Earnings', -20_000_00], ['Rental Income', -60_000_00], ['Repairs', 10_000_00], ['Mortgage Interest', 20_000_00]] }
const JULY: Entry[] = [
  { date: '2026-07-01', lines: [['Accounts Receivable', 10_000_00], ['Rental Income', -9_000_00], ['Rental Income:CAM', -1_000_00]] },
  { date: '2026-07-10', lines: [['Checking', 7_000_00], ['Accounts Receivable', -7_000_00]] },
  { date: '2026-07-12', lines: [['Repairs:Roof', 1_500_00], ['Accounts Payable', -1_500_00]] },
  { date: '2026-07-15', lines: [['Mortgage Payable', 2_000_00], ['Mortgage Interest', 3_000_00], ['Checking', -5_000_00]] },
  { date: '2026-07-31', lines: [['Depreciation Expense', 2_500_00], ['Accumulated Depreciation', -2_500_00]] },
  { date: '2026-07-31', lines: [['Owner Distributions', 1_000_00], ['Checking', -1_000_00]] },
]

describe('balance sheet', () => {
  it('shows the imported year to date plus new activity as current-year net income', () => {
    const s = balanceSheet([book('A', [OPENING, ...JULY])], { asOf: '2026-07-31' })
    expect(s.problems).toEqual([])
    expect(s.ok).toBe(true)
    // 60,000 - 10,000 - 20,000 imported, plus 10,000 - 1,500 - 3,000 - 2,500
    expect(row(s, 'Net income')).toEqual([33_000_00])
    expect(row(s, 'Retained Earnings')).toEqual([20_000_00])
    expect(row(s, 'Total assets')).toEqual(row(s, 'Total liabilities and equity'))
    expect(row(s, 'Total assets')).toEqual([51_000_00 + 3_000_00 + 900_000_00 - 102_500_00])
  })
  it('on January 1 the whole prior year is in retained earnings and net income is zero, with no closing entry', () => {
    const s = balanceSheet([book('A', [OPENING, ...JULY])], { asOf: '2027-01-01', compareAsOf: '2026-12-31' })
    expect(row(s, 'Retained Earnings').slice(0, 2)).toEqual([53_000_00, 20_000_00])
    expect(row(s, 'Net income').slice(0, 2)).toEqual([0, 33_000_00])
    expect(row(s, 'Total equity').slice(0, 2)).toEqual([252_000_00, 252_000_00])
    expect(row(s, 'Total equity')[2]).toBe(0)
  })
  it('without a retained earnings account the prior years get their own line and a warning', () => {
    const b = book('A', [OPENING, ...JULY])
    b.roles = {}
    b.accounts = b.accounts.map((a) => (a.qb_name === 'Retained Earnings' ? { ...a, qb_name: 'Members Equity' } : a))
    const s = balanceSheet([b], { asOf: '2027-03-31' })
    expect(s.ok).toBe(true)
    expect(row(s, 'Retained earnings (prior years)')).toEqual([33_000_00])
    expect(s.warnings.join()).toMatch(/no retained earnings account/)
  })
  it('one cent out of balance withholds every number', () => {
    const b = book('A', [OPENING, ...JULY])
    b.buckets[0].debit_cents += 1
    const s = balanceSheet([b], { asOf: '2026-07-31' })
    expect(s.ok).toBe(false)
    expect(s.rows).toEqual([])
    expect(s.problems.join()).toMatch(/Assets equal liabilities plus equity failed .* a difference of \$0\.01/)
    expect(s.checks.find((c) => c.id === 'balance')!.ok).toBe(false)
  })
  it('activity on an account outside the chart is an error, not a smaller total', () => {
    const b = book('A', [OPENING])
    b.accounts = b.accounts.filter((a) => a.qb_name !== 'Checking')
    expect(() => balanceSheet([b], { asOf: '2026-07-31' })).toThrow(/outside the chart/)
  })
  it('is not available before the opening balance', () => {
    const s = balanceSheet([book('A', [OPENING])], { asOf: '2026-05-31' })
    expect(s.ok).toBe(false)
    expect(s.problems.join()).toMatch(/ledger starts Jul 1, 2026/)
  })
})

describe('income statement', () => {
  it('separates net operating income from interest and depreciation, and subtotals by parent account', () => {
    const s = incomeStatement([book('A', [OPENING, ...JULY])], { from: '2026-07-01', to: '2026-07-31' })
    expect(row(s, 'Net operating income')).toEqual([8_500_00])
    expect(row(s, 'Mortgage Interest')).toEqual([3_000_00])
    expect(row(s, 'Net income')).toEqual([3_000_00])
    expect(row(s, 'Total Rental Income')).toEqual([10_000_00])
    expect(row(s, 'Rental Income - Other')).toEqual([9_000_00])
    expect(s.treatments.find((t) => t.account === 'Mortgage Interest')).toMatchObject({ shown_as: 'Interest and loan costs', review: false })
  })
  it('compares with the prior period and prior year, blank where the ledger cannot answer', () => {
    const s = incomeStatement([book('A', [OPENING, ...JULY, { date: '2026-08-03', lines: [['Checking', 4_000_00], ['Rental Income', -4_000_00]] }])],
      { from: '2026-08-01', to: '2026-08-31', compare: ['prior_period', 'prior_year'] })
    expect(s.columns.map((c) => c.label)).toEqual(['Aug 2026', 'Jul 2026', 'Change', '% change', 'Aug 2025', 'Change', '% change'])
    expect(row(s, 'Net income')).toEqual([4_000_00, 3_000_00, 1_000_00, 3333, null, null, null])
    expect(s.columns[4].status).toBe('unavailable')
  })
  it('never splits the imported year to date', () => {
    const b = book('A', [OPENING, ...JULY])
    expect(row(incomeStatement([b], { from: '2026-01-01', to: '2026-12-31' }), 'Net income')).toEqual([33_000_00])
    for (const from of ['2026-06-01', '2026-04-01', '2025-01-01']) {
      const s = incomeStatement([b], { from, to: '2026-12-31' })
      expect(s.ok).toBe(false)
      expect(s.rows).toEqual([])
    }
  })
  it('keeps doubtful names in operating and marks them; a building name is not a distribution', () => {
    const a = (qb_name: string, account_type: AccountType = 'expense', qb_account_type: string | null = 'EXP') => ({ id: 'x', entity_id: 'e', number: null, qb_name, account_type, qb_account_type })
    const at = (x: StAccount) => { const p = placeIncome(x, {}); return [p.section, p.review] }
    expect(at(a('Riverside Distribution Center:Repairs'))).toEqual(['operating_expense', false])
    expect(at(a('Roof Replacement'))).toEqual(['operating_expense', true])
    expect(at(a('Owner Distributions'))).toEqual(['owner_distributions', true])
    expect(at(a('Capital Improvements'))).toEqual(['capital_items', true])
    expect(at(a('Capital City Water'))).toEqual(['operating_expense', false])
    expect(at(a('Interest Expense:First Loan'))).toEqual(['interest_expense', false])
    expect(at(a('Late Fees and Interest', 'income', 'INC'))).toEqual(['operating_income', false])
    expect(at(a('Bank Interest', 'income', 'INC'))).toEqual(['interest_income', false])
  })
  it('by month: the opening month shows the imported amount, earlier months are blank, and the year adds up', () => {
    const s = incomeStatementMonths([book('A', [OPENING, ...JULY])], { through: '2026-12-15' })
    expect(s.problems).toEqual([])
    expect(row(s, 'Net income')).toEqual([null, null, null, null, null, 30_000_00, 3_000_00, 0, 0, 0, 0, 0, 33_000_00])
    expect(s.columns[5].sub).toMatch(/year to date from QuickBooks/)
    const later = incomeStatementMonths([book('A', [OPENING, ...JULY])], { through: '2027-03-31' })
    expect(row(later, 'Net income')[12]).toBeNull() // Apr 2026 to Mar 2027 would split the imported amount
  })
})

describe('cash flow', () => {
  it('ties to the balance sheet, adding back depreciation once', () => {
    const s = cashFlow([book('A', [OPENING, ...JULY], ['2026-07-01'])], { from: '2026-07-01', to: '2026-07-31' })
    expect(s.problems).toEqual([])
    expect(row(s, 'Cash from operating activities')).toEqual([3_000_00 + 2_500_00 - 3_000_00 + 1_500_00])
    expect(s.rows.some((r) => /directly off assets/.test(r.label))).toBe(false)
    expect(row(s, 'Cash from financing activities')).toEqual([-3_000_00])
    expect(row(s, 'Cash at start')).toEqual([50_000_00])
    expect(row(s, 'Total cash at end')).toEqual([51_000_00])
  })
  it('amortization credited straight to the asset does not count twice', () => {
    const s = cashFlow([book('A', [OPENING, { date: '2026-07-31', lines: [['Amortization Expense', 100_00], ['Loan Costs', -100_00]] }])], { from: '2026-07-01', to: '2026-07-31' })
    expect(row(s, 'Cash from operating activities')).toEqual([0])
    expect(row(s, 'Cash from investing activities')).toEqual([0])
  })
  it('refuses a period with no starting balance', () => {
    const s = cashFlow([book('A', [OPENING, ...JULY])], { from: '2026-01-01', to: '2026-07-31' })
    expect(s.ok).toBe(false)
    expect(s.problems.join()).toMatch(/Start the cash flow on Jul 1, 2026/)
  })
})

describe('several companies', () => {
  const lend: Entry = { date: '2026-07-05', lines: [['Due from Affiliates:Beta', 500_00], ['Checking', -500_00]] }
  const borrow = (c: number): Entry => ({ date: '2026-07-05', lines: [['Checking', c], ['Due to Affiliates', -c]] })
  const A = (e: Entry[]) => book('A', [OPENING, ...e])
  const B = (e: Entry[], basis: 'accrual' | 'cash' = 'accrual') => book('B', [OPENING, ...e], [], { basis })
  it('eliminates matching affiliate balances', () => {
    const s = balanceSheet([A([lend]), B([borrow(500_00)])], { asOf: '2026-07-31' })
    expect(s.columns.map((c) => c.label)).toEqual(['A LLC', 'B LLC', 'Eliminations', 'Consolidated'])
    expect(row(s, 'Beta')).toEqual([500_00, 0, -500_00, 0])
    expect(row(s, 'Due to Affiliates')).toEqual([0, 500_00, -500_00, 0])
    expect(row(s, 'Total assets')[3]).toBe(1_700_000_00)
    expect(s.warnings.join()).not.toMatch(/differ/)
  })
  it('flags a mismatch on its own line and still balances', () => {
    const s = balanceSheet([A([lend]), B([borrow(450_00)])], { asOf: '2026-07-31' })
    expect(s.ok).toBe(true)
    expect(row(s, 'Due from affiliates with no matching due to')).toEqual([0, 0, 50_00, 50_00])
    expect(row(s, 'Total assets')).toEqual(row(s, 'Total liabilities and equity'))
    expect(s.warnings.join()).toMatch(/differ by \$50\.00/)
    const cf = cashFlow([A([lend]), B([borrow(450_00)])], { from: '2026-07-01', to: '2026-07-31' })
    expect(cf.ok).toBe(true)
    expect(row(cf, 'Affiliate advances that do not match')).toEqual([0, 0, -50_00, -50_00])
  })
  it('never adds accrual and cash companies without saying so', () => {
    const s = balanceSheet([A([]), B([], 'cash')], { asOf: '2026-07-31' })
    expect(s.basis).toBe('mixed')
    expect(s.basis_label).toMatch(/not a statement on either basis/)
    expect(s.columns.map((c) => c.label)).toEqual(['A LLC', 'B LLC', 'Accrual companies', 'Cash companies', 'Eliminations', 'Combined, mixed basis'])
    const t = incomeStatement([A(JULY), B(JULY, 'cash')], { from: '2026-07-01', to: '2026-07-31', view: 'total' })
    expect(t.columns[0].sub).toBe('mixed basis')
  })
  it('a company with no figures blanks the combined column instead of understating it', () => {
    const s = balanceSheet([A([]), book('B', [])], { asOf: '2026-07-31' })
    expect(s.ok).toBe(true)
    expect(row(s, 'Total assets')).toEqual([850_000_00, null, null, null])
    expect(s.warnings.join()).toMatch(/combined column is blank/)
  })
})

describe('account detail', () => {
  const all = [OPENING, ...JULY, { date: '2027-01-05', lines: [['Checking', 900_00], ['Rental Income', -900_00]] } as Entry]
  const linesFor = (name: string, from: string, to: string): LedgerLine[] => all.flatMap((e, i) => (e.date < from || e.date > to ? [] : e.lines.filter((l) => l[0] === name).map((l, j) => ({
    id: `${i}-${j}`, entry_id: `e${i}`, line_no: j + 1, entry_date: e.date, posted_at: `2026-08-01T00:00:0${i}Z`, source: 'manual', memo: null, entry_memo: 'm', debit_cents: Math.max(l[1], 0), credit_cents: Math.max(-l[1], 0) }))))
  const run = (name: string, from: string, to: string) => {
    const b = book('A', all, [from])
    return accountLedger(b, b.accounts.find((a) => a.qb_name === name)!, from, to, linesFor(name, from, to))
  }
  it('runs a balance from the opening to the trial balance', () => {
    const l = run('Checking', '2026-07-01', '2026-07-31')
    expect(l.ok).toBe(true)
    expect([l.opening_cents, ...l.rows.map((r) => r.balance_cents), l.ending_cents]).toEqual([50_000_00, 57_000_00, 52_000_00, 51_000_00, 51_000_00])
  })
  it('income restarts each January 1 and retained earnings takes it in', () => {
    const inc = run('Rental Income', '2026-07-01', '2027-01-31')
    expect(inc.opening_cents).toBe(60_000_00)
    expect(inc.rows.map((r) => [r.kind, r.balance_cents])).toEqual([['entry', 69_000_00], ['year_close', 0], ['entry', 900_00]])
    const re = run('Retained Earnings', '2026-07-01', '2027-01-31')
    expect([re.opening_cents, re.ending_cents, re.ok]).toEqual([20_000_00, 53_000_00, true])
    expect(run('Rental Income', '2027-01-01', '2027-01-31').opening_cents).toBe(0)
    expect(run('Retained Earnings', '2027-01-01', '2027-01-31').opening_cents).toBe(53_000_00)
  })
  it('a missing entry is a failure, not a different balance', () => {
    const b = book('A', all, ['2026-07-01'])
    const l = accountLedger(b, b.accounts[0], '2026-07-01', '2026-07-31', linesFor('Checking', '2026-07-01', '2026-07-31').slice(1))
    expect(l.ok).toBe(false)
    expect(l.rows).toEqual([])
    expect(l.ending_cents).toBeNull()
  })
})

describe('dates', () => {
  it('prior period and prior year', () => {
    expect(priorPeriod('2026-04-01', '2026-06-30')).toEqual({ from: '2026-01-01', to: '2026-03-31' })
    expect(priorPeriod('2026-03-01', '2026-03-31')).toEqual({ from: '2026-02-01', to: '2026-02-28' })
    expect(priorPeriod('2026-03-10', '2026-03-19')).toEqual({ from: '2026-02-28', to: '2026-03-09' })
    expect(priorYear('2029-02-01', '2029-02-28')).toEqual({ from: '2028-02-01', to: '2028-02-29' })
    expect(priorYear('2028-02-29', '2028-02-29')).toEqual({ from: '2027-02-28', to: '2027-02-28' })
    expect(rangeLabel('2026-01-01', '2026-03-15')).toBe('Jan 1 to Mar 15, 2026')
  })
})

// ── Randomized: every total against a plain loop over the raw entries ────────────────────────────
describe('randomized against a direct sum of the entries', () => {
  let seed = 20260704
  const rnd = (n: number) => { seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff; return (seed >>> 8) % n }
  const day = () => addDays('2026-07-01', rnd(900))
  it('300 ledgers: balance sheet, income statement, cash flow, trial balance and detail', () => {
    for (let t = 0; t < 300; t++) {
      const from = day()
      const to = addDays(from, rnd(400))
      const make = (): Entry[] => {
        const out: Entry[] = []
        for (let i = 0; i < 3 + rnd(40); i++) {
          const lines: [string, number][] = []
          let total = 0
          for (let j = 0; j < 1 + rnd(4); j++) { const c = rnd(5_000_000) - 2_500_000 || 1; lines.push([NAMES[rnd(NAMES.length)], c]); total += c }
          if (total !== 0) lines.push([NAMES[rnd(NAMES.length)], -total])
          out.push({ date: i === 0 ? '2026-06-30' : day(), lines, ob: i === 0 })
        }
        return out
      }
      const data = [make(), make()]
      const books = data.map((d, i) => book('AB'[i], d, [from, addDays(to, 1)], { basis: 'accrual' }))
      const s1 = (e: number, pick: (n: string) => boolean, a: string, b: string) => data[e].flatMap((x) => (x.date >= a && x.date <= b ? x.lines : [])).filter((l) => pick(l[0])).reduce((s, l) => s + l[1], 0)
      const type = (...ts: string[]) => (n: string) => ts.includes(QB[n][0])
      const EPOCH = '2000-01-01'
      const affiliateGap = (a: string) => [0, 1].reduce((s, e) => s + s1(e, (n) => /^Due (to|from)/.test(n), a, to), 0)

      const bs = balanceSheet(books, { asOf: to })
      expect(bs.problems).toEqual([])
      const assets = [0, 1].map((e) => s1(e, type('asset'), EPOCH, to))
      const dueFrom = [0, 1].reduce((s, e) => s + s1(e, (n) => n.startsWith('Due from'), EPOCH, to), 0)
      expect(row(bs, 'Total assets').slice(0, 2)).toEqual(assets)
      expect(row(bs, 'Total assets')[3]).toBe(assets[0] + assets[1] - dueFrom + Math.max(affiliateGap(EPOCH), 0))
      expect(row(bs, 'Net income').slice(0, 2).map((v) => v! + 0)).toEqual([0, 1].map((e) => 0 - s1(e, type('income', 'expense'), `${to.slice(0, 4)}-01-01`, to)))

      const is = incomeStatement(books, { from, to })
      expect(is.problems).toEqual([])
      const NONOP = /Interest|Depreciation|Amortization/
      expect(row(is, 'Net operating income')).toEqual([0, 1, 2].map((e) => (e < 2 ? [e] : [0, 1]).reduce((s, x) => s - s1(x, (n) => type('income', 'expense')(n) && !NONOP.test(n), from, to), 0)))
      expect(row(is, 'Net income')).toEqual([0, 1, 2].map((e) => (e < 2 ? [e] : [0, 1]).reduce((s, x) => s - s1(x, type('income', 'expense'), from, to), 0)))

      const cf = cashFlow(books, { from, to })
      expect(cf.problems).toEqual([])
      const cash = (n: string) => n === 'Checking' || n === 'Undeposited Funds'
      const change = [0, 1].map((e) => s1(e, cash, from, to))
      expect(row(cf, 'Change in cash')).toEqual([...change, 0, change[0] + change[1]])
      const ends = cf.rows.find((r) => r.label === 'Total cash at end')
      expect(ends?.values.slice(0, 2) ?? [0, 0]).toEqual([0, 1].map((e) => s1(e, cash, EPOCH, to)))

      const tb = trialBalanceReport(books, to)
      expect(tb.problems).toEqual([])
      expect(row(tb, 'Total')).toEqual([0, 0, 0])

      const name = NAMES[rnd(NAMES.length)]
      const lines = data[0].flatMap((x, i): LedgerLine[] => (x.date >= from && x.date <= to ? x.lines.flatMap((l, j) => (l[0] === name ? [{ id: `${i}-${j}`, entry_id: `${i}`, line_no: j + 1, entry_date: x.date, posted_at: 'p', source: 'manual', memo: null, entry_memo: 'm', debit_cents: Math.max(l[1], 0), credit_cents: Math.max(-l[1], 0) }] : [])) : []))
      const d = accountLedger(books[0], books[0].accounts.find((a) => a.qb_name === name)!, from, to, lines)
      expect(d.problems).toEqual([])
    }
  })
})

describe('exports', () => {
  const s = incomeStatement([book('A', [OPENING, ...JULY])], { from: '2026-07-01', to: '2026-07-31' })
  it('CSV: exact cents, quoted text, no formulas', () => {
    const csv = toCsvFile(statementSheets({ ...s, companies: [{ id: 'A', name: '=HYPERLINK("x")', basis: 'accrual' }] }))
    expect(csv).toContain('Net operating income,8500.00\r\n')
    expect(csv).toContain(`"'=HYPERLINK(""x"")"`)
    expect(csv).toContain('Accrual basis')
    expect(csv).toContain('Net income equals the ledger')
  })
  it('XLSX: a valid stored zip whose parts hold the numbers', () => {
    const bytes = toXlsxFile(statementSheets(s))
    const v = new DataView(bytes.buffer)
    const parts: Record<string, string> = {}
    let at = 0
    while (v.getUint32(at, true) === 0x04034b50) {
      const [size, nl] = [v.getUint32(at + 18, true), v.getUint16(at + 26, true)]
      const td = new TextDecoder()
      parts[td.decode(bytes.subarray(at + 30, at + 30 + nl))] = td.decode(bytes.subarray(at + 30 + nl, at + 30 + nl + size))
      at += 30 + nl + size
    }
    expect(v.getUint32(at, true)).toBe(0x02014b50)
    expect(Object.keys(parts)).toContain('xl/worksheets/sheet2.xml')
    expect(parts['xl/worksheets/sheet1.xml']).toMatch(/Net operating income<\/t><\/is><\/c><c r="B\d+" s="5"><v>8500\.00<\/v>/)
  })
  it('account detail', () => {
    const b = book('A', [OPENING, ...JULY], ['2026-08-01'])
    const l = accountLedger(b, b.accounts[0], '2026-08-01', '2026-08-31', [])
    expect(toCsvFile(ledgerSheets(l))).toContain('2026-08-31,,Ending balance,0.00,0.00,51000.00')
  })
})
