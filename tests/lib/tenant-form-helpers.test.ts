import { describe, expect, it } from 'vitest'
import { changedTenantFields, tenantPayload, type TenantFormState } from '../../src/pages/tenants/tenant-form-helpers'

const opened: TenantFormState = {
  name: 'Acme Sample', contact_name: '', contact_email: 'a@example.com', contact_phone: '', legal_name: '', dba: '',
  notice_address: '', billing_address: '', guarantor_name: '', notes: ' Kept as stored ',
}

describe('changedTenantFields', () => {
  // The legal name the form never showed may have been saved by lease intake while it was open.
  it('sends only what the person changed, so a blank it opened with cannot erase a newer value', () => {
    expect(changedTenantFields(opened, { ...opened, contact_phone: ' 555-0100 ' })).toEqual({ contact_phone: '555-0100' })
  })
  it('sends a cleared field as null, and nothing when nothing changed', () => {
    expect(changedTenantFields(opened, { ...opened, contact_email: ' ' })).toEqual({ contact_email: null })
    expect(changedTenantFields(opened, opened)).toEqual({})
  })
  it('a new tenant sends every field', () => {
    expect(tenantPayload(opened)).toMatchObject({ name: 'Acme Sample', legal_name: null, notes: 'Kept as stored' })
  })
})
