// Two members, their shares of each company, a contribution, two distributions and a loan between companies that is
// partly paid back.
import { dateIn, dollars, type Company, type SeedModule } from './context'

export const ownerFunds: SeedModule = {
  name: 'owner funds',
  async run(ctx) {
    const [maple, copper, heron] = ctx.companies
    const start = `${ctx.months[0]}-01`
    await ctx.at(start, async () => {
      const members: string[] = []
      for (const name of ['Avery Sample (member)', 'Quinn Placeholder (member)']) members.push((await ctx.api<{ data: { id: string } }>('POST', '/api/owner-funds/members', { name })).data.id)
      for (const [c, first] of [[maple, 60], [copper, 60], [heron, 50]] as [Company, number][]) {
        await ctx.api('POST', '/api/owner-funds/ownership', { entity_id: c.id, effective_from: start, shares: [{ member_id: members[0], percent: String(first) }, { member_id: members[1], percent: String(100 - first) }] })
      }
    })
    const bank = (c: Company) => ({ entity_id: c.id, account_id: c.accounts['1000'] })
    const move = (i: number, day: number, cents: number, body: Record<string, unknown>) => {
      const date = dateIn(ctx.months[i], day)
      return ctx.at(date, () => ctx.api('POST', '/api/owner-funds/transfers', { id: crypto.randomUUID(), transfer_date: date, amount: dollars(cents), ...body }))
    }
    await move(2, 12, 20_000_00, { kind: 'contribution', to: bank(copper), memo: 'Working capital (sample)' })
    await move(4, 9, 25_000_00, { kind: 'intercompany', treatment: 'loan', from: bank(maple), to: bank(copper), memo: 'Loan toward the roof work (sample)' })
    await move(8, 24, 15_000_00, { kind: 'distribution', from: bank(maple), memo: 'Third quarter distribution (sample)' })
    await move(9, 15, 10_000_00, { kind: 'intercompany', treatment: 'repayment', from: bank(copper), to: bank(maple), memo: 'Part of the loan paid back (sample)' })
    await move(10, 20, 6_000_00, { kind: 'distribution', from: bank(heron), memo: 'Distribution (sample)' })
  },
}
