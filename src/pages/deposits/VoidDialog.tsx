import { useState } from 'react'
import { useMutation } from '@tanstack/react-query'
import { toast } from 'sonner'
import { api } from '../../lib/api'
import { Button } from '../../components/ui/Button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '../../components/ui/dialog'
import { Field } from '../../components/form/Field'
import { DateInput, TextInput } from '../../components/form/inputs'
import { useVoidDate } from '../../lib/void-dates'

/** Voids one record: `path` takes { void_date, reason }. Shared by deposits and owner funds. */
export function VoidDialog({ path, title, onClose, onDone }: { path: string; title: string; onClose: () => void; onDone: () => void }) {
  const when = useVoidDate(path)
  const [reason, setReason] = useState('')
  const run = useMutation({
    mutationFn: () => api.post(path, { void_date: when.date, reason }),
    onSuccess: () => { toast.success('Voided'); onDone() },
  })
  return (
    <Dialog open onOpenChange={(o) => { if (!o && !run.isPending) onClose() }}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>The record stays on file and a reversing entry is posted.</DialogDescription>
        </DialogHeader>
        <form onSubmit={(e) => { e.preventDefault(); if (reason.trim() && !run.isPending) run.mutate() }}>
          <Field label="Date of the void" htmlFor="void-date" required hint={when.text} error={when.error?.message ?? (when.inClosedMonth ? 'That month is closed. Choose a day in an open month.' : undefined)}><DateInput id="void-date" min={when.dates?.from} max={when.dates?.today} value={when.date} onChange={(e) => when.setDate(e.target.value)} /></Field>
          <Field label="Reason" htmlFor="void-reason" required><TextInput id="void-reason" maxLength={500} value={reason} onChange={(e) => setReason(e.target.value)} /></Field>
          {run.isError && <p role="alert" className="mb-3 text-sm text-status-danger">{run.error.message}</p>}
          <DialogFooter>
            <Button type="button" variant="ghost" disabled={run.isPending} onClick={onClose}>Keep it</Button>
            <Button type="submit" variant="danger" disabled={!reason.trim() || !when.date || when.inClosedMonth || run.isPending}>{run.isPending ? 'Voiding…' : 'Void'}</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}
