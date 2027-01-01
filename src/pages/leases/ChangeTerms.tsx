import { useState } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'
import { api } from '../../lib/api'
import { Button } from '../../components/ui/Button'
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '../../components/ui/sheet'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '../../components/ui/table'
import { Field } from '../../components/form/Field'
import { Checkbox, DateInput, NumberInput, Select } from '../../components/form/inputs'
import { formatCurrency, formatDate } from '../../lib/format'
import { isOpenEnd } from '../../../server/lib/open-end'
import { activeConcessions, buildChangeBody, emptyChangeForm, freeRentOnFile, monthSpans, type ChangeBody, type ChangeForm, type ChangeLease } from './change-terms-helpers'
import { monthLabel } from './extend-lease-helpers'

export interface ChangePreviewData {
  end_date: string
  rent: { effective_start: string; effective_end: string; base_rent_monthly: number }[]
  free_rent: { period_start: string; period_end: string }[]
  waived: number
  upcoming: { period: string; before: number | null; after: number | null }[]
  billed: { period: string; billed: number; now: number }[]
  open_month: { period: string; total: number } | null
  not_billed: string[]
  warnings: string[]
}
const endLabel = (d: string) => (isOpenEnd(d) ? 'month to month' : formatDate(d))
const signed = (n: number) => `${n > 0 ? '+' : ''}${formatCurrency(n)}`

/** Review step: what the server's billing code says will bill before and after the change. */
export function ChangeReview({ preview }: { preview: ChangePreviewData }) {
  return (
    <div className="space-y-5 text-sm text-foreground">
      <section>
        <h3 className="mb-1 font-medium">What each month will bill</h3>
        {preview.upcoming.length === 0 ? <p>No month still to come is affected.</p> : (
          <Table>
            <TableHeader><TableRow><TableHead>Month</TableHead><TableHead className="text-right">Now</TableHead><TableHead className="text-right">After</TableHead></TableRow></TableHeader>
            <TableBody>
              {preview.upcoming.map((m) => (
                <TableRow key={m.period}>
                  <TableCell>{monthLabel(m.period)}</TableCell>
                  <TableCell className="text-right font-mono">{m.before === null ? 'Cannot bill' : formatCurrency(m.before)}</TableCell>
                  <TableCell className={`text-right font-mono ${m.before === m.after ? '' : 'font-semibold'}`}>{m.after === null ? 'Cannot bill' : formatCurrency(m.after)}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
        <p className="mt-1 text-muted-foreground">Rent, CAM and other monthly charges together.</p>
      </section>
      {preview.rent.length > 0 && (
        <section>
          <h3 className="mb-1 font-medium">Base rent from the change on</h3>
          <dl className="space-y-1">
            {preview.rent.map((r) => (
              <div key={r.effective_start} className="flex justify-between gap-3">
                <dt className="text-muted-foreground">{formatDate(r.effective_start)} – {endLabel(r.effective_end)}</dt>
                <dd>{formatCurrency(r.base_rent_monthly)}/mo</dd>
              </div>
            ))}
          </dl>
        </section>
      )}
      {preview.free_rent.length > 0 && (
        <section>
          <h3 className="mb-1 font-medium">Free base rent</h3>
          <ul>{preview.free_rent.map((p) => <li key={p.period_start}>{formatDate(p.period_start)} – {formatDate(p.period_end)}</li>)}</ul>
          {preview.waived > 0 && <p className="mt-1">The periods you are adding waive <strong>{formatCurrency(preview.waived)}</strong> of rent in total.</p>}
          <p className="mt-1 text-muted-foreground">CAM and other monthly charges still bill.</p>
        </section>
      )}
      <p>The lease ends: <strong>{endLabel(preview.end_date)}</strong>.</p>
      {preview.open_month && (
        <p>{monthLabel(preview.open_month.period)} may still bill {formatCurrency(preview.open_month.total)} automatically in the next few days. Don&apos;t post it by hand before the 4th.</p>
      )}
      {preview.billed.length > 0 && (
        <section className="rounded-md border border-status-warning/30 bg-status-warning/5 p-3">
          <h3 className="font-medium">Already billed at a different amount</h3>
          <ul className="my-1">
            {preview.billed.map((m) => (
              <li key={m.period}>{monthLabel(m.period)}: billed {formatCurrency(m.billed)}, would now be {formatCurrency(m.now)} ({signed(Math.round((m.now - m.billed) * 100) / 100)})</li>
            ))}
          </ul>
          <p>Saving doesn&apos;t change these charges. If the difference is owed or due back, post or void charges yourself.</p>
        </section>
      )}
      {preview.not_billed.length > 0 && (
        <p>This app never billed {monthSpans(preview.not_billed).map((s) => (s.from === s.to ? monthLabel(s.from) : `${monthLabel(s.from)} to ${monthLabel(s.to)}`)).join(', ')}. Saving doesn&apos;t bill it.</p>
      )}
      {preview.warnings.length > 0 && (
        <ul className="list-disc space-y-1 pl-5 text-status-warning">{preview.warnings.map((w) => <li key={w}>{w}</li>)}</ul>
      )}
    </div>
  )
}

export function ChangeTerms({ lease }: { lease: ChangeLease }) {
  const today = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York' }).format(new Date())
  const [open, setOpen] = useState(false)
  const [form, setForm] = useState<ChangeForm>(() => emptyChangeForm(lease, today()))
  // What the form opened with. A background refresh of the page must not make a stale form look current.
  const opened = () => ({ version: lease.version, concession_ids: activeConcessions(lease).map((c) => c.id), rent_ids: (lease.lease_rent_schedule ?? []).filter((r) => r.superseded_at === null).map((r) => r.id), onFile: freeRentOnFile(lease) })
  const [seen, setSeen] = useState(opened)
  const [error, setError] = useState<string | null>(null)
  // The body that was reviewed is the body that is saved.
  const [reviewed, setReviewed] = useState<{ body: ChangeBody; preview: ChangePreviewData & { review_id: string } } | null>(null)
  const qc = useQueryClient()
  const path = `/leases/${lease.id}/terms`

  const review = useMutation<{ data: ChangePreviewData & { review_id: string } }, Error, ChangeBody>({
    mutationFn: (body) => api.post(`${path}/preview`, body),
    onSuccess: (res, body) => setReviewed({ body, preview: res.data }),
  })
  const save = useMutation<unknown, Error, ChangeBody & { review_id: string }>({
    mutationFn: (body) => api.post(path, body),
    onSuccess: () => {
      // Rent and end dates feed most pages (rent roll, renewals, critical dates, unbilled leases).
      void qc.invalidateQueries()
      toast.success('Lease terms changed')
      setOpen(false)
    },
  })
  function start() {
    setForm(emptyChangeForm(lease, today()))
    setSeen(opened())
    setReviewed(null)
    setError(null)
    review.reset()
    save.reset()
    setOpen(true)
  }
  const set = (patch: Partial<ChangeForm>) => setForm((f) => ({ ...f, ...patch }))
  const setStep = (i: number, patch: Partial<ChangeForm['steps'][number]>) => setForm((f) => ({ ...f, steps: f.steps.map((s, n) => (n === i ? { ...s, ...patch } : s)) }))
  function submit(e: React.FormEvent) {
    e.preventDefault()
    const out = buildChangeBody(seen, form)
    if ('error' in out) { setError(out.error); return }
    setError(null)
    review.mutate(out.body)
  }
  const setFree = (i: number, patch: Partial<ChangeForm['freePeriods'][number]>) => setForm((f) => ({ ...f, freePeriods: f.freePeriods.map((p, n) => (n === i ? { ...p, ...patch } : p)) }))
  const problem = reviewed ? save.error?.message : error ?? review.error?.message

  return (
    <>
      <Button type="button" variant="ghost" className="border border-border" onClick={start}>Change terms</Button>
      <Sheet open={open} onOpenChange={(o) => { if (!save.isPending) setOpen(o) }}>
        <SheetContent>
          <SheetHeader>
            <SheetTitle>{reviewed ? 'Check before saving' : 'Change terms'}</SheetTitle>
            <SheetDescription>{reviewed ? 'Nothing is saved yet.' : 'You will see what each month bills before anything is saved.'}</SheetDescription>
          </SheetHeader>
          <div className="flex-1 overflow-y-auto px-4 pb-4">
            {reviewed ? <ChangeReview preview={reviewed.preview} /> : (
              <form id="change-terms" onSubmit={submit} noValidate>
                <Field label="Why is it changing?" htmlFor="change-kind" required hint={form.kind === 'amendment' ? 'The tenant sees that the lease was amended and the date, not the details.' : form.kind === 'correction' ? 'The tenant sees no amendment. The change history keeps the old values.' : undefined}>
                  <Select id="change-kind" value={form.kind} onChange={(e) => set({ kind: e.target.value as ChangeForm['kind'] })}>
                    <option value="">Choose…</option>
                    <option value="amendment">Signed amendment</option>
                    <option value="correction">Fixing a mistake in this app</option>
                  </Select>
                </Field>
                <Checkbox id="change-rent" label="Base rent" checked={form.rent} onChange={(e) => set({ rent: e.target.checked })} />
                {form.rent && (
                  <div className="mb-4 border-l-2 border-border pl-3">
                    {form.steps.map((s, i) => (
                      <div key={i} className="grid grid-cols-1 gap-x-3 sm:grid-cols-2">
                        <Field label={i === 0 ? 'New rent starts' : 'Then changes on'} htmlFor={`change-start-${i}`}>
                          <DateInput id={`change-start-${i}`} value={s.start} onChange={(e) => setStep(i, { start: e.target.value })} />
                        </Field>
                        <Field label="Rent per month" htmlFor={`change-rent-${i}`}>
                          <NumberInput id={`change-rent-${i}`} min="0" step="0.01" value={s.rent} onChange={(e) => setStep(i, { rent: e.target.value })} />
                        </Field>
                        {i > 0 && (
                          <Button type="button" variant="ghost" className="-mt-3 mb-2 justify-self-start sm:col-span-2" onClick={() => set({ steps: form.steps.filter((_, n) => n !== i) })}>Remove this change</Button>
                        )}
                      </div>
                    ))}
                    <Button type="button" variant="ghost" onClick={() => set({ steps: [...form.steps, { start: '', rent: '' }] })}>+ Add a later change</Button>
                    <p className="mt-1 text-sm text-muted-foreground">These rents replace everything scheduled from the first date to the lease end.</p>
                  </div>
                )}
                <Checkbox id="change-cam" label="CAM estimate" checked={form.cam} onChange={(e) => set({ cam: e.target.checked })} />
                {form.cam && (
                  <div className="mb-4 grid grid-cols-1 gap-x-3 border-l-2 sm:grid-cols-2 border-border pl-3">
                    <Field label="New CAM starts" htmlFor="change-cam-start"><DateInput id="change-cam-start" value={form.camStart} onChange={(e) => set({ camStart: e.target.value })} /></Field>
                    <Field label="CAM per month" htmlFor="change-cam-amount"><NumberInput id="change-cam-amount" min="0" step="0.01" value={form.camAmount} onChange={(e) => set({ camAmount: e.target.value })} /></Field>
                  </div>
                )}
                <Checkbox id="change-free" label="Free rent" checked={form.free} onChange={(e) => set({ free: e.target.checked })} />
                {form.free && (
                  <div className="mb-4 border-l-2 border-border pl-3">
                    {seen.onFile.map((c) => (
                      <Checkbox key={c.id} id={`change-free-remove-${c.id}`} label={`Remove ${formatDate(c.period_start)} – ${formatDate(c.period_end)}`} checked={form.freeRemove.includes(c.id)}
                        onChange={(e) => set({ freeRemove: e.target.checked ? [...form.freeRemove, c.id] : form.freeRemove.filter((x) => x !== c.id) })} />
                    ))}
                    {form.freePeriods.map((p, i) => (
                      <div key={i} className="grid grid-cols-1 gap-x-3 sm:grid-cols-2">
                        <Field label="First free day" htmlFor={`change-free-from-${i}`}>
                          <DateInput id={`change-free-from-${i}`} value={p.from} onChange={(e) => setFree(i, { from: e.target.value })} />
                        </Field>
                        <Field label="Last free day" htmlFor={`change-free-to-${i}`}>
                          <DateInput id={`change-free-to-${i}`} value={p.to} onChange={(e) => setFree(i, { to: e.target.value })} />
                        </Field>
                        {i > 0 && (
                          <Button type="button" variant="ghost" className="-mt-3 mb-2 justify-self-start sm:col-span-2" onClick={() => set({ freePeriods: form.freePeriods.filter((_, n) => n !== i) })}>Remove this period</Button>
                        )}
                      </div>
                    ))}
                    <Button type="button" variant="ghost" onClick={() => set({ freePeriods: [...form.freePeriods, { from: '', to: '' }] })}>+ Add another period</Button>
                    <p className="mt-1 text-sm text-muted-foreground">Only base rent is free. CAM and other monthly charges still bill. If the lease takes free rent away from a tenant in default, check that before the month bills: this app doesn&apos;t.</p>
                  </div>
                )}
                <Checkbox id="change-end" label="End the lease early" checked={form.end} onChange={(e) => set({ end: e.target.checked })} />
                {form.end && (
                  <div className="mb-4 border-l-2 border-border pl-3">
                    <Field label="New last day" htmlFor="change-end-date" hint={`Now: ${endLabel(lease.end_date)}. Billing stops after the new last day.`}>
                      <DateInput id="change-end-date" value={form.newEnd} onChange={(e) => set({ newEnd: e.target.value })} />
                    </Field>
                  </div>
                )}
              </form>
            )}
            {problem && <p role="alert" className="my-3 rounded-md border border-status-danger/30 bg-status-danger/5 p-2 text-sm text-status-danger">{problem}</p>}
            <div className="mt-4 flex gap-3">
              {reviewed ? (
                <>
                  <Button type="button" disabled={save.isPending} onClick={() => save.mutate({ ...reviewed.body, review_id: reviewed.preview.review_id })}>{save.isPending ? 'Saving…' : 'Save change'}</Button>
                  <Button type="button" variant="ghost" disabled={save.isPending} onClick={() => { setReviewed(null); save.reset() }}>Back</Button>
                </>
              ) : (
                <>
                  <Button type="submit" form="change-terms" disabled={review.isPending}>{review.isPending ? 'Checking…' : 'Review'}</Button>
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
