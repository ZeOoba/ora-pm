// QuickBooks' trial balance for a month, written the way QuickBooks exports it, and imported for comparison.
import { addDays, dateIn, dollars, type Company, type SeedContext } from './context'

type Tb = { data: { rows: { number: string; qb_name: string; account_type: string; net_cents: number }[] } }

/**
 * `changes` moves QuickBooks away from the ledger, by account number, debits positive. QuickBooks starts income and
 * expense again each January and puts the year before into retained earnings; the ledger here does not.
 */
export async function importQuickBooks(ctx: SeedContext, c: Company, month: string, on: string, changes: Record<string, number> = {}): Promise<void> {
  const end = dateIn(month, 31)
  const at = async (date: string) => (await ctx.api<Tb>('GET', `/api/gl/trial-balance?entity_id=${c.id}&as_of=${date}`)).data.rows
  const lastYear = new Map((await at(`${Number(month.slice(0, 4)) - 1}-12-31`)).filter((r) => r.account_type === 'income' || r.account_type === 'expense').map((r) => [r.number, r.net_cents]))
  const earlier = [...lastYear.values()].reduce((s, n) => s + n, 0)
  const rows = (await at(end)).map((r) => ({ ...r, cents: r.net_cents - (lastYear.get(r.number) ?? 0) + (r.number === '3000' ? earlier : 0) + (changes[r.number] ?? 0) })).filter((r) => r.cents !== 0)
  const total = rows.reduce((s, r) => s + Math.max(r.cents, 0), 0)
  const [y, m, d] = end.split('-')
  const csv = [`${c.name},,`, 'Trial Balance,,', `As of ${m}/${d}/${y},,`, `${c.basis === 'cash' ? 'Cash' : 'Accrual'} Basis,,`, 'Account,Debit,Credit',
    ...rows.map((r) => `${r.number} · ${r.qb_name},${r.cents > 0 ? dollars(r.cents) : ''},${r.cents < 0 ? dollars(-r.cents) : ''}`), `TOTAL,${dollars(total)},${dollars(total)}`].join('\n')
  await ctx.at(on, async () => {
    const file = { month: `${month}-01`, csv, file_name: `${c.key}-quickbooks-${month}.csv` }
    const { data } = await ctx.api<{ data: { plan_hash: string } }>('POST', `/api/compare/${c.id}/trial-balance`, file)
    await ctx.api('POST', `/api/compare/${c.id}/trial-balance`, { ...file, apply: true, expected_plan_hash: data.plan_hash })
  })
}

/** Says why the books differ, naming the document that shows it. `amounts` are ledger less QuickBooks. */
export async function explain(ctx: SeedContext, c: Company, month: string, on: string, document: string, reason: string, amounts: Record<string, number>): Promise<void> {
  await ctx.at(on, () => ctx.api('POST', `/api/compare/${c.id}/explanations`, {
    month: `${month}-01`, document_name: document, document_page: 1, reason, lines: Object.entries(amounts).map(([n, cents]) => ({ account_id: c.accounts[n], amount: dollars(cents) })),
  }))
}

/** The day `days` after a month ends. */
export const afterMonth = (month: string, days: number) => addDays(dateIn(month, 31), days)
