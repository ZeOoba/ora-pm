// Independent review of the statements: each case here failed before its fix.
import { describe, expect, it } from 'vitest'
import { balanceSheet, cashFlow, incomeStatement, placeCashFlow, placeIncome, type AccountType, type Book, type StAccount } from '../../server/lib/gl-statements'
import { toCsvFile } from '../../server/lib/gl-statements-export'

const acct = (e: string, qb_name: string, account_type: AccountType, qb_account_type: string | null): StAccount => ({ id: `${e}/${qb_name}`, entity_id: e, number: null, qb_name, account_type, qb_account_type })
/** One month of activity (July 2026): account, type, QuickBooks type, net debit cents. */
function book(e: string, activity: [string, AccountType, string | null, number][], roles: Record<string, string> = {}): Book {
  return {
    entity: { id: e, name: `${e} LLC`, accounting_basis: 'accrual', ledger_start_date: '2026-07-01' }, openingDate: '2026-06-30',
    accounts: activity.map(([n, t, q]) => acct(e, n, t, q)), roles: Object.fromEntries(Object.entries(roles).map(([k, n]) => [k, `${e}/${n}`])),
    buckets: activity.map(([n, , , c]) => ({ account_id: `${e}/${n}`, start: '2026-07-01', end: '2026-07-31', debit_cents: Math.max(c, 0), credit_cents: Math.max(-c, 0) })),
  }
}
const JULY = { from: '2026-07-01', to: '2026-07-31' }

describe('net operating income does not move without a visible note', () => {
  const at = (n: string, t: AccountType = 'expense', q = 'EXP') => { const p = placeIncome(acct('e', n, t, q), {}); return [p.section, p.review] }
  it('a parent that mentions interest does not pull insurance or taxes below the line', () => {
    expect(at('Taxes, Interest & Insurance:Property Insurance')).toEqual(['operating_expense', true])
    expect(at('Interest & Penalties - Property Tax')).toEqual(['operating_expense', true])
    expect(at('Interest and Other Income:CAM Recovery', 'income', 'INC')).toEqual(['operating_income', true])
    expect(at('Taxes, Interest & Insurance:Mortgage Interest')).toEqual(['interest_expense', false])
    expect(at('Interest Expense:First Loan')).toEqual(['interest_expense', false])
  })
  it('loan payments booked as an expense are marked', () => {
    for (const n of ['Mortgage Payment', 'Loan Principal', 'Lender Charges']) expect(at(n)).toEqual(['operating_expense', true])
    expect(at('Debt Service')).toEqual(['interest_expense', true])
  })
  it('the doubtful accounts are named in the notes, not only in the closed list', () => {
    const s = incomeStatement([book('A', [['Checking', 'asset', 'BANK', -500_00], ['Mortgage Payment', 'expense', 'EXP', 500_00]])], JULY)
    expect(s.ok).toBe(true)
    expect(s.warnings.join()).toMatch(/net operating income.*Mortgage Payment \(Operating expenses\)/i)
  })
})

describe('cash flow classification', () => {
  it('a gain on a sale is not operating cash: investing shows the whole proceeds', () => {
    const s = cashFlow([book('A', [['Checking', 'asset', 'BANK', 1_000_00], ['Building', 'asset', 'FIXASSET', -900_00], ['Accumulated Depreciation', 'asset', 'FIXASSET', 100_00], ['Gain on Sale of Building', 'income', 'EXINC', -200_00]])], JULY)
    const v = (l: string) => s.rows.find((r) => r.label === l && r.values[0] !== null)?.values[0]
    expect(s.problems).toEqual([])
    expect(v('Net income')).toBe(200_00)
    expect(v('Cash from operating activities')).toBe(0)
    expect(v('Cash from investing activities')).toBe(1_000_00)
    expect(v('Change in cash')).toBe(1_000_00)
  })
  it('a loss on a sale works the same way', () => {
    const s = cashFlow([book('A', [['Checking', 'asset', 'BANK', 700_00], ['Building', 'asset', 'FIXASSET', -900_00], ['Loss on Disposal of Assets', 'expense', 'EXEXP', 200_00]])], JULY)
    const v = (l: string) => s.rows.find((r) => r.label === l && r.values[0] !== null)?.values[0]
    expect([v('Cash from operating activities'), v('Cash from investing activities')]).toEqual([0, 700_00])
  })
  it('loans made are investing; lender escrow is marked', () => {
    const at = (n: string, q = 'OCASSET') => { const p = placeCashFlow(acct('e', n, 'asset', q), {}, null); return [p.section, p.review] }
    expect(at('Loan to Member')).toEqual(['investing', true])
    expect(at('Note Receivable')).toEqual(['investing', true])
    expect(at('Lender Tax Escrow')).toEqual(['working_capital', true])
    expect(at('Prepaid Insurance')).toEqual(['working_capital', false])
  })
})

it('says that eliminations assume the other side is in the report', () => {
  // Both balances are with a third company that was left out; they cancel, so no mismatch shows.
  const a = book('A', [['Checking', 'asset', 'BANK', -100_00], ['Due from Affiliates', 'asset', 'OCASSET', 100_00]], { due_from_affiliates: 'Due from Affiliates' })
  const b = book('B', [['Checking', 'asset', 'BANK', 100_00], ['Due to Affiliates', 'liability', 'OCLIAB', -100_00]], { due_to_affiliates: 'Due to Affiliates' })
  for (const s of [balanceSheet([a, b], { asOf: '2026-07-31' }), cashFlow([a, b], JULY)]) {
    expect(s.ok).toBe(true)
    expect(s.warnings.join()).toMatch(/with a company left out .* removed too/)
  }
})

it('CSV: an indented account name cannot start a formula', () => {
  const csv = toCsvFile([{ name: 'x', widths: [1], kinds: ['text'], headerRows: 0, rows: [{ cells: ['=1+1'], depth: 2 }, { cells: [' @SUM(A1)'] }, { cells: ['\uFF1D1+1'] }, { cells: ['-5.00'] }] }])
  expect(csv.replace('\uFEFF', '').split('\r\n').slice(0, 4)).toEqual(["'    =1+1", "' @SUM(A1)", "'\uFF1D1+1", '-5.00'])
})
