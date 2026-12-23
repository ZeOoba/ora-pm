// Books › Bills: enter, approve and pay vendor bills, and see what is owed. The server and database decide every rule.
import { useState } from 'react'
import { useSearchParams } from 'react-router'
import { useQueryClient } from '@tanstack/react-query'
import { api } from '../../lib/api'
import { formatDate } from '../../lib/format'
import { PageHeader } from '../../components/PageHeader'
import { Button } from '../../components/ui/Button'
import { Badge } from '../../components/ui/Badge'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '../../components/ui/tabs'
import { Select } from '../../components/form/inputs'
import { DataTable } from '../../components/data-table/DataTable'
import { dataTableColumnHelper } from '../../components/data-table/columns'
import { AgedPayables } from './AgedPayables'
import { BillDetail } from './BillDetail'
import { BillForm } from './BillForm'
import { PayableAccountSetup } from './PayableAccountSetup'
import { RecordPayment, type PayStart } from './RecordPayment'
import { VoidDialog } from './VoidDialog'
import { billStatus, methodLabel, money, monthEnd, today, type BillDetailData, type BillRow, type PaymentRow } from './bill-helpers'
import { useCompanies } from './use-ap-data'

type Screen = { at: 'list' } | { at: 'form'; bill?: BillDetailData } | { at: 'bill'; id: string } | { at: 'pay'; start?: PayStart }
const VIEWS: [string, string][] = [['draft', 'Needs approval'], ['open', 'To pay'], ['paid', 'Paid'], ['void', 'Void'], ['all', 'All']]

const b = dataTableColumnHelper<BillRow>()
const billColumns = (openBill: (id: string) => void) => [
  b.accessor('vendor_name', { header: 'Vendor', cell: ({ row }) => <button type="button" className="text-left text-navy underline-offset-2 hover:underline" onClick={() => openBill(row.original.id)}>{row.original.vendor_name}</button> }),
  b.accessor('bill_number', { header: 'Number', cell: ({ row }) => `${row.original.kind === 'credit' ? 'Credit ' : ''}${row.original.bill_number}` }),
  b.accessor('entity_name', { header: 'Company' }),
  b.accessor('bill_date', { header: 'Date', cell: ({ row }) => formatDate(row.original.bill_date) }),
  b.accessor('due_date', { header: 'Due', cell: ({ row }) => (row.original.kind === 'credit' ? '' : formatDate(row.original.due_date)) }),
  b.accessor('total_cents', { header: 'Total', meta: { numeric: true, csv: (r: BillRow) => (r.total_cents / 100).toFixed(2) }, cell: ({ row }) => money(row.original.total_cents) }),
  b.accessor('open_cents', { header: 'Open', meta: { numeric: true, csv: (r: BillRow) => (r.open_cents / 100).toFixed(2) }, cell: ({ row }) => money(row.original.open_cents) }),
  b.accessor('status', { header: 'Status', cell: ({ row }) => { const s = billStatus(row.original, today()); return <Badge tone={s.tone}>{s.label}</Badge> } }),
]
const p = dataTableColumnHelper<PaymentRow>()
const paymentColumns = (onVoid: (id: string) => void) => [
  p.accessor('payment_date', { header: 'Date', cell: ({ row }) => formatDate(row.original.payment_date) }),
  p.accessor('vendor_name', { header: 'Vendor' }),
  p.accessor('entity_name', { header: 'Company' }),
  p.accessor('method', { header: 'How', cell: ({ row }) => `${methodLabel(row.original.method)} ${row.original.reference ?? ''}` }),
  p.accessor((r) => (r.payer_name ? `${r.account_name ?? ''} (${r.payer_name})` : r.account_name), { id: 'account_name', header: 'Paid from' }),
  p.accessor((r) => r.bills.map((x) => x.bill_number).join(', '), { id: 'bills', header: 'Bills' }),
  p.accessor('amount_cents', { header: 'Amount', meta: { numeric: true, csv: (r: PaymentRow) => (r.amount_cents / 100).toFixed(2) }, cell: ({ row }) => money(row.original.amount_cents) }),
  p.accessor('status', { header: 'Status', cell: ({ row }) => (row.original.status === 'void' ? <Badge tone="neutral">Void {formatDate(row.original.void_date)}</Badge> : <Button variant="ghost" className="px-2 py-1" onClick={() => onVoid(row.original.id)}>Void…</Button>) }),
]

export function BillsPage() {
  const qc = useQueryClient()
  const companies = useCompanies()
  // The month-end close links here with ?entity=<id>&month=YYYY-MM.
  const [params] = useSearchParams()
  const month = monthEnd(params.get('month'))
  const [entityId, setEntityId] = useState(params.get('entity') ?? '')
  const [tab, setTab] = useState('bills')
  const [view, setView] = useState(month ? 'draft' : 'open')
  const [screen, setScreen] = useState<Screen>({ at: 'list' })
  const [voidPayment, setVoidPayment] = useState<string | null>(null)
  const list = () => setScreen({ at: 'list' })

  return (
    <div>
      <PageHeader title="Bills" action={screen.at === 'list' ? (
        <div className="flex flex-wrap justify-end gap-2">
          <Button variant="ghost" onClick={() => setScreen({ at: 'pay' })}>Record a payment</Button>
          <Button onClick={() => setScreen({ at: 'form' })}>New bill</Button>
        </div>
      ) : undefined} />

      {screen.at === 'form' && <BillForm key={screen.bill?.id ?? 'new'} bill={screen.bill} entityId={entityId} onCancel={() => (screen.bill ? setScreen({ at: 'bill', id: screen.bill.id }) : list())}
        onSaved={(saved) => { qc.setQueryData(['ap', 'bill', saved.id], { data: saved }); setScreen({ at: 'bill', id: saved.id }) }} />}
      {screen.at === 'bill' && <BillDetail id={screen.id} onBack={list} onEdit={(bill) => setScreen({ at: 'form', bill })} onPay={(x) => setScreen({ at: 'pay', start: { entity_id: x.entity_id, vendor_id: x.vendor_id, bill_id: x.id } })} />}
      {screen.at === 'pay' && <RecordPayment start={screen.start ?? (entityId ? { entity_id: entityId, vendor_id: '' } : undefined)} onDone={list} onCancel={list} />}

      {screen.at === 'list' && (
        <>
          <div className="mb-4 max-w-md">
            <Select aria-label="Company" value={entityId} onChange={(e) => setEntityId(e.target.value)}>
              <option value="">All companies</option>
              {companies.data?.data.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
            </Select>
          </div>
          <PayableAccountSetup key={entityId} entityId={entityId} />
          <Tabs value={tab} onValueChange={setTab}>
            <TabsList><TabsTrigger value="bills">Bills</TabsTrigger><TabsTrigger value="payments">Payments</TabsTrigger><TabsTrigger value="aging">Aged payables</TabsTrigger></TabsList>
            <TabsContent value="bills">
              <div className="my-3 flex flex-wrap gap-2" role="group" aria-label="Show">
                {VIEWS.map(([k, label]) => <Button key={k} variant={view === k ? 'navy' : 'ghost'} className="px-3 py-1" aria-pressed={view === k} onClick={() => setView(k)}>{label}</Button>)}
              </div>
              <DataTable<BillRow> key={`${entityId}|${view}`} columns={billColumns((id) => setScreen({ at: 'bill', id }))} queryKey={['ap', 'bills', entityId, view]}
                fetchPage={(q) => api.list<BillRow>('/ap/bills', { ...q, entity_id: entityId, view })} searchPlaceholder="Vendor, number or note" csvFilename="bills"
                emptyTitle={view === 'draft' ? 'Nothing waiting for approval' : view === 'open' ? 'Nothing to pay' : 'No bills'} />
            </TabsContent>
            <TabsContent value="payments">
              <DataTable<PaymentRow> key={entityId} columns={paymentColumns(setVoidPayment)} queryKey={['ap', 'payments', entityId]} searchable={false}
                fetchPage={(q) => api.list<PaymentRow>('/ap/payments', { ...q, entity_id: entityId })} csvFilename="bill-payments" emptyTitle="No payments recorded" />
            </TabsContent>
            <TabsContent value="aging"><AgedPayables entityId={entityId} startDate={month ?? undefined} /></TabsContent>
          </Tabs>
        </>
      )}
      {voidPayment && <VoidDialog path={`/ap/payments/${voidPayment}/void`} title="Void this payment?" notes={['Every bill on this payment becomes unpaid again.']} onClose={() => setVoidPayment(null)} />}
    </div>
  )
}
