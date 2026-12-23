// What each pair of companies owes each other, from each company's own books. Every pair must net to zero.
import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'
import { api } from '../../lib/api'
import { Badge } from '../../components/ui/Badge'
import { Button } from '../../components/ui/Button'
import { Card } from '../../components/ui/Card'
import { DateInput, Select, TextInput } from '../../components/form/inputs'
import { DataTable } from '../../components/data-table/DataTable'
import { dataTableColumnHelper } from '../../components/data-table/columns'
import { centralToday, signedDollars } from '../books/ar-posting-helpers'
import type { GlEntity } from '../books/ChartOfAccounts'
import { cleanAmount, toAmount } from '../deposits/deposit-helpers'
import { whoOwes } from './owner-helpers'

type Pair = { a: string; b: string; a_says_cents: number; b_says_cents: number; difference_cents: number }
type Company = { entity_id: string; has_accounts: boolean; due_from_ledger: number; due_from_detail: number; due_to_ledger: number; due_to_detail: number; ties: boolean }
type Opening = { entity_id: string; counterparty_id: string; due_from_cents: number; due_to_cents: number }
type Data = { pairs: Pair[]; companies: Company[]; openings: Opening[]; all_net_to_zero: boolean }
type PairRow = Pair & { nameA: string; nameB: string }
const h = dataTableColumnHelper<PairRow>()

function OpeningForm({ entityId, entities, current, onDone }: { entityId: string; entities: GlEntity[]; current: Opening[]; onDone: () => void }) {
  const [vals, setVals] = useState<Record<string, { from: string; to: string }>>(() => Object.fromEntries(current.map((o) => [o.counterparty_id, { from: Number(o.due_from_cents) ? toAmount(Number(o.due_from_cents)) : '', to: Number(o.due_to_cents) ? toAmount(Number(o.due_to_cents)) : '' }])))
  const others = entities.filter((e) => e.id !== entityId)
  const filled = others.filter((e) => vals[e.id]?.from.trim() || vals[e.id]?.to.trim())
  const bad = filled.some((e) => [vals[e.id].from, vals[e.id].to].some((v) => v.trim() && !cleanAmount(v)))
  const save = useMutation({
    mutationFn: () => api.post('/owner-funds/affiliates/opening', { entity_id: entityId, rows: filled.map((e) => ({ counterparty_id: e.id, due_from: cleanAmount(vals[e.id].from) ?? '0', due_to: cleanAmount(vals[e.id].to) ?? '0' })) }),
    onSuccess: () => { toast.success('Opening balances saved'); onDone() },
  })
  const field = (id: string, k: 'from' | 'to', label: string) => (
    <label className="text-xs text-muted-foreground">{label}
      <TextInput inputMode="decimal" className="text-right font-mono" placeholder="0.00" value={vals[id]?.[k] ?? ''} onChange={(e) => setVals({ ...vals, [id]: { from: vals[id]?.from ?? '', to: vals[id]?.to ?? '', [k]: e.target.value } })} />
    </label>
  )
  return (
    <form className="space-y-3" onSubmit={(e) => { e.preventDefault(); if (!bad && !save.isPending) save.mutate() }}>
      <ul className="divide-y divide-border">
        {others.map((e) => (
          <li key={e.id} className="grid gap-2 py-2 sm:grid-cols-[1fr_9rem_9rem] sm:items-end">
            <span className="text-sm text-foreground">{e.name}</span>
            {field(e.id, 'from', 'Owes this company')}
            {field(e.id, 'to', 'Is owed by it')}
          </li>
        ))}
      </ul>
      {bad && <p className="text-sm text-status-danger">Use dollars and cents, like 1,250.00.</p>}
      {save.isError && <p role="alert" className="text-sm text-status-danger">{save.error.message}</p>}
      <Button type="submit" disabled={bad || save.isPending}>Save opening balances</Button>
    </form>
  )
}

export function AffiliatesTab({ entities, initialEntity, initialAsOf }: { entities: GlEntity[]; initialEntity: string; initialAsOf: string }) {
  const qc = useQueryClient()
  const [asOf, setAsOf] = useState(initialAsOf)
  const [openFor, setOpenFor] = useState('')
  const date = asOf || centralToday()
  const q = useQuery({ queryKey: ['owner-funds', 'affiliates', date], queryFn: () => api.get<{ data: Data }>(`/owner-funds/affiliates?as_of=${date}`) })
  const name = new Map(entities.map((e) => [e.id, e.name]))
  const d = q.data?.data
  const [only, setOnly] = useState(initialEntity)
  const rows = d?.pairs.filter((p) => !only || p.a === only || p.b === only).map((p) => ({ ...p, nameA: name.get(p.a) ?? '', nameB: name.get(p.b) ?? '' }))
  const off = d?.companies.filter((c) => !c.ties && (!only || c.entity_id === only)) ?? []
  const columns = [
    h.accessor((r) => `${r.nameA} and ${r.nameB}`, { id: 'pair', header: 'Companies', enableSorting: true }),
    h.accessor((r) => whoOwes(r.a_says_cents || -r.b_says_cents, r.nameA, r.nameB), { id: 'who', header: 'Who owes', enableSorting: true }),
    h.accessor((r) => Math.abs(r.a_says_cents), { id: 'a', header: 'First company\'s books', enableSorting: true, meta: { numeric: true }, cell: ({ row }) => <span className="font-mono">{signedDollars(Math.abs(row.original.a_says_cents))}</span> }),
    h.accessor((r) => Math.abs(r.b_says_cents), { id: 'b', header: 'Second company\'s books', enableSorting: true, meta: { numeric: true }, cell: ({ row }) => <span className="font-mono">{signedDollars(Math.abs(row.original.b_says_cents))}</span> }),
    h.accessor('difference_cents', { header: 'Nets to', enableSorting: true, meta: { numeric: true }, cell: ({ row }) => (row.original.difference_cents === 0 ? <Badge tone="active">Zero</Badge> : <Badge tone="danger">{signedDollars(row.original.difference_cents)}</Badge>) }),
  ]
  return (
    <div className="space-y-6">
      <div className="grid gap-4 sm:max-w-xl sm:grid-cols-[1fr_12rem]">
        <div>
          <label className="mb-1 block text-sm font-medium text-navy" htmlFor="aff-entity">Company</label>
          <Select id="aff-entity" value={only} onChange={(e) => setOnly(e.target.value)}>
            <option value="">All companies</option>
            {entities.map((e) => <option key={e.id} value={e.id}>{e.name}</option>)}
          </Select>
        </div>
        <div>
          <label className="mb-1 block text-sm font-medium text-navy" htmlFor="aff-asof">As of</label>
          <DateInput id="aff-asof" value={asOf} onChange={(e) => setAsOf(e.target.value)} />
        </div>
      </div>
      {d && (d.all_net_to_zero
        ? <p className="text-sm text-status-active">Every pair of companies nets to zero.</p>
        : <p className="text-sm text-status-danger">Some balances do not agree. Fix the items marked below.</p>)}
      <DataTable<PairRow> mode="client" columns={columns} queryKey={['owner-funds', 'pairs']} rows={rows} error={q.error} onRetry={() => void q.refetch()} getRowId={(r) => `${r.a}-${r.b}`}
        csvFilename={`affiliate-balances-${date}`} emptyTitle="No balances between companies" emptyMessage="Record a transfer between companies, or enter opening balances below." />
      {off.map((c) => (
        <Card key={c.entity_id} className="border-status-danger/30 p-4 text-sm text-foreground">
          {name.get(c.entity_id)}: the ledger shows {signedDollars(c.due_from_ledger)} due from and {signedDollars(c.due_to_ledger)} due to affiliates, but the companies listed add up to {signedDollars(c.due_from_detail)} and {signedDollars(c.due_to_detail)}.
          Enter its opening balances below, or reverse a hand-made entry and record a transfer instead.
        </Card>
      ))}
      <Card className="space-y-3 p-4 sm:p-6">
        <h2 className="text-base font-semibold text-foreground">Opening balances between companies</h2>
        <p className="text-sm text-muted-foreground">Split a company's opening due from and due to balances by the company on the other side. The totals must equal its opening balance.</p>
        <Select aria-label="Company for opening balances" value={openFor} onChange={(e) => setOpenFor(e.target.value)}>
          <option value="">Choose a company</option>
          {entities.map((e) => <option key={e.id} value={e.id}>{e.name}</option>)}
        </Select>
        {openFor && d && <OpeningForm key={openFor} entityId={openFor} entities={entities} current={d.openings.filter((o) => o.entity_id === openFor)} onDone={() => { setOpenFor(''); void qc.invalidateQueries({ queryKey: ['owner-funds'] }) }} />}
      </Card>
    </div>
  )
}
