// Recurring month-end entries (depreciation, prepaid insurance): what is due, posting it after a look,
// and setting up or stopping one. The database posts each at most once a month and never past its total.
import { useState } from 'react'
import { useMutation, useQuery } from '@tanstack/react-query'
import { toast } from 'sonner'
import { api } from '../../lib/api'
import { ConfirmDialog } from '../../components/ConfirmDialog'
import { QueryState } from '../../components/QueryState'
import { Badge } from '../../components/ui/Badge'
import { Button } from '../../components/ui/Button'
import { Card } from '../../components/ui/Card'
import { useVoidDate } from '../../lib/void-dates'
import type { GlAccount, GlEntity } from '../books/ChartOfAccounts'
import { dollars, monthLabel, type RecurringDue, type RecurringRun } from './close-helpers'

type Template = { id: string; entity_id: string; name: string; monthly_cents: number; total_cap_cents: number; start_month: string; end_month: string; stopped_at: string | null; stop_reason: string | null }
type Entry = { id: string; template_id: string; amount_cents: number; void_date: string | null }
const input = 'w-full rounded-md border border-border bg-card px-3 py-2 text-sm'

export function RecurringEntries({ month }: { month: string }) {
  const list = useQuery({ queryKey: ['close', 'recurring', month], queryFn: () => api.get<{ data: { due: RecurringDue[]; templates: Template[]; entries: Entry[] } }>(`/close/recurring?month=${month}`) })
  const entities = useQuery({ queryKey: ['gl', 'entities'], queryFn: () => api.get<{ data: GlEntity[] }>('/gl/entities') })
  const [run, setRun] = useState<RecurringRun | null>(null)
  const [ending, setEnding] = useState<{ kind: 'stop' | 'void'; id: string; name: string } | null>(null)
  const [why, setWhy] = useState('')
  const [adding, setAdding] = useState(false)
  const refresh = () => setRun(null) // the shared query client loads the list again (lib/query-client.ts)
  const when = useVoidDate(ending?.kind === 'void' ? `/close/recurring/entries/${ending.id}/void` : null)
  const onError = (e: Error) => { toast.error(e.message); refresh() }
  const preview = useMutation({ mutationFn: () => api.post<{ data: RecurringRun }>('/close/recurring/run', { month }), onSuccess: (r) => setRun(r.data), onError })
  const post = useMutation({
    mutationFn: () => api.post<{ data: RecurringRun }>('/close/recurring/run', { month, apply: true, expected_plan_hash: run?.plan_hash }),
    onSuccess: (r) => { toast.success(`${r.data.posted} ${r.data.posted === 1 ? 'entry' : 'entries'} posted`); refresh() }, onError,
  })
  const end = useMutation({
    mutationFn: () => api.post(ending?.kind === 'stop' ? `/close/recurring/${ending.id}/stop` : `/close/recurring/entries/${ending?.id}/void`, { reason: why.trim() }),
    onSuccess: () => { toast.success(ending?.kind === 'stop' ? 'Stopped' : 'Voided'); setEnding(null); setWhy(''); refresh() },
    onError: (e: Error) => { setEnding(null); onError(e) },
  })
  const d = list.data?.data
  const nameOf = new Map((entities.data?.data ?? []).map((e) => [e.id, e.name]))
  const postable = (d?.due ?? []).filter((x) => !x.problem)

  return (
    <QueryState query={list}>
      <div className="space-y-4">
        <Card className="space-y-3 p-4">
          <h2 className="text-base font-semibold text-foreground">Due for {monthLabel(month)}</h2>
          {d?.due.length === 0 && <p className="text-sm text-muted-foreground">Nothing is waiting to be posted.</p>}
          <ul className="space-y-3">
            {(d?.due ?? []).map((x) => (
              <li key={x.template_id} className="flex flex-wrap items-start justify-between gap-2 text-sm">
                <div className="min-w-0 flex-1 basis-56">
                  <p className="break-words font-medium text-foreground">{x.name} <span className="font-normal text-muted-foreground">{x.entity_name}</span></p>
                  <p className="break-words text-muted-foreground">Debit {x.debit_account}, credit {x.credit_account}. {dollars(x.posted_cents)} of {dollars(x.total_cap_cents)} posted so far.</p>
                  {x.problem && <p className="text-status-danger">{x.problem}</p>}
                </div>
                <span className="font-mono text-foreground">{dollars(x.amount_cents)}</span>
              </li>
            ))}
          </ul>
          {postable.length > 0 && <Button disabled={preview.isPending} onClick={() => preview.mutate()}>Review and post {postable.length}</Button>}
        </Card>

        <Card className="space-y-3 p-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-base font-semibold text-foreground">Set up</h2>
            <Button variant="ghost" onClick={() => setAdding((v) => !v)}>{adding ? 'Cancel' : 'Add a recurring entry'}</Button>
          </div>
          {adding && <NewTemplate month={month} entities={entities.data?.data ?? []} onSaved={() => { setAdding(false); refresh() }} />}
          {d?.templates.length === 0 && !adding && <p className="text-sm text-muted-foreground">None yet. Use these for depreciation or prepaid insurance.</p>}
          <ul className="space-y-3">
            {(d?.templates ?? []).map((t) => {
              const entry = d?.entries.find((e) => e.template_id === t.id && !e.void_date)
              return (
                <li key={t.id} className="flex flex-wrap items-start justify-between gap-2 border-b border-border pb-3 text-sm last:border-0">
                  <div className="min-w-0 flex-1 basis-56">
                    <p className="break-words font-medium text-foreground">{t.name} <span className="font-normal text-muted-foreground">{nameOf.get(t.entity_id) ?? ''}</span></p>
                    <p className="text-muted-foreground">{dollars(t.monthly_cents)} a month, {monthLabel(t.start_month)} to {monthLabel(t.end_month)}, {dollars(t.total_cap_cents)} at most</p>
                    {t.stopped_at && <p className="break-words text-muted-foreground">Stopped: {t.stop_reason}</p>}
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    {entry && <Badge tone="active">Posted {dollars(entry.amount_cents)}</Badge>}
                    {entry && <Button variant="ghost" onClick={() => setEnding({ kind: 'void', id: entry.id, name: t.name })}>Void this month</Button>}
                    {!t.stopped_at && <Button variant="ghost" onClick={() => setEnding({ kind: 'stop', id: t.id, name: t.name })}>Stop</Button>}
                  </div>
                </li>
              )
            })}
          </ul>
        </Card>
      </div>
      <ConfirmDialog open={!!run} onOpenChange={(o) => { if (!o) setRun(null) }} title={`Post ${run?.items.length ?? 0} entries for ${dollars(run?.total_cents ?? 0)}?`}
        description={run ? `Dated ${run.items[0]?.entry_date ?? ''}. ${run.items.map((i) => `${i.entity_name}: ${i.name} ${dollars(i.amount_cents)}`).join('; ')}` : ''}
        confirmLabel="Post" pending={post.isPending} onConfirm={() => post.mutate()} />
      <ConfirmDialog open={!!ending} onOpenChange={(o) => { if (!o) { setEnding(null); setWhy('') } }}
        title={ending?.kind === 'stop' ? `Stop ${ending.name}?` : `Void ${ending?.name ?? ''} for ${monthLabel(month)}?`}
        description={(
          <span className="block space-y-2">
            <span className="block">{ending?.kind === 'stop' ? 'It will not post again. Entries already posted stay.' : `${when.error?.message ?? when.text ?? ''} It will be due again unless you stop it.`}</span>
            <label className="block text-foreground" htmlFor="recurring-why">Reason</label>
            <input id="recurring-why" value={why} onChange={(e) => setWhy(e.target.value)} className={input} />
          </span>
        )}
        confirmLabel={ending?.kind === 'stop' ? 'Stop' : 'Void'} destructive pending={end.isPending}
        onConfirm={() => { if (why.trim().length < 3) toast.error('Write a short reason'); else end.mutate() }} />
    </QueryState>
  )
}

function NewTemplate({ month, entities, onSaved }: { month: string; entities: GlEntity[]; onSaved: () => void }) {
  const [f, setF] = useState({ entity_id: '', name: '', debit_account_id: '', credit_account_id: '', monthly: '', total_cap: '', start_month: month, end_month: '' })
  const set = (k: keyof typeof f) => (e: { target: { value: string } }) => setF((p) => ({ ...p, [k]: e.target.value, ...(k === 'entity_id' ? { debit_account_id: '', credit_account_id: '' } : {}) }))
  const chart = useQuery({ queryKey: ['gl', 'accounts', f.entity_id], queryFn: () => api.get<{ data: GlAccount[] }>(`/gl/entities/${f.entity_id}/accounts`), enabled: !!f.entity_id })
  const save = useMutation({
    mutationFn: () => api.post('/close/recurring', { ...f, monthly: f.monthly.replace(/[$,\s]/g, ''), total_cap: f.total_cap.replace(/[$,\s]/g, '') }),
    onSuccess: () => { toast.success('Saved. It is due from its first month.'); onSaved() },
    onError: (e: Error) => toast.error(e.message),
  })
  const accounts = (chart.data?.data ?? []).filter((a) => a.is_active)
  const field = (k: keyof typeof f, label: string, extra: React.InputHTMLAttributes<HTMLInputElement> = {}) => (
    <div><label htmlFor={`rt-${k}`} className="block text-sm text-foreground">{label}</label><input id={`rt-${k}`} required value={f[k]} onChange={set(k)} className={input} {...extra} /></div>
  )
  const account = (k: 'debit_account_id' | 'credit_account_id', label: string) => (
    <div>
      <label htmlFor={`rt-${k}`} className="block text-sm text-foreground">{label}</label>
      <select id={`rt-${k}`} required value={f[k]} onChange={set(k)} disabled={!f.entity_id} className={input}>
        <option value="">Choose an account</option>
        {accounts.map((a) => <option key={a.id} value={a.id}>{[a.number, a.qb_name].filter(Boolean).join(' ')}</option>)}
      </select>
    </div>
  )
  return (
    <form className="grid gap-3 sm:grid-cols-2" onSubmit={(e) => { e.preventDefault(); save.mutate() }}>
      <div>
        <label htmlFor="rt-entity" className="block text-sm text-foreground">Company</label>
        <select id="rt-entity" required value={f.entity_id} onChange={set('entity_id')} className={input}>
          <option value="">Choose a company</option>
          {entities.map((e) => <option key={e.id} value={e.id}>{e.name}</option>)}
        </select>
      </div>
      {field('name', 'Name', { maxLength: 200, placeholder: 'Building depreciation' })}
      {account('debit_account_id', 'Debit (usually the expense)')}
      {account('credit_account_id', 'Credit (prepaid or accumulated depreciation)')}
      {field('monthly', 'Amount each month', { inputMode: 'decimal', placeholder: '833.33' })}
      {field('total_cap', 'Total, never more than', { inputMode: 'decimal', placeholder: '10,000.00' })}
      {field('start_month', 'First month', { type: 'month' })}
      {field('end_month', 'Last month', { type: 'month' })}
      <div className="sm:col-span-2"><Button type="submit" disabled={save.isPending}>Save</Button></div>
    </form>
  )
}
