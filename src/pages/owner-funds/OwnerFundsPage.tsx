// Books › Owner funds: transfers between companies, contributions and distributions, recorded after the fact.
import { useState } from 'react'
import { useSearchParams } from 'react-router'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { api } from '../../lib/api'
import { formatDate } from '../../lib/format'
import { PageHeader } from '../../components/PageHeader'
import { Badge } from '../../components/ui/Badge'
import { Button } from '../../components/ui/Button'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '../../components/ui/tabs'
import { DataTable } from '../../components/data-table/DataTable'
import { dataTableColumnHelper } from '../../components/data-table/columns'
import { centralToday, signedDollars } from '../books/ar-posting-helpers'
import type { GlEntity } from '../books/ChartOfAccounts'
import { linkTarget } from '../deposits/deposit-helpers'
import { VoidDialog } from '../deposits/VoidDialog'
import { AffiliatesTab } from './AffiliatesTab'
import { CapitalTab } from './CapitalTab'
import { OwnershipTab } from './OwnershipTab'
import { RecordTransfer } from './RecordTransfer'
import { transferLabel, type TransferRow } from './owner-helpers'

const h = dataTableColumnHelper<TransferRow>()

export function OwnerFundsPage() {
  const qc = useQueryClient()
  const [params] = useSearchParams()
  const [link] = useState(() => linkTarget(params, centralToday()))
  const [recording, setRecording] = useState(false)
  const [voiding, setVoiding] = useState<TransferRow | null>(null)
  const entities = useQuery({ queryKey: ['gl', 'entities'], queryFn: () => api.get<{ data: GlEntity[] }>('/gl/entities') })
  const transfers = useQuery({ queryKey: ['owner-funds', 'transfers'], queryFn: () => api.get<{ data: TransferRow[] }>('/owner-funds/transfers') })
  const list = entities.data?.data ?? []
  const name = new Map(list.map((e) => [e.id, e.name]))
  const parties = (t: TransferRow) => [t.from_entity_id, t.to_entity_id].filter(Boolean).map((x) => name.get(x as string) ?? '').join(' to ')
  const done = () => { setRecording(false); setVoiding(null); void qc.invalidateQueries({ queryKey: ['owner-funds'] }) }

  const columns = [
    h.accessor('transfer_date', { header: 'Date', enableSorting: true, cell: ({ row }) => <span className="whitespace-nowrap">{formatDate(row.original.transfer_date)}</span> }),
    h.accessor((t) => transferLabel(t), { id: 'kind', header: 'What', enableSorting: true, cell: ({ row }) => (
      <div>{transferLabel(row.original)}{row.original.voided_on && <span className="ml-2"><Badge tone="neutral">Void {formatDate(row.original.voided_on)}</Badge></span>}
        {row.original.owner_transfer_splits.length > 0 && <p className="text-xs text-muted-foreground">{row.original.owner_transfer_splits.map((s) => `${s.owner_members?.name ?? ''} ${signedDollars(Number(s.cents))}`).join(', ')}{row.original.split_reason ? `. ${row.original.split_reason}` : ''}</p>}
      </div>) }),
    h.accessor(parties, { id: 'companies', header: 'Company', enableSorting: true }),
    h.accessor('cents', { header: 'Amount', enableSorting: true, meta: { numeric: true, csv: (t: TransferRow) => (Number(t.cents) / 100).toFixed(2) }, cell: ({ row }) => <span className="font-mono">{signedDollars(Number(row.original.cents))}</span> }),
    h.display({ id: 'void', header: '', cell: ({ row }) => (row.original.voided_on ? null : <Button variant="ghost" className="px-2 py-1" aria-label={`Void ${transferLabel(row.original)}`} onClick={() => setVoiding(row.original)}>Void…</Button>) }),
  ]

  return (
    <div className="space-y-6">
      <PageHeader title="Owner funds" subtitle="Money between companies and to or from the owners" action={<Button disabled={!list.length} onClick={() => setRecording(true)}>Record a transfer</Button>} />
      <Tabs defaultValue={link.entityId ? 'affiliates' : 'transfers'} className="gap-4">
        <div className="overflow-x-auto">
          <TabsList>
            <TabsTrigger value="transfers">Transfers</TabsTrigger>
            <TabsTrigger value="affiliates">Between companies</TabsTrigger>
            <TabsTrigger value="capital">By member</TabsTrigger>
            <TabsTrigger value="ownership">Ownership</TabsTrigger>
          </TabsList>
        </div>
        <TabsContent value="transfers">
          <DataTable<TransferRow> mode="client" columns={columns} queryKey={['owner-funds', 'transfers']} rows={transfers.data?.data} error={transfers.error} onRetry={() => void transfers.refetch()}
            clientSearchFn={(t, s) => `${transferLabel(t)} ${parties(t)} ${t.reference ?? ''} ${t.memo ?? ''}`.toLowerCase().includes(s.toLowerCase())} csvFilename="owner-transfers"
            emptyTitle="No transfers yet" emptyMessage="Set up each company under Ownership, then record a transfer." />
        </TabsContent>
        <TabsContent value="affiliates"><AffiliatesTab entities={list} initialEntity={link.entityId} initialAsOf={link.asOf} /></TabsContent>
        <TabsContent value="capital"><CapitalTab /></TabsContent>
        <TabsContent value="ownership"><OwnershipTab entities={list} initialEntity={link.entityId} /></TabsContent>
      </Tabs>
      {recording && <RecordTransfer entities={list} onClose={() => setRecording(false)} onDone={done} />}
      {voiding && <VoidDialog path={`/owner-funds/transfers/${voiding.id}/void`} title={`Void: ${transferLabel(voiding).toLowerCase()}`} from={voiding.transfer_date} onClose={() => setVoiding(null)} onDone={done} />}
    </div>
  )
}
