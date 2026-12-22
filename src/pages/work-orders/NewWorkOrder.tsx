import { useState } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { Link, useNavigate } from 'react-router'
import { toast } from 'sonner'
import { api } from '../../lib/api'
import { PageHeader } from '../../components/PageHeader'
import { QueryState } from '../../components/QueryState'
import { Card } from '../../components/ui/Card'
import { Button } from '../../components/ui/Button'
import { Field } from '../../components/form/Field'
import { Checkbox, Select, TextInput, Textarea } from '../../components/form/inputs'
import { CATEGORY_LABEL, URGENCY_LABEL, photoMeta, type PhotoMeta } from './labels'
import { PlaceFields } from './PlaceFields'
import { useWoOptions } from './work-order-types'

export function NewWorkOrder() {
  const options = useWoOptions()
  const navigate = useNavigate()
  const qc = useQueryClient()
  // One id per form, so a double click or a retry opens one work order.
  const [requestId] = useState(() => crypto.randomUUID())
  const [f, setF] = useState({ property_id: '', unit_id: '', lease_id: '', title: '', description: '', access_notes: '', category: 'other', urgency: 'routine', share: false })
  const [photos, setPhotos] = useState<PhotoMeta[]>([])
  const set = (patch: Partial<typeof f>) => setF((cur) => ({ ...cur, ...patch }))
  const o = options.data?.data
  const suites = new Map((o?.units ?? []).filter((u) => u.property_id === f.property_id).map((u) => [u.id, u.suite]))
  const leases = (o?.leases ?? []).filter((l) => (f.unit_id ? l.unit_id === f.unit_id : suites.has(l.unit_id)))

  const save = useMutation({
    mutationFn: () => api.post<{ data: { id: string } }>('/work-orders', {
      request_id: requestId, property_id: f.property_id, unit_id: f.unit_id || null, lease_id: f.lease_id || null, title: f.title, description: f.description,
      access_notes: f.access_notes || null, category: f.category, urgency: f.urgency, share_with_tenant: f.share && !!f.lease_id, photos,
    }),
    onSuccess: (r) => {
      toast.success('Work order opened')
      void qc.invalidateQueries({ queryKey: ['work-orders'] })
      void navigate(`/work-orders?id=${r.data.id}`)
    },
    onError: (e: Error) => toast.error(e.message),
  })

  return (
    <div className="max-w-2xl">
      <PageHeader title="New work order" />
      <QueryState query={options}>
        <Card className="p-4 sm:p-6">
          <form onSubmit={(e) => { e.preventDefault(); save.mutate() }}>
            <PlaceFields options={o} propertyId={f.property_id} unitId={f.unit_id} onChange={(property_id, unit_id) => {
              const inUnit = (o?.leases ?? []).filter((l) => l.unit_id === unit_id)
              set({ property_id, unit_id, lease_id: inUnit.length === 1 ? inUnit[0].id : '' })
            }} />
            <Field label="Tenant" htmlFor="wo-lease" hint="Choose the tenant if they reported it or may have to pay for it.">
              <Select id="wo-lease" value={f.lease_id} disabled={!f.property_id} onChange={(e) => set({ lease_id: e.target.value })}>
                <option value="">No tenant</option>
                {leases.map((l) => <option key={l.id} value={l.id}>{l.tenants?.name ?? 'Tenant'} ({suites.get(l.unit_id)})</option>)}
              </Select>
            </Field>
            <Field label="What is the problem?" htmlFor="wo-title" required>
              <TextInput id="wo-title" required maxLength={150} value={f.title} onChange={(e) => set({ title: e.target.value })} />
            </Field>
            <Field label="Details" htmlFor="wo-description" required hint="The vendor message uses this text, and a tenant you share with can read it.">
              <Textarea id="wo-description" required maxLength={4000} value={f.description} onChange={(e) => set({ description: e.target.value })} />
            </Field>
            <div className="grid gap-x-4 sm:grid-cols-2">
              <Field label="Type of work" htmlFor="wo-category">
                <Select id="wo-category" value={f.category} onChange={(e) => set({ category: e.target.value })}>
                  {Object.entries(CATEGORY_LABEL).map(([v, l]) => <option key={v} value={v}>{l}</option>)}
                </Select>
              </Field>
              <Field label="Urgency" htmlFor="wo-urgency">
                <Select id="wo-urgency" value={f.urgency} onChange={(e) => set({ urgency: e.target.value })}>
                  {Object.entries(URGENCY_LABEL).map(([v, l]) => <option key={v} value={v}>{l}</option>)}
                </Select>
              </Field>
            </div>
            <Field label="Getting in" htmlFor="wo-access" hint="Hours, keys, who to call on site.">
              <TextInput id="wo-access" maxLength={1000} value={f.access_notes} onChange={(e) => set({ access_notes: e.target.value })} />
            </Field>
            <Field label="Photos" htmlFor="wo-photos" hint="Only the file names are recorded. Keep the photos themselves.">
              <input id="wo-photos" type="file" accept="image/*" multiple className="w-full text-sm" onChange={(e) => setPhotos(photoMeta([...(e.target.files ?? [])]))} />
            </Field>
            {f.lease_id && <Checkbox label="Show this work order and its progress to the tenant in their portal" checked={f.share} onChange={(e) => set({ share: e.target.checked })} />}
            <div className="flex items-center gap-3">
              <Button type="submit" disabled={save.isPending}>{save.isPending ? 'Opening…' : 'Open work order'}</Button>
              <Link to="/work-orders" className="text-sm text-muted-foreground hover:text-navy">Back</Link>
            </div>
          </form>
        </Card>
      </QueryState>
    </div>
  )
}
