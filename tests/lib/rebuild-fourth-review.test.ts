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
})
