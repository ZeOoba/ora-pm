import { describe, expect, it } from 'vitest'
import { compareToLeases, DepositEventSchema, openingHash, planOpening, withRunning, type LeaseInfo } from '../../server/lib/deposits'

const id = (n: number) => `11110000-0000-4000-8000-${String(n).padStart(12, '0')}`
const lease = (n: number, stated: number, status = 'active'): LeaseInfo => ({ lease_id: id(n), tenant: `Tenant ${n}`, suite: String(n), property: 'Sample Park', status, stated_cents: stated })
const bal = (n: number, held: number, uncollected = 0) => ({ lease_id: id(n), held_cents: held, uncollected_cents: uncollected, available_cents: held - uncollected })

describe('compareToLeases', () => {
  it('compares collected money, not billed, with the stated deposit', () => {
    const rows = compareToLeases([lease(1, 5000), lease(2, 5000), lease(3, 0), lease(4, 5000), lease(5, 0), lease(6, 700, 'expired'), lease(7, 700, 'terminated')],
      [bal(1, 5000), bal(2, 5000, 2000), bal(3, 100), bal(6, 700)])
    expect(rows.map((r) => [r.lease_id, r.difference_cents, r.status])).toEqual([
      [id(1), 0, 'match'], [id(2), -2000, 'short'], [id(3), 100, 'over'], [id(4), -5000, 'short'], [id(6), 700, 'ended_holding'], [id(7), 0, 'closed'],
    ])
  })
  it('refuses to hide money on a lease it did not load', () => {
    expect(() => compareToLeases([lease(1, 0)], [bal(9, 1)])).toThrow(/not loaded/)
  })
})

describe('planOpening', () => {
  const leases = new Map([lease(1, 0), lease(2, 0)].map((l) => [l.lease_id, l]))
  const o = { openingCents: 8000, alreadyMatchedCents: 0, exact: true, hasList: false }
  const rows = (a: number, b: number) => [{ lease_id: id(1), cents: a }, { lease_id: id(2), cents: b }]
  it('needs the exact opening balance', () => {
    expect(planOpening(rows(5000, 3000), leases, o)).toMatchObject({ errors: [], warnings: [], difference_cents: 0 })
    expect(planOpening(rows(5000, 2999), leases, o)).toMatchObject({ difference_cents: 1, errors: [expect.stringContaining('to the cent')] })
    expect(planOpening(rows(5000, 3001), leases, o).errors[0]).toMatch(/more than/)
  })
  it('leaves out what the tenant tie-out already matched', () => {
    expect(planOpening(rows(5000, 2000), leases, { ...o, alreadyMatchedCents: 1000 }).errors).toEqual([])
  })
  it('warns, not refuses, before a cash company is tied out', () => {
    expect(planOpening(rows(5000, 2000), leases, { ...o, exact: false })).toMatchObject({ errors: [], warnings: [expect.any(String)] })
  })
  it('refuses a repeat, a stranger, a second list and a missing opening balance', () => {
    expect(planOpening([...rows(4000, 3000), { lease_id: id(1), cents: 1000 }], leases, o).errors[0]).toMatch(/twice/)
    expect(planOpening([{ lease_id: id(3), cents: 8000 }], leases, o).errors[0]).toMatch(/does not belong/)
    expect(planOpening(rows(5000, 3000), leases, { ...o, hasList: true }).errors[0]).toMatch(/already has/)
    expect(planOpening(rows(5000, 3000), leases, { ...o, openingCents: null }).errors[0]).toMatch(/opening balance first/)
  })
  it('hashes the content, not the order', async () => {
    const h = (r: { lease_id: string; cents: number }[]) => openingHash(id(9), planOpening(r, leases, o))
    expect(await h(rows(5000, 3000))).toBe(await h([...rows(5000, 3000)].reverse()))
    expect(await h(rows(5000, 3000))).not.toBe(await h(rows(5001, 2999)))
  })
})

describe('schema and running balance', () => {
  const ok = { kind: 'refunded', id: id(1), lease_id: id(2), event_date: '2026-11-02', amount: '100.10', account_id: id(3) }
  it('parses exact cents', () => { expect(DepositEventSchema.parse(ok)).toMatchObject({ amount: 10010, reference: null }) })
  it.each([
    ['zero', { ...ok, amount: '0' }], ['negative', { ...ok, amount: '-1' }], ['a number', { ...ok, amount: 1 }], ['three decimals', { ...ok, amount: '1.001' }],
    ['a date that does not exist', { ...ok, event_date: '2026-02-30' }], ['no account', { ...ok, account_id: undefined }],
    ['a field of another kind', { ...ok, to_lease_id: id(4) }], ['the opening kind', { ...ok, kind: 'opening' }],
  ])('refuses %s', (_n, v) => { expect(DepositEventSchema.safeParse(v).success).toBe(false) })
  it('runs oldest first, money in before money out on one day', () => {
    expect(withRunning([{ moved_on: '2026-02-01', cents: -5 }, { moved_on: '2026-01-01', cents: 3 }, { moved_on: '2026-02-01', cents: 4 }]).map((m) => m.balance_cents)).toEqual([3, 7, 2])
  })
})
