// Posts tenant activity to the ledger at each month end. The receipts wait in undeposited funds until the bank
// statement shows their deposit (bank.ts).
import { dateIn, type SeedModule } from './context'

export const tenantPosting: SeedModule = {
  name: 'tenant posting',
  async run(ctx) {
    for (const month of ctx.months) {
      const through = dateIn(month, 31)
      for (const c of ctx.companies) {
        await ctx.at(through, async () => {
          const { data: plan } = await ctx.api<{ data: { plan_hash: string; items: unknown[] } }>('POST', `/api/gl/entities/${c.id}/ar/run`, { through })
          if (!plan.items.length) throw new Error(`${c.name}: nothing to post for ${month}`)
          await ctx.api('POST', `/api/gl/entities/${c.id}/ar/run`, { through, apply: true, expected_plan_hash: plan.plan_hash })
        })
      }
    }
  },
}
