// Fourth reading of the rebuild engine: what the fixes of the third one let through. Everything is invented.
import { describe, expect, it } from 'vitest'
import { bank, doc, held, pl, run } from '../fixtures/rebuild-review-papers'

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
  describe('on the accrual basis, rent the manager billed every month but one', () => {
    const month = (m: string, billed: number, paid: number, before: number) => { const f = (type: string, amount_cents: number) => ({ type, date: `${m}-02`, category: 'rent', amount_cents, tenant: 'Lynx Tiles' }); return doc(`marlin-${m}`, 'manager_statement', `${m}-01`, new Date(Date.UTC(2023, +m.slice(5), 0)).toISOString().slice(0, 10), [held(m, before, 'opening'), ...(billed ? [f('manager_charge', billed)] : []), ...(paid ? [f('manager_receipt', paid)] : []), held(m, before + paid)], { subject: 'marlin' }) }
    const three = (billed: number, paid: number) => run([month('2023-01', 90011, 90011, 0), month('2023-02', billed, paid, 90011), month('2023-03', 90011, 90011, 90011 + paid)], { ...marlin(), basis: 'accrual' }, '2023-03')
    it.each([['skipped', 0], ['misread', 180011]])('%s, while the tenant paid as always', (_, billed) => {
      const x = three(billed, 90011)
      expect(grade(x)).toEqual(['cent', 'not_proved', 'not_proved'])
      expect(x.gapList.map((g) => g.paper).join()).toMatch(/Lynx Tiles/)
      expect(x.at('2023-02').corrections.map((k) => k.account)).toEqual(expect.arrayContaining(['AR', 'Rent']))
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
