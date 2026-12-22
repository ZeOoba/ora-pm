import { useState } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'
import { api } from '../../lib/api'
import { formatDate } from '../../lib/format'
import { Button } from '../../components/ui/Button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '../../components/ui/dialog'
import { DateInput, TextInput } from '../../components/form/inputs'
import { Field } from '../../components/form/Field'
import { useVoidDate } from '../../lib/void-dates'

/** Voids a bill or a payment. `notes` are shown above the reason. Without `showDate`: a bill from before the ledger, which has no entry to date. */
export function VoidDialog({ path, title, notes, showDate = true, onClose }: { path: string; title: string; notes: string[]; showDate?: boolean; onClose: () => void }) {
  const qc = useQueryClient()
  const [reason, setReason] = useState('')
  const when = useVoidDate(showDate ? path : null)
  const run = useMutation({
    mutationFn: () => api.post<{ data: { void_date: string } }>(path, { reason: reason.trim(), ...(showDate ? { date: when.date } : {}) }),
    onSuccess: (r) => { toast.success(`Voided as of ${formatDate(r.data.void_date)}`); void qc.invalidateQueries({ queryKey: ['ap'] }); onClose() },
    onError: (e: Error) => toast.error(e.message),
  })
  return (
    <Dialog open onOpenChange={(o) => { if (!o && !run.isPending) onClose() }}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>It stays in the list marked void, and its ledger entry is reversed.</DialogDescription>
        </DialogHeader>
        {notes.map((n) => <p key={n} className="text-sm text-status-warning">{n}</p>)}
        <form id="void-form" onSubmit={(e) => { e.preventDefault(); if (reason.trim()) run.mutate() }}>
          <Field label="Why?" htmlFor="void-reason" required><TextInput id="void-reason" value={reason} maxLength={300} onChange={(e) => setReason(e.target.value)} /></Field>
          {showDate && (
            <Field label="Date of the void" htmlFor="void-date" hint={when.text} error={when.error?.message}>
              <DateInput id="void-date" value={when.date} min={when.dates?.from} max={when.dates?.today} onChange={(e) => when.setDate(e.target.value)} />
            </Field>
          )}
          {!showDate && <p className="text-sm text-muted-foreground">This came in with the opening balances, so no month&apos;s entries change.</p>}
        </form>
        <DialogFooter>
          <Button type="button" variant="ghost" disabled={run.isPending} onClick={onClose}>Cancel</Button>
          <Button type="submit" form="void-form" variant="danger" disabled={!reason.trim() || (showDate && !when.date) || run.isPending}>{run.isPending ? 'Voiding…' : 'Void'}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
