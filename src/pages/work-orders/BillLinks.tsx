// Which bill pays for which work order cost, seen from either side. A repair one tenant is charged for must not
// also be shared by every tenant, so a look-alike has to be linked or explained (0052).
import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'
import { api } from '../../lib/api'
import { formatDate } from '../../lib/format'
import { Button } from '../../components/ui/Button'
import { Card } from '../../components/ui/Card'
import { Select, TextInput } from '../../components/form/inputs'
import { dollars } from './labels'

export type BillMatch = {
  work_order_id: string; cost_id: string; bill_id: string; why: 'number' | 'amount' | 'vendor'; state: 'linked' | 'different' | 'open'; reason: string | null
  shared: boolean; charged_cents: number; bill_number: string; bill_date: string; total_cents: number; bill_status: 'draft' | 'approved'; vendor_name: string
  work_order_number: number; work_order_title: string; cost_description: string; cost_date: string; amount_cents: number; invoice_number: string | null
}
const key = (m: BillMatch) => `${m.cost_id}|${m.bill_id}`

export function BillLinks({ workOrderId, billId }: { workOrderId?: string; billId?: string }) {
  const qc = useQueryClient()
  const path = workOrderId ? `/work-orders/${workOrderId}/bills` : `/ap/bills/${billId}/work-orders`
  const query = useQuery({ queryKey: ['work-orders', 'bill-links', path], queryFn: () => api.get<{ data: BillMatch[] }>(path) })
  const [explaining, setExplaining] = useState<string | null>(null)
  const [reason, setReason] = useState('')
  const [picked, setPicked] = useState('')
  const save = useMutation({
    mutationFn: (v: { m: BillMatch; act: 'link' | 'unlink' | 'different' }) => (v.act === 'different'
      ? api.post(`/work-orders/${v.m.work_order_id}/different-bill`, { bill_id: v.m.bill_id, reason })
      : api.post(`/work-orders/${v.m.work_order_id}/costs/${v.m.cost_id}/bill`, { bill_id: v.act === 'link' ? v.m.bill_id : null })),
    onSuccess: () => { toast.success('Saved'); setExplaining(null); setReason(''); setPicked(''); void qc.invalidateQueries({ queryKey: ['work-orders'] }); void qc.invalidateQueries({ queryKey: ['ap'] }) },
    onError: (e: Error) => toast.error(e.message),
  })
  if (query.isError) return <p role="alert" className="text-sm text-status-danger">Could not check which bills go with this work. Reload the page.</p>
  const all = query.data?.data ?? []
  const shown = all.filter((m) => m.state !== 'open' || m.why !== 'vendor')
  const others = all.filter((m) => m.state === 'open' && m.why === 'vendor')
  if (!all.length) return null
  const name = (m: BillMatch) => (workOrderId
    ? `Bill ${m.bill_number} from ${m.vendor_name}, ${formatDate(m.bill_date)}, ${dollars(m.total_cents)}`
    : `Work order ${m.work_order_number}, ${m.work_order_title}: ${m.cost_description}, ${formatDate(m.cost_date)}, ${dollars(m.amount_cents)}`)
  return (
    <Card className="p-4">
      <h2 className="mb-3 text-base font-semibold text-foreground">{workOrderId ? 'Bills for this work' : 'Work orders'}</h2>
      <ul className="divide-y divide-border">
        {shown.map((m) => {
          // The cost could be paid twice: every tenant shares the bill and one is, or may be, charged for the work.
          const risky = m.state === 'open' && m.shared
          return (
            <li key={key(m)} className="space-y-2 py-3 text-sm">
              <p className="text-foreground">{name(m)}</p>
              {workOrderId && <p className="text-xs text-muted-foreground">For the cost: {m.cost_description}, {dollars(m.amount_cents)}</p>}
              {m.state === 'linked' && <p className="text-xs text-muted-foreground">{workOrderId ? 'This bill pays the cost.' : 'This bill pays that cost.'}{m.shared ? ' Tenants share part of this bill.' : ''}</p>}
              {m.state === 'different' && <p className="text-xs text-muted-foreground">Different work: {m.reason}</p>}
              {m.state === 'open' && (
                <p className={risky ? 'text-xs text-status-warning' : 'text-xs text-muted-foreground'}>
                  {m.why === 'number' ? 'Same invoice number.' : 'Same amount, close in date.'} {risky
                    ? m.charged_cents > 0 ? `Tenants share this bill, and one tenant was already charged ${dollars(m.charged_cents)} for the work. Is it the same work?` : 'Tenants share this bill, so do not also charge one tenant for the same work.'
                    : 'Is it the same work?'}
                </p>
              )}
              {explaining === key(m) ? (
                <form className="flex flex-col gap-2 sm:flex-row" onSubmit={(e) => { e.preventDefault(); if (reason.trim()) save.mutate({ m, act: 'different' }) }}>
                  <TextInput aria-label="How is it different?" placeholder="How is it different?" maxLength={500} value={reason} onChange={(e) => setReason(e.target.value)} />
                  <Button type="submit" className="shrink-0" disabled={!reason.trim() || save.isPending}>Save</Button>
                  <Button type="button" variant="ghost" onClick={() => setExplaining(null)}>Cancel</Button>
                </form>
              ) : (
                <div className="flex flex-wrap gap-2">
                  {m.state === 'linked'
                    ? <Button variant="ghost" className="border border-border" disabled={save.isPending} onClick={() => save.mutate({ m, act: 'unlink' })}>Take off this bill</Button>
                    : <Button variant={m.state === 'open' ? 'navy' : 'ghost'} disabled={save.isPending} onClick={() => save.mutate({ m, act: 'link' })}>Same work, link them</Button>}
                  {m.state === 'open' && <Button variant="ghost" className="border border-border" onClick={() => { setReason(''); setExplaining(key(m)) }}>Different work…</Button>}
                </div>
              )}
            </li>
          )
        })}
      </ul>
      {others.length > 0 && (
        <div className="mt-3 flex flex-col gap-2 sm:flex-row">
          <Select aria-label="Another bill" value={picked} onChange={(e) => setPicked(e.target.value)}>
            <option value="">Another bill pays a cost here…</option>
            {others.map((m) => <option key={key(m)} value={key(m)}>{m.cost_description} ({dollars(m.amount_cents)}): bill {m.bill_number}, {m.vendor_name}, {formatDate(m.bill_date)}, {dollars(m.total_cents)}</option>)}
          </Select>
          <Button variant="ghost" className="shrink-0 border border-border" disabled={!picked || save.isPending} onClick={() => { const m = others.find((x) => key(x) === picked); if (m) save.mutate({ m, act: 'link' }) }}>Link</Button>
        </div>
      )}
    </Card>
  )
}
