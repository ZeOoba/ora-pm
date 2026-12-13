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
      ({formatCurrency(Math.abs(trueUp))}{trueUp < 0 && ' credit'}) does not subtract them. It covers {year}{' '}
      {list.poolExpenses}. A charge that paid toward those {year} expenses would be billed to the tenant twice. A
      charge for anything else, or for another year, is fine.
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
        If one did, do not bill. This page cannot correct it: whoever maintains the database has to void the charge and
        bill it again as CAM estimates with periods inside {year}. Then recalculate.
      </span>
    </>
  )
}
