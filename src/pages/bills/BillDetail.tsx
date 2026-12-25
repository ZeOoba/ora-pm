import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'
import { api } from '../../lib/api'
import { formatDate } from '../../lib/format'
import { Button } from '../../components/ui/Button'
import { Card } from '../../components/ui/Card'
import { Badge } from '../../components/ui/Badge'
import { ConfirmDialog } from '../../components/ConfirmDialog'
import { QueryState } from '../../components/QueryState'
import { billStatus, CATEGORIES, methodLabel, money, TAX_BOX_LABELS, today, type BillDetailData } from './bill-helpers'
import { PayableAccountSetup } from './PayableAccountSetup'
import { VoidDialog } from './VoidDialog'
import { BillLinks } from '../work-orders/BillLinks'

export function BillDetail({ id, onBack, onEdit, onPay }: { id: string; onBack: () => void; onEdit: (b: BillDetailData) => void; onPay: (b: BillDetailData) => void }) {
  const query = useQuery({ queryKey: ['ap', 'bill', id], queryFn: () => api.get<{ data: BillDetailData }>(`/ap/bills/${id}`) })
  return (
    <div>
      <Button variant="ghost" className="mb-3 px-0" onClick={onBack}>← All bills</Button>
      <QueryState query={query}>{query.data && <Loaded b={query.data.data} onBack={onBack} onEdit={onEdit} onPay={onPay} />}</QueryState>
    </div>
  )
}

function Loaded({ b, onBack, onEdit, onPay }: { b: BillDetailData; onBack: () => void; onEdit: (b: BillDetailData) => void; onPay: (b: BillDetailData) => void }) {
  const qc = useQueryClient()
  const [checked, setChecked] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const [voiding, setVoiding] = useState<{ path: string; title: string; notes: string[]; showDate: boolean } | null>(null)
  const refresh = () => { for (const key of ['ap', 'expenses', 'cam', 'gl']) void qc.invalidateQueries({ queryKey: [key] }) }
  const approve = useMutation({
    mutationFn: () => api.post(`/ap/bills/${b.id}/approve`, { version: b.version, acknowledge_warnings: checked }),
    onSuccess: () => { toast.success('Approved'); refresh() },
    onError: (e: Error) => { toast.error(e.message); void qc.invalidateQueries({ queryKey: ['ap', 'bill', b.id] }) },
  })
  const remove = useMutation({
    mutationFn: () => api.del(`/ap/bills/${b.id}`),
    onSuccess: () => { toast.success('Draft deleted'); refresh(); onBack() },
    onError: (e: Error) => toast.error(e.message),
  })
  const word = b.kind === 'credit' ? 'credit' : 'bill'
  const status = billStatus(b, today())
  const mustCheck = b.status === 'draft' && b.warnings.some((w) => w.needs_ack)
  const editors = b.edited_by.filter((e) => e !== b.created_by.toLowerCase())
  const facts: [string, string][] = [
    ['Company', b.entity_name], ['Date', formatDate(b.bill_date)], ...(b.kind === 'bill' ? [['Due', formatDate(b.due_date)] as [string, string]] : []),
    ['Total', money(b.total_cents)], ...(b.status === 'approved' ? [[b.kind === 'credit' ? 'Unused' : 'Still owed', money(b.open_cents)] as [string, string]] : []),
    ['Entered by', b.created_by], ...(editors.length ? [['Changed by', editors.join(', ')] as [string, string]] : []),
    ...(b.approved_by ? [['Approved by', b.approved_by] as [string, string]] : []),
    ...(b.posting_date && b.posting_date !== b.bill_date && !b.is_opening ? [['Posted on', formatDate(b.posting_date)] as [string, string]] : []),
    ...(b.void_date ? [['Voided', `${formatDate(b.void_date)}: ${b.void_reason ?? ''}`] as [string, string]] : []),
  ]
  return (
    <div className="space-y-4">
      {b.status === 'draft' && <PayableAccountSetup entityId={b.entity_id} />}
      <Card className="p-4 sm:p-6">
        <div className="mb-4 flex flex-wrap items-center gap-3">
          <h2 className="text-lg font-semibold text-foreground">{b.vendor_name}, {word} {b.bill_number}</h2>
          <Badge tone={status.tone}>{status.label}</Badge>
        </div>
        <dl className="grid grid-cols-2 gap-3 sm:grid-cols-4">
          {facts.map(([k, v]) => <div key={k}><dt className="text-xs text-muted-foreground">{k}</dt><dd className="break-words text-sm text-foreground">{v}</dd></div>)}
        </dl>
        {b.memo && <p className="mt-3 text-sm text-foreground">{b.memo}</p>}
        {b.is_opening && <p className="mt-3 text-sm text-muted-foreground">From before the ledger start; already in the opening balance.</p>}

        <ul className="mt-4 divide-y divide-border border-y border-border">
          {b.lines.map((l) => (
            <li key={l.id} className="flex items-start justify-between gap-3 py-2 text-sm">
              <div className="min-w-0">
                <p className="text-foreground">{l.account_name}{l.memo ? `: ${l.memo}` : ''}</p>
                <p className="text-xs text-muted-foreground">
                  {[l.property_name, CATEGORIES.find(([k]) => k === l.category)?.[1], l.recoverable ? 'shared with tenants' : null, l.tax_box ? TAX_BOX_LABELS.find(([k]) => k === l.tax_box)?.[1] : 'no 1099 box chosen'].filter(Boolean).join(' · ')}
                </p>
              </div>
              <span className="shrink-0 font-mono text-foreground">{money(l.amount_cents)}</span>
            </li>
          ))}
        </ul>

        {b.status === 'draft' && b.warnings.length > 0 && (
          <div className="mt-4 rounded-md border border-status-warning/30 bg-status-warning/5 p-3" role="alert">
            <ul className="space-y-1 text-sm text-foreground">{b.warnings.map((w) => <li key={w.code + w.message}>{w.message}</li>)}</ul>
            {mustCheck && (
              <label className="mt-3 flex items-center gap-2 text-sm font-medium text-foreground">
                <input type="checkbox" className="h-4 w-4" checked={checked} onChange={(e) => setChecked(e.target.checked)} />
                I checked; this {word} should still be entered
              </label>
            )}
          </div>
        )}

        {b.status === 'draft' && b.approval_block && <p className="mt-4 text-sm font-medium text-foreground">{b.approval_block}</p>}
        <div className="mt-4 flex flex-wrap gap-3">
          {b.status === 'draft' && (
            <>
              <Button disabled={approve.isPending || b.approval_block !== null || (mustCheck && !checked)} onClick={() => approve.mutate()}>{approve.isPending ? 'Approving…' : 'Approve'}</Button>
              <Button variant="ghost" onClick={() => onEdit(b)}>Edit</Button>
              <Button variant="ghost" onClick={() => setDeleting(true)}>Delete draft</Button>
            </>
          )}
          {b.status === 'approved' && b.open_cents > 0 && <Button onClick={() => onPay(b)}>{b.kind === 'credit' ? 'Use or refund this credit' : 'Record a payment'}</Button>}
          {b.status === 'approved' && b.payments.every((p) => p.status === 'void') && (
            <Button variant="ghost" onClick={() => setVoiding({ path: `/ap/bills/${b.id}/void`, title: `Void ${word} ${b.bill_number}?`, notes: b.warnings.map((w) => w.message), showDate: !b.is_opening })}>Void…</Button>
          )}
        </div>
      </Card>

      {b.kind === 'bill' && b.status !== 'void' && <BillLinks billId={b.id} />}

      {b.payments.length > 0 && (
        <Card className="p-4 sm:p-6">
          <h3 className="mb-2 text-sm font-semibold text-foreground">Payments and credits applied</h3>
          <ul className="divide-y divide-border">
            {b.payments.map((p) => (
              <li key={p.payment_id} className="flex flex-wrap items-center justify-between gap-2 py-2 text-sm">
                <span className="text-foreground">{formatDate(p.payment_date)} · {methodLabel(p.method)} {p.reference}{p.payer_name ? `, paid by ${p.payer_name}` : ''}</span>
                <span className="flex items-center gap-3">
                  <span className="font-mono">{money(p.applied_cents)}</span>
                  {p.status === 'void' ? <Badge tone="neutral">Void {formatDate(p.void_date)}</Badge> : (
                    <Button variant="ghost" onClick={() => setVoiding({ path: `/ap/payments/${p.payment_id}/void`, title: 'Void this payment?', notes: ['Every bill on this payment becomes unpaid again.'], showDate: true })}>Void…</Button>
                  )}
                </span>
              </li>
            ))}
          </ul>
        </Card>
      )}
      {voiding && <VoidDialog {...voiding} onClose={() => { setVoiding(null); refresh() }} />}
      <ConfirmDialog open={deleting} onOpenChange={setDeleting} title="Delete this draft?" description="It has not been approved, so nothing is in the ledger yet." confirmLabel="Delete" destructive pending={remove.isPending} onConfirm={() => remove.mutate()} />
    </div>
  )
}
