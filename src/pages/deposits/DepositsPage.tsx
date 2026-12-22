// Books › Security deposits: what each company holds for each tenant, tied to the ledger to the cent, and a
// record of everything that happened to it. The server and database decide every balance.
import { useMemo, useState } from 'react'
import { useSearchParams } from 'react-router'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'
import { api } from '../../lib/api'
import { formatDate } from '../../lib/format'
import { PageHeader } from '../../components/PageHeader'
import { ConfirmDialog } from '../../components/ConfirmDialog'
import { Card } from '../../components/ui/Card'
import { Button } from '../../components/ui/Button'
import { Badge } from '../../components/ui/Badge'
import { KpiStat } from '../../components/ui/KpiStat'
import { DateInput, Select, TextInput } from '../../components/form/inputs'
import { DataTable } from '../../components/data-table/DataTable'
import { dataTableColumnHelper } from '../../components/data-table/columns'
import { centralToday, signedDollars } from '../books/ar-posting-helpers'
import type { GlAccount } from '../books/ChartOfAccounts'
import { accountChoices, accountName, linkTarget, statusView, tieMessage, type DepositStatus } from './deposit-helpers'
import { LeaseDeposit } from './LeaseDeposit'
import { OpeningList, type LeaseInfo } from './OpeningList'
import { RecordDeposit } from './RecordDeposit'

type Tie = { account_id: string | null; register_cents: number; ledger_cents: number; difference_cents: number }
type CompanyRow = Tie & { id: string; name: string; accounting_basis: 'accrual' | 'cash' }
type Row = LeaseInfo & { held_cents: number; uncollected_cents: number; available_cents: number; difference_cents: number; status: DepositStatus }
type CompanyData = Tie & {
  company: { id: string; name: string; ledger_start_date: string | null }
  rows: Row[]
  leases: LeaseInfo[]
  opening: { ledger_cents: number | null; listed: boolean }
  possible_double_counts: { id: string; lease_id: string; event_date: string; cents: number }[]
}

const money = (cents: number) => <span className="font-mono">{signedDollars(cents)}</span>
const ch = dataTableColumnHelper<CompanyRow>()
const h = dataTableColumnHelper<Row>()

export function DepositsPage() {
  const qc = useQueryClient()
  const [params] = useSearchParams()
  const [link] = useState(() => linkTarget(params, centralToday()))
  const [entityId, setEntityId] = useState(link.entityId)
  const [asOf, setAsOf] = useState(link.asOf)
  const [onlyDiff, setOnlyDiff] = useState(false)
  const [recordFor, setRecordFor] = useState<string | null>(null)
  const [openLease, setOpenLease] = useState<string | null>(null)
  const [voidList, setVoidList] = useState(false)
  const [separate, setSeparate] = useState<Record<string, string>>({})
  const date = asOf || centralToday()

  const summary = useQuery({ queryKey: ['deposits', 'summary', date], queryFn: () => api.get<{ data: { companies: CompanyRow[] } }>(`/deposits/summary?as_of=${date}`) })
  const detail = useQuery({ queryKey: ['deposits', 'company', entityId, date], queryFn: () => api.get<{ data: CompanyData }>(`/deposits?entity_id=${entityId}&as_of=${date}`), enabled: !!entityId })
  const chart = useQuery({ queryKey: ['gl', 'accounts', entityId], queryFn: () => api.get<{ data: GlAccount[] }>(`/gl/entities/${entityId}/accounts`), enabled: !!entityId })
  const refresh = () => void qc.invalidateQueries({ queryKey: ['deposits'] })

  const setAccount = useMutation({
    mutationFn: (account_id: string) => api.put('/deposits/account', { entity_id: entityId, account_id }),
    onSuccess: () => { toast.success('Deposits account saved'); refresh() },
    onError: (e: Error) => toast.error(e.message),
  })
  const voidOpening = useMutation({
    mutationFn: () => api.post('/deposits/opening/void', { entity_id: entityId, reason: 'Entered again' }),
    onSuccess: () => { toast.success('Opening list voided. Enter the corrected list below'); setVoidList(false); refresh() },
    onError: (e: Error) => { setVoidList(false); toast.error(e.message) },
  })
  const confirm = useMutation({
    mutationFn: ({ id, reason }: { id: string; reason: string }) => api.post(`/deposits/events/${id}/confirm-separate`, { reason }),
    onSuccess: () => { toast.success('Saved'); refresh() },
    onError: (e: Error) => toast.error(e.message),
  })

  const d = detail.data?.data
  const accounts = chart.data?.data ?? []
  const available = useMemo(() => new Map((d?.rows ?? []).map((r) => [r.lease_id, r.available_cents])), [d])
  const rows = useMemo(() => (d ? d.rows.filter((r) => !onlyDiff || r.difference_cents !== 0) : undefined), [d, onlyDiff])
  const names = new Map((d?.leases ?? []).map((l) => [l.lease_id, l]))

  const companyColumns = [
    ch.accessor('name', { header: 'Company', enableSorting: true, cell: ({ row }) => <button type="button" className="text-left text-navy underline" onClick={() => setEntityId(row.original.id)}>{row.original.name}</button> }),
    ch.accessor('register_cents', { header: 'Held for tenants', enableSorting: true, meta: { numeric: true }, cell: ({ row }) => money(row.original.register_cents) }),
    ch.accessor('ledger_cents', { header: 'In the ledger', enableSorting: true, meta: { numeric: true }, cell: ({ row }) => money(row.original.ledger_cents) }),
    ch.accessor('difference_cents', { header: 'Difference', enableSorting: true, meta: { numeric: true }, cell: ({ row }) => (row.original.account_id === null ? <Badge tone="neutral">No account chosen</Badge> : row.original.difference_cents === 0 ? <Badge tone="active">Ties</Badge> : <Badge tone="danger">{signedDollars(row.original.difference_cents)}</Badge>) }),
  ]
  const columns = [
    h.accessor('tenant', { header: 'Tenant', enableSorting: true, cell: ({ row }) => (
      <button type="button" className="text-left text-navy underline" onClick={() => setOpenLease(row.original.lease_id)}>
        {row.original.tenant}<span className="block text-xs text-muted-foreground no-underline">{row.original.property}, suite {row.original.suite}</span>
      </button>) }),
    h.accessor('held_cents', { header: 'Held', enableSorting: true, meta: { numeric: true }, cell: ({ row }) => money(row.original.held_cents) }),
    h.accessor('uncollected_cents', { header: 'Billed, not paid', enableSorting: true, meta: { numeric: true }, cell: ({ row }) => money(row.original.uncollected_cents) }),
    h.accessor('stated_cents', { header: 'Lease states', enableSorting: true, meta: { numeric: true }, cell: ({ row }) => money(row.original.stated_cents) }),
    h.accessor('difference_cents', { header: 'Difference', enableSorting: true, meta: { numeric: true }, cell: ({ row }) => money(row.original.difference_cents) }),
    h.accessor('status', { header: 'Check', enableSorting: true, cell: ({ row }) => { const s = statusView(row.original.status); return <Badge tone={s.tone}>{s.label}</Badge> } }),
  ]

  return (
    <div className="space-y-6">
      <PageHeader title="Security deposits" subtitle="What each company holds for its tenants, matched to the ledger" />
      <Card className="grid gap-4 p-4 sm:grid-cols-[1fr_12rem_auto] sm:items-end sm:p-6">
        <div>
          <label className="mb-1 block text-sm font-medium text-navy" htmlFor="dep-entity">Company</label>
          <Select id="dep-entity" value={entityId} onChange={(e) => { setEntityId(e.target.value); setOnlyDiff(false) }}>
            <option value="">All companies</option>
            {summary.data?.data.companies.map((e) => <option key={e.id} value={e.id}>{e.name}</option>)}
          </Select>
        </div>
        <div>
          <label className="mb-1 block text-sm font-medium text-navy" htmlFor="dep-asof">As of</label>
          <DateInput id="dep-asof" value={asOf} onChange={(e) => setAsOf(e.target.value)} />
        </div>
        <Button disabled={!d || d.account_id === null} onClick={() => setRecordFor('')}>Record a deposit</Button>
      </Card>

      {!entityId && (
        <DataTable<CompanyRow> mode="client" columns={companyColumns} queryKey={['deposits', 'summary']} rows={summary.data?.data.companies} error={summary.error} onRetry={() => void summary.refetch()}
          csvFilename={`security-deposits-by-company-${date}`} emptyTitle="No companies yet" emptyMessage="Add companies under Books, Chart of accounts." />
      )}

      {entityId && detail.isError && <p role="alert" className="text-sm text-status-danger">{detail.error.message}</p>}
      {d && d.account_id === null && (
        <Card className="space-y-3 p-4 sm:p-6">
          <h2 className="text-base font-semibold text-foreground">Choose the deposits account</h2>
          <p className="text-sm text-muted-foreground">Pick the liability account that holds tenants' security deposits for {d.company.name}.</p>
          <Select aria-label="Deposits account" value="" disabled={setAccount.isPending} onChange={(e) => { if (e.target.value) setAccount.mutate(e.target.value) }}>
            <option value="">Choose an account</option>
            {accountChoices(accounts, ['liability']).map((a) => <option key={a.id} value={a.id}>{accountName(a)}</option>)}
          </Select>
        </Card>
      )}
      {d && d.account_id !== null && (
        <>
          <div className="grid gap-4 sm:grid-cols-3">
            <KpiStat label="Held for tenants" value={signedDollars(d.register_cents)} />
            <KpiStat label="In the ledger account" value={signedDollars(d.ledger_cents)} />
            <KpiStat label="Difference" value={signedDollars(d.difference_cents)} warn={d.difference_cents !== 0} />
          </div>
          <p className={d.difference_cents === 0 ? 'text-sm text-status-active' : 'text-sm text-status-danger'}>{tieMessage(d, d.opening)}</p>

          {d.possible_double_counts.map((p) => (
            <Card key={p.id} className="space-y-3 border-status-warning/40 p-4">
              <p className="text-sm text-foreground">
                {names.get(p.lease_id)?.tenant ?? 'A tenant'} has a deposit of {signedDollars(p.cents)} recorded as received on {formatDate(p.event_date)}, and a deposit was also billed.
                If it is the same money, open the tenant and void this record, or void the charge. If they are two deposits, say why.
              </p>
              <div className="flex flex-wrap gap-2">
                <div className="min-w-0 flex-1 basis-48"><TextInput aria-label="Why the two deposits are separate" placeholder="For example: second month required at renewal" value={separate[p.id] ?? ''} onChange={(e) => setSeparate({ ...separate, [p.id]: e.target.value })} /></div>
                <Button variant="ghost" className="border border-border" disabled={!separate[p.id]?.trim() || confirm.isPending} onClick={() => confirm.mutate({ id: p.id, reason: separate[p.id] })}>They are separate</Button>
              </div>
            </Card>
          ))}

          {!d.opening.listed && (d.opening.ledger_cents ?? 0) > 0 && d.difference_cents !== 0 && (
            <OpeningList key={entityId} entityId={entityId} leases={d.leases} openingCents={d.opening.ledger_cents ?? 0} onDone={refresh} />
          )}

          <div className="flex flex-wrap items-center justify-between gap-2">
            <label className="flex cursor-pointer items-center gap-2 text-sm text-navy">
              <input type="checkbox" className="size-4 accent-navy" checked={onlyDiff} onChange={(e) => setOnlyDiff(e.target.checked)} />
              Only show differences from the lease
            </label>
            {d.opening.listed && <Button variant="ghost" onClick={() => setVoidList(true)}>Correct the opening list…</Button>}
          </div>
          <DataTable<Row> mode="client" columns={columns} queryKey={['deposits', 'rows', entityId]} rows={rows} getRowId={(r) => r.lease_id}
            clientSearchFn={(r, q) => `${r.tenant} ${r.property} ${r.suite}`.toLowerCase().includes(q.toLowerCase())}
            csvFilename={`security-deposits-${date}`} emptyTitle={onlyDiff ? 'No differences' : 'No deposits'} emptyMessage={onlyDiff ? 'Every deposit matches its lease.' : 'No lease of this company states or holds a deposit.'} />
        </>
      )}

      {recordFor !== null && d && (
        <RecordDeposit leases={d.leases} available={available} accounts={accounts.filter((a) => a.id !== d.account_id)} initialLease={recordFor} onClose={() => setRecordFor(null)} onDone={() => { setRecordFor(null); refresh() }} />
      )}
      {openLease && <LeaseDeposit leaseId={openLease} onClose={() => setOpenLease(null)} onChanged={refresh} />}
      <ConfirmDialog open={voidList} onOpenChange={setVoidList} title="Void the opening list?" destructive confirmLabel="Void the list" pending={voidOpening.isPending}
        description="The whole list is voided so you can enter it again. It cannot be voided if part of a deposit on it was already refunded or used." onConfirm={() => voidOpening.mutate()} />
    </div>
  )
}
