import { Link } from 'react-router'
import type { Ending } from '../../../server/lib/company-data/plan'
import { chargeLabel } from '../../../server/lib/statement'
import { formatDate } from '../../lib/format'
import { balanceText, depositText, HOW_TO_REMOVE, usd } from './company-data-helpers'

/** What the tenant's account says, for the person answering whether a lease has ended. */
export function LeaseEnding({ ending: { lease_id, last_day, facts } }: { ending: Ending }) {
  if (!facts) return <p className="mt-1 text-status-danger">What this tenant owes could not be read. Preview again before you answer.</p>
  return (
    <div className="mt-1 space-y-2 text-foreground">
      <p>{balanceText(facts)}</p>
      <p>{depositText(facts)}</p>
      {facts.after.length === 0 ? <p>No charge is dated after {formatDate(last_day)}.</p> : (
        <>
          <p>{facts.after.length} {facts.after.length === 1 ? 'charge' : 'charges'} dated after {formatDate(last_day)}, <strong className="font-semibold">{usd(facts.after_cents)}</strong> in all:</p>
          <ul className="max-h-56 divide-y divide-border overflow-y-auto rounded-md border border-border" aria-label={`Charges dated after ${formatDate(last_day)}`}>
            {facts.after.map((c, i) => (
              <li key={i} className="flex justify-between gap-3 px-3 py-1.5">
                <span className="min-w-0 break-words"><span className="text-muted-foreground">{formatDate(c.charge_date)} </span>{chargeLabel(c)}</span>
                <span className="shrink-0 font-mono">{usd(c.cents)}</span>
              </li>
            ))}
          </ul>
          <p className="text-status-warning">{HOW_TO_REMOVE} <Link className="underline" to={`/leases/${lease_id}?tab=charges&after=${last_day}`} target="_blank">Open these charges to void them</Link></p>
        </>
      )}
    </div>
  )
}
