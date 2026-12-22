import { useState } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'
import { api } from '../../lib/api'
import { Button } from '../../components/ui/Button'
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '../../components/ui/sheet'
import { Checkbox, DateInput, Select, TextInput, Textarea } from '../../components/form/inputs'
import { Field } from '../../components/form/Field'
import { TAX_BOX_LABELS, type Vendor } from '../bills/bill-helpers'
import { TAX_CLASS_LABELS } from './vendor-helpers'

const TEXT = ['name', 'legal_name', 'trade', 'email', 'phone', 'address', 'tin_last4', 'w9_received_on', 'coi_expires_on', 'notes', 'tax_classification', 'default_tax_box'] as const
type Form = Record<(typeof TEXT)[number], string> & { is_attorney: boolean; is_active: boolean }
const toForm = (v?: Vendor): Form => ({ ...(Object.fromEntries(TEXT.map((k) => [k, v?.[k] ?? ''])) as Record<(typeof TEXT)[number], string>), is_attorney: v?.is_attorney ?? false, is_active: v?.is_active ?? true })

export function VendorForm({ open, onOpenChange, vendor, onSaved }: { open: boolean; onOpenChange: (open: boolean) => void; vendor?: Vendor; onSaved?: (v: Vendor) => void }) {
  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent className="overflow-y-auto sm:max-w-lg">
        <SheetHeader>
          <SheetTitle>{vendor ? vendor.name : 'Add a vendor'}</SheetTitle>
          <SheetDescription>Only the name is needed now. The tax details are for 1099 season.</SheetDescription>
        </SheetHeader>
        {open && <Fields key={vendor?.id ?? 'new'} vendor={vendor} onDone={(v) => { onOpenChange(false); if (v) onSaved?.(v) }} />}
      </SheetContent>
    </Sheet>
  )
}

function Fields({ vendor, onDone }: { vendor?: Vendor; onDone: (v?: Vendor) => void }) {
  const qc = useQueryClient()
  const [f, setF] = useState(() => toForm(vendor))
  const set = (over: Partial<Form>) => setF((x) => ({ ...x, ...over }))
  const save = useMutation({
    mutationFn: () => {
      const body = { ...f, tax_classification: f.tax_classification || null, default_tax_box: f.default_tax_box || null }
      return vendor ? api.put<{ data: Vendor }>(`/vendors/${vendor.id}`, body) : api.post<{ data: Vendor }>('/vendors', body)
    },
    onSuccess: async (r) => { toast.success('Vendor saved'); await qc.invalidateQueries({ queryKey: ['vendors'] }); onDone(r.data) },
    onError: (e: Error) => toast.error(e.message),
  })
  const input = (k: 'name' | 'legal_name' | 'trade' | 'email' | 'phone' | 'address', label: string, hint?: string) => (
    <Field label={label} htmlFor={`v-${k}`} required={k === 'name'} hint={hint}><TextInput id={`v-${k}`} value={f[k]} onChange={(e) => set({ [k]: e.target.value })} /></Field>
  )
  return (
    // stopPropagation: this form can open from inside the bill form, and React events bubble through portals.
    <form className="px-4 pb-4" noValidate onSubmit={(e) => { e.preventDefault(); e.stopPropagation(); if (f.name.trim() && !save.isPending) save.mutate() }}>
      {input('name', 'Name')}
      {input('trade', 'What they do')}
      <div className="grid gap-x-3 sm:grid-cols-2">{input('email', 'Email')}{input('phone', 'Phone')}</div>
      {input('address', 'Address')}
      {input('legal_name', 'Legal name on the W-9', 'If different from the name above')}
      <div className="grid gap-x-3 sm:grid-cols-2">
        <Field label="Tax classification" htmlFor="v-class" hint="From the W-9">
          <Select id="v-class" value={f.tax_classification} onChange={(e) => set({ tax_classification: e.target.value })}>
            <option value="">Not known yet</option>
            {TAX_CLASS_LABELS.map(([k, label]) => <option key={k} value={k}>{label}</option>)}
          </Select>
        </Field>
        <Field label="Usual 1099 box" htmlFor="v-box">
          <Select id="v-box" value={f.default_tax_box} onChange={(e) => set({ default_tax_box: e.target.value })}>
            <option value="">Decide on each bill</option>
            {TAX_BOX_LABELS.map(([k, label]) => <option key={k} value={k}>{label}</option>)}
          </Select>
        </Field>
        <Field label="Taxpayer id, last 4 digits" htmlFor="v-tin" hint="Never the full number">
          <TextInput id="v-tin" inputMode="numeric" maxLength={4} value={f.tin_last4} onChange={(e) => set({ tin_last4: e.target.value.replace(/\D/g, '') })} />
        </Field>
        <Field label="W-9 received" htmlFor="v-w9"><DateInput id="v-w9" value={f.w9_received_on} onChange={(e) => set({ w9_received_on: e.target.value })} /></Field>
        <Field label="Insurance certificate expires" htmlFor="v-coi"><DateInput id="v-coi" value={f.coi_expires_on} onChange={(e) => set({ coi_expires_on: e.target.value })} /></Field>
      </div>
      <Checkbox label="This is an attorney or law firm" checked={f.is_attorney} onChange={(e) => set({ is_attorney: e.target.checked })} />
      <Field label="Notes" htmlFor="v-notes"><Textarea id="v-notes" value={f.notes} onChange={(e) => set({ notes: e.target.value })} /></Field>
      {vendor && <Checkbox label="Active (can be used on new bills)" checked={f.is_active} onChange={(e) => set({ is_active: e.target.checked })} />}
      <div className="flex justify-end gap-3">
        <Button type="button" variant="ghost" onClick={() => onDone()}>Cancel</Button>
        <Button type="submit" disabled={!f.name.trim() || save.isPending}>{save.isPending ? 'Saving…' : 'Save'}</Button>
      </div>
    </form>
  )
}
