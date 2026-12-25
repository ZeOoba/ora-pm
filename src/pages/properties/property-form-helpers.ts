import type { PropertyType } from '../../types'

export interface PropertyFormState {
  name: string
  address: string
  city: string
  state: string
  zip: string
  property_type: PropertyType
  total_sf: string
  cam_denominator_rsf: string
  entity_llc: string
  notes: string
}

/** What a filled form sends: trimmed, and null for a blank. */
export function propertyPayload(f: PropertyFormState) {
  return {
    name: f.name.trim(),
    address: f.address.trim(),
    city: f.city.trim(),
    state: f.state.trim().toUpperCase(),
    zip: f.zip.trim() || null,
    property_type: f.property_type,
    total_sf: f.total_sf === '' ? null : Number(f.total_sf),
    cam_denominator_rsf: f.cam_denominator_rsf === '' ? null : Number(f.cam_denominator_rsf),
    entity_llc: f.entity_llc.trim() || null,
    notes: f.notes.trim() || null,
  }
}

/** Only what was changed here: a field nobody touched is never written back. */
export function changedPropertyFields(opened: PropertyFormState, now: PropertyFormState): Partial<ReturnType<typeof propertyPayload>> {
  const before = propertyPayload(opened)
  return Object.fromEntries(Object.entries(propertyPayload(now)).filter(([k, v]) => v !== before[k as keyof typeof before]))
}
