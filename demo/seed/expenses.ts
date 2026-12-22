// Operating expenses, budgets and the mortgage. Paid from the bank by journal entry for now; when the bills
// module is merged its own seed can replace the vendor payments here.
import { dateIn, journal, type SeedModule } from './context'

type Cost = { category: 'taxes' | 'insurance' | 'maintenance' | 'utilities' | 'management'; account: string; vendor: string; text: string; cents: number; day: number }

const PER_SF: Record<string, number> = { maple: 31_500, copper: 22_000, heron: 19_000 }

export const expenses: SeedModule = {
  name: 'expenses and loan',
  async run(ctx) {
    for (const c of ctx.companies) {
      const sf = PER_SF[c.key]
      let loan = c.opening.loan
      const payment = 12_350_00
      const budget: Record<string, number> = {}
      for (const [i, month] of ctx.months.entries()) {
        const mo = Number(month.slice(5))
        const costs: Cost[] = [
          { category: 'management', account: '5400', vendor: 'Demo Property Managers', text: 'Management fee', cents: Math.round(sf * 3.1), day: 5 },
          { category: 'utilities', account: '5300', vendor: 'Sample City Utilities', text: 'Common area power and water', cents: Math.round(sf * (1.2 + ctx.random() * 0.8)), day: 14 },
          { category: 'maintenance', account: '5500', vendor: 'Sample Lawn and Snow', text: mo <= 3 || mo >= 11 ? 'Snow and ice' : 'Lawn care', cents: Math.round(sf * (1.5 + ctx.random())), day: 20 },
        ]
        if (i % 2 === 1) costs.push({ category: 'maintenance', account: '5200', vendor: i % 4 === 1 ? 'Placeholder Plumbing' : 'Test Electric Service', text: 'Repair visit', cents: 38_000 + Math.floor(ctx.random() * 160_000), day: 11 })
        if (mo === 1 || mo === 7) costs.push({ category: 'taxes', account: '5000', vendor: 'Sample County Treasurer', text: 'Half-year property tax', cents: sf * 62, day: 25 })
        if (mo === 4) costs.push({ category: 'insurance', account: '5100', vendor: 'Example Mutual (sample)', text: 'Annual property policy', cents: sf * 45, day: 2 })
        for (const e of costs) {
          await ctx.api('POST', '/api/expenses', {
            property_id: c.propertyId, expense_date: dateIn(month, e.day), amount: e.cents / 100, category: e.category, vendor: e.vendor, description: e.text, recoverable: true,
          })
          await journal(ctx, c, dateIn(month, e.day), `${e.vendor}: ${e.text}`, [[e.account, e.cents], ['1000', -e.cents]])
          budget[e.category] = (budget[e.category] ?? 0) + e.cents
        }
        if (loan > 0) {
          const interest = Math.round((loan * 0.0575) / 12)
          loan -= payment - interest
          await journal(ctx, c, dateIn(month, 1), 'Mortgage payment (sample loan, 5.75%)', [['6000', interest], ['2500', payment - interest], ['1000', -payment]])
        }
        await journal(ctx, c, dateIn(month, 31), 'Depreciation', [['6100', Math.round(c.opening.building / 39 / 12)], ['1590', -Math.round(c.opening.building / 39 / 12)]])
      }
      const rent = ctx.leases.filter((l) => l.company === c && l.status === 'active').reduce((s, l) => s + l.rent, 0) * 12
      const cam = ctx.leases.filter((l) => l.company === c && l.status === 'active').reduce((s, l) => s + l.cam, 0) * 12
      const round = (cents: number) => Math.round(cents / 100 / 500) * 500
      for (const year of new Set(ctx.months.map((x) => Number(x.slice(0, 4))))) {
        for (const b of [
          { property_id: c.propertyId, year, category: 'rental_income', budgeted_amount: round(rent) },
          ...(cam ? [{ property_id: c.propertyId, year, category: 'cam_income', budgeted_amount: round(cam) }] : []),
          ...Object.entries(budget).map(([category, cents]) => ({ property_id: c.propertyId, year, category, budgeted_amount: round(cents * 1.04) })),
        ]) await ctx.api('POST', '/api/budgets', b)
      }
    }
  },
}
