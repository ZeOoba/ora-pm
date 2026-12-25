import { PageHeader } from '../../components/PageHeader'
import { HistoryTable } from './HistoryTable'

export function HistoryPage() {
  return (
    <div>
      <PageHeader title="Change history" subtitle="Every change to a property, unit, tenant, lease or team role. It cannot be edited or removed." />
      <HistoryTable />
    </div>
  )
}
