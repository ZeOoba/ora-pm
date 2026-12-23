// Papers for three more invented companies, written by hand by the third reviewer, and books worked out apart from them.
// They hold what the earlier papers do not: a manager who leaves on the 15th and one who starts on the 16th, two managers
// at once, a building sold and a loan refinanced in mid-month, two bank accounts, statements that run from the 21st to the
// 20th, a second report that adds to the first, a commission billed in two halves, escrow money the old lender gives back.
// `truth` is kept by J(), entry by entry, and never read from the engine.
import { PaperSchema, SetupSchema, type Paper, type Setup } from '../../server/lib/rebuild'
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type F = { type: string } & Record<string, any>
export const eom = (m: string) => new Date(Date.UTC(+m.slice(0, 4), +m.slice(5), 0)).toISOString().slice(0, 10)
export const plus = (d: string, n: number) => new Date(Date.parse(d + 'T00:00:00Z') + n * 864e5).toISOString().slice(0, 10)
const hex = (s: string) => Buffer.from(s).toString('hex').padEnd(64, '0').slice(-64)
export const range = (a: string, b: string) => { const o: string[] = []; for (let m = a; m <= b;) { o.push(m); m = new Date(Date.UTC(+m.slice(0, 4), +m.slice(5), 1)).toISOString().slice(0, 7) } return o }
const show = (n: number, whole: boolean) => (Math.abs(n) / 100).toLocaleString('en-US', whole ? {} : { minimumFractionDigits: 2 })
export const quoteOf = (f: F, whole: boolean) => `${f.description ?? f.category ?? f.type} printed ${Object.entries(f).filter(([k]) => k.endsWith('_cents')).map(([, v]) => show(v as number, whole)).join(' ')}`
export type World = { setup: Setup; papers: Paper[]; truth: Map<string, Map<string, number>> }
export function kit() {
  const papers: Paper[] = []
  const je: { c: string; d: string; a: string; n: number }[] = []
  const J = (c: string, d: string, ...ls: [string, number][]) => { if (ls.reduce((s, l) => s + l[1], 0)) throw new Error(`truth off ${c} ${d} ${JSON.stringify(ls)}`); for (const [a, n] of ls) je.push({ c, d, a, n }) }
  const P = (company: string, id: string, kind: string, from: string, to: string, facts: F[], over: Record<string, unknown> = {}) => {
    const whole = over.amounts === 'whole_dollars'
    const who = over.source_uri ? { source_uri: over.source_uri } : { sha256: hex(id) }
    const p = PaperSchema.parse({ format: 'rebuild-facts/1', id, kind, company, document: `${id}.pdf`, ...who, period_start: from, period_end: to, status: 'readable', ...over, facts: facts.map((f, i) => ({ id: `r${i + 1}`, ...f, source: { document: `${id}.pdf`, ...who, page: 1, quote: quoteOf(f, whole) } })) })
    papers.push(p); return p
  }
  const truthOf = (setup: Setup) => {
    const t = new Map<string, Map<string, number>>()
    for (const c of setup.companies) { const pl = new Set(c.accounts.filter((a) => ['income', 'expense'].includes(a.type)).map((a) => a.name)); const known = new Set(c.accounts.map((a) => a.name))
      for (const m of range(c.books_from, setup.through)) { const b = new Map<string, number>(); for (const j of je) if (j.c === c.id && j.d <= eom(m)) { if (!known.has(j.a)) throw new Error('acct ' + j.a); const a = pl.has(j.a) && j.d < `${m.slice(0, 4)}-01-01` ? 'RE' : j.a; b.set(a, (b.get(a) ?? 0) + j.n) } t.set(`${c.id}/${m}`, b) } }
    return t
  }
  return { papers, J, P, truthOf }
}
const CH = (xs: [string, string][]) => xs.map(([name, type]) => ({ name, type }))

/** Accrual. Two buildings, two managers with a mid-month change, two banks, a refinance mid-month, a sale mid-month, commissions. */
export function tansy(rnd: (a: number, b: number) => number, opt: { handover?: 'mid' | 'end' } = {}): World {
  const { papers, J, P, truthOf } = kit(); const C = 'tansy'
  const ms = range('2022-10', '2023-12')
  const setup = SetupSchema.parse({ format: 'rebuild-setup/1', through: '2023-12', companies: [{
    id: C, name: 'Tansy Quay LLC', basis: 'accrual', books_from: '2022-10', spread_categories: ['insurance'],
    accounts: CH([['Op', 'asset'], ['Reserve', 'asset'], ['Dunlin Cash', 'asset'], ['Sandpiper Cash', 'asset'], ['AR', 'asset'], ['Esc1', 'asset'], ['Prepaid', 'asset'], ['ClosDep', 'asset'], ['Land', 'asset'], ['Bldg', 'asset'], ['AccD', 'asset'], ['DefLC', 'asset'], ['AP', 'liability'], ['Deps', 'liability'], ['Note1', 'liability'], ['Note2', 'liability'], ['Cap', 'equity'], ['Dist', 'equity'], ['RE', 'equity'], ['Rent', 'income'], ['Recov', 'income'], ['IntInc', 'income'], ['GainSale', 'income'], ['Repairs', 'expense'], ['Water', 'expense'], ['Mgmt', 'expense'], ['Tax', 'expense'], ['Ins', 'expense'], ['Legal', 'expense'], ['LCexp', 'expense'], ['Interest', 'expense'], ['LoanCosts', 'expense'], ['Fees', 'expense'], ['Dep', 'expense']]),
    roles: { receivable: 'AR', payable: 'AP', deposits_held: 'Deps', prepaid: 'Prepaid', loan_interest: 'Interest', loan_fees: 'Fees', closing_deposits: 'ClosDep', depreciation: 'Dep', accumulated_depreciation: 'AccD', distributions: 'Dist', contributions: 'Cap', retained_earnings: 'RE' },
    categories: { rent: 'Rent', recov: 'Recov', repairs: 'Repairs', water: 'Water', mgmt: 'Mgmt', tax: 'Tax', insurance: 'Ins', legal: 'Legal', commission: 'DefLC', interest_income: 'IntInc', land: 'Land', building: 'Bldg', gain: 'GainSale', loan_costs: 'LoanCosts' },
    leasing_commissions: { categories: ['commission'], asset: 'DefLC', expense: 'LCexp' },
    bank_accounts: [{ key: 'op', account: 'Op', from: '2022-10' }, { key: 'res', account: 'Reserve', from: '2022-10' }],
    managers: [{ key: 'dun', name: 'Dunlin Realty', account: 'Dunlin Cash', from: '2022-10', to: '2023-06' }, { key: 'sand', name: 'Sandpiper Property Mgmt', account: 'Sandpiper Cash', from: opt.handover === 'end' ? '2023-07' : '2023-06' }],
    properties: [{ key: 'mill', name: 'Mill', from: '2022-10' }, { key: 'kiln', name: 'Kiln', from: '2022-10', to: '2023-08' }],
    loans: [{ key: 'harrow', lender: 'Harrow Bank', principal_account: 'Note1', escrow_account: 'Esc1', from: '2022-10', to: '2023-05' }, { key: 'ridge', lender: 'Ridgeback Credit Union', principal_account: 'Note2', from: '2023-06' }],
    bank_rules: [{ contains: 'INTEREST PAID', category: 'interest_income', document: 'Savings terms', reason: 'bank interest' }],
    expects: [{ kind: 'cpa_schedule', every: 'year' }],
  }] })
  const op: [string, number, string][] = [], res: [string, number, string][] = []
  const bal: Record<string, number> = { op: rnd(60e5, 90e5), res: rnd(20e5, 30e5), dun: 250000, sand: 0, n1: 60000000 + rnd(0, 99999), n2: 0, e1: 900000 + rnd(0, 9999) }
  const open: [string, number][] = [['Op', bal.op], ['Reserve', bal.res], ['Dunlin Cash', bal.dun], ['Esc1', bal.e1], ['Land', 25000000], ['Bldg', 80000000], ['AccD', -9000017], ['Note1', -bal.n1], ['Deps', -450000]]
  open.push(['Cap', -open.reduce((s, x) => s + x[1], 0)])
  P(C, 'opening', 'opening_balance', '2022-09-30', '2022-09-30', open.map(([account, n]) => ({ type: 'opening_line', date: '2022-09-30', account, side: n > 0 ? 'debit' : 'credit', amount_cents: Math.abs(n) })))
  J(C, '2022-09-30', ...open)
  const tens = [{ n: 'Peregrine Looms Inc', p: 'mill', rent: 812345, rec: 90110, from: '2022-10', to: '2023-12' }, { n: 'Otter Glassworks', p: 'mill', rent: 455000, rec: 51025, from: '2022-10', to: '2023-12' }, { n: 'Kestler Clay Studio', p: 'kiln', rent: 390099, rec: 40000, from: '2022-10', to: '2023-08' }, { n: 'Vole Cartons', p: 'mill', rent: 300050, rec: 33000, from: '2023-02', to: '2023-12' }]
  for (const [i, t] of tens.entries()) {
    const last = i === 3 ? '2026-01-31' : i === 2 ? '2023-08-31' : '2024-12-31'
    P(C, `lease-${i}`, 'lease', `${t.from}-01`, last, [{ type: 'lease_charge', tenant: t.n, category: 'rent', from: `${t.from}-01`, to: last, monthly_cents: t.rent }, { type: 'lease_charge', tenant: t.n, category: 'recov', from: `${t.from}-01`, to: last, monthly_cents: t.rec }, ...(i === 3 ? [{ type: 'lease_term', tenant: t.n, from: '2023-02-01', to: '2026-01-31' }, { type: 'lease_deposit', tenant: t.n, date: '2023-01-20', amount_cents: 375000 }] : [])] as F[])
  }
  const bill = (id: string, vendor: string, cat: string, d: string, n: number, over: object = {}, kind = 'invoice') => { P(C, id, kind, d, d, [{ type: 'bill', vendor, invoice_no: id.toUpperCase(), date: d, amount_cents: n, category: cat, description: `${vendor} work`, ...over }]); return n }
  const pay = (d: string, n: number, text: string) => { op.push([d, -n, text]); J(C, d, ['AP', n], ['Op', -n]) }
  // commission, 36-month lease from Feb 2023, half billed at signing in Jan, half in April
  for (const [id, bd, pd, n] of [['lc-1', '2023-01-18', '2023-01-30', 401003], ['lc-2', '2023-04-11', '2023-04-25', 401002]] as const) {
    bill(id, 'Fennel Brokerage', 'commission', bd, n, { tenant: 'Vole Cartons' }); J(C, bd, ['DefLC', n], ['AP', -n]); pay(pd, n, 'CHECK 501 FENNEL BROKERAGE')
    range('2023-02', '2026-01').forEach((m, i) => { const s = Math.floor(n / 36) + (i < n % 36 ? 1 : 0); const on = [eom(m), eom(bd.slice(0, 7))].sort()[1]; J(C, on, ['LCexp', s], ['DefLC', -s]) })
  }
  // insurance paid Nov, term Dec 1 - Nov 30
  bill('ins-1', 'Ibis Mutual', 'insurance', '2022-11-08', 640007, { service_from: '2022-12-01', service_to: '2023-11-30' }, 'insurance_bill'); J(C, '2022-11-08', ['Prepaid', 640007], ['AP', -640007]); pay('2022-11-21', 640007, 'ACH IBIS MUTUAL PREM')
  range('2022-12', '2023-11').forEach((m, i) => { const s = Math.floor(640007 / 12) + (i < 640007 % 12 ? 1 : 0); J(C, eom(m), ['Ins', s], ['Prepaid', -s]) })
  bill('ins-2', 'Ibis Mutual', 'insurance', '2023-11-09', 700000, { service_from: '2023-12-01', service_to: '2024-11-30' }, 'insurance_bill'); J(C, '2023-11-09', ['Prepaid', 700000], ['AP', -700000]); pay('2023-11-20', 700000, 'ACH IBIS MUTUAL PREM'); { const s = Math.floor(700000 / 12) + 1; J(C, '2023-12-31', ['Ins', s], ['Prepaid', -s]) }
  for (const m of ms) {
    const e = eom(m)
    // managers
    const legs: { k: 'dun' | 'sand'; a: string; b: string }[] = opt.handover === 'end' ? [m <= '2023-06' ? { k: 'dun', a: `${m}-01`, b: e } : { k: 'sand', a: `${m}-01`, b: e }] : m < '2023-06' ? [{ k: 'dun', a: `${m}-01`, b: e }] : m === '2023-06' ? [{ k: 'dun', a: '2023-06-01', b: '2023-06-15' }, { k: 'sand', a: '2023-06-16', b: e }] : [{ k: 'sand', a: `${m}-01`, b: e }]
    for (const [li, L] of legs.entries()) {
      const acct = L.k === 'dun' ? 'Dunlin Cash' : 'Sandpiper Cash', nm = L.k === 'dun' ? 'DUNLIN REALTY' : 'SANDPIPER PROPERTY'
      const fs: F[] = []; let net = 0; const o = bal[L.k]
      if (li === 0) for (const t of tens) if (t.from <= m && m <= t.to) {
        fs.push({ type: 'manager_charge', date: `${m}-01`, category: 'rent', amount_cents: t.rent, tenant: t.n }, { type: 'manager_charge', date: `${m}-01`, category: 'recov', amount_cents: t.rec, tenant: t.n })
        J(C, `${m}-01`, ['AR', t.rent + t.rec], ['Rent', -t.rent], ['Recov', -t.rec])
        const d = `${m}-${String(rnd(2, 12)).padStart(2, '0')}`
        fs.push({ type: 'manager_receipt', date: d, category: 'rent', amount_cents: t.rent, tenant: t.n }, { type: 'manager_receipt', date: d, category: 'recov', amount_cents: t.rec, tenant: t.n })
        net += t.rent + t.rec; J(C, d, [acct, t.rent + t.rec], ['AR', -t.rent - t.rec])
      }
      if (m === '2023-01') { fs.push({ type: 'manager_receipt', date: '2023-01-22', category: 'security_deposit', amount_cents: 375000, tenant: 'Vole Cartons' }); net += 375000; J(C, '2023-01-22', [acct, 375000], ['Deps', -375000]) }
      const cost = (d: string, category: string, account: string, n: number, vendor: string) => { fs.push({ type: 'manager_payment', date: d, category, amount_cents: n, vendor }); net -= n; J(C, d, [account, n], [acct, -n]) }
      const day = li ? '20' : '13'
      cost(`${m}-${day}`, 'water', 'Water', rnd(9000, 30000), 'Brook Water Dept'); if (rnd(0, 2)) cost(`${m}-${day}`, 'repairs', 'Repairs', rnd(10000, 90000), 'Teasel Repair Co')
      if (li === 0) { const n = rnd(20000, 90000), id = `hv-${m}`, bd = `${m}-04`; bill(id, 'Gannet Heating', 'repairs', bd, n); J(C, bd, ['Repairs', n], ['AP', -n]); fs.push({ type: 'manager_payment', date: `${m}-14`, category: 'repairs', amount_cents: n, vendor: 'Gannet Heating', invoice_no: id.toUpperCase() }); net -= n; J(C, `${m}-14`, ['AP', n], [acct, -n]) }
      cost(L.b < e ? L.b : `${m}-27`, 'mgmt', 'Mgmt', rnd(40000, 60000), L.k === 'dun' ? 'Dunlin Realty' : 'Sandpiper Property Mgmt')
      const last = opt.handover === 'end' ? m === '2023-06' : L.k === 'dun' && m === '2023-06'
      const keep = last ? 0 : 250000
      const send = o + net - keep, sd = last && opt.handover !== 'end' ? '2023-06-15' : `${m}-28`, bd = plus(sd, rnd(1, 6))
      if (send) { fs.push({ type: 'manager_remittance', date: sd, amount_cents: send, paid_to: 'company_bank' }); if (bd <= '2023-12-31') { op.push([bd, send, `ACH ${nm}`]); J(C, bd, ['Op', send], [acct, -send]) } }
      bal[L.k] = keep
      P(C, `${L.k}-${m}`, 'manager_statement', L.a, L.b, [{ type: 'manager_balance', when: 'opening', date: L.a, amount_cents: o }, ...fs.sort((x, y) => (x.date < y.date ? -1 : 1)), { type: 'manager_balance', when: 'closing', date: L.b, amount_cents: keep }], { subject: L.k })
    }
    // loans
    if (m <= '2023-04') {
      const i = Math.round(bal.n1 * 0.045 / 12), p = 410000 - i, x = 120000; const fs: F[] = []
      const d = `${m}-01`, bd = plus(d, rnd(0, 3)); bal.n1 -= p; bal.e1 += x
      op.push([bd, -(p + i + x), 'ACH HARROW BANK LOAN']); J(C, bd, ['Note1', p], ['Interest', i], ['Esc1', x], ['Op', -(p + i + x)])
      fs.push({ type: 'loan_payment', date: d, total_cents: p + i + x, principal_cents: p, interest_cents: i, escrow_cents: x, fees_cents: 0 })
      if (m === '2022-12' ) { const n = 1000033; P(C, 'tax-22', 'tax_bill', '2022-11-20', '2022-11-20', [{ type: 'bill', vendor: 'Marsh County Treasurer', invoice_no: 'P-77', date: '2022-11-20', amount_cents: n, category: 'tax', description: 'Property tax' }]); J(C, '2022-11-20', ['Tax', n], ['AP', -n]); fs.push({ type: 'escrow_payment', date: '2022-12-12', payee: 'Marsh County Treasurer', category: 'tax', amount_cents: n }); bal.e1 -= n; J(C, '2022-12-12', ['AP', n], ['Esc1', -n]) }
      P(C, `harrow-${m}`, 'loan_statement', `${m}-01`, e, [...fs, { type: 'loan_balance', date: e, principal_cents: bal.n1, escrow_cents: bal.e1 }], { subject: 'harrow' })
    }
    if (m === '2023-05') {
      const i = Math.round(bal.n1 * 0.045 / 12), p = 410000 - i, x = 120000; bal.n1 -= p; bal.e1 += x
      op.push(['2023-05-02', -(p + i + x), 'ACH HARROW BANK LOAN']); J(C, '2023-05-02', ['Note1', p], ['Interest', i], ['Esc1', x], ['Op', -(p + i + x)])
      const po = bal.n1, pi = 118877, cost = 505050, nw = 65000000, get = nw - po - pi - cost
      const cl = (category: string, side: string, amount_cents: number, description: string) => ({ type: 'closing_line', entry: 'refi', date: '2023-05-16', category, side, amount_cents, description })
      P(C, 'refi', 'closing_statement', '2023-05-16', '2023-05-16', [cl('loan.harrow', 'debit', po, 'Payoff principal'), cl('loan_interest', 'debit', pi, 'Payoff interest'), cl('loan_costs', 'debit', cost, 'Title and lender costs'), cl('loan.ridge', 'credit', nw, 'New loan'), cl('cash', 'debit', get, 'Cash to borrower')])
      J(C, '2023-05-16', ['Note1', po], ['Interest', pi], ['LoanCosts', cost], ['Note2', -nw], ['ClosDep', get]); op.push(['2023-05-18', get, 'WIRE IN PLOVER TITLE SETTLEMENT']); J(C, '2023-05-18', ['Op', get], ['ClosDep', -get])
      const back = bal.e1
      P(C, 'harrow-2023-05', 'loan_statement', '2023-05-01', '2023-05-31', [{ type: 'loan_payment', date: '2023-05-01', total_cents: p + i + x, principal_cents: p, interest_cents: i, escrow_cents: x, fees_cents: 0 }, { type: 'loan_payment', date: '2023-05-16', total_cents: po + pi, principal_cents: po, interest_cents: pi, escrow_cents: 0, fees_cents: 0 }, { type: 'escrow_payment', date: '2023-05-26', payee: 'Tansy Quay LLC', category: 'tax', amount_cents: back }, { type: 'loan_balance', date: '2023-05-31', principal_cents: 0, escrow_cents: 0 }], { subject: 'harrow' })
      op.push(['2023-06-06', back, 'HARROW BANK ESCROW REFUND']); J(C, '2023-06-06', ['Op', back], ['Esc1', -back]); bal.n1 = 0; bal.n2 = nw
    }
    if (m >= '2023-06') {
      const i = Math.round(bal.n2 * 0.06 / 12), p = 400000 - i; bal.n2 -= p; const bd = `${m}-${String(rnd(5, 9)).padStart(2, '0')}`
      const fs: F[] = [{ type: 'loan_payment', date: `${m}-05`, total_cents: 400000, principal_cents: p, interest_cents: i, escrow_cents: 0, fees_cents: 0 }]
      op.push([bd, -400000, 'AUTOPAY RIDGEBACK CREDIT']); J(C, bd, ['Note2', p], ['Interest', i], ['Op', -400000])
      if (m === '2023-08') { // sale of the kiln pays down the new loan
        const down = 15000000, price = 40000000, land = 8000000, bldg = 22000000, gain = price - land - bldg, legal = 220022, get = price - down - legal
        const cl = (category: string, side: string, amount_cents: number, description: string) => ({ type: 'closing_line', entry: 'sale', date: '2023-08-17', category, side, amount_cents, description })
        P(C, 'sale', 'closing_statement', '2023-08-17', '2023-08-17', [cl('loan.ridge', 'debit', down, 'Release payment'), cl('land', 'credit', land, 'Land cost'), cl('building', 'credit', bldg, 'Building cost'), cl('gain', 'credit', gain, 'Gain'), cl('legal', 'debit', legal, 'Legal'), cl('cash', 'debit', get, 'Cash to seller')])
        J(C, '2023-08-17', ['Note2', down], ['Land', -land], ['Bldg', -bldg], ['GainSale', -gain], ['Legal', legal], ['ClosDep', get]); op.push(['2023-08-18', get, 'WIRE IN PLOVER TITLE SETTLEMENT']); J(C, '2023-08-18', ['Op', get], ['ClosDep', -get]); bal.n2 -= down
      }
      P(C, `ridge-${m}`, 'loan_statement', `${m}-01`, e, [...fs, { type: 'loan_balance', date: e, principal_cents: bal.n2 }], { subject: 'ridge' })
    }
    if (/-(12|03|06|09)$/.test(m)) { const n = rnd(10, 40) * 25000; op.push([`${m}-22`, -n, 'ONLINE TRANSFER TO SAV 0042']); res.push([`${m}-22`, n, 'ONLINE TRANSFER FROM CHK 0017']); J(C, `${m}-22`, ['Reserve', n], ['Op', -n])
      const w = rnd(10, 60) * 10000; op.push([`${m}-24`, -w, 'WIRE OUT OWNER DISTRIBUTION']); J(C, `${m}-24`, ['Dist', w], ['Op', -w]); P(C, `dist-${m}`, 'owner_record', `${m}-24`, `${m}-24`, [{ type: 'owner_record', date: `${m}-24`, kind: 'distribution', amount_cents: w, description: 'Distribution to members' }]) }
    const ii = rnd(50, 900); res.push([e, ii, 'INTEREST PAID']); J(C, e, ['Reserve', ii], ['IntInc', -ii])
    if (m.endsWith('-04') || m.endsWith('-10')) { const n = rnd(50000, 150000), d = `${m}-07`; bill(`lg-${m}`, 'Bittern Law Office', 'legal', d, n); J(C, d, ['Legal', n], ['AP', -n]); pay(plus(d, 30), n, 'CHECK 733 BITTERN LAW') }
    if (m === '2023-11') { const n = 1100044; P(C, 'tax-23', 'tax_bill', '2023-11-20', '2023-11-20', [{ type: 'bill', vendor: 'Marsh County Treasurer', invoice_no: 'P-78', date: '2023-11-20', amount_cents: n, category: 'tax', description: 'Property tax' }]); J(C, '2023-11-20', ['Tax', n], ['AP', -n]); pay('2023-12-10', n, 'ACH MARSH COUNTY TREASURER') }
  }
  P(C, 'cpa-22', 'cpa_schedule', '2022-01-01', '2022-12-31', [{ type: 'depreciation', kind: 'depreciation', date: '2022-12-31', amount_cents: 700001, monthly_from: '2022-10', monthly_to: '2022-12' }]); ['2022-10', '2022-11', '2022-12'].forEach((m, i) => { const s = Math.floor(700001 / 3) + (i < 700001 % 3 ? 1 : 0); J(C, eom(m), ['Dep', s], ['AccD', -s]) })
  P(C, 'cpa-23', 'cpa_schedule', '2023-01-01', '2023-12-31', [{ type: 'depreciation', kind: 'depreciation', date: '2023-12-31', amount_cents: 2512345 }, { type: 'cpa_line', entry: 'aje', date: '2023-12-31', account: 'Legal', side: 'debit', amount_cents: 33300, description: 'Reclass' }, { type: 'cpa_line', entry: 'aje', date: '2023-12-31', account: 'Repairs', side: 'credit', amount_cents: 33300, description: 'Reclass' }]); J(C, '2023-12-31', ['Dep', 2512345], ['AccD', -2512345]); J(C, '2023-12-31', ['Legal', 33300], ['Repairs', -33300])
  for (const [k, ls, o] of [['op', op, bal.op], ['res', res, bal.res]] as const) { let b = o as number; for (const m of ms) { const mine = ls.filter((l) => l[0].startsWith(m)).sort((x, y) => (x[0] < y[0] ? -1 : 1)); const s = b; b += mine.reduce((q, l) => q + l[1], 0); P(C, `${k}-${m}`, 'bank_statement', `${m}-01`, eom(m), [{ type: 'bank_balance', when: 'opening', date: `${m}-01`, amount_cents: s }, ...mine.map(([date, amount_cents, description]) => ({ type: 'bank_transaction', date, amount_cents, description })), { type: 'bank_balance', when: 'closing', date: eom(m), amount_cents: b }], { subject: k }) } }
  return { setup, papers, truth: truthOf(setup) }
}
export function rng(seed: number) { let x = seed * 7919 + 13; return (a: number, b: number) => { x = (x * 1103515245 + 12345) % 2147483648; return a + Math.floor(x / 7) % (b - a + 1) } }

/** Cash. umbel: a whole-dollar manager and a cents manager at once, additions, a year report, member payments. sorrel: no manager, statements that end mid-month, a loan known by its schedule and an escrow history, a second loan with mid-month statements. Money moves between them. */
export function duo(rnd: (a: number, b: number) => number, opt: { handles?: boolean; whole?: boolean; prints?: boolean; cycle?: boolean; props?: boolean; plan?: boolean } = {}): World {
  const { papers, J, P, truthOf } = kit(); const ms = range('2023-07', '2024-06'), U = 'umbel', S = 'sorrel'
  const whole = opt.whole !== false
  const setup = SetupSchema.parse({ format: 'rebuild-setup/1', through: '2024-06', companies: [{
    id: U, name: 'Umbel Works LLC', aliases: ['UMBEL WORKS'], basis: 'cash', books_from: '2023-07',
    accounts: CH([['UBank', 'asset'], ['Crake Cash', 'asset'], ['Tern Cash', 'asset'], ['DueFrom', 'asset'], ['DueTo', 'liability'], ['Deps', 'liability'], ['Cap', 'equity'], ['Dist', 'equity'], ['RE', 'equity'], ['Rent', 'income'], ['Late', 'income'], ['Repairs', 'expense'], ['Snow', 'expense'], ['Mgmt', 'expense'], ['Ins', 'expense'], ['Acct', 'expense']]),
    roles: { deposits_held: 'Deps', distributions: 'Dist', contributions: 'Cap', due_from_affiliates: 'DueFrom', due_to_affiliates: 'DueTo', retained_earnings: 'RE' },
    categories: { rent: 'Rent', late: 'Late', repairs: 'Repairs', snow: 'Snow', mgmt: 'Mgmt', insurance: 'Ins', acct: 'Acct' },
    ...(opt.props ? { properties: [{ key: 'a', name: 'A', from: '2023-07' }, { key: 'b', name: 'B', from: '2023-07' }] } : {}),
    bank_accounts: [{ key: 'ub', account: 'UBank', from: '2023-07' }],
    managers: [{ key: 'crake', name: 'Crake Management', account: 'Crake Cash', from: '2023-07', ...(opt.handles ? { handles_all: { document: 'PMA', reason: 'all through manager' } } : {}) }, { key: 'tern', name: 'Tern Leasing Co', account: 'Tern Cash', from: '2023-07', ...(opt.handles ? { handles_all: { document: 'PMA', reason: 'all through manager' } } : {}) }],
  }, {
    id: S, name: 'Sorrel Bend LLC', aliases: ['SORREL BEND'], basis: 'cash', books_from: '2023-07',
    accounts: CH([['SBank', 'asset'], ['EscA', 'asset'], ['EscB', 'asset'], ['DueFrom', 'asset'], ['DueTo', 'liability'], ['Deps', 'liability'], ['LoanA', 'liability'], ['LoanB', 'liability'], ['Cap', 'equity'], ['Dist', 'equity'], ['RE', 'equity'], ['Rent', 'income'], ['Tax', 'expense'], ['Repairs', 'expense'], ['Interest', 'expense'], ['Fees', 'expense']]),
    roles: { deposits_held: 'Deps', distributions: 'Dist', contributions: 'Cap', due_from_affiliates: 'DueFrom', due_to_affiliates: 'DueTo', retained_earnings: 'RE', loan_interest: 'Interest', loan_fees: 'Fees' },
    categories: { rent: 'Rent', tax: 'Tax', repairs: 'Repairs' },
    bank_accounts: [{ key: 'sb', account: 'SBank', from: '2023-07' }],
    loans: [{ key: 'la', lender: 'Avocet Savings', principal_account: 'LoanA', escrow_account: 'EscA', from: '2023-07' }, { key: 'lb', lender: 'Bufflehead Bank', principal_account: 'LoanB', escrow_account: 'EscB', from: '2023-07' }],
  }] })
  const ub: [string, number, string][] = [], sb: [string, number, string][] = []
  const uo: [string, number][] = [['UBank', 1500033], ['Crake Cash', 100000], ['Tern Cash', 50000], ['Deps', -200000]]; uo.push(['Cap', -uo.reduce((s, x) => s + x[1], 0)])
  let la = 30000000, lb = 20000000, ea = 300010, eb = 250020
  const so: [string, number][] = [['SBank', 2500077], ['LoanA', -la], ['LoanB', -lb], ['EscA', ea], ['EscB', eb]]; so.push(['Cap', -so.reduce((s, x) => s + x[1], 0)])
  for (const [c, o] of [[U, uo], [S, so]] as const) { P(c, `${c}-open`, 'opening_balance', '2023-06-30', '2023-06-30', o.map(([account, n]) => ({ type: 'opening_line', date: '2023-06-30', account, side: n > 0 ? 'debit' : 'credit', amount_cents: Math.abs(n) }))); J(c, '2023-06-30', ...o) }
  const R = (n: number) => (whole ? Math.sign(n) * Math.round(Math.abs(n) / 100) * 100 : n)
  const W = whole ? { amounts: 'whole_dollars' } : {}
  const sched: F[] = [], hist: F[] = []; let ch = 100000, th = 50000; const yr: Record<string, Record<string, number>> = {}
  for (const m of ms) {
    const e = eom(m), y = m.slice(0, 4); yr[y] ??= {}
    const span = { period: { from: `${m}-01`, to: e } }
    // Crake: building a, whole dollars, no dates
    const list: [string, number][] = [['rent', 910049 + (m > '2023-12' ? 20000 : 0)], ['repairs', rnd(5000, 90000)], ['mgmt', rnd(30000, 50000)], ...(/-(12|01|02)$/.test(m) ? [['snow', rnd(9000, 60000)] as [string, number]] : [])]
    const AC: Record<string, string> = { rent: 'Rent', repairs: 'Repairs', mgmt: 'Mgmt', snow: 'Snow', late: 'Late' }
    let net = 0; for (const [k, n] of list) { const inc = k === 'rent'; net += inc ? n : -n; J(U, e, inc ? ['Crake Cash', n] : [AC[k], n], inc ? [AC[k], -n] : ['Crake Cash', -n]); yr[y][k] = (yr[y][k] ?? 0) + n }
    const co = ch; const send = Math.floor((ch + net - 100000) / 100) * 100 + rnd(0, 99)
    const late = m === '2023-10' ? 7533 : m === '2024-03' ? 12044 : 0 // on a second report that adds to the first
    if (late) { J(U, e, ['Crake Cash', late], ['Late', -late]); yr[y].late = (yr[y].late ?? 0) + late }
    ch += net + late - send
    const member = m === '2023-09' || m === '2024-02'
    P(U, `crake-${m}`, 'manager_statement', `${m}-01`, e, [{ type: 'manager_balance', when: 'opening', date: `${m}-01`, amount_cents: R(co) }, ...list.map(([k, n]) => ({ type: k === 'rent' ? 'manager_receipt' : 'manager_payment', category: k, amount_cents: R(n), ...span })), { type: 'manager_remittance', amount_cents: R(send), ...span, paid_to: member ? 'member' : 'company_bank' }, { type: 'manager_balance', when: 'closing', date: e, amount_cents: R(ch) }], { subject: 'crake', ...(opt.props ? { properties: ['a'] } : {}), ...W })
    if (late) P(U, `crake-add-${m}`, 'manager_statement', `${m}-01`, e, [{ type: 'manager_receipt', category: 'late', amount_cents: R(late), ...span }], { subject: 'crake', ...(opt.props ? { properties: ['a'] } : {}), adds_to: `crake-${m}`, ...W })
    if (member) { J(U, e, ['Dist', send], ['Crake Cash', -send]) } else { const bd = plus(e, rnd(1, 7)); if (bd <= '2024-06-30') { ub.push([bd, send, 'ACH CRAKE MANAGEMENT']); J(U, bd, ['UBank', send], ['Crake Cash', -send]) } }
    // Tern: building b, cents, dated
    const t = 455577, f = rnd(20000, 30000), g = rnd(10000, 60000); const to = th
    J(U, `${m}-05`, ['Tern Cash', t], ['Rent', -t]); J(U, `${m}-15`, ['Repairs', g], ['Tern Cash', -g]); J(U, `${m}-25`, ['Mgmt', f], ['Tern Cash', -f])
    const ts = to + t - f - g - 50000; th = 50000; const td = plus(`${m}-26`, rnd(0, 7)); if (td <= '2024-06-30') { ub.push([td, ts, 'TERN LEASING CO DEP']); J(U, td, ['UBank', ts], ['Tern Cash', -ts]) }
    P(U, `tern-${m}`, 'manager_statement', `${m}-01`, e, [{ type: 'manager_balance', when: 'opening', date: `${m}-01`, amount_cents: to }, { type: 'manager_receipt', date: `${m}-05`, category: 'rent', amount_cents: t, tenant: 'Junco Rugs' }, { type: 'manager_payment', date: `${m}-15`, category: 'repairs', amount_cents: g, vendor: 'Teasel Repair Co' }, { type: 'manager_payment', date: `${m}-25`, category: 'mgmt', amount_cents: f, vendor: 'Tern Leasing Co' }, { type: 'manager_remittance', date: `${m}-26`, amount_cents: ts }, { type: 'manager_balance', when: 'closing', date: e, amount_cents: th }], { subject: 'tern', ...(opt.props ? { properties: ['b'] } : {}) })
    if (!opt.handles && /-(08|02)$/.test(m)) { const n = rnd(100000, 200000), d = `${m}-04`; P(U, `ac-${m}`, 'invoice', d, d, [{ type: 'bill', vendor: 'Ledgerbird CPA', invoice_no: `L-${m}`, date: d, amount_cents: n, category: 'acct', description: 'Tax return' }]); ub.push([`${m}-19`, -n, 'CHECK 88 LEDGERBIRD CPA']); J(U, `${m}-19`, ['Acct', n], ['UBank', -n]) }
    // sorrel
    for (const [i, tn] of [['Murrelet Boats', 700010], ['Grebe Signs', 520020]].entries()) { const d = `${m}-0${3 + i}`; sb.push([d, tn[1] as number, `DEPOSIT ${String(tn[0]).toUpperCase()}`]); J(S, d, ['SBank', tn[1] as number], ['Rent', -(tn[1] as number)]) }
    { const i = Math.round(la * 0.05 / 12), p = 210000 - i, x = 60000, d = `${m}-01`, bd = `${m}-0${rnd(2, 5)}`; la -= p; ea += x; sb.push([bd, -(210000 + x), 'ACH AVOCET SAVINGS LOAN']); J(S, bd, ['LoanA', p], ['Interest', i], ['EscA', x], ['SBank', -210000 - x]); sched.push({ type: 'scheduled_payment', date: d, total_cents: 210000, principal_cents: p, interest_cents: i, balance_cents: la }); if (!opt.plan) P(S, `la-${m}`, 'loan_statement', `${m}-01`, e, [{ type: 'loan_payment', date: d, total_cents: 210000 + x, principal_cents: p, interest_cents: i, escrow_cents: x, fees_cents: 0 }, { type: 'loan_balance', date: e, principal_cents: la }], { subject: 'la' }); hist.push({ type: 'escrow_deposit', date: `${m}-0${rnd(3, 6)}`, amount_cents: x }); if (m === '2023-12') { ea -= 500500; J(S, '2023-12-12', ['Tax', 500500], ['EscA', -500500]); hist.push({ type: 'escrow_payment', date: '2023-12-12', payee: 'Heath Township', category: 'tax', amount_cents: 500500 }) } hist.push({ type: 'loan_balance', date: e, escrow_cents: ea }) }
    { const i = Math.round(lb * 0.06 / 12), p = 180000 - i, x = 50000, d = `${m}-10`, bd = `${m}-1${rnd(0, 3)}`; sb.push([bd, -(180000 + x), 'BUFFLEHEAD BANK MTG']); J(S, bd, ['LoanB', p], ['Interest', i], ['EscB', x], ['SBank', -180000 - x]); const [a, b] = opt.cycle ? [plus(d, 10 - 30 + 1), `${m}-20`] : [`${m}-01`, e]
      const from = opt.cycle ? (m === '2023-07' ? '2023-07-01' : `${range('2023-06', m).slice(-2)[0]}-21`) : a
      const outs = m === '2023-09' ? 320000 : m === '2024-03' ? 330000 : 0; const od = opt.cycle ? `${range('2023-06', m).slice(-2)[0]}-24` : `${m}-14`; if (outs) J(S, od, ['Tax', outs], ['EscB', -outs])
      lb -= p; eb += x - outs
      P(S, `lb-${m}`, 'loan_statement', from, b, [{ type: 'loan_payment', date: d, total_cents: 180000 + x, principal_cents: p, interest_cents: i, escrow_cents: x, fees_cents: 0 }, ...(outs ? [{ type: 'escrow_payment', date: od, payee: 'Heath Township', category: 'tax', amount_cents: outs }] : []), { type: 'loan_balance', date: b, principal_cents: lb, escrow_cents: eb }], { subject: 'lb' }) }
    if (/-(10|01|05)$/.test(m)) { const n = rnd(10, 40) * 10000; sb.push([`${m}-17`, -n, 'ONLINE TRANSFER TO UMBEL WORKS']); ub.push([`${m}-18`, n, 'ONLINE TRANSFER FROM SORREL BEND']); J(S, `${m}-17`, ['DueFrom', n], ['SBank', -n]); J(U, `${m}-18`, ['UBank', n], ['DueTo', -n]) }
    if (/-(09|12|03)$/.test(m)) { const n = rnd(10, 40) * 10001; for (const [c, k, l, a] of [[U, 'ud', ub, 'UBank'], [S, 'sd', sb, 'SBank']] as const) { l.push([`${m}-23`, -n, 'OWNER DISTRIBUTION']); P(c, `${k}-${m}`, 'owner_record', `${m}-23`, `${m}-23`, [{ type: 'owner_record', date: `${m}-23`, kind: 'distribution', amount_cents: n, description: 'Distribution' }]); J(c, `${m}-23`, ['Dist', n], [a, -n]) } }
  }
  for (const [i, tn] of [['Murrelet Boats', 700010], ['Grebe Signs', 520020]].entries()) P(S, `slease-${i}`, 'lease', '2022-01-01', '2025-12-31', [{ type: 'lease_charge', tenant: tn[0], category: 'rent', from: '2022-01-01', to: '2025-12-31', monthly_cents: tn[1] }])
  if (opt.plan) P(S, 'plan', 'amortization_schedule', '2023-07-01', '2024-06-30', sched, { subject: 'la' })
  for (const y of ['2023', '2024']) P(S, `hist-${y}`, 'loan_statement', y === '2023' ? '2023-07-01' : '2024-01-01', y === '2023' ? '2023-12-31' : '2024-06-30', hist.filter((h) => h.date.startsWith(y)), { subject: 'la' })
  for (const y of ['2023', '2024']) { const s = { from: y === '2023' ? '2023-07-01' : '2024-01-01', to: y === '2023' ? '2023-12-31' : '2024-06-30' }; P(U, `cy-${y}`, 'manager_statement', s.from, s.to, Object.entries(yr[y]).map(([k, n]) => ({ type: ['rent', 'late'].includes(k) ? 'manager_receipt' : 'manager_payment', category: k, amount_cents: R(n), period: s })), { subject: 'crake', use: 'control', ...(opt.props ? { properties: ['a'] } : {}), ...(opt.prints ? { prints: 'profit_and_loss' } : {}), ...W }) }
  for (const [c, k, ls, o] of [[U, 'ub', ub, 1500033], [S, 'sb', sb, 2500077]] as const) { let b: number = o; const cyc = opt.cycle && k === 'sb'; const cuts = cyc ? [...ms.map((m, i) => [i ? `${ms[i - 1]}-16` : '2023-07-01', `${m}-15`]), ['2024-06-16', '2024-06-30']] : ms.map((m) => [`${m}-01`, eom(m)])
    for (const [f, t] of cuts) { const mine = ls.filter((l) => l[0] >= f && l[0] <= t).sort((x, y) => (x[0] < y[0] ? -1 : 1)); const s = b; b += mine.reduce((q, l) => q + l[1], 0); P(c, `${k}-${t}`, 'bank_statement', f, t, [{ type: 'bank_balance', when: 'opening', date: f, amount_cents: s }, ...mine.map(([date, amount_cents, description]) => ({ type: 'bank_transaction', date, amount_cents, description })), { type: 'bank_balance', when: 'closing', date: t, amount_cents: b }], { subject: k }) } }
  return { setup, papers, truth: truthOf(setup) }
}

/** One company, three buildings, one of which passes from one manager to the other. Bills of one amount for two costs, payees told apart by an initial, commissions with part-months, an early end and a renewal signed far ahead, a mortgage the manager pays. */
export function skua(rnd: (a: number, b: number) => number, opt: { accrual?: boolean; plan?: boolean } = {}): World {
  const { papers, J, P, truthOf } = kit(); const C = 'skua', ms = range('2023-01', '2024-06'), acc = !!opt.accrual
  const setup = SetupSchema.parse({ format: 'rebuild-setup/1', through: '2024-06', companies: [{ id: C, name: 'Skua Row LLC', basis: acc ? 'accrual' : 'cash', books_from: '2023-01',
    accounts: CH([['Bank', 'asset'], ['Lark Cash', 'asset'], ['Rook Cash', 'asset'], ['AR', 'asset'], ['Esc', 'asset'], ['DefLC', 'asset'], ['AP', 'liability'], ['Loan', 'liability'], ['Cap', 'equity'], ['RE', 'equity'], ['Rent', 'income'], ['Repairs', 'expense'], ['Grounds', 'expense'], ['Water', 'expense'], ['Mgmt', 'expense'], ['Tax', 'expense'], ['LCexp', 'expense'], ['Interest', 'expense']]),
    roles: { receivable: 'AR', payable: 'AP', contributions: 'Cap', retained_earnings: 'RE', loan_interest: 'Interest' },
    categories: { rent: 'Rent', repairs: 'Repairs', grounds: 'Grounds', water: 'Water', mgmt: 'Mgmt', tax: 'Tax', lc: 'DefLC', debt: 'Loan' },
    leasing_commissions: { categories: ['lc'], asset: 'DefLC', expense: 'LCexp' },
    properties: [{ key: 'p', name: 'P', from: '2023-01' }, { key: 'q', name: 'Q', from: '2023-01' }, { key: 'r', name: 'R', from: '2023-01' }],
    bank_accounts: [{ key: 'bk', account: 'Bank', from: '2023-01' }],
    managers: [{ key: 'lark', name: 'Lark Realty', account: 'Lark Cash', from: '2023-01', properties: [{ key: 'p' }, { key: 'r', to: '2023-09' }] }, { key: 'rook', name: 'Rookery Leasing', account: 'Rook Cash', from: '2023-01', properties: [{ key: 'q' }, { key: 'r', from: '2023-10' }] }],
    loans: [{ key: 'moth', lender: 'Mothwing Bank', principal_account: 'Loan', escrow_account: 'Esc', from: '2023-01' }] }] })
  const bk: [string, number, string][] = []; const hold: Record<string, number> = { lark: 200000, rook: 100000 }; let loan = 40000000, esc = 300000
  const op: [string, number][] = [['Bank', 9000077], ['Lark Cash', 200000], ['Rook Cash', 100000], ['Esc', esc], ['Loan', -loan]]; op.push(['Cap', -op.reduce((s, x) => s + x[1], 0)])
  P(C, 'open', 'opening_balance', '2022-12-31', '2022-12-31', op.map(([account, n]) => ({ type: 'opening_line', date: '2022-12-31', account, side: n > 0 ? 'debit' : 'credit', amount_cents: Math.abs(n) }))); J(C, '2022-12-31', ...op)
  const bill = (id: string, vendor: string, cat: string, acct: string, d: string, n: number, over: object = {}, kind = 'invoice') => { P(C, id, kind, d, d, [{ type: 'bill', vendor, invoice_no: id.toUpperCase(), date: d, amount_cents: n, category: cat, description: 'work', ...over }]); if (acc) J(C, d, [acct, n], ['AP', -n]) }
  const pay = (d: string, src: string, ...xs: [string, number][]) => J(C, d, ...(acc ? [['AP', xs.reduce((s, x) => s + x[1], 0)] as [string, number]] : xs), [src, -xs.reduce((s, x) => s + x[1], 0)])
  const ten: Record<string, [string, number]> = { p: ['Avens Books', 910011], q: ['Burdock Cycles', 700022], r: ['Comfrey Labs', 520033] }
  const sched: F[] = [], hist: F[] = []
  for (const m of ms) {
    const e = eom(m)
    for (const [k, nm, acct, props] of [['lark', 'Lark Realty', 'Lark Cash', m <= '2023-09' ? ['p', 'r'] : ['p']], ['rook', 'Rookery Leasing', 'Rook Cash', m <= '2023-09' ? ['q'] : ['q', 'r']]] as const) {
      const fs: F[] = []; let net = 0; const o = hold[k]
      for (const x of props) { const [t, n] = ten[x]; if (acc) { fs.push({ type: 'manager_charge', date: `${m}-01`, category: 'rent', amount_cents: n, tenant: t, property: x }); J(C, `${m}-01`, ['AR', n], ['Rent', -n]) } fs.push({ type: 'manager_receipt', date: `${m}-05`, category: 'rent', amount_cents: n, tenant: t, property: x }); J(C, `${m}-05`, [acct, n], [acc ? 'AR' : 'Rent', -n]); net += n
        const w = rnd(5000, 20000); fs.push({ type: 'manager_payment', date: `${m}-12`, category: 'water', amount_cents: w, vendor: 'Brook Water Dept', property: x }); J(C, `${m}-12`, ['Water', w], [acct, -w]); net -= w }
      { const n = 48048, id = `fin-${k}-${m}`; const cat = k === 'lark' ? 'repairs' : 'grounds', a = k === 'lark' ? 'Repairs' : 'Grounds'; bill(id, 'Fulmar Services', cat, a, `${m}-06`, n); fs.push({ type: 'manager_payment', date: `${m}-16`, category: cat, amount_cents: n, vendor: 'Fulmar Services', property: props[0], ...(m > '2023-12' ? { invoice_no: id.toUpperCase() } : {}) }); pay(`${m}-16`, acct, [a, n]); net -= n }
      { const n = rnd(30000, 40000); fs.push({ type: 'manager_payment', date: `${m}-26`, category: 'mgmt', amount_cents: n, vendor: nm, property: props[0] }); J(C, `${m}-26`, ['Mgmt', n], [acct, -n]); net -= n }
      if (k === 'lark') { const i = Math.round(loan * 0.05 / 12), p = 260000 - i, x = 40000; loan -= p; esc += x; const d = `${m}-10`; fs.push({ type: 'manager_payment', date: d, category: 'debt', amount_cents: 260000 + x, vendor: 'Mothwing Bank', property: 'p' }); net -= 260000 + x; J(C, d, ['Loan', p], ['Interest', i], ['Esc', x], [acct, -260000 - x])
        const outs = m === '2023-11' ? 410041 : 0; if (outs) { esc -= outs; J(C, '2023-11-20', ['Tax', outs], ['Esc', -outs]) }
        const ep: F[] = outs ? [{ type: 'escrow_payment', date: '2023-11-20', payee: 'Heath Township', category: 'tax', amount_cents: outs }] : []
        if (opt.plan) { sched.push({ type: 'scheduled_payment', date: d, total_cents: 260000, principal_cents: p, interest_cents: i, balance_cents: loan }); hist.push({ type: 'escrow_deposit', date: `${m}-11`, amount_cents: x }, ...ep, { type: 'loan_balance', date: e, escrow_cents: esc }) }
        else P(C, `moth-${m}`, 'loan_statement', `${m}-01`, e, [{ type: 'loan_payment', date: d, total_cents: 260000 + x, principal_cents: p, interest_cents: i, escrow_cents: x, fees_cents: 0 }, ...ep, { type: 'loan_balance', date: e, principal_cents: loan, escrow_cents: esc }], { subject: 'moth' }) }
      const keep = k === 'lark' ? 200000 : 100000, send = o + net - keep, bd = plus(`${m}-27`, rnd(1, 7)); hold[k] = keep
      fs.push({ type: 'manager_remittance', date: `${m}-27`, amount_cents: send, paid_to: 'company_bank' }); if (bd <= '2024-06-30') { bk.push([bd, send, `ACH ${nm.toUpperCase()}`]); J(C, bd, ['Bank', send], [acct, -send]) }
      P(C, `${k}-${m}`, 'manager_statement', `${m}-01`, e, [{ type: 'manager_balance', when: 'opening', date: `${m}-01`, amount_cents: o }, ...fs, { type: 'manager_balance', when: 'closing', date: e, amount_cents: keep }], { subject: k, properties: [...props] })
    }
    // the company's own bank: one vendor, two costs of one amount
    const n = 50025, i = ms.indexOf(m); bill(`fa-${m}`, 'Finch Trades', 'repairs', 'Repairs', `${m}-03`, n); bill(`fb-${m}`, 'Finch Trades', 'grounds', 'Grounds', `${m}-04`, n)
    if (i % 3 === 2) { bk.push([`${m}-18`, -2 * n, 'CHECK 91 FINCH TRADES']); pay(`${m}-18`, 'Bank', ['Repairs', n], ['Grounds', n]) } else if (i % 3 === 1) for (const [z, a] of [['fb', 'Grounds'], ['fa', 'Repairs']] as const) { const d = `${m}-${z === 'fb' ? 19 : 24}`; bk.push([d, -n, `ACH FINCH TRADES INV ${z.toUpperCase()}-${m}`]); pay(d, 'Bank', [a, n]) } else for (const [d, a] of [[`${m}-20`, 'Repairs'], [`${m}-22`, 'Grounds']] as const) { bk.push([d, -n, 'CHECK 92 FINCH TRADES']); pay(d, 'Bank', [a, n]) }
    for (const [v, cat, a, z] of [['R Moss Paving', 'repairs', 'Repairs', 'rm'], ['T Moss Paving', 'grounds', 'Grounds', 'tm']] as const) if (i % 2 === (z === 'rm' ? 0 : 1) || i % 5 === 0) { const g = 77077; bill(`${z}-${m}`, v, cat, a, `${m}-08`, g); const d = plus(`${m}-08`, 20 + rnd(0, 6)); if (d <= '2024-06-30') { bk.push([d, -g, `CHECK 44 ${v.toUpperCase()}`]); pay(d, 'Bank', [a, g]) } }
  }
  const comm = (id: string, t: string, bd: string, pd: string, n: number, months: string[], end?: string) => { bill(id, 'Tallow Brokerage', 'lc', 'DefLC', bd, n, { tenant: t }); bk.push([pd, -n, 'CHECK 95 TALLOW BROKERAGE']); pay(pd, 'Bank', ['DefLC', n]); const on = acc ? bd : pd
    months.forEach((m, i) => { const s = Math.floor(n / months.length) + (i < n % months.length ? 1 : 0); const d = end && m >= end.slice(0, 7) ? (end > on ? end : on) : [eom(m), eom(on.slice(0, 7))].sort()[1]; J(C, d, ['LCexp', s], ['DefLC', -s]) }) }
  P(C, 'l-a', 'lease', '2023-03-15', '2026-04-30', [{ type: 'lease_term', tenant: 'Avens Books', from: '2023-03-15', to: '2026-04-30' }]); comm('ca', 'Avens Books', '2023-02-20', '2023-03-02', 360037, range('2023-03', '2026-04'))
  P(C, 'l-b', 'lease', '2023-02-01', '2026-01-31', [{ type: 'lease_term', tenant: 'Burdock Cycles', from: '2023-02-01', to: '2026-01-31' }]); P(C, 'l-b-end', 'lease', '2024-02-20', '2024-02-20', [{ type: 'lease_end', tenant: 'Burdock Cycles', date: '2024-02-20' }]); comm('cb', 'Burdock Cycles', '2023-02-10', '2023-02-27', 250019, range('2023-02', '2026-01'), '2024-02-20')
  P(C, 'l-c', 'lease', '2022-01-01', '2024-03-31', [{ type: 'lease_term', tenant: 'Comfrey Labs', from: '2022-01-01', to: '2024-03-31' }]); P(C, 'l-c2', 'lease', '2023-05-10', '2023-05-10', [{ type: 'lease_term', tenant: 'Comfrey Labs', from: '2024-04-01', to: '2027-03-31' }]); comm('cc', 'Comfrey Labs', '2023-05-12', '2023-05-25', 190009, range('2024-04', '2027-03'))
  if (opt.plan) { P(C, 'plan', 'amortization_schedule', '2023-01-01', '2024-06-30', sched, { subject: 'moth' }); for (const y of ['2023', '2024']) P(C, `hist-${y}`, 'loan_statement', `${y}-01-01`, y === '2023' ? '2023-12-31' : '2024-06-30', hist.filter((h) => h.date.startsWith(y)), { subject: 'moth' }) }
  let b = 9000077; for (const m of ms) { const mine = bk.filter((l) => l[0].startsWith(m)).sort((x, y) => (x[0] < y[0] ? -1 : 1)); const s = b; b += mine.reduce((q, l) => q + l[1], 0); P(C, `bk-${m}`, 'bank_statement', `${m}-01`, eom(m), [{ type: 'bank_balance', when: 'opening', date: `${m}-01`, amount_cents: s }, ...mine.map(([date, amount_cents, description]) => ({ type: 'bank_transaction', date, amount_cents, description })), { type: 'bank_balance', when: 'closing', date: eom(m), amount_cents: b }], { subject: 'bk' }) }
  return { setup, papers, truth: truthOf(setup) }
}

/** Every simple thing that can go wrong with one paper: gone, unreadable, filed twice, a line skipped, read twice or misread. */
export function damages(p: Paper): { name: string; as: Paper[] }[] {
  const redo = (q: Paper) => ({ ...q, facts: q.facts.map((f) => ({ ...f, source: { ...f.source, quote: quoteOf(f as never, q.amounts === 'whole_dollars') } })) }) as Paper
  const source_uri = 'https://copy.example.test/1'
  const out: { name: string; as: Paper[] }[] = [{ name: `${p.id} gone`, as: [] }, { name: `${p.id} unreadable`, as: [{ ...p, status: 'unreadable', facts: [], note: 'the scan is black' }] },
    { name: `${p.id} twice`, as: [p, { ...p, id: `${p.id}-x`, sha256: undefined, source_uri, facts: p.facts.map((f) => ({ ...f, source: { ...f.source, sha256: undefined, source_uri } })) } as Paper] }]
  p.facts.forEach((fact, i) => {
    const f = fact as unknown as F
    const name = `${p.id}:${f.id} ${f.type}`
    const put = (g: F) => [redo({ ...p, facts: p.facts.map((x, k) => (k === i ? g : x)) } as Paper)]
    const by = 90_000
    if (p.facts.length > 1) out.push({ name: `${name} skipped`, as: [{ ...p, facts: p.facts.filter((_, k) => k !== i) }] })
    if (!('when' in f)) out.push({ name: `${name} read twice`, as: [{ ...p, facts: [...p.facts, { ...fact, id: 'again' }] }] })
    if (f.type === 'loan_payment') { if (f.interest_cents > by) out.push({ name: `${name} split misread`, as: put({ ...f, principal_cents: f.principal_cents + by, interest_cents: f.interest_cents - by }) }) } else for (const k of ['principal_cents', 'escrow_cents', 'amount_cents', 'monthly_cents']) if (typeof f[k] === 'number') out.push({ name: `${name} ${k} misread`, as: put({ ...f, [k]: f[k] + (Math.sign(f[k]) || 1) * by }) })
  })
  return out
}
