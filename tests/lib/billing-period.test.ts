import { describe, it, expect, afterEach } from 'vitest'
import { currentEtYearMonth, resolveBillingPeriod, MAX_BACKFILL_MONTHS } from '../../server/lib/billing-period'

// OI-390. The route tests in tests/routes/cron-billing.test.ts cover the endpoint; these pin the
// time-zone rule independently of the machine running the tests. The process TZ is switched to
// zones on either side of New York, so an implementation that read the runtime's local month
// (what the endpoint did before: UTC on the Worker, ET on the ORA laptop) fails here wherever the
// suite runs.
const ORIGINAL_TZ = process.env.TZ
afterEach(() => {
  if (ORIGINAL_TZ === undefined) delete process.env.TZ
  else process.env.TZ = ORIGINAL_TZ
})

describe('currentEtYearMonth', () => {
  it.each(['UTC', 'Asia/Tokyo', 'Pacific/Honolulu', 'America/New_York'])('reads the New York month whatever the process zone (%s)', (tz) => {
    process.env.TZ = tz
    // 2026-11-30 22:00 ET: already Dec 1 in UTC and Tokyo, still Nov 30 in New York.
    expect(currentEtYearMonth(new Date('2026-12-01T03:00:00Z'))).toEqual({ year: 2026, month: 11 })
    // 2027-01-01 00:30 ET: still Dec 31 in Honolulu.
    expect(currentEtYearMonth(new Date('2027-01-01T05:30:00Z'))).toEqual({ year: 2027, month: 1 })
  })
})

describe('resolveBillingPeriod', () => {
  const now = new Date('2026-12-01T03:00:00Z') // ET: 2026-11

  it('defaults omitted fields to the ET month even on a UTC process', () => {
    process.env.TZ = 'UTC'
    expect(resolveBillingPeriod(now, undefined, undefined, undefined)).toEqual({ year: 2026, month: 11 })
    expect(resolveBillingPeriod(now, '2026', undefined, undefined)).toEqual({ year: 2026, month: 11 })
  })

  it('refuses the UTC month when it is ahead of the ET month', () => {
    process.env.TZ = 'UTC'
    expect(resolveBillingPeriod(now, '2026', '12', '1')).toHaveProperty('error')
  })

  it('applies the backfill window inclusively', () => {
    expect(resolveBillingPeriod(now, '2026', '10', undefined)).toEqual({ year: 2026, month: 10 })
    expect(resolveBillingPeriod(now, '2026', '9', undefined)).toHaveProperty('error')
    expect(MAX_BACKFILL_MONTHS).toBe(12)
    expect(resolveBillingPeriod(now, '2025', '11', '1')).toEqual({ year: 2025, month: 11 })
    expect(resolveBillingPeriod(now, '2025', '10', '1')).toHaveProperty('error')
  })

  it('rejects whitespace-padded input (fails safe)', () => {
    expect(resolveBillingPeriod(now, ' 2026', '11', undefined)).toHaveProperty('error')
  })
})
