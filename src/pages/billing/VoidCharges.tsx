// "Take this charge off the tenant's account": one deliberate, final action. Used from Billing and from a lease.
import { useState } from 'react'
import { Link } from 'react-router'
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'
import { api } from '../../lib/api'
import { formatCurrency, formatDate } from '../../lib/format'
import { Button } from '../../components/ui/Button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '../../components/ui/dialog'
import { Field } from '../../components/form/Field'
import { TextInput } from '../../components/form/inputs'
import { cleanAmount } from '../deposits/deposit-helpers'
import { chargeTypeLabel } from './charge-columns'
import { balanceWords, booksWords, chargeWords, correctionKey, PAGE_NAMES, paidWords, type VoidPreview, type VoidPreviewCharge, type VoidProblem } from './void-helpers'

const usd = (cents: number) => formatCurrency(cents / 100)
const alertBox = 'rounded border border-status-danger/30 bg-status-danger/10 p-2 text-sm text-status-danger'

function Problem({ p }: { p: VoidProblem }) {
  return <>{p.message}{p.page && <> <Link className="underline" to={p.page}>Open {PAGE_NAMES[p.page] ?? 'that page'}</Link></>}</>
}

export function VoidCharges({ chargeIds, onClose }: { chargeIds: string[]; onClose: () => void }) {
  const qc = useQueryClient()
  const [fees, setFees] = useState<string[]>([])
  const [reason, setReason] = useState('')
  // What was saved. Saving refreshes the lists, so the page must not ask again about charges that are now void.
  const [done, setDone] = useState<VoidPreview | null>(null)
  const q = useQuery({
    queryKey: ['void-preview', chargeIds, fees],
    queryFn: () => api.post<{ data: VoidPreview }>('/charges/void/preview', { charge_ids: chargeIds, late_fee_ids: fees }).then((r) => r.data),
    enabled: !done, placeholderData: keepPreviousData, staleTime: 0, gcTime: 0, refetchOnWindowFocus: false, retry: false,
  })
  const p = done ?? q.data
  const save = useMutation<unknown, Error, VoidPreview>({
    mutationFn: (seen) => api.post('/charges/void', { charge_ids: chargeIds, late_fee_ids: fees, token: seen.token, reason: reason.trim() }),
    onSuccess: (_, seen) => { setDone(seen); toast.success(seen.charges.length === 1 ? 'Charge voided' : `${seen.charges.length} charges voided`); void qc.invalidateQueries({ predicate: (x) => x.queryKey[0] !== 'void-preview' }) },
    // Most often something changed since the preview: show the new figures under the message.
    onError: () => { void q.refetch() },
  })
  const many = (p?.charges.length ?? chargeIds.length) !== 1
  const bad = p?.charges.filter((c) => c.problem) ?? []
  const ready = !!p && !q.isError && p.can_void && !q.isFetching && !!reason.trim()

  return (
    <Dialog open onOpenChange={(o) => { if (!o && !save.isPending) onClose() }}>
      <DialogContent className="max-h-[90dvh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>{many ? `Void ${p?.charges.length ?? chargeIds.length} charges` : 'Void this charge'}</DialogTitle>
          <DialogDescription>{p ? `${p.lease}, ${p.property}` : q.isError ? 'This could not be checked.' : 'Loading…'}</DialogDescription>
        </DialogHeader>
        {q.isError && !done && <><p role="alert" className={alertBox}>{q.error.message}</p><DialogFooter><Button type="button" variant="ghost" onClick={onClose}>Close</Button></DialogFooter></>}
        {done && <Done p={done} onClose={onClose} />}
        {p && !done && !q.isError && (
          <form className="space-y-3 text-sm text-foreground" onSubmit={(e) => { e.preventDefault(); if (ready && !save.isPending) save.mutate(p) }}>
            <ul className="max-h-44 divide-y divide-border overflow-y-auto rounded-md border border-border" aria-label="Charges to void">
              {p.charges.map((c) => (
                <li key={c.id} className="px-3 py-1.5">
                  <div className="flex justify-between gap-3">
                    <span className="min-w-0 break-words"><span className="text-muted-foreground">{formatDate(c.charge_date)} </span>{chargeWords(chargeTypeLabel(c.type), c.description)}</span>
                    <span className="shrink-0 font-mono">{usd(c.amount_cents)}</span>
                  </div>
                  {c.problem && <p className="mt-0.5 text-status-danger"><Problem p={c.problem} /></p>}
                </li>
              ))}
            </ul>
            {!p.can_void ? (
              <>
                {p.problems.map((x) => <p key={x.message} role="alert" className={alertBox}><Problem p={x} /></p>)}
                {many && bad.length > 0 && <p className="text-status-warning">Nothing can be voided while {bad.length === 1 ? 'one of these cannot' : `${bad.length} of these cannot`}. Close this and choose the others.</p>}
                <DialogFooter><Button type="button" variant="ghost" onClick={onClose}>Close</Button></DialogFooter>
              </>
            ) : (
              <>
                <dl className="grid grid-cols-2 gap-3 rounded-md bg-muted p-3">
                  <div><dt className="text-xs text-muted-foreground">Tenant now</dt><dd className="font-medium">{balanceWords(p.balance_before_cents)}</dd></div>
                  <div><dt className="text-xs text-muted-foreground">Tenant after</dt><dd className="font-medium">{balanceWords(p.balance_after_cents)}</dd></div>
                </dl>
                <ul className="list-disc space-y-1 pl-5">
                  <li>{paidWords(p)}</li>
                  {booksWords(p).map((t) => <li key={t}>{t}</li>)}
                  {p.charges.some((c) => c.source === 'auto') && <li>Monthly billing will not charge the same month again.</li>}
                  {p.notes.map((t) => <li key={t} className="text-status-warning">{t}</li>)}
                </ul>
                {p.late_fees.length > 0 && (
                  <fieldset className="rounded-md border border-border p-3">
                    <legend className="px-1 text-xs text-muted-foreground">Late fees charged only because of this</legend>
                    {p.late_fees.map((f) => (
                      <label key={f.id} className="flex items-center gap-2 py-1">
                        <input type="checkbox" className="size-4 accent-navy" checked={fees.includes(f.id)} disabled={save.isPending}
                          onChange={(e) => setFees((old) => (e.target.checked ? [...old, f.id] : old.filter((x) => x !== f.id)))} />
                        <span>Also void the late fee of {formatDate(f.charge_date)}, <span className="font-mono">{usd(f.amount_cents)}</span></span>
                      </label>
                    ))}
                  </fieldset>
                )}
                <Field label="Reason" htmlFor="void-reason" required hint="Kept with the charge and in the books. The tenant is not told.">
                  <TextInput id="void-reason" maxLength={500} value={reason} disabled={save.isPending} placeholder="e.g. Moved out October 31" onChange={(e) => setReason(e.target.value)} />
                </Field>
                <p className="text-muted-foreground">
                  This is final and dated today, {formatDate(p.today)}. The charge stays listed, struck through. If the amount was wrong, void it and then bill the right amount as a new charge: the next step offers it.
                </p>
                {save.isError && <p role="alert" className={alertBox}>{save.error.message}</p>}
                <DialogFooter>
                  <Button type="button" variant="ghost" disabled={save.isPending} onClick={onClose}>Cancel</Button>
                  <Button type="submit" variant="danger" disabled={!ready || save.isPending}>{save.isPending ? 'Voiding…' : many ? `Void ${p.charges.length} charges` : 'Void charge'}</Button>
                </DialogFooter>
              </>
            )}
          </form>
        )}
      </DialogContent>
    </Dialog>
  )
}

export function Done({ p, onClose }: { p: VoidPreview; onClose: () => void }) {
  const [again, setAgain] = useState<VoidPreviewCharge | null>(null)
  const [added, setAdded] = useState<string[]>([])
  const chosen = p.charges.filter((c) => !c.late_fee_offered)
  if (again) return <Corrected charge={again} leaseId={p.lease_id} onBack={() => setAgain(null)} onAdded={() => { if (chosen.length === 1) onClose(); else { setAdded([...added, again.id]); setAgain(null) } }} />
  const left = chosen.filter((c) => !added.includes(c.id))
  return (
    <div className="space-y-3 text-sm text-foreground">
      <p>Voided. {p.lease} {added.length ? 'now has the new charge too' : `now ${balanceWords(p.balance_after_cents)}`}.</p>
      {p.entity_id && p.charges.some((c) => c.comes_off) && <p>Next, <Link className="text-navy underline" to={`/books/ar-posting?entity=${p.entity_id}`}>post tenant activity</Link> to take {p.charges.length === 1 ? 'it' : 'them'} off the books.</p>}
      {left.length > 0 && <p>If an amount was wrong, bill the right one now. It is not offered again after you close this.</p>}
      {chosen.length > 1 && (
        <ul className="max-h-44 divide-y divide-border overflow-y-auto rounded-md border border-border" aria-label="Voided charges">
          {left.map((c) => (
            <li key={c.id} className="flex flex-wrap items-center justify-between gap-2 px-3 py-1.5">
              <span className="min-w-0 break-words"><span className="text-muted-foreground">{formatDate(c.charge_date)} </span>{chargeWords(chargeTypeLabel(c.type), c.description)}</span>
              <Button type="button" variant="ghost" onClick={() => setAgain(c)}>Bill a corrected amount</Button>
            </li>
          ))}
        </ul>
      )}
      <DialogFooter>
        {chosen.length === 1 && <Button type="button" variant="ghost" onClick={() => setAgain(chosen[0])}>Bill a corrected amount</Button>}
        <Button type="button" onClick={onClose}>Done</Button>
      </DialogFooter>
    </div>
  )
}

/** The same charge with another amount, as a new manual charge. */
function Corrected({ charge: c, leaseId, onBack, onAdded }: { charge: VoidPreviewCharge; leaseId: string; onBack: () => void; onAdded: () => void }) {
  const qc = useQueryClient()
  const [amount, setAmount] = useState('')
  const clean = amount.trim() ? cleanAmount(amount) : null
  const save = useMutation<unknown, Error>({
    mutationFn: () => api.post('/charges', { lease_id: leaseId, type: c.type, charge_date: c.charge_date, due_date: c.due_date, period_start: c.period_start, period_end: c.period_end, amount: Number(clean), ...(c.description ? { description: c.description } : {}), idempotency_key: correctionKey(c.id) }),
    onSuccess: () => { toast.success('Charge added'); void qc.invalidateQueries({ predicate: (x) => x.queryKey[0] !== 'void-preview' }); onAdded() },
  })
  const ok = !!clean && Number(clean) > 0
  return (
    <form className="space-y-3 text-sm text-foreground" onSubmit={(e) => { e.preventDefault(); if (ok && !save.isPending) save.mutate() }}>
      <p>A new {chargeTypeLabel(c.type).toLowerCase()} charge dated {formatDate(c.charge_date)}, due {formatDate(c.due_date)}, in place of the {usd(c.amount_cents)} one. Automatic payment does not collect it.</p>
      <Field label="Right amount" htmlFor="void-corrected" required error={amount.trim() && !ok ? 'Use dollars and cents, like 850.00' : undefined}>
        <TextInput id="void-corrected" inputMode="decimal" className="font-mono" placeholder="0.00" value={amount} onChange={(e) => setAmount(e.target.value)} />
      </Field>
      {save.isError && <p role="alert" className={alertBox}>{save.error.message}</p>}
      <DialogFooter>
        <Button type="button" variant="ghost" disabled={save.isPending} onClick={onBack}>Back</Button>
        <Button type="submit" disabled={!ok || save.isPending}>{save.isPending ? 'Adding…' : 'Add charge'}</Button>
      </DialogFooter>
    </form>
  )
}
