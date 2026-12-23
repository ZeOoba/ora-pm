import { Link } from 'react-router'
import { Button } from '../../components/ui/Button'
import { Badge, StatusBadge } from '../../components/ui/Badge'
import { dataTableColumnHelper, type DataTableColumnDef } from '../../components/data-table/columns'
import { cn } from '@/lib/utils'
import { formatCurrency, formatDate } from '../../lib/format'
import type { Charge } from '../../types'
import { canPick, centralDay, voidedBy } from './void-helpers'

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
export const chargeTypeLabel = (type: string) => CHARGE_LABELS[type] ?? type

const h = dataTableColumnHelper<Charge>()

/**
 * The charge table's columns, for Billing (every tenant) and for one lease.
 * OI-278 / migration 0016: voided rows stay in the list as the audit trail but are visibly retired: struck through,
 * with who voided them, when and why. Sortable ids match the server allowlist: charge_date, amount, type.
 */
export function chargeColumns({ tenant, onVoid }: { tenant: boolean; onVoid: (c: Charge) => void }): DataTableColumnDef<Charge>[] {
  return [
    h.accessor('charge_date', {
      header: 'Charge Date',
      enableSorting: true,
      cell: ({ row: { original: ch } }) => (
        <span className={cn('whitespace-nowrap', ch.voided_at && 'text-muted-foreground line-through')}>{formatDate(ch.charge_date)}</span>
      ),
    }),
    ...(tenant ? [h.display({
      id: 'tenant',
      header: 'Tenant',
      meta: { csv: (ch: Charge) => ch.leases?.tenants?.name ?? '', csvHeader: 'Tenant' },
      cell: ({ row: { original: ch } }) => <Link className="text-navy underline" to={`/leases/${ch.lease_id}?tab=charges`}>{ch.leases?.tenants?.name ?? 'No tenant'}</Link>,
    })] : []),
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
        <div className="min-w-32">
          <span className={cn(ch.voided_at && 'text-muted-foreground line-through')}>{CHARGE_LABELS[ch.type] ?? ch.type}</span>
          {ch.voided_at && (
            <>
              <span className="ml-2"><Badge tone="danger">Voided</Badge></span>
              <p className="mt-0.5 max-w-64 whitespace-normal break-words text-xs text-muted-foreground">
                {formatDate(centralDay(ch.voided_at))}{voidedBy(ch) ? ` by ${voidedBy(ch)}` : ''}: {ch.void_reason}
              </p>
            </>
          )}
        </div>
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
      id: 'void',
      header: '',
      cell: ({ row: { original: ch } }) => (canPick(ch)
        ? <Button type="button" variant="ghost" className="border border-border" aria-label={`Void ${chargeTypeLabel(ch.type)} of ${formatDate(ch.charge_date)}`} onClick={() => onVoid(ch)}>Void</Button>
        : null),
    }),
    h.accessor('due_date', {
      header: 'Due Date',
      cell: ({ row: { original: ch } }) => <span className="whitespace-nowrap text-muted-foreground">{formatDate(ch.due_date)}</span>,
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
}
