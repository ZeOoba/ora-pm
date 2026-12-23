import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'
import { api } from '../../lib/api'
import { formatDate } from '../../lib/format'
import { ConfirmDialog } from '../../components/ConfirmDialog'
import { QueryState } from '../../components/QueryState'
import { Card } from '../../components/ui/Card'
import { Button } from '../../components/ui/Button'
import { Badge } from '../../components/ui/Badge'
import { Field } from '../../components/form/Field'
import { DateInput, NumberInput, Select, TextInput, Textarea } from '../../components/form/inputs'
import type { Urgency, WoCategory } from '../../../server/lib/work-orders'
import { CATEGORY_LABEL, URGENCY_LABEL, centsInput, today } from './labels'
import { PlaceFields } from './PlaceFields'
import { byName, cadence, useWoOptions, type Schedule } from './work-order-types'

type Plan = { rows: { schedule_id: string; due_on: string; title: string }[]; plan_hash: string; created: number }

const editBody = (s: Schedule) => ({
  title: s.title, description: s.description, category: s.category, urgency: s.urgency, vendor_id: s.vendor_id,
  estimate: s.estimate_cents === null ? null : centsInput(s.estimate_cents), lead_days: s.lead_days, ends_on: s.ends_on,
})

export function MaintenanceSchedules() {
  const qc = useQueryClient()
  const schedules = useQuery({ queryKey: ['work-orders', 'schedules'], queryFn: () => api.get<{ data: Schedule[] }>('/work-orders/schedules') })
  const [editing, setEditing] = useState<Schedule | 'new' | null>(null)
  const [plan, setPlan] = useState<Plan | null>(null)

  const run = useMutation({
    mutationFn: (hash: string | null) => api.post<{ data: Plan }>('/work-orders/schedules/run', hash ? { apply: true, expected_plan_hash: hash } : {}),
    onSuccess: (r, hash) => {
      if (!hash) {
        if (r.data.rows.length === 0) toast.success('Nothing new is due')
        else setPlan(r.data)
        return
      }
      setPlan(null)
      toast.success(`${r.data.created} work order${r.data.created === 1 ? '' : 's'} created`)
      void qc.invalidateQueries({ queryKey: ['work-orders'] })
    },
    onError: (e: Error) => { setPlan(null); toast.error(e.message) },
  })
  const toggle = useMutation({
    mutationFn: (s: Schedule) => api.put(`/work-orders/schedules/${s.id}`, { ...editBody(s), is_active: !s.is_active }),
    onSuccess: () => { void qc.invalidateQueries({ queryKey: ['work-orders', 'schedules'] }) },
    onError: (e: Error) => toast.error(e.message),
  })

  if (editing) return <ScheduleForm schedule={editing === 'new' ? null : editing} onDone={() => setEditing(null)} />
  const rows = [...(schedules.data?.data ?? [])].sort((a, b) => (a.next_due_on ?? '9999').localeCompare(b.next_due_on ?? '9999') || a.title.localeCompare(b.title))
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap gap-2">
        <Button onClick={() => setEditing('new')}>Add planned maintenance</Button>
        <Button variant="ghost" disabled={run.isPending} onClick={() => run.mutate(null)}>Check what is due</Button>
      </div>
      <QueryState query={schedules}>
        {rows.length === 0 && <Card className="p-6 text-sm text-muted-foreground">No planned maintenance yet. Add filter changes, roof checks and fire inspections, and each one becomes a work order when it is due.</Card>}
        <ul className="space-y-3">
          {rows.map((s) => (
            <li key={s.id}>
              <Card className="flex flex-wrap items-start justify-between gap-3 p-4">
                <div className="min-w-0">
                  <p className="font-medium text-foreground">{s.title} {!s.is_active && <Badge tone="neutral">Paused</Badge>}</p>
                  <p className="text-sm text-muted-foreground">{[s.properties?.name, s.units?.suite, cadence(s), s.vendors?.name].filter(Boolean).join(' · ')}</p>
                  <p className="text-sm text-muted-foreground">{s.next_due_on ? `Next due ${formatDate(s.next_due_on)}` : s.is_active ? 'Ended' : 'Nothing is created while paused'}</p>
                </div>
                <div className="flex gap-1">
                  <Button variant="ghost" onClick={() => setEditing(s)}>Edit</Button>
                  <Button variant="ghost" disabled={toggle.isPending} onClick={() => toggle.mutate(s)}>{s.is_active ? 'Pause' : 'Resume'}</Button>
                </div>
              </Card>
            </li>
          ))}
        </ul>
      </QueryState>
      <ConfirmDialog open={plan !== null} onOpenChange={(open) => { if (!open) setPlan(null) }} title="Create these work orders?"
        description={plan && <span className="block max-h-60 overflow-y-auto">{plan.rows.map((r) => <span key={`${r.schedule_id}${r.due_on}`} className="block">{r.title}, due {formatDate(r.due_on)}</span>)}</span>}
        confirmLabel={`Create ${plan?.rows.length ?? 0}`} pending={run.isPending} onConfirm={() => plan && run.mutate(plan.plan_hash)} />
    </div>
  )
}

function ScheduleForm({ schedule, onDone }: { schedule: Schedule | null; onDone: () => void }) {
  const qc = useQueryClient()
  const options = useWoOptions()
  const [requestId] = useState(() => crypto.randomUUID())
  const [place, setPlace] = useState({ property_id: '', unit_id: '' })
  const [when, setWhen] = useState({ every_n: '1', every_unit: 'year', first_due_on: today() })
  const [f, setF] = useState(() => {
    const s = schedule ? editBody(schedule) : null
    return {
      title: s?.title ?? '', description: s?.description ?? '', category: s?.category ?? 'hvac', urgency: s?.urgency ?? 'routine',
      vendor_id: s?.vendor_id ?? '', estimate: s?.estimate ?? '', lead_days: String(s?.lead_days ?? 14), ends_on: s?.ends_on ?? '',
    }
  })
  const set = (patch: Partial<typeof f>) => setF((cur) => ({ ...cur, ...patch }))
  const save = useMutation({
    mutationFn: () => {
      const body = { ...f, vendor_id: f.vendor_id || null, estimate: f.estimate || null, lead_days: Number(f.lead_days), ends_on: f.ends_on || null }
      return schedule
        ? api.put(`/work-orders/schedules/${schedule.id}`, { ...body, is_active: schedule.is_active })
        : api.post('/work-orders/schedules', { ...body, request_id: requestId, property_id: place.property_id, unit_id: place.unit_id || null, ...when, every_n: Number(when.every_n) })
    },
    onSuccess: () => { toast.success('Saved'); void qc.invalidateQueries({ queryKey: ['work-orders', 'schedules'] }); onDone() },
    onError: (e: Error) => toast.error(e.message),
  })
  return (
    <Card className="max-w-2xl p-4 sm:p-6">
      <h2 className="mb-4 text-base font-semibold text-foreground">{schedule ? 'Edit planned maintenance' : 'Add planned maintenance'}</h2>
      <QueryState query={options}>
        <form onSubmit={(e) => { e.preventDefault(); save.mutate() }}>
          {schedule
            ? <p className="mb-4 text-sm text-muted-foreground">{schedule.properties?.name} · {cadence(schedule)} from {formatDate(schedule.first_due_on)}. To change the place or the dates, pause this one and add a new one.</p>
            : (
              <>
                <PlaceFields options={options.data?.data} propertyId={place.property_id} unitId={place.unit_id} onChange={(property_id, unit_id) => setPlace({ property_id, unit_id })} />
                <div className="grid grid-cols-2 gap-x-4 sm:grid-cols-3">
                  <Field label="Every" htmlFor="ms-n"><NumberInput id="ms-n" required min={1} max={60} step={1} value={when.every_n} onChange={(e) => setWhen({ ...when, every_n: e.target.value })} /></Field>
                  <Field label="Period" htmlFor="ms-unit">
                    <Select id="ms-unit" value={when.every_unit} onChange={(e) => setWhen({ ...when, every_unit: e.target.value })}>
                      <option value="week">Weeks</option><option value="month">Months</option><option value="year">Years</option>
                    </Select>
                  </Field>
                  <Field label="First due" htmlFor="ms-first" hint="Dates already past are not created."><DateInput id="ms-first" required value={when.first_due_on} onChange={(e) => setWhen({ ...when, first_due_on: e.target.value })} /></Field>
                </div>
              </>
            )}
          <Field label="Work" htmlFor="ms-title" required><TextInput id="ms-title" required maxLength={150} value={f.title} onChange={(e) => set({ title: e.target.value })} /></Field>
          <Field label="Details" htmlFor="ms-description" required><Textarea id="ms-description" required maxLength={4000} value={f.description} onChange={(e) => set({ description: e.target.value })} /></Field>
          <div className="grid gap-x-4 sm:grid-cols-2">
            <Field label="Type of work" htmlFor="ms-category">
              <Select id="ms-category" value={f.category} onChange={(e) => set({ category: e.target.value as WoCategory })}>{Object.entries(CATEGORY_LABEL).map(([v, l]) => <option key={v} value={v}>{l}</option>)}</Select>
            </Field>
            <Field label="Urgency" htmlFor="ms-urgency">
              <Select id="ms-urgency" value={f.urgency} onChange={(e) => set({ urgency: e.target.value as Urgency })}>{Object.entries(URGENCY_LABEL).map(([v, l]) => <option key={v} value={v}>{l}</option>)}</Select>
            </Field>
            <Field label="Vendor" htmlFor="ms-vendor">
              <Select id="ms-vendor" value={f.vendor_id} onChange={(e) => set({ vendor_id: e.target.value })}>
                <option value="">Choose each time</option>
                {byName(options.data?.data.vendors ?? []).map((v) => <option key={v.id} value={v.id}>{v.name}{v.warnings.length ? ' (papers missing or expired)' : ''}</option>)}
              </Select>
            </Field>
            <Field label="Expected cost ($)" htmlFor="ms-estimate"><TextInput id="ms-estimate" inputMode="decimal" value={f.estimate} onChange={(e) => set({ estimate: e.target.value })} /></Field>
            <Field label="Open the work order this many days early" htmlFor="ms-lead"><NumberInput id="ms-lead" required min={0} max={90} step={1} value={f.lead_days} onChange={(e) => set({ lead_days: e.target.value })} /></Field>
            <Field label="Last date (optional)" htmlFor="ms-ends"><DateInput id="ms-ends" value={f.ends_on} onChange={(e) => set({ ends_on: e.target.value })} /></Field>
          </div>
          <Button type="submit" disabled={save.isPending}>{save.isPending ? 'Saving…' : 'Save'}</Button>
          <Button type="button" variant="ghost" onClick={onDone}>Back</Button>
        </form>
      </QueryState>
    </Card>
  )
}
