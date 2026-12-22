// Depreciation as a recurring entry, posted at each month end through the close page's own preview and post.
import { addMonths, dateIn, dollars, type SeedModule } from './context'

export const recurring: SeedModule = {
  name: 'recurring entries',
  async run(ctx) {
    for (const c of ctx.companies) {
      const left = c.opening.building - c.opening.depreciation
      const monthly = Math.round(c.opening.building / 39 / 12)
      await ctx.at(`${ctx.months[0]}-01`, () => ctx.api('POST', '/api/close/recurring', {
        entity_id: c.id, name: 'Building depreciation', debit_account_id: c.accounts['6100'], credit_account_id: c.accounts['1590'],
        monthly: dollars(monthly), total_cap: dollars(left), start_month: ctx.months[0], end_month: addMonths(ctx.months[0], Math.ceil(left / monthly) - 1),
      }))
    }
    for (const month of ctx.months) {
      await ctx.at(dateIn(month, 31), async () => {
        const { data: plan } = await ctx.api<{ data: { plan_hash: string; items: unknown[] } }>('POST', '/api/close/recurring/run', { month })
        if (plan.items.length !== ctx.companies.length) throw new Error(`recurring ${month}: ${JSON.stringify(plan)}`)
        await ctx.api('POST', '/api/close/recurring/run', { month, apply: true, expected_plan_hash: plan.plan_hash })
      })
    }
  },
}
