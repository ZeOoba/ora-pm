// One lease's deposit: every movement with a running balance, and the records that can be voided.
import { useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { api } from '../../lib/api'
import { formatDate } from '../../lib/format'
import { Button } from '../../components/ui/Button'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '../../components/ui/dialog'
import { signedDollars } from '../books/ar-posting-helpers'
import { whatLabel } from './deposit-helpers'
import type { LeaseInfo } from './OpeningList'
import { VoidDialog } from './VoidDialog'

type Movement = { moved_on: string; what: string; cents: number; source_id: string; balance_cents: number }
type EventRow = { id: string; kind: string; event_date: string; reference: string | null; memo: string | null; voided_on: string | null; void_reason: string | null }

export function LeaseDeposit({ leaseId, onClose, onChanged }: { leaseId: string; onClose: () => void; onChanged: () => void }) {
  const [voiding, setVoiding] = useState<EventRow | null>(null)
  const q = useQuery({ queryKey: ['deposits', 'lease', leaseId], queryFn: () => api.get<{ data: { lease: LeaseInfo; tenant_owes_cents: number; movements: Movement[]; events: EventRow[] } }>(`/deposits/leases/${leaseId}`) })
  const d = q.data?.data
  const events = new Map((d?.events ?? []).map((e) => [e.id, e]))
  if (voiding) {
    return <VoidDialog path={`/deposits/events/${voiding.id}/void`} title={`Void: ${whatLabel(voiding.kind).toLowerCase()}`} from={voiding.event_date}
      onClose={() => setVoiding(null)} onDone={() => { setVoiding(null); onChanged() }} />
  }
  return (
    <Dialog open onOpenChange={(o) => { if (!o) onClose() }}>
      <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>{d ? d.lease.tenant : 'Security deposit'}</DialogTitle>
          <DialogDescription>
            {d ? `${d.lease.property}, suite ${d.lease.suite}. The lease states ${signedDollars(d.lease.stated_cents)}. The tenant owes ${signedDollars(d.tenant_owes_cents)}.` : 'Loading…'}
          </DialogDescription>
        </DialogHeader>
        {q.isError && <p role="alert" className="text-sm text-status-danger">{q.error.message}</p>}
        {d && d.movements.length === 0 && <p className="text-sm text-muted-foreground">No deposit activity yet.</p>}
        {d && d.movements.length > 0 && (
          <ol className="divide-y divide-border">
            {d.movements.map((m, i) => {
              const e = events.get(m.source_id)
              const canVoid = e && !e.voided_on && e.kind !== 'opening' && !e.kind.startsWith('owed_back') && !m.what.startsWith('void_')
              return (
                <li key={`${m.source_id}-${m.what}-${i}`} className="flex items-start justify-between gap-3 py-2 text-sm">
                  <div className="min-w-0">
                    <p className="text-foreground">{whatLabel(m.what)}{e?.voided_on && !m.what.startsWith('void_') ? ' (voided later)' : ''}</p>
                    <p className="text-xs break-words text-muted-foreground">
                      {[formatDate(m.moved_on), e?.reference, m.what.startsWith('void_') ? e?.void_reason : e?.memo].filter(Boolean).join(', ')}
                    </p>
                    {canVoid && <Button variant="ghost" className="-ml-2 px-2 py-0.5 text-xs" onClick={() => setVoiding(e)}>Void…</Button>}
                  </div>
                  <div className="shrink-0 text-right font-mono">
                    <p className="text-foreground">{signedDollars(m.cents)}</p>
                    <p className="text-xs text-muted-foreground">Held {signedDollars(m.balance_cents)}</p>
                  </div>
                </li>
              )
            })}
          </ol>
        )}
      </DialogContent>
    </Dialog>
  )
}
