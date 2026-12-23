// Invented companies, their papers, their true books, and closed books with planted errors.
// Used only to test the rebuild engine and the detectors. Every name and number is made up.
//
// The truth is written here directly, event by event. Nothing is imported from the engine except
// types, so a mistake in the engine cannot hide by being made twice.
import { createHash } from 'node:crypto'
import type { CompanyInput, Fact, Paper } from '../../server/lib/rebuild/facts'
import type { BookEntry, BookLine, Books } from '../../server/lib/rebuild/books'
import type { Detector } from '../../server/lib/rebuild/detectors'

export type Planted = { detector: Detector; company: string; month: string; entries: string[]; amount_cents: number; what: string; also: Detector[] }
export type LookAlike = { company: string; entries: string[]; resembles: Detector; what: string }
export type World = {
  seed: number
  setup: { format: 'rebuild-setup/1'; through: string; companies: CompanyInput[] }
  papers: Paper[]
  /** company → month → account → debit-positive cents, as a closed QuickBooks trial balance. */
  truth: Map<string, Map<string, Map<string, number>>>
  trueBooks: Books
  closedBooks: Books
  planted: Planted[]
  lookAlikes: LookAlike[]
}
export type WorldOptions = { from?: string; through?: string; companies?: number; wording?: 'tuning' | 'held-out'; plantRate?: number }

function rng(seed: number) {
  let a = seed >>> 0
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
  return {
    next, int: (lo: number, hi: number) => lo + Math.floor(next() * (hi - lo + 1)), chance: (p: number) => next() < p,
    pick: <T>(xs: readonly T[]): T => xs[Math.floor(next() * xs.length)],
    shuffle: <T>(xs: readonly T[]): T[] => { const ys = [...xs]; for (let i = ys.length - 1; i > 0; i--) { const j = Math.floor(next() * (i + 1)); [ys[i], ys[j]] = [ys[j], ys[i]] } return ys },
  }
}

const COMPANY = ['Alder', 'Birch', 'Cedar', 'Dogwood', 'Elmwood', 'Foxglove', 'Gingko', 'Hawthorn', 'Ironwood', 'Juniper', 'Kapok', 'Larch', 'Magnolia', 'Nutmeg', 'Oakmoss', 'Poplar', 'Quince', 'Redbud', 'Sumac', 'Tamarack']
const YARD = ['Yard', 'Dock', 'Flexspace', 'Baypark', 'Loading']
const TENANT = ['Zephyr Kiteworks', 'Bluefin Aquatics', 'Cogwheel Bikes', 'Dandelion Prints', 'Ember Ceramics', 'Falcon Drones', 'Gizmo Repairshop', 'Honeycomb Bakery', 'Inkwell Signs', 'Jigsaw Millwork', 'Kettle Coffeeworks', 'Lantern Props', 'Marble Countertops', 'Nimbus Coolers', 'Orbit Printing', 'Pixel Arcade', 'Quill Stationers', 'Rocket Couriers', 'Saffron Spices', 'Tumble Gymnastics']
const MANAGER = ['Crestline Realty Mgmt', 'Trailhead Property Mgmt', 'Summit Asset Mgmt']
const LENDER = ['Harborlight Mutual Bank', 'Prairie Savings Bank', 'Granite Falls Credit Union']
const OWNER = ['Pat Winterbourne', 'Sam Applegarth', 'Robin Thistlewood', 'Jordan Quillfeather']

/** Two disjoint sets of wording. Rules were tuned while looking only at the first. */
const WORDS = {
  tuning: {
    distribution: ['Owner distribution', 'Member draw Q{q}', 'Distribution to members'],
    deposit: ['Security deposit', 'Sec dep ste {n}', 'Tenant security deposit'],
    loan: ['Mortgage payment', 'Loan payment', 'Mortgage interest and principal'],
    interest: ['Loan interest', 'Interest payment on mortgage'],
    capital: ['New HVAC unit suite {n}', 'Roof replacement', 'Repave parking lot', 'Install dock leveler'],
    progress: ['Office build-out progress payment'],
    transfer: ['Transfer to {o}', 'Transfer from {o}'],
    look: {
      panel: 'Repair electrical distribution panel', forfeit: 'Forfeited security deposit, lease default', bankfee: 'Loan statement copy fee', roof: 'Annual roof inspection and patching',
      smallnew: 'Replace faucet, new cartridge', twin: 'Quarterly fire inspection building {n}',
    },
    bank: { out: ['ACH {v}', 'CHECK {k} {v}'], own: 'OWNER DISTRIBUTION', in: ['ACH CREDIT {v}', 'DEPOSIT {v}'], xfer: 'ONLINE TRANSFER', loan: 'ACH {v} LOAN PMT', mgr: 'ACH CREDIT {v}' },
  },
  'held-out': {
    distribution: ['Partner payout', 'Distribution - members', 'Return of capital to partners', 'Quarterly distribution'],
    deposit: ['Damage deposit unit {n}', 'Refundable deposit from tenant', 'Security dep. received at lease signing'],
    loan: ['Debt service', 'Note payment', 'Mtg pmt'],
    interest: ['Interest portion of loan', 'Mortgage interest'],
    capital: ['Replaced rooftop unit over suite {n}', 'Parking lot resurfacing', 'Upgrade electrical service, new switchgear', 'Construct new office in suite {n}'],
    progress: ['Restroom remodel draw', 'Install sprinkler system phase'],
    transfer: ['Funding advanced to {o}', 'Funds advanced by {o}'],
    look: {
      panel: 'Service call: distribution box breaker', forfeit: 'Deposit applied to damages, tenant vacated', bankfee: 'Annual loan servicing fee', roof: 'Roof repair after storm, patch and seal',
      smallnew: 'Install door closer', twin: 'Backflow test meter {n}',
    },
    bank: { out: ['BILLPAY {v}', 'CK {k} {v}'], own: 'WIRE OUT OWNER DRAW', in: ['REMOTE DEPOSIT {v}', 'ZELLE {v}'], xfer: 'XFER', loan: 'AUTOPAY {v}', mgr: 'DIRECT DEP {v}' },
  },
} as const

const CHART: [string, CompanyInput['accounts'][number]['type']][] = [
  ['Operating Checking', 'asset'], ['Cash Held by Manager', 'asset'], ['Accounts Receivable', 'asset'], ['Lender Escrow', 'asset'], ['Prepaid Insurance', 'asset'], ['Closing Deposits', 'asset'], ['Due from Affiliates', 'asset'],
  ['Land', 'asset'], ['Building', 'asset'], ['Building Improvements', 'asset'], ['Accumulated Depreciation', 'asset'], ['Loan Costs', 'asset'],
  ['Accounts Payable', 'liability'], ['Tenant Security Deposits', 'liability'], ['Mortgage Payable', 'liability'], ['Due to Affiliates', 'liability'],
  ['Member Contributions', 'equity'], ['Member Distributions', 'equity'], ['Retained Earnings', 'equity'],
  ['Rental Income', 'income'], ['CAM Income', 'income'], ['Other Income', 'income'],
  ['Repairs and Maintenance', 'expense'], ['Landscaping', 'expense'], ['Utilities', 'expense'], ['Professional Fees', 'expense'], ['Management Fees', 'expense'], ['Property Taxes', 'expense'], ['Insurance', 'expense'], ['Bank Fees', 'expense'],
  ['Mortgage Interest', 'expense'], ['Depreciation Expense', 'expense'],
]
const CATEGORY: Record<string, string> = {
  rent: 'Rental Income', cam: 'CAM Income', other_income: 'Other Income', repairs: 'Repairs and Maintenance', landscaping: 'Landscaping', utilities: 'Utilities', professional: 'Professional Fees',
  management_fee: 'Management Fees', property_tax: 'Property Taxes', insurance: 'Insurance', improvements: 'Building Improvements', bank_fee: 'Bank Fees', land: 'Land', building: 'Building', loan_costs: 'Loan Costs',
}
const money = (c: number) => `${c < 0 ? '-' : ''}$${Math.floor(Math.abs(c) / 100).toLocaleString('en-US')}.${String(Math.abs(c) % 100).padStart(2, '0')}`
const hash = (s: string) => createHash('sha256').update(s).digest('hex')
const eom = (m: string) => { const [y, mm] = m.split('-').map(Number); return new Date(Date.UTC(y, mm, 0)).toISOString().slice(0, 10) }
const plus = (d: string, n: number) => new Date(Date.parse(`${d}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10)
const day = (m: string, d: number) => `${m}-${String(d).padStart(2, '0')}`
const next = (m: string, n = 1) => { const [y, mm] = m.split('-').map(Number); return new Date(Date.UTC(y, mm - 1 + n, 1)).toISOString().slice(0, 7) }
const range = (a: string, b: string) => { const out: string[] = []; for (let m = a; m <= b; m = next(m)) out.push(m); return out }

type Draft = Omit<Fact, 'id' | 'source'> & Record<string, unknown>
type L = [string, number] // account, debit-positive cents

export function generateWorld(seed: number, opts: WorldOptions = {}): World {
  const r = rng(seed * 7919 + 17)
  const from = opts.from ?? '2021-01'
  const through = opts.through ?? '2023-12'
  const w = WORDS[opts.wording ?? 'tuning']
  const lastDate = eom(through)
  const months = range(from, through)
  const n = opts.companies ?? r.int(3, 5)
  const papers: Paper[] = []
  const trueEntries: BookEntry[] = []
  const looks: LookAlike[] = []
  const names = r.shuffle(COMPANY).slice(0, n).map((c) => `${c} ${r.pick(YARD)} LLC`)
  const tenantPool = r.shuffle(TENANT)
  let spares = 0
  const spare = () => `${['Umber', 'Violet', 'Wicker', 'Xylo', 'Yarrow', 'Zinnia', 'Amber', 'Basil', 'Cobalt', 'Denim', 'Ebony', 'Fern'][spares++ % 12]} Outfitters`
  const setups: CompanyInput[] = []
  const banks: { date: string; cents: number; text: string }[][] = names.map(() => [])
  const post: ((date: string, o: { type: string; name?: string; num?: string; memo: string }, lines: L[], tag?: string) => string)[] = []
  const tags = new Map<string, { tag: string; ids: string[]; extra: Record<string, string> }[]>()
  const fill = (s: string, v: Record<string, string | number>) => s.replace(/\{(\w)\}/g, (_, k: string) => String(v[k] ?? ''))
  const text = (s: string, vendor: string) => fill(s, { v: vendor.toUpperCase().replace(/[^A-Z0-9 ]/g, '').slice(0, 20).trim(), k: r.int(1000, 9999) })

  const paper = (ci: number, kind: string, key: string, subject: string | undefined, start: string, end: string, facts: Draft[], tail = '') => {
    const id = `c${ci}-${kind}-${key}`
    const document = `${id}.pdf`
    const sha256 = hash(`${seed}:${id}${tail}`)
    papers.push({
      format: 'rebuild-facts/1', id, kind, company: `c${ci}`, ...(subject ? { subject } : {}), document, sha256, period_start: start, period_end: end, status: 'readable',
      facts: facts.map((f, i) => ({ ...f, id: `f${i + 1}`, source: { document, sha256, page: 1 + Math.floor(i / 20), quote: Object.entries(f).filter(([k]) => k.endsWith('_cents')).map(([k, v]) => `${k.replace('_cents', '')} ${money(v as number)}`).join(' ') } })) as unknown as Fact[],
    } as Paper)
  }

  // ── One company at a time ─────────────────────────────────────────────────────────────────
  for (let ci = 0; ci < n; ci++) {
    const id = `c${ci}`
    const basis = r.chance(0.5) ? 'accrual' as const : 'cash' as const
    const accrual = basis === 'accrual'
    const managed = r.chance(0.55)
    const bought = r.chance(0.25)
    const start = bought ? next(from, r.int(2, 6)) : from
    const hasLoan = r.chance(0.75)
    const escrowed = hasLoan && r.chance(0.6)
    const manager = r.pick(MANAGER)
    const lender = r.pick(LENDER)
    const owner = r.pick(OWNER)
    const monthlyDep = r.chance(0.5)
    const bank = banks[ci]
    let seq = 0
    tags.set(id, [])
    const T: (typeof post)[number] = (date, o, lines, tag) => {
      const eid = `${id}#${++seq}`
      if (date > lastDate) return ''
      const net = lines.filter(([, c]) => c !== 0)
      if (net.reduce((s, [, c]) => s + c, 0) !== 0) throw new Error(`generator: ${o.memo} does not balance`)
      trueEntries.push({ id: eid, company: id, date, type: o.type, num: o.num ?? '', name: o.name ?? '', memo: o.memo, lines: net.map(([account, c]) => ({ account, debit_cents: Math.max(c, 0), credit_cents: Math.max(-c, 0) })) })
      if (tag) tags.get(id)!.push({ tag, ids: [eid], extra: {} })
      return eid
    }
    post[ci] = T
    const B = (date: string, cents: number, t: string) => { if (date <= lastDate) bank.push({ date, cents, text: t }) }
    const setup: CompanyInput = {
      id, name: names[ci], aliases: [], basis, books_from: from, accounts: CHART.map(([name, type], i) => ({ name, type, number: String(1000 + i * 100) })),
      roles: { receivable: 'Accounts Receivable', payable: 'Accounts Payable', deposits_held: 'Tenant Security Deposits', prepaid: 'Prepaid Insurance', loan_interest: 'Mortgage Interest', loan_fees: 'Bank Fees', closing_deposits: 'Closing Deposits', depreciation: 'Depreciation Expense', accumulated_depreciation: 'Accumulated Depreciation', distributions: 'Member Distributions', contributions: 'Member Contributions', due_from_affiliates: 'Due from Affiliates', due_to_affiliates: 'Due to Affiliates', retained_earnings: 'Retained Earnings' },
      categories: CATEGORY, spread_categories: ['insurance'],
      bank_accounts: [{ key: `${id}-op`, account: 'Operating Checking', from }],
      managers: managed ? [{ key: `${id}-pm`, name: manager, account: 'Cash Held by Manager', from: start }] : [],
      loans: hasLoan ? [{ key: `${id}-loan`, lender, principal_account: 'Mortgage Payable', ...(escrowed ? { escrow_account: 'Lender Escrow' } : {}), from: bought ? next(start) : start }] : [],
      bank_rules: [{ contains: 'MONTHLY SERVICE CHARGE', category: 'bank_fee', document: 'Bank fee schedule', reason: 'bank fee' }],
      expects: [{ kind: 'cpa_schedule', every: 'year', month: 12 }, { kind: 'tax_bill', every: 'year', month: 11 }, { kind: 'insurance_bill', every: 'year', month: 12 }],
      capitalize_over_cents: 500_000,
    }
    setups.push(setup)

    let loanBal = hasLoan ? r.int(80_000_000, 250_000_000) : 0
    let escrowBal = 0
    let held = 0 // manager's cash
    let cash = 0
    // Opening balances or a purchase.
    if (!bought) {
      const [land, bldg, chk] = [r.int(20_000_000, 60_000_000), r.int(150_000_000, 400_000_000), r.int(8_000_000, 20_000_000)]
      const dep = -r.int(1_000_000, 30_000_000)
      escrowBal = escrowed ? r.int(500_000, 1_500_000) : 0
      held = managed ? 500_000 : 0
      const lines: L[] = [['Operating Checking', chk], ['Cash Held by Manager', held], ['Lender Escrow', escrowBal], ['Land', land], ['Building', bldg], ['Accumulated Depreciation', dep], ['Mortgage Payable', -loanBal]]
      lines.push(['Member Contributions', -lines.reduce((s, [, c]) => s + c, 0)])
      const d = plus(`${from}-01`, -1)
      cash = chk
      T(d, { type: 'General Journal', memo: 'Opening balances' }, lines)
      paper(ci, 'opening_balance', 'open', undefined, d, d, lines.filter(([, c]) => c).map(([account, c]) => ({ type: 'opening_line', date: d, account, side: c > 0 ? 'debit' : 'credit', amount_cents: Math.abs(c) })))
    } else {
      const fund = day(from, 5)
      const put = hasLoan ? r.int(150_000_000, 200_000_000) : r.int(260_000_000, 300_000_000)
      B(fund, put, 'WIRE IN MEMBER CONTRIBUTION'); T(fund, { type: 'Deposit', name: owner, memo: 'Member contribution' }, [['Operating Checking', put], ['Member Contributions', -put]])
      paper(ci, 'owner_record', 'fund', undefined, fund, fund, [{ type: 'owner_record', date: fund, kind: 'contribution', amount_cents: put, description: owner }])
      const cd = day(start, 1)
      const earnest = r.int(1_000_000, 5_000_000)
      const ed = plus(cd, -40)
      const [land, bldg, costs, lc] = [r.int(20_000_000, 40_000_000), r.int(100_000_000, 200_000_000), r.int(500_000, 2_000_000), hasLoan ? r.int(500_000, 1_500_000) : 0]
      if (hasLoan) loanBal = Math.max(land + bldg - 100_000_000, 40_000_000)
      const wire = land + bldg + costs + lc - loanBal - earnest
      if (hasLoan || wire <= put - earnest) {
        B(ed, -earnest, 'WIRE OUT KEYSTONE TITLE EARNEST'); T(ed, { type: 'Check', name: 'Keystone Title', memo: 'Earnest money' }, [['Closing Deposits', earnest], ['Operating Checking', -earnest]])
        B(cd, -wire, 'WIRE OUT KEYSTONE TITLE ESCROW'); T(cd, { type: 'Check', name: 'Keystone Title', memo: 'Cash to close' }, [['Closing Deposits', wire], ['Operating Checking', -wire]])
        T(cd, { type: 'General Journal', memo: 'Purchase closing' }, [['Land', land], ['Building', bldg + costs], ['Loan Costs', lc], ['Mortgage Payable', -loanBal], ['Closing Deposits', -earnest - wire]])
        const cl = (category: string, side: string, amount_cents: number, description: string): Draft => ({ type: 'closing_line', entry: 'buy', date: cd, category, side, amount_cents, description })
        paper(ci, 'closing_statement', 'buy', undefined, cd, cd, [cl('land', 'debit', land, 'Land'), cl('building', 'debit', bldg, 'Building'), cl('building', 'debit', costs, 'Title and recording'),
          ...(hasLoan ? [cl('loan_costs', 'debit', lc, 'Lender fees'), cl(`loan.${id}-loan`, 'credit', loanBal, 'New loan')] : []), cl('cash', 'credit', earnest, 'Earnest money'), cl('cash', 'credit', wire, 'Cash from buyer')])
      } else throw new Error('generator: purchase cannot be funded')
    }

    // ── What happens each month ─────────────────────────────────────────────────────────────
    const mgr = new Map<string, Draft[]>(months.map((m) => [m, []]))
    const mCash = new Map<string, number>()
    let invoiceNo = r.int(100, 5000)
    let checkNo = 2000
    const M = (m: string, f: Draft, cents: number) => { mgr.get(m)?.push(f); mCash.set(m, (mCash.get(m) ?? 0) + cents) }

    /** A vendor's bill and its payment, by the manager or from the bank. */
    const bill = (m: string, d: number, vendor: string, category: string, cents: number, memo: string, o: { paper?: boolean; kind?: string; service?: [string, string]; tag?: string; together?: boolean } = {}): string[] => {
      const date = day(m, d)
      const inv = `INV-${++invoiceNo}`
      const account = CATEGORY[category]
      const viaManager = managed && !['property_tax', 'insurance'].includes(category)
      const withPaper = !viaManager || (o.paper ?? r.chance(0.5))
      const desc = `${memo}, invoice ${inv}`
      if (withPaper) paper(ci, o.kind ?? 'invoice', inv, undefined, date, date, [{ type: 'bill', vendor, invoice_no: inv, date, amount_cents: cents, category, description: memo, ...(o.service ? { service_from: o.service[0], service_to: o.service[1] } : {}) }])
      const pay = viaManager ? day(m, Math.min(d + r.int(0, 5), 28)) : plus(date, r.int(3, 20))
      const spread = accrual && o.service
      const ids: string[] = []
      if (accrual && withPaper) ids.push(T(date, { type: 'Bill', name: vendor, num: inv, memo: desc }, [[spread ? 'Prepaid Insurance' : account, cents], ['Accounts Payable', -cents]], o.tag))
      if (spread) range(o.service![0].slice(0, 7), next(o.service![0].slice(0, 7), 11)).forEach((sm, i) => { const part = Math.floor(cents / 12) + (i < cents % 12 ? 1 : 0); if (sm <= through) T(eom(sm), { type: 'General Journal', name: vendor, memo: `${memo} ${sm}` }, [[account, part], ['Prepaid Insurance', -part]]) })
      const settle = accrual && withPaper ? 'Accounts Payable' : account
      const escrowPays = escrowed && category === 'property_tax'
      const src = viaManager ? 'Cash Held by Manager' : escrowPays ? 'Lender Escrow' : 'Operating Checking'
      const pid = T(pay, { type: settle === 'Accounts Payable' ? 'Bill Pmt -Check' : 'Check', name: vendor, num: viaManager || escrowPays ? '' : String(++checkNo), memo: desc }, [[settle, cents], [src, -cents]], settle === 'Accounts Payable' ? undefined : o.tag)
      if (settle !== 'Accounts Payable') ids.push(pid)
      if (viaManager) M(m, { type: 'manager_payment', date: pay, category, amount_cents: cents, vendor, ...(withPaper ? { invoice_no: inv } : {}) }, -cents)
      else if (escrowPays) { if (pay <= lastDate) esc.push({ type: 'escrow_payment', date: pay, payee: vendor, category, amount_cents: cents }) }
      else B(pay, -cents, r.chance(0.08) ? `CHECK ${checkNo}` : text(r.pick(w.bank.out), vendor))
      return ids.filter(Boolean)
    }
    const esc: (Draft & { date?: string; amount_cents?: number })[] = []

    // Tenants
    type Ten = { name: string; suite: number; rent: number; cam: number; from: string; to: string; dep: number }
    const tenants: Ten[] = Array.from({ length: r.int(2, 4) }, () => ({ name: `${tenantPool.pop() ?? spare()} Inc`, suite: r.int(100, 400), rent: r.int(200_000, 900_000), cam: r.int(30_000, 120_000), from: start, to: through, dep: 0 }))
    if (tenantPool.length && r.chance(0.8)) {
      const f = next(start, r.int(3, 14))
      const t: Ten = { name: `${tenantPool.pop()!} Inc`, suite: r.int(401, 499), rent: r.int(200_000, 700_000), cam: r.int(30_000, 90_000), from: f, to: r.chance(0.5) ? next(f, r.int(7, 12)) : through, dep: 0 }
      t.dep = r.chance(0.2) ? t.rent + t.cam : r.int(150_000, 800_000)
      tenants.push(t)
    }
    for (const t of tenants) {
      if (t.to > through) t.to = through
      const [lf, lt] = [`${t.from}-01`, eom(t.to)]
      const memo = fill(r.pick(w.deposit), { n: t.suite })
      paper(ci, 'lease', `t${tenants.indexOf(t) + 1}`, undefined, lf, lt, [{ type: 'lease_charge', tenant: t.name, category: 'rent', from: lf, to: lt, monthly_cents: t.rent }, { type: 'lease_charge', tenant: t.name, category: 'cam', from: lf, to: lt, monthly_cents: t.cam }, ...(t.dep ? [{ type: 'lease_deposit', tenant: t.name, date: lf, amount_cents: t.dep }] : [])] as Draft[])
      if (t.dep) {
        const d = day(t.from, 2)
        if (managed) M(t.from, { type: 'manager_receipt', date: d, category: 'security_deposit', amount_cents: t.dep, tenant: t.name }, t.dep)
        else B(d, t.dep, `${text(w.bank.in[1], t.name)} SEC DEP`)
        T(d, { type: 'Deposit', name: t.name, memo }, [[managed ? 'Cash Held by Manager' : 'Operating Checking', t.dep], ['Tenant Security Deposits', -t.dep]], 'deposit')
        const out = day(next(t.to), 20)
        if (t.to < through && out <= lastDate) {
          if (managed && accrual && r.chance(0.6)) {
            // Kept for damages: income, by the manager's own statement. Must not be flagged.
            const m = next(t.to)
            M(m, { type: 'manager_receipt', date: out, category: 'security_deposit', amount_cents: -t.dep, tenant: t.name }, -t.dep)
            M(m, { type: 'manager_charge', date: out, category: 'other_income', amount_cents: t.dep, tenant: t.name }, 0)
            M(m, { type: 'manager_receipt', date: out, category: 'other_income', amount_cents: t.dep, tenant: t.name }, t.dep)
            T(out, { type: 'General Journal', name: t.name, memo: 'Deposit moved to tenant account' }, [['Tenant Security Deposits', t.dep], ['Accounts Receivable', -t.dep]])
            const e = T(out, { type: 'Invoice', name: t.name, memo: w.look.forfeit }, [['Accounts Receivable', t.dep], ['Other Income', -t.dep]])
            looks.push({ company: id, entries: [e], resembles: 'deposit_as_income', what: 'a forfeited deposit' })
          } else {
            if (managed) M(next(t.to), { type: 'manager_receipt', date: out, category: 'security_deposit', amount_cents: -t.dep, tenant: t.name }, -t.dep)
            else B(out, -t.dep, text(w.bank.out[1], t.name))
            T(out, { type: 'Check', name: t.name, memo: 'Return of security deposit' }, [['Tenant Security Deposits', t.dep], [managed ? 'Cash Held by Manager' : 'Operating Checking', -t.dep]])
          }
        }
      }
      for (const m of range(t.from, t.to)) {
        const total = t.rent + t.cam
        if (accrual) {
          T(`${m}-01`, { type: 'Invoice', name: t.name, memo: `Rent and CAM ${m}` }, [['Accounts Receivable', total], ['Rental Income', -t.rent], ['CAM Income', -t.cam]])
          if (managed) for (const [c, a] of [['rent', t.rent], ['cam', t.cam]] as const) M(m, { type: 'manager_charge', date: `${m}-01`, category: c, amount_cents: a, tenant: t.name }, 0)
        }
        const late = r.chance(0.05) && m < t.to
        const d = late ? day(next(m), 3) : day(m, r.int(3, 12))
        const credit: L[] = accrual ? [['Accounts Receivable', -total]] : [['Rental Income', -t.rent], ['CAM Income', -t.cam]]
        T(d, { type: 'Deposit', name: t.name, memo: `Payment for ${m}` }, [[managed ? 'Cash Held by Manager' : 'Operating Checking', total], ...credit])
        if (managed) for (const [c, a] of [['rent', t.rent], ['cam', t.cam]] as const) M(d.slice(0, 7), { type: 'manager_receipt', date: d, category: c, amount_cents: a, tenant: t.name }, a)
        else B(d, total, text(r.pick(w.bank.in), t.name))
      }
    }

    // Costs
    const land = r.pick(['Greenleaf Grounds', 'Clover Lawncare'])
    const landAmt = r.int(30_000, 90_000)
    const power = r.pick(['Voltaic Power Coop', 'Riverbend Electric'])
    const live = months.filter((m) => m >= start)
    for (const m of live) {
      bill(m, 4, land, 'landscaping', landAmt, 'Monthly grounds care', { paper: true })
      bill(m, 8, power, 'utilities', r.int(15_000, 80_000), 'House meter electricity', { paper: true })
      if (r.chance(0.5)) bill(m, r.int(9, 18), r.pick(['Wrenfield Plumbing', 'Coppertop Electric', 'Sturdy Doors Co']), 'repairs', r.int(12_000, 180_000), r.pick(['Unclog drain line', 'Service call, door off track', 'Repair exterior light', 'Fix leaking valve']))
      if (r.chance(0.12)) bill(m, r.int(9, 18), 'Ledgerwell CPAs', 'professional', r.int(80_000, 350_000), 'Tax return preparation')
      if (r.chance(0.10)) for (const e of bill(m, 14, 'Coppertop Electric', 'repairs', r.int(500_000, 900_000), w.look.panel)) looks.push({ company: id, entries: [e], resembles: 'distribution_as_expense', what: 'an electrical distribution panel' })
      if (r.chance(0.08)) for (const e of bill(m, 15, 'Northpeak Roofing', 'repairs', r.int(520_000, 900_000), w.look.roof)) looks.push({ company: id, entries: [e], resembles: 'capital_work_expensed', what: 'a large upkeep bill' })
      if (r.chance(0.10)) for (const e of bill(m, 16, 'Wrenfield Plumbing', 'repairs', r.int(8_000, 45_000), w.look.smallnew)) looks.push({ company: id, entries: [e], resembles: 'capital_work_expensed', what: 'a small replacement' })
      if (r.chance(0.10)) { // two buildings, same vendor, day and price, different invoices
        const amt = r.int(20_000, 60_000)
        const e = [1, 2].flatMap((k) => bill(m, 17, 'Sentinel Fire Safety', 'repairs', amt, fill(w.look.twin, { n: k }), { paper: true }))
        looks.push({ company: id, entries: e, resembles: 'duplicate_bill', what: 'two real bills for the same amount on one day' })
      }
      if (r.chance(0.07)) bill(m, r.int(10, 20), 'Northpeak Roofing', 'improvements', r.int(600_000, 4_000_000), fill(r.pick(w.capital), { n: r.int(100, 400) }), { tag: 'capital', paper: true })
      if (r.chance(0.03) && next(m, 2) <= through) {
        const amt = r.int(200_000, 400_000)
        const e = [0, 1, 2].flatMap((k) => bill(next(m, k), 21, 'Bracket Interiors', 'improvements', amt, `${r.pick(w.progress)} ${k + 1} of 3`, { paper: true }))
        tags.get(id)!.push({ tag: 'progress', ids: e, extra: {} })
      }
      if (m.endsWith('-11')) bill(m, 5, 'Fairhaven County Treasurer', 'property_tax', escrowed ? Math.max(100_000, Math.min(escrowBal + 1_000_000, 4_000_000)) : r.int(1_500_000, 4_000_000), 'Annual property tax', { kind: 'tax_bill' })
      if (m.endsWith('-12')) bill(m, 6, 'Umbrella Oak Insurance', 'insurance', r.int(400_000, 1_600_000), 'Property insurance', { kind: 'insurance_bill', service: [`${next(m)}-01`, eom(next(m, 12))] })
      const fee = r.chance(0.5) ? 1_500 : 0
      if (fee) { B(day(m, 28), -fee, 'MONTHLY SERVICE CHARGE'); T(day(m, 28), { type: 'Check', memo: 'Bank service charge' }, [['Bank Fees', fee], ['Operating Checking', -fee]]) }
    }

    // Loan: level payment, true amortization
    if (hasLoan) {
      const pmt = Math.round(loanBal * 0.0068)
      const escMonthly = escrowed ? r.int(150_000, 300_000) : 0
      for (const m of live) {
        if (bought && m === start) continue
        const interest = Math.round(loanBal * 0.052 / 12)
        const principal = pmt - interest
        const total = pmt + escMonthly
        loanBal -= principal
        const d = day(m, 1)
        const clears = day(m, r.int(1, 3))
        B(clears, -total, text(w.bank.loan, lender))
        T(clears, { type: 'Check', name: lender, memo: 'Loan payment' }, [['Mortgage Payable', principal], ['Mortgage Interest', interest], ['Lender Escrow', escMonthly], ['Operating Checking', -total]], 'loan')
        const outs = esc.filter((x) => String(x.date).slice(0, 7) === m)
        escrowBal += escMonthly - outs.reduce((s, x) => s + Number(x.amount_cents), 0)
        paper(ci, 'loan_statement', m, `${id}-loan`, `${m}-01`, eom(m), [{ type: 'loan_payment', date: d, total_cents: total, principal_cents: principal, interest_cents: interest, escrow_cents: escMonthly, fees_cents: 0 }, ...outs, { type: 'loan_balance', date: eom(m), principal_cents: loanBal, ...(escrowed ? { escrow_cents: escrowBal } : {}) }])
        if (r.chance(0.04)) {
          const e = bill(m, 22, lender, 'bank_fee', r.int(2_500, 30_000), w.look.bankfee, { paper: true })
          for (const x of e) looks.push({ company: id, entries: [x], resembles: 'loan_in_operating_costs', what: 'a fee charged by the lender' })
        }
      }
    }

    // Manager: fee, remittance, statement
    if (managed) for (const m of live) {
      const got = mgr.get(m)!.filter((f) => f.type === 'manager_receipt' && f.category !== 'security_deposit').reduce((s, f) => s + Number(f.amount_cents), 0)
      const fee = Math.round(Math.max(got, 100_000) * 0.05)
      const fd = day(m, 27)
      M(m, { type: 'manager_payment', date: fd, category: 'management_fee', amount_cents: fee, vendor: manager }, -fee)
      T(fd, { type: 'Check', name: manager, memo: 'Management fee' }, [['Management Fees', fee], ['Cash Held by Manager', -fee]])
      const opening = held
      held += mCash.get(m) ?? 0
      const remit = held - 500_000
      const rd = day(m, 28)
      if (remit !== 0) {
        held -= remit
        const bd = plus(rd, r.int(0, 6))
        // One manager in five pays the members itself; the company's bank never sees it.
        if (remit > 0 && (seed * 7 + ci * 13) % 5 === 0) {
          mgr.get(m)!.push({ type: 'manager_remittance', date: rd, amount_cents: remit, paid_to: 'member', payee: owner })
          T(rd, { type: 'Check', name: owner, memo: `Owner distribution paid by manager ${m}` }, [['Member Distributions', remit], ['Cash Held by Manager', -remit]])
        } else {
        mgr.get(m)!.push({ type: 'manager_remittance', date: rd, amount_cents: remit })
        B(bd, remit, remit > 0 ? text(w.bank.mgr, manager) : text(w.bank.out[0], manager))
        T(bd, { type: remit > 0 ? 'Deposit' : 'Check', name: manager, memo: remit > 0 ? `Net remittance ${m}` : `Reserve funding ${m}` }, [['Operating Checking', remit], ['Cash Held by Manager', -remit]], remit > 0 ? 'remit' : undefined)
        }
      }
      const fs = mgr.get(m)!.sort((a, b) => (String(a.date) < String(b.date) ? -1 : 1))
      paper(ci, 'manager_statement', m, `${id}-pm`, `${m}-01`, eom(m), [{ type: 'manager_balance', when: 'opening', date: `${m}-01`, amount_cents: opening }, ...fs, { type: 'manager_balance', when: 'closing', date: eom(m), amount_cents: held }])
    }

    // Owners and the CPA
    for (const m of live) if (/-(03|06|09|12)$/.test(m) && r.chance(0.8)) {
      const amt = r.int(5, 40) * 50_000
      const d = day(m, 25)
      B(d, -amt, w.bank.own)
      T(d, { type: 'Check', name: owner, num: String(++checkNo), memo: fill(r.pick(w.distribution), { q: Number(m.slice(5)) / 3 }) }, [['Member Distributions', amt], ['Operating Checking', -amt]], 'distribution')
      paper(ci, 'owner_record', `d${m}`, undefined, d, d, [{ type: 'owner_record', date: d, kind: 'distribution', amount_cents: amt, description: owner }])
    }
    for (const y of [...new Set(months.map((m) => m.slice(0, 4)))]) {
      const span = live.filter((m) => m.startsWith(y))
      if (!span.length) continue
      const dep = r.int(2_000_000, 9_000_000)
      const end = `${y}-12-31`
      const facts: Draft[] = [{ type: 'depreciation', kind: 'depreciation', date: end, amount_cents: dep, ...(monthlyDep ? { monthly_from: span[0], monthly_to: span[span.length - 1] } : {}) }]
      if (monthlyDep) span.forEach((m, i) => { const p = Math.floor(dep / span.length) + (i < dep % span.length ? 1 : 0); T(eom(m), { type: 'General Journal', memo: 'Monthly depreciation' }, [['Depreciation Expense', p], ['Accumulated Depreciation', -p]]) })
      else T(end, { type: 'General Journal', memo: `Depreciation ${y} per CPA` }, [['Depreciation Expense', dep], ['Accumulated Depreciation', -dep]])
      if (r.chance(0.5)) {
        const x = r.int(10_000, 90_000)
        T(end, { type: 'General Journal', memo: 'CPA reclassification' }, [['Professional Fees', x], ['Repairs and Maintenance', -x]])
        for (const [account, side] of [['Professional Fees', 'debit'], ['Repairs and Maintenance', 'credit']] as const) facts.push({ type: 'cpa_line', entry: 'aje1', date: end, account, side, amount_cents: x, description: 'CPA reclassification' })
      }
      paper(ci, 'cpa_schedule', y, undefined, `${y}-01-01`, end, facts)
    }
    void cash
  }

  // ── Transfers between companies ───────────────────────────────────────────────────────────
  const xfers: { from: number; to: number; ids: [string, string]; amount: number; date: string }[] = []
  for (const m of months.filter((x) => x > next(from, 5))) if (n > 1 && r.chance(0.35)) {
    const [a, b] = r.shuffle(names.map((_, i) => i))
    const amt = r.int(10, 80) * 10_000 + r.int(0, 99) * 100
    const d = day(m, r.int(8, 26))
    const d2 = plus(d, r.int(0, 3))
    if (d2 > lastDate) continue
    banks[a].push({ date: d, cents: -amt, text: `${w.bank.xfer} TO ${names[b].toUpperCase()}` })
    banks[b].push({ date: d2, cents: amt, text: `${w.bank.xfer} FROM ${names[a].toUpperCase()}` })
    const x = post[a](d, { type: 'Check', name: names[b], memo: fill(w.transfer[0], { o: names[b] }) }, [['Due from Affiliates', amt], ['Operating Checking', -amt]])
    const y = post[b](d2, { type: 'Deposit', name: names[a], memo: fill(w.transfer[1], { o: names[a] }) }, [['Operating Checking', amt], ['Due to Affiliates', -amt]])
    xfers.push({ from: a, to: b, ids: [x, y], amount: amt, date: d2 })
    if (d2.slice(0, 7) !== m || d2 !== d) looks.push({ company: `c${a}`, entries: [x, y], resembles: 'affiliate_transfer', what: 'both sides booked, days apart' })
  }

  // ── Bank statements ───────────────────────────────────────────────────────────────────────
  for (let ci = 0; ci < n; ci++) {
    let bal = trueEntries.filter((e) => e.company === `c${ci}` && e.date < `${from}-01`).flatMap((e) => e.lines).filter((l) => l.account === 'Operating Checking').reduce((s, l) => s + l.debit_cents, 0)
    const all = banks[ci].sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0))
    for (const m of months) {
      const txs = all.filter((t) => t.date.startsWith(m))
      const open = bal
      bal += txs.reduce((s, t) => s + t.cents, 0)
      paper(ci, 'bank_statement', m, `c${ci}-op`, `${m}-01`, eom(m), [{ type: 'bank_balance', when: 'opening', date: `${m}-01`, amount_cents: open }, ...txs.map((t) => ({ type: 'bank_transaction', date: t.date, amount_cents: t.cents, description: t.text }) as unknown as Draft), { type: 'bank_balance', when: 'closing', date: eom(m), amount_cents: bal }])
    }
  }

  // ── True trial balances: a plain running total, income and expense restarting each January ─
  const truth: World['truth'] = new Map()
  const isPl = new Set(CHART.filter(([, t]) => t === 'income' || t === 'expense').map(([a]) => a))
  for (let ci = 0; ci < n; ci++) {
    const byMonth = new Map<string, Map<string, number>>()
    const bal = new Map<string, number>()
    const es = trueEntries.filter((e) => e.company === `c${ci}`)
    const apply = (xs: BookEntry[]) => { for (const e of xs) for (const l of e.lines) bal.set(l.account, (bal.get(l.account) ?? 0) + l.debit_cents - l.credit_cents) }
    apply(es.filter((e) => e.date < `${from}-01`))
    for (const m of months) {
      if (m.endsWith('-01')) for (const a of isPl) { const v = bal.get(a) ?? 0; if (v) { bal.set('Retained Earnings', (bal.get('Retained Earnings') ?? 0) + v); bal.set(a, 0) } }
      apply(es.filter((e) => e.date.startsWith(m)))
      byMonth.set(m, new Map([...bal].filter(([, v]) => v !== 0)))
    }
    truth.set(`c${ci}`, byMonth)
  }

  // ── Closed books: the truth with errors planted ───────────────────────────────────────────
  const closed: BookEntry[] = trueEntries.map((e) => ({ ...e, lines: e.lines.map((l) => ({ ...l })) }))
  const byId = new Map(closed.map((e) => [e.id, e]))
  const planted: Planted[] = []
  const touched = new Set<string>()
  const rate = opts.plantRate ?? 0.12
  const swap = (e: BookEntry, a: string, b: string) => { for (const l of e.lines) if (l.account === a) l.account = b }
  const drop = (ids: string[]) => { for (const x of ids) { const i = closed.findIndex((e) => e.id === x); if (i >= 0) closed.splice(i, 1) } }
  const mark = (detector: Detector, es: BookEntry[], amount: number, what: string, also: Detector[] = []) => { for (const e of es) touched.add(e.id); planted.push({ detector, company: es[0].company, month: es[0].date.slice(0, 7), entries: es.map((e) => e.id), amount_cents: amount, what, also }) }
  const dup = (e: BookEntry, sfx: string, days: number, change: (d: BookEntry) => void = () => {}) => { const d: BookEntry = { ...e, id: `${e.id}${sfx}`, date: [plus(e.date, days), lastDate].sort()[0], lines: e.lines.map((l) => ({ ...l })) }; change(d); closed.push(d); byId.set(d.id, d); return d }
  let k = 0
  for (const s of setups) {
    const c = s.id
    for (const t of tags.get(c)!) {
      const es = t.ids.map((x) => byId.get(x)).filter((e): e is BookEntry => !!e)
      if (es.length !== t.ids.length || es.some((e) => touched.has(e.id)) || !r.chance(rate * (t.tag === 'loan' ? 0.25 : t.tag === 'remit' ? 0.5 : 2.5))) continue
      const e = es[0]
      if (t.tag === 'distribution') {
        const vague = r.chance(0.25) && closed.some((x) => x !== e && x.company === c && x.name === e.name && x.lines.some((l) => l.account === 'Member Distributions'))
        if (vague) { e.memo = 'Payment'; e.lines.forEach((l) => { delete l.memo }) }
        swap(e, 'Member Distributions', r.pick(['Professional Fees', 'Repairs and Maintenance']))
        mark('distribution_as_expense', [e], e.lines[0].debit_cents, vague ? 'owner payment with a vague memo, in expense' : 'owner distribution in expense')
        if (!vague && r.chance(0.2)) { const d = dup(e, 'x', 2); mark('distribution_as_expense', [d], d.lines[0].debit_cents, 'the same distribution booked twice, in expense', ['duplicate_bill']); planted.push({ detector: 'duplicate_bill', company: c, month: d.date.slice(0, 7), entries: [e.id, d.id], amount_cents: d.lines[0].debit_cents, what: 'a distribution booked twice', also: [] }) }
      } else if (t.tag === 'deposit') {
        swap(e, 'Tenant Security Deposits', 'Rental Income')
        mark('deposit_as_income', [e], e.lines.find((l) => l.credit_cents)!.credit_cents, 'security deposit in rent', ['manager_disagrees'])
      } else if (t.tag === 'loan') {
        const acct = r.pick(['Repairs and Maintenance', 'Professional Fees'])
        const total = e.lines.filter((l) => l.debit_cents).reduce((a, l) => a + l.debit_cents, 0)
        if (r.chance(0.5)) {
          e.memo = r.pick(w.loan)
          const pay = e.lines.find((l) => l.credit_cents)!
          e.lines = [{ account: acct, debit_cents: total, credit_cents: 0 }, pay]
          mark('loan_in_operating_costs', [e], total, 'whole loan payment in operating costs', ['missing_recurring'])
        } else {
          const i = e.lines.find((l) => l.account === 'Mortgage Interest')!
          i.account = acct; i.memo = r.pick(w.interest); e.memo = 'Payment'
          mark('loan_in_operating_costs', [e], i.debit_cents, 'loan interest in operating costs', ['missing_recurring'])
        }
      } else if (t.tag === 'capital' || t.tag === 'progress') {
        for (const x of es) swap(x, 'Building Improvements', 'Repairs and Maintenance')
        const sum = es.reduce((a, x) => a + x.lines.filter((l) => l.debit_cents).reduce((q, l) => q + l.debit_cents, 0), 0)
        mark('capital_work_expensed', es, sum, t.tag === 'progress' ? 'one job expensed in three bills' : 'capital bill expensed', ['manager_disagrees'])
        if (t.tag === 'capital' && r.chance(0.3)) {
          const d = dup(e, 'x', 9, (x) => { x.num = x.num?.replace('INV-', 'INV 0') })
          touched.add(d.id)
          planted.push({ detector: 'duplicate_bill', company: c, month: d.date.slice(0, 7), entries: [e.id, d.id], amount_cents: sum, what: 'a capital bill expensed and booked twice', also: [] })
          planted.push({ detector: 'capital_work_expensed', company: c, month: d.date.slice(0, 7), entries: [d.id], amount_cents: sum, what: 'the second copy, also expensed', also: ['duplicate_bill'] })
        }
      } else if (t.tag === 'remit') {
        const m = e.memo.slice(-7)
        const mine = closed.filter((x) => x.company === c && x.date.slice(0, 7) === m && x.lines.some((l) => l.account === 'Cash Held by Manager') && x.id !== e.id && !x.memo.startsWith('Net remittance') && !x.memo.startsWith('Reserve'))
        if (s.basis !== 'cash' || mine.some((x) => touched.has(x.id) || x.lines.some((l) => l.account === 'Tenant Security Deposits')) || looks.some((l) => l.entries.some((x) => mine.some((q) => q.id === x)))) continue
        // Bills the manager paid are cash-basis checks here, so the whole month collapses into one line.
        drop(mine.map((x) => x.id))
        for (const x of mine) { touched.add(x.id); byId.delete(x.id) }
        swap(e, 'Cash Held by Manager', 'Rental Income')
        mark('manager_disagrees', [e], 0, 'only the net remittance booked, as rent', ['missing_recurring'])
        planted[planted.length - 1].month = m
      }
    }
    // Duplicates of ordinary bills
    const costs = closed.filter((e) => e.company === c && !touched.has(e.id) && /^Bill$|^Check$/.test(e.type ?? '') && /invoice INV/.test(e.memo) && !e.lines.some((l) => l.account === 'Prepaid Insurance'))
    for (const e of r.shuffle(costs).slice(0, Math.round(costs.length * rate * 0.15))) {
      const cents = e.lines.find((l) => l.debit_cents)!.debit_cents
      const viaMgr = s.managers!.length > 0 && !/Property tax|Property insurance/.test(e.memo)
      if (e.type === 'Bill' && r.chance(0.4)) {
        // The bill stays open and the check goes straight to expense.
        const pay = closed.find((x) => x.type === 'Bill Pmt -Check' && x.company === c && x.memo === e.memo)
        if (!pay) continue
        const cost = e.lines.find((l) => l.debit_cents)!.account
        swap(pay, 'Accounts Payable', cost)
        pay.type = 'Check'
        if (r.chance(0.5)) pay.memo = pay.memo.replace(/, invoice.*/, '')
        mark('duplicate_bill', [e, pay], cents, 'bill left open and its check booked to expense', viaMgr ? ['manager_disagrees'] : [])
      } else mark('duplicate_bill', [e, dup(e, 'd', r.int(1, 30), (d) => { if (r.chance(0.5)) { d.num = d.num?.replace('INV-', ''); d.memo = d.memo.replace('INV-', '#') } })], cents, 'one invoice entered twice', viaMgr ? ['manager_disagrees'] : [])
      // Keep the first entry's month as the reference for a pair.
      planted[planted.length - 1].month = byId.get(planted[planted.length - 1].entries[1])!.date.slice(0, 7)
    }
    // A monthly bill nobody booked
    for (const v of ['Greenleaf Grounds', 'Clover Lawncare', 'Voltaic Power Coop', 'Riverbend Electric']) {
      const mine = closed.filter((e) => e.company === c && e.name === v && !touched.has(e.id) && e.lines.some((l) => l.debit_cents && (l.account === 'Landscaping' || l.account === 'Utilities')))
      if (mine.length < 10 || !r.chance(rate * 3)) continue
      const e = mine[r.int(6, mine.length - 3)]
      const m = e.date.slice(0, 7)
      if (mine.filter((x) => x.date.startsWith(m)).length !== 1 || planted.some((p) => p.company === c && p.month === m)) continue
      const cents = e.lines.find((l) => l.debit_cents)!.debit_cents
      drop([e.id, ...closed.filter((x) => x.company === c && x.type === 'Bill Pmt -Check' && x.memo === e.memo).map((x) => x.id)])
      planted.push({ detector: 'missing_recurring', company: c, month: m, entries: [], amount_cents: cents, what: `${v} missing for a month`, also: ['manager_disagrees'] })
    }
    // A manager's cost booked at the wrong amount
    if (s.managers!.length) {
      const fees = closed.filter((e) => e.company === c && e.memo === 'Management fee' && !touched.has(e.id))
      for (const e of fees) if (r.chance(rate * 0.2) && !planted.some((p) => p.company === c && p.month === e.date.slice(0, 7))) {
        const off = r.int(1_000, 9_000) * (r.chance(0.5) ? 1 : -1)
        for (const l of e.lines) { if (l.debit_cents) l.debit_cents += off; else l.credit_cents += off }
        mark('manager_disagrees', [e], Math.abs(off), 'management fee booked at the wrong amount')
      }
    }
  }
  for (const x of xfers) if (r.chance(rate * 3)) {
    const [a, b] = x.ids.map((i) => byId.get(i)!)
    const i = looks.findIndex((l) => l.entries.includes(a.id))
    if (i >= 0) looks.splice(i, 1)
    if (k++ % 2) { drop([b.id]); mark('affiliate_transfer', [a], x.amount, 'one side of a transfer missing') } else {
      swap(b, 'Due to Affiliates', r.pick(['Rental Income', 'Other Income']))
      if (r.chance(0.3)) { b.name = ''; b.memo = 'Deposit' }
      mark('affiliate_transfer', [b, a], x.amount, 'transfer received booked as income')
    }
  }
  const live = new Set(closed.map((e) => e.id))
  const books = (entries: BookEntry[]): Books => ({ companies: setups.map((s) => ({ id: s.id, name: s.name, aliases: [], basis: s.basis, from, through, accounts: s.accounts, capitalize_over_cents: 500_000 })), entries })
  return {
    seed, setup: { format: 'rebuild-setup/1', through, companies: setups }, papers, truth, trueBooks: books(trueEntries), closedBooks: books(closed), planted,
    lookAlikes: looks.filter((l) => l.entries.length && l.entries.every((e) => live.has(e) && !touched.has(e))),
  }
}
export type { BookLine }
