// The bank's side of the year. A statement is written from what the company recorded, the way a bank would show it:
// checks clear days later, checks from tenants go in together, wires and ACH come one by one, and the bank adds what
// the books do not have yet (its fee, the loan payment). Then the statement is imported, matched and reconciled.
import { addDays, dateIn, dollars, type Company, type SeedContext } from './context'

type OpenItem = { id: string; source: 'ledger' | 'opening' | 'undeposited'; date: string; amount_cents: number; description: string; party: string | null; method: string | null; check_number: string | null }
type WorkLine = { id: string; posted_date: string; amount_cents: number; description: string; rule: { memo: string; lines?: { account_id: string; net_cents: number }[] } | null }
type Line = { date: string; text: string; cents: number; items: string[] }

const LOAN_PAYMENT = 12_350_00
const FEE = 18_00
const csvDate = (iso: string) => `${iso.slice(5, 7)}/${iso.slice(8)}/${iso.slice(0, 4)}`
/** The same day, or the Monday after a weekend: a bank posts nothing on a weekend. */
function businessDay(iso: string): string {
  const day = new Date(`${iso}T00:00:00Z`).getUTCDay()
  return day === 6 ? addDays(iso, 2) : day === 0 ? addDays(iso, 1) : iso
}

export type Bank = {
  statement: (month: string) => Promise<{ text: string; name: string; closing: number; lines: Line[] }>
  reconcile: (month: string, on: string) => Promise<void>
}

export async function openBank(ctx: SeedContext, c: Company, last4: string): Promise<Bank> {
  const start = addDays(`${ctx.months[0]}-01`, -1)
  const id = await ctx.at(addDays(start, 1), async () => {
    const { data } = await ctx.api<{ data: { id: string } }>('POST', '/api/banking/accounts', { entity_id: c.id, account_id: c.accounts['1000'], name: 'Operating checking (sample)', last4, opening_date: start, opening_balance: dollars(c.opening.bank) })
    const rule = (body: Record<string, unknown>) => ctx.api('POST', `/api/banking/accounts/${data.id}/rules`, { direction: 'out', ...body })
    await rule({ name: 'Bank fee', match_text: 'monthly service charge', memo: 'Bank service charge', lines: [{ method: 'remainder', account_id: c.accounts['5900'] }] })
    if (c.opening.loan) {
      await rule({ name: 'Mortgage payment', match_text: 'example savings loan', memo: 'Mortgage payment (sample loan, 5.75%)', lines: [
        { method: 'interest', account_id: c.accounts['6000'], annual_rate_ppm: 57_500, day_count: '30/360', loan_account_id: c.accounts['2500'] }, { method: 'remainder', account_id: c.accounts['2500'] }] })
    }
    return data.id
  })
  const work = async () => (await ctx.api<{ data: { lines: WorkLine[]; open_items: OpenItem[] } }>('GET', `/api/banking/accounts/${id}/suggestions`)).data

  const clears = new Map<string, string>() // open item -> the day the bank shows it
  let balance = c.opening.bank

  function bankLine(i: OpenItem, lastMonth: string): Omit<Line, 'items'> {
    const known = (day: () => string) => { if (!clears.has(i.id)) clears.set(i.id, day()); return clears.get(i.id)! }
    if (i.source === 'undeposited') {
      const day = Number(i.date.slice(8))
      if (i.method === 'check') return { date: known(() => businessDay(day <= 8 ? `${i.date.slice(0, 8)}09` : addDays(i.date, 2))), text: 'MOBILE DEPOSIT', cents: i.amount_cents }
      return { date: known(() => businessDay(i.date)), text: `WIRE IN ${(i.party ?? '').toUpperCase()}`, cents: i.amount_cents }
    }
    const check = i.check_number ?? /check #?(\d+)/i.exec(i.description)?.[1]
    // A check written late in the last month is still out at its end.
    if (check) return { date: known(() => businessDay(addDays(i.date, i.date >= `${lastMonth}-10` ? 24 : 3 + Math.floor(ctx.random() * 6)))), text: `CHECK ${check}`, cents: i.amount_cents }
    return { date: known(() => businessDay(i.date)), text: `${i.amount_cents < 0 ? 'ACH DEBIT' : 'ACH CREDIT'} ${i.description.replace(/\(.*?\)/g, '').replace(/[^A-Za-z ]+/g, ' ').replace(/\b(paid|ach)\b/gi, ' ').replace(/\s+/g, ' ').trim().toUpperCase().slice(0, 60)}`, cents: i.amount_cents }
  }

  const statement: Bank['statement'] = async (month) => {
    const end = dateIn(month, 31)
    const lines: Line[] = []
    for (const i of (await work()).open_items.filter((x) => x.date <= end)) {
      const l = bankLine(i, ctx.months[11])
      if (l.date > end) continue
      const together = l.text === 'MOBILE DEPOSIT' && lines.find((x) => x.text === l.text && x.date === l.date)
      if (together) { together.cents += l.cents; together.items.push(i.id) } else lines.push({ ...l, items: [i.id] })
    }
    if (c.opening.loan) lines.push({ date: businessDay(dateIn(month, 10)), text: 'EXAMPLE SAVINGS LOAN PMT', cents: -LOAN_PAYMENT, items: [] })
    // Bought at the counter and never entered: the one line of the visitor's statement nothing explains.
    if (c.key === 'maple' && month === ctx.months[11]) lines.push({ date: businessDay(dateIn(month, 17)), text: 'POS PURCHASE EXAMPLE HARDWARE', cents: -86_40, items: [] })
    lines.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0))
    lines.push({ date: end, text: 'MONTHLY SERVICE CHARGE', cents: -FEE, items: [] })
    let running = balance
    const rows = lines.map((l) => { running += l.cents; return `${csvDate(l.date)},${l.text},${dollars(l.cents)},${dollars(running)}` })
    return { text: ['Date,Description,Amount,Balance', ...rows].join('\r\n'), name: `${c.key}-bank-statement-${month}.csv`, closing: running, lines }
  }

  return {
    statement,
    async reconcile(month, on) {
      await ctx.at(on, async () => {
        const s = await statement(month)
        const file = { text: s.text, file_name: s.name }
        type Plan = { data: { plan_hash: string; questions: string[]; errors: string[] } }
        const plan = await ctx.api<Plan>('POST', `/api/banking/accounts/${id}/import`, file)
        if (plan.data.questions.length || plan.data.errors.length) throw new Error(`${s.name}: ${JSON.stringify(plan.data)}`)
        await ctx.api('POST', `/api/banking/accounts/${id}/import`, { ...file, apply: true, expected_plan_hash: plan.data.plan_hash })
        const auto = await ctx.api<{ data: { plan_hash: string; matches: unknown[] } }>('POST', `/api/banking/accounts/${id}/matches/auto`, {})
        if (auto.data.matches.length) await ctx.api('POST', `/api/banking/accounts/${id}/matches/auto`, { apply: true, expected_plan_hash: auto.data.plan_hash })
        // What is left, a person settles: a saved split, or the entries this line came from.
        for (const line of (await work()).lines) {
          const known = s.lines.find((l) => l.date === line.posted_date && l.cents === line.amount_cents && l.text === line.description)
          if (known?.items.length) {
            await ctx.api('POST', `/api/banking/accounts/${id}/matches`, { transaction_ids: [line.id], item_ids: known.items })
            known.items = []
          } else if (line.rule?.lines) {
            await ctx.api('POST', `/api/banking/accounts/${id}/post`, { transaction_id: line.id, memo: line.rule.memo, lines: line.rule.lines.map((l) => ({ account_id: l.account_id, amount: dollars(Math.abs(l.net_cents)) })) })
          } else throw new Error(`${s.name}: nothing settles ${JSON.stringify(line)}`)
        }
        const { data: rec } = await ctx.api<{ data: { id: string } }>('POST', `/api/banking/accounts/${id}/reconciliation`, { statement_date: dateIn(month, 31), closing_balance: dollars(s.closing) })
        await ctx.api('POST', `/api/banking/reconciliations/${rec.id}/freeze`, { closing_balance_cents: s.closing })
        balance = s.closing
      })
    },
  }
}
