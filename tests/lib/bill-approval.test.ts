import { describe, expect, it } from 'vitest'
import { approvalProblem } from '../../server/lib/bill-approval'

const bill = { total_cents: 500_000, created_by: 'pat@example.com', edited_by: ['lee@example.com'] }
const as = (role: 'owner' | 'manager' | 'bookkeeper' | 'viewer' | null | undefined, email = 'kim@example.com') => ({ role, email })

describe('approvalProblem', () => {
  it('a manager approves up to $5,000 exactly; above that it takes an owner', () => {
    expect(approvalProblem(as('manager'), bill)).toBeNull()
    expect(approvalProblem(as('manager'), { ...bill, total_cents: 500_001 })).toBe('Above $5,000, an owner has to approve.')
    expect(approvalProblem(as('owner'), { ...bill, total_cents: 99_999_999_999 })).toBeNull()
  })
  it('a manager cannot approve a bill they entered or changed; an owner can', () => {
    expect(approvalProblem(as('manager', 'josé@example.com'), { ...bill, edited_by: ['jos?@example.com'] })).toMatch(/someone else/)
    for (const me of ['Pat@Example.com ', 'lee@example.com']) expect(approvalProblem(as('manager', me), bill)).toMatch(/someone else/)
    expect(approvalProblem(as('owner', 'pat@example.com'), bill)).toBeNull()
  })
  it('refuses every other role, no role, and a bill without a readable total', () => {
    for (const role of ['bookkeeper', 'viewer', null, undefined] as const) expect(approvalProblem(as(role), bill)).toMatch(/owner or a manager/)
    expect(approvalProblem(as('manager'), { ...bill, total_cents: undefined as unknown as number })).toMatch(/owner has to approve/)
  })
})
