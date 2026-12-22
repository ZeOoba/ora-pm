// Books › 1099 data: what each company paid each vendor in a year, by form and box, for the CPA. Nothing is filed.
import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'
import { api } from '../../lib/api'
import { formatDate } from '../../lib/format'
import { PageHeader } from '../../components/PageHeader'
import { Button } from '../../components/ui/Button'
import { Card } from '../../components/ui/Card'
import { Badge } from '../../components/ui/Badge'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '../../components/ui/dialog'
import { QueryState } from '../../components/QueryState'
import { Select } from '../../components/form/inputs'
import { Field } from '../../components/form/Field'
import { DataTable } from '../../components/data-table/DataTable'
import { dataTableColumnHelper } from '../../components/data-table/columns'
import { downloadCsv } from '../../components/data-table/csv'
import { money, TAX_BOX_LABELS, today, type TaxBox, type Vendor } from '../bills/bill-helpers'
import { useCompanies, useVendors } from '../bills/use-ap-data'
import { VendorForm } from '../vendors/VendorForm'

type Row = {
  entity_id: string; entity_name: string; vendor_id: string; vendor_name: string; box: string; form: string; box_number: string; box_name: string
  amount_cents: number; threshold_cents: number | null; status: 'report' | 'below' | 'exempt' | 'not_reported' | 'choose_box'; missing: string[]; notes: string[]
}
export type Tax1099 = {
  year: number; thresholds: { nec: number; rent: number; attorney_gross: number; confirmed: boolean }; rows: Row[]
  card: { entity_id: string; entity_name: string; vendor_id: string; vendor_name: string; amount_cents: number }[]
  missing_w9: { vendor_id: string; vendor_name: string; missing: string[]; paid_cents: number; report: boolean }[]
  warnings: string[]
  affiliates: { basis: 'paid' | 'owed'; any: boolean }
}
type Line = { line_id: string; bill_number: string; bill_date: string; memo: string | null; account_name: string; tax_box: TaxBox | null; paid_cents: number }

const STATUS = {
  report: { tone: 'info', text: 'Needs a 1099' }, choose_box: { tone: 'warning', text: 'Choose a box' }, below: { tone: 'neutral', text: 'Under the limit' },
  exempt: { tone: 'neutral', text: 'Exempt' }, not_reported: { tone: 'neutral', text: 'Not reported' },
} as const
const h = dataTableColumnHelper<Row>()
const columns = (open: (r: Row) => void) => [
  h.accessor('entity_name', { header: 'Company', enableSorting: true }),
  h.accessor('vendor_name', { header: 'Vendor', enableSorting: true, cell: ({ row }) => <button type="button" className="text-left text-navy underline-offset-2 hover:underline" onClick={() => open(row.original)}>{row.original.vendor_name}</button> }),
  h.accessor((r) => (r.form ? `${r.form} box ${r.box_number}, ${r.box_name}` : r.box_name), { id: 'box', header: 'Form and box', enableSorting: true }),
  h.accessor('amount_cents', { header: 'Paid', enableSorting: true, meta: { numeric: true }, cell: ({ row }) => money(row.original.amount_cents) }),
  h.accessor('status', { header: 'Result', enableSorting: true, cell: ({ row }) => <Badge tone={STATUS[row.original.status].tone}>{STATUS[row.original.status].text}</Badge> }),
  h.accessor((r) => [...r.missing.map((m) => `Missing ${m}`), ...r.notes].join('; '), { id: 'notes', header: 'To check' }),
]

export function TaxFormsPage() {
  const companies = useCompanies()
  const vendors = useVendors()
  const thisYear = Number(today().slice(0, 4))
  const [year, setYear] = useState(thisYear)
  const [entityId, setEntityId] = useState('')
  const [lines, setLines] = useState<Row | null>(null)
  const [vendor, setVendor] = useState<Vendor | null>(null)
  const qs = `year=${year}${entityId ? `&entity_id=${entityId}` : ''}`
  const query = useQuery({ queryKey: ['ap', '1099', year, entityId, vendors.dataUpdatedAt], queryFn: () => api.get<{ data: Tax1099 }>(`/tax-forms/1099?${qs}`) })
  const qc = useQueryClient()
  const setAffiliates = useMutation({
    mutationFn: (basis: 'paid' | 'owed') => api.put('/tax-forms/1099/affiliates', { year, basis }),
    onSuccess: () => toast.success(`Saved for ${year}, every company`),
    onError: (e: Error) => toast.error(e.message),
    onSettled: () => qc.invalidateQueries({ queryKey: ['ap'] }),
  })
  const exportCsv = useMutation({
    mutationFn: () => api.download(`/tax-forms/1099.csv?${qs}`, `1099-data-${year}.csv`),
    // downloadCsv adds the byte-order mark; text() has removed the server's.
    onSuccess: async (f) => downloadCsv(f.filename, await f.blob.text()),
    onError: (e: Error) => toast.error(e.message),
  })
  const t = query.data?.data
  return (
    <div>
      <PageHeader title="1099 data" subtitle="For your CPA. Nothing is filed from here."
        action={<Button disabled={!t || exportCsv.isPending} onClick={() => exportCsv.mutate()}>Export CSV</Button>} />
      <div className="grid gap-x-4 sm:max-w-xl sm:grid-cols-2">
        <Field label="Year paid" htmlFor="tax-year">
          <Select id="tax-year" value={year} onChange={(e) => setYear(Number(e.target.value))}>{[0, 1, 2].map((n) => <option key={n} value={thisYear - n}>{thisYear - n}</option>)}</Select>
        </Field>
        <Field label="Company" htmlFor="tax-company">
          <Select id="tax-company" value={entityId} onChange={(e) => setEntityId(e.target.value)}>
            <option value="">All companies</option>
            {companies.data?.data.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
          </Select>
        </Field>
      </div>
      <QueryState query={query}>
        {t && (
          <div className="space-y-4">
            <p className="text-sm text-muted-foreground">
              Limits for {t.year}: {money(t.thresholds.nec)} for services and rent, {money(t.thresholds.attorney_gross)} for attorney settlements. Counts payments recorded in Bills, on the date paid.
              Add payments made any other way (journal entries, items matched directly at the bank) by hand.
            </p>
            {t.affiliates.any && (
              <div className="max-w-xl">
                <Field label="Bills one company paid for another count under" htmlFor="tax-affiliates" hint={`Ask the CPA which applies. One choice for every company in ${t.year}, so nothing is reported twice or left out.`}>
                  <Select id="tax-affiliates" value={t.affiliates.basis} disabled={setAffiliates.isPending} onChange={(e) => setAffiliates.mutate(e.target.value as 'paid' | 'owed')}>
                    <option value="paid">The company that paid</option>
                    <option value="owed">The company that owed the bill</option>
                  </Select>
                </Field>
              </div>
            )}
            {t.warnings.length > 0 && <ul className="list-disc space-y-1 rounded-md border border-status-warning/30 bg-status-warning/5 py-3 pr-3 pl-8 text-sm text-foreground">{t.warnings.map((w) => <li key={w}>{w}</li>)}</ul>}
            {t.missing_w9.length > 0 && (
              <Card className="p-4">
                <h2 className="mb-2 text-sm font-semibold text-foreground">Ask these vendors for a W-9</h2>
                <ul className="divide-y divide-border text-sm">
                  {t.missing_w9.map((m) => (
                    <li key={m.vendor_id} className="flex flex-wrap items-center justify-between gap-2 py-2">
                      <span className="text-foreground">{m.vendor_name} {m.report && <Badge tone="danger">Needs a 1099</Badge>}<span className="block text-xs text-muted-foreground">Missing {m.missing.join(', ')}</span></span>
                      <Button variant="ghost" onClick={() => setVendor(vendors.data?.data.find((v) => v.id === m.vendor_id) ?? null)}>Update vendor</Button>
                    </li>
                  ))}
                </ul>
              </Card>
            )}
            <DataTable<Row> mode="client" columns={columns(setLines)} queryKey={['ap', '1099-rows', year, entityId]} rows={t.rows} getRowId={(r) => `${r.entity_id}|${r.vendor_id}|${r.box}`}
              clientSearchFn={(r, q) => `${r.vendor_name} ${r.entity_name}`.toLowerCase().includes(q.toLowerCase())} emptyTitle={`No bill payments in ${t.year}`} />
            {t.card.length > 0 && (
              <Card className="p-4">
                <h2 className="mb-2 text-sm font-semibold text-foreground">Left out: paid by card or payment app</h2>
                <p className="mb-2 text-xs text-muted-foreground">The card company or payment app reports these.</p>
                <ul className="divide-y divide-border text-sm">
                  {t.card.map((r) => <li key={`${r.entity_id}|${r.vendor_id}`} className="flex justify-between gap-3 py-2"><span>{r.vendor_name}, {r.entity_name}</span><span className="font-mono">{money(r.amount_cents)}</span></li>)}
                </ul>
              </Card>
            )}
          </div>
        )}
      </QueryState>
      {lines && t && <BoxDialog row={lines} year={year} affiliates={t.affiliates.basis} onClose={() => setLines(null)} />}
      <VendorForm open={!!vendor} onOpenChange={(o) => { if (!o) setVendor(null) }} vendor={vendor ?? undefined} />
    </div>
  )
}

function BoxDialog({ row, year, affiliates, onClose }: { row: Row; year: number; affiliates: 'paid' | 'owed'; onClose: () => void }) {
  const qc = useQueryClient()
  const query = useQuery({ queryKey: ['ap', '1099-lines', year, affiliates, row.entity_id, row.vendor_id], queryFn: () => api.get<{ data: Line[] }>(`/tax-forms/1099/lines?year=${year}&affiliates=${affiliates}&entity_id=${row.entity_id}&vendor_id=${row.vendor_id}`) })
  const save = useMutation({
    mutationFn: (v: { line_ids: string[]; box: TaxBox }) => api.post('/tax-forms/1099/box', v),
    onSuccess: () => { toast.success('1099 box saved'); void qc.invalidateQueries({ queryKey: ['ap'] }) },
    onError: (e: Error) => toast.error(e.message),
  })
  const lines = query.data?.data ?? []
  const boxes = (id: string, value: string, label: string, ids: string[]) => (
    <Select id={id} aria-label={label} value={value} disabled={save.isPending} onChange={(e) => save.mutate({ line_ids: ids, box: e.target.value as TaxBox })}>
      <option value="" disabled>Choose a box…</option>
      {TAX_BOX_LABELS.map(([k, l]) => <option key={k} value={k}>{l}</option>)}
    </Select>
  )
  return (
    <Dialog open onOpenChange={(o) => { if (!o) onClose() }}>
      <DialogContent className="max-h-[85vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>{row.vendor_name}, {year}</DialogTitle>
          <DialogDescription>Bill lines {row.entity_name} paid. Changing a box does not change the ledger.</DialogDescription>
        </DialogHeader>
        <QueryState query={query}>
          {lines.length > 1 && <Field label="Set every line to" htmlFor="box-all">{boxes('box-all', '', 'Set every line', lines.map((l) => l.line_id))}</Field>}
          <ul className="divide-y divide-border">
            {lines.map((l) => (
              <li key={l.line_id} className="space-y-2 py-3 text-sm">
                <div className="flex justify-between gap-3"><span className="text-foreground">{l.bill_number} · {formatDate(l.bill_date)}<span className="block text-xs text-muted-foreground">{l.account_name}{l.memo ? `: ${l.memo}` : ''}</span></span><span className="font-mono">{money(l.paid_cents)}</span></div>
                {boxes(`box-${l.line_id}`, l.tax_box ?? '', `1099 box for ${l.bill_number}`, [l.line_id])}
              </li>
            ))}
          </ul>
        </QueryState>
      </DialogContent>
    </Dialog>
  )
}
