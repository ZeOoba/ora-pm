// Three invented companies, February 2021 to August 2022, with papers written by hand the way real
// ones look, and the right books worked out separately by hand. Written by the reviewer from
// docs/rebuild.md without reading scripts/rebuild/generator.ts. `je` is the answer; `paper` is what
// the engine gets. Nothing here is derived from the engine.
import type { CompanyInput, Paper } from '../../server/lib/rebuild'

type F = Record<string, unknown> & { type: string }
const usd = (c: number) => (Math.abs(c) / 100).toLocaleString('en-US', { minimumFractionDigits: 2 })
const sha = (s: string) => { let h = 7; for (const ch of s) h = (h * 31 + ch.charCodeAt(0)) % 4294967291; return h.toString(16).padStart(8, '0').repeat(8) }
const day = (d: string, n: number) => new Date(Date.parse(`${d}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10)
const eom = (m: string) => new Date(Date.UTC(Number(m.slice(0, 4)), Number(m.slice(5)), 0)).toISOString().slice(0, 10)
const $ = (dollars: number) => Math.round(dollars * 100)

export const THROUGH = '2022-08'
export type HandEntry = { company: string; date: string; lines: Record<string, number> }

export function handWorld(): { companies: CompanyInput[]; papers: Paper[]; truth: HandEntry[] } {
  const papers: Paper[] = []
  const truth: HandEntry[] = []
  const je = (company: string, date: string, lines: Record<string, number>) => {
    const off = Object.values(lines).reduce((s, n) => s + n, 0)
    if (off) throw new Error(`the hand answer for ${company} ${date} is off by ${off}`)
    truth.push({ company, date, lines })
  }
  const paper = (company: string, kind: string, id: string, from: string, to: string, facts: F[], subject?: string) => {
    const s = sha(id)
    papers.push({
      format: 'rebuild-facts/1', id, kind, company, ...(subject ? { subject } : {}), document: `${id}.pdf`, sha256: s, period_start: from, period_end: to, status: 'readable',
      facts: facts.map((f, i) => ({ id: `f${i + 1}`, ...f, source: { document: `${id}.pdf`, sha256: s, page: 1, quote: `${f.type} ${Object.entries(f).filter(([k]) => k.endsWith('_cents')).map(([, v]) => `$${usd(v as number)}`).join('  ')}` } })),
    } as unknown as Paper)
  }
  /** Bank statements for one account: every calendar month from the lines, with printed balances. */
  const bank = (company: string, key: string, from: string, to: string, open: number, lines: [string, number, string][]) => {
    let bal = open
    for (let m = from; m <= to; m = day(eom(m), 1).slice(0, 7)) {
      const mine = lines.filter((l) => l[0].startsWith(m)).sort((a, b) => (a[0] < b[0] ? -1 : 1))
      const facts: F[] = [{ type: 'bank_balance', when: 'opening', date: day(`${m}-01`, -1), amount_cents: bal }]
      for (const [date, amount_cents, description] of mine) { facts.push({ type: 'bank_transaction', date, amount_cents, description }); bal += amount_cents }
      facts.push({ type: 'bank_balance', when: 'closing', date: eom(m), amount_cents: bal })
      paper(company, 'bank_statement', `${key}-${m}`, `${m}-01`, eom(m), facts, key)
    }
  }
  const months = (from: string, to: string) => { const out: string[] = []; for (let m = from; m <= to; m = day(eom(m), 1).slice(0, 7)) out.push(m); return out }

  // ── Juniper Bay LLC: accrual. Buys a building, two managers, statements that cross month ends ──
  const J = 'juniper'
  const jb: [string, number, string][] = []
  jb.push(['2021-02-08', $(400000), 'WIRE IN R HALLORAN CAPITAL'])
  paper(J, 'owner_record', 'j-contrib', '2021-02-08', '2021-02-08', [{ type: 'owner_record', date: '2021-02-08', kind: 'contribution', amount_cents: $(400000), description: 'R Halloran member contribution' }])
  je(J, '2021-02-08', { 'JB Checking': $(400000), 'Member Contributions': -$(400000) })
  jb.push(['2021-02-10', -$(25000), 'OUTGOING WIRE LAKESIDE TITLE EARNEST MONEY'])
  je(J, '2021-02-10', { 'Deposits on Purchase': $(25000), 'JB Checking': -$(25000) })
  jb.push(['2021-03-17', -$(330521.92), 'OUTGOING WIRE LAKESIDE TITLE AGENCY'])
  je(J, '2021-03-17', { 'Deposits on Purchase': $(330521.92), 'JB Checking': -$(330521.92) })
  // The title company sends back an overpaid recording charge almost three weeks later.
  jb.push(['2021-04-06', $(84.3), 'LAKESIDE TITLE AGENCY REFUND'])
  je(J, '2021-04-06', { 'JB Checking': $(84.3), 'Deposits on Purchase': -$(84.3) })
  const cl = (category: string, side: 'debit' | 'credit', n: number, description: string): F => ({ type: 'closing_line', entry: 'close', date: '2021-03-18', category, side, amount_cents: $(n), description })
  paper(J, 'closing_statement', 'j-closing', '2021-03-18', '2021-03-18', [
    cl('building', 'debit', 800000, 'Purchase price, building'), cl('land', 'debit', 200000, 'Purchase price, land'), cl('building', 'debit', 8200, 'Title and recording'),
    cl('loan_costs', 'debit', 7150, 'Origination fee'), cl('escrow.cedar', 'debit', 9400, 'Initial escrow deposit'), cl('loan_interest', 'debit', 1263.89, 'Interest 3/18 to 3/31'),
    cl('loan.cedar', 'credit', 650000, 'Cedar Bank loan'), cl('accrued_tax', 'credit', 4120.55, 'County taxes 1/1 to 3/17, seller share'), cl('security_deposit', 'credit', 12500, 'Tenant deposits credited'),
    cl('rent', 'credit', 3871.42, 'March rent 3/18 to 3/31'), cl('cash', 'credit', 25000, 'Earnest money'), cl('cash', 'credit', 330521.92, 'Cash from buyer'),
    cl('building', 'credit', 84.3, 'Recording overage'), cl('cash', 'debit', 84.3, 'Refund to buyer')])
  je(J, '2021-03-18', { Building: $(808200) - $(84.3), Land: $(200000), 'Loan Costs': $(7150), 'Cedar Escrow': $(9400), 'Mortgage Interest': $(1263.89), 'Cedar Loan': -$(650000), 'Accrued Taxes': -$(4120.55), 'Tenant Deposits': -$(12500), 'Rental Income': -$(3871.42), 'Deposits on Purchase': -$(355521.92) + $(84.3) })
  // Insurance for a policy year that starts mid-month.
  paper(J, 'insurance_bill', 'j-ins', '2021-03-18', '2021-03-18', [{ type: 'bill', vendor: 'Harborlight Mutual', invoice_no: 'HM-5521', date: '2021-03-18', amount_cents: $(6100), category: 'insurance', description: 'Property policy', service_from: '2021-03-18', service_to: '2022-03-17' }])
  je(J, '2021-03-18', { 'Prepaid Expenses': $(6100), 'Accounts Payable': -$(6100) })
  jb.push(['2021-03-29', -$(6100), 'CHECK 1001 HARBORLIGHT MUTUAL INS'])
  je(J, '2021-03-29', { 'Accounts Payable': $(6100), 'JB Checking': -$(6100) })
  // 6,100.00 over 12 months: 508.33 with the four odd cents in the first months.
  months('2021-03', '2022-02').forEach((m, i) => { const c = 50833 + (i < 4 ? 1 : 0); je(J, eom(m), { Insurance: c, 'Prepaid Expenses': -c }) })

  // Loan: a stub payment for the last days of April, then level payments. The lender posts on the 1st; the bank a day or two later.
  let owed = $(650000), escrow = $(9400)
  const loan: { date: string; p: number; i: number; e: number; bank: string; month: string }[] = [{ month: '2021-04', date: '2021-04-15', p: 0, i: $(1263.89), e: 0, bank: '2021-04-15' }]
  months('2021-05', THROUGH).forEach((m, k) => loan.push({ month: m, date: `${m}-01`, p: $(1391.67) + k * $(5.8), i: $(2708.33) - k * $(5.8), e: $(1100), bank: day(`${m}-01`, k % 3) }))
  for (const x of loan) {
    owed -= x.p; escrow += x.e
    const facts: F[] = [{ type: 'loan_payment', date: x.date, total_cents: x.p + x.i + x.e, principal_cents: x.p, interest_cents: x.i, escrow_cents: x.e, fees_cents: 0 }]
    if (x.month === '2021-11') { escrow -= $(8240.1); facts.push({ type: 'escrow_payment', date: '2021-11-12', payee: 'Marlow County Treasurer', category: 'property_tax', amount_cents: $(8240.1) }) }
    facts.push({ type: 'loan_balance', date: `${x.month}-16`, principal_cents: owed, escrow_cents: escrow })
    paper(J, 'loan_statement', `cedar-${x.month}`, `${x.month}-01`, eom(x.month), facts, 'cedar')
    jb.push([x.bank, -(x.p + x.i + x.e), 'ACH CEDAR BANK LOAN PMT 88123'])
    je(J, x.bank, { ...(x.p ? { 'Cedar Loan': x.p } : {}), 'Mortgage Interest': x.i, ...(x.e ? { 'Cedar Escrow': x.e } : {}), 'JB Checking': -(x.p + x.i + x.e) })
  }
  // The tax bill lands in October; the lender pays it from escrow in November.
  paper(J, 'tax_bill', 'j-tax', '2021-10-14', '2021-10-14', [{ type: 'bill', vendor: 'Marlow County Treasurer', date: '2021-10-14', amount_cents: $(8240.1), category: 'property_tax', description: '2021 taxes' }])
  je(J, '2021-10-14', { 'Property Taxes': $(8240.1), 'Accounts Payable': -$(8240.1) })
  je(J, '2021-11-12', { 'Accounts Payable': $(8240.1), 'Cedar Escrow': -$(8240.1) })

  // Managers. Alder's statements run from the 26th to the 25th and Alder keeps its fee; Birch's follow the calendar.
  const mgr = (key: string, account: string, from: string, to: string, open: number, rows: F[]) => {
    let bal = open
    const facts: F[] = [{ type: 'manager_balance', when: 'opening', date: day(from, -1), amount_cents: open }]
    for (const r of rows) {
      const n = r.amount_cents as number
      const d = r.date as string
      facts.push(r)
      if (r.type === 'manager_charge') je(J, d, { 'Rent Receivable': n, [r.category === 'cam' ? 'CAM Income' : 'Rental Income']: -n })
      if (r.type === 'manager_receipt') { bal += n; je(J, d, { [account]: n, [r.category === 'security_deposit' ? 'Tenant Deposits' : 'Rent Receivable']: -n }) }
      if (r.type === 'manager_payment') { bal -= n; je(J, d, { [{ mgmt_fee: 'Management Fees', repairs: 'Repairs', utilities: 'Utilities', security_deposit: 'Tenant Deposits' }[r.category as string]!]: n, [account]: -n }) }
      if (r.type === 'manager_remittance') bal -= n
    }
    facts.push({ type: 'manager_balance', when: 'closing', date: to, amount_cents: bal })
    paper(J, 'manager_statement', `${key}-${to}`, from, to, facts, key)
    return bal
  }
  const charge = (date: string, tenant: string, n: number, category = 'rent'): F => ({ type: 'manager_charge', date, tenant, category, amount_cents: $(n) })
  const got = (date: string, tenant: string, n: number, category = 'rent'): F => ({ type: 'manager_receipt', date, tenant, category, amount_cents: $(n) })
  const paid = (date: string, vendor: string, n: number, category: string): F => ({ type: 'manager_payment', date, vendor, category, amount_cents: $(n) })
  const remit = (date: string, n: number): F => ({ type: 'manager_remittance', date, amount_cents: $(n) })
  const alder = (date: string, n: number) => { jb.push([date, $(n), 'ALDER PROPERTY MGMT ACH CREDIT']); je(J, date, { 'JB Checking': $(n), 'Held by Alder': -$(n) }) }
  let held = mgr('alder', 'Held by Alder', '2021-03-18', '2021-04-25', 0, [
    charge('2021-04-01', 'Quill Print Shop', 5200), charge('2021-04-01', 'Tamarack Tile', 3300), charge('2021-04-01', 'Tamarack Tile', 410, 'cam'),
    got('2021-04-02', 'Quill Print Shop', 5200), got('2021-04-07', 'Tamarack Tile', 3710), paid('2021-04-19', 'Fenwick Plumbing', 385.2, 'repairs'),
    paid('2021-04-25', 'Alder Property Mgmt', 445.5, 'mgmt_fee'), remit('2021-04-23', 7000)])
  alder('2021-04-27', 7000)
  held = mgr('alder', 'Held by Alder', '2021-04-26', '2021-05-25', held, [
    charge('2021-05-01', 'Quill Print Shop', 5200), charge('2021-05-01', 'Tamarack Tile', 3300), charge('2021-05-01', 'Tamarack Tile', 410, 'cam'),
    // Quill's check bounces and is made good five days later.
    got('2021-05-03', 'Quill Print Shop', 5200), got('2021-05-10', 'Quill Print Shop', -5200), got('2021-05-15', 'Quill Print Shop', 5200), got('2021-05-06', 'Tamarack Tile', 3710),
    paid('2021-05-20', 'City Water Dept', 212.37, 'utilities'), paid('2021-05-25', 'Alder Property Mgmt', 445.5, 'mgmt_fee'), remit('2021-05-21', 8100)])
  alder('2021-05-24', 8100)
  // One remittance leaves on the last days of June and reaches the bank in July.
  held = mgr('alder', 'Held by Alder', '2021-05-26', '2021-06-25', held, [
    charge('2021-06-01', 'Quill Print Shop', 5200), charge('2021-06-01', 'Tamarack Tile', 3300), charge('2021-06-01', 'Tamarack Tile', 410, 'cam'),
    got('2021-06-02', 'Quill Print Shop', 5200), got('2021-06-24', 'Tamarack Tile', 3300), paid('2021-06-25', 'Alder Property Mgmt', 425, 'mgmt_fee')])
  held = mgr('alder', 'Held by Alder', '2021-06-26', '2021-07-25', held, [
    remit('2021-06-30', 8150.55), charge('2021-07-01', 'Quill Print Shop', 5200), charge('2021-07-01', 'Tamarack Tile', 3300), charge('2021-07-01', 'Tamarack Tile', 410, 'cam'),
    got('2021-07-02', 'Quill Print Shop', 5200), got('2021-07-09', 'Tamarack Tile', 4120),
    // Paid twice by mistake, then the vendor sent one back.
    paid('2021-07-12', 'Fenwick Plumbing', 640, 'repairs'), paid('2021-07-13', 'Fenwick Plumbing', 640, 'repairs'), paid('2021-07-22', 'Fenwick Plumbing', -640, 'repairs'),
    paid('2021-07-25', 'Alder Property Mgmt', 466, 'mgmt_fee'), remit('2021-07-23', 8300)])
  alder('2021-07-02', 8150.55)
  alder('2021-07-27', 8300)
  held = mgr('alder', 'Held by Alder', '2021-07-26', '2021-08-25', held, [
    charge('2021-08-01', 'Quill Print Shop', 5200), charge('2021-08-01', 'Tamarack Tile', 3300), charge('2021-08-01', 'Tamarack Tile', 410, 'cam'),
    got('2021-08-03', 'Quill Print Shop', 5200), got('2021-08-05', 'Tamarack Tile', 3710), got('2021-08-20', 'Osprey Cabinets', 2900, 'security_deposit'),
    paid('2021-08-25', 'Alder Property Mgmt', 445.5, 'mgmt_fee'), remit('2021-08-24', 8000)])
  alder('2021-08-26', 8000)
  // Alder's last statement: September rents, then what is left goes straight to the new manager.
  held = mgr('alder', 'Held by Alder', '2021-08-26', '2021-10-05', held, [
    charge('2021-09-01', 'Quill Print Shop', 5200), charge('2021-09-01', 'Tamarack Tile', 3300), charge('2021-09-01', 'Tamarack Tile', 410, 'cam'),
    got('2021-09-02', 'Quill Print Shop', 5200), got('2021-09-08', 'Tamarack Tile', 3710), paid('2021-09-30', 'Alder Property Mgmt', 445.5, 'mgmt_fee'), remit('2021-09-24', 5000)])
  alder('2021-09-27', 5000)
  const handover = held
  { // The transfer is on Alder's last statement and on Birch's first; it never touches the bank.
    const last = papers[papers.length - 1]
    const closing = last.facts.pop()!
    last.facts.push({ id: 'move', type: 'manager_remittance', date: '2021-10-05', amount_cents: handover, source: { ...closing.source, quote: `Transfer to Birch Realty Mgmt $${usd(handover)}` } } as Paper['facts'][number])
    last.facts.push({ ...closing, amount_cents: 0, source: { ...closing.source, quote: 'Ending balance $0.00' } } as Paper['facts'][number])
    je(J, '2021-10-05', { 'Held by Birch': handover, 'Held by Alder': -handover })
  }
  const birch = (date: string, n: number) => { jb.push([date, $(n), 'BIRCH REALTY MGMT OWNER DIST']); je(J, date, { 'JB Checking': $(n), 'Held by Birch': -$(n) }) }
  held = 0
  months('2021-10', THROUGH).forEach((m, k) => {
    const cam = k < 6 ? 410 : 455
    held = mgr('birch', 'Held by Birch', `${m}-01`, eom(m), held, [
      ...(k === 0 ? [remit('2021-10-05', -handover / 100)] : []),
      charge(`${m}-01`, 'Quill Print Shop', 5200), charge(`${m}-01`, 'Tamarack Tile', 3300), charge(`${m}-01`, 'Tamarack Tile', cam, 'cam'), charge(`${m}-01`, 'Osprey Cabinets', 2900),
      got(`${m}-04`, 'Quill Print Shop', 5200), got(`${m}-06`, 'Tamarack Tile', 3300 + cam), ...(k === 3 ? [] : [got(`${m}-11`, 'Osprey Cabinets', k === 4 ? 5800 : 2900)]),
      paid(`${m}-15`, 'City Water Dept', 180 + k * 3.17, 'utilities'), ...(k % 4 === 1 ? [paid(`${m}-18`, 'Fenwick Plumbing', 1210.45 + k, 'repairs')] : []),
      paid(`${m}-28`, 'Birch Realty Mgmt', 590.5, 'mgmt_fee'), remit(`${m}-${k % 2 ? '13' : '28'}`, 9000 + k)])
    birch(k % 2 ? `${m}-15` : day(eom(m), 1), 9000 + k)
  })
  // The last one leaves August 28 and is still on its way: not in the answer either.
  jb.splice(jb.findIndex((l) => l[0] > '2022-08-31'), 1)
  truth.splice(truth.findIndex((e) => e.date > '2022-08-31'), 1)
  // The CPA's 2021 entries, delivered the next spring.
  paper(J, 'cpa_schedule', 'j-cpa-2021', '2021-01-01', '2021-12-31', [
    { type: 'depreciation', kind: 'depreciation', date: '2021-12-31', amount_cents: $(16410.77) }, { type: 'depreciation', kind: 'amortization', date: '2021-12-31', amount_cents: $(536.25) },
    { type: 'cpa_line', entry: 'AJE1', date: '2021-12-31', account: 'Building', side: 'debit', amount_cents: $(1211.45), description: 'Capitalize new water service' },
    { type: 'cpa_line', entry: 'AJE1', date: '2021-12-31', account: 'Repairs', side: 'credit', amount_cents: $(1211.45), description: 'Capitalize new water service' },
    { type: 'cpa_line', entry: 'AJE2', date: '2021-12-31', account: 'Accrued Taxes', side: 'debit', amount_cents: $(4120.55), description: 'Seller share of taxes' },
    { type: 'cpa_line', entry: 'AJE2', date: '2021-12-31', account: 'Property Taxes', side: 'credit', amount_cents: $(4120.55), description: 'Seller share of taxes' }])
  je(J, '2021-12-31', { 'Depreciation Expense': $(16410.77), 'Accumulated Depreciation': -$(16410.77) })
  je(J, '2021-12-31', { 'Amortization Expense': $(536.25), 'Accumulated Amortization': -$(536.25) })
  je(J, '2021-12-31', { Building: $(1211.45), Repairs: -$(1211.45) })
  je(J, '2021-12-31', { 'Accrued Taxes': $(4120.55), 'Property Taxes': -$(4120.55) })
  // Money lent to Kestrel and paid back.
  jb.push(['2021-12-08', -$(15000), 'ONLINE TRANSFER TO KESTREL ROW LLC'], ['2022-04-19', $(15000), 'TRANSFER FROM KESTREL ROW LLC'])
  je(J, '2021-12-08', { 'Due from Affiliates': $(15000), 'JB Checking': -$(15000) })
  je(J, '2022-04-19', { 'JB Checking': $(15000), 'Due to Affiliates': -$(15000) })
  bank(J, 'jb-op', '2021-02', THROUGH, 0, jb)

  // ── Kestrel Row LLC: cash basis, no manager. Refinances, changes banks, a returned payment ─────
  const K = 'kestrel'
  const old: [string, number, string][] = []
  const now: [string, number, string][] = []
  const open = (account: string, side: 'debit' | 'credit', n: number): F => ({ type: 'opening_line', date: '2021-01-31', account, side, amount_cents: $(n) })
  paper(K, 'opening_balance', 'k-open', '2021-01-31', '2021-01-31', [open('First Prairie Checking', 'debit', 21400.18), open('Building', 'debit', 560000), open('Accumulated Depreciation', 'credit', 61000), open('Old Mill Loan', 'credit', 310000), open('Tenant Deposits', 'credit', 6400), open('Member Contributions', 'credit', 180000), open('Retained Earnings', 'credit', 22950.18), open('Rental Income', 'credit', 6400), open('Repairs', 'debit', 5350)])
  je(K, '2021-01-31', { 'First Prairie Checking': $(21400.18), Building: $(560000), 'Accumulated Depreciation': -$(61000), 'Old Mill Loan': -$(310000), 'Tenant Deposits': -$(6400), 'Member Contributions': -$(180000), 'Retained Earnings': -$(22950.18), 'Rental Income': -$(6400), Repairs: $(5350) })
  paper(K, 'lease', 'k-lease-ash', '2021-01-01', '2023-12-31', [{ type: 'lease_charge', tenant: 'Ashgrove Cycles LLC', category: 'rent', from: '2021-01-01', to: '2021-12-31', monthly_cents: $(4100) }, { type: 'lease_charge', tenant: 'Ashgrove Cycles LLC', category: 'rent', from: '2022-01-01', to: '2023-12-31', monthly_cents: $(4223) }, { type: 'lease_charge', tenant: 'Ashgrove Cycles LLC', category: 'cam', from: '2021-01-01', to: '2023-12-31', monthly_cents: $(375) }])
  paper(K, 'lease', 'k-lease-dune', '2021-01-01', '2022-12-31', [{ type: 'lease_charge', tenant: 'Dunmore Supply', category: 'rent', from: '2021-01-01', to: '2022-12-31', monthly_cents: $(2300) }])
  const bankOf = (d: string) => (d < '2021-11-15' ? { list: old, account: 'First Prairie Checking' } : { list: now, account: 'Granite Checking' })
  const cash = (d: string, n: number, text: string, lines: Record<string, number>) => { const b = bankOf(d); b.list.push([d, $(n), text]); je(K, d, { [b.account]: $(n), ...lines }) }
  for (const m of months('2021-02', THROUGH)) {
    const rent = m < '2022-01' ? 4100 : 4223
    cash(`${m}-03`, rent + 375, 'ACH ASHGROVE CYCLES RENT', { 'Rental Income': -$(rent), 'CAM Income': -$(375) })
    if (m === '2021-06') { // returned, charged back, and sent again
      cash('2021-06-08', -(rent + 375), 'RETURNED ITEM ASHGROVE CYCLES NSF', { 'Rental Income': $(rent), 'CAM Income': $(375) })
      cash('2021-06-16', rent + 375, 'ACH ASHGROVE CYCLES RENT', { 'Rental Income': -$(rent), 'CAM Income': -$(375) })
    }
    if (m !== '2022-05') cash(`${m}-05`, 2300, 'DUNMORE SUPPLY BILLPAY', { 'Rental Income': -$(2300) })
  }
  const bill = (id: string, vendor: string, no: string, date: string, n: number, category: string, account: string, payDate: string, text: string) => {
    paper(K, category === 'property_tax' ? 'tax_bill' : 'invoice', id, date, date, [{ type: 'bill', vendor, invoice_no: no, date, amount_cents: $(n), category, description: 'as billed' }])
    cash(payDate, -n, text, { [account]: $(n) })
  }
  months('2021-02', THROUGH).forEach((m, i) => bill(`k-land-${m}`, 'Greenrow Lawn Care', `${3100 + i}`, `${m}-10`, 240, 'repairs', 'Repairs', `${m}-24`, `CHECK ${2040 + i}`))
  bill('k-tax-21', 'Marlow County Treasurer', '21-0077', '2021-11-02', 5120.4, 'property_tax', 'Property Taxes', '2021-12-06', 'ACH MARLOW COUNTY TREAS TAX')
  bill('k-roof', 'Pinnacle Roofing Inc', 'R-908', '2022-02-11', 3875, 'repairs', 'Repairs', '2022-02-25', 'BILL PAY PINNACLE ROOFING')
  // Two invoices on one check.
  paper(K, 'invoice', 'k-door-1', '2021-08-02', '2021-08-02', [{ type: 'bill', vendor: 'Swift Dock & Door', invoice_no: '771', date: '2021-08-02', amount_cents: $(612.4), category: 'repairs', description: 'Dock seal' }])
  paper(K, 'invoice', 'k-door-2', '2021-08-19', '2021-08-19', [{ type: 'bill', vendor: 'Swift Dock & Door', invoice_no: '783', date: '2021-08-19', amount_cents: $(188.15), category: 'repairs', description: 'Rollers' }])
  cash('2021-09-02', -800.55, 'CHECK 2060 SWIFT DOCK AND DOOR', { Repairs: $(800.55) })
  // Old loan until the September refinance; the final statement shows the payoff as a payment.
  let old$ = $(310000)
  for (const m of months('2021-02', '2021-09')) {
    const p = $(900), i = $(1162.5)
    old$ -= p
    const facts: F[] = [{ type: 'loan_payment', date: `${m}-10`, total_cents: p + i, principal_cents: p, interest_cents: i, escrow_cents: 0, fees_cents: 0 }]
    if (m === '2021-09') { facts.push({ type: 'loan_payment', date: '2021-09-22', total_cents: old$ + $(512.75), principal_cents: old$, interest_cents: $(512.75), escrow_cents: 0, fees_cents: 0 }) }
    facts.push({ type: 'loan_balance', date: eom(m), principal_cents: m === '2021-09' ? 0 : old$ })
    paper(K, 'loan_statement', `oldmill-${m}`, `${m}-01`, eom(m), facts, 'oldmill')
    cash(`${m}-10`, -2062.5, 'OLD MILL SAVINGS LOAN PAYMENT', { 'Old Mill Loan': p, 'Mortgage Interest': i })
  }
  const payoff = old$ // 302,800.00
  const rc = (category: string, side: 'debit' | 'credit', c: number, description: string): F => ({ type: 'closing_line', entry: 'refi', date: '2021-09-22', category, side, amount_cents: c, description })
  const net = $(420000) - payoff - $(512.75) - $(6890)
  paper(K, 'closing_statement', 'k-refi', '2021-09-22', '2021-09-22', [rc('loan.summit', 'credit', $(420000), 'New loan, Summit Life'), rc('loan.oldmill', 'debit', payoff, 'Payoff Old Mill Savings principal'), rc('loan_interest', 'debit', $(512.75), 'Payoff interest'), rc('loan_costs', 'debit', $(6890), 'Lender and title charges'), rc('cash', 'debit', net, 'Cash to borrower')])
  je(K, '2021-09-22', { 'Summit Loan': -$(420000), 'Old Mill Loan': payoff, 'Mortgage Interest': $(512.75), 'Loan Costs': $(6890), 'Deposits on Purchase': net })
  cash('2021-09-24', net / 100, 'WIRE IN COUNTYLINE TITLE LOAN PROCEEDS', { 'Deposits on Purchase': -net })
  cash('2021-09-30', -90000, 'WIRE OUT DISTRIBUTION M OYELARAN', { Distributions: $(90000) })
  paper(K, 'owner_record', 'k-dist', '2021-09-30', '2021-09-30', [{ type: 'owner_record', date: '2021-09-30', kind: 'distribution', amount_cents: $(90000), description: 'M Oyelaran refinance proceeds' }])
  let new$ = $(420000)
  for (const m of months('2021-11', THROUGH)) {
    const p = $(610.12), i = $(1487.5)
    new$ -= p
    paper(K, 'loan_statement', `summit-${m}`, `${m}-01`, eom(m), [{ type: 'loan_payment', date: `${m}-01`, total_cents: p + i, principal_cents: p, interest_cents: i, escrow_cents: 0, fees_cents: 0 }, { type: 'loan_balance', date: eom(m), principal_cents: new$ }], 'summit')
    cash(`${m}-02`, -2097.62, 'SUMMIT LIFE INS CO MTG PMT', { 'Summit Loan': p, 'Mortgage Interest': i })
  }
  // The bank account change: the old bank cuts a check for the balance and the new account opens with it.
  {
    const left = $(21400.18) + old.reduce((s, l) => s + l[1], 0)
    old.push(['2021-11-15', -left, 'CLOSING WITHDRAWAL'])
    now.push(['2021-11-16', left, 'OPENING DEPOSIT'])
    je(K, '2021-11-15', { 'Granite Checking': left, 'First Prairie Checking': -left })
  }
  now.push(['2021-12-08', $(15000), 'TRANSFER FROM JUNIPER BAY LLC'], ['2022-04-19', -$(15000), 'TRANSFER TO JUNIPER BAY LLC'])
  je(K, '2021-12-08', { 'Granite Checking': $(15000), 'Due to Affiliates': -$(15000) })
  je(K, '2022-04-19', { 'Due from Affiliates': $(15000), 'Granite Checking': -$(15000) })
  paper(K, 'cpa_schedule', 'k-cpa-2021', '2021-01-01', '2021-12-31', [{ type: 'depreciation', kind: 'depreciation', date: '2021-12-31', amount_cents: $(14358.97) }])
  je(K, '2021-12-31', { 'Depreciation Expense': $(14358.97), 'Accumulated Depreciation': -$(14358.97) })
  bank(K, 'k-old', '2021-02', '2021-11', $(21400.18), old)
  bank(K, 'k-new', '2021-11', THROUGH, 0, now)

  // ── Marten Flats LLC: accrual, tenants pay direct, deposit slips, bank errors, a deposit returned ──
  const M = 'marten'
  const mb: [string, number, string][] = []
  const mo = (account: string, side: 'debit' | 'credit', n: number): F => ({ type: 'opening_line', date: '2021-01-31', account, side, amount_cents: $(n) })
  paper(M, 'opening_balance', 'm-open', '2021-01-31', '2021-01-31', [mo('Marten Operating', 'debit', 9050.02), mo('Marten Reserve', 'debit', 12000), mo('Land', 'debit', 90000), mo('Accounts Payable', 'credit', 318), mo('Tenant Deposits', 'credit', 5150), mo('Retained Earnings', 'credit', 105582.02)])
  je(M, '2021-01-31', { 'Marten Operating': $(9050.02), 'Marten Reserve': $(12000), Land: $(90000), 'Accounts Payable': -$(318), 'Tenant Deposits': -$(5150), 'Retained Earnings': -$(105582.02) })
  paper(M, 'lease', 'm-lease-bell', '2020-06-01', '2022-04-30', [{ type: 'lease_charge', tenant: 'Bellweather Foods', category: 'rent', from: '2020-06-01', to: '2022-04-30', monthly_cents: $(5150) }, { type: 'lease_deposit', tenant: 'Bellweather Foods', date: '2020-05-20', amount_cents: $(5150) }])
  // Starts on the 10th: the first partial month is its own charge.
  paper(M, 'lease', 'm-lease-orc', '2021-05-10', '2023-05-31', [{ type: 'lease_charge', tenant: 'Orchard Lane Yoga', category: 'rent', from: '2021-06-01', to: '2023-05-31', monthly_cents: $(1980) }, { type: 'lease_deposit', tenant: 'Orchard Lane Yoga', date: '2021-05-10', amount_cents: $(1980) }])
  for (const m of months('2021-02', THROUGH)) {
    if (m <= '2022-04') je(M, `${m}-01`, { 'Rent Receivable': $(5150), 'Rental Income': -$(5150) })
    if (m >= '2021-06') je(M, `${m}-01`, { 'Rent Receivable': $(1980), 'Rental Income': -$(1980) })
    // Two checks on one slip most months; one tenant pays short in one month and catches up.
    const bell = m > '2022-04' ? 0 : m === '2021-09' ? 5000 : m === '2021-10' ? 5300 : 5150
    const items: F[] = [...(bell ? [{ type: 'deposit_item', batch: 'a', date: `${m}-06`, tenant: 'Bellweather Foods', category: 'rent', amount_cents: $(bell) }] : []), ...(m >= '2021-06' ? [{ type: 'deposit_item', batch: 'a', date: `${m}-06`, tenant: 'Orchard Lane Yoga', category: 'rent', amount_cents: $(1980) }] : [])]
    const total = bell + (m >= '2021-06' ? 1980 : 0)
    paper(M, 'deposit_detail', `m-slip-${m}`, `${m}-06`, `${m}-06`, items)
    mb.push([`${m}-07`, $(total), 'DEPOSIT'])
    je(M, `${m}-07`, { 'Marten Operating': $(total), 'Rent Receivable': -$(total) })
    // Bank fee, by rule.
    mb.push([eom(m), -$(14), 'MONTHLY SERVICE CHARGE'])
    je(M, eom(m), { 'Bank Charges': $(14), 'Marten Operating': -$(14) })
  }
  mb.push(['2021-05-11', $(1980), 'ORCHARD LANE YOGA SEC DEP'])
  je(M, '2021-05-11', { 'Marten Operating': $(1980), 'Tenant Deposits': -$(1980) })
  // December's payable is a bill from before the books start.
  paper(M, 'invoice', 'm-prior', '2020-12-29', '2020-12-29', [{ type: 'bill', vendor: 'Lumen Electric Coop', invoice_no: '20-12', date: '2020-12-29', amount_cents: $(318), category: 'utilities', description: 'December service' }])
  mb.push(['2021-02-04', -$(318), 'LUMEN ELECTRIC COOP AUTOPAY'])
  je(M, '2021-02-04', { 'Accounts Payable': $(318), 'Marten Operating': -$(318) })
  months('2021-02', THROUGH).forEach((m, i) => { // billed at month end, paid the next month
    const n = 201.13 + i * 7.31
    const d = eom(m)
    paper(M, 'invoice', `m-elec-${m}`, d, d, [{ type: 'bill', vendor: 'Lumen Electric Coop', invoice_no: `${m.replace('-', '')}`, date: d, amount_cents: $(n), category: 'utilities', description: 'Service' }])
    je(M, d, { Utilities: $(n), 'Accounts Payable': -$(n) })
    const pay = `${day(d, 1).slice(0, 7)}-14`
    if (pay <= '2022-08-31') { mb.push([pay, -$(n), 'LUMEN ELECTRIC COOP AUTOPAY']); je(M, pay, { 'Accounts Payable': $(n), 'Marten Operating': -$(n) }) }
  })
  // The bank charges a stranger's check to this account and puts it back; then pays the right one.
  mb.push(['2021-07-19', -$(733.33), 'CHECK 90417'], ['2021-07-21', $(733.33), 'CORRECTION CHECK 90417 POSTED IN ERROR'])
  // Bellweather leaves; the deposit goes back in full.
  mb.push(['2022-05-17', -$(5150), 'CHECK 3301 BELLWEATHER FOODS DEPOSIT RETURN'])
  je(M, '2022-05-17', { 'Tenant Deposits': $(5150), 'Marten Operating': -$(5150) })
  // Reserve transfers.
  const mr: [string, number, string][] = []
  for (const m of ['2021-03', '2021-09', '2022-03']) { mb.push([`${m}-30`, -$(1500), 'ONLINE XFER TO SAV 4410']); mr.push([`${m}-31`.replace('09-31', '10-01'), $(1500), 'ONLINE XFER FROM CHK 2217']); je(M, `${m}-30`, { 'Marten Reserve': $(1500), 'Marten Operating': -$(1500) }) }
  // Taxes for a calendar year, spread.
  paper(M, 'tax_bill', 'm-tax', '2022-01-10', '2022-01-10', [{ type: 'bill', vendor: 'Marlow County Treasurer', invoice_no: '22-0311', date: '2022-01-10', amount_cents: $(4000), category: 'property_tax', description: '2022 taxes', service_from: '2022-01-01', service_to: '2022-12-31' }])
  je(M, '2022-01-10', { 'Prepaid Expenses': $(4000), 'Accounts Payable': -$(4000) })
  mb.push(['2022-02-01', -$(4000), 'ACH MARLOW COUNTY TREASURER'])
  je(M, '2022-02-01', { 'Accounts Payable': $(4000), 'Marten Operating': -$(4000) })
  months('2022-01', '2022-08').forEach((m, i) => { const c = 33333 + (i < 4 ? 1 : 0); je(M, eom(m), { 'Property Taxes': c, 'Prepaid Expenses': -c }) })
  bank(M, 'm-op', '2021-02', THROUGH, $(9050.02), mb)
  bank(M, 'm-res', '2021-02', THROUGH, $(12000), mr)

  const acct = (type: 'asset' | 'liability' | 'equity' | 'income' | 'expense', ...names: string[]) => names.map((name) => ({ name, type }))
  const common = [...acct('asset', 'Rent Receivable', 'Prepaid Expenses', 'Building', 'Land', 'Accumulated Depreciation', 'Loan Costs', 'Accumulated Amortization', 'Deposits on Purchase', 'Due from Affiliates'),
    ...acct('liability', 'Accounts Payable', 'Tenant Deposits', 'Due to Affiliates', 'Accrued Taxes'), ...acct('equity', 'Member Contributions', 'Distributions', 'Retained Earnings'), ...acct('income', 'Rental Income', 'CAM Income'),
    ...acct('expense', 'Management Fees', 'Repairs', 'Utilities', 'Insurance', 'Property Taxes', 'Mortgage Interest', 'Late Charges', 'Depreciation Expense', 'Amortization Expense', 'Bank Charges')]
  const roles = { receivable: 'Rent Receivable', payable: 'Accounts Payable', deposits_held: 'Tenant Deposits', prepaid: 'Prepaid Expenses', loan_interest: 'Mortgage Interest', loan_fees: 'Late Charges', closing_deposits: 'Deposits on Purchase',
    depreciation: 'Depreciation Expense', accumulated_depreciation: 'Accumulated Depreciation', amortization: 'Amortization Expense', accumulated_amortization: 'Accumulated Amortization', distributions: 'Distributions', contributions: 'Member Contributions',
    due_from_affiliates: 'Due from Affiliates', due_to_affiliates: 'Due to Affiliates', retained_earnings: 'Retained Earnings' }
  const categories = { rent: 'Rental Income', cam: 'CAM Income', mgmt_fee: 'Management Fees', repairs: 'Repairs', utilities: 'Utilities', insurance: 'Insurance', property_tax: 'Property Taxes', building: 'Building', land: 'Land', loan_costs: 'Loan Costs', accrued_tax: 'Accrued Taxes', bank_fee: 'Bank Charges' }
  const companies: CompanyInput[] = [
    { id: J, name: 'Juniper Bay LLC', basis: 'accrual', books_from: '2021-02', roles, categories, spread_categories: ['insurance'],
      accounts: [...acct('asset', 'JB Checking', 'Held by Alder', 'Held by Birch', 'Cedar Escrow'), ...acct('liability', 'Cedar Loan'), ...common],
      bank_accounts: [{ key: 'jb-op', account: 'JB Checking', from: '2021-02' }],
      managers: [{ key: 'alder', name: 'Alder Property Mgmt', account: 'Held by Alder', from: '2021-04', to: '2021-09' }, { key: 'birch', name: 'Birch Realty Mgmt', account: 'Held by Birch', from: '2021-10' }],
      loans: [{ key: 'cedar', lender: 'Cedar Bank', principal_account: 'Cedar Loan', escrow_account: 'Cedar Escrow', from: '2021-04' }] },
    { id: K, name: 'Kestrel Row LLC', basis: 'cash', books_from: '2021-02', roles, categories,
      accounts: [...acct('asset', 'First Prairie Checking', 'Granite Checking'), ...acct('liability', 'Old Mill Loan', 'Summit Loan'), ...common],
      bank_accounts: [{ key: 'k-old', account: 'First Prairie Checking', from: '2021-02', to: '2021-11' }, { key: 'k-new', account: 'Granite Checking', from: '2021-11' }],
      loans: [{ key: 'oldmill', lender: 'Old Mill Savings', principal_account: 'Old Mill Loan', from: '2021-02', to: '2021-09' }, { key: 'summit', lender: 'Summit Life', principal_account: 'Summit Loan', from: '2021-11' }] },
    { id: M, name: 'Marten Flats LLC', basis: 'accrual', books_from: '2021-02', roles, categories, spread_categories: ['property_tax'],
      accounts: [...acct('asset', 'Marten Operating', 'Marten Reserve'), ...common],
      bank_accounts: [{ key: 'm-op', account: 'Marten Operating', from: '2021-02' }, { key: 'm-res', account: 'Marten Reserve', from: '2021-02' }],
      bank_rules: [{ contains: 'MONTHLY SERVICE CHARGE', category: 'bank_fee', document: 'Bank fee schedule', reason: 'the bank charges its published fee' }] },
  ]
  return { companies, papers, truth }
}

/** Balances at a month end from the hand entries: income and expense restart each January. */
export function handBalances(truth: HandEntry[], c: CompanyInput, month: string): Map<string, number> {
  const pl = new Set(c.accounts.filter((a) => a.type === 'income' || a.type === 'expense').map((a) => a.name))
  const known = new Set(c.accounts.map((a) => a.name))
  const out = new Map<string, number>()
  for (const e of truth) if (e.company === c.id && e.date.slice(0, 7) <= month) for (const [a, n] of Object.entries(e.lines)) {
    if (!known.has(a)) throw new Error(`the hand answer uses ${a}`)
    const to = pl.has(a) && e.date.slice(0, 4) < month.slice(0, 4) ? 'Retained Earnings' : a
    out.set(to, (out.get(to) ?? 0) + n)
  }
  for (const [a, n] of out) if (!n) out.delete(a)
  return out
}
