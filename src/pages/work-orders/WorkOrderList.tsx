import { useMemo, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { api } from '../../lib/api'
import { Badge } from '../../components/ui/Badge'
import { DataTable } from '../../components/data-table/DataTable'
import { dataTableColumnHelper } from '../../components/data-table/columns'
import { Select } from '../../components/form/inputs'
import type { WoStatus } from '../../../server/lib/work-orders'
import { CATEGORY_LABEL, STATUS_LABEL, STATUS_TONE, URGENCY_LABEL, URGENCY_TONE, dollars, moment } from './labels'
import { rowFlags, type WorkOrderRow } from './work-order-types'

const h = dataTableColumnHelper<WorkOrderRow>()
const COLUMNS = [
  h.accessor('number', { header: 'No.', enableSorting: true, meta: { numeric: true } }),
  h.accessor('title', { header: 'Work', enableSorting: true, cell: ({ row }) => (
    <span className="flex min-w-40 flex-col">
      <span className="font-medium text-foreground">{row.original.title}</span>
      <span className="text-xs text-muted-foreground">{CATEGORY_LABEL[row.original.category]}</span>
    </span>
  ) }),
  h.accessor((w) => [w.properties?.name, w.units?.suite].filter(Boolean).join(' · '), { id: 'place', header: 'Where', enableSorting: true }),
  h.accessor((w) => STATUS_LABEL[w.status], { id: 'status', header: 'Status', enableSorting: true, cell: ({ row }) => <Badge tone={STATUS_TONE[row.original.status]}>{STATUS_LABEL[row.original.status]}</Badge> }),
  h.accessor((w) => URGENCY_LABEL[w.urgency], { id: 'urgency', header: 'Urgency', enableSorting: true, cell: ({ row }) => <Badge tone={URGENCY_TONE[row.original.urgency]}>{URGENCY_LABEL[row.original.urgency]}</Badge> }),
  h.accessor((w) => rowFlags(w).map((f) => f.label).join(', '), { id: 'attention', header: 'Attention', enableSorting: true, cell: ({ row }) => (
    <span className="flex flex-wrap gap-1">{rowFlags(row.original).map((f) => <Badge key={f.label} tone={f.tone}>{f.label}</Badge>)}</span>
  ) }),
  h.accessor((w) => w.vendors?.name ?? w.assignee ?? '', { id: 'vendor', header: 'Given to', enableSorting: true }),
  h.accessor('complete_by', { header: 'Finish by', enableSorting: true, cell: ({ row }) => moment(row.original.complete_by) }),
  h.accessor((w) => w.cost_cents / 100, { id: 'cost', header: 'Cost', enableSorting: true, meta: { numeric: true }, cell: ({ row }) => (row.original.cost_cents ? dollars(row.original.cost_cents) : '') }),
]

export function WorkOrderList() {
  const [status, setStatus] = useState('open')
  const [attention, setAttention] = useState(false)
  const list = useQuery({ queryKey: ['work-orders', 'list', status], queryFn: () => api.get<{ data: WorkOrderRow[] }>(`/work-orders?status=${status}`) })
  const all = list.data?.data
  const flagged = useMemo(() => all?.filter((w) => rowFlags(w).length > 0), [all])
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-4">
        <Select aria-label="Show" value={status} onChange={(e) => setStatus(e.target.value)} className="max-w-48">
          <option value="open">All open</option>
          {(Object.keys(STATUS_LABEL) as WoStatus[]).map((s) => <option key={s} value={s}>{STATUS_LABEL[s]}</option>)}
          <option value="all">Everything</option>
        </Select>
        <label className="flex items-center gap-2 text-sm text-foreground">
          <input type="checkbox" checked={attention} onChange={(e) => setAttention(e.target.checked)} /> Needs attention ({flagged?.length ?? 0})
        </label>
      </div>
      <DataTable<WorkOrderRow> mode="client" columns={COLUMNS} queryKey={['work-orders', 'list', status, attention]} rows={attention ? flagged : all} error={list.error} onRetry={() => void list.refetch()}
        searchable searchPlaceholder="Search work orders" rowHref={(w) => `/work-orders?id=${w.id}`} csvFilename="ora-work-orders"
        clientSearchFn={(w, q) => [w.number, w.title, w.properties?.name, w.units?.suite, w.tenants?.name, w.vendors?.name].join(' ').toLowerCase().includes(q.toLowerCase())}
        emptyTitle="No work orders here" emptyMessage="Requests from tenants and planned maintenance show up in this list." />
    </div>
  )
}
