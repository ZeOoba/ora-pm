import { useQuery } from '@tanstack/react-query'
import { Link } from 'react-router'
import { api } from '../../lib/api'
import { PageHeader } from '../../components/PageHeader'
import { StatusBadge } from '../../components/StatusBadge'
import { QueryState } from '../../components/QueryState'
import { formatDate } from '../../lib/format'
import type { CriticalDateRow } from '../../types'

const URGENCY_BG: Record<string, string> = {
  overdue: 'border-status-danger/30 bg-status-danger/10',
  urgent:  'border-orange-300 bg-orange-50',
  warning: 'border-yellow-300 bg-yellow-50',
  notice:  'border-border bg-white',
}

/** Dates about the property itself: there is no tenant or lease to open. */
const PROPERTY_DATES = new Set(['loan_maturity', 'policy_expiration', 'property_tax_due'])

export function CriticalDatesFeed() {
  const query = useQuery({
    queryKey: ['critical-dates'],
    queryFn: () => api.get<{ data: CriticalDateRow[] }>('/reports/critical-dates').then(r => r.data),
  })

  const data = query.data

  return (
    <div>
      <PageHeader title="Critical Dates" />
      <p className="mb-4 text-sm text-muted-foreground">
        Lease expirations, COIs, CPI adjustments and rent steps within 90 days; option and termination notices and loan maturities within 180 days.
        Policy and property tax dates come from each property’s own page.
        Notice and CPI dates come from leases approved through lease intake.
      </p>
      <QueryState query={query}>
      <div className="space-y-2">
        {data?.length === 0 && (
          <p className="text-muted-foreground text-center py-8">No critical dates coming up.</p>
        )}
        {data?.map(item => (
          <div
            key={`${item.date_type}-${item.reference_id}`}
            className={`flex items-center justify-between p-4 rounded-lg border ${URGENCY_BG[item.urgency] ?? URGENCY_BG.notice}`}
          >
            <div>
              <p className="font-medium text-foreground">
                {PROPERTY_DATES.has(item.date_type) ? item.tenant_name : item.date_type === 'insurance_expiry'
                  ? <Link to="/insurance" className="hover:underline">{item.tenant_name}</Link>
                  : <Link to={`/leases/${item.lease_id ?? item.reference_id}`} className="hover:underline">{item.tenant_name}</Link>}
              </p>
              <p className="text-sm text-muted-foreground">
                {item.property_name}{item.suite ? ` · ${item.suite}` : ''} · {item.date_type.replace(/_/g, ' ').replace(/^cpi/, 'CPI')}
              </p>
              {item.description && <p className="text-sm text-muted-foreground">{item.description}</p>}
            </div>
            <div className="text-right">
              <p className="text-sm font-medium text-foreground">{formatDate(item.critical_date)}</p>
              <p className="text-xs text-muted-foreground mt-0.5">
                {item.days_until < 0
                  ? `${Math.abs(item.days_until)} days overdue`
                  : item.days_until === 0
                  ? 'Today'
                  : `${item.days_until} days`}
              </p>
              <div className="mt-1"><StatusBadge status={item.urgency} /></div>
            </div>
          </div>
        ))}
      </div>
      </QueryState>
    </div>
  )
}
