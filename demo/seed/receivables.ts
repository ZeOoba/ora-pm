// A year of rent: the monthly billing run, tenants' payments (one falls behind, one pays ahead), and AR posting.
import { addDays, dateIn, journal, type Lease, type SeedModule } from './context'

export const receivables: SeedModule = {
  name: 'receivables',
  async run(ctx) {
    const received = new Map<string, number>() // company id + month -> cents
    const pay = async (l: Lease, month: string, day: number, cents: number, notes?: string) => {
      const check = ctx.random() < 0.7
      await ctx.api('POST', '/api/payments', {
        lease_id: l.id, payment_date: dateIn(month, day), amount: cents / 100, method: check ? 'check' : 'wire',
        check_number: check ? String(1000 + Math.floor(ctx.random() * 8000)) : null, notes: notes ?? null,
      })
      const key = `${l.company.id}:${month}`
      received.set(key, (received.get(key) ?? 0) + cents)
    }
    const charge = (l: Lease, month: string, type: string, cents: number, description: string, day = 1) => ctx.api('POST', '/api/charges', {
      lease_id: l.id, charge_date: dateIn(month, day), due_date: dateIn(month, day + 4), period_start: dateIn(month, 1), period_end: dateIn(month, 31), type, amount: cents / 100, description,
    })
    for (const [i, month] of ctx.months.entries()) {
      const [y, m] = month.split('-')
      const run = await ctx.cron<{ posted: number; errors?: number }>(`/api/cron/monthly-billing?year=${y}&month=${Number(m)}&allow_backfill=1`)
      if (!run.posted || run.errors) throw new Error(`billing ${month}: ${JSON.stringify(run)}`)
      for (const l of ctx.leases) {
        if (l.start.slice(0, 7) > month || l.status !== 'active') continue
        const due = l.rent + l.cam
        if (l.start.slice(0, 7) === month) {
          await charge(l, month, 'security_deposit', l.deposit, 'Security deposit')
          await pay(l, month, 1, l.deposit, 'Security deposit')
        }
        const day = 1 + Math.floor(ctx.random() * 7)
        // One tenant slips: short in month 10, a late fee and nothing in the last two months.
        if (l.key === 'motors' && i >= 9) {
          if (i === 9) { await pay(l, month, 18, 200_000, 'Partial payment'); await charge(l, month, 'late_fee', 25_000, 'Late fee', 11) }
          continue
        }
        if (l.key === 'tents' && i === 11) continue // simply not in yet
        if (l.key === 'lantern' && i === 11) { await pay(l, month, 27, due); await pay(l, month, 28, due, 'Next month, paid early'); continue }
        await pay(l, month, day, due)
      }
      const tiles = ctx.leases.find((l) => l.key === 'tiles')!
      if (i % 3 === 2) {
        const water = 14_000 + Math.floor(ctx.random() * 9_000)
        await charge(tiles, month, 'utility_water', water, 'Water, quarter')
        await pay(tiles, month, 20, water)
      }
    }
    const through = dateIn(ctx.months[11], 31)
    for (const c of ctx.companies) {
      const { data: plan } = await ctx.api<{ data: { plan_hash: string; items: unknown[]; attention?: unknown[] } }>('POST', `/api/gl/entities/${c.id}/ar/run`, { through })
      if (!plan.items.length) throw new Error(`${c.name}: nothing to post to AR`)
      await ctx.api('POST', `/api/gl/entities/${c.id}/ar/run`, { through, apply: true, expected_plan_hash: plan.plan_hash })
      // Checks sit in undeposited funds until the month's deposit reaches the bank.
      for (const month of ctx.months) {
        const cents = received.get(`${c.id}:${month}`)
        if (cents) await journal(ctx, c, dateIn(month, 31), 'Deposits to operating checking', [['1000', cents], ['1050', -cents]])
      }
    }
    const motors = ctx.leases.find((l) => l.key === 'motors')!
    await ctx.api('POST', '/api/collections/promises', { lease_id: motors.id, amount: 5_160, promised_date: addDays(ctx.today, 6), notes: 'Said a check is coming (sample).' })
    const tents = ctx.leases.find((l) => l.key === 'tents')!
    await ctx.api('POST', '/api/collections/disputes', { lease_id: tents.id, amount: 450, reason: 'Questions the CAM estimate (sample).' })
  },
}
