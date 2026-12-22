import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'
import { api } from '../../lib/api'
import { QueryState } from '../../components/QueryState'
import { Card } from '../../components/ui/Card'
import { Button } from '../../components/ui/Button'
import { Field } from '../../components/form/Field'
import { NumberInput, TextInput } from '../../components/form/inputs'
import type { Urgency } from '../../../server/lib/work-orders'
import { URGENCY_LABEL, centsInput, moment } from './labels'

type HoursKey = `${Urgency}_${'respond' | 'complete'}_hours`
type WoSettings = Record<HoursKey, number> & { approval_limit_cents: number | null; updated_by: string; updated_at: string }
const URGENCIES = Object.keys(URGENCY_LABEL) as Urgency[]
const KEYS = URGENCIES.flatMap((u) => [`${u}_respond_hours`, `${u}_complete_hours`] as HoursKey[])

export function WorkOrderSettings() {
  const q = useQuery({ queryKey: ['work-orders', 'settings'], queryFn: () => api.get<{ data: WoSettings }>('/work-orders/settings') })
  return <QueryState query={q}>{q.data && <SettingsForm key={q.data.data.updated_at} s={q.data.data} />}</QueryState>
}

function SettingsForm({ s }: { s: WoSettings }) {
  const qc = useQueryClient()
  const [limit, setLimit] = useState(s.approval_limit_cents === null ? '' : centsInput(s.approval_limit_cents))
  const [hours, setHours] = useState<Record<string, string>>(() => Object.fromEntries(KEYS.map((k) => [k, String(s[k])])))
  const save = useMutation({
    mutationFn: () => api.put('/work-orders/settings', { approval_limit: limit, ...Object.fromEntries(KEYS.map((k) => [k, Number(hours[k])])) }),
    onSuccess: () => { toast.success('Saved'); void qc.invalidateQueries({ queryKey: ['work-orders'] }) },
    onError: (e: Error) => toast.error(e.message),
  })
  return (
    <Card className="max-w-2xl p-4 sm:p-6">
      <form onSubmit={(e) => { e.preventDefault(); save.mutate() }}>
        <Field label="Approve work above ($)" htmlFor="wo-limit" required
          hint={s.approval_limit_cents === null ? 'No limit is set yet, so every estimate and cost needs approval.' : 'Work above this amount cannot start or close until someone approves it.'}>
          <TextInput id="wo-limit" required inputMode="decimal" className="max-w-48" value={limit} onChange={(e) => setLimit(e.target.value)} />
        </Field>
        <h2 className="mb-1 text-base font-semibold text-foreground">Target times, in hours</h2>
        <p className="mb-3 text-sm text-muted-foreground">Counted around the clock from when the request arrives. New targets apply to new requests.</p>
        {URGENCIES.map((u) => (
          <fieldset key={u} className="grid grid-cols-2 gap-x-4">
            <legend className="mb-1 text-sm font-semibold text-navy">{URGENCY_LABEL[u]}</legend>
            {(['respond', 'complete'] as const).map((w) => (
              <Field key={w} label={w === 'respond' ? 'Reply within' : 'Finish within'} htmlFor={`wo-${u}-${w}`}>
                <NumberInput id={`wo-${u}-${w}`} required min={1} max={8760} step={1} value={hours[`${u}_${w}_hours`]}
                  onChange={(e) => setHours((cur) => ({ ...cur, [`${u}_${w}_hours`]: e.target.value }))} />
              </Field>
            ))}
          </fieldset>
        ))}
        <div className="flex flex-wrap items-center gap-3">
          <Button type="submit" disabled={save.isPending}>{save.isPending ? 'Saving…' : 'Save'}</Button>
          {s.updated_by !== 'default' && <span className="text-xs text-muted-foreground">Last changed by {s.updated_by}, {moment(s.updated_at)}</span>}
        </div>
      </form>
    </Card>
  )
}
