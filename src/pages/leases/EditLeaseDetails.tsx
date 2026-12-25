import { useState } from 'react'
import { toast } from 'sonner'
import { useSaveMutation } from '../../lib/mutations'
import { Button } from '../../components/ui/Button'
import { Field } from '../../components/form/Field'
import { NumberInput, Select, Textarea } from '../../components/form/inputs'
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '../../components/ui/sheet'
import { canClose, detailsBody, detailsForm, type DetailsForm, type LeaseDetails } from './lease-details-helpers'

/** What the lease states and does not bill. Rent, CAM and the end date are under Change terms. */
export function EditLeaseDetails({ lease, today }: { lease: LeaseDetails; today: string }) {
  const [opened, setOpened] = useState<{ values: DetailsForm; version: number } | null>(null)
  const [form, setForm] = useState<DetailsForm>(() => detailsForm(lease))
  const [error, setError] = useState<string | null>(null)
  const close = () => setOpened(null)
  const save = useSaveMutation({
    method: 'put', path: `/leases/${lease.id}`, invalidate: [['lease', lease.id], ['leases'], ['rent-roll'], ['collections'], ['dashboard']],
    onSuccess: () => { toast.success('Lease details saved'); close() },
  })
  const set = (patch: Partial<DetailsForm>) => setForm((f) => ({ ...f, ...patch }))
  const over = canClose(lease, today)
  function submit(e: React.FormEvent) {
    e.preventDefault()
    if (!opened) return
    const out = detailsBody(opened.values, form)
    if ('error' in out) { setError(out.error); return }
    setError(null)
    if (Object.keys(out.fields).length === 0) { close(); return }
    save.mutate({ ...out.fields, version: opened.version })
  }
  const problem = error ?? save.error?.message
  return (
    <>
      <Button type="button" variant="ghost" className="border border-border" onClick={() => { const values = detailsForm(lease); setForm(values); setError(null); save.reset(); setOpened({ values, version: lease.version }) }}>Edit details</Button>
      <Sheet open={opened !== null} onOpenChange={(o) => { if (!o && !save.isPending) close() }}>
        <SheetContent>
          <SheetHeader>
            <SheetTitle>Edit lease details</SheetTitle>
            <SheetDescription>Nothing here changes a charge. For rent, CAM or the end date, use Change terms.</SheetDescription>
          </SheetHeader>
          <form className="flex-1 overflow-y-auto px-4 pb-4" onSubmit={submit} noValidate>
            {over && (
              <Field label="Status" htmlFor="details-status" hint="This lease is past its end date, so it no longer bills. Marking it ended takes it off the list of leases to sort out.">
                <Select id="details-status" value={form.status} onChange={(e) => set({ status: e.target.value })}>
                  <option value={lease.status}>{lease.status === 'pending' ? 'Pending' : 'Active'}</option>
                  <option value="expired">Ended at the end of its term</option>
                  <option value="terminated">Ended early</option>
                </Select>
              </Field>
            )}
            <Field label="Security deposit in the lease" htmlFor="details-deposit" hint="What the lease states. Money received is recorded under Security deposits.">
              <NumberInput id="details-deposit" min="0" step="0.01" value={form.deposit} onChange={(e) => set({ deposit: e.target.value })} />
            </Field>
            <Field label="TI allowance (optional)" htmlFor="details-ti"><NumberInput id="details-ti" min="0" step="0.01" value={form.ti} onChange={(e) => set({ ti: e.target.value })} /></Field>
            <Field label="Notes" htmlFor="details-notes"><Textarea id="details-notes" rows={5} value={form.notes} onChange={(e) => set({ notes: e.target.value })} /></Field>
            {problem && <p role="alert" className="mb-3 rounded-md border border-status-danger/30 bg-status-danger/5 p-2 text-sm text-status-danger">{problem}</p>}
            <div className="flex gap-3">
              <Button type="submit" disabled={save.isPending}>{save.isPending ? 'Saving…' : 'Save'}</Button>
              <Button type="button" variant="ghost" disabled={save.isPending} onClick={close}>Cancel</Button>
            </div>
          </form>
        </SheetContent>
      </Sheet>
    </>
  )
}
