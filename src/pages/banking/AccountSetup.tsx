// Add a bank account; list what was outstanding when its books started; remove a file imported by mistake.
import { useState } from 'react'
import { useMutation, useQuery } from '@tanstack/react-query'
import { toast } from 'sonner'
import { api } from '../../lib/api'
import { formatDate } from '../../lib/format'
import { Button } from '../../components/ui/Button'
import { Card } from '../../components/ui/Card'
import { QueryState } from '../../components/QueryState'
import { Field } from '../../components/form/Field'
import { DateInput, Select, TextInput } from '../../components/form/inputs'
import { ReasonButton } from './ReasonDialog'
import { accountLabel, centsText, dollars, errorText, typedCents, type BankAccount, type LedgerAccount } from './banking-helpers'

export function AddAccount({ entityId, accounts, startDate, onAdded, onCancel }: { entityId: string; accounts: LedgerAccount[]; startDate: string | null; onAdded: (id: string) => void; onCancel?: () => void }) {
  const dayBefore = startDate ? new Date(Date.parse(`${startDate}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10) : ''
  const [f, setF] = useState({ account_id: '', name: '', last4: '', opening_date: dayBefore, balance: '' })
  const add = useMutation({
    mutationFn: () => api.post<{ data: { id: string } }>('/banking/accounts', { entity_id: entityId, account_id: f.account_id, name: f.name.trim(), last4: f.last4, opening_date: f.opening_date, opening_balance: centsText(typedCents(f.balance) ?? 0) }),
    onSuccess: (r) => { toast.success('Bank account added'); onAdded(r.data.id) },
    onError: (e) => toast.error(errorText(e)),
  })
  const ready = !!f.account_id && !!f.name.trim() && f.last4.length === 4 && !!f.opening_date && typedCents(f.balance) !== null
  return (
    <Card className="p-4 sm:p-6">
      <h2 className="mb-3 text-base font-semibold text-foreground">Add a bank account</h2>
      <form className="grid gap-x-4 sm:grid-cols-2" onSubmit={(e) => { e.preventDefault(); if (ready && !add.isPending) add.mutate() }}>
        <Field label="Account in the books" htmlFor="ba-account" required>
          <Select id="ba-account" value={f.account_id} onChange={(e) => setF({ ...f, account_id: e.target.value, name: f.name || (accounts.find((a) => a.id === e.target.value)?.qb_name ?? '') })}>
            <option value="">Choose…</option>
            {accounts.filter((a) => a.account_type === 'asset').map((a) => <option key={a.id} value={a.id}>{accountLabel(a)}</option>)}
          </Select>
        </Field>
        <Field label="Name" htmlFor="ba-name" required><TextInput id="ba-name" maxLength={80} value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} /></Field>
        <Field label="Last four digits" htmlFor="ba-last4" required hint="Only these four digits are kept."><TextInput id="ba-last4" inputMode="numeric" maxLength={4} value={f.last4} onChange={(e) => setF({ ...f, last4: e.target.value.replace(/\D/g, '') })} /></Field>
        <Field label="Last statement before you start here" htmlFor="ba-date" required><DateInput id="ba-date" value={f.opening_date} onChange={(e) => setF({ ...f, opening_date: e.target.value })} /></Field>
        <Field label="Ending balance on that statement" htmlFor="ba-balance" required><TextInput id="ba-balance" inputMode="decimal" placeholder="0.00" value={f.balance} onChange={(e) => setF({ ...f, balance: e.target.value })} /></Field>
        <div className="flex gap-2 sm:col-span-2"><Button type="submit" disabled={!ready || add.isPending}>Add bank account</Button>{onCancel && <Button type="button" variant="ghost" onClick={onCancel}>Cancel</Button>}</div>
      </form>
    </Card>
  )
}

type Detail = BankAccount & {
  opening_items: { id: string; item_date: string; description: string; amount_cents: number }[]
  imports: { id: string; file_name: string; line_count: number; imported_by: string; imported_at: string }[]; starting_difference_cents: number
}
export function AccountSetup({ accountId, onChanged }: { accountId: string; onChanged: () => void }) {
  const q = useQuery({ queryKey: ['banking', 'account', accountId], queryFn: () => api.get<{ data: Detail }>(`/banking/accounts/${accountId}`) })
  const [f, setF] = useState({ date: '', text: '', check: '', amount: '', side: 'out' })
  const a = q.data?.data
  const act = useMutation({
    mutationFn: (run: () => Promise<unknown>) => run(),
    onSuccess: () => { toast.success('Saved'); onChanged() },
    onError: (e) => toast.error(errorText(e)),
  })
  const addItem = () => act.mutate(async () => {
    await api.post(`/banking/accounts/${accountId}/opening-items`, { item_date: f.date, description: f.text.trim(), check_number: f.check || null, amount: centsText((f.side === 'out' ? -1 : 1) * Math.abs(typedCents(f.amount) ?? 0)) })
    setF({ ...f, text: '', check: '', amount: '' })
  })
  return (
    <QueryState query={q}>
      {a && (
        <div className="space-y-4">
          <Card className="space-y-3 p-4 sm:p-6">
            <h2 className="text-base font-semibold text-foreground">Outstanding on {formatDate(a.opening_date)}</h2>
            <p className="text-sm text-muted-foreground">The bank had {dollars(a.opening_balance_cents)}. List checks written and deposits made by then that the bank had not cleared.</p>
            <p className={`text-sm ${a.starting_difference_cents === 0 ? 'text-status-active' : 'text-status-danger'}`}>{a.starting_difference_cents === 0 ? 'The starting balance agrees with the books.' : `${dollars(a.starting_difference_cents)} still to explain (books minus bank).`}</p>
            <ul className="divide-y divide-border">
              {a.opening_items.map((i) => (
                <li key={i.id} className="flex items-center gap-3 py-2 text-sm">
                  <span className="min-w-0 flex-1 break-words text-foreground">{i.description} <span className="text-muted-foreground">{formatDate(i.item_date)}</span></span><span className="font-mono">{dollars(i.amount_cents)}</span>
                  <Button variant="ghost" className="px-2 py-1" disabled={act.isPending} onClick={() => act.mutate(() => api.del(`/banking/opening-items/${i.id}`))}>Remove</Button>
                </li>
              ))}
            </ul>
            <form className="grid items-end gap-2 sm:grid-cols-3" onSubmit={(e) => { e.preventDefault(); addItem() }}>
              <Select aria-label="Check or deposit" value={f.side} onChange={(e) => setF({ ...f, side: e.target.value })}><option value="out">Check or payment</option><option value="in">Deposit</option></Select>
              <DateInput aria-label="Date" max={a.opening_date} value={f.date} onChange={(e) => setF({ ...f, date: e.target.value })} />
              <TextInput aria-label="Check number" placeholder="Check number, if any" inputMode="numeric" maxLength={7} value={f.check} onChange={(e) => setF({ ...f, check: e.target.value.replace(/\D/g, '').replace(/^0+/, '') })} />
              <TextInput aria-label="Paid to or from" placeholder="Paid to or from" maxLength={200} value={f.text} onChange={(e) => setF({ ...f, text: e.target.value })} />
              <TextInput aria-label="Amount" placeholder="0.00" inputMode="decimal" value={f.amount} onChange={(e) => setF({ ...f, amount: e.target.value })} />
              <Button type="submit" disabled={!f.date || !f.text.trim() || !typedCents(f.amount) || act.isPending}>Add</Button>
            </form>
          </Card>
          <Card className="space-y-2 p-4 sm:p-6">
            <h2 className="text-base font-semibold text-foreground">Imported files</h2>
            {!a.imports.length && <p className="text-sm text-muted-foreground">None yet.</p>}
            <ul className="divide-y divide-border">
              {a.imports.map((i) => (
                <li key={i.id} className="flex items-center gap-3 py-2 text-sm">
                  <span className="min-w-0 flex-1 break-words text-foreground">{i.file_name} <span className="text-muted-foreground">{i.line_count} lines, {formatDate(i.imported_at)}, {i.imported_by}</span></span>
                  <ReasonButton label="Remove…" title={`Remove the lines from ${i.file_name}?`} confirmLabel="Remove lines" destructive pending={act.isPending} description="Only for a file imported by mistake. Matched lines must be undone first. Why is it being removed?"
                    onConfirm={(reason) => act.mutate(() => api.post(`/banking/imports/${i.id}/remove`, { reason }))} />
                </li>
              ))}
            </ul>
          </Card>
          <Button variant="ghost" disabled={act.isPending} onClick={() => act.mutate(() => api.put(`/banking/accounts/${accountId}`, { is_active: !a.is_active }))}>{a.is_active ? 'This account was closed at the bank' : 'This account is open again'}</Button>
        </div>
      )}
    </QueryState>
  )
}
