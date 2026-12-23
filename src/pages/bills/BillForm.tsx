// Enter or correct a draft bill or vendor credit. Saving never posts; approving is the next step.
import { useMemo, useState } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'
import { api } from '../../lib/api'
import { formatDate } from '../../lib/format'
import { Button } from '../../components/ui/Button'
import { Card } from '../../components/ui/Card'
import { DateInput, Select, TextInput } from '../../components/form/inputs'
import { Field } from '../../components/form/Field'
import { VendorForm } from '../vendors/VendorForm'
import { accountLabel, addDays, CATEGORIES, exact, guessCategory, lineAccounts, money, TAX_BOX_LABELS, today, typedCents, type BillDetailData, type TaxBox } from './bill-helpers'
import { useAccounts, useCompanies, useProperties, useVendors } from './use-ap-data'

type Line = { key: number; account_id: string; amount: string; memo: string; property_id: string; category: string; recoverable: boolean; tax_box: TaxBox | '' }
type Coding = Pick<BillDetailData['lines'][number], 'account_id' | 'memo' | 'property_id' | 'category' | 'recoverable' | 'tax_box'>
let nextKey = 1
const blank = (over: Partial<Line> = {}): Line => ({ key: nextKey++, account_id: '', amount: '', memo: '', property_id: '', category: '', recoverable: false, tax_box: '', ...over })
const fromCoding = (l: Coding, amount = ''): Line => blank({
  account_id: l.account_id, amount, memo: l.memo ?? '', property_id: l.property_id ?? '', category: l.category ?? '', recoverable: l.recoverable, tax_box: l.tax_box ?? '',
})

export function BillForm({ bill, entityId: startEntity, onSaved, onCancel }: { bill?: BillDetailData; entityId?: string; onSaved: (b: BillDetailData) => void; onCancel: () => void }) {
  const qc = useQueryClient()
  const companies = useCompanies()
  const vendors = useVendors()
  const properties = useProperties()
  const [kind, setKind] = useState(bill?.kind ?? 'bill')
  const [entityId, setEntityId] = useState(bill?.entity_id ?? startEntity ?? '')
  const [vendorId, setVendorId] = useState(bill?.vendor_id ?? '')
  const [number, setNumber] = useState(bill?.bill_number ?? '')
  const [billDate, setBillDate] = useState(bill?.bill_date ?? today())
  const [dueDate, setDueDate] = useState(bill?.due_date ?? '')
  const [memo, setMemo] = useState(bill?.memo ?? '')
  const [lines, setLines] = useState<Line[]>(() => (bill ? bill.lines.map((l) => fromCoding(l, exact(l.amount_cents))) : [blank()]))
  const [tried, setTried] = useState(false)
  const [addingVendor, setAddingVendor] = useState(false)
  const accounts = useAccounts(entityId)

  const accountList = useMemo(() => lineAccounts(accounts.data?.data ?? []), [accounts.data])
  const company = companies.data?.data.find((c) => c.id === entityId)
  const vendor = vendors.data?.data.find((v) => v.id === vendorId)
  const ours = (properties.data ?? []).filter((p) => p.gl_entity_id === entityId)
  const opening = !!company?.ledger_start_date && billDate < company.ledger_start_date
  const due = dueDate || addDays(billDate, 30)
  const cents = lines.map((l) => typedCents(l.amount))
  const total = cents.reduce<number>((s, c) => s + (c ?? 0), 0)

  const setLine = (key: number, over: Partial<Line>) => setLines((ls) => ls.map((l) => (l.key === key ? { ...l, ...over } : l)))
  // Most companies own one property, so choosing an account also fills it in, with a guessed type.
  const pickAccount = (l: Line, id: string) => {
    const property = l.property_id || (ours.length === 1 ? ours[0].id : '')
    setLine(l.key, { account_id: id, property_id: property, category: property ? guessCategory(accountList.find((a) => a.id === id)) : '' })
  }
  const prefill = async (entity: string, vendorPick: string) => {
    const box = vendors.data?.data.find((v) => v.id === vendorPick)?.default_tax_box ?? ''
    if (bill || !entity || !vendorPick || lines.some((l) => l.account_id || l.amount)) return
    try {
      const { data } = await api.get<{ data: Coding[] }>(`/ap/last-coding?entity_id=${entity}&vendor_id=${vendorPick}`)
      // Keep anything typed while this was loading.
      setLines((now) => (now.some((l) => l.account_id || l.amount) ? now : data.length ? data.map((l) => fromCoding(l)) : [blank({ tax_box: box })]))
    } catch { /* a convenience only; the form works without it */ }
  }

  const problems = {
    company: entityId ? '' : 'Choose a company',
    vendor: vendorId ? '' : 'Choose a vendor',
    number: /[A-Za-z0-9]/.test(number) ? '' : 'Enter the bill number',
    due: kind === 'bill' && due < billDate ? 'The due date is before the bill date' : '',
    total: total > 0 ? '' : 'The lines must add up to more than zero',
  }
  const lineProblem = (l: Line, i: number) => (!l.account_id ? 'Choose an account' : cents[i] === null || cents[i] === 0 ? 'Enter an amount' : l.property_id && !l.category ? 'Choose the type of cost' : '')
  const ready = Object.values(problems).every((p) => !p) && lines.every((l, i) => !lineProblem(l, i))

  const save = useMutation({
    mutationFn: () => api.post<{ data: BillDetailData }>('/ap/bills', {
      ...(bill ? { id: bill.id, version: bill.version } : {}),
      entity_id: entityId, vendor_id: vendorId, kind, bill_number: number.trim(), bill_date: billDate, due_date: kind === 'bill' ? due : null, memo: memo.trim() || null, is_opening: opening,
      lines: lines.map((l, i) => ({
        account_id: l.account_id, amount: exact(cents[i] ?? 0), memo: l.memo.trim() || null, property_id: l.property_id || null, category: l.property_id ? l.category : null,
        recoverable: !!l.property_id && l.recoverable, tax_box: l.tax_box || null,
      })),
    }),
    onSuccess: (res) => { toast.success('Saved. Check it, then approve.'); void qc.invalidateQueries({ queryKey: ['ap'] }); onSaved(res.data) },
    onError: (e: Error) => toast.error(e.message),
  })
  const show = (p: string) => (tried ? p : '')

  return (
    <Card className="p-4 sm:p-6">
      <h2 className="mb-4 text-base font-semibold text-foreground">{bill ? `Edit ${bill.kind === 'credit' ? 'credit' : 'bill'} ${bill.bill_number}` : kind === 'credit' ? 'New vendor credit' : 'New bill'}</h2>
      <form noValidate onSubmit={(e) => { e.preventDefault(); setTried(true); if (ready && !save.isPending) save.mutate() }}>
        <div className="grid gap-x-4 sm:grid-cols-2 lg:grid-cols-3">
          <Field label="This is a" htmlFor="bill-kind">
            <Select id="bill-kind" value={kind} onChange={(e) => setKind(e.target.value as 'bill' | 'credit')}>
              <option value="bill">Bill to pay</option>
              <option value="credit">Credit from the vendor</option>
            </Select>
          </Field>
          <Field label="Company" htmlFor="bill-company" required error={show(problems.company)}>
            <Select id="bill-company" value={entityId} onChange={(e) => {
              setEntityId(e.target.value)
              setLines((ls) => ls.map((l) => ({ ...l, account_id: '', property_id: '', category: '', recoverable: false })))
              void prefill(e.target.value, vendorId)
            }}>
              <option value="">Select a company…</option>
              {companies.data?.data.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
            </Select>
          </Field>
          <Field label="Vendor" htmlFor="bill-vendor" required error={show(problems.vendor)}>
            <Select id="bill-vendor" value={vendorId} onChange={(e) => {
              if (e.target.value === 'new') { setAddingVendor(true); return }
              setVendorId(e.target.value)
              void prefill(entityId, e.target.value)
            }}>
              <option value="">Select a vendor…</option>
              <option value="new">+ Add a vendor</option>
              {vendors.data?.data.filter((v) => v.is_active || v.id === vendorId).map((v) => <option key={v.id} value={v.id}>{v.name}</option>)}
            </Select>
          </Field>
          <Field label={kind === 'credit' ? 'Credit number' : 'Bill number'} htmlFor="bill-number" required error={show(problems.number)} hint="No number? Use the statement date.">
            <TextInput id="bill-number" value={number} maxLength={80} onChange={(e) => setNumber(e.target.value)} />
          </Field>
          <Field label="Date on the bill" htmlFor="bill-date" required>
            <DateInput id="bill-date" value={billDate} max={today()} onChange={(e) => setBillDate(e.target.value)} />
          </Field>
          {kind === 'bill' && (
            <Field label="Due" htmlFor="bill-due" error={show(problems.due)} hint={dueDate ? undefined : '30 days after the bill date unless you change it'}>
              <DateInput id="bill-due" value={due} onChange={(e) => setDueDate(e.target.value)} />
            </Field>
          )}
        </div>
        {opening && (
          <p className="mb-4 rounded-md border border-border p-3 text-sm text-foreground">
            This is from before the ledger starts on {formatDate(company?.ledger_start_date)}. Enter only what is still unpaid. It is already in the opening balance, so it will not post again.
          </p>
        )}

        <h3 className="mb-2 text-sm font-semibold text-foreground">What it was for</h3>
        <div className="space-y-3">
          {lines.map((l, i) => (
            <div key={l.key} className="rounded-md border border-border p-3">
              <div className="grid gap-x-4 sm:grid-cols-2 lg:grid-cols-4">
                <Field label="Account" htmlFor={`line-account-${l.key}`} required>
                  <Select id={`line-account-${l.key}`} value={l.account_id} disabled={!entityId} onChange={(e) => pickAccount(l, e.target.value)}>
                    <option value="">{entityId ? 'Select an account…' : 'Choose the company first'}</option>
                    {accountList.map((a) => <option key={a.id} value={a.id}>{accountLabel(a)}</option>)}
                  </Select>
                </Field>
                <Field label="Amount" htmlFor={`line-amount-${l.key}`} required hint={cents[i] !== null && (cents[i] ?? 0) < 0 ? 'A discount on this bill' : undefined}>
                  <TextInput id={`line-amount-${l.key}`} inputMode="decimal" placeholder="0.00" value={l.amount} onChange={(e) => setLine(l.key, { amount: e.target.value })} />
                </Field>
                <Field label="Property" htmlFor={`line-property-${l.key}`}>
                  <Select id={`line-property-${l.key}`} value={l.property_id} disabled={!entityId}
                    onChange={(e) => setLine(l.key, e.target.value ? { property_id: e.target.value, category: l.category || guessCategory(accountList.find((a) => a.id === l.account_id)) } : { property_id: '', category: '', recoverable: false })}>
                    <option value="">None (company cost)</option>
                    {ours.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
                  </Select>
                </Field>
                {l.property_id && (
                  <Field label="Type of cost" htmlFor={`line-category-${l.key}`}>
                    <Select id={`line-category-${l.key}`} value={l.category} onChange={(e) => setLine(l.key, { category: e.target.value })}>
                      {CATEGORIES.map(([k, label]) => <option key={k} value={k}>{label}</option>)}
                    </Select>
                  </Field>
                )}
                <Field label="Description" htmlFor={`line-memo-${l.key}`}>
                  <TextInput id={`line-memo-${l.key}`} value={l.memo} maxLength={500} onChange={(e) => setLine(l.key, { memo: e.target.value })} />
                </Field>
                <Field label="1099 box" htmlFor={`line-box-${l.key}`}>
                  <Select id={`line-box-${l.key}`} value={l.tax_box} onChange={(e) => setLine(l.key, { tax_box: e.target.value as TaxBox | '' })}>
                    <option value="">Decide later</option>
                    {TAX_BOX_LABELS.map(([k, label]) => <option key={k} value={k}>{label}</option>)}
                  </Select>
                </Field>
              </div>
              <div className="flex flex-wrap items-center justify-between gap-2">
                {l.property_id ? (
                  <label className="flex items-center gap-2 text-sm text-foreground">
                    <input type="checkbox" className="h-4 w-4" checked={l.recoverable} onChange={(e) => setLine(l.key, { recoverable: e.target.checked })} />
                    Tenants share this cost
                  </label>
                ) : <span />}
                {lines.length > 1 && <Button type="button" variant="ghost" onClick={() => setLines((ls) => ls.filter((x) => x.key !== l.key))}>Remove line</Button>}
              </div>
              {show(lineProblem(l, i)) && <p className="mt-1 text-xs text-status-danger">{lineProblem(l, i)}</p>}
            </div>
          ))}
        </div>
        <Button type="button" variant="ghost" className="mt-2" onClick={() => setLines((ls) => [...ls, blank({ tax_box: vendor?.default_tax_box ?? '' })])}>+ Add a line</Button>

        <div className="mt-4">
          <Field label="Note" htmlFor="bill-memo"><TextInput id="bill-memo" value={memo} maxLength={500} onChange={(e) => setMemo(e.target.value)} /></Field>
        </div>
        <div className="flex flex-wrap items-center gap-3">
          <span className="mr-auto text-sm text-foreground">Total <strong className="font-mono text-base">{money(total)}</strong></span>
          <Button type="button" variant="ghost" onClick={onCancel}>Cancel</Button>
          <Button type="submit" disabled={save.isPending}>{save.isPending ? 'Saving…' : 'Save'}</Button>
        </div>
        {show(problems.total) && <p className="mt-2 text-right text-xs text-status-danger">{problems.total}</p>}
      </form>
      <VendorForm open={addingVendor} onOpenChange={setAddingVendor} onSaved={(v) => { setVendorId(v.id); void prefill(entityId, v.id) }} />
    </Card>
  )
}
