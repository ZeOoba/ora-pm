// Opening balances from a trial balance file (the same import a bookkeeper runs), account roles and the AR tie-out.
import { addDays, dollars, type Company, type SeedModule } from './context'

const AR_ROLE_ACCOUNTS: Record<string, string> = {
  ar: '1200', undeposited_funds: '1050', prepaid_rent: '2100', rent: '4000', cam_estimate: '4100', cam_true_up: '4100', late_fee: '4200',
  security_deposit: '2200', utility_water: '4300', utility_gas: '4300', utility_electric: '4300', utility_other: '4300', percentage_rent: '4000', other: '4900',
}
const ACCOUNT_ROLES: Record<string, string> = {
  accounts_payable: '2000', deposits_held: '2200', retained_earnings: '3000', due_from_affiliates: '1800', due_to_affiliates: '2300',
  member_contributions: '3100', member_distributions: '3200', bank_fees: '5900', interest_income: '4950',
}

function trialBalance(c: Company, deposits: number, asOf: string): string {
  const o = c.opening
  const rows: [string, number][] = [
    ['1000 · Operating Checking', o.bank], ['1500 · Land', o.land], ['1510 · Building', o.building], ['1590 · Accumulated Depreciation', -o.depreciation],
    ['2200 · Security Deposits Held', -deposits], ['2500 · Mortgage Payable', -o.loan],
  ]
  rows.push(['3000 · Retained Earnings', -rows.reduce((s, [, v]) => s + v, 0)])
  const total = rows.reduce((s, [, v]) => s + Math.max(v, 0), 0)
  const [y, m, d] = asOf.split('-')
  return [`${c.name},,`, 'Trial Balance,,', `As of ${m}/${d}/${y},,`, `${c.basis === 'cash' ? 'Cash' : 'Accrual'} Basis,,`, 'Account,Debit,Credit',
    ...rows.filter(([, v]) => v !== 0).map(([n, v]) => `${n},${v > 0 ? dollars(v) : ''},${v < 0 ? dollars(-v) : ''}`),
    `TOTAL,${dollars(total)},${dollars(total)}`].join('\n')
}

export const opening: SeedModule = {
  name: 'opening balances',
  async run(ctx) {
    const start = `${ctx.months[0]}-01`
    for (const c of ctx.companies) {
      // Deposits of leases already running at the start. Later ones are billed and collected during the year.
      const running = ctx.leases.filter((l) => l.company === c && l.start < start)
      const deposits = running.reduce((s, l) => s + l.deposit, 0)
      // The app must show the same deposits as the ledger, or the tie-out refuses.
      for (const l of running) {
        await ctx.api('POST', '/api/charges', { lease_id: l.id, charge_date: l.start, due_date: l.start, period_start: l.start, period_end: l.start, type: 'security_deposit', amount: l.deposit / 100, description: 'Security deposit' })
        await ctx.api('POST', '/api/payments', { lease_id: l.id, payment_date: l.start, amount: l.deposit / 100, method: 'check', check_number: '1001', notes: 'Security deposit' })
      }
      const body = { csv: trialBalance(c, deposits, addDays(start, -1)), start_date: start }
      const { data: plan } = await ctx.api<{ data: { plan_hash: string } }>('POST', `/api/gl/entities/${c.id}/opening-balance`, body)
      await ctx.api('POST', `/api/gl/entities/${c.id}/opening-balance`, { ...body, apply: true, expected_plan_hash: plan.plan_hash })
      await ctx.api('PUT', `/api/gl/entities/${c.id}/ar/accounts`, {
        roles: Object.fromEntries(Object.entries(AR_ROLE_ACCOUNTS).filter(([r]) => c.basis === 'accrual' || r !== 'ar').map(([r, n]) => [r, c.accounts[n]])),
      })
      const { error } = await ctx.db.from('gl_account_roles').insert(Object.entries(ACCOUNT_ROLES).map(([role, n]) => ({
        entity_id: c.id, role, account_id: c.accounts[n], updated_by: 'sample.admin@example.com',
      })))
      if (error) throw new Error(`account roles: ${error.message}`)
      await ctx.api('POST', `/api/gl/entities/${c.id}/ar/tieout`)
    }
  },
}
