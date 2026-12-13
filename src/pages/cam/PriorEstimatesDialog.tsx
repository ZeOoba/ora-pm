import { useRef, useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'
import { api } from '../../lib/api'
import { runExclusive } from '../../lib/run-exclusive'
import { Button } from '../../components/ui/Button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '../../components/ui/dialog'
import { Field } from '../../components/form/Field'
import { TextInput } from '../../components/form/inputs'
import type { CAMReconciliation } from '../../types'
import { formatCurrency } from '../../lib/format'
import { monthList, parseDollars, priorEstimatesState, recoveredExpenses } from './prior-estimates'

type Row = CAMReconciliation & { leases?: { tenants?: { name: string } | null } | null }

// Records the CAM estimates QuickBooks billed for the months this app has none (PUT
// /cam/:id/prior-estimates). The server reprices the draft; nothing is posted to the ledger.
export function PriorEstimatesDialog({ row, onClose }: { row: Row; onClose: () => void }) {
  const qc = useQueryClient()
  const months = row.estimate_months_unbilled ?? []
  const billedInApp = Number(row.estimates_billed_in_app ?? 0)
  // A stale answer is shown as text, never prefilled: one click would otherwise re-confirm an old total
  // against different months (review, 2026-12-12).
  const current = priorEstimatesState(row) === 'answered'
  const [amount, setAmount] = useState(current ? String(row.prior_system_estimates) : '')
  const [note, setNote] = useState(current ? row.prior_system_estimates_note ?? '' : '')
  const [pending, setPending] = useState(false)
  const inFlight = useRef(false)
  const dollars = parseDollars(amount)

  async function save(value: number | null) {
    await runExclusive(inFlight, async () => {
      setPending(true)
      try {
        await api.put(`/cam/${row.id}/prior-estimates`, value === null ? { amount: null, months, billed_in_app: billedInApp } : { amount: value, months, billed_in_app: billedInApp, note: note.trim() })
        toast.success(value === null ? 'Amount cleared and the draft recalculated' : 'Amount saved and the draft recalculated')
        onClose()
      } catch (err) {
        toast.error(err instanceof Error ? err.message : 'Save failed.')
      } finally {
        // Refetched on failure too: the amount can be saved even when the recalculation was refused.
        await qc.invalidateQueries({ queryKey: ['cam'] })
        setPending(false)
      }
    })
  }

  return (
    <Dialog open onOpenChange={(open) => { if (!open && !pending) onClose() }}>
      <DialogContent showCloseButton={!pending}>
        <DialogHeader>
          <DialogTitle>Estimates and escrows billed in QuickBooks</DialogTitle>
          <DialogDescription>
            {row.leases?.tenants?.name ?? 'This tenant'}, {row.reconciliation_year}.{' '}
            {months.length > 0
              ? `This app has no full CAM estimate for ${monthList(months)}. Enter the total QuickBooks billed the tenant for ${row.reconciliation_year} toward the costs this lease recovers (${recoveredExpenses(row.recoverable_categories)}), or 0 if nothing. It is subtracted from this true-up.`
              : 'This app now has a CAM estimate for every month, so the amount entered earlier no longer applies. Clear it.'}
          </DialogDescription>
        </DialogHeader>
        {months.length > 0 && (
          <ul className="list-disc space-y-1 pl-5 text-sm text-muted-foreground">
            <li>Include CAM estimates and any separate tax, insurance or other escrow toward those costs for {row.reconciliation_year}, even if it was one annual amount or was for a bill due later. The tenant can be billed twice for anything left out.</li>
            <li>Include anything billed toward those costs for another year, such as an escrow or reimbursement, if it was for a bill dated in {row.reconciliation_year}.</li>
            <li>Leave out rent, parking and anything another true-up already credited.</li>
            <li>Check that the {row.reconciliation_year} bills these amounts were for are entered in this app as recoverable expenses.</li>
          </ul>
        )}
        {billedInApp > 0 && (
          <p className="text-sm text-muted-foreground">
            This app billed {formatCurrency(billedInApp)} of CAM estimates for the year. That is already counted: leave it out.
          </p>
        )}
        {!current && row.prior_system_estimates != null && (
          <p className="text-sm text-status-danger">
            The {formatCurrency(Number(row.prior_system_estimates))} entered earlier
            {row.prior_system_estimate_months?.length ? ` for ${monthList(row.prior_system_estimate_months)}` : ''} is no longer counted,
            because the app&apos;s own estimates changed.{months.length > 0 && ' Enter the amount again.'}
          </p>
        )}
        {months.length > 0 && (
          <div className="space-y-3">
            <Field
              label="Total QuickBooks billed ($)" htmlFor="prior-estimates-amount" required
              error={amount.trim() !== '' && dollars === null ? 'Enter dollars and cents, such as 1,234.50' : undefined}
            >
              <TextInput id="prior-estimates-amount" inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} />
            </Field>
            <Field label="Source (e.g. QuickBooks customer ledger, run 12/12/2026)" htmlFor="prior-estimates-note" required>
              <TextInput id="prior-estimates-note" value={note} maxLength={500} onChange={(e) => setNote(e.target.value)} />
            </Field>
          </div>
        )}
        <DialogFooter>
          {row.prior_system_estimates != null && (
            <Button type="button" variant="ghost" disabled={pending} onClick={() => void save(null)}>Clear</Button>
          )}
          <Button type="button" variant="ghost" disabled={pending} onClick={onClose}>Cancel</Button>
          {months.length > 0 && (
            <Button type="button" variant="navy" disabled={pending || dollars === null || note.trim() === ''} onClick={() => void save(dollars)}>
              {pending ? 'Saving…' : 'Save and recalculate'}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
