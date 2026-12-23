import { describe, expect, it, vi } from 'vitest'

vi.mock('../../src/lib/supabase', () => ({ supabase: { auth: {} } }))
import { defaultVoidDate, firstOpenDay, voidMonthText } from '../../src/lib/void-dates'

describe('dating a void', () => {
  const open = { from: '2026-11-14', today: '2026-12-22', locked: [] as string[] }
  it('takes the day of the thing itself while its month is open, so that month is put right', () => {
    expect(defaultVoidDate(open)).toBe('2026-11-14')
    expect(voidMonthText('2026-11-14', open)).toBe('This changes November 2026.')
    expect(voidMonthText('2026-12-22', open)).toBe('This changes December 2026.')
  })
  it('takes the first open day when that month is closed, and says which month changes and why', () => {
    const closed = { ...open, from: '2026-10-14', locked: ['2026-10'] }
    expect(defaultVoidDate(closed)).toBe('2026-11-01')
    expect(voidMonthText('2026-11-01', closed)).toBe('October 2026 is closed, so this changes November 2026, dated Nov 1, 2026.')
    expect(voidMonthText('2026-10-20', closed)).toBe('October 2026 is closed, so this changes November 2026, dated Nov 1, 2026.')
    expect(voidMonthText('2026-12-02', closed)).toBe('This changes December 2026.')
  })
  it('crosses a year end, and never offers a day after today', () => {
    expect(firstOpenDay('2026-11-30', ['2026-11', '2026-12'])).toBe('2027-01-01')
    expect(defaultVoidDate({ from: '2026-12-05', today: '2026-12-22', locked: ['2026-12'] })).toBe('2026-12-22')
  })
})
