export interface TenantFormState {
  name: string
  contact_name: string
  contact_email: string
  contact_phone: string
  legal_name: string
  dba: string
  notice_address: string
  billing_address: string
  guarantor_name: string
  notes: string
}

/** What a filled form sends: trimmed, and null for a blank. */
export function tenantPayload(f: TenantFormState) {
  const text = (s: string) => s.trim() || null
  return {
    name: f.name.trim(),
    contact_name: text(f.contact_name),
    contact_email: text(f.contact_email),
    contact_phone: text(f.contact_phone),
    legal_name: text(f.legal_name),
    dba: text(f.dba),
    notice_address: text(f.notice_address),
    billing_address: text(f.billing_address),
    guarantor_name: text(f.guarantor_name),
    notes: text(f.notes),
  }
}

/**
 * Only what the person changed since the form opened. Lease intake and Load company data also write these fields, so
 * sending the whole form back would blank whatever they saved while it was open.
 */
export function changedTenantFields(opened: TenantFormState, now: TenantFormState): Partial<ReturnType<typeof tenantPayload>> {
  const before = tenantPayload(opened)
  return Object.fromEntries(Object.entries(tenantPayload(now)).filter(([k, v]) => v !== before[k as keyof typeof before]))
}
