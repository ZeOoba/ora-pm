import { useQuery } from '@tanstack/react-query'
import { api } from '../../lib/api'
import { Card } from '../../components/ui/Card'
import { DataTable } from '../../components/data-table/DataTable'
import { dataTableColumnHelper } from '../../components/data-table/columns'
import { TONE_CLASSES } from '../../components/ui/badge-tone'
import { monthName, monthsOfYear, pickMonth, statusText, type EntityStatus } from './compare-helpers'

const h = dataTableColumnHelper<EntityStatus>()

export function AllCompanies({ month, onMonth, onOpen }: { month: string; onMonth: (m: string) => void; onOpen: (entity: string, month: string) => void }) {
  const year = month.slice(0, 4)
  const last = pickMonth(null)
  const months = monthsOfYear(year, last)
  const q = useQuery({
    queryKey: ['compare', 'status', year], enabled: months.length > 0,
    queryFn: () => api.get<{ data: EntityStatus[] }>(`/compare/status?from=${months[0]}-01&to=${months[months.length - 1]}-01`),
  })
  const years = Array.from({ length: Number(last.slice(0, 4)) - 2020 }, (_, i) => String(2021 + i))
  const columns = [
    h.accessor('name', { header: 'Company', enableSorting: true }),
    ...months.map((m) => h.display({
      id: m, header: monthName(m).slice(0, 3),
      cell: ({ row }) => {
        const v = row.original.months.find((x) => x.month.startsWith(m))?.unexplained_cents ?? null
        return <button type="button" className={`whitespace-nowrap rounded px-2 py-0.5 text-xs font-medium ${TONE_CLASSES[v === null ? 'neutral' : v === 0 ? 'active' : 'warning']}`}
          aria-label={`${row.original.name}, ${monthName(m)}: ${statusText(v)}`} onClick={() => onOpen(row.original.id, m)}>{statusText(v)}</button>
      },
    })),
  ]
  return (
    <Card className="space-y-4 p-6">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <p className="text-sm text-muted-foreground">Where each month stands. Choose a month to see how much each account is off.</p>
        <div>
          <label className="block text-sm font-medium text-foreground" htmlFor="cmp-year">Year</label>
          <select id="cmp-year" value={year} onChange={(e) => onMonth(`${e.target.value}-01`)} className="rounded-md border border-border px-3 py-2 text-sm">{years.map((y) => <option key={y}>{y}</option>)}</select>
        </div>
      </div>
      <DataTable<EntityStatus> mode="client" columns={columns} queryKey={['compare', 'status', year]} rows={q.data?.data} error={q.error} onRetry={() => void q.refetch()} emptyTitle="No companies yet" />
    </Card>
  )
}
