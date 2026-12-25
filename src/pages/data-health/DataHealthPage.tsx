import { useQuery } from '@tanstack/react-query'
import { Link } from 'react-router'
import { api } from '../../lib/api'
import { formatDate } from '../../lib/format'
import { PageHeader } from '../../components/PageHeader'
import { QueryState } from '../../components/QueryState'
import { Badge } from '../../components/ui/Badge'
import type { Tone } from '../../components/ui/badge-tone'
import { KpiStat } from '../../components/ui/KpiStat'
import { DataTable } from '../../components/data-table/DataTable'
import { dataTableColumnHelper } from '../../components/data-table/columns'
import { csvFilename } from '../../components/data-table/csv'
import type { HealthCheck, HealthFinding, HealthReport, HealthSeverity } from '../../../server/lib/data-health'
import { completeness, SEVERITY_LABEL, SEVERITY_RANK } from './data-health-view'

const TONE: Record<HealthSeverity, Tone> = { high: 'danger', medium: 'warning', low: 'neutral' }
const c = dataTableColumnHelper<HealthCheck>()
const f = dataTableColumnHelper<HealthFinding>()

const checkColumns = [
  c.accessor('label', { header: 'Check', enableSorting: true, cell: ({ row }) => (
    <div><p className="font-medium text-foreground">{row.original.label}</p><p className="min-w-56 max-w-lg whitespace-normal text-xs text-muted-foreground">{row.original.why}</p></div>
  ) }),
  c.accessor('area', { header: 'Area', enableSorting: true }),
  c.accessor((r) => SEVERITY_RANK[r.severity], { id: 'severity', header: 'Priority', enableSorting: true, meta: { csv: (r: HealthCheck) => SEVERITY_LABEL[r.severity] }, cell: ({ row }) => <Badge tone={TONE[row.original.severity]}>{SEVERITY_LABEL[row.original.severity]}</Badge> }),
  c.accessor('found', { header: 'To fix', enableSorting: true, meta: { numeric: true } }),
  c.accessor('examined', { header: 'Checked', enableSorting: true, meta: { numeric: true } }),
]

const findingColumns = (label: (key: string) => string) => [
  f.accessor((r) => SEVERITY_RANK[r.severity], { id: 'severity', header: 'Priority', enableSorting: true, meta: { csv: (r: HealthFinding) => SEVERITY_LABEL[r.severity] }, cell: ({ row }) => <Badge tone={TONE[row.original.severity]}>{SEVERITY_LABEL[row.original.severity]}</Badge> }),
  f.accessor('record', { header: 'Record', enableSorting: true, cell: ({ row }) => <Link to={row.original.href} className="font-medium text-navy underline-offset-2 hover:underline">{row.original.record}</Link> }),
  f.accessor('property', { header: 'Property', enableSorting: true }),
  f.accessor((r) => label(r.check), { id: 'check', header: 'Problem', enableSorting: true }),
  f.accessor('detail', { header: 'What to do', cell: ({ row }) => <span className="block min-w-64 max-w-lg whitespace-normal">{row.original.detail}</span> }),
]

export function DataHealthPage() {
  const query = useQuery({ queryKey: ['data-health'], queryFn: () => api.get<HealthReport>('/data-health'), staleTime: 0 })
  const report = query.data
  const labels = new Map(report?.checks.map((k) => [k.key, k.label]))
  const count = (s: HealthSeverity) => report?.findings.filter((x) => x.severity === s).length ?? 0
  const areas = [...new Set(report?.checks.map((k) => k.area))]
  const complete = report ? completeness(report.checks) : null

  return (
    <div>
      <PageHeader title="Data health" subtitle={report ? `As of ${formatDate(report.as_of)}. Nothing on this page changes a record.` : undefined} />
      <QueryState query={query}>
        {report && (
          <div className="flex flex-col gap-6">
            <div className="grid grid-cols-2 gap-4 lg:grid-cols-4">
              <KpiStat label="Checks passed" value={complete === null ? '—' : `${complete.toFixed(1)}%`} sub="Share with nothing to fix" />
              <KpiStat label="High priority" value={count('high')} sub="Blocks money, notices or cover" warn={count('high') > 0} />
              <KpiStat label="Medium priority" value={count('medium')} sub="Skews a figure or a later step" />
              <KpiStat label="Low priority" value={count('low')} sub="Missing reference details" />
            </div>
            <section>
              <h2 className="mb-3 font-display text-xl text-navy">What to fix</h2>
              <DataTable<HealthFinding>
                mode="client" columns={findingColumns((k) => labels.get(k) ?? k)} queryKey={['data-health', 'findings']} rows={report.findings}
                clientSearchFn={(r, q) => `${r.record} ${r.property} ${r.detail}`.toLowerCase().includes(q.toLowerCase())}
                searchPlaceholder="Search record or property…"
                filters={[
                  { id: 'severity', label: 'Priority', options: (['high', 'medium', 'low'] as const).map((s) => ({ value: s, label: SEVERITY_LABEL[s] })) },
                  { id: 'area', label: 'Area', options: areas.map((a) => ({ value: a, label: a })) },
                  { id: 'check', label: 'Problem', options: report.checks.filter((k) => k.found > 0).map((k) => ({ value: k.key, label: k.label })) },
                ]}
                clientFilterFn={(r, v) => (!v.severity || r.severity === v.severity) && (!v.area || r.area === v.area) && (!v.check || r.check === v.check)}
                csvFilename={csvFilename('data-health')} emptyTitle="Nothing to fix" emptyMessage="Every check passed." />
            </section>
            <section>
              <h2 className="mb-3 font-display text-xl text-navy">Every check</h2>
              <DataTable<HealthCheck> mode="client" columns={checkColumns} queryKey={['data-health', 'checks']} rows={report.checks} getRowId={(r) => r.key} initialPageSize={50} initialSort={{ id: 'found', desc: true }} />
            </section>
          </div>
        )}
      </QueryState>
    </div>
  )
}
