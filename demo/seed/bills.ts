// Vendor bills for the year: entered and approved on their date, paid about three weeks later. Left for the visitor:
// last month's later bills are unpaid, a roof job is part paid and one bill waits for approval.
import { addDays, dateIn, dollars, type Bill, type SeedModule } from './context'

const SF: Record<string, number> = { maple: 31_500, copper: 22_000, heron: 19_000 }

export const bills: SeedModule = {
  name: 'bills',
  async run(ctx) {
    const checks = new Map<string, number>()
    ctx.bill = (c, b) => ctx.at(b.date, async () => {
      const { data } = await ctx.api<{ data: { id?: string; bill?: { id: string; version: number }; version?: number } }>('POST', '/api/ap/bills', {
        entity_id: c.id, vendor_id: ctx.vendors[b.vendor], bill_number: b.number, bill_date: b.date, due_date: b.due, memo: b.text,
        lines: [{ account_id: c.accounts[b.account], amount: dollars(b.cents), memo: b.text, property_id: c.propertyId, category: b.category, recoverable: b.recoverable ?? true, tax_box: b.box === undefined ? 'none' : b.box }],
      })
      const saved = (data.bill ?? data) as { id: string; version: number }
      if (!b.draft) await ctx.api('POST', `/api/ap/bills/${saved.id}/approve`, { version: saved.version, acknowledge_warnings: true })
      return saved.id
    })
    ctx.payBill = async (c, vendor, date, billId, cents) => {
      const next = (checks.get(c.id) ?? 2000) + 1
      const ach = vendor === 'Sample City Utilities' || vendor === 'Demo Property Managers'
      if (!ach) checks.set(c.id, next)
      await ctx.at(date, () => ctx.api('POST', '/api/ap/payments', {
        entity_id: c.id, vendor_id: ctx.vendors[vendor], payment_date: date, method: ach ? 'ach' : 'check', reference: ach ? null : String(next),
        account_id: c.accounts['1000'], amount: dollars(cents), applications: [{ bill_id: billId, amount: dollars(cents) }],
      }))
    }

    const lastDay = dateIn(ctx.months[11], 31)
    for (const c of ctx.companies) {
      const sf = SF[c.key]
      const code = c.key.slice(0, 2).toUpperCase()
      const budget: Record<string, number> = {}
      for (const [i, month] of ctx.months.entries()) {
        const mo = Number(month.slice(5))
        const tag = `${code}-${month.replace('-', '')}`
        const due = (day: number, days: number) => ({ date: dateIn(month, day), due: addDays(dateIn(month, day), days) })
        const list: Bill[] = [
          { vendor: 'Demo Property Managers', number: `MGT-${tag}`, ...due(5, 15), cents: Math.round(sf * 3.1), account: '5400', text: 'Management fee', category: 'management', box: 'nec' },
          { vendor: 'Sample City Utilities', number: `UTL-${tag}`, ...due(14, 21), cents: Math.round(sf * (1.2 + ctx.random() * 0.8)), account: '5300', text: 'Common area power and water', category: 'utilities' },
          { vendor: 'Sample Lawn and Snow', number: `LS-${tag}`, ...due(20, 45), cents: Math.round(sf * (1.5 + ctx.random())), account: '5500', text: mo <= 3 || mo >= 11 ? 'Snow and ice' : 'Lawn care', category: 'maintenance', box: 'nec' },
        ]
        // The electrician's work has no 1099 box yet: that is the question the 1099 page asks.
        if (i % 4 === 1) list.push({ vendor: 'Test Electric Service', number: `TE-${tag}`, ...due(11, 30), cents: 65_000 + Math.floor(ctx.random() * 90_000), account: '5200', text: 'Lighting and panel repairs', category: 'maintenance', box: null })
        if (mo === 1 || mo === 7) list.push({ vendor: 'Sample County Treasurer', number: `TAX-${tag}`, ...due(6, 25), cents: sf * 62, account: '5000', text: 'Half-year property tax', category: 'taxes' })
        if (mo === 4) list.push({ vendor: 'Example Mutual Insurance', number: `POL-${tag}`, ...due(2, 20), cents: sf * 45, account: '5100', text: 'Annual property policy', category: 'insurance' })
        for (const b of list) {
          const id = await ctx.bill(c, b)
          budget[b.category] = (budget[b.category] ?? 0) + b.cents
          const paidOn = addDays(b.date, b.vendor === 'Demo Property Managers' ? 8 : 19)
          if (paidOn <= lastDay) await ctx.payBill(c, b.vendor, paidOn, id, b.cents)
        }
      }
      const tenants = ctx.leases.filter((l) => l.company === c && l.start <= ctx.today && l.end >= ctx.today)
      const rent = tenants.reduce((s, l) => s + l.rent, 0) * 12
      const cam = tenants.reduce((s, l) => s + l.cam, 0) * 12
      const round = (cents: number) => Math.round(cents / 100 / 500) * 500
      for (const year of new Set(ctx.months.map((x) => Number(x.slice(0, 4))))) {
        for (const b of [
          { property_id: c.propertyId, year, category: 'rental_income', budgeted_amount: round(rent) },
          { property_id: c.propertyId, year, category: 'cam_income', budgeted_amount: round(cam) },
          ...Object.entries(budget).map(([category, cents]) => ({ property_id: c.propertyId, year, category, budgeted_amount: round(cents * 1.04) })),
        ]) await ctx.api('POST', '/api/budgets', b)
      }
    }

    const [maple, copper] = ctx.companies
    const roofDate = dateIn(ctx.months[10], 9)
    const roof = await ctx.bill(copper, { vendor: 'Example Roofing Co', number: 'ER-1187', date: roofDate, due: addDays(roofDate, 90), cents: 18_400_00, account: '1510', text: 'Replace roof section over suites 103 and 104', category: 'capital', recoverable: false, box: 'nec' })
    await ctx.payBill(copper, 'Example Roofing Co', dateIn(ctx.months[11], 6), roof, 9_200_00)
    // Entered twice, once from the mail and once from an emailed statement. QuickBooks has it once: this is the
    // difference the QuickBooks comparison for last month shows.
    const twice = dateIn(ctx.months[11], 14)
    const { data: utility } = await ctx.api<{ data: { bill_number: string; total_cents: number }[] }>('GET', `/api/ap/bills?entity_id=${copper.id}&vendor_id=${ctx.vendors['Sample City Utilities']}&view=open`)
    await ctx.bill(copper, { vendor: 'Sample City Utilities', number: `Statement ${twice.slice(5).replace('-', '/')}`, date: twice, due: addDays(twice, 21), cents: utility[0].total_cents, account: '5300', text: 'Common area power and water', category: 'utilities' })

    const legalDate = dateIn(ctx.months[6], 16)
    const legal = await ctx.bill(maple, { vendor: 'Fictional Law Office', number: 'FLO-442', date: legalDate, due: addDays(legalDate, 30), cents: 2_850_00, account: '5450', text: 'Lease review', category: 'other', recoverable: false, box: 'nec' })
    await ctx.payBill(maple, 'Fictional Law Office', addDays(legalDate, 22), legal, 2_850_00)
    const newest = `${ctx.today.slice(0, 8)}${String(Math.max(1, Number(ctx.today.slice(8)) - 2)).padStart(2, '0')}`
    await ctx.bill(maple, { vendor: 'Placeholder Plumbing', number: 'PP-5521', date: newest, due: addDays(newest, 30), cents: 1_275_00, account: '5200', text: 'Water heater, suite B', category: 'maintenance', box: 'nec', draft: true })
  },
}
