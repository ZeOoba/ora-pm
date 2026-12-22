// Contributions and distributions by member and year, for the CPA, checked against the equity accounts.
import { useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { api } from '../../lib/api'
import { Card } from '../../components/ui/Card'
import { Select } from '../../components/form/inputs'
import { DataTable } from '../../components/data-table/DataTable'
import { dataTableColumnHelper } from '../../components/data-table/columns'
import { centralToday, signedDollars } from '../books/ar-posting-helpers'

type Row = { entity_id: string; member_id: string; year: number; company: string; member: string; contributions_cents: number; distributions_cents: number; net_cents: number }
type Check = { entity_id: string; company: string; year: number; report_contributions_cents: number; report_distributions_cents: number; ledger_contributions_cents: number; ledger_distributions_cents: number; ties: boolean }
const h = dataTableColumnHelper<Row>()
const cents = (key: 'contributions_cents' | 'distributions_cents' | 'net_cents', header: string) =>
  h.accessor(key, { header, enableSorting: true, meta: { numeric: true, csv: (r: Row) => (r[key] / 100).toFixed(2) }, cell: ({ row }) => <span className="font-mono">{signedDollars(row.original[key])}</span> })
const COLUMNS = [
  h.accessor('member', { header: 'Member', enableSorting: true }), h.accessor('company', { header: 'Company', enableSorting: true }), h.accessor('year', { header: 'Year', enableSorting: true }),
  cents('contributions_cents', 'Contributions'), cents('distributions_cents', 'Distributions'), cents('net_cents', 'Net'),
]

export function CapitalTab() {
  const thisYear = Number(centralToday().slice(0, 4))
  const [year, setYear] = useState(thisYear)
  const q = useQuery({ queryKey: ['owner-funds', 'capital', year], queryFn: () => api.get<{ data: { rows: Row[]; checks: Check[]; ties: boolean } }>(`/owner-funds/capital?from_year=${year}&to_year=${year}`) })
  const d = q.data?.data
  return (
    <div className="space-y-6">
      <div className="max-w-48">
        <label className="mb-1 block text-sm font-medium text-navy" htmlFor="cap-year">Year</label>
        <Select id="cap-year" value={year} onChange={(e) => setYear(Number(e.target.value))}>{Array.from({ length: 6 }, (_, i) => thisYear - i).map((y) => <option key={y} value={y}>{y}</option>)}</Select>
      </div>
      {d?.checks.filter((c) => !c.ties).map((c) => (
        <Card key={c.entity_id} className="border-status-danger/30 p-4 text-sm text-foreground">
          {c.company}: the equity accounts show {signedDollars(c.ledger_contributions_cents)} contributed and {signedDollars(c.ledger_distributions_cents)} distributed in {c.year}, but the transfers recorded here add up to {signedDollars(c.report_contributions_cents)} and {signedDollars(c.report_distributions_cents)}.
          Reverse hand-made entries in those accounts and record them as transfers.
        </Card>
      ))}
      {d && d.ties && d.rows.length > 0 && <p className="text-sm text-status-active">The report equals the equity accounts of every company.</p>}
      <DataTable<Row> mode="client" columns={COLUMNS} queryKey={['owner-funds', 'capital-rows']} rows={d?.rows} error={q.error} onRetry={() => void q.refetch()} getRowId={(r) => `${r.entity_id}-${r.member_id}-${r.year}`}
        clientSearchFn={(r, s) => `${r.member} ${r.company}`.toLowerCase().includes(s.toLowerCase())} csvFilename={`capital-activity-${year}`} emptyTitle="No contributions or distributions" emptyMessage={`Nothing was recorded for ${year}.`} />
    </div>
  )
}
