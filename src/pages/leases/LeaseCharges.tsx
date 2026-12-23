import { useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { api } from '../../lib/api'
import { DataTable } from '../../components/data-table/DataTable'
import { csvFilename } from '../../components/data-table/csv'
import { SectionCard } from '../../components/EntityPage'
import { Button } from '../../components/ui/Button'
import { DateInput } from '../../components/form/inputs'
import { chargeColumns } from '../billing/charge-columns'
import { canPick, chargedAfter, VOID_MAX } from '../billing/void-helpers'
import { VoidCharges } from '../billing/VoidCharges'
import type { Charge } from '../../types'

/** Every charge on one lease. `after`: the day the tenant left, so that what was billed since can go at once. */
export function LeaseCharges({ leaseId, after }: { leaseId: string; after: string }) {
  const q = useQuery({ queryKey: ['charges', 'lease', leaseId], queryFn: () => api.listAll<Charge>('/charges', { lease_id: leaseId }) })
  const [day, setDay] = useState(after)
  const [picked, setPicked] = useState<string[] | null>(null)
  const late = chargedAfter(q.data ?? [], day)
  return (
    <SectionCard title="Charges">
      <div className="mb-4 flex flex-wrap items-end gap-3 border-b border-border pb-4">
        <div>
          <label htmlFor="charges-after" className="mb-1 block text-sm font-medium text-navy">Tenant left on</label>
          <DateInput id="charges-after" value={day} onChange={(e) => setDay(e.target.value)} />
        </div>
        <Button type="button" variant="ghost" className="border border-border" disabled={late.length === 0 || late.length > VOID_MAX} onClick={() => setPicked(late.map((c) => c.id))}>
          {late.length === 0 ? 'Nothing billed after that day' : `Void ${late.length === 1 ? 'the charge' : `all ${late.length} charges`} dated after that day`}
        </Button>
        {late.length > VOID_MAX && <p className="text-xs text-status-warning">That is more than {VOID_MAX} charges. Choose a later day, then do the rest.</p>}
      </div>
      <DataTable<Charge>
        mode="client"
        columns={chargeColumns({ tenant: false, onVoid: (c) => setPicked([c.id]) })}
        queryKey={['charges', 'lease', leaseId]}
        rows={q.data}
        error={q.error}
        onRetry={() => { void q.refetch() }}
        searchable={false}
        csvFilename={csvFilename('lease-charges')}
        initialSort={{ id: 'charge_date', desc: true }}
        bulkActions={(rows) => {
          const ids = rows.filter(canPick).map((c) => c.id)
          return <Button type="button" variant="danger" disabled={ids.length === 0} onClick={() => setPicked(ids)}>{ids.length === 0 ? 'Already voided' : `Void ${ids.length}`}</Button>
        }}
        emptyTitle="No charges on this lease"
      />
      {picked && <VoidCharges chargeIds={picked} onClose={() => setPicked(null)} />}
    </SectionCard>
  )
}
