// The mortgage on the first company: a level payment, split into interest and principal. By journal entry, because
// the app has no loan module.
import { dateIn, journal, type SeedModule } from './context'

export const loan: SeedModule = {
  name: 'mortgage',
  async run(ctx) {
    const payment = 12_350_00
    for (const c of ctx.companies) {
      let owed = c.opening.loan
      if (!owed) continue
      for (const month of ctx.months) {
        const date = dateIn(month, 10)
        const interest = Math.round((owed * 0.0575) / 12)
        owed -= payment - interest
        await ctx.at(date, () => journal(ctx, c, date, 'Mortgage payment (sample loan, 5.75%)', [['6000', interest], ['2500', payment - interest], ['1000', -payment]]))
      }
    }
  },
}
