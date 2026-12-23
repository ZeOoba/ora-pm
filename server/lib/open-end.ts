// A month-to-month lease. The app's end date is required and billing, overlaps and unit turnover all rest on it, so
// "no end agreed" is one far date that no real lease uses, not a second kind of lease every rule would have to know.
//   - Billing: in term every month, at the rent in its schedule. Nothing here changes what a month bills.
//   - Another lease cannot start on the unit until this one is given an end date, which makes it an ordinary lease.
//   - No expiry reminder: the date is never within 90 days. No renewal is tracked.
//   - A tenant who stayed past a signed end with nothing agreed is NOT this: the app stops billing them and asks (cron.ts).
export const OPEN_END = '2099-12-31'
export const isOpenEnd = (date: string | null | undefined): boolean => typeof date === 'string' && date.slice(0, 10) === OPEN_END
/** An end date in a message or an export: the far date is never shown as if it were one. */
export const endText = (date: string | null | undefined): string => (isOpenEnd(date) ? 'month to month' : date ?? '')
