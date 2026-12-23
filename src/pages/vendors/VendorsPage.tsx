import { useState } from 'react'
import { formatDate } from '../../lib/format'
import { PageHeader } from '../../components/PageHeader'
import { Button } from '../../components/ui/Button'
import { Badge } from '../../components/ui/Badge'
import { DataTable } from '../../components/data-table/DataTable'
import { dataTableColumnHelper } from '../../components/data-table/columns'
import { today, type Vendor } from '../bills/bill-helpers'
import { useVendors } from '../bills/use-ap-data'
import { VendorForm } from './VendorForm'
import { w9Missing } from './vendor-helpers'

const h = dataTableColumnHelper<Vendor>()
const columns = (edit: (v: Vendor) => void) => [
  h.accessor('name', { header: 'Name', enableSorting: true, cell: ({ row }) => <button type="button" className="text-left text-navy underline-offset-2 hover:underline" onClick={() => edit(row.original)}>{row.original.name}</button> }),
  h.accessor('trade', { header: 'What they do', enableSorting: true }),
  h.accessor('phone', { header: 'Phone' }),
  h.accessor('email', { header: 'Email' }),
  h.accessor((v) => w9Missing(v).join(', '), {
    id: 'w9', header: 'Missing for 1099',
    cell: ({ row }) => { const m = w9Missing(row.original); return m.length ? <Badge tone="warning">{m.join(', ')}</Badge> : <Badge tone="active">Complete</Badge> },
  }),
  h.accessor('coi_expires_on', { header: 'Insurance expires', enableSorting: true, cell: ({ row }) => { const d = row.original.coi_expires_on; return d && d < today() ? <Badge tone="danger">Expired {formatDate(d)}</Badge> : formatDate(d) } }),
  h.accessor((v) => (v.is_active ? 'Active' : 'Inactive'), { id: 'active', header: 'Status' }),
]

export function VendorsPage() {
  const vendors = useVendors()
  const [editing, setEditing] = useState<Vendor | 'new' | null>(null)
  return (
    <div>
      <PageHeader title="Vendors" action={<Button onClick={() => setEditing('new')}>Add a vendor</Button>} />
      <DataTable<Vendor> mode="client" columns={columns(setEditing)} queryKey={['vendors', 'all']} rows={vendors.data?.data} error={vendors.error} onRetry={() => void vendors.refetch()}
        clientSearchFn={(v, q) => `${v.name} ${v.legal_name ?? ''} ${v.trade ?? ''}`.toLowerCase().includes(q.toLowerCase())}
        filters={[{ id: 'show', label: 'Show', options: [{ value: 'missing', label: 'Missing W-9 details' }, { value: 'inactive', label: 'Inactive' }] }]}
        clientFilterFn={(v, f) => (f.show === 'missing' ? v.is_active && w9Missing(v).length > 0 : f.show === 'inactive' ? !v.is_active : true)}
        csvFilename="vendors" emptyTitle="No vendors yet" />
      <VendorForm open={editing !== null} onOpenChange={(o) => { if (!o) setEditing(null) }} vendor={editing === 'new' || !editing ? undefined : editing} />
    </div>
  )
}
