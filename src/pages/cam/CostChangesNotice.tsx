// Years already billed to tenants whose shared costs have changed since. Billing is never undone by itself.
import { useQuery } from '@tanstack/react-query'
import { api } from '../../lib/api'
import { formatCurrency } from '../../lib/format'
import { groupCostChanges, type CostChange } from './cost-changes'

export function CostChangesNotice() {
  const query = useQuery({ queryKey: ['cam', 'changed-since-billed'], queryFn: () => api.get<{ data: CostChange[] }>('/cam/changed-since-billed').then((r) => r.data) })
  if (query.isError) return <p role="alert" className="mb-6 text-sm text-status-danger">Could not check whether costs changed after tenants were billed. Reload the page.</p>
  const groups = groupCostChanges(query.data ?? [])
  if (!groups.length) return null
  return (
    <div role="alert" className="mb-6 rounded-lg border border-status-warning/30 bg-status-warning/5 p-4 text-sm text-foreground">
      <p className="mb-1 font-medium">Shared costs changed after tenants were billed</p>
      <p className="mb-2">What they were billed has not changed. Credit or charge each tenant their share of the difference by hand, if you have not already.</p>
      <ul className="list-disc space-y-1 pl-5">
        {groups.map((g) => <li key={g.key}>{g.property}, {g.year}: billed on {formatCurrency(g.billed)}, now {formatCurrency(g.now)} ({g.tenants.join(', ')})</li>)}
      </ul>
    </div>
  )
}
