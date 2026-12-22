import { useQuery } from '@tanstack/react-query'
import { Link } from 'react-router'
import { api } from '../../lib/api'
import { QueryState } from '../../components/QueryState'
import { periodLabel } from '../today/today-queue'
import { PageHeader } from '../../components/PageHeader'
import { Badge, StatusBadge } from '../../components/ui/Badge'
import { DataTable } from '../../components/data-table/DataTable'
import { dataTableColumnHelper } from '../../components/data-table/columns'
import { csvFilename } from '../../components/data-table/csv'
import { cn } from '@/lib/utils'
import { formatCurrency, formatDate } from '../../lib/format'
import type { BillingGapReport, Charge } from '../../types'

const CHARGE_LABELS: Record<string, string> = {
  rent: 'Rent',
  cam_estimate: 'CAM Estimate',
  cam_true_up: 'CAM True-Up',
  late_fee: 'Late Fee',
  security_deposit: 'Security Deposit',
  utility_water: 'Water',
  utility_gas: 'Gas',
  utility_electric: 'Electric',
  utility_other: 'Utility (Other)',
  percentage_rent: 'Percentage Rent',
  other: 'Other',
}

const h = dataTableColumnHelper<Charge>()

// OI-278 / migration 0016: voided rows stay in the list as the audit trail but are
// visibly retired — struck-through amount + "Voided" badge carrying the reason.
// Sortable ids match the server allowlist: charge_date, amount, type.
const columns = [
  h.accessor('charge_date', {
    header: 'Charge Date',
    enableSorting: true,
    cell: ({ row: { original: ch } }) => (
      <span className={cn(ch.voided_at && 'text-muted-foreground')}>{formatDate(ch.charge_date)}</span>
    ),
  }),
  h.accessor('due_date', {
    header: 'Due Date',
    cell: ({ row: { original: ch } }) => <span className="text-muted-foreground">{formatDate(ch.due_date)}</span>,
  }),
  h.accessor('type', {
    header: 'Type',
    enableSorting: true,
    meta: {
      csv: (ch: Charge) => {
        const label = CHARGE_LABELS[ch.type] ?? ch.type
        return ch.voided_at ? `${label} (VOIDED)` : label
      },
    },
    cell: ({ row: { original: ch } }) => (
      <span className={cn(ch.voided_at && 'text-muted-foreground')}>
        {CHARGE_LABELS[ch.type] ?? ch.type}
        {ch.voided_at && (
          <span className="ml-2" title={`${ch.void_reason ?? ''} (${formatDate(ch.voided_at)})`}>
            <Badge tone="danger">Voided</Badge>
          </span>
        )}
      </span>
    ),
  }),
  h.accessor('amount', {
    header: 'Amount',
    enableSorting: true,
    meta: { numeric: true },
    cell: ({ row: { original: ch } }) => (
      <span className={cn('font-medium', ch.voided_at && 'text-muted-foreground line-through')}>
        {formatCurrency(ch.amount)}
      </span>
    ),
  }),
  h.display({
    id: 'period',
    header: 'Period',
    meta: { csv: (ch: Charge) => `${ch.period_start} – ${ch.period_end}`, csvHeader: 'Period' },
    cell: ({ row: { original: ch } }) => (
      <span className="text-xs text-muted-foreground">
        {formatDate(ch.period_start)} – {formatDate(ch.period_end)}
      </span>
    ),
  }),
  h.accessor('source', { header: 'Source', cell: ({ row }) => <StatusBadge status={row.original.source} /> }),
]

/** Charges the leases call for that were never posted. A failed check says so; it never reads as "all billed". */
export function BillingGaps() {
  const query = useQuery({ queryKey: ['billing-gaps'], queryFn: () => api.get<BillingGapReport>('/reports/billing-gaps') })
  const r = query.data
  const clean = !!r && r.gaps.length === 0 && r.periods_without_run.length === 0
  return (
    <section aria-label="Unbilled leases" className="mb-5">
      <QueryState query={query} skeleton={<p className="text-sm text-muted-foreground">Checking for unbilled leases…</p>}>
        {r && clean && (
          <p className="text-sm text-muted-foreground">
            Every lease is billed for {[...r.periods_checked].reverse().map(periodLabel).join(', ')}.
          </p>
        )}
        {r && !clean && (
          <div role="alert" className="rounded-md border border-status-danger/30 bg-status-danger/5 p-4">
            {r.periods_without_run.map((p) => (
              <p key={p} className="text-sm font-medium text-status-danger">No automatic charges were posted for {periodLabel(p)}.</p>
            ))}
            {r.gaps.length > 0 && (
              <>
                <p className="text-sm font-medium text-status-danger">
                  {r.gaps.length === 1 ? '1 lease month needs billing attention' : `${r.gaps.length} lease months need billing attention`}
                </p>
                <ul className="mt-2 divide-y divide-border">
                  {r.gaps.map((g) => (
                    <li key={`${g.lease_id}-${g.period}-${g.reason}`} className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 py-2 text-sm">
                      <span>
                        <Link to={`/leases/${g.lease_id}`} className="font-medium text-navy underline">{g.tenant_name}</Link>
                        <span className="text-muted-foreground"> · {[g.property_name, g.suite && `Suite ${g.suite}`, periodLabel(g.period), g.detail].filter(Boolean).join(' · ')}</span>
                      </span>
                      <span className="font-mono">{g.amount === null ? '—' : formatCurrency(g.amount)}</span>
                    </li>
                  ))}
                </ul>
                <p className="mt-2 text-xs text-muted-foreground">A missed month clears when billing is re-run for it, or when a charge of the same type and amount is posted for that month.</p>
              </>
            )}
          </div>
        )}
      </QueryState>
    </section>
  )
}

export function BillingDashboard() {
  return (
    <div>
      <PageHeader title="Billing" />
      <BillingGaps />
      <DataTable<Charge>
        columns={columns}
        queryKey={['charges', 'list']}
        fetchPage={(p) => api.list<Charge>('/charges', p)}
        searchable={false}
        csvFilename={csvFilename('billing')}
        initialSort={{ id: 'charge_date', desc: true }}
        emptyTitle="No charges yet"
      />
    </div>
  )
}
