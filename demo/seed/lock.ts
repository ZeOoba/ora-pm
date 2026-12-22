// Eleven months were locked before the company started closing in the app; last month is the first to go through the
// month-end close and is left open. Always the last module: nothing can post into a locked month afterwards.
import { addDays, dateIn, type SeedModule } from './context'

export const lock: SeedModule = {
  name: 'locked months',
  async run(ctx) {
    // The company chooses the month its close starts; after that, only earlier months lock without signing.
    await ctx.api('POST', '/api/close/adopt', { entity_ids: ctx.companies.map((c) => c.id), month: ctx.months[11] })
    for (const month of ctx.months.slice(0, -1)) {
      await ctx.at(addDays(dateIn(month, 31), 6), async () => {
        for (const c of ctx.companies) await ctx.api('POST', '/api/gl/periods/lock', { entity_id: c.id, period_start: `${month}-01` })
      })
    }
  },
}
