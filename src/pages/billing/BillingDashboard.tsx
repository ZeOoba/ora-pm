import { useMemo, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Link } from 'react-router'
import { api } from '../../lib/api'
import { QueryState } from '../../components/QueryState'
import { periodLabel } from '../today/today-queue'
import { PageHeader } from '../../components/PageHeader'
import { Button } from '../../components/ui/Button'
import { DataTable } from '../../components/data-table/DataTable'
import { csvFilename } from '../../components/data-table/csv'
import { formatCurrency } from '../../lib/format'
import type { BillingGapReport, Charge } from '../../types'
import { chargeColumns } from './charge-columns'
import { canPick, VOID_MAX } from './void-helpers'
import { VoidCharges } from './VoidCharges'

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
  const [picked, setPicked] = useState<string[] | null>(null)
  const columns = useMemo(() => chargeColumns({ tenant: true, onVoid: (c) => setPicked([c.id]) }), [])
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
        bulkActions={(rows) => {
          const ids = rows.filter(canPick).map((c) => c.id)
          const leases = new Set(rows.map((c) => c.lease_id)).size
          return (
            <div className="flex flex-wrap items-center gap-3">
              <Button type="button" variant="danger" disabled={ids.length === 0 || ids.length > VOID_MAX || leases > 1} onClick={() => setPicked(ids)}>{ids.length === 0 ? 'Already voided' : `Void ${ids.length}`}</Button>
              {leases > 1 && <span className="text-xs text-status-warning">Choose one tenant&apos;s charges at a time.</span>}
            </div>
          )
        }}
      />
      {picked && <VoidCharges chargeIds={picked} onClose={() => setPicked(null)} />}
    </div>
  )
}
