// One work order: what to do next, who does it, money, messages to copy, and the full history.
import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Link } from 'react-router'
import { toast } from 'sonner'
import { api } from '../../lib/api'
import { ApiError } from '../../lib/api-error'
import { formatDate } from '../../lib/format'
import { ConfirmDialog } from '../../components/ConfirmDialog'
import { PageHeader } from '../../components/PageHeader'
import { QueryState } from '../../components/QueryState'
import { Badge } from '../../components/ui/Badge'
import { Button } from '../../components/ui/Button'
import { Card } from '../../components/ui/Card'
import { Field } from '../../components/form/Field'
import { Checkbox, Select, TextInput, Textarea } from '../../components/form/inputs'
import type { Payer, WoStatus } from '../../../server/lib/work-orders'
import { CATEGORY_LABEL, PAYER_LABEL, STATUS_LABEL, STATUS_TONE, URGENCY_LABEL, URGENCY_TONE, centsInput, describeEvent, dollars, moment, moveLabel, needsReason } from './labels'
import { CostsAndCharge } from './CostsAndCharge'
import { byName, rowFlags, useWoOptions, type WoDetail } from './work-order-types'

export function WorkOrderDetail({ id }: { id: string }) {
  const q = useQuery({ queryKey: ['work-orders', 'detail', id], queryFn: () => api.get<{ data: WoDetail }>(`/work-orders/${id}`) })
  return (
    <div>
      <Link to="/work-orders" className="text-sm text-muted-foreground hover:text-navy">All work orders</Link>
      <QueryState query={q}>{q.data && <Detail d={q.data.data} />}</QueryState>
    </div>
  )
}

type Change = Record<string, unknown>

function Detail({ d }: { d: WoDetail }) {
  const w = d.work_order
  const qc = useQueryClient()
  const refresh = () => qc.invalidateQueries({ queryKey: ['work-orders'] })
  const [papers, setPapers] = useState<{ warnings: string[]; change: Change } | null>(null)
  const [move, setMove] = useState<WoStatus | null>(null)

  const update = useMutation({
    mutationFn: (change: Change) => api.post(`/work-orders/${w.id}/update`, { version: w.version, ...change }),
    onSuccess: () => { setPapers(null); setMove(null); toast.success('Saved'); void refresh() },
    onError: (e: Error, change) => {
      const body = e instanceof ApiError ? (e.body as { code?: string; warnings?: string[] } | null) : null
      if (body?.code === 'vendor_paperwork') { setPapers({ warnings: body.warnings ?? [], change }); return }
      setPapers(null)
      toast.error(e.message)
    },
  })
  const approve = useMutation({
    mutationFn: (amount_cents: number) => api.post(`/work-orders/${w.id}/approve`, { version: w.version, amount_cents }),
    onSuccess: () => { toast.success('Approved'); void refresh() },
    onError: (e: Error) => { toast.error(e.message); void refresh() },
  })
  const flags = rowFlags(w)

  return (
    <div className="mt-2 space-y-6">
      <div>
        <PageHeader title={`${w.number}. ${w.title}`} subtitle={[w.properties?.name, w.units?.suite, w.tenants?.name].filter(Boolean).join(' · ')} />
        <div className="-mt-4 flex flex-wrap gap-2">
          <Badge tone={STATUS_TONE[w.status]}>{STATUS_LABEL[w.status]}</Badge>
          <Badge tone={URGENCY_TONE[w.urgency]}>{URGENCY_LABEL[w.urgency]}</Badge>
          {flags.map((f) => <Badge key={f.label} tone={f.tone}>{f.label}</Badge>)}
          {w.tenant_visible && <Badge tone="neutral">Tenant can see this</Badge>}
        </div>
      </div>

      {w.approval_needed_cents !== null && w.status !== 'cancelled' && (
        <Card className="flex flex-wrap items-center justify-between gap-3 p-4">
          <p className="text-sm text-foreground">
            {dollars(w.approval_needed_cents)} needs approval. {d.approval_limit_cents === null ? 'No approval limit is set yet.' : `Your limit is ${dollars(d.approval_limit_cents)}.`}
          </p>
          <Button disabled={approve.isPending} onClick={() => approve.mutate(w.approval_needed_cents!)}>Approve {dollars(w.approval_needed_cents)}</Button>
        </Card>
      )}
      {w.vendor_warnings.length > 0 && !['done', 'closed', 'cancelled'].includes(w.status) && (
        <ul role="status" className="rounded-md border border-status-warning/30 bg-status-warning/5 px-4 py-3 text-sm text-status-warning">
          {w.vendor_warnings.map((m) => <li key={m}>{m}</li>)}
        </ul>
      )}

      <Card className="p-4">
        <h2 className="mb-3 text-base font-semibold text-foreground">Next step</h2>
        <div className="flex flex-wrap gap-2">
          {d.allowed_moves.map((s, i) => (
            <Button key={s} variant={s === 'cancelled' ? 'ghost' : i === 0 ? 'navy' : 'ghost'} aria-pressed={move === s} onClick={() => setMove(move === s ? null : s)}>{moveLabel(w.status, s)}</Button>
          ))}
        </div>
        {move && <MoveForm key={move} d={d} to={move} pending={update.isPending} onSubmit={(c) => update.mutate(c)} />}
      </Card>

      <div className="grid gap-6 lg:grid-cols-2">
        <Card className="space-y-3 p-4">
          <h2 className="text-base font-semibold text-foreground">Request</h2>
          <p className="whitespace-pre-wrap text-sm text-foreground">{w.description}</p>
          <dl className="grid grid-cols-2 gap-3 text-sm">
            {([
              ['Type', CATEGORY_LABEL[w.category]], ['Opened by', `${w.opened_by}, ${moment(w.created_at)}`],
              ['Reply by', w.respond_by ? `${moment(w.respond_by)}${w.responded_late ? ' (late)' : ''}` : 'Planned work'], ['Finish by', `${moment(w.complete_by)}${w.completed_late ? ' (finished late)' : ''}`],
              ['Given to', w.vendors?.name ?? w.assignee ?? 'Nobody yet'], ['Visit', moment(w.scheduled_start)],
              ['Getting in', w.access_notes ?? '—'], ['Photos listed', d.photos.map((p) => p.file_name).join(', ') || 'None'],
            ] as const).map(([k, v]) => (
              <div key={k} className="min-w-0"><dt className="text-xs text-muted-foreground">{k}</dt><dd className="break-words text-foreground">{v}</dd></div>
            ))}
          </dl>
        </Card>
        <EditCard key={w.version} d={d} pending={update.isPending} onSubmit={(c) => update.mutate(c)} />
      </div>

      <CostsAndCharge d={d} onChange={() => void refresh()} />

      <div className="grid gap-6 lg:grid-cols-2">
        <Draft title="Message for the vendor" text={d.drafts.vendor} />
        {d.drafts.tenant && <Draft title="Message for the tenant" text={d.drafts.tenant} />}
      </div>

      <History d={d} onAdded={() => void refresh()} />

      <ConfirmDialog open={papers !== null} onOpenChange={(open) => { if (!open) setPapers(null) }} title="This vendor's papers are not in order"
        description={papers?.warnings.join(' ')} confirmLabel="Continue anyway" pending={update.isPending}
        onConfirm={() => papers && update.mutate({ ...papers.change, acknowledge_warnings: true })} />
    </div>
  )
}

function MoveForm({ d, to, pending, onSubmit }: { d: WoDetail; to: WoStatus; pending: boolean; onSubmit: (c: Change) => void }) {
  const w = d.work_order
  const options = useWoOptions()
  const [vendor, setVendor] = useState(w.vendor_id ?? '')
  const [assignee, setAssignee] = useState(w.assignee ?? '')
  const [start, setStart] = useState('')
  const [note, setNote] = useState('')
  const [share, setShare] = useState(false)
  const assigning = to === 'assigned' && w.status !== 'scheduled'
  const reason = needsReason(w.status, to)
  return (
    <form className="mt-4 max-w-xl" onSubmit={(e) => {
      e.preventDefault()
      onSubmit({
        status: to, note: note || null, note_visible_to_tenant: share,
        ...(assigning ? { vendor_id: vendor || null, assignee: assignee || null } : {}),
        ...(to === 'scheduled' ? { scheduled_start: new Date(start).toISOString(), scheduled_end: null } : {}),
        ...(to === 'assigned' && w.status === 'scheduled' ? { scheduled_start: null, scheduled_end: null } : {}),
      })
    }}>
      {assigning && (
        <div className="grid gap-x-4 sm:grid-cols-2">
          <Field label="Vendor" htmlFor="wo-vendor">
            <Select id="wo-vendor" value={vendor} onChange={(e) => setVendor(e.target.value)}>
              <option value="">No vendor</option>
              {byName(options.data?.data.vendors ?? []).map((v) => <option key={v.id} value={v.id}>{v.name}{v.warnings.length ? ' (papers missing or expired)' : ''}</option>)}
            </Select>
          </Field>
          <Field label="Or your own person" htmlFor="wo-assignee"><TextInput id="wo-assignee" required={!vendor} maxLength={200} value={assignee} onChange={(e) => setAssignee(e.target.value)} /></Field>
        </div>
      )}
      {to === 'scheduled' && (
        <Field label="Date and time of the visit" htmlFor="wo-start" required><TextInput id="wo-start" type="datetime-local" required value={start} onChange={(e) => setStart(e.target.value)} /></Field>
      )}
      <Field label={reason ? 'Why?' : 'Note (optional)'} htmlFor="wo-move-note" required={reason}>
        <Textarea id="wo-move-note" required={reason} maxLength={4000} value={note} onChange={(e) => setNote(e.target.value)} />
      </Field>
      {w.tenant_visible && note && <Checkbox label="Let the tenant read this note" checked={share} onChange={(e) => setShare(e.target.checked)} />}
      <Button type="submit" variant={to === 'cancelled' ? 'danger' : 'navy'} disabled={pending}>{pending ? 'Saving…' : moveLabel(w.status, to)}</Button>
    </form>
  )
}

function EditCard({ d, pending, onSubmit }: { d: WoDetail; pending: boolean; onSubmit: (c: Change) => void }) {
  const w = d.work_order
  const [estimate, setEstimate] = useState(w.estimate_cents === null ? '' : centsInput(w.estimate_cents))
  const [urgency, setUrgency] = useState(w.urgency)
  const [payer, setPayer] = useState<Payer>(w.payer)
  const [why, setWhy] = useState(w.payer_reason ?? '')
  const [share, setShare] = useState(w.tenant_visible)
  const s = d.payer_suggestion
  return (
    <Card className="p-4">
      <h2 className="mb-3 text-base font-semibold text-foreground">Estimate and who pays</h2>
      <form onSubmit={(e) => { e.preventDefault(); onSubmit({ estimate: estimate || null, urgency, payer, payer_reason: why || null, ...(share === w.tenant_visible ? {} : { share_with_tenant: share }) }) }}>
        <div className="grid grid-cols-2 gap-x-4">
          <Field label="Estimate ($)" htmlFor="wo-estimate" hint={w.approved_cents ? `Approved up to ${dollars(w.approved_cents)} by ${w.approved_by}` : undefined}>
            <TextInput id="wo-estimate" inputMode="decimal" value={estimate} onChange={(e) => setEstimate(e.target.value)} />
          </Field>
          <Field label="Urgency" htmlFor="wo-edit-urgency">
            <Select id="wo-edit-urgency" value={urgency} onChange={(e) => setUrgency(e.target.value as typeof urgency)}>{Object.entries(URGENCY_LABEL).map(([v, l]) => <option key={v} value={v}>{l}</option>)}</Select>
          </Field>
        </div>
        <Field label="Who pays" htmlFor="wo-payer">
          <Select id="wo-payer" value={payer} onChange={(e) => setPayer(e.target.value as Payer)}>{Object.entries(PAYER_LABEL).map(([v, l]) => <option key={v} value={v}>{l}</option>)}</Select>
        </Field>
        {w.payer === 'undecided' && (
          <div className="mb-4 rounded-md bg-muted p-3 text-sm text-foreground">
            <p>{s.suggestion === 'ask' ? s.reason : `Suggested: ${PAYER_LABEL[s.suggestion]}. ${s.reason}`}</p>
            {s.clauses.map((c) => <blockquote key={c.summary} className="mt-2 border-l-2 border-border pl-3 text-muted-foreground">{c.summary}{c.clause_ref ? ` (${c.clause_ref})` : ''}{c.page_ref ? `, page ${c.page_ref}` : ''}</blockquote>)}
          </div>
        )}
        <Field label="Reason" htmlFor="wo-payer-why"><TextInput id="wo-payer-why" maxLength={1000} value={why} onChange={(e) => setWhy(e.target.value)} /></Field>
        {w.tenant_id && w.opened_by_kind !== 'tenant' && <Checkbox label="Show this work order to the tenant" checked={share} onChange={(e) => setShare(e.target.checked)} />}
        <Button type="submit" variant="ghost" className="border border-border" disabled={pending}>Save</Button>
      </form>
    </Card>
  )
}

function Draft({ title, text }: { title: string; text: string }) {
  const copy = async () => {
    try { await navigator.clipboard.writeText(text); toast.success('Copied') } catch { toast.error('Could not copy. Select the text instead.') }
  }
  return (
    <Card className="p-4">
      <div className="mb-2 flex items-center justify-between gap-2">
        <h2 className="text-base font-semibold text-foreground">{title}</h2>
        <Button variant="ghost" onClick={() => void copy()}>Copy</Button>
      </div>
      <p className="mb-2 text-xs text-muted-foreground">Nothing is sent from here. Copy it into your email.</p>
      <pre className="max-h-72 overflow-auto whitespace-pre-wrap rounded-md bg-muted p-3 font-sans text-sm text-foreground">{text}</pre>
    </Card>
  )
}

function History({ d, onAdded }: { d: WoDetail; onAdded: () => void }) {
  const w = d.work_order
  const [note, setNote] = useState('')
  const [share, setShare] = useState(false)
  const add = useMutation({
    mutationFn: () => api.post(`/work-orders/${w.id}/notes`, { note, visible_to_tenant: share && w.tenant_visible }),
    onSuccess: () => { setNote(''); setShare(false); onAdded() },
    onError: (e: Error) => toast.error(e.message),
  })
  return (
    <Card className="p-4">
      <h2 className="mb-3 text-base font-semibold text-foreground">History</h2>
      <form className="mb-4" onSubmit={(e) => { e.preventDefault(); add.mutate() }}>
        <Field label="Add a note" htmlFor="wo-note"><Textarea id="wo-note" required maxLength={4000} value={note} onChange={(e) => setNote(e.target.value)} /></Field>
        {w.tenant_visible && <Checkbox label="Let the tenant read this note" checked={share} onChange={(e) => setShare(e.target.checked)} />}
        <Button type="submit" variant="ghost" className="border border-border" disabled={add.isPending}>Add note</Button>
      </form>
      <ol className="divide-y divide-border">
        {d.events.map((e) => (
          <li key={e.id} className="py-2 text-sm">
            <p className="whitespace-pre-wrap break-words text-foreground">{describeEvent(e)}</p>
            <p className="text-xs text-muted-foreground">
              {e.actor}, {moment(e.at)}{e.kind === 'note' && w.tenant_id ? (e.visible_to_tenant ? ' · shared with the tenant' : ' · internal') : ''}
            </p>
          </li>
        ))}
      </ol>
      <p className="mt-2 text-xs text-muted-foreground">Opened {formatDate(w.created_at)}. History cannot be edited.</p>
    </Card>
  )
}
