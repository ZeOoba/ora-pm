// The tenant who moved out: part of the deposit kept for damage, the rest sent back.
import { addDays, dollars, type SeedModule } from './context'

export const deposits: SeedModule = {
  name: 'deposits',
  async run(ctx) {
    const l = ctx.leases.find((x) => x.key === 'bakery')!
    const kept = 1_150_00
    const base = (date: string) => ({ id: crypto.randomUUID(), lease_id: l.id, event_date: date })
    const inspected = addDays(l.end, 9)
    await ctx.at(inspected, () => ctx.api('POST', '/api/deposits/events', { kind: 'applied_damages', ...base(inspected), amount: dollars(kept), account_id: l.company.accounts['5200'], memo: 'Floor and wall repairs after move-out (sample)' }))
    const sent = addDays(l.end, 20)
    await ctx.at(sent, () => ctx.api('POST', '/api/deposits/events', { kind: 'refunded', ...base(sent), amount: dollars(l.deposit - kept), account_id: l.company.accounts['1000'], reference: 'Check 1990' }))
  },
}
