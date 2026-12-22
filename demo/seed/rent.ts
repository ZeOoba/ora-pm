// A year of rent: the monthly billing run on the 1st, and tenants' payments. One tenant falls behind, one pays ahead,
// one is late this month and one moves out.
import { addDays, dateIn, type Lease, type SeedContext, type SeedModule } from './context'

/** A check or wire received from a tenant, entered the day it came in. */
export async function receive(ctx: SeedContext, l: Lease, date: string, cents: number, notes?: string, how?: 'check' | 'wire'): Promise<void> {
  const check = how ? how === 'check' : ctx.random() < 0.7
  await ctx.at(date, () => ctx.api('POST', '/api/payments', {
    lease_id: l.id, payment_date: date, amount: cents / 100, method: check ? 'check' : 'wire',
    check_number: check ? String(1000 + Math.floor(ctx.random() * 8000)) : null, notes: notes ?? null,
  }))
}

export const rent: SeedModule = {
  name: 'rent',
  async run(ctx) {
    const lease = (key: string) => ctx.leases.find((l) => l.key === key)!
    const charge = (l: Lease, date: string, type: string, cents: number, description: string) => ctx.at(date, () => ctx.api('POST', '/api/charges', {
      lease_id: l.id, charge_date: date, due_date: addDays(date, 4), period_start: dateIn(date.slice(0, 7), 1), period_end: dateIn(date.slice(0, 7), 31), type, amount: cents / 100, description,
    }))
    for (const [i, month] of ctx.months.entries()) {
      for (const l of ctx.leases) {
        if (addDays(l.end, 1) !== `${month}-01`) continue
        await ctx.at(`${month}-01`, async () => {
          await ctx.api('PUT', `/api/leases/${l.id}`, { status: 'expired' })
          await ctx.api('PUT', `/api/units/${l.unitId}`, { status: 'vacant' })
        })
      }
      const run = await ctx.at(`${month}-01`, () => ctx.cron<{ posted: number; errors?: number }>(`/api/cron/monthly-billing?year=${month.slice(0, 4)}&month=${Number(month.slice(5))}`))
      if (!run.posted || run.errors) throw new Error(`billing ${month}: ${JSON.stringify(run)}`)
      for (const l of ctx.leases) {
        if (l.start.slice(0, 7) > month || l.end < `${month}-01`) continue
        const due = l.rent + l.cam
        if (l.start.slice(0, 7) === month) {
          await charge(l, `${month}-01`, 'security_deposit', l.deposit, 'Security deposit')
          await receive(ctx, l, `${month}-01`, l.deposit, 'Security deposit')
        }
        const day = 1 + Math.floor(ctx.random() * 7)
        if (l.key === 'motors' && i >= 9) {
          if (i === 9) { await receive(ctx, l, dateIn(month, 18), 200_000, 'Partial payment'); await charge(l, dateIn(month, 11), 'late_fee', 25_000, 'Late fee') }
          continue
        }
        if (l.key === 'tents' && i === 11) continue
        // Last month at the first company, whose statement the visitor imports: three checks in one bank deposit, and two
        // equal wires a day apart, which the matching leaves to a person.
        const how = i === 11 && l.company.key === 'maple' ? (l.key === 'lantern' ? 'wire' : 'check') : undefined
        if (l.key === 'lantern' && i === 11) {
          await receive(ctx, l, dateIn(month, 27), due, undefined, how)
          await receive(ctx, l, dateIn(month, 28), due, 'Next month, paid early', how)
        } else await receive(ctx, l, dateIn(month, day), due, undefined, how)
      }
      if (i % 3 === 2) {
        const water = 14_000 + Math.floor(ctx.random() * 9_000)
        await charge(lease('tiles'), dateIn(month, 8), 'utility_water', water, 'Water, quarter')
        await receive(ctx, lease('tiles'), dateIn(month, 20), water)
      }
    }
    await ctx.api('POST', '/api/collections/promises', { lease_id: lease('motors').id, amount: 5_160, promised_date: addDays(ctx.today, 6), notes: 'Said a check is coming (sample).' })
    await ctx.api('POST', '/api/collections/disputes', { lease_id: lease('tents').id, amount: 450, reason: 'Questions the CAM estimate (sample).' })
  },
}
