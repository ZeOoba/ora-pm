import { useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { api } from '../../lib/api'
import { formatDate } from '../../lib/format'
import { Card } from '../../components/ui/Card'
import { Badge } from '../../components/ui/Badge'
import { QueryState } from '../../components/QueryState'
import { DateInput } from '../../components/form/inputs'
import { Field } from '../../components/form/Field'
import { DataTable } from '../../components/data-table/DataTable'
import { dataTableColumnHelper } from '../../components/data-table/columns'
import { money, today } from './bill-helpers'

type Buckets = { current: number; d1_30: number; d31_60: number; d61_90: number; over_90: number }
export type AgingCompany = {
  entity_id: string; entity_name: string; basis: 'accrual' | 'cash'; total_cents: number; ledger_cents: number | null; difference_cents: number | null
  tie: 'ties' | 'differs' | 'cash' | 'no_account'; buckets: Buckets
  vendors: { vendor_id: string; vendor_name: string; buckets: Buckets; total_cents: number }[]
  other_entries: { entry_id: string; entry_date: string; memo: string; source: string; cents: number }[]
}
type Row = { id: string; company: string; vendor: string; total_cents: number } & Buckets

const h = dataTableColumnHelper<Row>()
const dollars = (key: keyof Buckets | 'total_cents', header: string) => h.accessor(key, {
  header, enableSorting: true, meta: { numeric: true, csv: (r: Row) => (r[key] / 100).toFixed(2) }, cell: ({ row }) => money(row.original[key]),
})
const COLUMNS = [
  h.accessor('company', { header: 'Company', enableSorting: true }),
  h.accessor('vendor', { header: 'Vendor', enableSorting: true }),
  dollars('current', 'Not yet due'), dollars('d1_30', '1 to 30 days late'), dollars('d31_60', '31 to 60'), dollars('d61_90', '61 to 90'), dollars('over_90', 'Over 90'), dollars('total_cents', 'Total'),
]
const TIE = {
  ties: { tone: 'active', text: 'Matches the ledger' }, differs: { tone: 'danger', text: 'Does not match the ledger' },
  cash: { tone: 'neutral', text: 'Cash basis: unpaid bills are not in the ledger' }, no_account: { tone: 'warning', text: 'No accounts payable account chosen' },
} as const

export function AgedPayables({ entityId, startDate }: { entityId: string; startDate?: string }) {
  const [asOf, setAsOf] = useState(startDate ?? today())
  const query = useQuery({
    queryKey: ['ap', 'aging', entityId, asOf],
    queryFn: () => api.get<{ data: AgingCompany[] }>(`/ap/aging?as_of=${asOf}${entityId ? `&entity_id=${entityId}` : ''}`),
    enabled: !!asOf,
  })
  // A company with no bills and no payable account has nothing to say.
  const companies = (query.data?.data ?? []).filter((c) => entityId || c.total_cents !== 0 || c.vendors.length || c.tie === 'differs' || c.tie === 'ties')
  const rows: Row[] = companies.flatMap((c) => c.vendors.map((v) => ({ id: `${c.entity_id}|${v.vendor_id}`, company: c.entity_name, vendor: v.vendor_name, total_cents: v.total_cents, ...v.buckets })))
  return (
    <div className="space-y-4">
      <div className="max-w-xs"><Field label="As of" htmlFor="aging-date"><DateInput id="aging-date" value={asOf} onChange={(e) => setAsOf(e.target.value)} /></Field></div>
      <QueryState query={query} isEmpty={() => !companies.length} empty={<p className="text-sm text-muted-foreground">No open bills on this date.</p>}>
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
          {companies.map((c) => (
            <Card key={c.entity_id} className="p-4">
              <p className="text-sm font-medium text-foreground">{c.entity_name}</p>
              <p className="my-1 font-mono text-lg text-foreground">{money(c.total_cents)}</p>
              <Badge tone={TIE[c.tie].tone}>{TIE[c.tie].text}</Badge>
              {c.tie === 'differs' && (
                <div className="mt-2 text-xs text-foreground">
                  <p>Accounts payable in the ledger is {money(c.ledger_cents ?? 0)}, a difference of {money(Math.abs(c.difference_cents ?? 0))}.</p>
                  {c.other_entries.length > 0 && (
                    <details className="mt-1">
                      <summary className="cursor-pointer">Entries with no bill behind them</summary>
                      <ul className="mt-1 space-y-1">{c.other_entries.map((e) => <li key={e.entry_id}>{formatDate(e.entry_date)} · {e.memo} · <span className="font-mono">{money(e.cents)}</span></li>)}</ul>
                    </details>
                  )}
                </div>
              )}
            </Card>
          ))}
        </div>
        <div className="mt-4">
          <DataTable<Row> mode="client" columns={COLUMNS} queryKey={['ap', 'aging-rows', entityId, asOf]} rows={rows} csvFilename={`aged-payables-${asOf}`} emptyTitle="No open bills" />
        </div>
      </QueryState>
    </div>
  )
}
