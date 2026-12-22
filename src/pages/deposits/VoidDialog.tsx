import { useState } from 'react'
import { useMutation } from '@tanstack/react-query'
import { toast } from 'sonner'
import { api } from '../../lib/api'
import { Button } from '../../components/ui/Button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '../../components/ui/dialog'
import { Field } from '../../components/form/Field'
import { DateInput, TextInput } from '../../components/form/inputs'
import { centralToday } from '../books/ar-posting-helpers'

/** Voids one record: `path` takes { void_date, reason }. Shared by deposits and owner funds. */
export function VoidDialog({ path, title, from, onClose, onDone }: { path: string; title: string; from: string; onClose: () => void; onDone: () => void }) {
  const [date, setDate] = useState(centralToday())
  const [reason, setReason] = useState('')
  const run = useMutation({
    mutationFn: () => api.post(path, { void_date: date, reason }),
    onSuccess: () => { toast.success('Voided'); onDone() },
  })
  return (
    <Dialog open onOpenChange={(o) => { if (!o && !run.isPending) onClose() }}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>The record stays on file and a reversing entry is posted. If the original month is locked, use a date in an open month.</DialogDescription>
        </DialogHeader>
        <form onSubmit={(e) => { e.preventDefault(); if (reason.trim() && !run.isPending) run.mutate() }}>
          <Field label="Date of the void" htmlFor="void-date" required><DateInput id="void-date" min={from} max={centralToday()} value={date} onChange={(e) => setDate(e.target.value)} /></Field>
          <Field label="Reason" htmlFor="void-reason" required><TextInput id="void-reason" maxLength={500} value={reason} onChange={(e) => setReason(e.target.value)} /></Field>
          {run.isError && <p role="alert" className="mb-3 text-sm text-status-danger">{run.error.message}</p>}
          <DialogFooter>
            <Button type="button" variant="ghost" disabled={run.isPending} onClick={onClose}>Keep it</Button>
            <Button type="submit" variant="danger" disabled={!reason.trim() || run.isPending}>{run.isPending ? 'Voiding…' : 'Void'}</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}
