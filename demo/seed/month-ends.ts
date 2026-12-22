// Each month end in order: reconcile the bank, compare with QuickBooks where a trial balance came in, answer the
// review questions and sign the close, which locks the month. Always the last module.
//
// Last month is where the visitor starts, one company at each stage: Heron is closed, Copper has a difference from
// QuickBooks to find (a bill entered twice, bills.ts) and Maple's bank statement is waiting to be imported.
import { type Company, type SeedContext, type SeedModule } from './context'
import { openBank } from './bank'
import { afterMonth, explain, importQuickBooks } from './compare'

const DAYS = [9, 8, 8, 7, 6, 6, 5, 4, 4, 3, 3, 2]
/** What the bookkeeper answered. A question that is not here stops the build, so none is waved through unseen. */
const ANSWERS: Record<string, string> = {
  usual_accounts: 'Checked against last month: nothing was due for these accounts.',
  account_signs: 'Right as it is: a tenant paid ahead, so the account shows a credit.',
}

type Package = { data: { state_hash: string; checks: { key: string; status: string; detail: string; fingerprint: string }[] } }

async function sign(ctx: SeedContext, c: Company, month: string, on: string): Promise<void> {
  await ctx.at(on, async () => {
    const path = `/api/close/${c.id}/${month}`
    for (const check of (await ctx.api<Package>('GET', path)).data.checks) {
      if (check.status === 'passed' || check.status === 'not_applicable') continue
      if (check.status !== 'needs_reason' || !ANSWERS[check.key]) throw new Error(`${c.name} ${month} cannot close: ${check.key}: ${check.detail}`)
      await ctx.api('POST', `${path}/acknowledge`, { check: check.key, fingerprint: check.fingerprint, reason: ANSWERS[check.key] })
    }
    await ctx.api('POST', `${path}/sign`, { state_hash: (await ctx.api<Package>('GET', path)).data.state_hash })
  })
}

export const monthEnds: SeedModule = {
  name: 'month ends',
  async run(ctx) {
    const [maple, copper, heron] = ctx.companies
    const banks = [await openBank(ctx, maple, '0101'), await openBank(ctx, copper, '0202'), await openBank(ctx, heron, '0303')]
    await ctx.at(`${ctx.months[0]}-01`, () => ctx.api('POST', '/api/close/adopt', { entity_ids: ctx.companies.map((c) => c.id), month: ctx.months[0] }))
    for (const [i, month] of ctx.months.entries()) {
      const on = afterMonth(month, DAYS[i])
      for (const [k, c] of ctx.companies.entries()) {
        const last = i === 11
        if (last && c === maple) {
          const s = await banks[k].statement(month)
          ctx.files.push({ name: s.name, title: `${c.name}, bank statement for last month`, open: `/books/banking?entity=${c.id}&month=${month}`, text: s.text })
          continue
        }
        await banks[k].reconcile(month, on)
        if (c === maple && i === 9) await importQuickBooks(ctx, c, month, on)
        if (c === maple && i === 10) {
          // QuickBooks had the bank's fee a month late.
          await importQuickBooks(ctx, c, month, on, { 1000: 18_00, 5900: -18_00 })
          await explain(ctx, c, month, on, 'Sample bank statement', 'The bank fee was entered in QuickBooks on the first of the next month.', { 1000: -18_00, 5900: 18_00 })
        }
        if (last && c === copper) {
          const { data: bills } = await ctx.api<{ data: { bill_number: string; total_cents: number }[] }>('GET', `/api/ap/bills?entity_id=${c.id}&vendor_id=${ctx.vendors['Sample City Utilities']}&view=open`)
          const twice = bills.find((b) => b.bill_number.startsWith('Statement'))!.total_cents
          await importQuickBooks(ctx, c, month, on, { 5300: -twice, 2000: twice })
          continue
        }
        if (last && c === heron) await importQuickBooks(ctx, c, month, on)
        await sign(ctx, c, month, on)
      }
    }
  },
}
