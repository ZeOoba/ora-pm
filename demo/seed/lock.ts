// Locks the first half of the year, as a real company would have. Always the last module: nothing can post into
// a locked month afterwards.
import type { SeedModule } from './context'

export const lock: SeedModule = {
  name: 'locked months',
  async run(ctx) {
    // From the seventh month on, a month locks only by signing its close; these six are history.
    await ctx.api('POST', '/api/close/adopt', { entity_ids: ctx.companies.map((c) => c.id), month: ctx.months[6] })
    for (const c of ctx.companies) {
      for (const month of ctx.months.slice(0, 6)) await ctx.api('POST', '/api/gl/periods/lock', { entity_id: c.id, period_start: `${month}-01` })
    }
  },
}
