// Every single thing that can go wrong with one paper of a small set: gone, copied, one amount misread, one line skipped
// or read twice, two categories swapped. Whatever the engine then calls proved is compared with books worked out apart.
import { describe, expect, it } from 'vitest'
import type { Paper } from '../../server/lib/rebuild'
import { run, pl, bank, held, longReport, doc, twoYards, remit, lastDay, type Row } from '../fixtures/rebuild-review-papers'
const MS = ['2023-10', '2023-11', '2023-12', '2024-01', '2024-02', '2024-03']
type World = { papers: Paper[]; truth: Map<string, Map<string, number>>; over: Record<string, unknown> }
function world(style: 'cents' | 'whole' | 'split', seed: number): World {
  let x = seed * 7919 + 13
  const rnd = (a: number, b: number) => { x = (x * 1103515245 + 12345) % 2147483648; return a + (x % (b - a)) }
  const papers: Paper[] = []
  const je: { d: string; a: string; n: number }[] = []
  const R = (n: number) => (style === 'cents' ? n : Math.sign(n) * Math.round(Math.abs(n) / 100) * 100)
  const o = style === 'cents' ? {} : { amounts: 'whole_dollars' }
  let chk = 0, owed = 50000000
  const props = style === 'split' ? ['north', 'south'] : [null]
  const hold = new Map(props.map((p) => [p, 0]))
  const ytd = new Map<string, Map<string, number>>()
  papers.push(doc('open', 'opening_balance', '2023-09-30', '2023-09-30', [{ type: 'opening_line', date: '2023-09-30', account: 'Mortgage', side: 'credit', amount_cents: owed }, { type: 'opening_line', date: '2023-09-30', account: 'Capital', side: 'debit', amount_cents: owed }]))
  je.push({ d: '2023-09-30', a: 'Mortgage', n: -owed }, { d: '2023-09-30', a: 'Capital', n: owed })
  for (const m of MS) {
    const lines: [string, number, string][] = []
    const e = lastDay(m)
    if (m === '2023-10') { lines.push([`${m}-03`, 1500000, 'WIRE IN OWNER CONTRIBUTION']); papers.push(doc('own1', 'owner_record', `${m}-03`, `${m}-03`, [{ type: 'owner_record', date: `${m}-03`, kind: 'contribution', amount_cents: 1500000, description: 'Owner contribution' }])); je.push({ d: `${m}-03`, a: 'Capital', n: -1500000 }) }
    if (m === '2024-02') { lines.push([`${m}-20`, -210055, 'OWNER DISTRIBUTION']); papers.push(doc('own2', 'owner_record', `${m}-20`, `${m}-20`, [{ type: 'owner_record', date: `${m}-20`, kind: 'distribution', amount_cents: 210055, description: 'Owner distribution' }])); je.push({ d: `${m}-20`, a: 'Draws', n: 210055 }) }
    const p = 50000 + rnd(0, 999), i = 250000 - rnd(0, 999)
    owed -= p
    lines.push([`${m}-05`, -(p + i), 'ACH HERON BANK LOAN PMT'])
    papers.push(doc(`loan-${m}`, 'loan_statement', `${m}-01`, e, [{ type: 'loan_payment', date: `${m}-04`, total_cents: p + i, principal_cents: p, interest_cents: i, escrow_cents: 0, fees_cents: 0 }, { type: 'loan_balance', date: e, principal_cents: owed }], { subject: 'heron' }))
    je.push({ d: `${m}-05`, a: 'Mortgage', n: p }, { d: `${m}-05`, a: 'Interest', n: i })
    if (m.endsWith('-11') || m.endsWith('-02')) { const w = rnd(8000, 90000); lines.push([`${m}-18`, -w, 'CHECK 1044 ORCHID ROOFING']); papers.push(doc(`inv-${m}`, 'invoice', `${m}-10`, `${m}-10`, [{ type: 'bill', vendor: 'Orchid Roofing', invoice_no: `OR-${m}`, date: `${m}-10`, amount_cents: w, category: 'repairs', description: 'Roof patch' }])); je.push({ d: `${m}-18`, a: 'Repairs', n: w }) }
    for (const k of props) {
      const list: Row[] = [['rent', k === 'south' ? 312537 : 200037], ['repairs', rnd(4000, 60000)], ['fee', rnd(9000, 19000)], ['water', rnd(3000, 9000)]]
      const net = list.reduce((s, [c, n]) => s + (c === 'rent' ? n : -n), 0)
      const out = Math.floor(net / 5000) * 5000 - 20000 + rnd(0, 99)
      const open = hold.get(k)!
      hold.set(k, open + net - out)
      papers.push(pl(m, list.map(([c, n]) => [c, R(n)]), { ...o, id: `marlin-${m}${k ? `-${k}` : ''}`, ...(k ? { properties: [k] } : {}), ...(style === 'cents' ? {} : { source_uri: `https://f.example.test/${m}${k ?? ''}` }) }, [held(m, R(open), 'opening'), remit(`${m}-25`, R(out)), held(m, R(hold.get(k)!))]))
      lines.push([`${m}-26`, out, 'MARLIN REALTY MGMT ACH'])
      for (const [c, n] of list) { const a = { rent: 'Rent', repairs: 'Repairs', fee: 'Fee', water: 'Water' }[c]!; je.push({ d: e, a, n: c === 'rent' ? -n : n }); const y = ytd.get(m.slice(0, 4)) ?? new Map(); y.set(c, (y.get(c) ?? 0) + n); ytd.set(m.slice(0, 4), y) }
      je.push({ d: e, a: 'Held by Marlin', n: net }, { d: `${m}-26`, a: 'Held by Marlin', n: -out })
    }
    papers.push(bank(m, chk, lines))
    for (const l of lines) { chk += l[1]; je.push({ d: l[0], a: 'Checking', n: l[1] }) }
  }
  papers.push(longReport('y23', '2023-10-01', '2023-12-31', [...ytd.get('2023')!].map(([c, n]) => [c, R(n)]), o), longReport('y24', '2024-01-01', '2024-03-31', [...ytd.get('2024')!].map(([c, n]) => [c, R(n)]), o))
  const PL = ['Rent', 'Repairs', 'Fee', 'Water', 'Interest']
  const truth = new Map(MS.map((m) => { const t = new Map<string, number>(); for (const j of je) if (j.d <= lastDay(m)) { const a = PL.includes(j.a) && j.d < `${m.slice(0, 4)}-01-01` ? 'RE' : j.a; t.set(a, (t.get(a) ?? 0) + j.n) } return [m, t] }))
  papers.push(doc('sheet', 'tax_return', '2023-12-31', '2023-12-31', [{ type: 'account_balance', date: '2023-12-31', accounts: ['Mortgage'], side: 'credit', amount_cents: -truth.get('2023-12')!.get('Mortgage')! }, { type: 'account_balance', date: '2023-12-31', accounts: ['Capital'], side: 'debit', amount_cents: truth.get('2023-12')!.get('Capital')! }]))
  return { papers, truth, over: { books_from: '2023-10', bank_accounts: [{ key: 'chk', account: 'Checking', from: '2023-10' }], managers: [{ key: 'marlin', name: 'Marlin Realty Mgmt', account: 'Held by Marlin', from: '2023-10' }], loans: [{ key: 'heron', lender: 'Heron Bank', principal_account: 'Mortgage', from: '2023-10' }], ...(style === 'split' ? { properties: twoYards.map((p) => ({ ...p, from: '2023-10' })) } : {}) } }
}
const redo = (p: Paper): Paper => { const whole = p.amounts === 'whole_dollars'; return { ...p, facts: p.facts.map((f) => ({ ...f, source: { ...f.source, quote: `x printed ${Object.entries(f).filter(([k]) => k.endsWith('_cents')).map(([, v]) => (Math.abs(v as number) / 100).toLocaleString('en-US', whole ? {} : { minimumFractionDigits: 2 })).join(' ')}` } })) } as Paper }
const bump = (p: Paper, i: number, by: number): Paper | null => {
  const f = { ...p.facts[i] } as unknown as Record<string, number> & { type: string }
  if (f.type === 'loan_payment') { f.principal_cents += by; f.interest_cents -= by } else if (f.type === 'loan_balance') f.principal_cents += by
  else { const s = Math.sign(f.amount_cents) || 1; f.amount_cents += s * by; if (!f.amount_cents) return null }
  return redo({ ...p, facts: p.facts.map((g, k) => (k === i ? f as never : g)) })
}
/** A misread of a dollar or two on a whole-dollar report is inside the rounding of its balance, and nothing can show it. */
const HIDDEN_BY_ROUNDING = 350

describe('one thing wrong with one paper', () => {
  it.each(['cents', 'whole'] as const)('never makes a false claim (%s)', { timeout: 60_000 }, (style) => {
    const w = world(style, 1)
    const wrong: string[] = []
    let claims = 0
    const check = (name: string, papers: Paper[]) => {
      const r = run(papers, w.over as never, '2024-03')
      for (const m of r.months) {
        const [t, b] = [w.truth.get(m.month)!, r.tb(m.month)]
        const off = (a: string) => Math.abs((t.get(a) ?? 0) - (b[a] ?? 0))
        if (m.grade !== 'not_proved') {
          claims++
          for (const a of new Set([...t.keys(), ...Object.keys(b)])) if (off(a) > (m.grade === 'cent' ? 0 : HIDDEN_BY_ROUNDING + (m.accounts.find((x) => x.account === a)?.rounding_cents ?? 0))) wrong.push(`${name}: ${m.month} ${m.grade} ${a} ${off(a)}`)
        }
        for (const a of m.accounts) if (a.grade !== 'not_proved' && off(a.account) > (a.grade === 'cent' ? 0 : a.rounding_cents)) wrong.push(`${name}: ${m.month} ${a.account} ${off(a.account)} ${a.why}`)
      }
      return r
    }
    expect(new Set(check('nothing wrong', w.papers).months.map((m) => m.grade))).toEqual(new Set([style === 'cents' ? 'cent' : 'dollar']))
    w.papers.forEach((p, i) => {
      const swap = (q: Paper | null, name: string) => { if (q) check(`${p.id} ${name}`, w.papers.map((x, k) => (k === i ? q : x))) }
      check(`${p.id} gone`, w.papers.filter((_, k) => k !== i))
      const source_uri = 'https://copy.example.test/1'
      check(`${p.id} copied`, [...w.papers, { ...p, id: `${p.id}-x`, sha256: undefined, source_uri, facts: p.facts.map((f) => ({ ...f, source: { ...f.source, sha256: undefined, source_uri } })) } as Paper])
      p.facts.forEach((f, j) => {
        for (const by of [100, 10_000]) swap(bump(p, j, by), `${f.id} ${f.type} +${by}`)
        if (p.facts.length > 1) swap({ ...p, facts: p.facts.filter((_, k) => k !== j) }, `${f.id} ${f.type} skipped`)
        if (!('when' in f)) swap({ ...p, facts: [...p.facts, { ...f, id: 'again' }] }, `${f.id} ${f.type} twice`)
      })
      const other = { repairs: 'fee', fee: 'repairs' } as Record<string, string>
      // Without the year report nothing can tell two swapped costs apart; with it, every month of the year is in doubt.
      if (p.kind === 'manager_statement') swap({ ...p, facts: p.facts.map((f) => ('category' in f && other[f.category] ? { ...f, category: other[f.category] } : f)) as Paper['facts'] }, 'two costs swapped')
    })
    expect(claims).toBeGreaterThan(800)
    expect(wrong).toEqual([])
  })
})
