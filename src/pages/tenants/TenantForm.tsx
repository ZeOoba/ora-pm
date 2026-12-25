import { useState, useEffect } from 'react'
import { useParams, useNavigate } from 'react-router'
import { useQuery } from '@tanstack/react-query'
import { api } from '../../lib/api'
import { useSaveMutation } from '../../lib/mutations'
import { isValidEmail } from '../../lib/validation'
import { PageHeader } from '../../components/PageHeader'
import { QueryState } from '../../components/QueryState'
import { Field } from '../../components/form/Field'
import { TextInput, Textarea } from '../../components/form/inputs'
import { FormActions } from '../../components/form/FormActions'
import type { Tenant } from '../../types'
import { changedTenantFields, tenantPayload, type TenantFormState } from './tenant-form-helpers'

const EMPTY: TenantFormState = {
  name: '',
  contact_name: '',
  contact_email: '',
  contact_phone: '',
  legal_name: '',
  dba: '',
  notice_address: '',
  billing_address: '',
  guarantor_name: '',
  notes: '',
}

interface FormErrors {
  name?: string
  contact_email?: string
}

function validate(f: TenantFormState): FormErrors {
  const e: FormErrors = {}
  if (!f.name.trim()) e.name = 'Required'
  if (f.contact_email.trim() && !isValidEmail(f.contact_email.trim())) {
    e.contact_email = 'Must be a valid email address'
  }
  return e
}

export function TenantForm() {
  const { id } = useParams<{ id?: string }>()
  const navigate = useNavigate()
  const isEdit = !!id

  const [form, setForm] = useState<TenantFormState>(EMPTY)
  const [errors, setErrors] = useState<FormErrors>({})
  /** The values the form opened with; null until they are loaded. */
  const [opened, setOpened] = useState<{ values: TenantFormState; version: number } | null>(null)

  const tenant = useQuery({
    queryKey: ['tenant', id],
    queryFn: () => api.get<{ data: Tenant }>(`/tenants/${id}`).then(r => r.data),
    enabled: isEdit,
    // Start from what is saved now, not from a copy another page loaded earlier.
    refetchOnMount: 'always',
  })
  const { data, isFetching } = tenant

  useEffect(() => {
    if (data && !isFetching && !opened) {
      const values = {
        name: data.name ?? '',
        contact_name: data.contact_name ?? '',
        contact_email: data.contact_email ?? '',
        contact_phone: data.contact_phone ?? '',
        legal_name: data.legal_name ?? '',
        dba: data.dba ?? '',
        notice_address: data.notice_address ?? '',
        billing_address: data.billing_address ?? '',
        guarantor_name: data.guarantor_name ?? '',
        notes: data.notes ?? '',
      }
      setForm(values)
      setOpened({ values, version: data.version })
    }
  }, [data, isFetching, opened])

  const mutation = useSaveMutation<Tenant>({
    method: isEdit ? 'put' : 'post',
    path: isEdit ? `/tenants/${id}` : '/tenants',
    invalidate: [['tenants'], ['tenant', id ?? '']],
    onSuccess: (saved) => {
      navigate(`/tenants/${id ?? saved.id}`)
    },
  })

  function set(field: keyof TenantFormState, value: string) {
    setForm(prev => ({ ...prev, [field]: value }))
    if (errors[field as keyof FormErrors]) {
      setErrors(prev => ({ ...prev, [field]: undefined }))
    }
  }

  function handleSubmit(e: React.FormEvent) {
    e.preventDefault()
    const errs = validate(form)
    if (Object.keys(errs).length > 0) {
      setErrors(errs)
      return
    }
    if (!isEdit) return mutation.mutate(tenantPayload(form))
    if (!opened) return
    const changed = changedTenantFields(opened.values, form)
    if (Object.keys(changed).length === 0) return navigate(`/tenants/${id}`)
    mutation.mutate({ ...changed, version: opened.version })
  }

  // No form until the record is loaded: an empty one, saved, would blank the tenant.
  if (isEdit && !opened) return <div><PageHeader title="Edit Tenant" /><QueryState query={tenant}>{null}</QueryState></div>

  return (
    <div>
      <PageHeader title={isEdit ? 'Edit Tenant' : 'New Tenant'} />
      <div className="max-w-lg">
        <form onSubmit={handleSubmit} noValidate>
          <Field label="Company Name" htmlFor="name" required error={errors.name}>
            <TextInput
              id="name"
              value={form.name}
              onChange={e => set('name', e.target.value)}
              placeholder="e.g. Acme Logistics LLC"
            />
          </Field>

          <Field label="Contact Name" htmlFor="contact_name">
            <TextInput
              id="contact_name"
              value={form.contact_name}
              onChange={e => set('contact_name', e.target.value)}
              placeholder="e.g. Jane Smith"
            />
          </Field>

          <Field label="Contact Email" htmlFor="contact_email" error={errors.contact_email}>
            <TextInput
              id="contact_email"
              type="email"
              value={form.contact_email}
              onChange={e => set('contact_email', e.target.value)}
              placeholder="e.g. jane@acme.com"
            />
          </Field>

          <Field label="Contact Phone" htmlFor="contact_phone">
            <TextInput
              id="contact_phone"
              value={form.contact_phone}
              onChange={e => set('contact_phone', e.target.value)}
              placeholder="e.g. (614) 555-1234"
            />
          </Field>

          <Field label="Legal Name" htmlFor="legal_name" hint="Exactly as the lease names the tenant">
            <TextInput id="legal_name" value={form.legal_name} maxLength={2000} onChange={e => set('legal_name', e.target.value)} />
          </Field>

          <Field label="Doing Business As" htmlFor="dba">
            <TextInput id="dba" value={form.dba} maxLength={2000} onChange={e => set('dba', e.target.value)} />
          </Field>

          <Field label="Notice Address" htmlFor="notice_address" hint="Where the lease says formal notices go">
            <Textarea id="notice_address" value={form.notice_address} maxLength={2000} onChange={e => set('notice_address', e.target.value)} />
          </Field>

          <Field label="Billing Address" htmlFor="billing_address">
            <Textarea id="billing_address" value={form.billing_address} maxLength={2000} onChange={e => set('billing_address', e.target.value)} />
          </Field>

          <Field label="Guarantor" htmlFor="guarantor_name">
            <TextInput id="guarantor_name" value={form.guarantor_name} maxLength={2000} onChange={e => set('guarantor_name', e.target.value)} />
          </Field>

          <Field label="Notes" htmlFor="notes">
            <Textarea
              id="notes"
              value={form.notes}
              onChange={e => set('notes', e.target.value)}
              placeholder="Any additional notes…"
            />
          </Field>

          <FormActions
            cancelTo={isEdit ? `/tenants/${id}` : '/tenants'}
            pending={mutation.isPending}
            error={mutation.error?.message}
          />
        </form>
      </div>
    </div>
  )
}
