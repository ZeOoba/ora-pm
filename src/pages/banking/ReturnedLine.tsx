// A negative bank line that is a tenant's check coming back: pick the payment, then record the return.
import { useState } from 'react'
import { Link } from 'react-router'
import { useQuery } from '@tanstack/react-query'
import { api } from '../../lib/api'
import { formatDate } from '../../lib/format'
import { Button } from '../../components/ui/Button'
import { QueryState } from '../../components/QueryState'
import { ReturnPayment } from '../payments/ReturnPayment'
import { dollars, type BankLine } from './banking-helpers'

type Candidate = { id: string; payment_date: string; amount_cents: number; method: string; check_number: string | null; tenant: string; property: string; suite: string | null }

export function ReturnedLine({ line, onDone, onCancel }: { line: BankLine; onDone: () => void; onCancel: () => void }) {
  const q = useQuery({ queryKey: ['payments', 'returnable', line.id], queryFn: () => api.get<{ data: { payments: Candidate[] } }>(`/payments/returnable?bank_transaction_id=${line.id}`).then((r) => r.data.payments) })
  const [chosen, setChosen] = useState<string | null>(null)
  return (
    <div className="space-y-3 rounded-md border border-border p-3">
      <p className="text-sm font-medium text-foreground">Which payment came back?</p>
      <QueryState query={q}>
        {q.data?.length === 0 ? (
          <p className="text-sm text-muted-foreground">
            No check, wire or other payment of {dollars(-line.amount_cents)} received by {formatDate(line.posted_date)} is open. If the bank added its fee to this line, or the return is already recorded,
            {' '}<Link className="text-navy underline" to="/payments">look under Payments</Link>.
          </p>
        ) : (
          <ul className="divide-y divide-border">
            {q.data?.map((p) => (
              <li key={p.id} className="flex flex-wrap items-center justify-between gap-2 py-2 text-sm">
                <span className="min-w-0 break-words text-foreground">
                  {p.tenant} <span className="text-muted-foreground">{p.property}{p.suite ? `, suite ${p.suite}` : ''}. {p.method === 'check' && p.check_number ? `Check ${p.check_number}` : p.method}, received {formatDate(p.payment_date)}</span>
                </span>
                <Button variant="ghost" onClick={() => setChosen(p.id)}>This one</Button>
              </li>
            ))}
          </ul>
        )}
      </QueryState>
      <Button variant="ghost" onClick={onCancel}>Cancel</Button>
      {chosen && <ReturnPayment paymentId={chosen} defaultDate={line.posted_date} onClose={() => setChosen(null)} onDone={onDone} />}
    </div>
  )
}
