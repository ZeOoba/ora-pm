// The opening deposit list: which leases the deposits in the opening balance belong to. Preview, then record.
import { useState } from 'react'
import { useMutation } from '@tanstack/react-query'
import { toast } from 'sonner'
import { api } from '../../lib/api'
import { Card } from '../../components/ui/Card'
import { Button } from '../../components/ui/Button'
import { TextInput } from '../../components/form/inputs'
import { signedDollars } from '../books/ar-posting-helpers'
import { centsOf, cleanAmount, toAmount } from './deposit-helpers'

export type LeaseInfo = { lease_id: string; tenant: string; suite: string; property: string; status: string; stated_cents: number }
type Plan = { total_cents: number; target_cents: number; difference_cents: number; errors: string[]; warnings: string[]; plan_hash: string; applied: boolean }
type PlanError = Error & { body?: { data?: Plan } }

export function OpeningList({ entityId, leases, openingCents, onDone }: { entityId: string; leases: LeaseInfo[]; openingCents: number; onDone: () => void }) {
  const [amounts, setAmounts] = useState<Record<string, string>>({})
  const [plan, setPlan] = useState<Plan | null>(null)
  const set = (next: Record<string, string>) => { setAmounts(next); setPlan(null) }
  const filled = leases.filter((l) => (amounts[l.lease_id] ?? '').trim() !== '')
  const bad = filled.filter((l) => cleanAmount(amounts[l.lease_id]) === null)
  const total = filled.reduce((s, l) => { const a = cleanAmount(amounts[l.lease_id]); return s + (a ? centsOf(a) : 0) }, 0)

  const run = useMutation({
    mutationFn: (apply: boolean) => api.post<{ data: Plan }>('/deposits/opening', {
      entity_id: entityId, rows: filled.map((l) => ({ lease_id: l.lease_id, amount: cleanAmount(amounts[l.lease_id])! })),
      ...(apply ? { apply: true, expected_plan_hash: plan?.plan_hash } : {}),
    }),
    onSuccess: (res) => {
      setPlan(res.data)
      if (res.data.applied) { toast.success('Opening deposits recorded'); onDone() }
    },
    onError: (e: PlanError) => { if (e.body?.data) setPlan(e.body.data); else toast.error(e.message) },
  })

  return (
    <Card className="space-y-4 p-4 sm:p-6">
      <div>
        <h2 className="text-base font-semibold text-foreground">Opening deposits</h2>
        <p className="text-sm text-muted-foreground">
          The opening balance holds {signedDollars(openingCents)} of security deposits. Enter how much belongs to each lease. Leave the others blank.
          This records no new entry in the ledger.
        </p>
      </div>
      <Button variant="ghost" className="border border-border" onClick={() => set(Object.fromEntries(leases.filter((l) => l.stated_cents > 0 && !['expired', 'terminated'].includes(l.status)).map((l) => [l.lease_id, toAmount(l.stated_cents)])))}>
        Fill in the amounts stated in the leases
      </Button>
      <ul className="divide-y divide-border rounded-md border border-border">
        {leases.map((l) => (
          <li key={l.lease_id} className="flex flex-wrap items-center justify-between gap-2 px-3 py-2">
            <label htmlFor={`open-${l.lease_id}`} className="min-w-0 flex-1 text-sm text-foreground">
              {l.tenant}
              <span className="block text-xs text-muted-foreground">{l.property}, suite {l.suite}. Lease states {signedDollars(l.stated_cents)}</span>
            </label>
            <div className="w-32">
              <TextInput id={`open-${l.lease_id}`} inputMode="decimal" placeholder="0.00" className="text-right font-mono" value={amounts[l.lease_id] ?? ''}
                aria-invalid={bad.includes(l) || undefined} onChange={(e) => set({ ...amounts, [l.lease_id]: e.target.value })} />
            </div>
          </li>
        ))}
      </ul>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="text-sm text-foreground" aria-live="polite">
          Total <span className="font-mono">{signedDollars(total)}</span> of <span className="font-mono">{signedDollars(openingCents)}</span>
        </p>
        <div className="flex gap-2">
          <Button variant="ghost" className="border border-border" disabled={!filled.length || bad.length > 0 || run.isPending} onClick={() => run.mutate(false)}>Check the list</Button>
          <Button disabled={!plan || plan.errors.length > 0 || run.isPending} onClick={() => run.mutate(true)}>Record opening deposits</Button>
        </div>
      </div>
      {bad.length > 0 && <p className="text-sm text-status-danger">Check the amount for {bad[0].tenant}: use dollars and cents, like 1,250.00.</p>}
      {plan && plan.errors.map((m) => <p key={m} role="alert" className="text-sm text-status-danger">{m}. Difference {signedDollars(plan.difference_cents)}.</p>)}
      {plan && plan.warnings.map((m) => <p key={m} className="text-sm text-status-warning">{m}</p>)}
      {plan && plan.errors.length === 0 && !plan.applied && <p className="text-sm text-status-active">Ready to record.</p>}
    </Card>
  )
}
