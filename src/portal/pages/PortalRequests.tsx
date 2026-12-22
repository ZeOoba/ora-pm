// Tenant portal: ask for a repair, follow it, add a note, cancel it before work is assigned.
import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { portalSupabase } from '../lib/supabase-portal'
import { Button } from '../../components/ui/Button'
import { Card } from '../../components/ui/Card'
import { Badge } from '../../components/ui/Badge'
import { QueryState } from '../../components/QueryState'
import { Field } from '../../components/form/Field'
import { Select, TextInput, Textarea } from '../../components/form/inputs'
import { CATEGORY_LABEL, STATUS_TONE, URGENCY_LABEL, moment, photoMeta, type PhotoMeta } from '../../pages/work-orders/labels'
import type { Urgency, WoCategory, WoStatus } from '../../../server/lib/work-orders'

const STATUS_TEXT: Record<WoStatus, string> = {
  new: 'Received', triaged: 'Reviewed', assigned: 'Someone is assigned', scheduled: 'Visit scheduled', in_progress: 'Work under way', done: 'Finished', closed: 'Closed', cancelled: 'Cancelled',
}
export type PortalRequest = {
  id: string; number: number; title: string; description: string; category: WoCategory; urgency: Urgency; status: WoStatus
  scheduled_start: string | null; created_at: string; can_cancel: boolean; properties: { name: string } | null; units: { suite: string } | null
}
type RequestDetail = { request: PortalRequest; updates: { id: string; at: string; by_you: boolean; status: WoStatus | null; note: string | null }[]; photos: { id: string; file_name: string }[] }
type Place = { id: string; units: { suite: string; properties: { name: string } | null } | null }

async function call<T>(path: string, body?: unknown): Promise<T> {
  const { data: { session } } = await portalSupabase.auth.getSession()
  if (!session) throw new Error('Please sign in again')
  const res = await fetch(`/api/portal/requests${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${session.access_token}` },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  if (!res.ok) {
    const err = await res.json().catch(() => null) as { error?: unknown } | null
    throw new Error(typeof err?.error === 'string' ? err.error : 'Something went wrong. Please try again.')
  }
  return res.json() as Promise<T>
}

const Problem = ({ error }: { error: Error | null }) => (error ? <p role="alert" className="mb-3 text-sm text-status-danger">{error.message}</p> : null)

export function PortalRequests() {
  const [view, setView] = useState<'list' | 'new' | { id: string }>('list')
  const list = useQuery({ queryKey: ['portal-requests'], queryFn: () => call<{ data: PortalRequest[] }>('') })
  if (view === 'new') return <NewRequest onDone={(id) => setView(id ? { id } : 'list')} />
  if (view !== 'list') return <RequestView id={view.id} onBack={() => setView('list')} />
  const rows = list.data?.data ?? []
  return (
    <div className="max-w-2xl space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="font-display text-2xl text-navy">Repairs and requests</h1>
        <Button onClick={() => setView('new')}>Ask for a repair</Button>
      </div>
      <QueryState query={list}>
        {rows.length === 0 && <Card className="p-6 text-sm text-muted-foreground">You have no requests. Use the button above when something needs fixing.</Card>}
        <ul className="space-y-3">
          {rows.map((r) => (
            <li key={r.id}>
              <button type="button" className="w-full text-left" onClick={() => setView({ id: r.id })}>
                <Card className="p-4">
                  <span className="flex items-start justify-between gap-3">
                    <span className="font-medium text-navy">{r.title}</span>
                    <Badge tone={STATUS_TONE[r.status]}>{STATUS_TEXT[r.status]}</Badge>
                  </span>
                  <span className="mt-1 block text-xs text-muted-foreground">No. {r.number} · {r.units ? `Suite ${r.units.suite}` : 'Shared area'} · sent {moment(r.created_at)}</span>
                  {r.scheduled_start && <span className="mt-1 block text-sm text-foreground">Visit: {moment(r.scheduled_start)}</span>}
                </Card>
              </button>
            </li>
          ))}
        </ul>
      </QueryState>
    </div>
  )
}

function NewRequest({ onDone }: { onDone: (id: string | null) => void }) {
  const qc = useQueryClient()
  const places = useQuery({ queryKey: ['portal-requests', 'places'], queryFn: () => call<{ data: Place[] }>('/places') })
  // One id per form, so tapping twice sends one request.
  const [requestId] = useState(() => crypto.randomUUID())
  const [f, setF] = useState({ lease_id: '', where: 'my_unit', title: '', description: '', access_notes: '', category: 'other', urgency: 'routine' })
  const [photos, setPhotos] = useState<PhotoMeta[]>([])
  const rows = places.data?.data ?? []
  const leaseId = f.lease_id || (rows.length === 1 ? rows[0].id : '')
  const send = useMutation({
    mutationFn: () => call<{ data: { id: string } }>('', { ...f, lease_id: leaseId, access_notes: f.access_notes || null, request_id: requestId, photos }),
    onSuccess: (r) => { void qc.invalidateQueries({ queryKey: ['portal-requests'] }); onDone(r.data.id) },
  })
  const text = (k: 'title' | 'description' | 'access_notes') => ({ value: f[k], onChange: (e: { target: { value: string } }) => setF({ ...f, [k]: e.target.value }) })
  return (
    <div className="max-w-xl space-y-4">
      <h1 className="font-display text-2xl text-navy">Ask for a repair</h1>
      <p className="text-sm text-muted-foreground">If anyone is in danger, call 911 first. For a flood, gas smell or no power, please also phone us.</p>
      <QueryState query={places}>
        {rows.length === 0 ? <Card className="p-6 text-sm text-muted-foreground">We could not find an active lease on your account. Please contact us.</Card> : (
          <Card className="p-4 sm:p-6">
            <form onSubmit={(e) => { e.preventDefault(); send.mutate() }}>
              {rows.length > 1 && (
                <Field label="Which space?" htmlFor="pr-lease" required>
                  <Select id="pr-lease" required value={f.lease_id} onChange={(e) => setF({ ...f, lease_id: e.target.value })}>
                    <option value="">Choose</option>
                    {rows.map((p) => <option key={p.id} value={p.id}>{p.units?.properties?.name}, suite {p.units?.suite}</option>)}
                  </Select>
                </Field>
              )}
              <Field label="Where is the problem?" htmlFor="pr-where">
                <Select id="pr-where" value={f.where} onChange={(e) => setF({ ...f, where: e.target.value })}>
                  <option value="my_unit">In my space</option>
                  <option value="shared_area">Outside or in a shared area</option>
                </Select>
              </Field>
              <Field label="What is wrong?" htmlFor="pr-title" required><TextInput id="pr-title" required maxLength={150} {...text('title')} /></Field>
              <Field label="Tell us more" htmlFor="pr-description" required><Textarea id="pr-description" required maxLength={4000} {...text('description')} /></Field>
              <div className="grid gap-x-4 sm:grid-cols-2">
                <Field label="Type" htmlFor="pr-category">
                  <Select id="pr-category" value={f.category} onChange={(e) => setF({ ...f, category: e.target.value })}>{Object.entries(CATEGORY_LABEL).map(([v, l]) => <option key={v} value={v}>{l}</option>)}</Select>
                </Field>
                <Field label="How urgent is it?" htmlFor="pr-urgency">
                  <Select id="pr-urgency" value={f.urgency} onChange={(e) => setF({ ...f, urgency: e.target.value })}>{Object.entries(URGENCY_LABEL).map(([v, l]) => <option key={v} value={v}>{l}</option>)}</Select>
                </Field>
              </div>
              <Field label="When can we come in?" htmlFor="pr-access"><TextInput id="pr-access" maxLength={1000} {...text('access_notes')} /></Field>
              <Field label="Photos you have" htmlFor="pr-photos" hint="We record the file names only; the photos are not uploaded. Keep them and we will ask for them if we need them.">
                <input id="pr-photos" type="file" accept="image/*" multiple className="w-full text-sm" onChange={(e) => setPhotos(photoMeta([...(e.target.files ?? [])]))} />
              </Field>
              <Problem error={send.error} />
              <Button type="submit" disabled={send.isPending}>{send.isPending ? 'Sending…' : 'Send request'}</Button>
              <Button type="button" variant="ghost" onClick={() => onDone(null)}>Back</Button>
            </form>
          </Card>
        )}
      </QueryState>
    </div>
  )
}

function RequestView({ id, onBack }: { id: string; onBack: () => void }) {
  const qc = useQueryClient()
  const q = useQuery({ queryKey: ['portal-requests', id], queryFn: () => call<{ data: RequestDetail }>(`/${id}`) })
  const [note, setNote] = useState('')
  const [cancelling, setCancelling] = useState(false)
  const act = useMutation({
    mutationFn: (kind: 'notes' | 'cancel') => call(`/${id}/${kind}`, { note: note || null }),
    onSuccess: () => { setNote(''); setCancelling(false); void qc.invalidateQueries({ queryKey: ['portal-requests'] }) },
  })
  const d = q.data?.data
  return (
    <div className="max-w-2xl space-y-4">
      <Button variant="ghost" onClick={onBack}>All requests</Button>
      <QueryState query={q}>
        {d && (
          <Card className="space-y-4 p-4 sm:p-6">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <h1 className="font-display text-xl text-navy">{d.request.title}</h1>
              <Badge tone={STATUS_TONE[d.request.status]}>{STATUS_TEXT[d.request.status]}</Badge>
            </div>
            {d.request.scheduled_start && <p className="text-sm font-medium text-foreground">Visit: {moment(d.request.scheduled_start)}</p>}
            <p className="whitespace-pre-wrap text-sm text-foreground">{d.request.description}</p>
            {d.photos.length > 0 && <p className="text-xs text-muted-foreground">Photos you listed: {d.photos.map((p) => p.file_name).join(', ')}</p>}
            <ol className="divide-y divide-border border-t border-border">
              {d.updates.map((u) => (
                <li key={u.id} className="py-2 text-sm">
                  <p className="whitespace-pre-wrap text-foreground">{u.note ?? (u.status ? STATUS_TEXT[u.status] : '')}</p>
                  <p className="text-xs text-muted-foreground">{u.by_you ? 'You' : 'Property manager'}, {moment(u.at)}</p>
                </li>
              ))}
            </ol>
            {['closed', 'cancelled'].includes(d.request.status) ? <p className="text-sm text-muted-foreground">This request is closed. If something still needs fixing, please send a new request.</p> : <form onSubmit={(e) => { e.preventDefault(); act.mutate(cancelling ? 'cancel' : 'notes') }}>
              <Field label={cancelling ? 'Why are you cancelling? (optional)' : 'Add a note'} htmlFor="pr-note">
                <Textarea id="pr-note" required={!cancelling} maxLength={4000} value={note} onChange={(e) => setNote(e.target.value)} />
              </Field>
              <Problem error={act.error} />
              <Button type="submit" variant={cancelling ? 'danger' : 'navy'} disabled={act.isPending}>{cancelling ? 'Cancel this request' : 'Send note'}</Button>
              {d.request.can_cancel && <Button type="button" variant="ghost" onClick={() => setCancelling(!cancelling)}>{cancelling ? 'Keep it' : 'I no longer need this'}</Button>}
            </form>}
          </Card>
        )}
      </QueryState>
    </div>
  )
}
