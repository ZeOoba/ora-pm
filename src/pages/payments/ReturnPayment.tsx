// "The bank returned this payment": one deliberate, final action. Used from Payments and from a bank line.
import { useState } from 'react'
import { Link } from 'react-router'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'
import { api } from '../../lib/api'
import { formatCurrency, formatDate } from '../../lib/format'
import { Button } from '../../components/ui/Button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '../../components/ui/dialog'
import { Field } from '../../components/form/Field'
import { DateInput, Select, TextInput } from '../../components/form/inputs'
import { cleanAmount } from '../deposits/deposit-helpers'

export type ReturnPreview = {
  payment_id: string; lease: string; payment_date: string; amount_cents: number; method: string; status: string | null; returned_on: string | null
  entity_id: string | null; company: string | null; accounting_basis: 'accrual' | 'cash' | null; earliest: string; earliest_why: string | null; today: string; problem: string | null
  locked_through: string | null; deposit_paid_out_cents: number; deposit_short_cents: number; deposit_used_cents: number; owed_back_recorded: boolean; owed_back_account_id: string | null
  accounts: { id: string; number: string | null; qb_name: string }[]
}
const REASONS = ['Insufficient funds', 'Account closed', 'Payment stopped', 'Refer to maker', 'Other']
const usd = (cents: number) => formatCurrency(cents / 100)

/** What the books will do with that date, in one sentence. */
export function booksNote(p: Pick<ReturnPreview, 'entity_id' | 'locked_through'>, date: string): string {
  if (!p.entity_id) return ''
  const locked = p.locked_through && date && date.slice(0, 7) <= p.locked_through.slice(0, 7)
  return locked ? 'That month is closed, so the books show it on the first day of the next open month.' : 'The books show it on this day once tenant activity is posted.'
}

/**
 * paymentId's bank return. `defaultDate`: the bank line's date. With a payment already returned or failed, it only
 * asks where a refunded deposit the tenant owes back is kept.
 */
export function ReturnPayment({ paymentId, defaultDate, onClose, onDone }: { paymentId: string; defaultDate?: string; onClose: () => void; onDone?: () => void }) {
  const qc = useQueryClient()
  const q = useQuery({ queryKey: ['payments', 'return', paymentId], queryFn: () => api.get<{ data: ReturnPreview }>(`/payments/${paymentId}/return`).then((r) => r.data) })
  const p = q.data
  const [typedDate, setDate] = useState<string | null>(null)
  const [why, setWhy] = useState(REASONS[0])
  const [detail, setDetail] = useState('')
  const [fee, setFee] = useState('')
  const [typedAccount, setAccount] = useState<string | null>(null)
  const [done, setDone] = useState(false)
  const already = p?.status === 'returned' || (p?.method === 'ach_stripe' && p.status === 'failed')
  const date = typedDate ?? (p ? (defaultDate && defaultDate >= p.earliest && defaultDate <= p.today ? defaultDate : p.earliest > p.today ? p.earliest : p.today) : '')
  const account = typedAccount ?? p?.owed_back_account_id ?? ''
  const needsAccount = !!p && p.deposit_paid_out_cents > 0 && !p.owed_back_recorded
  const reason = why === 'Other' ? detail.trim() : [why, detail.trim()].filter(Boolean).join('. ')
  const cleanFee = fee.trim() ? cleanAmount(fee) : undefined
  const refresh = () => { for (const key of [['payments'], ['ar-aging'], ['statement'], ['deposits'], ['charges']]) qc.invalidateQueries({ queryKey: key }) }
  const save = useMutation<unknown, Error>({
    mutationFn: () => already
      ? api.post(`/payments/${paymentId}/owe-back`, { account_id: account })
      : api.post(`/payments/${paymentId}/return`, { returned_on: date, reason, ...(cleanFee ? { fee: cleanFee } : {}), ...(needsAccount ? { owe_back_account_id: account } : {}) }),
    onSuccess: () => { toast.success(already ? 'Saved' : 'Recorded as returned'); refresh(); setDone(true) },
  })
  const ready = !!p && (already ? needsAccount && !!account : !p.problem && !!date && date >= p.earliest && date <= p.today && !!reason && cleanFee !== null && (!needsAccount || !!account))
  const finish = () => { onDone?.(); onClose() }

  return (
    <Dialog open onOpenChange={(o) => { if (!o && !save.isPending) { if (done) finish(); else onClose() } }}>
      <DialogContent className="max-h-[90dvh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>{already ? 'Refunded deposit' : 'Returned by the bank'}</DialogTitle>
          <DialogDescription>
            {p ? `${p.lease}: ${p.method === 'ach_stripe' ? 'online' : p.method} payment of ${usd(p.amount_cents)}, received ${formatDate(p.payment_date)}${p.returned_on ? `, returned ${formatDate(p.returned_on)}` : ''}.` : 'Loading…'}
          </DialogDescription>
        </DialogHeader>
        {q.isError && <p role="alert" className="text-sm text-status-danger">{q.error.message}</p>}
        {p && done && (
          <div className="space-y-3 text-sm text-foreground">
            {!already && <p>{p.lease} owes {usd(p.amount_cents)} again{cleanFee ? `, plus the ${formatCurrency(Number(cleanFee))} fee` : ''}.</p>}
            {p.entity_id && <p>Next, <Link className="text-navy underline" to={`/books/ar-posting?entity=${p.entity_id}`}>post tenant activity</Link>. After that the bank&apos;s line for the return can be matched under Banking.</p>}
            <DialogFooter><Button type="button" onClick={finish}>Done</Button></DialogFooter>
          </div>
        )}
        {p && !done && !already && p.problem && <><p className="text-sm text-status-warning">{p.problem}</p><DialogFooter><Button type="button" variant="ghost" onClick={onClose}>Close</Button></DialogFooter></>}
        {p && !done && already && !needsAccount && (
          <><p className="text-sm text-foreground">{p.owed_back_recorded ? 'It is already recorded that the tenant owes this deposit back.' : 'No refunded deposit depends on this payment. There is nothing to do.'}</p>
            <DialogFooter><Button type="button" variant="ghost" onClick={onClose}>Close</Button></DialogFooter></>
        )}
        {p && !done && (already ? needsAccount : !p.problem) && (
          <form onSubmit={(e) => { e.preventDefault(); if (ready && !save.isPending) save.mutate() }}>
            {!already && (
              <>
                <Field label="Date the bank returned it" htmlFor="ret-date" required hint={[p.earliest_why, booksNote(p, date)].filter(Boolean).join(' ')}
                  error={date && (date < p.earliest || date > p.today) ? `Use a date from ${formatDate(p.earliest)} to today` : undefined}>
                  <DateInput id="ret-date" min={p.earliest} max={p.today} value={date} onChange={(e) => setDate(e.target.value)} />
                </Field>
                <div className="grid gap-x-4 sm:grid-cols-2">
                  <Field label="Reason" htmlFor="ret-why" required>
                    <Select id="ret-why" value={why} onChange={(e) => setWhy(e.target.value)}>{REASONS.map((r) => <option key={r}>{r}</option>)}</Select>
                  </Field>
                  <Field label={why === 'Other' ? 'What happened' : 'Note'} htmlFor="ret-detail" required={why === 'Other'}>
                    <TextInput id="ret-detail" maxLength={400} value={detail} onChange={(e) => setDetail(e.target.value)} />
                  </Field>
                </div>
                <Field label="Fee to charge the tenant" htmlFor="ret-fee" hint="Leave empty for none. It is added to the tenant's account as an other charge."
                  error={cleanFee === null ? 'Use dollars and cents, like 35.00' : undefined}>
                  <TextInput id="ret-fee" inputMode="decimal" className="font-mono" placeholder="0.00" value={fee} onChange={(e) => setFee(e.target.value)} />
                </Field>
              </>
            )}
            {needsAccount && (
              <Field label="Account for what the tenant owes back" htmlFor="ret-account" required
                hint={`${usd(p.deposit_paid_out_cents)} of this tenant's deposit was already refunded. ${p.deposit_short_cents > 0 ? `Without this payment about ${usd(Math.min(p.deposit_short_cents, p.deposit_paid_out_cents))} of that was not theirs. ` : ''}The books keep what they owe back in this account until they pay it.`}>
                <Select id="ret-account" value={account} onChange={(e) => setAccount(e.target.value)}>
                  <option value="">Choose an account, such as Due from tenants</option>
                  {p.accounts.map((a) => <option key={a.id} value={a.id}>{a.number ? `${a.number} ` : ''}{a.qb_name}</option>)}
                </Select>
                {p.accounts.length === 0 && <p className="mt-1 text-xs text-status-warning">This company has no spare asset account. Add one, such as Due from tenants, under Books, Chart of accounts.</p>}
              </Field>
            )}
            {p.deposit_used_cents > 0 && (
              <p className="mb-3 text-sm text-status-warning">
                {usd(p.deposit_used_cents)} of the deposit this payment paid was used for damages or moved to another lease. Before the next posting run, void that record under
                {' '}<Link className="underline" to="/books/deposits">Security deposits</Link>, dated the day it was recorded, and bill damages to the tenant as a charge.
              </p>
            )}
            {!already && <p className="mb-3 text-sm text-muted-foreground">This is final. If the tenant pays again, record a new payment.</p>}
            {save.isError && <p role="alert" className="mb-3 rounded border border-status-danger/30 bg-status-danger/10 p-2 text-sm text-status-danger">{save.error.message}</p>}
            <DialogFooter>
              <Button type="button" variant="ghost" disabled={save.isPending} onClick={onClose}>Cancel</Button>
              <Button type="submit" variant={already ? undefined : 'danger'} disabled={!ready || save.isPending}>{save.isPending ? 'Saving…' : already ? 'The tenant owes it back' : 'Record as returned'}</Button>
            </DialogFooter>
          </form>
        )}
      </DialogContent>
    </Dialog>
  )
}
