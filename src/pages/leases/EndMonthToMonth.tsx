import { useState } from 'react'
import { toast } from 'sonner'
import { useSaveMutation } from '../../lib/mutations'
import { Button } from '../../components/ui/Button'
import { Field } from '../../components/form/Field'
import { DateInput } from '../../components/form/inputs'
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '../../components/ui/sheet'

/** A month-to-month lease has no end until someone enters one. After that it is an ordinary lease and can be extended. */
export function EndMonthToMonth({ leaseId, version }: { leaseId: string; version: number }) {
  const [open, setOpen] = useState(false)
  const [end, setEnd] = useState('')
  // The lease as it was when this opened, not as a refresh behind it may have made it.
  const [opened, setOpened] = useState(version)
  const save = useSaveMutation({
    method: 'put', path: `/leases/${leaseId}`, invalidate: [['lease', leaseId], ['leases'], ['rent-roll'], ['critical-dates']],
    onSuccess: () => { toast.success('End date saved'); setOpen(false) },
  })
  return (
    <>
      <Button onClick={() => { setOpened(version); setOpen(true) }}>Set an end date</Button>
      <Sheet open={open} onOpenChange={setOpen}>
        <SheetContent>
          <SheetHeader>
            <SheetTitle>End the month-to-month term</SheetTitle>
            <SheetDescription>Billing stops after this date. If the tenant signed a new term, save the day before it starts, then use Extend lease.</SheetDescription>
          </SheetHeader>
          <form className="px-4 pb-4" onSubmit={(e) => { e.preventDefault(); if (end) save.mutate({ end_date: end, version: opened }) }}>
            <Field label="Last day" htmlFor="mtm-end" required error={save.error?.message}><DateInput id="mtm-end" value={end} onChange={(e) => setEnd(e.target.value)} /></Field>
            <div className="flex justify-end gap-3">
              <Button type="button" variant="ghost" onClick={() => setOpen(false)}>Cancel</Button>
              <Button type="submit" disabled={!end || save.isPending}>{save.isPending ? 'Saving…' : 'Save'}</Button>
            </div>
          </form>
        </SheetContent>
      </Sheet>
    </>
  )
}
