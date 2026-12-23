// Fourth reading of the rebuild engine: what the fixes of the third one let through. Everything is invented.
import { describe, expect, it } from 'vitest'
import { SetupSchema, coverageMarkdown, rebuild } from '../../server/lib/rebuild'
import { bank, doc, held, kestrel, longReport, pl, run } from '../fixtures/rebuild-review-papers'

const NO_MANAGER = { managers: [] }
const owner = (d: string, n: number) => doc(`own-${d}`, 'owner_record', d, d, [{ type: 'owner_record', date: d, kind: 'contribution', amount_cents: n, description: 'Owner contribution' }])
const invoice = (id: string, vendor: string, d: string, n: number, category: string) => doc(id, 'invoice', d, d, [{ type: 'bill', vendor, invoice_no: id, date: d, amount_cents: n, category, description: 'work' }])
const grade = (x: ReturnType<typeof run>) => x.months.map((m) => m.grade)
const IN: [string, number, string] = ['2023-01-03', 900011, 'OWNER CONTRIBUTION']
const marlin = (over: object = {}) => ({ bank_accounts: [], managers: [{ key: 'marlin', name: 'Marlin Realty Mgmt', account: 'Held by Marlin', from: '2023-01', ...over }] })

describe('called proved, and was not', () => {
  it('a payment that names an invoice whose number begins like another one of the same amount', () => {
    const x = (text: string, a = 'A10') => run([owner('2023-01-03', 900011), invoice(a, 'Orchid Roofing', '2023-01-10', 50025, 'repairs'), invoice('A102', 'Orchid Roofing', '2023-01-12', 50025, 'water'), bank('2023-01', 0, [IN, ['2023-01-25', -50025, text]])], NO_MANAGER, '2023-01')
    expect(x('ACH ORCHID ROOFING INV A102').tb('2023-01')).toMatchObject({ Water: 50025 })
    expect(x('ACH ORCHID ROOFING INV A102').tb('2023-01')).not.toHaveProperty('Repairs')
    expect(x('ACH ORCHID ROOFING INVOICE A-10').tb('2023-01')).toMatchObject({ Repairs: 50025 })
    expect(grade(x('CHECK 777 ORCHID ROOFING INV A102', '777'))).toEqual(['not_proved']) // both numbers are printed
  })
  it('a payment that is one bill, or two others together, for different costs', () => {
    const x = (last: string, text = 'CHECK 7 ORCHID ROOFING') => run([owner('2023-01-03', 900011), invoice('B101', 'Orchid Roofing', '2023-01-08', 20000, 'repairs'), invoice('B102', 'Orchid Roofing', '2023-01-09', 30000, 'repairs'), invoice('B103', 'Orchid Roofing', '2023-01-10', 50000, last), bank('2023-01', 0, [IN, ['2023-01-25', -50000, text]])], NO_MANAGER, '2023-01')
    expect(grade(x('water'))).toEqual(['not_proved'])
    expect(x('water').unposted[0].reason).toMatch(/it could pay .*B103 \(water\) or .*B101 \(repairs\) and .*B102 \(repairs\)/)
    expect(grade(x('repairs'))).toEqual(['cent']) // the same cost either way
    expect(x('water', 'ACH ORCHID ROOFING INV B101 B102').tb('2023-01')).toMatchObject({ Repairs: 50000 })
  })
  it('a cost the manager reports in one category, when two bills of that amount are in two others', () => {
    const x = run([invoice('A101', 'Orchid Roofing', '2023-01-10', 50025, 'water'), invoice('A102', 'Orchid Roofing', '2023-01-11', 50025, 'fee'), pl('2023-01', [['rent', 100011]], {}, [held('2023-01', 0, 'opening'), { type: 'manager_payment', date: '2023-01-20', category: 'repairs', amount_cents: 50025, vendor: 'Orchid Roofing' }, held('2023-01', 49986)])], marlin(), '2023-01')
    // Three costs are possible, so the choice is named and not made.
    expect(grade(x)).toEqual(['not_proved'])
    for (const a of ['Repairs', 'Water', 'Fee']) expect(x.tb('2023-01')).not.toHaveProperty(a)
    expect(x.unposted.map((u) => u.reason).join()).toMatch(/it could pay .*A101 \(water\) or .*A102 \(fee\)/)
    expect(x.at('2023-01').corrections.map((k) => k.account)).toEqual(expect.arrayContaining(['Repairs', 'Water', 'Fee', 'Held by Marlin']))
  })
  it('the first or last month of a manager who reports twice a month and holds nothing between, when half of it is missing', () => {
    const half = (id: string, a: string, b: string) => doc(id, 'manager_statement', a, b, [{ type: 'manager_balance', when: 'opening', date: a, amount_cents: 0 }, { type: 'manager_receipt', date: a, category: 'rent', amount_cents: 100011 }, { type: 'manager_remittance', date: b, amount_cents: 100011, paid_to: 'member' }, { type: 'manager_balance', when: 'closing', date: b, amount_cents: 0 }], { subject: 'marlin' })
    const [h1, h2, h3, h4] = [half('h1', '2023-01-01', '2023-01-15'), half('h2', '2023-01-16', '2023-01-31'), half('h3', '2023-02-01', '2023-02-15'), half('h4', '2023-02-16', '2023-02-28')]
    expect(grade(run([h1, h2, h3, h4], marlin({ to: '2023-02' }), '2023-02'))).toEqual(['cent', 'cent'])
    expect(grade(run([h2, h3, h4], marlin({ to: '2023-02' }), '2023-02'))[0]).toBe('not_proved')
    expect(grade(run([h1, h2, h3], marlin({ to: '2023-02' }), '2023-02'))[1]).toBe('not_proved')
    // One report alone does not say how often they come.
    expect(grade(run([h2], marlin(), '2023-01'))).toEqual(['not_proved'])
  })
  it('a payment that is one bill, or three others that do not follow each other', () => {
    const b = (id: string, d: string, n: number, k: string) => invoice(id, 'Orchid Roofing', `2023-01-${d}`, n, k)
    const x = run([owner('2023-01-03', 900011), b('I101', '05', 10000, 'repairs'), b('I102', '06', 77700, 'fee'), b('I103', '07', 15000, 'repairs'), b('I104', '08', 66600, 'fee'), b('I105', '09', 25000, 'repairs'), b('I106', '10', 50000, 'water'), bank('2023-01', 0, [IN, ['2023-01-25', -50000, 'CHECK 7 ORCHID ROOFING']])], NO_MANAGER, '2023-01')
    expect(grade(x)).toEqual(['not_proved'])
  })
  it('a check that names nobody and fits one bill, or two of another payee', () => {
    const x = run([owner('2023-01-03', 900011), invoice('A101', 'Orchid Roofing', '2023-01-08', 50000, 'repairs'), invoice('B1', 'Fennel Waterworks', '2023-01-09', 20000, 'water'), invoice('B2', 'Fennel Waterworks', '2023-01-10', 30000, 'water'), bank('2023-01', 0, [IN, ['2023-01-25', -50000, 'CHECK 7']])], NO_MANAGER, '2023-01')
    expect(grade(x)).toEqual(['not_proved'])
    expect(x.unposted[0].reason).toMatch(/it could pay Orchid Roofing A101 \(repairs\) or Fennel Waterworks B1 \(water\) and Fennel Waterworks B2 \(water\)/)
  })
  describe('on the accrual basis, rent the manager billed every month but one', () => {
    const month = (m: string, billed: number, paid: number, before: number) => { const f = (type: string, amount_cents: number) => ({ type, date: `${m}-02`, category: 'rent', amount_cents, tenant: 'Lynx Tiles' }); return doc(`marlin-${m}`, 'manager_statement', `${m}-01`, new Date(Date.UTC(2023, +m.slice(5), 0)).toISOString().slice(0, 10), [held(m, before, 'opening'), ...(billed ? [f('manager_charge', billed)] : []), ...(paid ? [f('manager_receipt', paid)] : []), held(m, before + paid)], { subject: 'marlin' }) }
    const three = (billed: number, paid: number) => run([month('2023-01', 90011, 90011, 0), month('2023-02', billed, paid, 90011), month('2023-03', 90011, 90011, 90011 + paid)], { ...marlin(), basis: 'accrual' }, '2023-03')
    it.each([['skipped', 0], ['misread', 180011]])('%s, while the tenant paid as always', (_, billed) => {
      const x = three(billed, 90011)
      expect(grade(x)).toEqual(['cent', 'not_proved', 'not_proved'])
      expect(x.gapList.map((g) => g.paper).join()).toMatch(/Lynx Tiles/)
      expect(x.at('2023-02').corrections.map((k) => k.account)).toEqual(expect.arrayContaining(['AR', 'Rent']))
    })
    it('in its first month too, by the two that follow', () => {
      const x = run([month('2023-01', 180011, 90011, 0), month('2023-02', 90011, 90011, 90011), month('2023-03', 90011, 90011, 180022)], { ...marlin(), basis: 'accrual' }, '2023-03')
      expect(grade(x)[0]).toBe('not_proved')
      expect(x.gapList.map((g) => g.paper).join()).toMatch(/it was read as \$1,800\.11, and the tenant was billed \$900\.11 in the two months after/)
      // A rent that goes up while the tenant still pays the old one is no misreading.
      expect(grade(run([month('2023-01', 90011, 90011, 0), month('2023-02', 95011, 90011, 90011), month('2023-03', 95011, 95011, 180022)], { ...marlin(), basis: 'accrual' }, '2023-03'))).toEqual(['cent', 'cent', 'cent'])
    })
    it('and says nothing when the bill is as always, or a changed bill was paid as billed', () => {
      expect(grade(three(90011, 0))).toEqual(['cent', 'cent', 'cent'])
      expect(grade(three(45005, 45005))).toEqual(['cent', 'cent', 'cent'])
    })
  })
})

describe('right, and called not proved', () => {
  it('two payments of one amount in one month, for two bills: which paid which does not matter', () => {
    const x = (second: string) => run([owner('2023-01-03', 900011), invoice('C101', 'Orchid Roofing', '2023-01-08', 20000, 'repairs'), invoice('C102', 'Orchid Roofing', '2023-01-09', 20000, 'water'),
      bank('2023-01', 0, [IN, ['2023-01-20', -20000, 'CHECK 7 ORCHID ROOFING'], ...(second < '2023-02' ? [[second, -20000, 'CHECK 8 ORCHID ROOFING'] as [string, number, string]] : [])]), bank('2023-02', second < '2023-02' ? 860011 : 880011, second < '2023-02' ? [] : [[second, -20000, 'CHECK 8 ORCHID ROOFING']])], NO_MANAGER, '2023-02')
    expect(grade(x('2023-01-25'))).toEqual(['cent', 'cent'])
    expect(x('2023-01-25').tb('2023-01')).toMatchObject({ Repairs: 20000, Water: 20000 })
    expect(grade(x('2023-02-05'))[0]).toBe('not_proved') // January holds one of the two costs, and nothing says which
  })
})

describe('managers who each have their own buildings', () => {
  const two = (over: { a?: object[]; b?: object[] } = {}) => ({
    bank_accounts: [], properties: [{ key: 'north', name: 'North yard', from: '2023-01' }, { key: 'south', name: 'South yard', from: '2023-01' }],
    managers: [{ key: 'marlin', name: 'Marlin Realty Mgmt', account: 'Held by Marlin', from: '2023-01', properties: over.a ?? [{ key: 'north' }] }, { key: 'pike', name: 'Pike Leasing', account: 'Escrow', from: '2023-01', properties: over.b ?? [{ key: 'south' }] }],
  }) as never
  const rep = (who: string, m: string, building: string | null, open: number, n: number) => pl(m, [['rent', n]], { id: `${who}-${m}-${building}`, subject: who, ...(building ? { properties: [building] } : {}) }, [held(m, open, 'opening'), held(m, open + n)])
  it('are each complete with the reports for their own', () => {
    const x = run([rep('marlin', '2023-01', 'north', 0, 100011), rep('pike', '2023-01', 'south', 0, 50011)], two(), '2023-01')
    expect(grade(x)).toEqual(['cent'])
    expect(x.at('2023-01').accounts.filter((a) => a.grade === 'cent').map((a) => a.account)).toEqual(expect.arrayContaining(['Held by Marlin', 'Escrow']))
    // Without the setup field nothing says that a building is not missing.
    expect(grade(run([rep('marlin', '2023-01', 'north', 0, 100011), rep('pike', '2023-01', 'south', 0, 50011)], { ...(two() as object), managers: (two() as { managers: object[] }).managers.map((m) => ({ ...m, properties: undefined })) } as never, '2023-01'))).toEqual(['not_proved'])
  })
  it('and a building one of them did not report is missing by name', () => {
    const x = run([rep('marlin', '2023-01', 'north', 0, 100011), rep('pike', '2023-01', 'south', 0, 50011)], two({ a: [{ key: 'north' }, { key: 'south' }], b: [{ key: 'south' }] }), '2023-01')
    expect(grade(x)).toEqual(['not_proved'])
    expect(x.at('2023-01').needs.find((n) => n.subject === 'marlin')).toMatchObject({ status: 'partial', detail: 'nothing covers property south' })
  })
  it('a building that changes hands is asked of each one for its own months only', () => {
    const over = two({ a: [{ key: 'north' }, { key: 'south', to: '2023-01' }], b: [{ key: 'south', from: '2023-02' }] }) as { managers: { from: string }[] }
    over.managers[1].from = '2023-02'
    const all = [rep('marlin', '2023-01', 'north', 0, 100011), rep('marlin', '2023-01', 'south', 0, 50011), rep('marlin', '2023-02', 'north', 100011, 100011), rep('pike', '2023-02', 'south', 0, 50011)]
    const feb = pl('2023-02', [['rent', 100011]], { id: 'marlin-2023-02-north', properties: ['north'] }, [held('2023-02', 150022, 'opening'), held('2023-02', 250033)])
    expect(grade(run([all[0], all[1], feb, all[3]], over as never, '2023-02'))).toEqual(['cent', 'cent'])
    expect(grade(run([all[0], feb, all[3]], over as never, '2023-02'))[0]).toBe('not_proved')
  })
  it('a report for a building its manager does not have is refused, and so is a building the setup does not list', () => {
    expect(run([rep('marlin', '2023-01', 'south', 0, 1011)], two(), '2023-01').rejected[0].problems[0]).toMatch(/marlin does not manage property "south" in these months/)
    expect(() => run([], two({ a: [{ key: 'east' }] }), '2023-01')).toThrow(/manager marlin lists property "east", which is not one of the company's/)
  })
})

describe('leasing commissions and their terms', () => {
  const over = { managers: [], leasing_commissions: { categories: ['lc'], asset: 'Escrow', expense: 'Fee' }, categories: { rent: 'Rent', repairs: 'Repairs', fee: 'Fee', lc: 'Escrow' } }
  const term = (id: string, from: string, to: string) => doc(id, 'lease', from, to, [{ type: 'lease_term', tenant: 'Lynx Tiles', from, to }])
  const fee = (more: object = {}) => doc('C1', 'invoice', '2023-01-12', '2023-01-12', [{ type: 'bill', vendor: 'Fennel Brokerage', invoice_no: 'C1', date: '2023-01-12', amount_cents: 360036, category: 'lc', description: 'Renewal commission', tenant: 'Lynx Tiles', ...more }])
  const go = (papers: Parameters<typeof run>[0], through = '2024-03') => run([owner('2023-01-03', 900011), bank('2023-01', 0, [IN, ['2023-01-25', -360036, 'CHECK 7 FENNEL BROKERAGE']]), ...papers], over, through)
  it('a renewal signed more than a year ahead is spread over the renewed term when the lease names it, or the invoice does', () => {
    for (const x of [go([fee(), term('L1', '2020-02-01', '2024-01-31'), term('L2', '2024-02-01', '2027-01-31')]), go([fee(), term('L2', '2024-02-01', '2027-01-31')]), go([fee({ service_from: '2024-02-01', service_to: '2027-01-31' })]),
      go([fee({ service_from: '2024-02-01', service_to: '2027-01-31' }), term('L1', '2022-06-01', '2024-01-31'), term('L2', '2024-02-01', '2027-01-31')])]) {
      expect(x.commissions).toEqual([])
      expect(x.tb('2024-01')).toMatchObject({ Escrow: 360036 })
      expect(x.tb('2024-03')).toMatchObject({ Escrow: 340034, Fee: 20002 })
    }
  })
  it('and waits when nothing says which of two terms it is for', () => {
    expect(go([fee(), term('L2', '2024-02-01', '2027-01-31'), term('L3', '2027-02-01', '2030-01-31')]).commissions[0].needs).toMatch(/which of Lynx Tiles's leases/)
    expect(go([fee(), term('L1', '2020-02-01', '2024-01-31')]).commissions[0].needs).toMatch(/the renewal or amendment/)
  })
  it('a term that starts in mid-month counts the part-month as a full one, and says that this is assumed', () => {
    // January 15 2023 to December 31 2024 is 24 months, 15001.50 each.
    const x = go([fee(), term('L', '2023-01-15', '2024-12-31')], '2024-12')
    expect(x.commissions).toEqual([])
    expect(x.tb('2023-01')).toMatchObject({ Fee: 15002 })
    expect(x.tb('2024-12')).not.toHaveProperty('Escrow')
    expect(x.partMonths).toMatchObject([{ tenant: 'Lynx Tiles', from: '2023-01-15', to: '2024-12-31' }])
    expect(x.at('2023-01').accounts.find((a) => a.account === 'Fee')!.why).toMatch(/part-month as a full one, an assumption for the CPA/)
    expect(coverageMarkdown(x.setup, x, x.months)).toMatch(/start or end in mid-month[\s\S]*ASSUMPTION[\s\S]*Lynx Tiles, 2023-01-15 to 2024-12-31/)
    // The 15th to the 14th is assumed the same way; the 1st to the end of a month is not.
    expect(go([fee(), term('L', '2023-01-15', '2025-01-14')]).partMonths).toHaveLength(1)
    expect(go([fee(), term('L', '2023-01-01', '2024-12-31')]).partMonths).toEqual([])
    // Under a year it is a cost at once, whatever its days.
    const short = go([fee(), term('L', '2023-01-15', '2023-12-31')], '2023-12')
    expect(short.tb('2023-01')).toMatchObject({ Fee: 360036 })
    expect(short.partMonths).toEqual([])
  })
  it('a lease that ends early takes what is left of its commission with it, and its rent stops', () => {
    const end = (id: string, date: string) => doc(id, 'lease', date, date, [{ type: 'lease_end', tenant: 'Lynx Tiles', date }])
    const x = go([fee(), term('L', '2023-01-01', '2025-12-31'), end('T', '2023-06-20')], '2023-12')
    expect(x.tb('2023-05')).toMatchObject({ Fee: 50005, Escrow: 310031 })
    expect(x.tb('2023-06')).toMatchObject({ Fee: 360036 })
    expect(x.tb('2023-06')).not.toHaveProperty('Escrow')
    expect(x.entries.find((e) => e.date === '2023-06-20')!.memo).toMatch(/what was left when the lease ended/)
    const two = go([fee(), term('L', '2023-01-01', '2025-12-31'), end('T', '2023-06-20'), end('U', '2023-08-20')], '2023-12')
    expect(two.conflicts.map((k) => k.kind)).toContain('two_lease_ends')
    const rent = doc('R', 'lease', '2023-01-01', '2025-12-31', [{ type: 'lease_charge', tenant: 'Lynx Tiles', category: 'rent', from: '2023-01-01', to: '2025-12-31', monthly_cents: 10000 }])
    expect(run([rent, end('T', '2023-02-20')], { ...NO_MANAGER, basis: 'accrual' }, '2023-04').tb('2023-04')).toMatchObject({ Rent: -20000 })
  })
})

describe('papers that say one thing twice, or share a name', () => {
  it('escrow the manager pays is the deposit the lender\'s history shows', () => {
    const over = { bank_accounts: [], loans: [{ key: 'n', lender: 'Fernhill Bank', principal_account: 'Mortgage', escrow_account: 'Escrow', from: '2023-01' }] }
    const pay = (category: string, amount_cents: number) => ({ type: 'manager_payment', date: '2023-01-30', category, amount_cents, vendor: 'Fernhill Bank' })
    const m1 = pl('2023-01', [['rent', 100011]], {}, [held('2023-01', 0, 'opening'), pay('escrow.n', 20011), held('2023-01', 80000)])
    const m2 = pl('2023-02', [['rent', 100011]], {}, [held('2023-02', 80000, 'opening'), held('2023-02', 180011)])
    const history = doc('h', 'loan_statement', '2023-01-01', '2023-02-28', [{ type: 'loan_balance', date: '2023-01-31', escrow_cents: 0 }, { type: 'escrow_deposit', date: '2023-02-02', amount_cents: 20011 }, { type: 'loan_balance', date: '2023-02-28', escrow_cents: 20011 }], { subject: 'n' })
    const x = run([m1, m2, history], over, '2023-02')
    expect(x.unposted).toEqual([])
    expect(x.notUsed.find((u) => u.fact === 'h:r2')?.reason).toMatch(/the manager's report already states this deposit/)
    expect(x.tb('2023-02')).toMatchObject({ Escrow: 20011, 'Held by Marlin': 180011 })
    expect(x.tieouts.filter((t) => t.what === 'loan escrow').map((t) => t.unexplained_cents)).toEqual([0, 0])
    // Another amount is another deposit.
    const other = { ...history, facts: history.facts.map((f) => (f.type === 'escrow_deposit' ? { ...f, amount_cents: 20012, source: { ...f.source, quote: 'escrow 200.12' } } : f)) } as typeof history
    expect(run([m1, m2, other], over, '2023-02').unposted.map((u) => u.amount_cents)).toEqual([20012])
  })
  it('a second paper with an id already used says whose the first one is', () => {
    const setup = SetupSchema.parse({ format: 'rebuild-setup/1', through: '2023-01', companies: [kestrel(NO_MANAGER), kestrel({ ...NO_MANAGER, id: 'osprey', name: 'Osprey Yard LLC' })] })
    const r = rebuild(setup, [bank('2023-01', 0, []), { ...bank('2023-01', 0, []), company: 'osprey' }], [], '2024-12-31')
    expect(r.rejected.map((p) => [p.company, p.problems])).toEqual([['osprey', ['its id chk-2023-01 is already used by chk-2023-01.pdf of company kestrel; ids must differ across all companies in the folder, so give this paper another id']]])
  })
})

describe('a wrong balance nothing named', () => {
  it('two lines skipped on one opening sheet: the accounts it does not show are named', () => {
    const o = (account: string, side: string, amount_cents: number) => ({ type: 'opening_line', date: '2022-12-31', account, side, amount_cents })
    const x = run([doc('o', 'opening_balance', '2022-12-31', '2022-12-31', [o('Checking', 'debit', 50005), o('Capital', 'credit', 950005)])], NO_MANAGER, '2023-01')
    const named = x.at('2023-01').corrections.map((k) => k.account)
    expect(named).toEqual(expect.arrayContaining(['Escrow', 'Mortgage', 'Deposits']))
    expect(named).not.toContain('Rent')
    expect(x.at('2023-01').unplaced.map((u) => u.amount_cents)).toEqual([900000])
  })
  it('the cost on an unreadable invoice, in a category no other bill has', () => {
    const x = run([owner('2023-01-03', 900011), bank('2023-01', 0, [IN]), invoice('A1', 'Orchid Roofing', '2023-01-05', 5005, 'repairs'), { ...invoice('A2', 'Fennel Waterworks', '2023-01-06', 5005, 'water'), status: 'unreadable', facts: [], note: 'the scan is black' }], { ...NO_MANAGER, basis: 'accrual' }, '2023-01')
    expect(x.at('2023-01').corrections.map((k) => k.account)).toContain('Water')
  })
  it('rent of a missing month, when a later month of the same year report was misread', () => {
    const m = (k: string, open: number, close: number) => pl(k, [['rent', 100011]], {}, [held(k, open, 'opening'), held(k, close)])
    const year = longReport('y', '2023-01-01', '2023-04-30', [['rent', 400044]])
    // February is not here, and April's opening balance was misread.
    const x = run([m('2023-01', 0, 100011), m('2023-03', 200022, 300033), m('2023-04', 390033, 400044), year], marlin(), '2023-04')
    for (const k of ['2023-02', '2023-03', '2023-04']) expect(x.at(k).corrections.map((q) => q.account)).toContain('Rent')
  })
})

describe('what real papers asked for', () => {
  const cash = (amount_cents: number) => [['site', 'debit'], ['cash', 'credit']].map(([category, side]) => ({ type: 'closing_line', entry: 'b', date: '2023-01-20', category, side, amount_cents, description: category }))
  const over = { ...NO_MANAGER, roles: { retained_earnings: 'RE', closing_deposits: 'AR', contributions: 'Capital', distributions: 'Draws' }, categories: { site: 'Escrow', repairs: 'Repairs' } }
  it('"funds wired" on the day of a closing, for its exact amount, is its money when nothing else fits', () => {
    const go = (more: Parameters<typeof run>[0] = [], text = 'FUNDS WIRED') => run([owner('2023-01-03', 900011), bank('2023-01', 0, [IN, ['2023-01-20', -500050, text]]), doc('c', 'closing_statement', '2023-01-20', '2023-01-20', cash(500050)), ...more], over, '2023-01')
    expect(grade(go())).toEqual(['cent'])
    expect(go().tb('2023-01')).toMatchObject({ Escrow: 500050 })
    const either = go([invoice('Z101', 'Orchid Roofing', '2023-01-15', 500050, 'repairs')])
    expect(grade(either)).toEqual(['not_proved'])
    expect(either.unposted.map((u) => u.reason).join()).toMatch(/more than one paper could explain this line/)
    expect(grade(go([], 'WIRE HERON FENCING'))).toEqual(['not_proved']) // it names somebody else
  })
  it('two companies whose names differ only by initials are told apart', () => {
    const chart = { ...NO_MANAGER, accounts: [...kestrel().accounts, { name: 'Due from', type: 'asset' as const }, { name: 'Due to', type: 'liability' as const }], roles: { ...kestrel().roles, due_from_affiliates: 'Due from', due_to_affiliates: 'Due to' } }
    const go = (text: string) => rebuild(SetupSchema.parse({ format: 'rebuild-setup/1', through: '2023-01', companies: [kestrel(chart), kestrel({ ...chart, id: 'ab', name: 'A B Heron Yard LLC' }), kestrel({ ...chart, id: 'cb', name: 'C. B. Heron Yard LLC' })] }), [bank('2023-01', 900011, [['2023-01-20', -5005, text]])], [], '2024-12-31').entries.map((e) => e.memo)
    expect(go('TRANSFER TO C B HERON YARD')).toEqual([expect.stringContaining('C. B. Heron Yard LLC')])
    expect(go('TRANSFER TO AB HERON YARD')).toEqual([expect.stringContaining('A B Heron Yard LLC')])
    expect(go('TRANSFER TO HERON YARD')).toEqual([]) // it does not say which
  })
  it('a mortgage the manager pays in one amount is split by the schedule, and is not proved by it', () => {
    const loans = { bank_accounts: [], loans: [{ key: 'n', lender: 'Fernhill Bank', principal_account: 'Mortgage', escrow_account: 'Escrow', from: '2023-01' }], categories: { rent: 'Rent', debt: 'Interest' } }
    const plan = doc('plan', 'amortization_schedule', '2023-01-01', '2023-12-31', [{ type: 'scheduled_payment', date: '2023-01-15', total_cents: 30030, principal_cents: 10010, interest_cents: 20020 }, { type: 'scheduled_payment', date: '2023-02-15', total_cents: 30030, principal_cents: 10020, interest_cents: 20010 }], { subject: 'n' })
    const paid = (n: number, more: object = {}, over: Record<string, unknown> = {}) => pl('2023-01', [['rent', 100000]], over, [held('2023-01', 0, 'opening'), { type: 'manager_payment', category: 'debt', amount_cents: n, period: { from: '2023-01-01', to: '2023-01-31' }, ...more }, held('2023-01', 100000 - n)])
    const x = run([paid(30030), plan], loans, '2023-01')
    expect(x.tb('2023-01')).toMatchObject({ Mortgage: 10010, Interest: 20020 })
    expect(x.entries.find((e) => e.kind === 'loan_payment')!.match).toMatch(/expected, not a statement/)
    expect(grade(x)).toEqual(['not_proved'])
    // With escrow from the lender's history, and in whole dollars.
    const history = doc('h', 'loan_statement', '2023-01-01', '2023-01-31', [{ type: 'escrow_deposit', date: '2023-01-16', amount_cents: 5005 }], { subject: 'n' })
    const y = run([paid(35035, { vendor: 'Fernhill Bank' }), plan, history], loans, '2023-01')
    expect(y.tb('2023-01')).toMatchObject({ Mortgage: 10010, Interest: 20020, Escrow: 5005 })
    expect(y.unposted).toEqual([])
    const z = run([paid(30000, {}, { amounts: 'whole_dollars' }), plan], loans, '2023-01')
    expect(z.tb('2023-01')).toMatchObject({ Mortgage: 10010, Interest: 20020 })
    // The next statement's balance agrees: the payment is counted once.
    const opening = doc('o', 'opening_balance', '2022-12-31', '2022-12-31', [['Escrow', 'debit', 900000], ['Mortgage', 'credit', 900000]].map(([account, side, amount_cents]) => ({ type: 'opening_line', date: '2022-12-31', account, side, amount_cents })) as never)
    const balance = doc('s', 'loan_statement', '2023-01-31', '2023-01-31', [{ type: 'loan_balance', date: '2023-01-31', principal_cents: 889990 }], { subject: 'n' })
    const t = run([opening, paid(30030, { category: 'loan.n' }), plan, balance], loans, '2023-01')
    expect(t.tb('2023-01')).toMatchObject({ Mortgage: -889990, Interest: 20020 })
    expect(t.tieouts.find((k) => k.what === 'loan principal')).toMatchObject({ unexplained_cents: 0, waiting_cents: 0 })
    // An amount the schedule does not expect stays where the report puts it.
    expect(run([paid(30130), plan], loans, '2023-01').tb('2023-01')).not.toHaveProperty('Mortgage')
  })
})
