import { formatCurrency } from '../../lib/format'
import type { OtherChargesToReview } from './other-charges'

type Row = { true_up_amount: number; reconciliation_year: number; leases?: { tenants?: { name: string } | null } | null }

// Tax and insurance escrows are billed as type 'other', which the true-up does not subtract. Only a person
// reading the descriptions can tell them from parking or an adjustment. Rendered inside a <p>
// (DialogDescription), so spans only.
export function OtherChargesReview({ row, list }: { row: Row; list: OtherChargesToReview }) {
  const year = row.reconciliation_year
  const trueUp = Number(row.true_up_amount)
  return (
    <>
      {row.leases?.tenants?.name ?? 'This tenant'} was also billed the charges below, and the {year} true-up
      ({formatCurrency(Math.abs(trueUp))}{trueUp < 0 && ' credit'}) does not subtract them. It covers {list.poolExpenses}{' '}
      expenses dated in {year}, including bills for an earlier year that were paid in {year}. A charge billed toward any
      of those expenses would be billed to the tenant twice. A charge is fine only if it was not billed toward any of
      them, whatever period it names.
      <span className="mt-3 block max-h-64 overflow-y-auto rounded border border-border">
        {list.charges.map((c) => (
          <span key={c.id} className="flex justify-between gap-4 border-b border-border px-3 py-1.5 last:border-b-0">
            <span>
              {c.description?.trim() || 'No description'}
              <span className="block text-xs">Billed {c.charge_date} for {c.period_start} to {c.period_end}</span>
            </span>
            <span className="font-mono">{formatCurrency(c.amount)}</span>
          </span>
        ))}
      </span>
      <span className="mt-3 block">
        If one was, do not bill. This page cannot correct it: whoever maintains the database has to void those charges
        and bill their total again as one CAM estimate for January 1 to December 31, {year}, not month by month. Any
        part of a charge that was for something else goes back as an &quot;other&quot; charge. Then recalculate, and enter any QuickBooks amount again if asked.
      </span>
    </>
  )
}
