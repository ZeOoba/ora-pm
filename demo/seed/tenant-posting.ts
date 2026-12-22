// Posts the year's tenant activity to the ledger, then moves each month's receipts from undeposited funds to the bank.
import { dateIn, journal, type SeedModule } from './context'

export const tenantPosting: SeedModule = {
  name: 'tenant posting',
  async run(ctx) {
    const through = dateIn(ctx.months[11], 31)
    const received = new Map<string, number>() // company id + month -> cents
    for (const l of ctx.leases) {
      const { data } = await ctx.api<{ data: { payment_date: string; amount: number }[] }>('GET', `/api/payments?lease_id=${l.id}&limit=200`)
      for (const p of data) {
        const key = `${l.company.id}:${p.payment_date.slice(0, 7)}`
        received.set(key, (received.get(key) ?? 0) + Math.round(p.amount * 100))
      }
    }
    for (const c of ctx.companies) {
      await ctx.at(through, async () => {
        const { data: plan } = await ctx.api<{ data: { plan_hash: string; items: unknown[] } }>('POST', `/api/gl/entities/${c.id}/ar/run`, { through })
        if (!plan.items.length) throw new Error(`${c.name}: nothing to post`)
        await ctx.api('POST', `/api/gl/entities/${c.id}/ar/run`, { through, apply: true, expected_plan_hash: plan.plan_hash })
      })
      for (const month of ctx.months) {
        const cents = received.get(`${c.id}:${month}`)
        const last = dateIn(month, 31)
        if (cents) await ctx.at(last, () => journal(ctx, c, last, 'Deposits to operating checking', [['1000', cents], ['1050', -cents]]))
      }
    }
  },
}
