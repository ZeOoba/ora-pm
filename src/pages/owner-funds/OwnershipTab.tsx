// Members, their percentages by effective date, and the four accounts owner funds post to.
import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'
import { api } from '../../lib/api'
import { formatDate } from '../../lib/format'
import { Button } from '../../components/ui/Button'
import { Card } from '../../components/ui/Card'
import { Field } from '../../components/form/Field'
import { DateInput, Select, TextInput } from '../../components/form/inputs'
import { centralToday } from '../books/ar-posting-helpers'
import type { GlAccount, GlEntity } from '../books/ChartOfAccounts'
import { accountChoices, accountName } from '../deposits/deposit-helpers'
import { percentText, percentTotal, ROLE_LABELS } from './owner-helpers'

type Member = { id: string; name: string }
type OwnershipSet = { id: string; effective_from: string; owner_ownership_shares: { member_id: string; share_units: number; owner_members: { name: string } | null }[] }

export function OwnershipTab({ entities, initialEntity }: { entities: GlEntity[]; initialEntity: string }) {
  const qc = useQueryClient()
  const [entityId, setEntityId] = useState(initialEntity)
  const [name, setName] = useState('')
  const [from, setFrom] = useState(centralToday())
  const [pct, setPct] = useState<Record<string, string>>({})
  const members = useQuery({ queryKey: ['owner-funds', 'members'], queryFn: () => api.get<{ data: Member[] }>('/owner-funds/members') })
  const sets = useQuery({ queryKey: ['owner-funds', 'ownership', entityId], queryFn: () => api.get<{ data: OwnershipSet[] }>(`/owner-funds/ownership?entity_id=${entityId}`), enabled: !!entityId })
  const roles = useQuery({ queryKey: ['owner-funds', 'accounts', entityId], queryFn: () => api.get<{ data: { role: string; account_id: string }[] }>(`/owner-funds/accounts?entity_id=${entityId}`), enabled: !!entityId })
  const chart = useQuery({ queryKey: ['gl', 'accounts', entityId], queryFn: () => api.get<{ data: GlAccount[] }>(`/gl/entities/${entityId}/accounts`), enabled: !!entityId })
  const refresh = () => void qc.invalidateQueries({ queryKey: ['owner-funds'] })
  const fail = (e: Error) => { toast.error(e.message) }

  const addMember = useMutation({ mutationFn: () => api.post('/owner-funds/members', { name }), onSuccess: () => { setName(''); refresh() }, onError: fail })
  const saveRole = useMutation({ mutationFn: (r: { role: string; account_id: string }) => api.put('/owner-funds/accounts', { entity_id: entityId, roles: { [r.role]: r.account_id } }), onSuccess: () => { toast.success('Saved'); refresh() }, onError: (e: Error) => { fail(e); refresh() } })
  const filled = (members.data?.data ?? []).filter((m) => (pct[m.id] ?? '').trim() !== '')
  const total = percentTotal(filled.map((m) => pct[m.id]))
  const saveSet = useMutation({
    mutationFn: () => api.post('/owner-funds/ownership', { entity_id: entityId, effective_from: from, shares: filled.map((m) => ({ member_id: m.id, percent: pct[m.id].trim() })) }),
    onSuccess: () => { toast.success('Percentages saved'); setPct({}); refresh() }, onError: fail,
  })
  const remove = useMutation({ mutationFn: (id: string) => api.del(`/owner-funds/ownership/${id}`), onSuccess: () => { toast.success('Removed'); refresh() }, onError: fail })
  const roleMap = new Map((roles.data?.data ?? []).map((r) => [r.role, r.account_id]))

  return (
    <div className="space-y-6">
      <Card className="space-y-3 p-4 sm:p-6">
        <h2 className="text-base font-semibold text-foreground">Members</h2>
        <p className="text-sm text-muted-foreground">{members.data?.data.length ? members.data.data.map((m) => m.name).join(', ') : 'Add each owner once. The same member can own part of several companies.'}</p>
        <form className="flex flex-wrap gap-2" onSubmit={(e) => { e.preventDefault(); if (name.trim() && !addMember.isPending) addMember.mutate() }}>
          <div className="min-w-0 flex-1 basis-48"><TextInput aria-label="New member name" placeholder="Name" maxLength={200} value={name} onChange={(e) => setName(e.target.value)} /></div>
          <Button type="submit" variant="ghost" className="border border-border" disabled={!name.trim() || addMember.isPending}>Add member</Button>
        </form>
      </Card>
      <Card className="p-4 sm:p-6">
        <Field label="Company" htmlFor="own-setup">
          <Select id="own-setup" value={entityId} onChange={(e) => { setEntityId(e.target.value); setPct({}) }}>
            <option value="">Choose a company</option>
            {entities.map((e) => <option key={e.id} value={e.id}>{e.name}</option>)}
          </Select>
        </Field>
        {entityId && (
          <div className="grid gap-x-4 sm:grid-cols-2">
            {ROLE_LABELS.map((r) => (
              <Field key={r.role} label={r.label} htmlFor={`role-${r.role}`}>
                <Select id={`role-${r.role}`} value={roleMap.get(r.role) ?? ''} disabled={saveRole.isPending} onChange={(e) => { if (e.target.value) saveRole.mutate({ role: r.role, account_id: e.target.value }) }}>
                  <option value="" disabled>Choose an account</option>
                  {accountChoices(chart.data?.data ?? [], [r.type]).map((a) => <option key={a.id} value={a.id}>{accountName(a)}</option>)}
                </Select>
              </Field>
            ))}
          </div>
        )}
      </Card>
      {entityId && (
        <Card className="space-y-4 p-4 sm:p-6">
          <h2 className="text-base font-semibold text-foreground">Ownership percentages</h2>
          {sets.data?.data.map((s) => (
            <div key={s.id} className="flex items-start justify-between gap-3 rounded-md border border-border p-3 text-sm">
              <div>
                <p className="font-medium text-foreground">From {formatDate(s.effective_from)}</p>
                <p className="text-muted-foreground">{s.owner_ownership_shares.map((x) => `${x.owner_members?.name ?? ''} ${percentText(Number(x.share_units))}%`).join(', ')}</p>
              </div>
              <Button variant="ghost" disabled={remove.isPending} onClick={() => remove.mutate(s.id)}>Remove</Button>
            </div>
          ))}
          {sets.data?.data.length === 0 && <p className="text-sm text-muted-foreground">No percentages yet.</p>}
          {!!members.data?.data.length && (
            <form onSubmit={(e) => { e.preventDefault(); if (!saveSet.isPending) saveSet.mutate() }}>
              <Field label="New percentages start on" htmlFor="own-from"><DateInput id="own-from" value={from} onChange={(e) => setFrom(e.target.value)} /></Field>
              <ul className="mb-3 space-y-2">
                {members.data.data.map((m) => (
                  <li key={m.id} className="flex items-center justify-between gap-3 text-sm">
                    <label htmlFor={`pct-${m.id}`} className="min-w-0 text-foreground">{m.name}</label>
                    <div className="flex w-36 shrink-0 items-center gap-1"><TextInput id={`pct-${m.id}`} inputMode="decimal" className="text-right font-mono" placeholder="0" value={pct[m.id] ?? ''} onChange={(e) => setPct({ ...pct, [m.id]: e.target.value })} />%</div>
                  </li>
                ))}
              </ul>
              <div className="flex flex-wrap items-center justify-between gap-3">
                <p className={total === 100_000_000 ? 'text-sm text-status-active' : 'text-sm text-muted-foreground'} aria-live="polite">{total === null ? 'Check the percentages (up to six decimals).' : `Total ${percentText(total)}% of 100%`}</p>
                <Button type="submit" disabled={total !== 100_000_000 || !from || saveSet.isPending}>Save percentages</Button>
              </div>
            </form>
          )}
        </Card>
      )}
    </div>
  )
}
