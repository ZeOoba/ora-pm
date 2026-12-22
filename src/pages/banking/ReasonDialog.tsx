// A confirmation that keeps the reason given.
import { useState, type ReactNode } from 'react'
import { ConfirmDialog } from '../../components/ConfirmDialog'
import { Button } from '../../components/ui/Button'
import { TextInput } from '../../components/form/inputs'

export function ReasonButton({ label, title, description, confirmLabel, destructive, pending, onConfirm }: {
  label: string; title: string; description: ReactNode; confirmLabel: string; destructive?: boolean; pending: boolean; onConfirm: (reason: string) => void
}) {
  const [open, setOpen] = useState(false)
  const [reason, setReason] = useState('')
  const short = reason.trim().length < 3
  return (
    <>
      <Button variant="ghost" className="px-2 py-1" onClick={() => { setReason(''); setOpen(true) }}>{label}</Button>
      <ConfirmDialog open={open} onOpenChange={setOpen} title={title} confirmLabel={confirmLabel} destructive={destructive} pending={pending}
        description={<span className="block space-y-2"><span className="block">{description}</span><TextInput aria-label="Reason" aria-invalid={short} placeholder="Reason (kept with the record)" value={reason} maxLength={300} onChange={(e) => setReason(e.target.value)} /></span>}
        onConfirm={() => { if (!short) { setOpen(false); onConfirm(reason.trim()) } }} />
    </>
  )
}
