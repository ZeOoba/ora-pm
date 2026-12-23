// Records a payment already made at the bank against one or more of a vendor's open bills and credits.
import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'
import { api } from '../../lib/api'
import { formatDate } from '../../lib/format'
import { Button } from '../../components/ui/Button'
import { Card } from '../../components/ui/Card'
import { QueryState } from '../../components/QueryState'
import { DateInput, Select, TextInput } from '../../components/form/inputs'
import { Field } from '../../components/form/Field'
import { accountLabel, exact, METHODS, money, payAccounts, today, typedCents, type BillRow } from './bill-helpers'
import { useAccounts, useCompanies, useVendors } from './use-ap-data'

export type PayStart = { entity_id: string; vendor_id: string; bill_id?: string }

export function RecordPayment({ start, onDone, onCancel }: { start?: PayStart; onDone: () => void; onCancel: () => void }) {
  const companies = useCompanies()
  const vendors = useVendors()
  const [entityId, setEntityId] = useState(start?.entity_id ?? '')
  const [vendorId, setVendorId] = useState(start?.vendor_id ?? '')
  const open = useQuery({
    queryKey: ['ap', 'open-bills', entityId, vendorId],
    queryFn: () => api.list<BillRow>('/ap/bills', { entity_id: entityId, vendor_id: vendorId, view: 'open', limit: 500 }),
    enabled: !!entityId && !!vendorId,
  })
  return (
    <Card className="p-4 sm:p-6">
      <h2 className="mb-1 text-base font-semibold text-foreground">Record a payment</h2>
      <p className="mb-4 text-sm text-muted-foreground">For a payment you already made at the bank. Nothing is sent from here.</p>
      <div className="grid gap-x-4 sm:grid-cols-2">
        <Field label="Company" htmlFor="pay-company" required>
          <Select id="pay-company" value={entityId} onChange={(e) => setEntityId(e.target.value)}>
            <option value="">Select a company…</option>
            {companies.data?.data.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
          </Select>
        </Field>
        <Field label="Vendor" htmlFor="pay-vendor" required>
          <Select id="pay-vendor" value={vendorId} onChange={(e) => setVendorId(e.target.value)}>
            <option value="">Select a vendor…</option>
            {vendors.data?.data.map((v) => <option key={v.id} value={v.id}>{v.name}</option>)}
          </Select>
        </Field>
      </div>
      {entityId && vendorId ? (
        <QueryState query={open} isEmpty={(d) => !(d as { data: BillRow[] }).data.length} empty={<p className="text-sm text-muted-foreground">Nothing open for this vendor at this company.</p>}>
          {open.data && <Details key={`${entityId}|${vendorId}`} entityId={entityId} vendorId={vendorId} bills={open.data.data} startWith={start?.bill_id} onDone={onDone} onCancel={onCancel} />}
        </QueryState>
      ) : <Button variant="ghost" onClick={onCancel}>Cancel</Button>}
    </Card>
  )
}

function Details({ entityId, vendorId, bills, startWith, onDone, onCancel }: { entityId: string; vendorId: string; bills: BillRow[]; startWith?: string; onDone: () => void; onCancel: () => void }) {
  const qc = useQueryClient()
  const companies = useCompanies()
  // Another company's bank account can have paid this bill; the two then owe each other the amount.
  const [payer, setPayer] = useState(entityId)
  const accounts = useAccounts(payer)
  const [amounts, setAmounts] = useState<Record<string, string>>(() => Object.fromEntries(bills.filter((b) => b.id === startWith || bills.length === 1).map((b) => [b.id, exact(b.open_cents)])))
  const [method, setMethod] = useState('check')
  const [reference, setReference] = useState('')
  const [date, setDate] = useState(today())
  const [accountId, setAccountId] = useState('')
  // One id per payment being entered, so a double click or a retry cannot record it twice.
  const [requestId] = useState(() => crypto.randomUUID())

  const picked = bills.filter((b) => (amounts[b.id] ?? '').trim() !== '').map((b) => ({ bill: b, cents: typedCents(amounts[b.id]) }))
  const total = picked.reduce((s, p) => s + (p.bill.kind === 'bill' ? 1 : -1) * (p.cents ?? 0), 0)
  const from = payAccounts(accounts.data?.data ?? [], method)
  const account = from.some((a) => a.id === accountId) ? accountId : from.length === 1 ? from[0].id : ''
  const bad = picked.find((p) => p.cents === null || p.cents <= 0 || p.cents > p.bill.open_cents)
  const other = payer !== entityId
  const problem = !picked.length ? 'Choose at least one bill' : bad ? `${bad.bill.bill_number}: enter an amount up to ${money(bad.bill.open_cents)}`
    : other && total <= 0 ? 'A refund or credit is recorded in the company that owes the bill'
    : total !== 0 && !account ? 'Choose the bank account' : total !== 0 && method === 'check' && !reference.trim() ? 'Enter the check number' : !date ? 'Enter the date' : ''

  const save = useMutation({
    mutationFn: () => api.post('/ap/payments', {
      entity_id: entityId, payer_entity_id: other ? payer : null, vendor_id: vendorId, payment_date: date, method: total === 0 ? 'credit' : method, reference: total === 0 ? null : reference.trim() || null, account_id: total === 0 ? null : account,
      request_id: requestId, amount: exact(total), applications: picked.map((p) => ({ bill_id: p.bill.id, amount: exact(p.cents ?? 0) })),
    }),
    onSuccess: () => { toast.success(total < 0 ? 'Refund recorded' : total === 0 ? 'Credit applied' : `Payment of ${money(total)} recorded`); void qc.invalidateQueries({ queryKey: ['ap'] }); void qc.invalidateQueries({ queryKey: ['gl'] }); onDone() },
    onError: (e: Error) => { toast.error(e.message); void qc.invalidateQueries({ queryKey: ['ap', 'open-bills'] }) },
  })
  return (
    <form noValidate onSubmit={(e) => { e.preventDefault(); if (!problem && !save.isPending) save.mutate() }}>
      <ul className="mb-4 divide-y divide-border border-y border-border">
        {bills.map((b) => (
          <li key={b.id} className="flex flex-wrap items-center gap-x-4 gap-y-2 py-2">
            <label className="flex min-w-0 flex-1 basis-48 items-center gap-3 text-sm text-foreground">
              <input type="checkbox" className="h-4 w-4 shrink-0" checked={(amounts[b.id] ?? '') !== ''} onChange={(e) => setAmounts((a) => ({ ...a, [b.id]: e.target.checked ? exact(b.open_cents) : '' }))} />
              <span className="min-w-0">
                <span className="block truncate">{b.kind === 'credit' ? 'Credit ' : ''}{b.bill_number}</span>
                <span className="block text-xs text-muted-foreground">{b.kind === 'credit' ? `dated ${formatDate(b.bill_date)}` : `due ${formatDate(b.due_date)}`} · {money(b.open_cents)} {b.kind === 'credit' ? 'unused' : 'owed'}</span>
              </span>
            </label>
            <TextInput aria-label={`${b.kind === 'credit' ? 'Credit to use' : 'Amount paid'} on ${b.bill_number}`} className="max-w-36 text-right font-mono" inputMode="decimal" placeholder="0.00"
              value={amounts[b.id] ?? ''} onChange={(e) => setAmounts((a) => ({ ...a, [b.id]: e.target.value }))} />
          </li>
        ))}
      </ul>
      <div className="grid gap-x-4 sm:grid-cols-2 lg:grid-cols-4">
        {total !== 0 && (
          <>
            <Field label={total < 0 ? 'Refunded by' : 'Paid by'} htmlFor="pay-method">
              <Select id="pay-method" value={method} onChange={(e) => setMethod(e.target.value)}>{METHODS.map(([k, label]) => <option key={k} value={k}>{label}</option>)}</Select>
            </Field>
            <Field label={method === 'check' ? 'Check number' : 'Reference'} htmlFor="pay-ref" required={method === 'check'}>
              <TextInput id="pay-ref" value={reference} maxLength={80} onChange={(e) => setReference(e.target.value)} />
            </Field>
            <Field label="Whose bank account?" htmlFor="pay-payer" hint={other ? `${companies.data?.data.find((c) => c.id === entityId)?.name ?? 'This company'} will owe them this amount.` : undefined}>
              <Select id="pay-payer" value={payer} onChange={(e) => { setPayer(e.target.value); setAccountId('') }}>
                {companies.data?.data.map((c) => <option key={c.id} value={c.id}>{c.name}{c.id === entityId ? ' (owes the bill)' : ''}</option>)}
              </Select>
            </Field>
            <Field label={total < 0 ? 'Deposited to' : 'Paid from'} htmlFor="pay-account" required>
              <Select id="pay-account" value={account} onChange={(e) => setAccountId(e.target.value)}>
                <option value="">Select an account…</option>
                {from.map((a) => <option key={a.id} value={a.id}>{accountLabel(a)}</option>)}
              </Select>
            </Field>
          </>
        )}
        <Field label="Date" htmlFor="pay-date" required><DateInput id="pay-date" value={date} max={today()} onChange={(e) => setDate(e.target.value)} /></Field>
      </div>
      <div className="flex flex-wrap items-center gap-3">
        <span className="mr-auto text-sm text-foreground">{total < 0 ? 'Refund' : 'Payment'} <strong className="font-mono text-base">{money(Math.abs(total))}</strong></span>
        <Button type="button" variant="ghost" onClick={onCancel}>Cancel</Button>
        <Button type="submit" disabled={!!problem || save.isPending}>{save.isPending ? 'Recording…' : total < 0 ? 'Record refund' : total === 0 && picked.length > 0 ? 'Apply credit' : 'Record payment'}</Button>
      </div>
      {problem && <p className="mt-2 text-right text-xs text-muted-foreground">{problem}</p>}
    </form>
  )
}
