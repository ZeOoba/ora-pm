import { formatCurrency } from '../../lib/format'
import type { OtherCharge } from './other-charges'

// Tax and insurance escrows are billed as type 'other', which the true-up does not subtract. Only a person
// reading the descriptions can tell them from parking or an adjustment. Rendered inside a <p>
// (DialogDescription), so spans only.
export function OtherChargesReview({ year, tenant, charges }: { year: number; tenant?: string | null; charges: readonly OtherCharge[] }) {
  return (
    <>
      {tenant ?? 'This tenant'} was also billed the charges below. The {year} true-up does not subtract them. If any of
      them paid toward {year} taxes, insurance or CAM, approving would bill the tenant for it twice.
      <span className="mt-3 block max-h-64 overflow-y-auto rounded border border-border">
        {charges.map((c) => (
          <span key={c.id} className="flex justify-between gap-4 border-b border-border px-3 py-1.5 last:border-b-0">
            <span>{c.charge_date} · {c.description?.trim() || 'No description'}</span>
            <span className="font-mono">{formatCurrency(c.amount)}</span>
          </span>
        ))}
      </span>
      <span className="mt-3 block">
        If one did, do not bill. It has to be voided and billed again as a CAM estimate first, so the true-up counts it.
      </span>
    </>
  )
}
