// Loans, the owner's insurance, property tax and a few facts about a property (0056). Records to read and edit;
// nothing here posts to the books.
import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'
import { api } from '../../lib/api'
import { formatDate } from '../../lib/format'
import { DetailList, DetailRow, SectionCard } from '../../components/EntityPage'
import { QueryState } from '../../components/QueryState'
import { OpenQuestions } from '../../components/OpenQuestions'
import { SourceList } from '../../components/SourceList'
import { Button } from '../../components/ui/Button'
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '../../components/ui/sheet'
import { Field } from '../../components/form/Field'
import { DateInput, Select, TextInput, Textarea } from '../../components/form/inputs'

type Row = Record<string, string | number | boolean | null>
type Shared = Row & { covers: string[] }
type Records = { facts: Row | null; company: { id: string; name: string; details: Row | null } | null; loans: Shared[]; policies: Shared[]; tax_bills: Shared[] }
type Kind = 'text' | 'long' | 'date' | 'money' | 'number' | [string, string][]
type FieldDef = [key: string, label: string, kind: Kind]

const FACTS: FieldDef[] = [['holding', 'Owned, managed or sold', [['owned', 'Owned'], ['managed', 'Managed'], ['sold', 'Sold']]], ['manager', 'Manager', 'text'], ['parcel', 'Parcel', 'text'], ['year_built', 'Year built', 'number'], ['bought_on', 'Bought', 'date'], ['sold_on', 'Sold', 'date']]
const COMPANY: FieldDef[] = [['state', 'State', 'text'], ['company_type', 'Type', 'text'], ['is_active', 'Active', [['true', 'Yes'], ['false', 'No']]], ['members_note', 'Owners', 'long']]
const LOAN: FieldDef[] = [
  ['lender', 'Lender', 'text'], ['kind', 'Kind', 'text'], ['original_cents', 'Original amount', 'money'], ['rate_pct', 'Rate, %', 'number'], ['start_date', 'Start', 'date'], ['maturity_date', 'Matures', 'date'], ['payment_cents', 'Payment', 'money'],
  ['balance_cents', 'Balance', 'money'], ['balance_on', 'Balance as of', 'date'], ['paid_off_on', 'Paid off', 'date'], ['prepayment', 'Prepayment', 'long'], ['notes', 'Notes', 'long'],
]
const POLICY: FieldDef[] = [
  ['carrier', 'Carrier', 'text'], ['kind', 'Kind', 'text'], ['policy_last4', 'Policy number, last 4', 'text'], ['premium_cents', 'Premium', 'money'], ['starts_on', 'Starts', 'date'], ['ends_on', 'Ends', 'date'], ['limits_note', 'Limits', 'long'], ['deductible_note', 'Deductible', 'text'], ['notes', 'Notes', 'long'],
]
const TAX: FieldDef[] = [['tax_year', 'Year', 'number'], ['parcel', 'Parcel', 'text'], ['assessed_cents', 'Assessed value', 'money'], ['tax_cents', 'Tax', 'money'], ['due_on', 'Due', 'date'], ['paid_on', 'Paid', 'date'], ['notes', 'Notes', 'long']]

const show = (v: Row[string] | undefined, kind: Kind) => {
  if (v === null || v === undefined || v === '') return null
  if (kind === 'money') return (Number(v) / 100).toLocaleString('en-US', { style: 'currency', currency: 'USD' })
  if (kind === 'date') return formatDate(String(v))
  if (Array.isArray(kind)) return kind.find(([k]) => k === String(v))?.[1] ?? String(v)
  return String(v)
}
const toInput = (v: Row[string] | undefined, kind: Kind) => (v === null || v === undefined ? '' : kind === 'money' ? (Number(v) / 100).toFixed(2) : String(v))
/** What the API takes, or the label of the first amount that cannot be read. */
function toBody(form: Record<string, string>, defs: FieldDef[]): { body: Row } | { bad: string } {
  const body: Row = {}
  for (const [key, label, kind] of defs) {
    const v = form[key].trim()
    if (v === '') { body[key] = null; continue }
    if (kind === 'money') {
      const n = v.replace(/[$,\s]/g, '')
      if (!/^\d+(\.\d{1,2})?$/.test(n)) return { bad: label }
      body[key] = Math.round(Number(n) * 100)
    } else if (kind === 'number') { if (!/^\d+(\.\d+)?$/.test(v)) return { bad: label }; body[key] = Number(v) } else body[key] = key === 'is_active' ? v === 'true' : v
  }
  return { body }
}

type Editing = { title: string; defs: FieldDef[]; row: Row; path: string; method: 'post' | 'put' }

export function PropertyRecords({ propertyId }: { propertyId: string }) {
  const q = useQuery({ queryKey: ['property-records', propertyId], queryFn: () => api.get<{ data: Records }>(`/property-records/${propertyId}`).then((r) => r.data) })
  const [editing, setEditing] = useState<Editing | null>(null)
  const d = q.data
  const base = `/property-records/${propertyId}`

  const facts = (title: string, defs: FieldDef[], row: Row | null, path: string) => (
    <SectionCard title={title} action={<Button variant="ghost" onClick={() => setEditing({ title, defs, row: row ?? {}, path, method: 'put' })}>Edit</Button>}>
      <DetailList>{defs.map(([k, label, kind]) => <DetailRow key={k} label={label}>{show(row?.[k], kind) ?? '—'}</DetailRow>)}</DetailList>
    </SectionCard>
  )
  const list = (title: string, one: string, slug: string, defs: FieldDef[], rows: Shared[], name: (r: Row) => string) => (
    <SectionCard title={`${title} (${rows.length})`} action={<Button variant="ghost" onClick={() => setEditing({ title: `Add a ${one}`, defs, row: {}, path: `${base}/${slug}`, method: 'post' })}>Add</Button>}>
      {rows.length === 0 ? <p className="text-sm text-muted-foreground">None recorded.</p> : (
        <ul className="divide-y divide-border">
          {rows.map((r) => (
            <li key={String(r.id)} className="space-y-2 py-3 first:pt-0 last:pb-0">
              <div className="flex items-start justify-between gap-3">
                <h3 className="min-w-0 break-words font-medium text-foreground">{name(r)}{r.property_id === null && <span className="block text-xs font-normal text-muted-foreground">{r.covers.length ? `One record for ${r.covers.length} properties, its amounts counted once: ${r.covers.join('; ')}` : 'Held by the company, not one property'}</span>}</h3>
                <Button variant="ghost" aria-label={`Edit ${name(r)}`} onClick={() => setEditing({ title: name(r), defs, row: r, path: `/property-records/${slug}/${String(r.id)}`, method: 'put' })}>Edit</Button>
              </div>
              <DetailList>{defs.slice(1).map(([k, label, kind]) => { const v = show(r[k], kind); return v && <DetailRow key={k} label={label}>{v}</DetailRow> })}</DetailList>
              <SourceList table={slug === 'loans' ? 'property_loans' : slug === 'policies' ? 'property_insurance_policies' : 'property_tax_bills'} id={String(r.id)} />
            </li>
          ))}
        </ul>
      )}
    </SectionCard>
  )
  return (
    <QueryState query={q}>
      {d && (
        <div className="flex flex-col gap-6">
          <p className="text-sm text-muted-foreground">For reference and reminders. Nothing here changes the books. Maturity, policy end and tax due dates show under Critical dates.</p>
          <OpenQuestions table="properties" id={propertyId} />
          {list('Loans', 'loan', 'loans', LOAN, d.loans, (r) => String(r.lender))}
          {list('Property insurance', 'policy', 'policies', POLICY, d.policies, (r) => [r.carrier, r.kind].filter(Boolean).join(', '))}
          {list('Property tax', 'tax bill', 'tax-bills', TAX, d.tax_bills, (r) => `${String(r.tax_year)} property tax`)}
          <div className="grid gap-6 lg:grid-cols-2">
            {facts('Property facts', FACTS, d.facts, `${base}/facts`)}
            {d.company && facts(d.company.name, COMPANY, d.company.details, `/property-records/company/${d.company.id}`)}
          </div>
          <SourceList table="properties" id={propertyId} />
        </div>
      )}
      <Sheet open={!!editing} onOpenChange={(open) => { if (!open) setEditing(null) }}>
        <SheetContent className="overflow-y-auto">
          <SheetHeader><SheetTitle>{editing?.title}</SheetTitle><SheetDescription>Leave blank what you do not know.</SheetDescription></SheetHeader>
          {editing && <EditForm key={editing.path} e={editing} propertyId={propertyId} onDone={() => setEditing(null)} />}
        </SheetContent>
      </Sheet>
    </QueryState>
  )
}

function EditForm({ e, propertyId, onDone }: { e: Editing; propertyId: string; onDone: () => void }) {
  const qc = useQueryClient()
  const [form, setForm] = useState<Record<string, string>>(() => Object.fromEntries(e.defs.map(([k, , kind]) => [k, toInput(e.row[k], kind)])))
  const save = useMutation({
    mutationFn: (body: Row) => (e.method === 'put' ? api.put(e.path, body) : api.post(e.path, body)),
    onSuccess: async () => { toast.success('Saved'); await Promise.all([qc.invalidateQueries({ queryKey: ['property-records', propertyId] }), qc.invalidateQueries({ queryKey: ['critical-dates'] })]); onDone() },
    onError: (err: Error) => toast.error(err.message),
  })
  const submit = (ev: React.FormEvent) => {
    ev.preventDefault()
    const r = toBody(form, e.defs)
    if ('bad' in r) { toast.error(`${r.bad} is not a number.`); return }
    save.mutate(r.body)
  }
  return (
    <form className="px-4 pb-4" noValidate onSubmit={submit}>
      {e.defs.map(([k, label, kind]) => {
        const props = { id: `pr-${k}`, value: form[k], onChange: (ev: React.ChangeEvent<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>) => setForm((f) => ({ ...f, [k]: ev.target.value })) }
        return (
          <Field key={k} label={label} htmlFor={`pr-${k}`} required={k === 'lender' || k === 'carrier' || k === 'tax_year'}>
            {Array.isArray(kind) ? <Select {...props}><option value="">Not known</option>{kind.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</Select>
              : kind === 'long' ? <Textarea {...props} /> : kind === 'date' ? <DateInput {...props} /> : <TextInput {...props} inputMode={kind === 'text' ? undefined : 'decimal'} />}
          </Field>
        )
      })}
      <div className="flex justify-end gap-3">
        <Button type="button" variant="ghost" onClick={onDone}>Cancel</Button>
        <Button type="submit" disabled={save.isPending}>{save.isPending ? 'Saving…' : 'Save'}</Button>
      </div>
    </form>
  )
}
