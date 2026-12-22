// Turns the manager statements of an invented portfolio into the reports managers really send: one amount per
// category, no payee, no dates, often in whole dollars, sometimes one report per property, known only by an address,
// and a year report that repeats the months. The truth does not change; only what the papers print does.
// Used only for testing. Shares nothing with the engine but types.
import type { CompanyInput, Fact, Paper } from '../../server/lib/rebuild/facts'
import type { World } from './generator'

const eom = (m: string) => { const [y, mm] = m.split('-').map(Number); return new Date(Date.UTC(y, mm, 0)).toISOString().slice(0, 10) }
const pick = (s: string, n: number) => [...s].reduce((h, c) => (h * 31 + c.charCodeAt(0)) >>> 0, 7) % n
const LABEL: Record<string, string> = { rent: 'Rental income', cam: 'Common area charges', repairs: 'Repairs', landscaping: 'Grounds', utilities: 'Utilities', professional: 'Professional fees', management_fee: 'Management fee', improvements: 'Building improvements', bank_fee: 'Bank fees', other_income: 'Other income', security_deposit: 'Security deposits' }

type M = Extract<Fact, { type: 'manager_receipt' | 'manager_payment' | 'manager_remittance' | 'manager_balance' }>
export type Style = 'statement' | 'cash_report' | 'income_statement'

export function asReports(w: World, seed: number): { world: World; styles: Map<string, Style> } {
  const styles = new Map<string, Style>()
  const companies: CompanyInput[] = []
  const papers: Paper[] = w.papers.filter((p) => !(p.kind === 'manager_statement'))
  for (const c of w.setup.companies) {
    const mine = w.papers.filter((p) => p.company === c.id && p.kind === 'manager_statement')
    const roll = pick(`${seed}|${c.id}|style`, 10)
    const style: Style = !mine.length || c.basis === 'accrual' || roll < 2 ? 'statement' : roll < 7 || mine.some((p) => p.facts.some((f) => f.type === 'manager_remittance' && f.paid_to === 'member')) ? 'cash_report' : 'income_statement'
    styles.set(c.id, style)
    const split = style !== 'statement' && pick(`${seed}|${c.id}|split`, 2) === 1
    /** Cash is printed once a year, on the year report. */
    const yearCash = style === 'cash_report' && pick(`${seed}|${c.id}|cash`, 3) === 0
    const props = split ? ['north', 'south'] : [null]
    companies.push(split ? { ...c, properties: [{ key: 'north', name: 'North building', from: c.books_from }, { key: 'south', name: 'South building', from: c.books_from }] } : c)
    const round = style === 'statement' ? (n: number) => n : (n: number) => Math.sign(n) * Math.round(Math.abs(n) / 100) * 100
    const make = (id: string, from: string, to: string, facts: { f: Record<string, unknown>; label: string }[], over: Partial<Paper>): Paper => {
      const identity = style === 'statement' ? { sha256: mine[0].sha256!.slice(0, 40) + pick(id, 2 ** 31).toString(16).padStart(24, '0') } : { source_uri: `https://files.example.test/reports/${seed}/${id}` }
      const document = `${id}.txt`
      const amount = (n: number) => { const s = Math.abs(n) / 100; const t = style === 'statement' ? s.toLocaleString('en-US', { minimumFractionDigits: 2 }) : s.toLocaleString('en-US'); return n < 0 ? `(${t})` : t }
      return {
        format: 'rebuild-facts/1', id, kind: 'manager_statement', company: c.id, subject: mine[0].subject, document, ...identity, period_start: from, period_end: to, status: 'readable', ...(style === 'statement' ? {} : { amounts: 'whole_dollars' as const }), ...over,
        facts: facts.map(({ f, label }, i) => ({ ...f, id: `f${i + 1}`, source: { document, ...identity, section: label, quote: `${label} ${amount(f.amount_cents as number)}` } })) as unknown as Fact[],
      } as Paper
    }
    const of = (f: M) => (split && 'category' in f ? (pick(`${(f as { tenant?: string; vendor?: string }).tenant ?? (f as { vendor?: string }).vendor ?? ''}|${f.category}`, 2) ? 'north' : 'south') : null)
    const grouped = (fs: M[], prop: string | null) => {
      const sums = new Map<string, number>()
      for (const f of fs) if ((f.type === 'manager_receipt' || f.type === 'manager_payment') && (style !== 'income_statement' || f.category !== 'security_deposit') && of(f) === prop) sums.set(`${f.type}|${f.category}`, (sums.get(`${f.type}|${f.category}`) ?? 0) + f.amount_cents)
      return [...sums].map(([k, n]) => { const [type, category] = k.split('|'); return { type, category, amount_cents: round(n) } }).filter((x) => x.amount_cents)
    }
    const facts = mine.flatMap((p) => p.facts as M[])
    if (style === 'statement') papers.push(...mine)
    else for (const p of mine) for (const prop of props) {
      const m = p.period_start.slice(0, 7)
      const lines = grouped(p.facts as M[], prop).map((x) => ({ f: { ...x, period: { from: p.period_start, to: p.period_end }, date: p.period_end }, label: LABEL[x.category] ?? x.category }))
      if (style === 'cash_report') for (const f of p.facts as M[]) {
        if (f.type === 'manager_remittance' && prop !== 'south') lines.push({ f: { type: f.type, amount_cents: round(f.amount_cents), ...(f.type === 'manager_remittance' && f.paid_to ? { paid_to: f.paid_to } : {}), period: { from: p.period_start, to: p.period_end }, date: p.period_end } as never, label: 'Paid to owner' })
        // The first property carries the money; the second states that it holds none.
        if (f.type === 'manager_balance' && !yearCash) lines.push({ f: { type: f.type, when: f.when, date: f.date, amount_cents: prop === 'south' ? 0 : round(f.amount_cents) } as never, label: f.when === 'opening' ? 'Beginning cash' : 'Ending cash' })
      }
      papers.push(make(`${c.id}-report-${m}${prop ? `-${prop}` : ''}`, `${m}-01`, eom(m), lines, prop ? { properties: [prop] } : {}))
    }
    // The year again, as one report for everything.
    for (const y of [...new Set(mine.map((p) => p.period_start.slice(0, 4)))]) {
      const inYear = mine.filter((p) => p.period_start.startsWith(y))
      const [from, to] = [inYear.map((p) => p.period_start).sort()[0], inYear.map((p) => p.period_end).sort().pop()!]
      const sums = new Map<string, number>()
      for (const f of facts) if ((f.type === 'manager_receipt' || f.type === 'manager_payment') && f.date.startsWith(y) && (style !== 'income_statement' || f.category !== 'security_deposit')) sums.set(`${f.type}|${f.category}`, (sums.get(`${f.type}|${f.category}`) ?? 0) + f.amount_cents)
      papers.push(make(`${c.id}-year-${y}`, from, to, [...sums].filter(([, n]) => round(n)).map(([k, n]) => { const [type, category] = k.split('|'); return { f: { type, category, amount_cents: round(n), period: { from, to }, date: to } as Record<string, unknown>, label: LABEL[category] ?? category } })
        .concat(yearCash ? inYear.flatMap((p) => p.facts as M[]).filter((f) => f.type === 'manager_balance' && f.when === 'closing' && f.date === to).map((f) => ({ f: { type: 'manager_balance', when: 'closing', date: to, amount_cents: round(f.amount_cents) }, label: 'Ending cash' })) : []), { use: 'control', ...(Number(y) % 2 ? { prints: 'profit_and_loss' } : {}) }))
    }
  }
  return { world: { ...w, setup: { ...w.setup, companies }, papers }, styles }
}
