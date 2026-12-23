// What the monthly billing run would charge each lease in one month. PURE. The same steps as POST
// /api/cron/monthly-billing (activation as in 0034, the pending-overlap rule, the lease term, the billing engine, the
// QuickBooks cut-off); tests/routes/company-data.test.ts holds it to the run's own dry run, lease by lease.
import { buildMonthlyCharges, leaseTermStatusForPeriod } from '../billing'
import { groupSchedules, leaseAmount, type DbConcessionRow, type DbRecurringRow, type DbRentRow } from '../billing-run'
import type { AppState, Lease } from './state'

export type BillLine = { type: string; description: string; cents: number }
export type Bill = { cents: number; lines: BillLine[]; /** Why nothing is billed, when a lease is in the way or unusable. */ why: string | null }

export function billsFor(s: Pick<AppState, 'leases' | 'rent' | 'recurring' | 'concessions' | 'cutoffs'>, year: number, month: number): Map<string, Bill> {
  const first = `${year}-${String(month).padStart(2, '0')}-01`
  const leases: Lease[] = s.leases.map((l) => ({ ...l }))
  const blocked = new Map<string, string>()
  const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)
  for (const l of leases.filter((x) => x.status === 'pending' && x.start_date <= first).sort((a, b) => cmp(a.unit_id, b.unit_id) || cmp(a.start_date, b.start_date) || cmp(a.id, b.id))) {
    const prior = leases.find((x) => x.unit_id === l.unit_id && x.status === 'active' && x.id !== l.id)
    if (l.end_date < first) { blocked.set(l.id, 'its term has ended'); continue }
    if (prior && prior.end_date >= l.start_date) { blocked.set(l.id, 'another lease on the unit is still active'); continue }
    if (prior) prior.status = 'expired'
    l.status = 'active'
  }
  const open = leases.filter((l) => l.status === 'active' || l.status === 'pending')
  const byUnit = new Map<string, Lease[]>()
  for (const l of open) byUnit.set(l.unit_id, [...(byUnit.get(l.unit_id) ?? []), l])
  const schedules = groupSchedules(s.rent as DbRentRow[], s.recurring as DbRecurringRow[], s.concessions as DbConcessionRow[])
  const out = new Map<string, Bill>()
  const none = (id: string, why: string | null) => out.set(id, { cents: 0, lines: [], why })
  for (const l of leases) {
    if (l.status !== 'active' && l.status !== 'pending') { none(l.id, null); continue }
    if (l.status === 'pending') {
      const clash = byUnit.get(l.unit_id)!.some((o) => o.id !== l.id && o.start_date <= l.end_date && o.end_date >= l.start_date)
      if (clash || blocked.has(l.id)) { none(l.id, clash ? 'it overlaps another lease on the unit' : blocked.get(l.id)!); continue }
    }
    const term = leaseTermStatusForPeriod(l.start_date, l.end_date, year, month)
    if (term !== 'in_term') { none(l.id, term === 'ended' ? `its term ended ${l.end_date}` : term === 'not_started' ? `it starts ${l.start_date}` : 'its dates cannot be used'); continue }
    const cut = s.cutoffs.get(l.id)
    if (cut !== undefined && first <= cut) { none(l.id, `QuickBooks covers it to ${cut}`); continue }
    const r = buildMonthlyCharges({
      leaseId: l.id, baseRentMonthly: leaseAmount(l.base_rent_monthly), camEstimateMonthly: leaseAmount(l.cam_estimate_monthly),
      leaseStartDate: l.start_date, leaseEndDate: l.end_date, periodYear: year, periodMonth: month, schedule: schedules.get(l.id),
    })
    if (r.exception) { none(l.id, `billing cannot use its rent schedule for that month (${r.exception.detail})`); continue }
    const lines = r.charges.map((c) => ({ type: c.type, description: c.description, cents: Math.round(c.amount * 100) }))
    out.set(l.id, { cents: lines.reduce((n, x) => n + x.cents, 0), lines, why: null })
  }
  return out
}
