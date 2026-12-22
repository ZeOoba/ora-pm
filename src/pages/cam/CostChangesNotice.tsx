// Years already billed to tenants whose shared costs have changed since. Billing is never undone by itself; a person
// credits or charges the tenants and settles the notice here, with the reason.
import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'
import { api } from '../../lib/api'
import { formatCurrency, formatDate } from '../../lib/format'
import { Button } from '../../components/ui/Button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '../../components/ui/dialog'
import { Field } from '../../components/form/Field'
import { Select, TextInput } from '../../components/form/inputs'
import { groupCostChanges, tenantOf, type CostChange, type CostChangeGroup, type SettledChange, type SettleLink } from './cost-changes'

const linkText = (kind: 'payment' | 'charge', date: string, amount: number, note: string | null, voided: boolean) =>
  `${kind === 'payment' ? 'Payment or credit' : voided ? 'Charge voided' : 'Charge'} ${formatDate(date)}, ${formatCurrency(Number(amount))}${note ? `, ${note}` : ''}`

export function CostChangesNotice() {
  const qc = useQueryClient()
  const query = useQuery({ queryKey: ['cam', 'changed-since-billed'], queryFn: () => api.get<{ data: CostChange[] }>('/cam/changed-since-billed').then((r) => r.data) })
  const settled = useQuery({ queryKey: ['cam', 'changed-since-billed-settled'], queryFn: () => api.get<{ data: SettledChange[] }>('/cam/changed-since-billed/settled').then((r) => r.data) })
  const [settling, setSettling] = useState<CostChangeGroup | null>(null)
  const undo = useMutation({
    mutationFn: (id: string) => api.post(`/cam/changed-since-billed/settled/${id}/undo`, {}),
    onSuccess: () => { toast.success('Brought back'); void qc.invalidateQueries({ queryKey: ['cam'] }) },
    onError: (e: Error) => toast.error(e.message),
  })
  const groups = groupCostChanges(query.data ?? [])
  const done = settled.data ?? []
  return (
    <>
      {query.isError && <p role="alert" className="mb-6 text-sm text-status-danger">Could not check whether costs changed after tenants were billed. Reload the page.</p>}
      {groups.length > 0 && (
        <div role="alert" className="mb-6 rounded-lg border border-status-warning/30 bg-status-warning/5 p-4 text-sm text-foreground">
          <p className="mb-1 font-medium">Shared costs changed after tenants were billed</p>
          <p className="mb-2">What they were billed has not changed. Credit or charge each tenant their share of the difference by hand, then settle it here.</p>
          <ul className="space-y-2">
            {groups.map((g) => (
              <li key={g.key} className="flex flex-wrap items-center justify-between gap-2">
                <span>{g.property}, {g.year}: billed on {formatCurrency(g.billed)}, now {formatCurrency(g.now)} ({g.tenants.join(', ')})</span>
                <Button variant="ghost" className="border border-border" onClick={() => setSettling(g)}>Settle…</Button>
              </li>
            ))}
          </ul>
        </div>
      )}
      {done.length > 0 && (
        <details className="mb-6 text-sm text-foreground">
          <summary className="cursor-pointer text-muted-foreground">Settled cost changes ({done.length})</summary>
          <ul className="mt-2 divide-y divide-border">
            {done.map((r) => (
              <li key={r.settlement_id} className="flex flex-wrap items-center justify-between gap-2 py-2">
                <span>
                  {r.property_name}, {r.year}, {tenantOf(r)}: {formatCurrency(Number(r.billed_total))} to {formatCurrency(Number(r.current_total))}. {r.reason}
                  <span className="block text-xs text-muted-foreground">
                    {r.link_kind && r.link_date && r.link_amount !== null ? `${linkText(r.link_kind, r.link_date, r.link_amount, r.link_text, r.link_void)}. ` : ''}Settled by {r.settled_by}, {formatDate(r.settled_at)}
                  </span>
                </span>
                <Button variant="ghost" disabled={undo.isPending} onClick={() => undo.mutate(r.settlement_id)}>Undo</Button>
              </li>
            ))}
          </ul>
        </details>
      )}
      {settling && <SettleDialog g={settling} onClose={() => setSettling(null)} />}
    </>
  )
}

function SettleDialog({ g, onClose }: { g: CostChangeGroup; onClose: () => void }) {
  const qc = useQueryClient()
  const [who, setWho] = useState(g.rows.length === 1 ? g.rows[0].id : '')
  const [reason, setReason] = useState('')
  const [link, setLink] = useState('')
  const links = useQuery({ queryKey: ['cam', 'settle-links', who], queryFn: () => api.get<{ data: SettleLink[] }>(`/cam/changed-since-billed/${who}/links`).then((r) => r.data), enabled: !!who && who !== 'all' })
  const save = useMutation({
    mutationFn: () => {
      const [kind, id] = link.split('|')
      return api.post('/cam/changed-since-billed/settle', { reconciliation_ids: who === 'all' ? g.rows.map((r) => r.id) : [who], current_total: g.now.toFixed(2), reason: reason.trim(), link: id ? { kind, id } : null })
    },
    onSuccess: () => { toast.success('Settled'); void qc.invalidateQueries({ queryKey: ['cam'] }); onClose() },
    onError: (e: Error) => { toast.error(e.message); void qc.invalidateQueries({ queryKey: ['cam', 'changed-since-billed'] }) },
  })
  return (
    <Dialog open onOpenChange={(o) => { if (!o && !save.isPending) onClose() }}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Settle {g.property}, {g.year}</DialogTitle>
          <DialogDescription>Billed on {formatCurrency(g.billed)}, now {formatCurrency(g.now)}. This records what you did; it does not credit anyone. If the costs change again, the notice comes back.</DialogDescription>
        </DialogHeader>
        <form id="settle-form" onSubmit={(e) => { e.preventDefault(); if (who && reason.trim()) save.mutate() }}>
          {g.rows.length > 1 && (
            <Field label="Which tenant?" htmlFor="settle-who" required>
              <Select id="settle-who" value={who} onChange={(e) => { setWho(e.target.value); setLink('') }}>
                <option value="">Choose…</option>
                {g.rows.map((r) => <option key={r.id} value={r.id}>{tenantOf(r)}</option>)}
                <option value="all">All {g.rows.length}, for the same reason</option>
              </Select>
            </Field>
          )}
          <Field label="How was it settled?" htmlFor="settle-reason" required><TextInput id="settle-reason" maxLength={500} placeholder="Credited their share, or too small to adjust" value={reason} onChange={(e) => setReason(e.target.value)} /></Field>
          {who && who !== 'all' && (
            <Field label="Credit or charge on the tenant's account" htmlFor="settle-link" hint={links.data?.length === 0 ? 'Nothing on this account since it was billed.' : 'If you gave a credit, choose it.'}>
              <Select id="settle-link" value={link} onChange={(e) => setLink(e.target.value)}>
                <option value="">None</option>
                {(links.data ?? []).map((l) => <option key={l.id} value={`${l.kind}|${l.id}`}>{linkText(l.kind, l.on_date, l.amount, l.note, l.voided)}</option>)}
              </Select>
            </Field>
          )}
        </form>
        <DialogFooter>
          <Button type="button" variant="ghost" disabled={save.isPending} onClick={onClose}>Cancel</Button>
          <Button type="submit" form="settle-form" disabled={!who || !reason.trim() || save.isPending}>{save.isPending ? 'Saving…' : 'Settle'}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
