import { useState } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { api } from '../../lib/api'
import { Button } from '../../components/ui/Button'
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '../../components/ui/sheet'
import { Field } from '../../components/form/Field'
import { DateInput, NumberInput, TextInput } from '../../components/form/inputs'
import { formatCurrency, formatDate } from '../../lib/format'
import { buildExtensionBody, emptyExtensionForm, monthLabel, type ExtensionBody, type ExtensionForm, type ExtensionLease } from './extend-lease-helpers'

interface MonthTotal { period: string; total: number }
interface Preview {
  rent: { effective_start: string; effective_end: string; base_rent_monthly: number }[]
  past_months: MonthTotal[]
  open_month: MonthTotal | null
  review_id: string
  next_month: MonthTotal | null
  cam_change: { effective_start: string; amount_monthly: number } | null
  warnings: string[]
}

/** Review step: exactly what the server's billing engine says the extension will do. */
export function ExtensionReview({ preview, newEnd }: { preview: Omit<Preview, 'review_id'>; newEnd: string }) {
  return (
    <div className="space-y-4 text-sm text-navy">
      <p>The lease will end <strong>{formatDate(newEnd)}</strong>.</p>
      <dl className="space-y-1">
        {preview.rent.map((r) => (
          <div key={r.effective_start} className="flex justify-between gap-3">
            <dt className="text-status-neutral">{formatDate(r.effective_start)} – {formatDate(r.effective_end)}</dt>
            <dd>{formatCurrency(r.base_rent_monthly)}/mo</dd>
          </div>
        ))}
      </dl>
      {preview.cam_change && <p>CAM changes to {formatCurrency(preview.cam_change.amount_monthly)}/mo from {formatDate(preview.cam_change.effective_start)}.</p>}
      {preview.next_month && <p>{monthLabel(preview.next_month.period)} will bill {formatCurrency(preview.next_month.total)}, including CAM and other monthly charges.</p>}
      {preview.open_month && (
        <p>{monthLabel(preview.open_month.period)} ({formatCurrency(preview.open_month.total)}) may still bill automatically in the next few days. Don&apos;t post it by hand before the 4th.</p>
      )}
      {preview.past_months.length > 0 && (
        <div className="rounded-md border border-status-warning/30 bg-status-warning/5 p-3">
          <p className="font-medium">These months are past their automatic billing dates. Saving doesn&apos;t bill them:</p>
          <ul>
            {preview.past_months.map((m) => <li key={m.period}>{monthLabel(m.period)}: {formatCurrency(m.total)}</li>)}
          </ul>
          <p>Check QuickBooks and the lease&apos;s charges before you post any of them.</p>
        </div>
      )}
      {preview.warnings.length > 0 && (
        <ul className="list-disc space-y-1 pl-5 text-status-warning">
          {preview.warnings.map((w) => <li key={w}>{w}</li>)}
        </ul>
      )}
    </div>
  )
}

export function ExtendLease({ lease }: { lease: ExtensionLease }) {
  const [open, setOpen] = useState(false)
  const [form, setForm] = useState<ExtensionForm>(() => emptyExtensionForm(lease))
  const [error, setError] = useState<string | null>(null)
  // The body that was reviewed is the body that is saved.
  const [reviewed, setReviewed] = useState<{ body: ExtensionBody; preview: Preview } | null>(null)
  const qc = useQueryClient()
  const path = `/leases/${lease.id}/extension`

  const review = useMutation<{ data: Preview }, Error, ExtensionBody>({
    mutationFn: (body) => api.post<{ data: Preview }>(`${path}/preview`, body),
    onSuccess: (res, body) => setReviewed({ body, preview: res.data }),
  })
  const save = useMutation<unknown, Error, ExtensionBody & { review_id: string }>({
    mutationFn: (body) => api.post(path, body),
    onSuccess: () => {
      // End dates and rent feed most pages (rent roll, renewals, critical dates, unbilled leases).
      void qc.invalidateQueries()
      setOpen(false)
    },
  })

  function start() {
    setForm(emptyExtensionForm(lease))
    setReviewed(null)
    setError(null)
    review.reset()
    save.reset()
    setOpen(true)
  }
  const setStep = (i: number, patch: Partial<ExtensionForm['steps'][number]>) =>
    setForm((f) => ({ ...f, steps: f.steps.map((s, n) => (n === i ? { ...s, ...patch } : s)) }))

  function submit(e: React.FormEvent) {
    e.preventDefault()
    const out = buildExtensionBody(lease, form)
    if ('error' in out) { setError(out.error); return }
    setError(null)
    review.mutate(out.body)
  }
  const problem = reviewed ? save.error?.message : error ?? review.error?.message

  return (
    <>
      <Button type="button" onClick={start}>Extend lease</Button>
      <Sheet open={open} onOpenChange={(o) => { if (!save.isPending) setOpen(o) }}>
        <SheetContent>
          <SheetHeader>
            <SheetTitle>Extend lease</SheetTitle>
            <SheetDescription>Enter the terms from the signed addendum. Current end date: {formatDate(lease.end_date)}.</SheetDescription>
          </SheetHeader>
          <div className="flex-1 overflow-y-auto px-4 pb-4">
            {reviewed ? (
              <ExtensionReview preview={reviewed.preview} newEnd={reviewed.body.new_end_date} />
            ) : (
              <form id="extend-lease" onSubmit={submit}>
                <Field label="New end date" htmlFor="extend-end">
                  <DateInput id="extend-end" value={form.newEnd} onChange={(e) => setForm((f) => ({ ...f, newEnd: e.target.value }))} required />
                </Field>
                {form.steps.map((s, i) => (
                  <div key={i} className="grid grid-cols-2 gap-3">
                    <Field label={i === 0 ? 'New rent starts' : 'Rent changes'} htmlFor={`extend-start-${i}`}>
                      <DateInput id={`extend-start-${i}`} value={s.start} onChange={(e) => setStep(i, { start: e.target.value })} required />
                    </Field>
                    <Field label="Base rent per month" htmlFor={`extend-rent-${i}`}>
                      <NumberInput id={`extend-rent-${i}`} min="0" step="0.01" value={s.rent} onChange={(e) => setStep(i, { rent: e.target.value })} required />
                    </Field>
                  </div>
                ))}
                <div className="mb-4 flex gap-3">
                  <Button type="button" variant="ghost" onClick={() => setForm((f) => ({ ...f, steps: [...f.steps, { start: '', rent: '' }] }))}>+ Add rent increase</Button>
                  {form.steps.length > 1 && (
                    <Button type="button" variant="ghost" onClick={() => setForm((f) => ({ ...f, steps: f.steps.slice(0, -1) }))}>Remove last</Button>
                  )}
                </div>
                <Field label="New CAM per month (blank = no change)" htmlFor="extend-cam">
                  <NumberInput id="extend-cam" min="0" step="0.01" value={form.cam} placeholder={formatCurrency(lease.cam_estimate_monthly)} onChange={(e) => setForm((f) => ({ ...f, cam: e.target.value }))} />
                </Field>
                {form.cam.trim() !== '' && (
                  <Field label="New CAM starts" htmlFor="extend-cam-start">
                    <DateInput id="extend-cam-start" value={form.camStart || form.steps[0].start} onChange={(e) => setForm((f) => ({ ...f, camStart: e.target.value }))} />
                  </Field>
                )}
                <Field label="Next option notice deadline (optional)" htmlFor="extend-notice">
                  <DateInput id="extend-notice" value={form.noticeDate} onChange={(e) => setForm((f) => ({ ...f, noticeDate: e.target.value }))} />
                </Field>
                {form.noticeDate && (
                  <Field label="What the option is" htmlFor="extend-notice-text">
                    <TextInput id="extend-notice-text" maxLength={300} value={form.noticeText} placeholder="One 5-year renewal at fair market rent" onChange={(e) => setForm((f) => ({ ...f, noticeText: e.target.value }))} />
                  </Field>
                )}
              </form>
            )}
            {problem && (
              <p role="alert" className="my-3 rounded-md border border-status-danger/30 bg-status-danger/5 p-2 text-sm text-status-danger">{problem}</p>
            )}
            <div className="mt-4 flex gap-3">
              {reviewed ? (
                <>
                  <Button type="button" disabled={save.isPending} onClick={() => save.mutate({ ...reviewed.body, review_id: reviewed.preview.review_id })}>{save.isPending ? 'Saving…' : 'Save extension'}</Button>
                  <Button type="button" variant="ghost" disabled={save.isPending} onClick={() => { setReviewed(null); save.reset() }}>Back</Button>
                </>
              ) : (
                <>
                  <Button type="submit" form="extend-lease" disabled={review.isPending}>{review.isPending ? 'Checking…' : 'Review'}</Button>
                  <Button type="button" variant="ghost" onClick={() => setOpen(false)}>Cancel</Button>
                </>
              )}
            </div>
          </div>
        </SheetContent>
      </Sheet>
    </>
  )
}
