import { isOpenEnd } from '../../../server/lib/open-end'
import { useState } from 'react'
import { useMutation } from '@tanstack/react-query'
import { toast } from 'sonner'
import { api } from '../../lib/api'
import { formatDate } from '../../lib/format'
import { ConfirmDialog } from '../../components/ConfirmDialog'
import { Button } from '../../components/ui/Button'
import { Card } from '../../components/ui/Card'
import { Field } from '../../components/form/Field'
import { DateInput, Select, TextInput } from '../../components/form/inputs'
import { centsInput, dollars, today } from './labels'
import type { WoDetail } from './work-order-types'
import { BillLinks } from './BillLinks'

export function CostsAndCharge({ d, onChange }: { d: WoDetail; onChange: () => void }) {
  const w = d.work_order
  const [voiding, setVoiding] = useState<{ path: string; what: string } | null>(null)
  const [reason, setReason] = useState('')
  const voidIt = useMutation({
    mutationFn: () => api.post(`/work-orders/${w.id}/${voiding!.path}/void`, { reason }),
    onSuccess: () => { setVoiding(null); setReason(''); toast.success('Voided'); onChange() },
    onError: (e: Error) => toast.error(e.message),
  })
  const live = d.charges.find((c) => c.charges && c.charges.voided_at === null)
  const finished = ['done', 'closed', 'cancelled'].includes(w.status)
  const tenantPays = w.payer === 'tenant' || w.payer === 'shared'
  return (
    <div className="grid gap-6 lg:grid-cols-2">
      {d.costs.some((c) => !c.voided_at) && <div className="lg:col-span-2 empty:hidden"><BillLinks workOrderId={w.id} /></div>}
      <Card className="p-4">
        <h2 className="mb-3 text-base font-semibold text-foreground">Costs: {dollars(w.cost_cents)}</h2>
        <ul className="mb-4 divide-y divide-border">
          {d.costs.map((c) => (
            <li key={c.id} className="flex items-start justify-between gap-3 py-2 text-sm">
              <div className="min-w-0">
                <p className={c.voided_at ? 'text-muted-foreground line-through' : 'text-foreground'}>{c.description}</p>
                <p className="text-xs text-muted-foreground">
                  {[formatDate(c.cost_date), c.vendors?.name, c.invoice_number && `invoice ${c.invoice_number}`, c.bill_id && 'on a bill', c.void_reason && `voided: ${c.void_reason}`].filter(Boolean).join(' · ')}
                </p>
              </div>
              <div className="shrink-0 text-right">
                <p className="font-mono">{dollars(c.amount_cents)}</p>
                {!c.voided_at && !c.bill_id && <button type="button" className="text-xs text-muted-foreground underline" onClick={() => setVoiding({ path: `costs/${c.id}`, what: `the cost of ${dollars(c.amount_cents)}` })}>Void</button>}
              </div>
            </li>
          ))}
        </ul>
        <CostForm d={d} onChange={onChange} />
      </Card>
      <Card className="p-4">
        <h2 className="mb-3 text-base font-semibold text-foreground">Charge the tenant</h2>
        {d.charges.map((c) => (
          <div key={c.id} className="mb-3 text-sm">
            <p className={c.charges?.voided_at ? 'text-muted-foreground line-through' : 'text-foreground'}>{dollars(c.amount_cents)}, due {formatDate(c.charges?.due_date)}: {c.charges?.description}</p>
            {c.charges?.voided_at
              ? <p className="text-xs text-muted-foreground">Voided: {c.charges.void_reason}</p>
              : <Button variant="ghost" className="mt-1 border border-border" onClick={() => setVoiding({ path: `charge/${c.charge_id}`, what: `the tenant charge of ${dollars(c.amount_cents)}` })}>Void this charge</Button>}
          </div>
        ))}
        {d.charge_exceeds_cost && <p className="mb-3 text-sm text-status-warning">The tenant is charged more than the recorded cost.</p>}
        {!live && !tenantPays && <p className="text-sm text-muted-foreground">Set who pays to Tenant or Shared to charge this back.</p>}
        {!live && tenantPays && !finished && <p className="text-sm text-muted-foreground">You can charge the tenant once the work is done.</p>}
        {!live && tenantPays && finished && <ChargeForm key={`${d.next_charge_attempt}:${w.cost_cents}`} d={d} onChange={onChange} />}
      </Card>
      <ConfirmDialog open={voiding !== null} onOpenChange={(open) => { if (!open) setVoiding(null) }} title={`Void ${voiding?.what ?? ''}?`} destructive confirmLabel="Void" pending={voidIt.isPending}
        description={<span className="block"><label htmlFor="wo-void-reason" className="mb-1 block">Why? This stays in the history.</label><TextInput id="wo-void-reason" maxLength={500} value={reason} onChange={(e) => setReason(e.target.value)} /></span>}
        onConfirm={() => (reason.trim() ? voidIt.mutate() : toast.error('Say why first'))} />
    </div>
  )
}

function CostForm({ d, onChange }: { d: WoDetail; onChange: () => void }) {
  const w = d.work_order
  const blank = () => ({ request_id: crypto.randomUUID() as string, cost_date: today(), amount: '', invoice_number: '', description: '' })
  const [f, setF] = useState(blank)
  const add = useMutation({
    mutationFn: () => api.post(`/work-orders/${w.id}/costs`, { ...f, invoice_number: f.invoice_number || null, vendor_id: w.vendor_id }),
    onSuccess: () => { setF(blank()); toast.success('Cost recorded'); onChange() },
    onError: (e: Error) => toast.error(e.message),
  })
  return (
    <form onSubmit={(e) => { e.preventDefault(); add.mutate() }}>
      <div className="grid grid-cols-2 gap-x-4">
        <Field label="What for" htmlFor="wc-description" required><TextInput id="wc-description" required maxLength={500} value={f.description} onChange={(e) => setF({ ...f, description: e.target.value })} /></Field>
        <Field label="Amount ($)" htmlFor="wc-amount" required><TextInput id="wc-amount" required inputMode="decimal" value={f.amount} onChange={(e) => setF({ ...f, amount: e.target.value })} /></Field>
        <Field label="Date" htmlFor="wc-date" required><DateInput id="wc-date" required max={today()} value={f.cost_date} onChange={(e) => setF({ ...f, cost_date: e.target.value })} /></Field>
        <Field label="Invoice no." htmlFor="wc-invoice"><TextInput id="wc-invoice" maxLength={100} value={f.invoice_number} onChange={(e) => setF({ ...f, invoice_number: e.target.value })} /></Field>
      </div>
      <Button type="submit" variant="ghost" className="border border-border" disabled={add.isPending}>Add cost</Button>
      <p className="mt-2 text-xs text-muted-foreground">This is a record only. Enter the vendor's invoice under Bills to pay it, then link the two here.</p>
    </form>
  )
}

function ChargeForm({ d, onChange }: { d: WoDetail; onChange: () => void }) {
  const w = d.work_order
  // The request's own lease while it runs; a tenant with several spaces is never charged on the wrong one by default.
  const current = d.leases.filter((l) => l.status === 'active')
  const own = current.find((l) => l.id === w.lease_id) ?? (current.length === 1 ? current[0] : d.leases.length === 1 ? d.leases[0] : undefined)
  const [f, setF] = useState({
    lease_id: own?.id ?? '', amount: w.payer === 'tenant' && w.cost_cents ? centsInput(w.cost_cents) : '',
    due_date: today(), description: `Work order ${w.number}: ${w.title}`, over_cost_reason: '',
  })
  const [asking, setAsking] = useState(false)
  const charge = useMutation({
    mutationFn: () => api.post(`/work-orders/${w.id}/charge`, { ...f, over_cost_reason: f.over_cost_reason || null, attempt: d.next_charge_attempt }),
    onSuccess: () => { setAsking(false); toast.success('Tenant charged'); onChange() },
    onError: (e: Error) => { setAsking(false); toast.error(e.message) },
  })
  const over = Math.round(Number(f.amount) * 100) > w.cost_cents
  const lease = d.leases.find((l) => l.id === f.lease_id)
  return (
    <form onSubmit={(e) => { e.preventDefault(); setAsking(true) }}>
      <Field label="Tenant" htmlFor="wh-lease" required>
        <Select id="wh-lease" required value={f.lease_id} onChange={(e) => setF({ ...f, lease_id: e.target.value })}>
          <option value="">Choose the tenant</option>
          {d.leases.map((l) => <option key={l.id} value={l.id}>{l.tenants?.name} ({l.units?.suite}, {l.status}, {isOpenEnd(l.end_date) ? 'month to month' : `ends ${formatDate(l.end_date)}`})</option>)}
        </Select>
      </Field>
      <div className="grid grid-cols-2 gap-x-4">
        <Field label="Amount ($)" htmlFor="wh-amount" required><TextInput id="wh-amount" required inputMode="decimal" value={f.amount} onChange={(e) => setF({ ...f, amount: e.target.value })} /></Field>
        <Field label="Due" htmlFor="wh-due" required><DateInput id="wh-due" required min={today()} value={f.due_date} onChange={(e) => setF({ ...f, due_date: e.target.value })} /></Field>
      </div>
      <Field label="Description on the tenant's account" htmlFor="wh-description" required><TextInput id="wh-description" required maxLength={300} value={f.description} onChange={(e) => setF({ ...f, description: e.target.value })} /></Field>
      {over && <Field label={`Why more than the cost of ${dollars(w.cost_cents)}?`} htmlFor="wh-over" required><TextInput id="wh-over" required maxLength={500} value={f.over_cost_reason} onChange={(e) => setF({ ...f, over_cost_reason: e.target.value })} /></Field>}
      <Button type="submit" disabled={charge.isPending}>Charge the tenant</Button>
      <ConfirmDialog open={asking} onOpenChange={setAsking} title={`Charge ${lease?.tenants?.name ?? 'the tenant'} $${f.amount}?`}
        description="This adds a charge to the tenant's account, where they can see it." confirmLabel="Charge" pending={charge.isPending} onConfirm={() => charge.mutate()} />
    </form>
  )
}
