import { describe, expect, it, vi } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import { createElement } from 'react'
import { MemoryRouter } from 'react-router'

vi.mock('../../src/lib/supabase', () => ({ supabase: { auth: { getSession: vi.fn() } } }))
import { RecordCard } from '../../src/pages/company-data/RecordCard'
import { blanksIn, change, fillBlanks, inView, needsAnswer, readDropped } from '../../src/pages/company-data/company-data-helpers'
import type { PlanRecord } from '../../server/lib/company-data/plan'

const rec = (over: Partial<PlanRecord>): PlanRecord => ({
  key: 'lease:x', kind: 'lease', title: 'Example Tenant', where: '101, 1 Example St', status: 'different', loads: false, ask: false, problems: [], notes: [], disputes: [], warnings: [], settled: [], choices: [], needs_basis: false, candidates: [], can_be_new: true, answer: 'id', sources: [], bill: null, ending: null,
  fields: [
    { field: 'rent', label: 'Rent', app: '$1.00', file: '$2.00', status: 'different', use: 'keep', blocked: null, note: null },
    { field: 'legal_name', label: 'Legal name', app: null, file: 'Example LLC', status: 'different', use: 'keep', blocked: null, note: null },
    { field: 'late', label: 'Basis', app: null, file: 'x', status: 'different', use: 'keep', blocked: 'Not here', note: null },
  ], ...over,
})
const html = (r: PlanRecord, given?: Parameters<typeof RecordCard>[0]['given']) => renderToStaticMarkup(createElement(MemoryRouter, null, createElement(RecordCard, { r, given, onChange: () => {} })))

describe('company data records', () => {
  it('filling blanks never replaces what the app says, nor what is blocked', () => {
    expect(blanksIn([rec({})])).toBe(1)
    expect(fillBlanks([rec({})], { 'lease:x': { fields: { rent: 'keep' } } })).toEqual({ 'lease:x': { fields: { rent: 'keep', legal_name: 'file' } } })
  })
  it('answers add up', () => {
    expect(change(change({}, 'a', { fields: { x: 'file' } }), 'a', { fields: { y: 'keep' }, load: true })).toEqual({ a: { fields: { x: 'file', y: 'keep' }, load: true } })
  })
  it('keeps the app’s value until someone says otherwise, and shows the answer at once', () => {
    expect((html(rec({})).match(/checked=""/g) ?? []).length).toBe(3)
    expect(html(rec({}))).toMatch(/Keep the app/)
    expect(html(rec({}), { fields: { rent: 'file' } })).toMatch(/checked=""[^>]*\/?><span[^>]*><span[^>]*>Use the files: <\/span>\$2\.00/)
  })
  it('says what the next bill goes from and to', () => {
    const bill = { month: '2027-01', before: 100, after: 200, lines: [], why: null, this_month: null }
    expect(html(rec({ bill }))).toMatch(/January 2027 bill:.*goes from.*\$1\.00.*to.*\$2\.00/)
  })
  it('a weighed disagreement is told, an owner’s question can be answered there', () => {
    const q = { key: 'c', column: 'rent', label: 'monthly rent', values: [{ text: '1', from: 'Lease' }, { text: '2', from: 'Roll' }], options: [], picked: 0, used: '1', why: 'Signed lease wins', question: null, stake: null, key_date: null, state: null }
    const told = html(rec({ settled: [q] }))
    expect(told).toMatch(/1 \(Lease\) or 2 \(Roll\)\. Used:.*1.*Signed lease wins/)
    expect(told).not.toMatch(/Unconfirmed|Pick one/)
    const asked = html(rec({ settled: [{ ...q, options: q.values, question: 'Which?', state: 'open' }] }))
    expect(asked).toMatch(/Unconfirmed: Which\?.*Pick one/)
  })
  it('asks how a company keeps its books, with neither chosen', () => {
    const out = html(rec({ kind: 'company', status: 'new', ask: true, needs_basis: true, fields: [] }))
    expect(out).toMatch(/Accrual.*Cash/)
    expect(out).not.toMatch(/type="radio"[^>]*checked/)
  })
  it('asks whether a lease has ended beside what it rests on, and says the charges stay and how one is taken off', () => {
    const status = { field: 'status', label: 'Status', app: 'Active', file: 'Ended', status: 'different' as const, use: 'keep' as const, blocked: null, note: null }
    const facts = { balance_cents: 262500, after_cents: 180000, after: [{ charge_date: '2026-11-01', type: 'rent', description: 'Rent', cents: 150000 }, { charge_date: '2026-11-01', type: 'cam_estimate', description: null, cents: 30000 }], deposit_held_cents: 150000, deposit_uncollected_cents: 50000, stated_deposit_cents: 150000 }
    const asked = rec({ fields: [status], ending: { lease_id: 'x', last_day: '2026-10-31', answered: false, facts } })
    const out = html(asked).replace(/<[^>]+>/g, '')
    expect(out).toMatch(/Has this lease ended\?/)
    expect(out).toMatch(/The tenant owes \$2,625\.00/)
    expect(out).toMatch(/2 charges dated after Oct 31, 2026, \$1,800\.00 in all.*Nov 1, 2026.*Rent.*\$1,500\.00.*CAM estimate.*\$300\.00/)
    expect(out).toMatch(/stay on the tenant.s account until someone voids them, on the lease.s Charges tab/)
    expect(html(asked)).toContain('href="/leases/x?tab=charges&amp;after=2026-10-31"')
    expect(out).toMatch(/Deposit held: \$1,500\.00, of which \$500\.00 is billed but not collected/)
    expect(needsAnswer(asked)).toBe(true)
    expect(needsAnswer({ ...asked, ending: { ...asked.ending!, answered: true } })).toBe(false)
    const text = (over: object) => html(rec({ fields: [status], ending: { lease_id: 'x', last_day: '2026-10-31', answered: false, facts: { ...facts, ...over } } })).replace(/<[^>]+>/g, '')
    expect(text({ after: [], after_cents: 0 })).toMatch(/No charge is dated after Oct 31, 2026/)
    expect(text({ balance_cents: -5000 })).toMatch(/The tenant has \$50\.00 in credit/)
    expect(text({ deposit_held_cents: null })).toMatch(/Deposit held: not known.*no company in the books.*The lease states \$1,500\.00/)
    expect(text({ deposit_held_cents: 0 })).toMatch(/Deposit held: none recorded in the books.*The lease states \$1,500\.00/)
  })
  it('a record that only waits for another does not ask twice', () => {
    expect(needsAnswer(rec({ status: 'cannot_match', can_be_new: false, answer: null }))).toBe(false)
    expect(needsAnswer(rec({ status: 'cannot_match', candidates: [{ id: 'a', label: 'A' }], answer: null }))).toBe(true)
    expect(needsAnswer(rec({ status: 'cannot_match', answer: 'skip' }))).toBe(false)
    expect(inView(rec({ status: 'new', ask: true }), 'answer')).toBe(true)
  })
  it('takes only CSV and zip', async () => {
    await expect(readDropped([new File(['x'], 'a.xlsx')])).rejects.toThrow(/not a CSV or zip/)
    expect(await readDropped([new File(['a,b'], 'Leases.CSV')])).toEqual([{ name: 'Leases.CSV', text: 'a,b' }])
  })
})
