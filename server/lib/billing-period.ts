// OI-390: server-side bound on POST /api/cron/monthly-billing's period. Without it, anyone holding
// CRON_SECRET (or able to dispatch monthly-billing-backup.yml) could post rent/CAM charges for any
// future period onto every active lease, which autopay would then debit.
//
// Rules, all in America/New_York (the portfolio's billing calendar; the Worker itself runs in UTC):
//   - an omitted year or month defaults to the current ET year/month (it used the runtime's local
//     clock before, i.e. UTC on the Worker, so a run between 00:00Z and 05:00Z on the 1st billed the
//     NEXT ET month);
//   - year must be 4 digits and month 1-12, digits only (parseInt accepted "2026abc" and "6.5");
//   - the current and the previous ET month are always allowed (the previous one is the documented
//     catch-up after a missed run);
//   - an older month needs allow_backfill=1 and is capped at MAX_BACKFILL_MONTHS back;
//   - a future month is refused, with or without allow_backfill.

export const MAX_BACKFILL_MONTHS = 12

export type BillingPeriod = { year: number; month: number } | { error: string }

export function currentEtYearMonth(now: Date): { year: number; month: number } {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', year: 'numeric', month: 'numeric' }).formatToParts(now)
  const get = (t: string) => Number(parts.find((p) => p.type === t)?.value)
  return { year: get('year'), month: get('month') }
}

export function resolveBillingPeriod(
  now: Date,
  yearParam: string | undefined,
  monthParam: string | undefined,
  allowBackfillParam: string | undefined,
): BillingPeriod {
  const cur = currentEtYearMonth(now)
  if (yearParam !== undefined && !/^\d{4}$/.test(yearParam)) return { error: 'Invalid year or month' }
  if (monthParam !== undefined && !/^\d{1,2}$/.test(monthParam)) return { error: 'Invalid year or month' }
  const year = yearParam === undefined ? cur.year : Number(yearParam)
  const month = monthParam === undefined ? cur.month : Number(monthParam)
  if (month < 1 || month > 12) return { error: 'Invalid year or month' }

  const idx = year * 12 + (month - 1)
  const curIdx = cur.year * 12 + (cur.month - 1)
  if (idx > curIdx) {
    return { error: `Billing period ${year}-${String(month).padStart(2, '0')} is in the future (current America/New_York month is ${cur.year}-${String(cur.month).padStart(2, '0')})` }
  }
  if (idx < curIdx - 1) {
    if (allowBackfillParam !== '1') {
      return { error: 'Billing period is older than the previous month; pass allow_backfill=1 to bill it deliberately' }
    }
    if (idx < curIdx - MAX_BACKFILL_MONTHS) {
      return { error: `Backfill is limited to ${MAX_BACKFILL_MONTHS} months back` }
    }
  }
  return { year, month }
}
