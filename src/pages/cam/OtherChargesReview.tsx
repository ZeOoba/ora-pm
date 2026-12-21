import { formatCurrency } from '../../lib/format'
import type { OtherCharge, OtherChargesToReview } from './other-charges'

type Row = { true_up_amount: number; reconciliation_year: number; leases?: { tenants?: { name: string } | null } | null }

// "utility water: March usage". An 'other' charge is named by its description alone.
function chargeName({ type, description }: OtherCharge) {
  const text = description?.trim()
  if (type === 'other') return text || 'No description'
  return type.replace('_', ' ') + (text ? `: ${text}` : '')
}

// Tax and insurance escrows are billed as type 'other' and utilities as utility_*, which the true-up does not
// subtract. Only a person can tell an escrow from parking, or a submetered bill from a share of the building's.
// Rendered inside a <p> (DialogDescription), so spans only.
export function OtherChargesReview({ row, list }: { row: Row; list: OtherChargesToReview }) {
  const year = row.reconciliation_year
  const trueUp = Number(row.true_up_amount)
  const hasUtilities = list.charges.some((c) => c.type !== 'other')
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
              {chargeName(c)}
              <span className="block text-xs">Billed {c.charge_date} for {c.period_start} to {c.period_end}</span>
            </span>
            <span className="font-mono">{formatCurrency(c.amount)}</span>
          </span>
        ))}
      </span>
      {hasUtilities && (
        <>
          <span className="mt-3 block">If one was, do not bill. How to correct a utility charge depends on what it was for:</span>
          <span className="mt-2 block">
            The lease bills all its utilities separately from CAM: keep the charge. Take Utilities out of this lease&apos;s
            recoverable categories, and out of its base-year total if it has one, then recalculate.
          </span>
          <span className="mt-2 block">
            It was the tenant&apos;s own metered use: keep the charge. Take that use out of the recoverable expenses, and
            out of the base-year total of every lease at the property that has one, then recalculate.
          </span>
        </>
      )}
      <span className="mt-3 block">
        {hasUtilities ? 'Any other charge billed toward these expenses cannot be corrected on this page' : 'If one was, do not bill. This page cannot correct it'}:
        whoever maintains the database has to void those charges and bill their total again as one CAM estimate for
        January 1 to December 31, {year}, not month by month. Any part of a charge that was for something else goes back
        as a charge of its original type. Then recalculate, and enter any QuickBooks amount again if asked.
      </span>
    </>
  )
}
