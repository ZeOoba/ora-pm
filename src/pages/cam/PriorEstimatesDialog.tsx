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
import { monthList, parseDollars } from './prior-estimates'

type Row = CAMReconciliation & { leases?: { tenants?: { name: string } | null } | null }

// Records the CAM estimates QuickBooks billed for the months this app has none (PUT
// /cam/:id/prior-estimates). The server reprices the draft; nothing is posted to the ledger.
export function PriorEstimatesDialog({ row, onClose }: { row: Row; onClose: () => void }) {
  const qc = useQueryClient()
  const months = row.estimate_months_unbilled ?? []
  const [amount, setAmount] = useState(row.prior_system_estimates == null ? '' : String(row.prior_system_estimates))
  const [note, setNote] = useState(row.prior_system_estimates_note ?? '')
  const [pending, setPending] = useState(false)
  const inFlight = useRef(false)
  const dollars = parseDollars(amount)

  async function save(value: number | null) {
    await runExclusive(inFlight, async () => {
      setPending(true)
      try {
        await api.put(`/cam/${row.id}/prior-estimates`, value === null ? { amount: null, months } : { amount: value, months, note: note.trim() })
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
          <DialogTitle>CAM estimates billed in QuickBooks</DialogTitle>
          <DialogDescription>
            {row.leases?.tenants?.name ?? 'This tenant'}, {row.reconciliation_year}.{' '}
            {months.length > 0
              ? `This app has no CAM estimate for ${monthList(months)}. Enter the total billed to the tenant for those months only, or 0 if nothing was.`
              : 'This app now has a CAM estimate for every month, so the amount entered earlier no longer applies. Clear it.'}
          </DialogDescription>
        </DialogHeader>
        {months.length > 0 && (
          <div className="space-y-3">
            <Field label="Total billed for those months ($)" required>
              <TextInput inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} />
            </Field>
            <Field label="Source (e.g. QuickBooks customer ledger, run 12/12/2026)" required>
              <TextInput value={note} maxLength={500} onChange={(e) => setNote(e.target.value)} />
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
