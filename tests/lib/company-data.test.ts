import { describe, expect, it } from 'vitest'
import { forbiddenNumber, readCell, readFiles } from '../../server/lib/company-data/files'
import { nameKey, nearName, nearPlace, placeKey, sameName, unitKey, unitPart } from '../../server/lib/company-data/match'
import { rentFromFiles } from '../../server/lib/company-data/lease-rent'
import { csv } from '../fixtures/company-data'

describe('names as papers spell them', () => {
  it.each([['Acme Supply, L.L.C.', 'ACME SUPPLY LLC'], ['The Acme Supply Co.', 'Acme Supply Company'], ['Smith & Sons', 'Smith and Sons'], ["O'Dell's", 'ODells'], ['Café Uno', 'CAFE UNO'], ['Acme Supply', 'Acme Supply, Inc.']])('%s is %s', (a, b) => {
    expect(sameName(nameKey(a), nameKey(b))).toBe(true)
  })
  it('two different legal endings are not one company, only alike', () => {
    expect(sameName(nameKey('Maple LLC'), nameKey('Maple Inc'))).toBe(false)
    expect(nearName(nameKey('Maple LLC'), nameKey('Maple Inc'))).toBe(true)
  })
  it.each([['Holdings I LLC', 'Holdings II LLC'], ['Acme Supplies', 'Acme Supply']])('%s is only like %s', (a, b) => {
    expect(sameName(nameKey(a), nameKey(b))).toBe(false)
    expect(nearName(nameKey(a), nameKey(b))).toBe(true)
  })
  it('street words', () => {
    expect(placeKey('1200 North Fifth Street')).toBe(placeKey('1200 N. 5th St.'))
    expect(placeKey('100 Main St')).not.toBe(placeKey('1000 Main St'))
    expect(nearPlace(placeKey('100 Main St'), placeKey('1000 Main St'))).toBe(false)
    expect(nearPlace(placeKey('100-120 Main St'), placeKey('100 Main Street'))).toBe(true)
    expect(nearPlace(placeKey('100 Main St'), placeKey('100 Oak St'))).toBe(false)
  })
  it('units', () => {
    for (const s of ['Suite 101', '#101', 'Unit 101', '101', 'STE. 101']) expect(unitKey(s)).toBe('101')
    expect(unitKey('101-A')).toBe(unitKey('101a'))
    expect(unitKey('1-11')).not.toBe(unitKey('111'))
    expect(unitKey('11-1')).not.toBe(unitKey('111'))
    expect(unitPart('101', '101a')).toBe(true)
    expect(unitPart('10', '101')).toBe(false)
  })
})

describe('numbers that are never stored', () => {
  it.each(['123-45-6789', 'SSN 123456789', '123 45 6789', '12-3456789', 'EIN: 12 3456789', '123456789', 'acct 00123456', 'Account no. 12345678', 'routing 021000021', '4111 1111 1111 1111', '4111-1111-1111-1111', '１２３-４５-６７８９', '123\u200b-45-6789', '123–45–6789'])('refuses %s', (s) => {
    expect(forbiddenNumber(s, 'quote')).not.toBeNull()
  })
  it.each(['502-555-1234', '(502) 555-1234 502-555-9999', '43215-1234', '2021-01-01 2025-12-31', '$125000000', 'account ending 1234', 'Lease dated 2021-01-01, $1,234.56', 'Suite 101-105', 'policy ending 77AB'])('allows %s', (s) => {
    expect(forbiddenNumber(s, 'quote')).toBeNull()
  })
  it('a parcel number may look like one, in its own column and in the quote that proves it', () => {
    expect(forbiddenNumber('12-3456789', 'parcel')).toBeNull()
    expect(forbiddenNumber('Parcel 12-3456789', 'quote', ['12-3456789'])).toBeNull()
    expect(forbiddenNumber('EIN 12-3456789', 'parcel')).not.toBeNull()
  })
  it('names the row and column, never the number', () => {
    const r = readFiles([{ name: 'vendors.csv', text: csv([{ vendor: 'Example', address: '1 Main St, SSN 123-45-6789' }]) }], ['zzyzx'])
    expect(r.rows.vendors).toEqual([])
    expect(r.refused).toHaveLength(1)
    expect(JSON.stringify(r)).not.toMatch(/6789/)
  })
})

describe('cells', () => {
  it.each([['1,234.56', 123456], ['$1234.5', 123450], ['0', 0], ['2083.330', 208333]])('money %s', (s, v) => { expect(readCell(s, 'money')).toEqual({ value: v }) })
  it.each(['-5', '(5.00)', '2083.333', '1.234,56', '1e3', '12/5'])('refuses money %s', (s) => { expect(readCell(s, 'money')).toHaveProperty('problem') })
  it.each(['2026-02-30', '1/2/2026', '26-01-01', '0001-01-01'])('refuses date %s', (s) => { expect(readCell(s, 'date')).toHaveProperty('problem') })
  it('unreadable is blank, not a value', () => { expect(readCell('unreadable', 'money')).toEqual({ value: null }) })
  it('a confidential name anywhere stops everything and is not repeated', () => {
    const r = readFiles([{ name: 'vendors.csv', text: csv([{ vendor: 'Example', notes: 'Blue-Heron Quarry deal' }]) }], ['blue heron'])
    expect(r.blocking).toHaveLength(1)
    expect(JSON.stringify(r)).not.toMatch(/heron/i)
  })
  it('a comma that split a value is caught', () => {
    expect(readFiles([{ name: 'vendors.csv', text: 'vendor,address\nExample,1 Main St, Testville' }], ['zzyzx']).refused[0].problem).toMatch(/more cells/)
  })
  it('a missing column stops the load', () => {
    expect(readFiles([{ name: 'leases.csv', text: 'lease_key,tenant\na,b' }], ['zzyzx']).blocking[0]).toMatch(/no column named/)
  })
})

describe('rent from the files', () => {
  type S = [string, string | null, number]
  const at = (steps: S[], base: number | null = 100, settled = false, end = '2028-12-31') => rentFromFiles(steps.map(([from, to, cents]) => ({ from, to, cents })), base, '2027-01-01', end, '2026-12-22', settled)
  const segs = (r: ReturnType<typeof at>) => ('problem' in r ? r.problem : r.segs.map((x) => [x.from, x.to, x.cents]))
  const warned = (r: ReturnType<typeof at>) => ('problem' in r ? -1 : r.warnings.length)
  it('one rent for the whole term', () => { expect(segs(at([]))).toEqual([['2027-01-01', '2028-12-31', 100]]) })
  it('steps, the last to the end, with nothing to warn about', () => {
    const r = at([['2025-01-01', '2027-06-30', 100], ['2027-07-01', null, 110]])
    expect([segs(r), warned(r)]).toEqual([[['2027-01-01', '2027-06-30', 100], ['2027-07-01', '2028-12-31', 110]], 0])
  })
  it.each<[string, S[], [string, string, number][]]>([
    ['today’s rent holds until the first step to come', [['2027-07-01', null, 110]], [['2027-01-01', '2027-06-30', 100], ['2027-07-01', '2028-12-31', 110]]],
    ['a hole is filled by the rent before it', [['2026-01-01', '2027-03-31', 100], ['2027-05-01', null, 110]], [['2027-01-01', '2027-04-30', 100], ['2027-05-01', '2028-12-31', 110]]],
    ['the last step carries on', [['2026-01-01', '2027-12-31', 100]], [['2027-01-01', '2028-12-31', 100]]],
    ['steps that ended already leave the lease row’s rent', [['2024-01-01', '2025-12-31', 90]], [['2027-01-01', '2028-12-31', 100]]],
    ['of two that overlap later, the later one', [['2026-01-01', '2027-12-31', 100], ['2027-12-01', null, 110]], [['2027-01-01', '2027-11-30', 100], ['2027-12-01', '2028-12-31', 110]]],
    ['two rents from one later day use neither', [['2026-01-01', null, 100], ['2027-12-01', null, 110], ['2027-12-01', null, 120]], [['2027-01-01', '2028-12-31', 100]]],
  ])('%s', (_, steps, want) => {
    const r = at(steps)
    expect(segs(r)).toEqual(want)
    // Silent only where the lease row itself says what today's rent is.
    expect(warned(r) > 0).toBe(steps[0][1] !== '2025-12-31')
  })
  it('a rent unclear today holds the lease back, unless somebody weighed it', () => {
    expect(at([['2026-01-01', null, 105]])).toHaveProperty('problem')
    expect(at([['2026-01-01', '2027-12-31', 105], ['2026-06-01', '2027-12-31', 110]], null)).toHaveProperty('problem')
    expect(segs(at([['2026-01-01', '2027-06-30', 105], ['2027-07-01', null, 110]], 100, true))).toEqual([['2027-01-01', '2027-06-30', 100], ['2027-07-01', '2028-12-31', 110]])
  })
  it('no rent is not zero rent', () => { expect(at([], null)).toHaveProperty('problem'); expect(at([['2027-07-01', null, 110]], null)).toHaveProperty('problem') })
})
