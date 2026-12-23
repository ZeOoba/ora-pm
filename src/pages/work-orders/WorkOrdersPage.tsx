// Work orders: the open list, one work order, planned maintenance and the limits. Everything lives at
// /work-orders; the search params say which view (?id=, ?view=new|schedules|settings).
import { Link, useSearchParams } from 'react-router'
import { PageHeader } from '../../components/PageHeader'
import { buttonClasses } from '../../components/ui/button-variants'
import { cn } from '../../lib/utils'
import { WorkOrderList } from './WorkOrderList'
import { WorkOrderDetail } from './WorkOrderDetail'
import { NewWorkOrder } from './NewWorkOrder'
import { MaintenanceSchedules } from './MaintenanceSchedules'
import { WorkOrderSettings } from './WorkOrderSettings'

const VIEWS = [['', 'Work orders'], ['schedules', 'Planned maintenance'], ['settings', 'Limits and targets']] as const

export function WorkOrdersPage() {
  const [sp] = useSearchParams()
  const id = sp.get('id')
  const view = sp.get('view') ?? ''
  if (id) return <WorkOrderDetail key={id} id={id} />
  if (view === 'new') return <NewWorkOrder />
  return (
    <div>
      <PageHeader title="Work orders" action={<Link to="/work-orders?view=new" className={buttonClasses('navy')}>New work order</Link>} />
      <nav aria-label="Work order views" className="mb-6 flex gap-5 overflow-x-auto border-b border-border text-sm">
        {VIEWS.map(([v, label]) => (
          <Link key={v} to={v ? `/work-orders?view=${v}` : '/work-orders'} aria-current={view === v ? 'page' : undefined}
            className={cn('whitespace-nowrap border-b-2 pb-2', view === v ? 'border-navy font-semibold text-navy' : 'border-transparent text-muted-foreground hover:text-navy')}>
            {label}
          </Link>
        ))}
      </nav>
      {view === 'schedules' ? <MaintenanceSchedules /> : view === 'settings' ? <WorkOrderSettings /> : <WorkOrderList />}
    </div>
  )
}
